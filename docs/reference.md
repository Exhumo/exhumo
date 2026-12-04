# Exhumo reference

The full reference: every command, option, clock and schedule, output layout and limit. The short version is the
[README](../README.md).

Exhumo reproduces concurrency bugs ("heisenbugs") deterministically. It boots your Linux binary as PID 1 inside
Linux-in-WebAssembly ([unkernel](https://github.com/pithings/unkernel)). The guest gets a virtual clock and seeded
randomness, and where its timer interrupts (preemptions) land is decided by a **seed**. Exhumo searches seeds until
one fails. **The same seed always gives the same run**: the guest output is identical bit for bit, and so is its hash.

- A flaky Go test becomes `seed 13 fails`, with a command that replays it exactly.
- `exhumo explain` shrinks the failing run to the few preemptions it needs and shows which goroutine was interrupted where.
- `exhumo verify-fix` checks a fix: the seeds that failed, plus fresh ones, must all pass on the fixed build.
- `exhumo certify` turns a verified fix into a certificate for the pull request ("Proven by Exhumo"): the old image
  fails on these seeds, the new one passes on all of them, and anyone can re-run it with `exhumo check-cert`.
- `exhumo ui` shows runs, explain reports, fix checks and recorded goroutine timelines in a local, read-only browser
  view; a VS Code extension (in the source repository) puts the same results in the editor.
- `-race` runs the Go race detector inside the guest, so a data race also gets a seed that replays it.
- Plug & play (`exhumo connect | ingest | notify | hooks | dashboard`): JUnit / `go test -json` reports, error
  tracker, tracer and pager payloads become incidents with an atlas lookup and a reproduction job; results go to
  chat and trackers (dry run by default); a local dashboard. See [docs/integrations.md](integrations.md).
- JSON output, an MCP server and a GitHub Action, for agents and CI.

Works with any **static linux/arm64** binary: Go (`CGO_ENABLED=0`), Rust (`aarch64-unknown-linux-musl`), C (`-static`).
`exhumo build` compiles Go packages for you, reproducibly.

## 60-second quickstart

The engine runs on **Node.js 24 or later**. With an older `node` (20, 22), exhumo uses a Node.js 24 it finds on the
machine (nvm, fnm, volta, asdf, Homebrew, `node24` on the PATH, `EXHUMO_NODE`) or offers, once, to download the
official one from nodejs.org into `~/.exhumo/node/`, checked against its published SHASUMS256 (`--yes` accepts; in CI
only with `EXHUMO_NODE_AUTO=1`), and says so in one line. Steps 3 to 5 need **Go** (`exhumo doctor` says how to get it
for your platform, or `exhumo setup go`); replaying the gallery or a shared capsule does not. In the directory that
you work in:

```sh
# 1. install, as a global `exhumo` command you can run from any Go module (about 10 s). npm may warn about the
#    postinstall script: it applies the engine's patches, and exhumo applies them on first use if npm skipped it
npm install -g exhumo
exhumo doctor

# 2. replay a real production crash: grpc-go #6854, "panic: send on closed channel" after GracefulStop (about 3 s)
exhumo gallery replay grpc-go-6854
#   exhumo gallery: grpc-go #6854 reproduced bit for bit: seed 138, hash 860a2ea8aa97 (expected 860a2ea8aa97), status FAIL
#     panic: send on closed channel
#       at google.golang.org/grpc@v1.60.0/server.go:1021  google.golang.org/grpc.(*Server).serveStreams.func2
#   ... then the guest console (engine lines hidden; --console for all of a long one)
exhumo gallery replay grpc-go-6854 --fixed       # the same seed on grpc-go v1.60.1: passes

# 3. find the flaky test in a small Go module (about 3 s; 10 s the first time, for the Go build)
cp -r "$(npm root -g)/exhumo/examples/flaky-demo" . && cd flaky-demo
exhumo flaky --seeds 1..10 -- go test ./...
#   | example.com/flaky-demo/registry | TestGetDialsOnce | flaky | 2, 4 | 2/10 | registry_test.go:21: round 14: dialed 2 times, want 1 |
#   exhumo replay .exhumo/flaky/build/example.com_flaky-demo_registry.test.cpio.gz --seed 2 ... --expect 6514aa287864 -- ...
```

The report prints the exact commands for what comes next. With the demo (replace `2` by a failing seed from your
report: another Go version builds a different binary, so other seeds fail):

```sh
# 4. replay that schedule (same output and hash every time, under 1 s), ask why it fails (about 7 s), check the fix
exhumo replay .exhumo/flaky/build/example.com_flaky-demo_registry.test.cpio.gz --seed 2 --chaos 0.05 --jump 4 -- -test.timeout 120s
exhumo explain --from .exhumo/flaky/example.com_flaky-demo_registry --seed 2
exhumo build ./registry --test --tags fixed -o .exhumo/fixed                       # the demo's fix is behind a build tag
exhumo verify-fix .exhumo/flaky/build/example.com_flaky-demo_registry.test.cpio.gz .exhumo/fixed/registry.test.cpio.gz \
    --from .exhumo/flaky/example.com_flaky-demo_registry/results.jsonl -- -test.timeout 120s

# 5. prove the fix with a certificate anyone can re-check (about 20 s; --smp 2 makes this race fail more often,
#    so fewer runs prove it), then share the failing run as a folder whose viewer replays it in a browser
exhumo certify .exhumo/flaky/build/example.com_flaky-demo_registry.test.cpio.gz .exhumo/fixed/registry.test.cpio.gz \
    --smp 2 -- -test.timeout 120s
exhumo share .exhumo/flaky/example.com_flaky-demo_registry -o .exhumo/share-demo
cd .exhumo/share-demo && python3 -m http.server     # then open http://localhost:8000/
```

Without a global install: `npm install exhumo` in a directory, then `npx exhumo ...` from that directory or
below it. From a Go module elsewhere, `npx exhumo` would look the name up in the npm registry instead, so use the
global command (or `node <dir>/node_modules/exhumo/bin/exhumo.mjs`).

Words used for a fix: **FIXED** (`verify-fix`: the failing seeds and fresh ones pass; it prints how likely that is by
luck), **PROVEN** (`certify`: enough runs to bound the fixed failure rate below the buggy one), **NOT PROVEN**
(`certify`: passes, but too few runs to prove it), **VERIFIED** (`check-cert`: the certificate's runs re-ran
identically; it says whether the certificate itself is a proven fix).

## Real bugs, replayed

Four crashes reported in public GitHub issues, rebuilt from the issue text. Each panics with the reported stack on the
buggy release and passes on the fixed release. Seeds and hashes are for the published images, which are
reproducible builds (see [docs/gallery.md](gallery.md), generated from [docs/refs.json](refs.json)).

See [gallery.md](gallery.md) for the table of cases, seeds and hashes.

The grpc-go images ship inside the npm package (`exhumo gallery`). The other images are release assets; or rebuild
any of them byte for byte with `examples/real-bugs/build.sh <case>` (Go 1.24.7). Case studies, with what had to be
added beyond the issue text: [`examples/real-bugs/`](../examples/real-bugs/).

## Use it on your own code

With the global install of step 1 (`npm install -g exhumo`), `exhumo` works in any Go module:

```sh
cd ~/src/my-go-module

# find a failing schedule of one test (builds the package with `go test -c` for linux/arm64 first)
exhumo hunt ./cache --seeds 1..50 -- -test.run '^TestConcurrentGet$' -test.timeout 60s
#   seed 4: FAIL 2.3 s, hash 9ab2... | TestConcurrentGet
#     -> first match, replay: exhumo replay .exhumo/build/cache.test.cpio.gz --seed 4 --chaos 0.05 --jump 4 -- -test.run ...

# replay it (full guest output, the same hash every time), then ask why it fails
exhumo replay .exhumo/build/cache.test.cpio.gz --seed 4 --expect 9ab2... -- -test.run '^TestConcurrentGet$' -test.timeout 60s
exhumo explain --from .exhumo/runs/<dir> --seed 4

# after fixing: the failing seeds plus 20 fresh ones must all pass
exhumo build ./cache --test -o .exhumo/fixed
exhumo verify-fix .exhumo/build/cache.test.cpio.gz .exhumo/fixed/cache.test.cpio.gz --from .exhumo/runs/<dir>/results.jsonl -- -test.run '^TestConcurrentGet$' -test.timeout 60s

# or scan the whole module
exhumo flaky --seeds 1..20 -- go test ./...
```

`-test.timeout` and timeouts inside tests are in *virtual* time, which runs slower than real time under chaos.

### Python and Node.js test suites (opt-in)

```sh
cd ~/src/my-python-project          # with its .venv (pytest and the project's dependencies installed)
exhumo flaky -- pytest tests/test_queue.py::test_close
cd ~/src/my-node-project            # after npm install
exhumo flaky -- node --test test/hooks.test.js          # also: npx jest ..., npx mocha ...
```

Exhumo builds a guest image with the interpreter (official `python:X.Y-alpine` / `node:N-alpine` for arm64, pinned by
digest and cached), the project's dependencies (copied from its environment; compiled Python packages are replaced by
their musllinux aarch64 wheels) and the project files, then hunts in fork mode after start-up (about a second per
seed). Reports name the failing test, the exception and the innermost frame of your own code; `explain`, `replay`
and `verify-fix <image> <fixed project dir> -- <same command>` work as for Go. See [docs/runtimes.md](runtimes.md).

Windows is not tested yet. If you try it from Windows PowerShell 5.1, write Go test flags with `=` (`-test.run=^TestX$`,
`-test.timeout=60s`) or quote them: PowerShell 5.1 splits a bare `-test.run` into `-test` and `.run`.

## Commands

| command | what it does | exit code |
|---|---|---|
| `exhumo build <go-pkg\|binary> [--test] [-o dir] [--tags t] [--file /guest=host]` | `go build` or `go test -c` for linux/arm64 (CGO off, `-trimpath -buildvcs=false -ldflags=-buildid=`, fixed GOFLAGS), then an initrd holding `/init` and `/prog`. A prebuilt binary is checked (must be aarch64 and static) and wrapped. **Reproducible**: same source, Go version and modules give the same bytes from any directory or machine. `--go 1.26` / `--go go1.26.11` / `--go /path/to/go` picks an installed Go SDK (searched in `EXHUMO_GO_SDKS`, else `~/.exhumo/go` and `~/sdk`, where `golang.org/dl/goX.Y.Z download` puts them); without `--go`, the default `go` is used unless the module's `go.mod` needs a newer one, then the matching installed SDK is (never downloaded: `GOTOOLCHAIN=local`). The Go version of the image is recorded in `run.json`, replay and verify-fix results and the proof page. A package that is not `main` built without `--test` is refused (its `go build` output is a package archive, not a program) with the `--test` command to run, and a build output that is not an aarch64 ELF is never wrapped. | 0, 64 if a package that is not main is built without `--test` |
| `exhumo build <go-pkg> --test --race` (also `hunt <pkg> --race`, `flaky -- go test -race`) | The Go race detector (ThreadSanitizer) inside the guest: `CGO_ENABLED=1 CC=aarch64-linux-gnu-gcc go test -race -c -ldflags '-linkmode external -extldflags -static'` (still reproducible: same bytes from any directory). Binary and initrd get a `.race` suffix. A run with a race report fails with signature `WARNING: DATA RACE`, and its seed replays bit for bit like any other. The race detector sees races that a schedule search alone does not turn into a test failure, and the seeded schedules make it see races a native `go test -race` misses (a GoKer race kernel: 15/20 explore seeds reported it in the guest, 0/200 native arm64 runs did). Needs an aarch64 Linux C cross compiler with a static libc (`apt install gcc-aarch64-linux-gnu`; `EXHUMO_RACE_CC` names another one; `exhumo doctor` checks); without one `-race` is ignored with a warning, as before. TSan runs are several times slower. | as build / hunt / flaky |
| `exhumo hunt <initrd\|binary\|pkg> [--seeds 1..N] [-j J] [--clock C] [--chaos 0.05 --jump 4] [--at T] [--oracle f \| --match re] [--first] -- args` | Parallel seed search. Writes `results.jsonl`, `run.json`, `summary.json` and the outputs of failing seeds. Prints the first matching seed and its replay command. A chunk of seeds whose engine process dies is re-run once; seeds still without a result are reported (`lost`, `INCOMPLETE`). | 1 if a seed matched, 0 if none, 3 if none matched but seeds were lost |
| `exhumo replay <initrd> --seed S [params \| --from <hunt dir>] [--expect H] [--reps K] [--console] -- args` | Deterministic re-run: the result first (verdict, seed, hash, first panic or failure line and its file:line), then the guest console without the engine's own lines (all of it when a failing run's console is short, else its tail; `--console` all; the raw console is in the file it names). The hash is unchanged. | 0 passed, 1 failed, 2 hash differs from `--expect` or between reps |
| `exhumo explain <initrd> --seed S [--from <hunt dir>] [--bin b] [--budget 120 (runs)] [-j 2] [--subsets] [--no-early] -- args` | Why a seed fails: records the run's clock jumps, checks that replaying them gives the same hash, shrinks them (shortest failing prefix, then ddmin) to the few that matter, and for each one shows the thread or goroutine it preempted (symbolized with `llvm-symbolizer` if present, else with the bundled Go symbolizer that reads the test binary's pclntab and DWARF: file:line and function names either way). `--budget N` is the number of guest runs the search may use (default 120), not a time and the nearest passing run side by side. Writes `explain.txt` and `report.json`. Boot-mode seeds only. On `exhumo-park-1` seeds the recorded run keeps its park points and each later run starts from the last one before its first edited jump: same report as `--no-snapshots`, fewer CPU seconds. Probes run `-j` guests at once (default 2) and each guest process keeps the compiled kernel between runs; probes stop as soon as their outcome is decided (`--no-early` to run them to the end); `--subsets` also tests each ddmin part alone (Zeller's full ddmin, more runs). The jump sets, the report and the run count are the same for any `-j`. | 0, or 2 if the seed does not fail |
| `exhumo verify-fix <buggy> <fixed> [--seeds 1..20 \| --failing 3,7 \| --from results.jsonl] [--others K] -- args` | Runs the seeds that fail on the buggy build plus K fresh seeds on the fixed build. Planned runs are counted: if an engine process dies (for example killed when memory runs out), its missing seeds are run once more, and if runs are still missing the verdict is `INCONCLUSIVE`, never `FIXED`. | 0 fixed, 1 not fixed, 2 inconclusive |
| `exhumo certify <buggy> <fixed> [--seeds 1..30] [--fresh K] [--oracle f] [--sign-key k.pem] -- args` (or `--repo dir --buggy-commit A --fixed-commit B --pkg ./x`) | A fix certificate, "Proven by Exhumo" ([docs/certificates.md](certificates.md)): the buggy image fails these seeds, the fixed image passes these (every output hash recorded), failure rate < p at 95% (Clopper-Pearson). Writes `certificate.json`, `summary.md`, `comment.md` (PR comment with badge) and `badge.svg`. A change that only lowers the failure rate is `NOT CERTIFIED`. | 0 proven, 1 not a fix, 2 not proven (too few runs) |
| `exhumo check-cert <certificate.json> [--sample N \| --all] [--images dir \| --rebuild --repo dir] [--pubkey k.pub]` | Re-checks a certificate on any machine: recomputes the claim, checks the image digests (or rebuilds them from the recorded commits), re-runs a random sample of seeds and compares every hash. | 0 verified, 1 failed, 2 cannot check here |
| `exhumo cert-notify <certificate.json> [--to github,github-check,gitlab,gitlab-status,slack,jira,linear,webhook] [--send]` | The certificate as a PR comment, a check run, an MR note and commit status, a Slack, Jira or Linear message. Dry run (the exact requests) unless the config allows sending and `--send` is given. | 0 |
| `exhumo quarantine sync \| run \| status` (`--source trunk\|buildpulse\|datadog\|buildkite\|gitlab`, `--from list\|junit dir`, `--budget N`) | The quarantine lane, opt-in ([docs/quarantine.md](quarantine.md)): the tests a flake tool already quarantines get a share of a seed budget on every CI run, schedules rotating (exhumo-clock-1, explore, explore + `--pp`), seeds never repeated (`.exhumo/quarantine/state.json`). A failing seed is replayed, explained, shared and reported as a result card; a build that passes the captured seeds is certified. `exhumo connect quarantine` writes the scheduled CI job. | run: 0, 2 if no seed could run |
| `exhumo record --from <hunt dir> --seed S [--bin b] [--every ms] [--snapshots all\|none\|every:M] [--verify all] [--forks F]` | Re-runs one boot-mode `exhumo-clock-1` or `exhumo-park-1` seed with read-only goroutine probes (status, wait reason, symbolized stack of every goroutine, read from guest memory) and writes `recording-<seed>.json` for the time-travel view. Same run as the hunt: the hash is checked. On `exhumo-park-1` it also keeps a snapshot at every park point (`recording-<seed>.snaps/`, gzipped), checks that the same seed run without recording gives the same hash and that every kept point restores to it, and with `--forks F` runs F futures from each park point (PRNG streams switched there; `--fork-check N` of them also from boot). Needs the test binary with symbols and `llvm-dwarfdump`, `llvm-nm`, `llvm-symbolizer`. See [docs/ui.md](ui.md). | 0, 2 if a check fails |
| `exhumo ui [--root dir] [--port N] [--no-open] [--json]` | Local, read-only web view of `.exhumo/`: runs and seed ribbons, replay commands, explain reports, fix checks with a redacted proof page, recordings. `127.0.0.1` only, random token, GET only, strict CSP, no external request. See [docs/ui.md](ui.md). | runs until stopped |
| `exhumo flaky [--seeds] [-j] [-o dir] -- go test [flags] [pkgs]` | For each package with tests: build, hunt, group failures by test. Writes `flaky.json` and `summary.md` with replay and verify-fix commands. A test that fails on every seed gets a chaos=0 baseline run (`always-fails` vs `flaky`). `-race` builds with the Go race detector when an aarch64 C cross compiler is found (see `--race` below), else it is ignored with a warning. | 1 if anything failed |
| `exhumo gallery [list \| replay <case> [--fixed] \| verify]` | The replay gallery: checks an image's SHA-256 against `docs/refs.json`, then replays its seed with `--expect`. | as replay; 2 on a mismatch |
| `exhumo atlas lookup [<file>\|-] [--atlas public:team] [--public-only] [--k N]` / `exhumo atlas stats` | Crash Atlas: matches a stack trace (Go, Python, Node.js, Java), panic message, test name or issue text against known crash families in milliseconds, without running anything. Version- and line-number-independent. For a known family: the library, affected and fixed versions, the fix commit, the replay (image digest, seed, args, expected hash), sibling families and a search prior for a hunt. `--atlas` / `EXHUMO_ATLAS` is a `:`-list of directories or `public` (the public atlas bundled in the package, 141 families) and `team` (`$EXHUMO_HOME/atlas-team`, your team's private atlas); default `public:team`. | 0 known family, 1 new family |
| `exhumo doctor` | Checks Node.js, the pinned unkernel (version and `unkernel.wasm` SHA-256), the leak fix, Go and the symbolizer, and says how to get what is missing. | 1 if something required is missing |
| `exhumo setup go [1.26\|go1.26.11]` | Downloads the official Go for this platform into `~/.exhumo/go` (SHA-256 checked against go.dev's release list); build and flaky use it when there is no `go` on the PATH. | 0 installed |
| `exhumo redact [leakscan] -- flags` | Optional privacy tooling for production captures (needs Go): pseudonymizes secrets and personal data in capture files and error logs while keeping replays working. See `contrib/capture-redact/README.md`. | the tool's |
| `exhumo mcp` | MCP server on stdio. | |
| `exhumo share <run dir \| gallery case \| capsule> [-o dir] [--url URL]` | A folder you can host or attach: the run's capsule and a static viewer that replays it in a browser and checks the hash; prints the issue snippet ([docs/share.md](share.md)). Nothing is uploaded. | 0 |
| `exhumo capsule inspect \| verify \| unpack \| pack` | The capsule, one run as one file ([docs/capsule.md](capsule.md)): what is in it, re-execute it, get its image back, or pack a run without the viewer. | verify: 0 same run |
| `exhumo atlas search [<file>\|-] [--as text\|markdown\|github\|slack]` | Crash search: known family (cause, affected versions, fix, replay) or new family, with a confidence ([docs/atlas-search.md](atlas-search.md)). | 0 known, 1 new |
| `exhumo init --agents [--file <name>] [--mcp] [--dry-run]` / `exhumo report <dir>` | Instructions for coding agents in AGENTS.md, or the file `--file` names (only when asked); re-render a saved result. | |
| `exhumo connect [system] \| ingest \| notify \| hooks \| dashboard` / `exhumo plan` | Plug & play integrations ([docs/integrations.md](integrations.md)); the plans and the licence in force ([docs/plans.md](plans.md)). | |

An image whose program never starts (its `/prog` is a Go package archive, empty, an x86-64 binary, or missing, so
`execve` fails in the guest) gets no verdict from `hunt`, `replay`, `verify-fix` or `certify` (nor from `explain`): they print
`the image does not start: <reason>` and exit 5, never `NOT FIXED`, a failing seed or an explain suggestion.

Help: `exhumo` alone prints the core commands, `exhumo <command> --help` one command, `exhumo help all` everything.
An unknown option is refused with a suggestion (`--seed`: did you mean `--seeds`?).

Options for all commands: `--json` (one JSON document on stdout; progress on stderr), `-j` (parallel engine
processes; default by CPUs and free memory, about 350 MB each), `--nice N`, `--mem MiB` (guest memory, default 256),
`--tmo s` (real-time limit per run), `--kenv` (extra kernel cmdline), `--dir` (Go module directory), `--tags`.

**Schedule parameters** define a run, so a replay must use the same values (printed replay commands include them):
`--chaos p` (probability, per guest clock read, of a clock jump; each jump forces a preemption), `--jump ms`,
`--step`, `--jitter` (clock advance per read), and `--at T` (**fork mode**: boot once without chaos until trigger `T`,
snapshot, restore the snapshot for every seed; `out:<text>`, `line:<text>` or `vms:<ms>`; 2 to 4x faster when the
interesting part comes late; fork-mode seeds are not comparable with boot-mode seeds), and `--clock` (below).

**Clocks (`--clock exhumo-clock-1 | faithful | explore`).** The clock is a schedule parameter like the others: it is
recorded in `run.json` (`clock`, `params.clock` and the engine header's `model`), in `summary.json`, in every
`results.jsonl` record, in replay, verify-fix and flaky results, and in printed replay commands. `replay --from` and
`verify-fix --from` reuse it, so a replay always runs under the clock that found the seed.

| clock | time comes from | default chaos | use it for |
|---|---|---|---|
| `exhumo-clock-1` (default) | every host clock call advances a seeded, jittered step; chaos jumps force preemptions | 0.05 | everything published: all gallery seeds and hashes in `docs/refs.json` are exhumo-clock-1, and `exhumo gallery` always replays under it |
| `faithful` | guest instruction count at about native speed (0.092 ns per instruction) plus a calibrated cost per syscall | 0 | replays whose timing should look like a real machine (timeouts, deadlines) |
| `explore` | guest instruction count on a slow CPU whose speed each seed draws (log-uniform, 30 to 120 ns per instruction) | 0 | hunting races that depend on how timers fall relative to the work |
| `exhumo-park-1` (opt-in) | `exhumo-clock-1`, plus a park point every `--park-every K` guest clock reads (default 4000) in every run | 0.05 | time travel and faster explain: a snapshot kept at a park point restores to the very same run |

faithful and explore are profiles of the instruction clock (`exhumo-clock-2`, `lib/clock2.mjs`). Time moves only on
guest clock reads, so a run does not depend on how fast the host is or on how the host calls the clock. They give
different fingerprints from `exhumo-clock-1`: a seed found under one clock means nothing under another. `explain`
works on `exhumo-clock-1` and `exhumo-park-1` seeds.

**Faithful snapshots: `exhumo-park-1` (opt-in).** On `exhumo-clock-1`, stopping a run to take a snapshot moves its
clock reads, so a recording with snapshots is a different run from the one the hunt found. `exhumo-park-1` makes the
snapshot points part of the schedule: at guest clock reads K, 2K, 3K, ... every run, recorded or not, asks the kernel
for a snapshot point and resumes in place the way a restore does (free pages zeroed unless `--zero-free false`, the
pending-interrupt word cleared, CPU 0's idle stack unwound, `kw_resume` on a fresh stack). Clock reads the host makes
inside the snapshot point or while restoring are free; guest reads always draw. So keeping the memory of a park point
changes nothing, and restoring it and running on gives the uninterrupted run byte for byte. Measured with K = 2000 on
20 seeds each: singleflight 398/398 park points and grpc-go #6854 273/273 restore to the uninterrupted hash and clock
read count, and every run was identical 3 times. Cost: about 35 ms per park point with zeroing (about 5 ms without).
Hashes are the clock's own (K and zeroFree are recorded in `run.json`, every result and printed replay commands);
`exhumo-clock-1` and every published fingerprint are unchanged. Boot mode only (no `--at`).

**Precision preemption (`--pp p=0.1,qmax=5000,jump=4`, opt-in, explore / faithful / `exhumo-park-1`).** A chaos jump
lands on a guest clock read, so a preemption can only fall where the program or the kernel reads the clock. With `--pp`,
at a guest clock read and with seeded probability `p`, the emulator's instruction budget is cut to a seeded `Q` in
`1..qmax`: the emulator stops exactly `Q` user instructions later, enters the kernel, and the clock it reads there has
jumped by `jump` ms, so the timer tick preempts the running task at that instruction. Everything comes from the seed and
the guest's own instruction count: same seed + parameters = same run (replays 3/3 identical). The parameters are
recorded in `run.json`, in every result (`ppParams`, and `pp: {armed, fired}`) and in printed replay commands; without
`--pp` nothing changes. `exhumo-clock-1` refuses it (its published schedules stay as they are); `explain` and `record`
do not support `--pp` seeds yet. Measured on two real CI flakes (chaos 0.05, jump 4, `p=0.1,qmax=5000,jump=4`,
Linux/arm64 VM, same images; a hit = the issue's own symptom): go-ethereum #34108 (TestUDPv5_findnodeHandling,
"attempt to send to non-existing node") `exhumo-park-1` 10/200 without and 27/200 with `--pp`, explore 19/200 and
24/200; kubernetes #144471 (TestWatchNotHangingOnStartupFailure, the nil dereference in `Cacher.watchSelector`, 1/100
natively) `exhumo-park-1` 0/400 and 1/400, explore 0/200 and 2/200 (it had been 0/600 with `exhumo-clock-1`). Every
hit replayed with the same hash 3/3.

**Deterministic SMP (`--smp N`, opt-in, clock `exhumo-smp-1`).** Without it a guest has one emulated CPU, so two
goroutines never run at the same instant: they only interleave where the kernel preempts one of them. With `--smp N`
(2..8) the SMP build of the same kernel runs N vCPUs, all on one host thread: a virtual-time scheduler always runs the
vCPU that is furthest behind (virtual time = its user instructions x `nsi` + kernel steps x `nsk` + clock reads x
`eps`) and switches vCPU at the end of a seeded quantum of `Q` user instructions (`q=2000..20000` by default), at
waits and at spin points. Everything comes from the seed and the guest's own instruction counts: same image, args,
seed and `--smp` parameters = same run, in any process (replays 3/3 identical; the scheduler's hashes are equal on
Linux x86-64 and Windows x86-64). GOMAXPROCS is set to N unless `--kenv` sets it. The parameters are recorded in
`run.json`, the engine header (with the SHA-256 of the rewritten kernel module), every result (`smpParams`,
`smpStats`) and printed replay commands; `replay --from` and `verify-fix --from` inherit them. The seed and `Q` are the
search dimensions (`--smp cpus=4,q=200..2000`). Boot mode only; not with `--clock` or `--pp`; `explain` and `record`
do not support `--smp` seeds yet. Measured (Linux x86-64, 2 cores): the flaky demo fails on 8/8 seeds with `--smp 2`
(2/12 with `exhumo-clock-1`) and its fixed build on 0/10; a ~100 ns concurrent-map-write window (two goroutines
released together, 30 rounds per run) is hit in 133/200 runs, against 15/200 natively on 2 cores and 1/20 with `--pp` on one
emulated CPU. kubernetes #144471 is NOT found: 0/584 seeds (the issue's precursor log line in 1/584), 1/100 natively.
The default timing (`nsi=3`) is a slow CPU next to the guest's timers, like `explore`; `nsi=0.23,nsk=10` matches
native per-operation timings within ~20% for compute, syscalls and mutexes (channel hand-offs stay ~3x slower), but
then the map-write window is not hit at all (0/80): a deterministic machine has none of the jitter that opens such
windows on real hardware. Costs about 1 to 3 s per seed for a Go test binary.

**A sick CI machine (`--sick gentle`, opt-in).** Exhumo's virtual machine is perfectly regular: it never stalls, its
disk is instant and it boots at the same wall-clock instant in every seed. A CI runner is not, and timing bugs with a
fixed budget (a 50 ms sleep "to wait for compaction", a 250 ms tolerance, a wall-clock phase) break only there.
`--sick gentle` adds that machine on top of the default clock or `--clock explore`, from a seeded RNG of its own: whole-guest
stalls (3/s, median 5 ms, at most 50 ms; rare ones 0.05/s, median 100 ms, at most 300 ms), busy episodes (0.1/s,
median 500 ms, at most 2 s) in which time runs 1.1x to 1.5x slower, slow disk (fsync-class calls median 1 ms, at most
50 ms; metadata and positioned I/O at most 5 ms), and a boot time anywhere in a year. The draws happen only at guest
clock reads, so a seed replays bit for bit; the profile is recorded in `run.json`, the engine header (all its
parameters), every result (`sickParams`, and the model's counters in `sick`), capsules and certificates, and printed
replay commands; `replay --from` and `verify-fix --from` inherit it. Not with `--smp`, `exhumo-park-1` or `--at`;
`explain` and `record` do not support `--sick` seeds yet; the browser viewer shows a `--sick` capsule's recording
(it replays in Node with `exhumo capsule verify`). The profile is the one a pre-registered study of 13 real CI flakes
validated: 0 symptom hits in the 4,000 fixed-build seeds run under it (and 0 in the study's 18,795 fixed-build seeds
over all its follow-up schedules), while it kept catching geth #34108 (93/1000 explore, 44/1000
default clock), etcd #22257 (8/1000) and etcd #22796 (5/2000, no fix exists).

**Schedule rotation (hunt and flaky, when no schedule option is given).** One schedule does not find every flake.
Without `--clock`, `--chaos`, `--pp`, `--smp`, `--sick` or `--at`, the seeds run under the default schedule first,
exactly as before (every published seed and hash is unchanged); only if nothing is found, the same seed numbers run
again under `--clock explore --pp p=0.1,qmax=5000,jump=4`, then `--sick gentle`, then `--clock explore --sick gentle`,
each in a sibling directory (`<dir>-explore-pp`, ...), stopping at the first that finds the failure. If the first 4
seeds of a 1-vCPU schedule all fail the same way before the test's own check (the same failure that is not the
`--match` target, or timeouts), the guest cannot make progress on one vCPU (an in-process 3-member etcd cluster never
forms: raft re-elections, "WaitMembersMatch failed: context deadline exceeded"): that schedule is stopped and the seeds
run again with `--smp 2`, then `--smp 4` (with at least 512 MiB of guest memory), which the output says. `--smp` passes are also added at the end when the
failing seeds' goroutine dumps list 50 or more goroutines. `--rotate off` keeps the default schedule only;
`--rotate explore-pp,smp2` picks the passes. A rotation costs up to four times the seeds when nothing is found.

**Test fixtures and cwd.** `go test` runs a test binary in its package directory. For a `--test` build of one package
whose directory holds non-Go files (`testdata/`, data files next to the tests; not `go.mod`/`go.sum`, hidden files,
`vendor/` or subpackages), exhumo ships them under `/src/<package path in the module>` and starts the test there (an
init that reads `/etc/exhumo-cwd`). The image stays reproducible (sorted, zero mtimes, fixed modes); fixtures are capped
at 32 MiB per image (`--fixtures-max MiB`; files past the cap are listed in a warning). `--no-fixtures` keeps cwd `/`.
A package without such files builds exactly the image it built before, so existing seeds and hashes are unchanged.

**Guest memory.** `--mem MiB` (default 256) is part of a seed's identity: it is recorded in `run.json`, in every
result record (`mem`) and in printed replay commands. Without `--mem`, a hunt (and `flaky`, `verify-fix`) checks its
first seed: if it fails with a guest memory error (Go `out of memory`, the OOM killer, `no space left on device` on
tmpfs, which lives in guest RAM) the hunt starts again at 512, then 1024 MiB, and `summary.json`/`run.json` record
`memAuto` (`tried`, `mem`, `why`). A hunt whose seeds mostly fail that way at the memory it ended with prints a
`--mem` hint.

A clock changes *which* failure a hunt finds, not just how fast. On grpc-go #6854 (gallery images, args `1 1 4 1000`)
explore separates the builds strongly: the buggy image failed in 28/40, 32/42 and 16/38 seeds (three fork points) and
the fixed image in 0/40. But the buggy failures are the sibling stack, `panic: close of closed channel` in
`grpc.(*Server).stopServerWorkers` (the hard `Stop()` after the program's 10 s `GracefulStop` deadline). None of 120
explore seeds matched the #6854 oracle (`panic: send on closed channel`, server.go:1021): on the slow explore CPU
GracefulStop hits its deadline, and the hard Stop wins the race first. To hunt that exact signature, use
exhumo-clock-1 (about 1 seed in 140, see the gallery) with `--oracle`.

**Choose fork points per workload.** With faithful/explore (chaos 0), forked seeds differ only by the seeded CPU speed
(explore) and the clock-read jitter after the fork. The speedup is (work before the fork) / (total work), so it depends on the program,
and a fork placed past the last timer-sensitive moment makes every seed the same run (grpc #6854 forked at
`out:gracefulstop after` gave one hash on all 200 seeds). Fork as late as possible while the failure rate and the
number of distinct hashes still match boot mode on about 20 seeds. Example: a singleflight race under explore failed
17/20 in boot mode, and 17/20 forked at `vms:1400` (2.3x less CPU), while `vms:1700` was already past the divergence
(11 distinct hashes, every seed failing from the prefix). A fork-mode hunt warns when 8 or more
seeds all give one hash, and suggests an earlier `--at`. `exhumo lab adapt` (experimental, below) automates this
search with exact tests against the boot distribution.

**Fast restore (instruction clock only).** Under faithful/explore, every engine process compiles a pruned kernel module
once (only the ~500 of 14252 exports the host reads; no start function for snapshot restores) and reuses it. The
instruction clock ignores host-side clock reads, so this changes no run: boot and fork hashes are identical, and
restores are about a third cheaper. `exhumo-clock-1` keeps the reference semantics (a fresh `createKernel` per run).

**Experimental: `exhumo lab`.** Research tools of the instruction-clock path engine (`lib/engine3/`), shipped as they
are: options are environment variables documented at the top of each file, output formats may change, and they are
not MCP tools.

| tool | what it does |
|---|---|
| `exhumo lab families <buggy> <fixed> <runs.jsonl> -- args` | Crash-family report: clusters failing runs by panic message and function-name stack (file:line and arguments dropped; Go test failures by test name and normalized message), replays each family's cheapest run 3 times (`REPLAYS`) and checks the hash, then runs the fixed build `FIXN` times (default 20) with the same profile and fork tree per family. Markdown (`MD=`) and JSON (`JSONOUT=`). The runs come from `lab run3` / `lab sigsearch` (records with a fork path). |
| `exhumo lab adapt <initrd> -- args` | Adaptive fork point: boot reference seeds, then the latest snapshot point whose forked seeds pass Fisher tests on the fail rate and on every failure family plus a distinct-hash collapse test; optionally a second fork level. Exit 2 if no point passes. |
| `exhumo lab sigsearch <initrd> -- args` | Signature-directed search over clock-profile knobs and seeds toward one reported stack (`ORACLE=`). |
| `exhumo lab fixedsweep <fixed> <search.jsonl> -- args` | Runs the fixed build under every profile a search used (false-positive check). |
| `exhumo lab run3 <initrd> <first> <count> -- args` | Runs seeds of one image under one instruction-clock profile, optionally forked (`AT=`). Same hashes as `exhumo hunt --clock explore`. |

**Oracle.** A run "matches" when it fails (non-zero exit, timeout, `BUG`). With `--oracle patterns.txt` it matches
only when every line of the file appears in the output, in order: that is how you hunt for *one specific* production
stack trace and ignore other failures (the gRPC case needs this: a sibling panic shows up far more often).
`--match <regex>` does the same with a regular expression.

## Coding agents

Every command takes `--format agent`: a short report with eight fixed sections (`VERDICT`, `REPRO`, `FINGERPRINT`,
`ROOT CAUSE`, `EVIDENCE`, `NEXT ACTION`, `CONFIDENCE`, `LIMITS`) that an agent can act on, with program output only
inside an `<untrusted-guest-data>` block ([spec](agent-format.md)). `--format json` documents name their JSON
Schema (`schemas/v1/`). `exhumo init --agents` adds a short "when and how to use exhumo" block to `AGENTS.md`, or to the file
`--file <name>` names (only when you run it).
`exhumo report <dir | exhumo://...>` prints the report of a saved result or of a CI proof bundle again. Guide:
[agents.md](agents.md); the same in one file: [llms.txt](../llms.txt) and [llms-full.txt](../llms-full.txt).

## Agent integration (MCP)

Any MCP client works. Add this to your client's MCP configuration (often `.mcp.json` at the repository root), or copy
`examples/mcp.json`:

```json
{
  "mcpServers": {
    "exhumo": { "command": "npx", "args": ["exhumo", "mcp"], "env": { "EXHUMO_HOME": ".exhumo" } }
  }
}
```

If the default `node` is older than 24, set `"env": {"EXHUMO_NODE": "/path/to/node24"}`.

| tool | behaviour |
|---|---|
| `build` | Go package to initrd (synchronous, seconds) |
| `hunt_start` | Starts a job and **returns its `job_id` at once**. Parameters: target, args, seeds, chaos/jump/at, `oracle_patterns`, `match`, `stop_on_first` |
| `job_status` | `state` running, done or failed; progress while running; the full result when done. `wait_seconds` (up to 60) long-polls |
| `replay` | `from_job` + `seed` reuses the hunt's parameters, args and snapshot. Returns the output (last 12 kB) and the hash |
| `verify_fix` | buggy, fixed, plus `from_job`, `failing_seeds` or `seeds`. Returns a `verdict`, or a job id after `wait_seconds` |
| `explain` | The evidence of a failing seed at once (signature, failing tests, stack frames, assertion lines, output tail, a passing contrast seed); with `minimize: true` it also starts `exhumo explain` as a job, whose `job_status` has a `progress` field (`phase`, `runs`/`budget`, `essential_jumps`) and progress lines in `log_tail` |
| `atlas_lookup` | `evidence` (stack trace, panic line, test name or issue text) against the Crash Atlas (`EXHUMO_ATLAS`, default `public:team`); returns ranked families with a verdict, fix, replay and search prior. The echoed query is returned as untrusted data |
| `certify_fix` | `buggy`, `fixed`, `args`, `seeds`, `fresh`, oracle, commits: runs `exhumo certify` as a job; the report says `PROVEN` only for a certificate of level fixed and gives the citation to put in the PR |

Tool results are `exhumo-agent/1` reports (the same as `--format agent`, with the matching tool call after `# mcp:` in
`NEXT ACTION`); pass `format: "json"` to a tool, or start the server with `EXHUMO_MCP_FORMAT=json`, for the JSON
documents described above.

Jobs are detached processes with their state on disk (`$EXHUMO_HOME/jobs/<id>/`), so they survive a restart of the
MCP server. Security: no tool runs host commands; every path must resolve inside the allowed roots
(`EXHUMO_MCP_ROOTS`, default the server's cwd and `EXHUMO_HOME`); `EXHUMO_MCP_TOOLS` restricts the tool list; and
everything that comes from the guest (output, test names, stack frames, explain text) is sanitized and returned inside
`<untrusted-guest-data nonce=...>` blocks, because a program's logs can carry prompt injections.

## CI (GitHub Actions)

`action/action.yml` is a composite action that runs `exhumo flaky`, appends `summary.md` to the job summary, uploads
`flaky.json`, `results.jsonl`, the failing outputs and the initrds as an artifact, and can comment on a PR. By
default it installs the Exhumo checkout it comes from (`npm pack` of the action's repository), so action and CLI
always match. `examples/exhumo-flaky.yml` runs it nightly and when the `CI` workflow fails on a PR (read-only token
for the hunt, a separate job posts the comment). In the source repository, `npm run test:action` runs the action's
steps locally (no Docker needed).

`action/certify/action.yml` certifies a fix on a PR: it builds the base and head commits reproducibly, runs
`exhumo certify`, uploads the certificate with both images, posts (or edits) one PR comment with the badge, the
before/after table and the certificate, and creates an "Exhumo certificate" check run (success only when proven).
See [docs/certificates.md](certificates.md).

## How it works

`lib/engine.mjs` replaces `performance.now`, `Date.now`, `crypto.getRandomValues` and short `setTimeout`s in the Node.js
process that hosts the wasm kernel. Every guest clock read advances a virtual clock by a seeded, jittered step and,
with probability `chaos`, jumps `jump` ms. A jump fires the guest's timer interrupt at a seed-chosen instruction, and
the scheduler preempts there. Nothing else in the guest can observe real time, so a run is a function of
(unkernel build, initrd, args, parameters, seed). This clock model (`exhumo-clock-1`) is the one the browser demo and
the research engine use: on the same image, all three give the same hash for the same seed (cross-check in
[docs/gallery.md](gallery.md#one-engine)). The engine creates each kernel with only
`initrd`, `cmdline` and `memoryMiB`: passing `jit: true` or a precompiled kernel module would change the clock reads
made while the kernel boots, hence every seed. `--clock faithful|explore` selects the instruction clock instead
(`lib/clock2.mjs`): only the guest's monotonic clock reads move time, computed from the emulator's user-instruction
count, idle sleeps, a per-read epsilon and, for faithful, a per-syscall cost (`lib/syscost.mjs`: pure-wasm
trampolines on the kernel's `sys_call_table`, so no JS frame is added and snapshots are unchanged). In fork mode the
count continues from the restored memory, and the seeded CPU speed applies after the fork only. `exhumo-clock-1` stays
the default and is the clock every published seed and hash in `docs/refs.json` was produced with.

Every engine process checks that the installed unkernel is the pinned build (`lib/unkernel-pin.mjs`: version
`0.3.0-261129-61519ce`, `unkernel.wasm` SHA-256 `041e9575…22270e9`) before it boots anything. `lib/hunt.mjs` gives each
chunk of seeds to a fresh child process (bounded memory, one V8 warm-up per chunk). The engine is a frozen
fork of unkernel (`engine/`: the upstream tarball vendored byte for byte, plus reviewable patch files, applied and
verified at install, offline; [docs/engine-interface.md](engine-interface.md)). The patches fix a kernel leak
(without it, every finished kernel stays reachable through parked JSPI stacks and long hunts get OOM-killed; v2 also
covers kernels the host stops) and make the guest JIT independent of V8's GC timing. The guest's `/init` is a 64 KB freestanding program (`assets/init.c`, built
against the kernel's nolibc, no libc linked).

**Reproducible builds.** `exhumo build` runs Go with `-trimpath -buildvcs=false -ldflags=-buildid=`, `GOFLAGS` reset
(use `--tags` for build tags, `EXHUMO_GOFLAGS` to add flags on purpose), `GOARM64=v8.0`, `CGO_ENABLED=0`,
`GOTOOLCHAIN=local` and `SOURCE_DATE_EPOCH=0`, and writes the initrd with entries sorted by path, inode, uid, gid and
mtime all 0, and a gzip header with mtime 0. The four gallery cases built from two different checkout paths, with
separate Go build caches, `HOME` and `TMPDIR`, gave identical SHA-256 for all eight images.

## Output layout

```
<out>/results.jsonl   one record per seed: seed, clock, status ok|FAIL|TOUT, match, hash, exit, sig (panic line), tests, cpu, output
<out>/run.json        initrd + sha, args, clock, parameters, engine header (clock model, unkernel version + wasm digest, node)
<out>/summary.json    firstMatch (+ replay command), matchSeeds, failSeeds, byTest, bySignature, cpu/wall
<out>/out/seed-N.txt  full guest output of failing / matching seeds
<out>/snap            fork-mode snapshot (about 20 MB), reused by replay --from
```

## Limitations

- **Python / Node.js** (opt-in, [docs/runtimes.md](runtimes.md)): compiled Python packages need a musllinux aarch64 wheel; Node.js compiled addons are left out; every extra process or worker is another interpreter start in the guest.
- **Guest architecture**: static linux/arm64 only. No dynamic linking and no cgo, except for `-race` builds (cgo for the race runtime only, linked statically with an aarch64 C cross compiler).
- **Speed**: about 0.3 to 2 CPU-seconds per run for a small Go program; virtual time runs about 10x dilated under chaos 0.05.
- **Seeds are binary-specific.** A seed is a schedule of *one* image. Changing code, Go version, build flags or args (including `-test.run`) changes what a seed does. Your own build of the flaky demo may fail on different seed numbers than the example output above. That is also why `verify-fix` is statistical: it runs the failing seeds plus K fresh ones and reports P(all pass by luck).
- **Determinism scope**: verified in-process, across processes, from snapshot files, and across checkouts on Linux x86-64 with Node.js 24. Cross-machine reports are what the gallery is for: a mismatch is a bug.
- **Determinism and the unkernel build**: replay hashes depend on the exact unkernel build, whose kernel build id is part of the schedule. That is why Exhumo ships a frozen fork of unkernel (`engine/`), pins `unkernel.wasm` by SHA-256 (`lib/unkernel-pin.mjs`) and refuses another build unless `EXHUMO_ALLOW_UNPINNED=1`: on a different build, published seeds and hashes mean nothing. `tools/upstream-watch.mjs` reports what a new upstream release would change.
- **No network and no disks** in the guest beyond loopback. Stub external dependencies inside the guest (`--file /guest/path=host` ships fixtures; `contrib/capture-redact` has a capture/replay prototype). Fork mode refuses in-flight virtio/vsock state.
- **Fork mode changes the distribution**: there is no chaos before the trigger. Validate a fork point against boot mode on about 40 seeds.
- **Preemption points come from guest clock reads and timer ticks.** Go programs read the clock constantly, so their races are found quickly. Tight syscall-free C loops get few preemption points and may need a higher `--chaos` or a longer workload.
- **explain** needs tens to about 120 runs, and fragile failures (where removing early jumps changes everything after them) are only minimized near the failure ("anchored" mode). Goroutine attribution needs `llvm-dwarfdump`, file:line needs `llvm-symbolizer`.
- Memory: about 300 to 350 MB RSS per engine process, and flat across seeds thanks to the leak fix: 8 seeds of a
  512 MiB guest in one process stayed at 297 to 352 MB, where unpatched unkernel grew from 333 to 640 MB (about
  +50 MB per seed, more for guests that touch all their memory). Seeds still run in chunks of at most 20 per process
  (8 for guests above 256 MiB) as a second line of defence. The end-to-end tests check this, and the RSS test
  checks runs the host stops: 6 timed-out seeds of a 512 MiB guest leave no kernel alive after each seed (fix v1
  pinned one, about 520 MiB) and RSS flat.

## Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md). New reproductions for the gallery are the most useful contribution. The
tests, the release tools and the VS Code extension live in the source repository, not in the npm package.

## License

Exhumo's own code (CLI, engine harness, MCP server, GitHub Action, examples) is licensed under the Apache License 2.0 ([LICENSE](../LICENSE), [NOTICE](../NOTICE)). It depends on unkernel (`MIT AND GPL-2.0-only` per its
package.json), which embeds the Linux kernel (GPL-2.0) and BusyBox (GPL-2.0). The npm package bundles that engine:
a frozen fork of unkernel 0.3.0 (`node_modules/unkernel`, with Exhumo's patches in `engine/patches`), so
`npm install` fetches nothing for it. The GPL source notices and the source download notice are in `engine/gpl/`; see
[licensing.md](licensing.md) and [THIRD-PARTY.md](../THIRD-PARTY.md).
