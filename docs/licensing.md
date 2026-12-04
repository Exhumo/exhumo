# Licensing: what Exhumo distributes, where, and with which source

> Maintainer document. Paths under `test/`, `tools/` and `engine/upstream/`, and the `npm test` / `npm run` scripts, are
> in the source repository, not in the npm package.

**Not legal advice.** This page records the engineering facts (what each artifact contains, what we ship with it,
what is checked automatically), the source policy we follow for the public releases, and the questions that remain
open for counsel.

**Source policy for public releases (from 0.5.0-rc.6).** Every public release ships the corresponding source of
`unkernel.wasm` the GPL-2.0 §3(a) way, without a written offer: the corresponding-source archive
(`unkernel-0.3.0-261129-61519ce-corresponding-source.tar`, sha256 `199a1c4a…`) is a release asset of the same
GitHub release as the version (https://github.com/Exhumo/exhumo/releases), and every copy of the binary travels with
`engine/gpl/SOURCE-DOWNLOAD.txt`, which gives that address and the archive's sha256. The source stays online as long
as any release that contains the binary is distributed. `check-gpl-source.mjs --release` checks that the notice names
the archive (sha256, https URL); it cannot check that the asset was uploaded (the release checklist does).

## The two layers

| path | content | licence as labelled today | origin |
|---|---|---|---|
| `engine/upstream/unkernel-0.3.0-261129-61519ce-stripped.tgz` | upstream npm package (sha256 `bc592605…` as published) **without `dist/virgl.wasm` and `dist/kwvk-naga.wasm`**, re-packed as a deterministic tar (sha256 `9c8370de…`, tar `b72d5fbd…`; `engine/apply.mjs --strip`) | `MIT AND GPL-2.0-only` (package.json) | pithings/unkernel `61519ce` |
| ↳ `dist/unkernel.wasm` | Linux 7.3.4 + unkernel's patches, kwemu emulator (linked in), BusyBox 1.37.0 initramfs, data disk, UP→SMP kernel patch | GPL-2.0-only (kernel, BusyBox), GPL-2.0-or-later (kwemu, guest tools) | upstream; **unmodified by us** |
| ↳ `dist/*.mjs` | the JavaScript SDK (host: devices, WASI, JIT host, workers) | MIT (`LICENSE-MIT`) | upstream |
| (upstream only) `dist/virgl.wasm`, `dist/kwvk-naga.wasm` | GL and Vulkan renderers | GPL-2.0-or-later glue around MIT code | upstream; **not in the vendored tarball, removed from the fork** (patch 0004); no source in the kit |
| `engine/patches/0001`…`0003` | our changes to three MIT SDK files (leak fix, JIT determinism) | MIT, to match the files they modify (Q4) | ours |
| `engine/patches/0004` | removal of the renderers | – | ours |
| `engine/smp/wasmrw.mjs`, `engine/smp/thunks.mjs` | load-time rewriter of the GPL SMP kernel; generator of the hook thunks linked into its table | Apache-2.0 (repository licence; Q1) | ours |
| `engine/smp/cpu-runner.mjs` | derives an in-thread module from the SDK's MIT CPU-worker source | Apache-2.0 (Q4) | ours |
| `engine/fastmod.mjs` | load-time pruning of the GPL kernel module's export section and start function | Apache-2.0 (Q3) | ours |
| `engine/apply.mjs`, `tar.mjs`, `index.mjs`, `fork.json` | build/verify the fork; the interface | Apache-2.0 | ours |
| `engine/gpl/` | source notices, written-offer **template**, source list, kit assembler script | – (notices); the script: Apache-2.0 | ours |
| `lib/`, `bin/`, `viewer/`, `action/`, `editors/`, `atlas/`, … | Exhumo: clocks, schedulers (incl. `lib/smp/detsmp.mjs`, called by the rewritten kernel), search, explain, share, cert, atlas, integrations | Apache-2.0 | ours |

How the layers touch at run time (the facts behind Q1-Q3): the MIT SDK instantiates `unkernel.wasm` and provides
its imports (WASI clock, poll, random; devices). Exhumo replaces some imports' behaviour (virtual clock, seeded
randomness, idle). With `--smp`, `wasmrw.mjs` rewrites the SMP kernel in memory: every `memory.atomic.wait32/wait64/
notify` becomes a `call_indirect` through an appended table, and the CPU-relax function a hook; the table is filled
with `thunks.mjs` functions that call Exhumo's scheduler (`detsmp.mjs`) synchronously (JSPI), which decides when each
vCPU runs. `fastmod.mjs` removes exports and the start function of the UP kernel for snapshot restores. None of these
modules is written to any distributed artifact; the SMP module is cached on the running machine (temporary directory).

