# Contributing to Exhumo

## The most useful contribution: a flake Exhumo misses

You do not need to write code to help. Run Exhumo on a flaky test you have, and open a **Capture report** issue
with what happened. A miss with its CI log and `summary.json` tells us more than a catch.

## Second most useful: a gallery reproduction

A public issue, its fix, a seed and two hashes. See `docs/gallery.md`.

## Code

Read "Rules for pull requests" below first: any change to the engine, the clock model or the guest init can change
what every published seed does, and must keep the gallery hashes identical.

> Maintainer document. Paths under `test/`, `tools/` and `engine/upstream/`, and the `npm test` / `npm run` scripts, are
> in the source repository, not in the npm package.

Thanks for helping. The most useful contributions, in order:

1. **A reproduction for the gallery.** Pick a public issue with a crash nobody could reproduce on demand, write a
   load program from the issue text, and add it under `examples/real-bugs/<project>-<issue>/` with `go.mod.buggy`,
   `go.mod.fixed` (and their `go.sum`), an `oracle.txt` with the reported stack lines in order, and a README that says
   what you had to add beyond the issue text. See the existing four cases.
2. **A determinism report.** Run the gallery commands on your machine. A hash mismatch is a bug: open an issue with
   `run.json`, your OS, CPU and `node --version`.
3. **Bug fixes and engine work.** Open an issue first for anything larger than a small fix.

## Development setup

```sh
npm install          # Node.js 24 or later; unkernel comes from engine/upstream/ (offline), postinstall applies engine/patches
npm link             # puts `exhumo` on PATH
npm test             # fast tests: reproducible initrds, the nolibc init, unkernel pin, args, MCP guard, redaction
npm run test:e2e     # real guests on examples/flaky-demo: build twice, hunt, replay, oracle, verify-fix, fork mode,
                     # explain, flaky, MCP client + MCP security suite (needs Go; about 10 minutes on 2 CPUs)
npm run test:gallery # replays every gallery entry whose image is present (gallery/, examples/real-bugs/images/)
npm run test:action  # runs action/action.yml step by step locally (test/action-local.py; needs python3 + PyYAML)
```

The engine is CPU and memory hungry (about 350 MB per process). Use `-j` and `--nice` on shared machines.

## Release checklist (nothing here publishes anything)

1. `examples/real-bugs/build.sh all` with Go 1.24.7, then `cd examples/real-bugs/images && sha256sum -c ../../../docs/SHA256SUMS`.
   A mismatch means the build is not reproducible on this machine: stop and investigate.
2. If seeds or images changed: hunt each case (`exhumo hunt <image> --oracle <case>/oracle.txt -o runs/<image>-buggy ...`
   and the same seeds on the fixed image), then `node tools/refs.mjs make examples/real-bugs/images runs` and
   `node tools/refs.mjs docs`. Commit `docs/refs.json` and the regenerated docs together.
3. `npm run test:gallery`, `npm test`, `npm run test:e2e`, `npm run test:action`.
4. `tools/release.sh examples/real-bugs/images` (a rehearsal) writes `dist/exhumo-<version>.tgz`, `SHA256SUMS`,
   `NOTICES-examples.txt` and copies the bundled grpc images into `gallery/`; it checks the tarball with
   `tools/check-gpl-source.mjs` and `tools/check-hygiene.mjs`. Nothing is published.
5. Attach the images with `NOTICES-examples.txt`. The package bundles the engine fork: `tools/release.sh --release`
   runs `tools/check-gpl-source.mjs --release` and stops until the GPL source notices and the source download notice are
   complete (docs/licensing.md); upload the corresponding-source archive to the release. Any other artifact that contains `unkernel.wasm` (self-hosted bundle, container image) must
   pass `tools/check-gpl-source.mjs --channel selfhosted --release` before it leaves the machine.

## Rules for pull requests

- Keep seeds meaningful: any change to `lib/engine.mjs`, `lib/explain-runner.mjs` (same clock model), the guest init,
  the initrd layout or the unkernel pin that changes guest-visible behaviour changes every seed and hash. Say so in the
  PR, and regenerate `docs/refs.json` with re-verified hashes (`tools/refs.mjs`).
- Never commit built images (`*.cpio.gz`), binaries or captured production data. Images go to releases, with
  `NOTICES-examples.txt`. `contrib/capture-redact/testdata` holds synthetic demo traffic only.
- The engine is the fork in `engine/`. Change it only through `engine/patches/` (then `node engine/apply.mjs --manifest`)
  and prove every hash unchanged (docs/engine-interface.md, "Proving an engine change"). Never copy GPL code into
  `lib/`, and reach the engine only through `engine/index.mjs` (`test/engine.mjs` enforces it).
- Write commit messages that say what changed and why.

## License

By contributing, you agree that your contributions are licensed under the Apache License 2.0 (see LICENSE and NOTICE).
Third-party code you add to an example keeps its own license; add its LICENSE file next to it.
