# Python and Node.js test suites

Exhumo runs a Python or Node.js test command of your project inside the deterministic guest, so a flaky test
(asyncio and threading races, timing assumptions, order dependence) gets a seed that fails, a replay that prints the
same run bit for bit, and a fix check. Opt-in by the command itself: the words after `--` decide. Go, C and Rust
targets are unchanged.

```sh
exhumo flaky -- pytest tests/test_queue.py::test_close           # or: python -m pytest -k close, python script.py
exhumo flaky -- node --test test/hooks.test.js                   # node --test, npx jest, npx mocha, (npx vitest run)
exhumo flaky --seeds 1..100 -j 8 --format agent -- pytest tests/test_x.py
```

The report names each failing test with its seeds, the failure (exception, assertion line), the innermost frame of
your own code, and a replay command with the expected hash:

```sh
exhumo replay .exhumo/flaky/build/proj-1a2b3c4d.cpio.gz --seed 7 --chaos 0.05 --jump 4 --mem 384 --at line:@EXHUMO_READY --expect 5aa6c21a3bb3
exhumo explain --from .exhumo/flaky/python-proj-1a2b3c4d --seed 7          # failure, stack, nearest passing run, chaos 0
exhumo verify-fix .exhumo/flaky/build/proj-1a2b3c4d.cpio.gz ../proj-fixed --from .exhumo/flaky/python-proj-1a2b3c4d/results.jsonl -- pytest tests/test_queue.py::test_close
```

`hunt`, `build` and `verify-fix` take the same commands (`exhumo hunt -- pytest ...`, `exhumo build [dir] -- ...`;
verify-fix builds a project directory given in place of an image with the same command).

## What goes into the image

