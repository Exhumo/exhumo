# Changelog

## Unreleased

### `exhumo init --agents` writes AGENTS.md

- `exhumo init --agents` writes its instruction block into `AGENTS.md` only (the vendor-neutral file most coding
  agents read). `--file <name>` writes it into another file instead: a relative path inside the repository (an
  absolute path or `..` is refused); run it once per file. `--only` is gone (refused with a hint), and `--mcp` now
  writes `.mcp.json` and `.vscode/mcp.json`. No tool-specific file is written by default any more, and the docs no
  longer name them. No change to any fingerprint: the block's text and version are unchanged.

## 0.5.0-rc.6 (2026-12-04)

Beta candidate. Python and Node.js runtime images start again (refused since rc.3), and the first run no longer
needs a manual step on an older Node.js or without Go. No change to any published fingerprint (gallery grpc-go #6854
seed 138 `860a2ea8aa97` / fixed `200ebbec5256`; flaky demo seed 2 `6514aa287864`).

### Runtime images start again

- Runtime images (Python, Node.js) start again: the start check added in 0.5.0-rc.3 read only the first cpio archive
  of an initrd, so every layered image (runtime layer, then the application layer with `/prog`) was refused with
  "the image does not start: it has no /prog" by `flaky`, `hunt`, `verify-fix` and `certify`. `extractFromInitrd`
  now reads every concatenated archive, the last entry of a name winning as in the kernel's unpacking. Go images are
  one archive: unchanged, and no published fingerprint changes. Test in `test/rt.mjs`.

### First run: no manual step on an older Node.js, Go, or a wall of guest output