## What we distribute where, and what must go with it

GPL-2.0 §3: object code may be distributed if (a) it is accompanied by the complete corresponding source, or (b) by a
written offer, valid three years, to give it to any third party; (c) (passing on an offer received) is only for
non-commercial distribution. Complete corresponding source for `unkernel.wasm` = the kit described in
`engine/gpl/SOURCES.md`: Linux 7.3.4 source, unkernel's kernel patch series and configs, kwemu and guest-tool
sources at commit `61519ce`, BusyBox 1.37.0 + Alpine's patches and config, build scripts and toolchain notes.
`engine/gpl/assemble-corresponding-source.sh` rebuilds that archive (`unkernel-0.3.0-261129-61519ce-corresponding-
source.tar`, 164 MiB, sha256 `199a1c4a…` in `corresponding-source.sha256`, every file in
`corresponding-source.SHA256SUMS`) from hash-pinned upstream downloads, byte for byte (`--cache DIR` keeps the
downloads for the next run). The archive is not in the repository; it is published as a release asset. It does not contain
`SOURCE-DOWNLOAD.txt` (which names the archive's sha256 and travels with the binary). The recorded hash before 2026-12-03,
`08f2cc22…`, was the same archive with a copy of the offer template inside and the earlier project name in its
README; every other file is unchanged.

| channel | what ships | GPL binaries in it | must accompany it (engineering policy, pending counsel) | today | check |
|---|---|---|---|---|---|
| **npm package** (`exhumo-<v>.tgz`) | Exhumo + the bundled fork (`node_modules/unkernel`) + `engine/` (patches, notices) | `unkernel.wasm` (unmodified) | GPL text (`node_modules/unkernel/LICENSE`), `engine/gpl/` notices incl. `SOURCE-DOWNLOAD.txt`, and the source archive as a release asset of the same version (Q5) | notices present; the archive is uploaded with each release (checklist) | `test/engine.mjs` (structure), `prepack`, `tools/release.sh` runs `--release` |
| **browser viewer** (`exhumo share` bundle; hosted by us or by the recipient, e.g. GitHub Pages) | viewer + `viewer/unkernel/` (SDK web build, `unkernel.wasm.gz`) | `unkernel.wasm` (gzipped) | the same, next to the wasm: `viewer/unkernel/{LICENSE, LICENSE-MIT, THIRD-PARTY.md, GPL-SOURCE.md, SOURCE-DOWNLOAD.txt, SOURCES.md, corresponding-source.sha256}` (Q6) | written by `writeViewer` (`copyEngineNotices`) | `test/engine.mjs` runs `exhumo share` and checks the bundle |
| **self-hosted / air-gapped** (Business: offline bundle, Docker image; no builder in the repo yet) | Exhumo + the fork | `unkernel.wasm` | the corresponding-source archive **itself**, in the delivery (an offline recipient cannot use a URL) (Q7) | no such artifact exists | `check-gpl-source.mjs --channel selfhosted <dir>` requires the archive (sha256 as recorded) |
| **GitHub Action** | packs and installs the npm package on the runner | as npm | as npm (the runner belongs to the user: Q5) | as npm | as npm |
| **editor extension** (`editors/vscode`) | runs a separately installed CLI | none | – | does not bundle the engine | – |
| **git repository** (private) | everything tracked, incl. `engine/upstream/*-stripped.tgz`; **and its history**, whose earlier commits hold upstream's full tarball | snapshot: `unkernel.wasm` (inside the stripped tarball, with its GPL text). History: also **`virgl.wasm`, `kwvk-naga.wasm`** | while private: not a distribution (Q9). Before it is shared outside, or made public: as npm for the snapshot; for the history, either publish a fresh repository made from the snapshot, or rewrite the history (the commits that hold upstream's full tarball), or the full kit **with** `--with-gl` | private | `check-gpl-source.mjs --channel repo .` scans the tree and every blob of the history (fails on the history today); `--no-history` scans the snapshot only (passes); `test/engine.mjs` asserts the snapshot passes and reports the history |
| **hosted runners** (our servers run the engine for customers) | nothing leaves our servers | – | GPL-2.0 has no network clause (Q10) | – | – |
| SMP-rewritten module, fast-restore module | made at run time on the running machine | (derived from `unkernel.wasm`) | not distributed by any channel above (Q1, Q3) | never written into an artifact | the check flags the SMP module by hash anywhere |

