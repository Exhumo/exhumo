# Engine layer and interface

> Maintainer document. Paths under `test/`, `tools/` and `engine/upstream/`, and the `npm test` / `npm run` scripts, are
> in the source repository, not in the npm package.

Exhumo is two layers with one door between them.

| layer | directories | what it is | licence labels today (see [licensing.md](licensing.md)) |
|---|---|---|---|
| **engine** | `engine/` | unkernel's kernel wasm and JS host as a frozen fork (vendored upstream tarball + our patches), the SMP kernel rewriter, the GPL source notices, the tools that build and check the fork | upstream: MIT (JS SDK) and GPL-2.0 (`unkernel.wasm`); our patches: MIT (same as the files they change); our code: Apache-2.0 |
| **Exhumo** | `lib/`, `bin/`, `viewer/`, `action/`, `editors/`, `atlas/`, `contrib/`, `site/` | clock models (`clock2`, `syscost`, the virtual clock in `engine.mjs`), schedulers (`smp/detsmp.mjs`, `park`, `pp`), search (`hunt`, `atlas-search`), explain, record, share, cert, atlas, integrations, UI, MCP | Apache-2.0 |

The door is **`engine/index.mjs`**. Exhumo's modules reach the engine only through it; `test/engine.mjs` fails if a
module of `bin/`, `lib/`, `tools/` or `viewer/` imports `unkernel` or reads its files directly (except the
engine-side tools `tools/check-gpl-source.mjs` and `tools/upstream-watch.mjs`). `engine/` imports nothing from `lib/`.

## Layout

```
engine/
  package.json            "@exhumo/engine" (private): the package boundary; exports index.mjs, apply.mjs, tar.mjs
  index.mjs               the interface (below)
  fork.json               identity of the fork: upstream tarball sha256 + npm integrity (as published), the vendored
                          (stripped) tarball's sha256 + integrity + inner tar sha256, upstream commit, patch series
                          with sha256, changed/removed files, sha256 of every file of the fork, SMP pins
  upstream/               unkernel-0.3.0-261129-61519ce-stripped.tgz + .sha256: the registry's package without
                          dist/virgl.wasm and dist/kwvk-naga.wasm (no source for them), re-packed as a deterministic
                          tar (`node engine/apply.mjs --strip <registry tarball>`; `--check --original <it>` proves it)
  patches/series          0001-reap-dead-kernels.patch          unified diff, dist/_chunks/core.mjs (leak fix v2)
                          0002-jit-determinism.patch           unified diff, dist/_chunks/core.mjs (CPU 0's JIT host)
                          0003-jit-determinism-cpu-workers.edits  minified worker copies in node.mjs and web.mjs
                          0004-drop-gl-renderers.edits        removes virgl.wasm and kwvk-naga.wasm
  apply.mjs               builds / applies / verifies the fork (npm postinstall); patch formats documented in its header
  tar.mjs                 tarball reader/writer (no dependencies)
  fastmod.mjs             fast-restore kernel module (exhumo-clock-2): prunes the export section, drops the start function
  smp/wasmrw.mjs          the SMP kernel rewriter (atomic wait/notify -> call_indirect through an appended hook table)
  smp/thunks.mjs          the tiny wasm module whose exports forward the hook table's calls to JS
  smp/cpu-runner.mjs      the SDK's CPU worker loop derived as an in-thread module (pinned by sha256)
  gpl/                    GPL-SOURCE.md, SOURCE-DOWNLOAD.txt, SOURCES.md, corresponding-source.sha256 and
                          .SHA256SUMS, assemble-corresponding-source.sh (rebuilds the source archive), rebuild/
                          (build-unkernel-pinned.sh, wasm-compare.py: part of the archive)
```

## Install and distribution

- `package.json`: `"unkernel": "file:engine/upstream/unkernel-0.3.0-261129-61519ce-stripped.tgz"`; the lockfile
  records the stripped tarball's integrity (fork.json `vendored.integrity`; upstream's own is `upstream.integrity`).
  `npm ci` never contacts the registry for unkernel, also with `--offline`. Patch 0004 is "already in" on the
  stripped tarball and "applied" on upstream's own: both give the same fork, file for file.
- `postinstall` (`node engine/apply.mjs`): applies the series that is not in yet to `node_modules/unkernel`, writes
  only changed files (atomically), and verifies every file against `fork.json`. A tree that is neither upstream nor
  the fork (another version, a hand edit) is refused and left untouched. An install patched by the old
  `lib/patch-unkernel.mjs` gets only 0004 (its bytes already equal 0001-0003).