From a first install of 0.5.0-rc.4/rc.5 on a Mac with Node.js 22 and no Go. No change to any fingerprint (gallery
grpc-go #6854 seed 138 `860a2ea8aa97` / fixed `200ebbec5256`; flaky demo seed 2 `6514aa287864`): what is hashed is
unchanged, only what is printed.

- **Node.js older than 24** (lib/node-gate.mjs; bin/exhumo.mjs is now a small ES2020 launcher, the command line moved
  to lib/main.mjs): instead of refusing, exhumo looks for a Node.js 24+ on the machine (`EXHUMO_NODE`, verified
  downloads in `~/.exhumo/node`, nvm, fnm, volta, asdf, mise, n, Homebrew, `node24` / `node-24` and every `node` on
  the PATH) and re-executes the command under it, saying so in one line. With none, it offers a one-time download of
  the official Node.js 24 for the platform from nodejs.org into `~/.exhumo/node/`, checked against the release's
  SHASUMS256.txt before it is unpacked (a mismatching archive is deleted, never unpacked or run). It asks first on a
  terminal; `--yes` accepts; without a terminal it does not download unless accepted; in CI never, unless
  `EXHUMO_NODE_AUTO=1` (`EXHUMO_NODE_AUTO=0` turns it off everywhere). `EXHUMO_NODE_MIRROR` points at a mirror with
  nodejs.org's layout. Downloads honour `HTTPS_PROXY` / `NO_PROXY`. `exhumo doctor` says when the Node.js was picked
  automatically. package.json `engines` is now `>=18` (the launcher's floor), so npm no longer prints EBADENGINE on
  Node.js 20 or 22.
- **No Go**: `exhumo doctor`, `build`, `flaky` and `hunt <pkg>` say how to get Go for the platform (macOS: `brew
  install go` or the go.dev installer; Windows: `winget install GoLang.Go`; Linux: the go.dev archive or the
  distribution's package) and that replaying the gallery or a shared capsule needs no Go, instead of a
  `go install golang.org/dl/...` hint that itself needs Go. New `exhumo setup go [1.26|go1.26.11]`: the official Go for
  the platform into `~/.exhumo/go/<version>` (an SDK directory exhumo already searches), SHA-256 checked against
  go.dev's release list; with no `go` on the PATH, builds use the newest installed SDK. `EXHUMO_GO_MIRROR` for a
  mirror.
- **Quieter output** (lib/console.mjs): `replay`, `gallery replay` and `hunt` print a short result block first:
  verdict (with the exit code), seed, hash, the first panic / fatal error / data race / failing test line and its
  file:line (runtime and testing frames skipped), the console file. The guest console comes after it, without the
  engine's own lines (`KA_DONE status=...`, kernel messages such as `reboot: Power down`, `init: lo up`): all of it
  when the run failed and it is short (40 lines), otherwise its last 10 lines and the file; `--console` prints all of
  it (hunt: the first matching seed's). Display only: the raw console file and the output hash are the engine's, as
  before. `--json` and `--format agent` are unchanged except for additions: `failure` ({line, at, func}) in replay and
  in hunt's `firstMatch`, which also gets `exit`.
- Display text that changed: replay's trailer `--- exhumo replay: seed S ...` is now the first line
  `exhumo replay: seed S STATUS (exit N), hash H ...`; the gallery's `reproduced bit for bit` line is first; hunt's
  `first matching seed: S (hash H)` / `replay:` lines became the `exhumo hunt: FOUND seed S ...` block at the top.

## 0.5.0-rc.5 (2026-12-04)

Two schedules from the sick-CI capture study, now part of the product: a seeded "sick CI machine" and automatic
`--smp` when a test cannot make progress on one vCPU, both in a default schedule rotation of `hunt` and `flaky`.
No change to any published fingerprint (gallery grpc-go #6854 seed 138 `860a2ea8aa97` / fixed `200ebbec5256`; flaky
demo seed 2 `6514aa287864`): runs without `--sick` never load the new model, and the rotation starts with the default
schedule, unchanged.

### `--sick gentle`: a sick CI machine (lib/sick.mjs)

- Seeded, deterministic timing perturbations on top of the default clock or `--clock explore`: whole-guest stalls
  (<= 50 ms; rare ones <= 300 ms), busy episodes with a slowdown of at most 1.5x, slow disk (fsync-class <= 50 ms,
  metadata and positioned I/O <= 5 ms, counted by weight-0 syscall trampolines) and a seeded boot time of day. Its own
  RNG, drawn only at guest clock reads: a seed replays bit for bit, and the engine's own draws are unchanged.
- The model ("sick-1") and the gentle profile are the study's, ported as is: the study's hit seeds give the same
  hashes under the product (geth #34108 explore seed 2 `12525aaee68b`, default seed 14 `9e2b84977e96`; etcd #22796
  default seed 466 `8174ac76f35a`, explore seed 792 `8b7d2722d904`).
- Recorded in `run.json` (`params.sick`), the engine header (every model parameter), every result (`sickParams`, and
  the model's counters in `sick`), capsules (exhumo.capsule/2 `run.params.sick`; the capsule guard accepts only the
  known profile) and certificates, and printed replay commands; `replay --from` and `verify-fix --from` inherit it.
  The browser viewer shows a `--sick` capsule's recording (Node replays it: `exhumo capsule verify`).
- Refused with `--smp`, `exhumo-park-1` and `--at`; `explain` and `record` refuse `--sick` seeds for now.

### Default schedule rotation in `hunt` and `flaky` (lib/rotate.mjs)

- With no schedule option, the seeds run under the default schedule first; if nothing is found, the same seed numbers
  run again under `--clock explore --pp p=0.1,qmax=5000,jump=4`, `--sick gentle` and `--clock explore --sick gentle`
  (sibling directories `<dir>-<schedule>`), stopping at the first that finds the failure. The output lists every
  schedule tried; `summary.json` and `flaky.json` carry `rotation`. `--rotate off` keeps the default schedule only;
  `--rotate <ids>` picks the passes. Any schedule option (`--clock`, `--chaos`, `--pp`, `--smp`, `--sick`, `--at`...)
  turns the rotation off.
- Automatic `--smp`: when the first 4 seeds of a 1-vCPU schedule all fail the same way before the test's own check
  (the same non-target failure, or timeouts; without `--match` a starvation marker such as `WaitMembersMatch failed`,
  `context deadline exceeded` or a test timeout is also required), the schedule is stopped and the seeds run again
  with `--smp 2`, then `--smp 4`, said plainly in the output. An `--smp` pass that starts the same way ends the `--smp`
  passes (not a 1-vCPU problem). Guest memory errors are left to the memory sizing. `--smp` passes are also added
  when a failing seed's goroutine dump lists 50 or more goroutines (or ids from 1000).
- Guest memory sizing: `panic: failed to create WAL` (etcd preallocates its WAL segments in the guest's tmpfs) counts
  as a guest memory error, so such a hunt moves to 512, then 1024 MiB by itself.
- `--smp` passes size their own guest memory, starting from the memory the 1-vCPU schedule settled on and at least
  512 MiB (more vCPUs need more): an `--smp` run whose program exits without printing anything counts as a guest memory error (seen at
  256 MiB on etcd #21980; the same seeds pass at 512 MiB), so the sizing moves up instead of reporting failures.
- `hunt` records why a schedule was stopped (`stopReason` in `summary.json` and `run.json`).

### Probes and the quarantine lane

- verify-fix's and certify's schedule probe also tries `--sick gentle` and `--clock explore --sick gentle`.
- The quarantine lane rotates `sick-gentle` too (default, explore, explore-pp, sick-gentle); its hunts run with
  `--rotate off` (the lane does its own rotation).

## 0.5.0-rc.4 (2026-12-03)

Security fixes for hostile inputs, publication hygiene, and a hidden preview of mechanism rules and focused-harness
templates. No change to any published fingerprint (gallery grpc-go #6854 seed 138 `860a2ea8aa97` / fixed
`200ebbec5256`; flaky demo seed 2 `6514aa287864`) and none to the engine fork (every file's sha256 in
`engine/fork.json` is unchanged).

### Security: capsules, certificates, bundles, the viewer and connectors are strangers' input (F1-F15)

- **F1** A capsule's file names (gallery case, park points, blob names and files, runtime cache key) must be plain
  names: `capsule unpack` and `capsule verify` wrote files outside their directory (`lib/capsule-guard.mjs`).
- **F2** A capsule's schedule may carry only the parameters exhumo writes: `capsule verify` passed engine options
  such as `snapfile` (a file written anywhere), `outdir` or `match` to the engine as is.
- **F3** A capsule's seed, hashes and numbers are type-checked and its blobs must lie inside the file; printed replay
  commands quote every value, and a capsule may only carry a gallery replay command.
- **F4** `check-cert --rebuild` refuses build recipes that are flags, paths or toolchain programs: a package
  `-toolexec=sh -c ...` ran any command on the host. Commit, package, subdir, tags and Go version are checked,
  `git archive` gets `--end-of-options`, and `build` refuses a package path that starts with `-`.
- **F5** `check-cert` checks the certificate's schedule and failure regex before any run.
- **F6** A proof bundle's seed, hash, schedule, image and package never reach REPRO or NEXT ACTION unchecked
  (integers, hex, a known clock, plain relative names, quoted); a malformed test prints no command.
- **F7** Viewer: `?capsule=` and blob URLs stay in the page's directory (`/\host/x` and tab-split URLs loaded a capsule
  from another origin).
- **F8** Viewer: a Content-Security-Policy (own scripts, the inline notice by hash, own-origin fetches); timeline
  values are numbers, never HTML; the issue link is http(s) only (no `javascript:`).
- **F9** Quarantine sources fill only their own token variables, in headers only, sent over https to the vendor's API
  host (GitLab: gitlab.com, `CI_SERVER_HOST` or `EXHUMO_GITLAB_HOSTS`): a `${VAR}` anywhere in a URL could carry a
  secret to any host.
- **F10** Notification URLs take a repository, PR number or PagerDuty id from an incident only when plain; a failed
  request's error no longer carries the filled URL.
- **F11** `site/metrics.json` names no build machine path.
- **F12** A park point inflates to its recorded size at most (a 600 KB blob became 1.2 GB of host memory during
  `capsule verify`); a capsule may ask for at most 4 GiB of guest memory (`EXHUMO_CAPSULE_MAX_MEM` raises it).
- **F13** `check-cert` says that an unpinned signature proves nothing about the signer.
- **F14** Atlas: the free-text identifier scans are linear (a 200 KB paste took a minute, 1 MB twenty); same result
  on all atlas and fixture texts.
- **F15** No single quote (ASCII or typographic) in a capsule's args, kenv or `--at`, a bundle's args or a dropped
  capsule's file name: PowerShell ends a `'...'` string there, so a pasted replay command ran the rest.
- `test/security.mjs` (in `npm test`): a corpus of hostile inputs for each of the above, and `--fuzz N`, a seeded
  capsule fuzzer (every mutation is refused or unpacks inside its directory).

### Publication hygiene

- **Vendored engine without the renderers.** `engine/upstream/` holds upstream's npm package without
  `dist/virgl.wasm` and `dist/kwvk-naga.wasm` (no corresponding source for them), re-packed deterministically;
  `engine/fork.json` records both the package as published and the stripped one (`engine/apply.mjs --strip`,
  `--check --original`).
- **GPL corresponding source** reassembled byte for byte (`199a1c4a…`, 164 MiB); the written offer is no longer inside
  the archive and names its sha256. `check-gpl-source.mjs --channel repo` also scans the git history.
- `tools/check-hygiene.mjs` (in `npm test` and `tools/release.sh`): no former project name outside this file's rename
  history, neutral wording, no local paths, personal emails, secrets or licence key bytes, no embargoed family names.
- The pre-0.2.0 aliases are gone: `HEISEN_*` environment variables, the `.heisen/` work directory fallback, the
  `heisen-clock-1`/`-2` clock ids and the `heisen-proof/1`/`heisen-verify/1` schema ids (nothing was ever published
  under them).
- `tools/release.sh` is a rehearsal by default (the GPL check in npm mode), `--release` is the gate (the written
  offer must be filled in); it no longer takes prepack's output for the tarball's name.
- `package.json`: author, repository, homepage and bugs URLs.
- The capsule guard and the proof bundle report accept the current clock ids only.

### Preview: mechanism rules and focused-harness templates (hidden, unvalidated)

- `exhumo rules list | match <dir>`: mechanism families (close during use, double close, send on closed channel,
  lock order, WaitGroup misuse, ...) with a Go source detector, a seed-budget search plan over the deterministic
  schedules, and an explanation in English and French. `exhumo template list | <lib> <pattern> -o dir`: one Go test
  per race window of a library, with a watchdog and its parameters as constants (docs/rules.md).
- Not in `exhumo --help`. `EXHUMO_RULES=1` adds, on stderr after `hunt` or `flaky`, the schedules to try for the
  best-matching validated family (`EXHUMO_RULES=all`: unvalidated ones too); without it nothing changes, and with it
  the search, stdout and the exit code are the same. Every family and template is `unvalidated` until a held-out
  result exists: so far a suggestion, not a claim.

## 0.5.0-rc.3 (2026-12-03)

Fixes from the rc.2 fresh-eyes audit. No change to any published fingerprint (gallery grpc-go #6854 seed 138
`860a2ea8aa97` / fixed `200ebbec5256`; flaky demo seed 2 `6514aa287864`).

### An image whose program never starts (N1)

- **build refuses a package that is not main without `--test`**: its `go build` output is a package archive (`ar`),
  not a program, and rc.2 wrapped it into a 0.0 MB image. The error names the command to run
  (`exhumo build ./pkg --test -o ...`), exit 64, nothing written. A build output that is not an aarch64 ELF is never
  wrapped.
- **hunt, replay, verify-fix and certify detect it**: an image whose `/prog` is a package archive, empty, an
  x86-64 binary or missing is refused before any run (explain refuses it too), and a guest whose `execve` of the program fails
  (`execve: errno=N`, exit 127) stops at the first seed. Both print `the image does not start: <reason>` and exit 5:
  never `NOT FIXED`, a failing seed, a certificate or an explain suggestion. The agent format says
  `VERDICT: IMAGE DOES NOT START`; the JSON error document has `imageDoesNotStart`, `reason`, `hint`. verify-fix
  `--from` a hunt whose seeds all failed that way refuses too.

### Closing the loop

- **verify-fix FIXED names certify**: `next: exhumo certify <buggy image> <fixed image> -- <args>` on the images it
  ran (a schedule inherited from the hunt is passed on; one its probe chose is left to certify's own probe).
- **P(luck) is never 0**: the value in scientific notation (`1.8e-13`), or `< 1e-20` below that; a buggy build that
  failed every run counts as failing runs/(runs+1) of them. Text, agent format, UI and proof page.
- **Run it yourself** in the viewer and in `capsule inspect` is `exhumo capsule verify <capsule>` and
  `exhumo capsule unpack <capsule>` (a gallery case: its `gallery replay`), never the reporter's image file.

### Runs page and help

- verify-fix's and certify's schedule-probe runs (`probe/<schedule>`, `buggy-probed`) are listed apart, not as hunts;
  the Runs page counts failing seeds of real hunts only.
- A race-detector explain card says `data race: goroutines G8 and G9 at bank.go:8` and `race detector`, not
  "8 interrupted ... 0 jumps" (N6).
- `verify-fix --help` and `certify --help` describe the schedule probe and `--probe off`; `flaky --help` mentions
  `--smp 2` and `-race` (N5).

## 0.5.0-rc.2 (2026-12-03)

Fixes from a fresh-eyes audit of the first hour. No change to any published fingerprint (gallery grpc-go #6854 seed
138 `860a2ea8aa97` / fixed `200ebbec5256`; flaky demo seed 2 `6514aa287864`).

### explain and fix verdicts

- **explain names the racy line**: a `_test.go` frame, `_testmain.go`, `testing.*` or `main.main` is never the root
  cause; race groups whose interrupted goroutine is in non-test code rank first; when only test code remains the
  report says "Location uncertain (candidates: ...)" and NEXT ACTION says inspect, not edit. The text report starts
  with a ROOT CAUSE line. On a `WARNING: DATA RACE` seed, explain says DATA RACE and uses the race report's access
  instead of "a plain bug, not a race"; the flaky report labels such a test "data race". Older reports are
  re-attributed when read.
- **One fix verdict in every format**: text-mode verify-fix says FIXED only with P(luck) <= 0.001, else FIXED (WEAK
  EVIDENCE) with the runs needed and the command (exit codes unchanged).
- **A path to PROVEN**: when the buggy rate is too low, certify and verify-fix first probe `--smp 2` and
  `--clock explore --pp` on the buggy image (10 seeds each, never part of the claim) and use a schedule that fails
  much more often (`--probe off` to skip; recorded in the certificate). Otherwise certify says how many runs a proof
  needs and how to raise the rate.

### Plans, command line, dashboard, share, docs

- **Plan messages**: short, plain and verdict-neutral ("The certificate and summary.md are saved locally. The Team
  plan ($99 per org per month) adds ..."). A directory with no git remote is `local`, not private: `badge.svg` and
  `comment.md` are written. The demo and directories without a remote never take the Free quarantine slot;
  `exhumo quarantine release <repo>` frees it.
- **Strict command line**: an unknown option is refused with a suggestion (`--seed`: did you mean `--seeds`?),
  exit 64; a test command without `--` in front gets the exact command to type; a missing image says "image not
  found"; a run where nothing fails lists next steps (more seeds, `--smp 2`, explore/`--pp`, `-race`, quarantine).
  `exhumo` alone prints a short overview, `<command> --help` one command, `exhumo help all` the full reference;
  an unknown command gets "did you mean". `gallery replay` echoes the real image path.
- **Dashboard counts**: the runs certify, verify-fix and flaky make for themselves are not hunts; the hunts of one
  test (plain, `-race`, another image name) are one bug; certificates are listed on the Runs page and a PROVEN one
  counts as fixed with proof; hours saved is labelled an estimate and counts ingested failures only.
- **share**: a folder you can host or attach (nothing is uploaded); no link, tier or retention is promised; the
  snippet's "run it yourself" commands need only the capsule (`exhumo capsule verify` / `unpack`); the viewer
  opened from a file says to serve the folder.
- **README and docs**: version-agnostic global install (`npm install -g ./exhumo-*.tgz`) for Go developers,
  measured timings, certify and share in the quickstart, a glossary of fix verdicts, the missing commands, the true
  licence sentence (the engine is bundled; GPL notices in `engine/gpl/`), no repo-only paths in user docs.

## 0.5.0-rc.1 (2026-12-03)

### Engine: frozen unkernel fork, layer boundary, GPL source check

No change to any published fingerprint (gallery grpc-go #6854 seed 138 `860a2ea8aa97` / fixed `200ebbec5256`; flaky
demo seed 2 `6514aa287864`; `--smp` phase-1 reference smptest tiny 30 seed 1 full `b3a8649c0f7b`): the fork is
byte-identical to the unkernel that the old postinstall produced, minus two renderer wasm files no run loads.

- **`engine/`**: the upstream unkernel 0.3.0-261129-61519ce npm tarball vendored byte for byte (sha256 and npm
  integrity in `engine/fork.json`) and our changes as patch files (`engine/patches/series`: 0001 leak fix v2, 0002/0003
  JIT determinism, 0004 drop `virgl.wasm`/`kwvk-naga.wasm`) instead of string surgery in `lib/patch-unkernel.mjs`.
  `npm ci` takes unkernel from the tarball (offline, no registry); `engine/apply.mjs` (postinstall) applies the
  missing patches and verifies every file; the npm package bundles the patched fork (needs no install script).
- **Layer boundary**: `engine/index.mjs` is the only way from Exhumo's layer to the engine (enforced by
  `test/engine.mjs`); the SMP rewriter, its thunks and the fast-restore pruner moved to `engine/` (same bytes); the
  in-thread CPU runner is derived in `engine/smp/cpu-runner.mjs` and pinned by sha256. Spec:
  `docs/engine-interface.md`.
- **Licensing**: `docs/licensing.md` (what ships where, what must go with it, questions for counsel);
  `tools/check-gpl-source.mjs` finds every copy of the engine wasm in a distribution by content and checks that its
  GPL text and source notices (`engine/gpl/`) travel with it; the share viewer bundle now carries them;
  `tools/release.sh` refuses a release while the written offer is a template.
- **`tools/upstream-watch.mjs`**: reports what a new upstream release changes (files, patches, interface, hashes);
  never upgrades. On 0.3.0-261202-b033dc7: another kernel build (every hash would change), 0001 and 0003 do not apply.
- On top of the capsule work: `lib/smp/core.mjs` (the browser's scheduler too) takes the hook thunks from
  `engine/smp/thunks.mjs`; the share viewer bundle carries `engine/smp/wasmrw.mjs` and `engine/smp/thunks.mjs` at the
  same relative place as in the package (`viewer/../engine/smp/`, `LIB_FILES` in `lib/share.mjs`);
  `lib/share-trace.mjs` and `lib/capsule-park.mjs` load the SDK through `engine/index.mjs` (no exception left in the
  boundary check).

### The capsule is Exhumo's single object (`exhumo.capsule/2`)

No change to any published fingerprint (gallery grpc-go #6854 seed 138 `860a2ea8aa97` / fixed `200ebbec5256`; flaky
demo seed 2 `6514aa287864`): the hunt / replay path does not load the capsule code. `lib/smp/detsmp.mjs` is split into
`lib/smp/core.mjs` (the scheduler and hooks, no Node.js import) and its Node side; `--smp` hashes and scheduler
statistics are unchanged. `lib/syscost.mjs` builds its trampoline names without `Buffer` (the same bytes).

- **`exhumo.capsule/2`** ([docs/capsule.md](docs/capsule.md), `lib/capsule.mjs`, `schemas/v1/capsule.schema.json`):
  one file (`EXHCAP02`, header, blobs with their SHA-256) or a split directory. It carries any clock configuration
  (`exhumo-clock-1`, `explore`, `faithful`, `exhumo-park-1`, `--pp`, `--smp` with the rewritten SMP kernel's hash, fork
  mode), Python / Node.js runtime images as a runtime layer and an application layer (`--no-runtime`: the runtime
  layer by reference, back from the exhumo cache), other seeds of the same image and schedule, and optional
  `exhumo-park-1` park points that restore to the same run (`--snapshots K`). A run id names the run.
  `exhumo.capsule/1` capsules still load and replay everywhere (`--capsule-format 1` still writes them).
- **`exhumo capsule inspect | verify | unpack | pack`**: verify re-executes with the reference engine under the
  capsule's clock (`--all` its other seeds, every park point restored to the end, `--trace` the viewer's code too).
- **`exhumo share`** shares any run (every clock, `--pp`, `--smp`, fork mode, runtime images) and any capsule. The
  viewer replays `explore` / `faithful` (with `--pp`) and `--smp` capsules in the browser: the bundle carries
  `lib/clock2.mjs`, `lib/pp.mjs` and `lib/smp/*` themselves; `--smp` runs its vCPUs on the engine worker's thread
  through JSPI (the SMP kernel is rewritten in the tab and checked against the capsule), on a cross-origin isolated
  page (`coi-sw.js` provides it on hosts without COOP/COEP). Park and fork-mode capsules show the recording and say why.
- **Certificates**: `certify` writes `capsules/buggy.capsule` (the failing seeds) and `capsules/fixed.capsule`, named
  in `certificate.json` (`capsules`: file, SHA-256, run id); `check-cert` re-runs from them alone (`--capsules`,
  `--from-capsules`). `--no-capsules` skips them.
- **Crash Atlas**: families carry their canonical capsule (`capsule`: run id; the four gallery families);
  `exhumo atlas build-site --capsules <dir>` adds "Replay in your browser" to their pages.
- **Dashboard** (`exhumo ui`): capsules under `.exhumo/` are listed (headers only) and linked to their hunt;
  `/api/capsule`. The quarantine lane's captures are shared with `exhumo share`, so they are capsules.
- Tests: `node test/capsule.mjs` (every clock end to end on the flaky demo), `python3 test/capsule-browser.py <bundle>`
  (headless Chrome: the browser's hash equals Node's).

### Quarantine lane (`exhumo quarantine sync|run|status`, opt-in)

No change to any published fingerprint: nothing here touches the engine; the lane's default schedule is the hunt default.

- Reads the quarantine / flaky list of Trunk, BuildPulse, Datadog Test Optimization, Buildkite Test Engine and GitLab
  (test failure history), a plain list file, or JUnit / go test -json history; recorded fixtures only in the tests.
- Each run gives the listed tests a seed budget, schedules rotating (exhumo-clock-1, explore, explore + `--pp`); seeds
  are never repeated and lost ones are re-queued (`.exhumo/quarantine/state.json`). Captures are replayed, explained,
  shared and reported through the result card (incident source `quarantine`, dashboard "Caught from quarantine");
  a build that passes the captured seeds is certified.
- `exhumo connect quarantine`: a scheduled GitHub Actions workflow (state kept in the Actions cache, never for forks'
  code) or a GitLab job. Plans: Free 1 repository and 150 seeds a day, Team 25 and 3,000, Business unlimited and
  20,000, as notices. Measurement in docs/quarantine.md.

### Plug & play setup, dashboard in `exhumo ui`, plans

No change to any published fingerprint (gallery grpc-go #6854 seed 138 `860a2ea8aa97` / fixed `200ebbec5256`; flaky
demo seed 2 `6514aa287864`): nothing here touches the engine.

- **`exhumo connect`** detects the repo (CI from the CI's environment, then `.github/workflows/`, `.gitlab-ci.yml`,
  `.circleci/`, `.buildkite/`, `Jenkinsfile`, then the git remote; languages; test workflows) and says what is
  connected and what to run next. **`exhumo connect github|gitlab|slack|teams|jira|linear|webhook`**: one command
  writes the CI workflow (GitHub: follows the repo's test workflows by name, least-privilege jobs, PR comment + check
  run, no secret; GitLab: a `.post` job file and one `include:` line, MR note + commit status) and `.exhumo/config.yml`
  (environment variable names only), and gets the credential: OAuth device flow (RFC 8628) when an OAuth app's client
  id is set, else a pasted token read hidden from the terminal or a pipe, stored in `~/.exhumo/credentials.json`
  (mode 600; refused inside the repository). `.exhumo/.gitignore` keeps work dirs out of git. `--dry-run`,
  `--no-login`, `--force`, `--print` (the manual steps, as in 0.3).
- Sane defaults: without `.exhumo/config.yml` nothing is targeted (0.3 planned Slack and Jira requests against
  placeholders); `connect` sets `dry_run: false`, a request still needs `--send`. The GitHub Actions snippet used an
  input the Action does not have (`log:`): fixed. `exhumo ingest` says why a job could not run here and what a planned
  job needs. `exhumo notify` with no incident sends the newest local hunt.
- New outputs: GitHub check run (`github-check`, test failures only) and GitLab commit status (`gitlab-status`).
- **Result card** (`lib/integrations/out/card.mjs`, `assets/ui/card.css`): one model for PR/MR comments, check runs,
  Slack, Teams, the dashboard and pages that show one result, with the proof ladder (Found, Reproduced, Explained,
  Fixed with proof); the flaky summary posted by the Action carries the same ladder line.
- **Dashboard in `exhumo ui`** (`/dashboard/`; `exhumo dashboard` opens it there, `--standalone` keeps the old
  server): incidents and local hunts; from failure to proof (by crash family), week by week, hours saved (an estimate
  from `dashboard.time_saved` in the config), latest results as cards, a glossary. Checked in headless Chrome at
  1366 and 390 px.
- **Plans** (`lib/plan.mjs`, `exhumo plan`, `docs/plans.md`): Free / Team / Business from an offline-verified Ed25519
  licence (`exhumo plan --activate`, `EXHUMO_LICENSE`). The engine is never limited. Gated parts are previews or
  notices, never errors: Jira, Linear, PagerDuty and webhook requests are built and kept as previews on Free; the
  dashboard keeps 14 / 90 / 400 days and says what older history is on disk; `certifyGate()` for certificates on
  private repositories.
- Tests: `test/integrations/contract.test.mjs` (every output through `send()` against recorded vendor fixtures,
  `fetch` blocked; device flows; a CI log by URL), `test/integrations/setup.test.mjs` (detection, files, credentials,
  licences, gates, the dashboard model and server).

Python and Node.js test suites, opt-in by the command after `--` (`lib/rt/`, `docs/runtimes.md`). No change to any
published fingerprint: Go/C/Rust commands never reach the new code, and the engine applies the new output patterns
only to outputs that carry the runtime fork marker.

- **`exhumo flaky|hunt|build -- pytest ... | python -m pytest ... | python x.py | node --test ... | npx jest|mocha|vitest ...`**:
  builds a layered initrd: the runtime (official `python:X.Y-alpine` / `node:N-alpine` arm64 image pinned by manifest
  digest, blobs checked by sha256, filtered to the interpreter, stdlib and shared libraries, cached by hash) ++ an
  application layer (`/init`, the new runner `assets/runner-aarch64` built from `assets/runner.c` with nolibc,
  `/etc/exhumo-{argv,env,cwd}`, the profile, the dependencies, the project files). Project files from git index blobs
  when unmodified (CRLF checkouts give the committed bytes), modes from git. Python dependencies from the project's
  environment (pure-Python files copied, compiled distributions replaced by the musllinux aarch64 wheel of the same
  version from PyPI, editable installs mapped, platform-only requirements dropped by marker evaluation); node_modules
  as installed, pruned above 48 MiB to the packages a native traced run loads (`--node-modules all|trace`).
  `--python-version`, `--python`, `--node-version`, `--image`, `--env K=V`, `--boot`.
- Fork mode by default at `line:@EXHUMO_READY` (pytest: after collection; plain Python / Node.js: at start-up);
  seeded levers after the marker: Python switch interval (1 us .. 10 ms), Node.js threadpool size and fs.promises hops.
- Reports: pytest / unittest / TAP / node --test / jest / mocha / vitest test names, exception signatures and stack
  frames (`lib/rt/testout.mjs`); `flaky` and `--format agent` name the innermost project frame; `explain --from` on a
  runtime hunt replays the seed, runs it at chaos 0, finds the nearest passing seed and the first diverging output
  line (`lib/rt/explain.mjs`); `verify-fix <image> <fixed project dir> -- <cmd>` builds the fixed project.
- Tests: `test/rt.mjs` (no network, no guest): command detection, layer and gzip canonicity, OCI tar and whiteouts,
  wheels, filters, ELF strip, git-blob project files under core.autocrlf, output parsers, node_modules trace.

### Fix certificates, "Proven by Exhumo"

Fix certificates, "Proven by Exhumo" (opt-in: new commands and modules only, `lib/cert*.mjs`; no existing command,
default or published fingerprint changes).

- **`exhumo certify`**: a verifiable certificate for a fix (`exhumo-cert/1`, `schemas/v1/certificate.schema.json`):
  repository, both commits, the test, both image SHA-256 with their reproducible build recipe, exhumo / unkernel
  version and unkernel.wasm SHA-256, the clock configuration, every buggy and fixed seed with its status and output
  hash, and the claim (exact one-sided Clopper-Pearson bounds): `fixed` (proven: 0 fixed runs fail and the bounds
  show at least a 4x lower failure rate), `passes` (not proven: too few runs),
  `reduced` (NOT a fix: the rate only went down) or `not-fixed`. Images from two files, two Go packages, or two commits
  of a git repository (`--repo --buggy-commit --fixed-commit --pkg`, built from `git archive`). Fresh seeds are sized
  before the fixed image runs. A determinism self-check (one seed per image, twice) runs before sealing. Writes
  `summary.md` (before failed X/N, after passed N/N, the claim, the re-check command), `comment.md`, `badge.svg`.
  Content id: SHA-256 of the canonical JSON. Optional ed25519 signature (`--keygen`, `--sign-key`): authorship only.
- **`exhumo check-cert`**: recomputes the content id, seed lists, counts and claim, checks the engine build and both
  image digests (`--images`, `--buggy-image/--fixed-image`, or `--rebuild --repo` from the recorded commits),
  re-runs a random sample (default 12 runs) or `--all`, and compares every status and hash. `--pubkey` pins a signer.
- **Outputs**: `exhumo cert-notify` (GitHub PR comment and check run, GitLab MR note and commit status, Slack, Jira,
  Linear, webhook; dry run by default); MCP tool `certify_fix`; `action/certify/action.yml`; `exhumo connect certify`;
  agent format verdicts `PROVEN` / `NOT PROVEN` / `NOT CERTIFIED` and `VERIFIED` / `FAILED` / `CANNOT CHECK HERE`.
- **Plans** (`lib/plan.mjs` licences; limits never break a command): Free certifies public repositories (60 buggy and
  200 fresh seeds, 95%; on a private or unknown repository the certificate is saved locally with no PR comment or
  badge, `certifyGate()`); Team adds private repositories, larger budgets, 99% and 99.9%; Business adds a hash-chained
  certificate history (audit log) and merge policies (`check-cert --policy`).
- Tests: `test/cert.mjs` (statistics, certify / check-cert on stand-in images, a rate-reducing "fix", tampering,
  signatures, self-check, plans, notifications, MCP).

### Deterministic SMP

Deterministic SMP, opt-in. No change to any published fingerprint (gallery grpc-go #6854 seed 138 `860a2ea8aa97` /
fixed `200ebbec5256`; flaky demo seed 2 `6514aa287864`): runs without `--smp` never load the new code.

- **`--smp N | cpus=N,q=min..max,nsi=,nsk=,eps=`** (`lib/smp.mjs`, `lib/smp-engine.mjs`, `lib/smp/`): N vCPUs (2..8)
  of the SMP kernel on one host thread under a deterministic virtual-time scheduler (clock `exhumo-smp-1`). The kernel
  module is rewritten at load time (`lib/smp/wasmrw.mjs`: atomic wait/notify -> scheduler hooks, a per-instance slice
  global) and cached in the temp dir keyed by the kernel bytes and the rewriter source (atomic writes). vCPUs switch at
  seeded quanta of Q user instructions, at waits and at spin points; virtual time = user instructions x nsi + kernel
  steps x nsk + clock reads x eps; one coherent monotonic clock for all vCPUs. A real-time watchdog parks the vCPUs at
  `--tmo` (the run is one microtask chain, so host timers cannot fire while it runs). Host devices in virtual time
  (`HostVT`): async disk completions are released at virtual due times (issue time + seeded latency) in issue order,
  the scheduler waiting for the real I/O when needed; console input can be scheduled at virtual times; any other IRQ
  raised from outside the scheduler is counted (`host.external`). Recorded in `run.json`, the engine header
  (`smp`, `smpKernel`), every result (`smpParams`, `smpStats`) and printed replay commands; inherited by
  `replay --from` and `verify-fix --from`; refused with `--clock`, `--at`, `--pp`, and by `explain` and `record`.
  Measured: flaky demo 8/8 seeds fail with `--smp 2` (2/12 on `exhumo-clock-1`), fixed build 0/10; a ~100 ns map
  write window 133/200 runs (15/200 natively on 2 cores, 1/20 with `--pp` on one CPU); kubernetes #144471 not found (0/584 seeds, 1/100 natively).
- Tests: unit (`--smp` parsing, flag round trip, schedule parameters and refusals, defaults unchanged, HostVT due
  times) and an e2e section (hunt `--smp 2` recorded in run.json / header / results / replay command, replay 3/3 from
  `--from` and by hand, verify-fix `--from` inherits `--smp`, refusals).

## 0.4.0-dev.2 (2026-12-03)

Product gaps found by the real-CI-flakes study, and precision preemption. No change to any published fingerprint
(gallery 8/8 bit for bit; flaky demo seed 2 `6514aa287864`): images without fixture files, runs without `--pp` and
hunts whose first seed fits in 256 MiB are exactly what they were.

- **Public Crash Atlas refresh (2026-12-03)**: 141 public families (+17) and 718 attributed observations (+321).
  New: real CI flakes (go-ethereum #34108, #33630, etcd #22266), LangGraph concurrency bugs (#9270, #8579, #9106,
  #8608, #9276, #8382), quic-go #5857, service incidents (nsq #1326, mochi-mqtt/server #290, caddy #7079, #6813) and
  blind-benchmark reproductions (fasthttp #2090, #1987, sarama #2422), each with its replay
  (image digest, seed, expected hash) and fix check. Bisected version ranges on nats.go #1882 (v1.34.0..v1.44.0,
  fixed v1.45.0) and grpc-go #6854 (introduced in v1.60.0 by 70f1a404, #6489); GoKer race-detector signatures and
  per-clock race rates on 35 GoBench kernels (7 new race signatures; 5 kernels had no stack before). Data only: no change to the matcher, the CLI or any fingerprint.
- **Package fixtures and cwd** (`build`, `hunt <pkg>`, `flaky`): a `--test` build of one package whose directory holds
  non-Go files (`testdata/` whole, data files next to the tests; not `go.mod`/`go.sum`/`go.work`, hidden files,
  `vendor/` or subpackages) ships them under `/src/<package path in the module>` and starts the test there, as
  `go test` does. PID 1 is then `assets/init-cwd-aarch64` (the same `init.c` built with `-DEXHUMO_CWD`: it reads
  `/etc/exhumo-cwd`); `assets/build-init.sh` rebuilds both inits byte for byte, and the plain init is unchanged.
  Sorted, zero-mtime, fixed-mode entries (reproducible from any directory); 32 MiB cap per image
  (`--fixtures-max MiB`, skipped files listed in a warning); `--no-fixtures` for the old behaviour. The build result,
  `run.json` target and `flaky.json` packages record `fixtures: { cwd, files, bytes }`. Before, fixture-reading tests
  failed on every seed (guest cwd `/`).
- **Guest memory auto-size**: without `--mem`, a hunt (also `flaky`, `verify-fix`) whose first seed fails with a guest
  memory error (Go `out of memory`, OOM killer, `no space left on device` on tmpfs, SIGKILL) is stopped and started
  again at 512, then 1024 MiB; `summary.json`/`run.json` record `memAuto: { tried, mem, why }`. Every result record
  now carries `mem` (part of the replay identity); `verify-fix --from` reuses the hunt's memory; a hunt whose seeds
  mostly fail that way prints a `--mem` hint. Replays never resize.
- **explain without llvm**: `lib/gosym.mjs`, a dependency-free reader of the test binary's ELF, Go pclntab (Go 1.18+,
  inlined frames, `.abi0` names, stripped binaries) and DWARF 4/5 (runtime struct layouts) is used by `explain` and
  `record` when `llvm-symbolizer`/`llvm-dwarfdump`/`llvm-nm` are missing (llvm stays first when present; the explain
  report of the demo is identical either way). Checked on Go 1.24 and Go 1.27 (k8s cacher.test, geth discover.test:
  2000/2000 function names, layouts equal to llvm-dwarfdump).
- **Precision preemption** (`--pp p=0.1,qmax=5000,jump=4`, opt-in, explore/faithful and `exhumo-park-1`;
  `lib/pp.mjs`): at a guest clock read, with seeded probability p, `kw_cpu->budget` is cut to a seeded Q in 1..qmax so
  the emulator stops exactly Q user instructions later; at that stop the visible clock jumps by `jump` ms and the tick
  preempts the running task at that instruction. Recorded in `run.json` params, the engine header, every result
  (`ppParams`, `pp: { armed, fired }`) and printed replay commands; refused on `exhumo-clock-1`; `explain`/`record`
  refuse `--pp` seeds for now. Real flakes, 200+ seeds per arm (hits = the issue's symptom): go-ethereum #34108 park
  10/200 -> 27/200 with `--pp`, explore 19/200 -> 24/200; kubernetes #144471 park 0/400 -> 1/400, explore 0/200 ->
  2/200 (0/600 before with `exhumo-clock-1`); all hits replayed 3/3 with the same hash.
- Docs: `explain --budget N` is a number of guest runs (default 120), not a time; `--mem`, `--pp`, fixtures.
- Tests: unit (fixture selection and cap, cwd image, both inits rebuilt byte for byte, memory-error patterns, `--pp`
  parsing/params/replay commands, the budget mechanism on a fake `kw_cpu`, the bundled symbolizer vs llvm on a Go
  binary, DWARF layout) and an e2e section (fixtures + cwd + `--no-fixtures`, flaky with fixtures, memory auto-size
  256 -> 512 and replay, `--mem` hint, `--pp` recorded and replay 3/3, refusals, explain with `EXHUMO_NO_LLVM=1`).

## 0.4.0-dev (2026-12-03)

Faithful snapshots: an opt-in clock, `exhumo-park-1`, on which a snapshot restores to the very same run. No change to
`exhumo-clock-1` or to any published fingerprint (`exhumo gallery verify`: all eight gallery entries bit for bit;
flaky demo seed 2 `6514aa287864`).

- **`--clock exhumo-park-1 [--park-every K] [--zero-free false]`** (`lib/park.mjs`, `lib/park-engine.mjs`):
  `exhumo-clock-1` plus a canonical park schedule. At guest clock reads K, 2K, ... every run asks for a snapshot point
  and resumes in place the way a restore does (free pages zeroed, pending-interrupt word cleared, CPU 0's idle stack
  unwound by a sentinel throw, `kw_resume` on a fresh JSPI stack); host clock reads inside the snapshot point and in
  `createKernel({ restore })` are free, guest reads always draw. Its parameters (`park: { every, unit: "reads" }`,
  `zeroFree`) are recorded in `run.json`, every result, the engine header, the proof page, agent fingerprints, MCP
  `hunt_start` (`clock`, `park_every`) and printed replay commands. Default K = 4000. Boot mode only.
- Validation (K = 2000, 20 seeds each, one guest per process): singleflight 398/398 and grpc-go #6854 273/273 park
  points restore to the uninterrupted hash and clock-read count; keeping every park point's memory leaves the run
  unchanged (20/20 + 20/20); every run identical 3 times (40/40). Hashes match the research harness bit for bit.
  Cost: about 35 ms of CPU per park point with zeroing.
- **`exhumo record` on exhumo-park-1** keeps a gzipped snapshot at every park point (`recording-<seed>.snaps/`,
  `--snapshots all|none|every:M`), checks that the same seed without recording gives the recorded hash
  (`Same seed, nothing kept`) and that every kept point restores to it (`--verify`), and with `--forks F` launches
  F futures per park point (PRNG streams switched there), `--fork-check N` of them also from boot. New recording
  fields: `clock`, `park`, `zeroFree`, `snaps`, `forks`, `outTimes`, `parkCheck`.
- **`exhumo explain` on exhumo-park-1** keeps the recorded run's park points and starts each later run from the last
  park point before its first edited jump (and before any read it locates or traces); checked once per explain, with
  a fallback to boots. Same report as `--no-snapshots`; `--keep-snapshots` keeps `<out>/park`.
- `tools/park-check.mjs`: restore-equivalence, determinism and fork checks of the park clock on any image.
- Tests: unit (park parameters, configs, replay commands; exhumo-clock-1 config unchanged) and an e2e section (park
  hunt, replay 3x, record with restores and forks from boot, exhumo-clock-1 results untouched).

## 0.3.1 (2026-12-02)

Plug & play connectors. No change to the engine, the images or any fingerprint (`exhumo gallery verify`: all eight
gallery entries bit for bit; flaky demo seed 2 `6514aa287864`).

- **`exhumo connect [<system>]`** prints the one to three steps that connect a CI system (GitHub Actions, GitLab CI,
  Jenkins, CircleCI, Buildkite), an error tracker or APM (Sentry, Datadog, New Relic), a tracer (OTLP), a pager
  (PagerDuty) or a chat / tracker (Slack, Teams, Jira, Linear, GitHub, GitLab, any webhook).
- **`exhumo ingest <file|url|-> [--repro]`** turns a JUnit or `go test -json` report, an error-tracker, APM or pager
  payload, an OTLP trace or a log into incidents (`exhumo.incident/1`, `.exhumo/incidents/<id>/`, deduplicated by
  source id, evidence hashed, secrets masked), with a Crash Atlas lookup and a planned reproduction job.
- **`exhumo notify [--send]`** formats results for the targets in `.exhumo/config.yml`. Nothing is sent unless
  `dry_run: false` and `--send`.
- **`exhumo hooks [--port 8787]`**: webhook receiver on 127.0.0.1 (signatures or tokens required) that writes
  incidents to the store.
- **`exhumo dashboard [--port N] [--no-open] [--sample]`**: local, read-only monitoring view of `.exhumo/incidents`
  (127.0.0.1, token, host check, strict CSP, no external request).
- `docs/integrations.md`; tests: `npm run test:integrations` (34).

## 0.3.0 (2026-12-02)

Agent-native outputs, a local UI and a VS Code extension, a faster explain (about 4x on the flaky demo), the Go race
detector in the guest, Go SDK selection, a fix for verdicts drawn from lost runs, and the instruction-clock research
tools as `exhumo lab`. No change to any published fingerprint: `exhumo gallery verify` reproduces all eight gallery
entries bit for bit (grpc-go #6854 seed 138 buggy `860a2ea8aa97` / fixed `200ebbec5256`, quic-go #4705
`8fa3f07d3a86` / `887df5007b35`, nats.go #1882 `67fc5407d141` / `fca0a53287b2`, fasthttp #1205 `c47ec216e1ce` /
`c41c6b7657a8`), and the flaky demo's seed 2 is still `6514aa287864`.

- **`--format agent`** (all commands; `EXHUMO_FORMAT`): a compact report with eight fixed sections (VERDICT, REPRO,
  FINGERPRINT, ROOT CAUSE, EVIDENCE, NEXT ACTION, CONFIDENCE, LIMITS), `exhumo-agent/1`, specified in
  `docs/agent-format.md`. Program output appears only inside an `<untrusted-guest-data>` block. `verify-fix` reports
  `FIXED (WEAK EVIDENCE)` when P(luck) is above 0.001 and prints the larger check that would settle it.
- **MCP results default to the agent format**; `format: "json"` (or `EXHUMO_MCP_FORMAT=json`) returns the JSON
  documents as before.
- **JSON Schemas** (`schemas/v1/`, draft 2020-12) for every `--json` document, run.json, results.jsonl, explain
  report.json, verify.json, CI proof bundles and the PR comment data block. Every `--json` document now has
  `schema` (`exhumo.<command>/1`) and `exhumo` (version) fields.
- **`exhumo init --agents [--mcp]`**: writes a short, vendor-neutral instruction block into AGENTS.md and three
  tool-specific instruction files (idempotent, only when run; since 0.5.0-rc.7, AGENTS.md or `--file <name>`).
- **`exhumo report <dir | exhumo://gh/OWNER/REPO/runs/ID/ARTIFACT>`**: re-renders a saved result or a CI proof
  bundle (downloaded with `gh`, sha256-checked) without running anything.
- **Machine-readable PR comments**: `summary.md` of `exhumo flaky` (posted by `action/action.yml`) carries a hidden
  `<!-- exhumo-data:v1 {...} -->` block (`lib/comment-data.mjs`).
- explain's report.json now includes `rootCause`, `hash` and the `run` it explains; run.json records the Go `target`
  (package, tags) so a fix can be rebuilt the same way.
- `llms.txt`, `llms-full.txt` (`tools/gen-llms.mjs`; schemas: `tools/gen-schemas.mjs`) and `docs/agents.md`, "Using exhumo with coding agents".
- **Fix: no verdict from lost runs.** An engine process killed by a signal (the OOM killer sends SIGKILL) used to
  lose the rest of its chunk of seeds silently, because SIGKILL was taken for a deliberate stop: verify-fix could
  print `FIXED: 0/2 runs` when 12 runs were planned. Every chunk is now checked against the seeds it was given; a
  chunk that ends by a signal, with an error or without all its results gets its missing seeds re-run once in a
  fresh process, and seeds still missing are reported as `lost` with an engine error. Results carry `planned`,
  `completed`, `lost`, `retried` and `complete`. verify-fix with lost runs and no failure is `INCONCLUSIVE` (exit
  2) in the text, JSON, `verify.json` and agent formats, never `FIXED`; a hunt or flaky run that lost seeds and
  found nothing says `INCOMPLETE` and exits 3; a lost replay repetition is an error (also in `gallery verify`).
- **Go SDK selection.** `--go <version|path>` builds with an installed Go SDK (`EXHUMO_GO_SDKS`, else
  `~/.exhumo/go` and `~/sdk`); without it the default `go` is used unless the module's `go.mod` needs a newer one,
  then the matching installed SDK is selected (never downloaded: `GOTOOLCHAIN=local`). The Go version of the image
  is recorded in `run.json`, replay and verify-fix results and the proof page. Existing images are byte-identical.
  Example: a quic-go race that needs go1.26 (`go.mod`), built with an installed go1.26.11 SDK, fails on 4/20 seeds
  of the buggy version and 0/12 of the fixed one; its seed 2 replays with hash `098688389ca3`.
- **`exhumo ui`.** A local, read-only web view of `.exhumo/` (and any `.exhumo/` up to three directories down):
  every hunt with its seed ribbon, the replay command of a seed, explain reports (the race in one sentence, the root
  cause line, the essential clock jumps, failing and passing interleavings side by side), fix checks with a shareable
  proof page (local paths, e-mail addresses, tokens and IP addresses redacted) and recordings in a time-travel view.
  Listens on `127.0.0.1` only, on a random port, behind a random token traded for an HttpOnly SameSite=Strict cookie;
  wrong `Host` gets 421, anything but GET/HEAD 405; strict CSP; fonts vendored (SIL OFL), no external request. See
  `docs/ui.md`.
- **`exhumo record --from <hunt dir> --seed S`.** Re-runs one boot-mode `exhumo-clock-1` seed with read-only probes
  that read every goroutine (status, wait reason, frame-pointer stack, symbolized with DWARF) from guest memory, and
  writes `recording-<seed>.json`. Nothing runs in the guest, so it is the hunted run: the hash is checked (exit 2 if
  it differs).
- `explain` now writes `source.json` and `verify-fix` writes `verify.json`, so the UI and the editor link them to
  their hunt.
- **VS Code extension** (`editors/vscode`, sources only; the `.vsix` is a build artifact): CodeLens above Go tests
  (hunt, replay, explain, record, verify my fix), the explain root cause as a diagnostic on its line, the recorded
  timeline as a webview, the fix verdict in the status bar. Runs the CLI only in trusted workspaces.
- **Faster `explain`, same answers.** Probes run on up to `-j` guests at once (default 2): the extra guest only runs
  the probes that come next in the search order, so jump sets, report and run count do not depend on `-j` or on
  timing. Each probe process keeps the compiled kernel module across runs (the runner makes the one clock read the
  compile used to make, so runs are unchanged; checked by the replay of the recorded run). A probe stops as soon as
  its failure signature is decided (`--no-early` to run it to the end). ddmin tests complements only, with a
  patience limit (`--subsets` restores Zeller's subset tests). Flaky demo seed 2: the same 6 essential jumps (15 with
  the anchored context), 101 -> 59 runs, 235 s -> about 60 s.
- **`-race`.** `exhumo build <pkg> --race`, `hunt <pkg> --race` and `flaky -- go test -race` build with the Go race
  detector (`CGO_ENABLED=1 CC=aarch64-linux-gnu-gcc go test -race -c`, static external link, empty build id), when an
  aarch64 Linux C cross compiler is found (`EXHUMO_RACE_CC`, else `aarch64-linux-gnu-gcc`, else `gcc` on arm64 Linux;
  `exhumo doctor` checks it and prints install hints). Builds stay reproducible from any source path; binary and
  initrd get a `.race` suffix. A run with a race report fails with signature `WARNING: DATA RACE` and replays bit for
  bit. Seeded schedules make TSan see races native runs miss: on a GoKer race kernel, 15/20 explore seeds reported it
  in the guest, 0/200 native arm64 `go test -race` runs did. Without a toolchain, `-race` is ignored with a warning as
  before.
- **Fast restore for the instruction clock.** `faithful` / `explore` (`exhumo-clock-2`) runs compile a pruned kernel
  module once per engine process (only the ~500 of 14252 exports the host reads; no start function for snapshot
  restores, which overwrite memory anyway) and reuse it. The instruction clock ignores host-side clock reads, so boot
  and fork hashes are identical; restores are about a third cheaper. `exhumo-clock-1` keeps the reference
  `createKernel` path.
- **`exhumo lab` (experimental).** The instruction-clock path engine (`lib/engine3/`: fork trees with a seed and a
  clock profile per level) and its research tools, shipped as they are, with options as environment variables and no
  MCP tools: `lab families` (crash-family report: clusters failing runs by panic message and function-name stack,
  replays each family's representative 3 times, runs the fixed build N times per family with the same profile and
  fork tree), `lab adapt` (adaptive fork point: the latest snapshot point whose forked seeds keep the boot
  distribution, by Fisher tests on the fail rate and every failure family plus a distinct-hash collapse test),
  `lab sigsearch`, `lab fixedsweep`, `lab run3`. They are not yet CLI commands or MCP tools of their own because they
  read runs produced by the lab engine, not hunt directories.
- Help and README: `--format agent`, `init`, `report`, `explain -j / --subsets / --no-early`, `build --race`, `--go`,
  `ui`, `record`, `lab`.
- Tests: `test/agent.mjs` (90, part of `npm test`), `test/ui.mjs` (11), `test/gosdk.mjs` (29); unit tests for
  killed engine processes with a stand-in engine (`test/fixtures/fake-engine.mjs`, `EXHUMO_TEST_ENGINE`), the pruned
  module, `lab` dispatch and the `-race` flag path with a mocked toolchain; e2e checks `-race` (reproducible build, hunt, replay, flaky) when a cross compiler is present, and
  `RACE_IMAGE=<initrd>` hunts and replays a prebuilt race image.

## 0.2.1 (2026-12-02)

Crash Atlas, and progress for explain jobs. No change to the engine, the images or any fingerprint: `exhumo gallery
verify` reproduces all eight gallery entries bit for bit (grpc-go #6854 seed 138 buggy `860a2ea8aa97` / fixed
`200ebbec5256`, quic-go #4705 `8fa3f07d3a86` / `887df5007b35`, nats.go #1882 `67fc5407d141` / `fca0a53287b2`,
fasthttp #1205 `c47ec216e1ce` / `c41c6b7657a8`).

- **`exhumo atlas lookup | stats`.** Matches a stack trace (Go panic / fatal error / goleak / race report, Python,
  Node.js, Java), a panic message, a failing test name or issue text against known crash families, in milliseconds
  and without running anything (`lib/atlas/`: normalizer, scorer, search prior). Signatures are version- and
  line-number-independent. For a known family it prints the library, affected and fixed versions, the fix commit,
  the replay (image digest, seed, args, expected hash), sibling families and a scenario prior for a hunt. Exit code
  0 for a known family, 1 for a new one; `--json`, `--k N`, `--public-only`.
- **MCP tool `atlas_lookup`** (same lookup). The echoed query (message and frames, derived from the caller's
  production evidence) is returned as untrusted data (`query_message`, `query_frames` are nonce-wrapped like guest
  output).
- **Atlas locations.** `--atlas` / `EXHUMO_ATLAS` is a `:`-list of directories or the names `public` (the public
  atlas bundled in the package, `atlas/public`) and `team` (`$EXHUMO_HOME/atlas-team`, default
  `~/.exhumo/atlas-team`: a team's private atlas, whose embargoed and private families stay there). Default
  `public:team`.
- **Bundled public atlas**: 124 public families (real-bug gallery cases, GoBench kernels, crash-consistency and
  non-Go families) with 397 observations, all attributed to a family; local paths are reduced to file names.
  Embargoed and private families are not in the package or the repository. `tools/atlas-export.mjs <src> <out>`
  writes the public atlas from a source atlas and refuses to export anything that is not public.
- **`explain` jobs report progress.** `exhumo explain --json` (the mode MCP jobs run in) used to print nothing until
  the end, so `job_status` on an explain job showed an empty log. It now writes one progress line per step to the job
  log (`progress: phase=ddmin runs=34/120 essential_jumps=7`, plus the phase summaries), and `run/progress.json`,
  which `job_status` returns as a structured `progress` field for explain jobs: `phase` (record, verify-replay,
  zero-jumps, prefix, ddmin, ddmin-anchored, minimal-run, locate, contrast, done), `runs`, `budget`,
  `recorded_jumps`, `essential_jumps` (size of the current failing jump set), `fixed_jumps`, `studied` /
  `studied_total`. Numbers and phase names only.
- `tools/release.sh` appends to `SHA256SUMS` instead of overwriting it (earlier releases' lines are kept, a line for
  the same file name is replaced).

## 0.2.0 (2026-12-02)

The project is renamed **Exhumo** (it was called heisen up to 0.1.1). No change to the engine, the images or any
fingerprint: `exhumo gallery verify` reproduces all eight gallery entries bit for bit (grpc-go #6854 seed 138 buggy
`860a2ea8aa97` / fixed `200ebbec5256`, quic-go #4705 `8fa3f07d3a86` / `887df5007b35`, nats.go #1882 `67fc5407d141` /
`fca0a53287b2`, fasthttp #1205 `c47ec216e1ce` / `c41c6b7657a8`).

- **Names.** npm package and CLI `exhumo` (`bin/exhumo.mjs`), MCP server `exhumo`, GitHub Action "exhumo flaky-test
  hunt" (input `heisen-package` is now `exhumo-package`; example workflow `examples/exhumo-flaky.yml`), output
  prefixes `exhumo gallery:`, `exhumo replay:`, `exhumo:`; `run.json` records `"tool": "exhumo"`. The Go module of
  `contrib/capture-redact` is `exhumo/capture-redact`.
- **Environment variables** are `EXHUMO_*` (`EXHUMO_HOME`, `EXHUMO_NODE`, `EXHUMO_GO`, `EXHUMO_GOFLAGS`,
  `EXHUMO_INIT`, `EXHUMO_GALLERY`, `EXHUMO_CMD`, `EXHUMO_ALLOW_UNPINNED`, `EXHUMO_MCP_ROOTS`, `EXHUMO_MCP_TOOLS`,
  `EXHUMO_MCP_MAX_MEM`, `EXHUMO_MCP_ALLOW_TOOLCHAIN_DOWNLOAD`). The old `HEISEN_*` names still work in 0.2.x: each
  fills its `EXHUMO_*` counterpart when that is unset, with a one-line deprecation notice on stderr.
- **Work directory** `.exhumo/` (was `.heisen/`), job home `~/.exhumo` (was `~/.heisen`). `replay`, `explain` and
  `verify-fix` with a `--from` path under `.exhumo/` that does not exist fall back to the same path under `.heisen/`,
  so earlier hunts still replay; an explicit `--from .heisen/...` works as before.
- **Clock id** `exhumo-clock-1` (was `heisen-clock-1`; the instruction clock is `exhumo-clock-2`, was
  `heisen-clock-2`). Same clocks, same hashes: the old ids are accepted as aliases everywhere a clock is read
  (`--clock`, `run.json`, `results.jsonl`, `docs/refs.json` and `tools/refs.mjs` inputs), so results and references
  published with `heisen-clock-1` replay unchanged.
- Licence unchanged (Apache-2.0); NOTICE carries the new name.

## 0.1.1 (2026-12-02)

Engine hardening. Every published fingerprint is unchanged: `exhumo-clock-1` stays the default clock, and
`exhumo gallery verify` reproduces all eight gallery entries bit for bit (grpc-go #6854 seed 138 buggy `860a2ea8aa97`
/ fixed `200ebbec5256`, quic-go #4705 `8fa3f07d3a86` / `887df5007b35`, nats.go #1882 `67fc5407d141` / `fca0a53287b2`,
fasthttp #1205 `c47ec216e1ce` / `c41c6b7657a8`).

- **Instruction clock (`--clock faithful | explore`).** New `lib/clock2.mjs` (`exhumo-clock-2`): time follows the
  guest's instruction count, moves only on guest clock reads, and does not depend on host speed. Two profiles:
  `faithful` (about native speed, with per-syscall costs from the new `lib/syscost.mjs`) and `explore` (slow CPU with a
  seeded speed spread, for hunting). Both default to chaos 0. Works in boot and fork mode.
- **The clock is a recorded schedule parameter.** `--clock` is stored in `run.json`, `summary.json`, every
  `results.jsonl` record, replay/verify-fix/flaky results and printed replay commands. `replay --from` and
  `verify-fix --from` reuse the hunt's clock; `exhumo gallery` always replays under the reference clock. Fork
  snapshots record their clock and profile and are refused under another one. Also available in the MCP tools
  (`clock`) and the GitHub Action (`clock` input; `chaos` now defaults to the clock's own default).
- **Fork-point warning.** A fork-mode hunt warns when 8 or more seeds all give one hash (the fork point is after the
  divergence, so the seeds explore nothing) and suggests an earlier `--at`. Also in `summary.json` (`warnings`).
- **Leak fix v2** (`lib/patch-unkernel.mjs`). v1 missed kernels the host stops (timeouts): a guest stack that parked
  after the reap pinned its whole kernel (256 to 512 MiB) until the next seed. v2 drops such stacks at once. Installs
  patched by 0.1.0 are upgraded in place.
- **Tests.** `test/rss.mjs` (`npm run test:rss`, also run by `test/e2e.mjs`): 6 seeds of a 512 MiB guest cut by a
  host-side timeout, no kernel alive after each seed and RSS flat. Unit tests for the clock option, the fork warning
  and the v1 to v2 upgrade; e2e checks that `--clock explore` is recorded and replayed.
- README: the clocks, why explore separates buggy from fixed on grpc-go #6854 through the sibling
  `close of closed channel` stack rather than the #6854 signature, and how to choose fork points per workload.

## 0.1.0 (2026-12-02)

- Reproducible guest builds (`-trimpath -buildvcs=false -ldflags=-buildid=`, fixed Go environment, canonical cpio and
  gzip header).
- One clock model (`exhumo-clock-1`) shared by the CLI, the research engine and the browser demo.
- `exhumo explain`, `exhumo gallery`, `exhumo doctor`, `exhumo redact`, hardened MCP server.
- Freestanding guest `/init` (nolibc); unkernel pinned by version and `unkernel.wasm` SHA-256.
- Apache-2.0 license, NOTICE, THIRD-PARTY.md.