Every channel also carries the MIT notice of the SDK (`LICENSE-MIT`) next to the patched SDK files, and our patches
are shipped as files (`engine/patches/`) in the npm package.

## The automated check

`node tools/check-gpl-source.mjs [--channel npm|viewer|selfhosted|repo] [--release] [--json] TARGET...` scans a
directory or tarball, finds every copy of a GPL engine binary **by content** (raw, gzipped, base64; renamed copies
and copies inside nested tarballs included), and requires for each:

- the GPL-2.0 text and the four notices (`GPL-SOURCE.md`, `SOURCE-DOWNLOAD.txt`, `SOURCES.md`,
  `corresponding-source.sha256`) beside it or in an enclosing directory (or its `engine/gpl/`);
- that `GPL-SOURCE.md` and `SOURCES.md` name **this** binary (sha256) and `corresponding-source.sha256` the archive
  `engine/gpl/` describes (a new engine build with old notices fails);
- no GL/Vulkan renderer wasm (their source is not in the kit), no SMP-rewritten module, no unknown unkernel build;
- `selfhosted`: the source archive itself, by sha256;
- `--release`: `SOURCE-DOWNLOAD.txt` has no `[PLACEHOLDER]` left, names the archive's sha256 and gives an https URL of it.

Where it runs: `npm prepack` (bundled engine + notices), `node test/engine.mjs` (synthetic cases, the real share
viewer bundle, the real npm package, the git tree), `tools/release.sh` (the packed tarball: npm mode in a rehearsal,
release mode with `tools/release.sh --release`), and it should gate any future self-hosted bundle builder with
`--channel selfhosted --release`. Limits: it checks presence and consistency, not legal sufficiency; it does not check
that the offer's contact works or that the mirror URL serves the archive; it cannot see a copy that is encrypted or
compressed in a format other than gzip/base64.

## Questions for a lawyer

**Q1. The load-time SMP rewriter.** `engine/smp/wasmrw.mjs` (our code, Apache-2.0) takes the SMP kernel contained in
`unkernel.wasm` (Linux GPL-2.0-only + kwemu GPL-2.0-or-later), replaces each atomic wait/notify instruction with an
indirect call through a table it appends, and the host fills that table with functions of a small generated wasm
module (`thunks.mjs`) that call our scheduler (`lib/smp/detsmp.mjs`, Apache-2.0) synchronously, inside the kernel's
execution, on every wait/notify; the scheduler decides which vCPU runs next. This happens on the user's machine at
load time; the rewritten module is never distributed.
  (a) Is the rewritten module a "work based on the Program" (GPL-2.0 §0, §2)?
  (b) Are the thunk module and the scheduler code it calls, which execute as part of the kernel's own control flow
      through its function table, part of that work (a derived/combined work), or separate works that communicate
      with it at arm's length (as a hypervisor or a VMM does with a guest kernel)?
  (c) Does it matter that the modification is made by the end user's machine, if we distribute, in one package, both
      the unmodified GPL binary and the tool that modifies it and links our code into it at run time? Is that
      distribution of the modified work, or of the parts?
  (d) If (b) is yes: must `wasmrw.mjs`, `thunks.mjs`, `detsmp.mjs` (and what else?) be licensed under GPL-2.0-only
      when distributed with the kernel, and can a "closed engine" (proprietary SMP/kernel-facing code) exist at all?