- `bundleDependencies: ["unkernel"]`: Exhumo's npm package carries the fork (already patched) in
  `node_modules/unkernel`, so an install from the package needs neither the registry nor install scripts (npm 11 does
  not run dependencies' install scripts by default). `engine/upstream/` is not in the package. `prepack` refuses to
  pack anything but the fork and runs the GPL source check.
- Every engine process checks (`lib/unkernel-pin.mjs`, cached per process): version, `unkernel.wasm` sha256, and the
  sha256 of the three patched host files against `fork.json`; `exhumo doctor` verifies the whole tree.
- `lib/patch-unkernel.mjs` remains as a compatibility entry point (doctor, hunt, `node lib/patch-unkernel.mjs`).

## Interface (`engine/index.mjs`)

Importing it has no side effect and does not load the SDK: engines install their virtual clock first, then call
`loadSdk()`. Changing that order changes every hash.

| export | contract |
|---|---|
| `loadSdk()` | `import("unkernel")`: the SDK's public API (below) |
| `loadSdkChunk(name)` | one internal chunk: `"core.mjs"`, `"node.mjs"` (internal API, pinned by the fork) |
| `kernelWasmBytes()` | bytes of `dist/unkernel.wasm` |
| `sdkDir()`, `sdkFilePath(rel)`, `sdkFileUrl(rel)` | the installed fork and files under its `dist/` |
| `sdkVersion()` | the fork's package version (recorded in `run.json`, certificates) |
| `forkManifest()` | `engine/fork.json` |
| `rewrite(bytes)`, `scan`, `sections` | SMP rewriter: SMP kernel bytes -> `{ bytes, slots }` |
| `thunkModule(sigs)` | hook thunks module for the slots |
| `rewriterSource()` | bytes of `smp/wasmrw.mjs` (part of the SMP module cache key) |
| `loadCpuRunner()` | `{ runCpu }`: the SDK CPU loop in-thread; refuses a derivation that is not the pinned one |
| `fastmod.mjs`: `fastKernelBytes(bytes, opts)`, `hostWords` | the pruned kernel module for snapshot restores (same code, data and tables) |
| `GPL_NOTICE_FILES`, `copyEngineNotices(dir)` | what must travel with `unkernel.wasm`; copies it (with the fork's licences) |

SDK surface Exhumo depends on (checked against new releases by `tools/upstream-watch.mjs`):

- public (`unkernel`): `createKernel`, `loadKernelModule`, `encodeSnapshot`, `decodeSnapshot`; web build
  `createKernel` (share viewer);
- internal `core.mjs`: `smpKernelFromBundle`, `gunzipIfNeeded`, `createKernelOn`, `Kernel.prototype.setIrqBits`;
  `node.mjs`: `nodePlatform`, the `/*unkernel-worker:cpu*/` worker source;
- added by our patches: `globalThis.__unkernelReap(kernel)` (drop a dead kernel's parked stacks),
  `globalThis.__unkernelReapV2`, `globalThis.__unkernelJitDet` (markers recorded in `run.json`);
- host hooks Exhumo installs around the kernel: WASI `clock_time_get`, `poll_oneoff`, `sched_yield`,
  `random_get` (via `crypto.getRandomValues`), `performance.now` (virtual clock), `WebAssembly.Suspending`/
  `WebAssembly.instantiate` (SMP), the `__detsmp.instantiate/admit` hooks of the in-thread CPU runner, and the
  `__smp_hooks` table of the rewritten SMP module (filled with `thunkModule` exports that call the scheduler).

## Proving an engine change

An engine change (new patch, new upstream release, packaging) must keep, or deliberately re-record, every hash:
`node test/engine.mjs` (fork bytes, boundary, SMP module sha256, GPL check, npm pack + offline consumer install),
`npm test`, `node test/gallery.mjs <images>` (grpc-go #6854 `860a2ea8aa97` / fixed `200ebbec5256`),
`node test/e2e.mjs` (flaky demo seed 2 `6514aa287864`), `node test/share.mjs` + `python3 test/share-browser.py`,
`node test/cert.mjs`, the `--smp` phase-1 reference (smptest `tiny 30`, 2 vCPUs, seed 1: full `b3a8649c0f7b`), and the
same on the Windows PC (mailbox lane B).

## Upgrading the engine (report first)

`node tools/upstream-watch.mjs` (or `--tarball FILE`, `--hashes --images DIR`) reports what a new release changes,
whether each patch still applies, the interface symbols that disappeared, and whether hashes change. It changes
nothing. An upgrade is then: vendor the new tarball, adapt the patches, `node engine/apply.mjs --manifest`, re-record
every reference that the report says changes, review licences (`docs/licensing.md`), and assemble the new
corresponding source (`engine/gpl/assemble-corresponding-source.sh` with the new pins).