An image is two layers (concatenated gzip'd cpio archives, unpacked in order by the guest kernel):

1. **Runtime** (cached by hash in `~/.exhumo/cache`, `EXHUMO_CACHE`): the official `python:X.Y-alpine` or
   `node:N-alpine` image for linux/arm64, **pinned by manifest digest** (`lib/rt/python.mjs`, `lib/rt/node.mjs`),
   each blob checked against its sha256. Only the interpreter, its standard library, musl and the shared libraries
   are kept (no pip, no test suite, no busybox; the node binary's debug sections are dropped). Fetched once per pin.
   `--python-version 3.11|3.12|3.13|3.14` (default: the minor version of the project's Python), `--node-version
   20|22|24` (default 24), `--image <ref@sha256:...>` for another runtime.
2. **Application**: Exhumo's `/init`, the runner `/prog` (`assets/runner.c`: argv, environment and working directory
   come from `/etc/exhumo-argv`, `/etc/exhumo-env`, `/etc/exhumo-cwd`, so arguments may contain spaces), the
   profile (fork marker and seeded levers, below), the dependencies and the project files under `/src/<project>`.

**Project files.** In a git work tree: every tracked file and every untracked, not-ignored file. A tracked file with
no local change is taken from git's index blob, so a CRLF checkout on Windows gives the committed bytes; changed and
untracked files come from the work tree (your fix in progress is in the image). `.venv`, `node_modules` (added by the
Node.js profile), caches and `.pyc` files are never shipped as project files.

**Python dependencies** come from the project's own environment: `--python <exe>`, `EXHUMO_PYTHON`, `.venv` or
`venv` next to the project, `$VIRTUAL_ENV`, else `python3` on the PATH. Pure-Python distributions are copied file by
file from its site-packages (sources and metadata; no `.pyc`, no `RECORD`); distributions with compiled modules are
replaced by the **musllinux aarch64 wheel of the same version** from PyPI (sha256 checked, cached). Editable installs
of the project map to its sources in the image. Distributions that only this machine's platform or Python version
requires (colorama on Windows, tomli before 3.11) are left out, so the image does not depend on where the environment
was made. If a compiled distribution has no musllinux aarch64 wheel, the report says so.

**node_modules** is shipped as installed (npm tarballs are immutable: the same lockfile gives the same bytes). Above
48 MiB, Exhumo first runs your command natively once with a preload that records the files the process requires,
imports or opens, and ships only those packages and their declared dependencies (`--node-modules all|trace`).
`.bin` shims and compiled addons (`.node`, built for your machine) are left out and reported; packages with a
JavaScript fallback (ws, bufferutil) keep working.

`--env KEY=VALUE` (repeatable) sets the program's environment in the image. A sidecar `<image>.json` records the
runtime pin, every dependency and how it got there, and the command.

## Determinism

The image defines the program: interpreter, libraries, files, command, environment. A seed of that image is one
schedule: same seed, same output hash, in every process (checked with separate replay processes). The image is built
to be the same bytes wherever the same commit and the same dependency versions are found (git blobs, sorted entries,
fixed modes and timestamps, pinned runtime digest, wheels by hash, platform-only requirements dropped); the Python
minor version is part of the image. Anything untracked and not ignored in the work tree is shipped too, so keep
scratch files out of the project (or in .gitignore).

Hash randomization, `os.urandom`, `crypto.randomBytes`, ASLR and every clock in the guest are functions of the seed.

## Fork marker and seeded levers

Runtime images hunt in fork mode by default (`--at line:@EXHUMO_READY`; `--boot` for a fresh boot per seed): the
guest boots once, the interpreter starts and the snapshot is taken at the marker, so each seed costs about a second
instead of a boot. pytest prints the marker after collection (start-up, imports and collection paid once); plain
Python and Node.js print it when the interpreter starts. After the marker each seed draws its levers from the guest's
getrandom (a function of the seed):

- Python: `sys.setswitchinterval` log-uniform in 1 µs .. 10 ms (`EXHUMO_SWITCH=<s>` via `--env` pins it).
- Node.js: `UV_THREADPOOL_SIZE` 1..4 and 0..3 `setImmediate` hops on `fs.promises` completions (`EXHUMO_HOPP=0`
  turns the hops off).

The engine's seeded clock jumps (`--chaos`, `--jump`) apply as for every target: timers, `asyncio` deadlines and
`time.monotonic()` all read the virtual clock.

## Test runners

| command | runs in the guest as |
|---|---|
| `pytest ...`, `python -m pytest ...` | `python -m pytest -p exhumo_pytest -p no:cacheprovider ...` (colors off) |
| `python -m unittest ...`, `python script.py ...` | the same, marker at start-up |
| `node --test ...` | `node --test --test-isolation=none --test-reporter=spec ...` (one process) |
| `npx jest ...` | `jest --runInBand --ci --watchman=false ...` |
| `npx mocha ...` | `bin/_mocha` (in-process), `--no-parallel` on mocha 8+ |
| `npx vitest run ...` | `vitest run --pool=forks --no-file-parallelism ...`: a second V8 start per seed; needs the linux-arm64-musl builds of esbuild and rollup in node_modules |

Every child process and worker is a full interpreter start in the guest: prefer in-process runners (pytest without
`-n`, `node --test` with the isolation above, `jest -i`).

## Reports

`flaky`, `explain` and `--format agent` read Python and JavaScript output: pytest node ids, unittest and TAP names,
`node --test` spec, jest and mocha failures; the signature is the exception or assertion (`E   assert 400 == 800`,
`AssertionError [ERR_ASSERTION]: ...`); stack frames come from pytest's long format, Python tracebacks and V8 stacks,
with guest paths mapped back to your project and the innermost frame of your own code named first.

`explain` for runtime images works from the runs themselves: it replays the seed (the hash must match the hunt's), runs
the same seed without preemption pressure (chaos 0: does the failure need this seed's extra preemptions?), finds the
nearest passing seed (the passing run whose output agrees longest with the failing one, numbers masked) and the first
output line where the two part, and lists the concurrency evidence in the output (exceptions in threads, tasks
destroyed while pending, assertions after a test ended). The Go explain's jump-level attribution does not apply: the
preempted machine thread is the interpreter loop.

## Limits

- Python packages with compiled modules need a musllinux aarch64 wheel on PyPI for the guest's CPython; Node.js
  compiled addons are left out (packages without a JavaScript fallback fail to load).
- No network in the guest except loopback: tests that reach external services need an in-process fake.
- `pytest -n` (xdist), jest workers and vitest pools start more interpreters: slow, but deterministic.
- Images are large next to Go test binaries (Python ~12-25 MB, Node.js ~45 MB + node_modules) and need more guest
  memory (the default is sized from the image: 384 MiB and up for Python, 768 MiB and up for Node.js).