**Q2. Host imports.** Without `--smp`, the kernel runs unmodified and calls host imports (WASI `clock_time_get`,
`poll_oneoff`, `random_get`; device I/O) provided by the MIT SDK, whose behaviour our engine replaces (virtual clock,
seeded randomness). Is providing a GPL wasm module's imports from separately licensed code a separate work (like a
VMM providing a CPU and devices to a guest), or linking in the GPL sense? Does the kernel's syscall note apply (it
covers programs that use the kernel through system calls, not the host below it)?
**Q3. The fast-restore module.** `engine/fastmod.mjs` removes most of the kernel module's export names and its start
function at load time (no code inserted). Same question as Q1(a)/(c), for a modification without our code linked in.
**Q4. Our patches to the SDK.** The patched files are part of a package labelled `MIT AND GPL-2.0-only` whose
`THIRD-PARTY.md` says unkernel's own code is GPL-2.0-or-later (discrepancy noted upstream). Which licence governs
`dist/_chunks/core.mjs`, `node.mjs` and `web.mjs` (they also embed the worker sources)? Can our patches be MIT (our
copyright) inside an Apache-2.0 repository? Same for `cpu-runner.mjs`, which derives a module from the MIT worker
source at run time.
**Q5. npm.** Is a written offer (§3(b)) plus a mirror on our storage acceptable for the npm package, or must the
archive "accompany" it (§3(a)), given that it cannot fit in the package? Does the last paragraph of §3 ("equivalent
access to copy the source from the same place") apply when the package is on an npm registry (ours or a customer's
mirror) and the source on our storage? Who distributes when a customer's CI (the GitHub Action) installs it?
**Q6. Browser viewer.** Serving `unkernel.wasm.gz` to browsers from a share bundle: is each page load a distribution
by the host? When the recipient of a bundle re-hosts it (GitHub Pages), do they become a distributor with their own
§3 obligation, is our notice set (pointer + our offer) enough for them, and can they rely on §3(c) (non-commercial
passing-on of our offer) when the bundle is a work artifact of a company?
**Q7. Self-hosted / air-gapped.** For deliveries to customers' offline environments (bundle, Docker image), is the
written offer enough, or must the full archive ship with every delivery? For a container image holding Apache-2.0
Exhumo and the GPL kernel side by side, is that "mere aggregation" (§2, last paragraph) or one combined work (see Q1,
Q2)?
**Q8. Apache-2.0 and GPL-2.0-only.** If any answer above makes Exhumo code part of a GPL-2.0-only work, it cannot be
combined under Apache-2.0 (FSF position: incompatible with GPL-2.0-only). Which code would that be, and does
relicensing our own code under GPL-2.0-only for those parts (we hold the copyright) solve it? Is Apache-2.0 code
already public in this repository's history a constraint (it cannot be taken back)?
**Q9. The private repository.** The repository holds the upstream tarball (with `virgl.wasm` and `kwvk-naga.wasm`).
Is sharing the private repository with contractors, CI providers or automated agents a distribution? If it is made
public, must we also hold and offer the renderers' source (kit `--with-gl`), or strip the tarball from the history?
**Q10. Hosted runners.** Running the engine on our servers for customers (no copy leaves the servers): confirm this
is not distribution under GPL-2.0 (no network clause), including when results (traces, capsules, certificates)
derived from the runs are sent to customers.
**Q11. Artifacts derived from runs.** Capsules (`.exh`) and certificates contain the user's guest image (their
program + our `/init`), the run's output and hashes, not the kernel. Confirm none of these is a work based on the
kernel (syscall note) and that the output of a run is not covered.
**Q12. The offeror.** The written offer needs a legal entity, a postal address and a three-year commitment from the
last distribution of each engine version. Which entity makes it, and does the commitment survive if the product or
entity changes hands?
**Q13. Upstream's terms.** unkernel is a few weeks old with one maintainer; its kernel patch series and kwemu are
"or later" in some files and "only" in others. Is there anything in upstream's licensing (e.g. contributor terms,
the discrepancy in Q4) that should be clarified with the maintainer before we redistribute a fork?
