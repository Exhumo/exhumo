# Third-party components and distribution notes (not legal advice)

Exhumo's own code (CLI, engine harness, MCP server, GitHub Action, examples, contrib) is licensed under the Apache
License 2.0 (see [LICENSE](LICENSE) and [NOTICE](NOTICE)). Hosted search and enterprise features are separate and
proprietary; they are not in this repository. The components below keep their own licenses.

## What the npm package contains and what it depends on

| component | where | license | how Exhumo uses it |
|---|---|---|---|
| Exhumo (`bin/`, `lib/`, `action/`, `assets/init.c`, `assets/build-init.sh`, `contrib/`, `examples/`) | this package | Apache-2.0 | the CLI, the engine harness, the MCP server, the GitHub Action, the optional redaction tooling |
| `assets/init-aarch64` (guest PID 1) | this package | Apache-2.0 (Exhumo's `assets/init.c`) + nolibc headers used under MIT | compiled freestanding: **no glibc, no musl, no libgcc** is linked. Rebuild: `assets/build-init.sh`; expected SHA-256 in `assets/init-aarch64.sha256` |
| `assets/runner-aarch64` (`/prog` of Python/Node.js images) | this package | Apache-2.0 (Exhumo's `assets/runner.c`) + nolibc headers used under MIT | built like the init (`assets/build-init.sh`, third output); expected SHA-256 in `assets/runner-aarch64.sha256` |
| CPython, Node.js and their shared libraries (Python/Node.js images, opt-in) | *not bundled*: fetched at image build time from the official `python:X.Y-alpine` / `node:N-alpine` images (linux/arm64, pinned digests in `lib/rt/python.mjs`, `lib/rt/node.mjs`) | CPython: PSF-2.0; Node.js: MIT; musl: MIT; OpenSSL: Apache-2.0; libffi, expat: MIT; zlib; SQLite: public domain; libstdc++/libgcc_s: GPL-3.0 with the GCC Runtime Library Exception; others as in Alpine | copied into images built on the user's machine (readline and gdbm, GPL-3.0, are left out); Exhumo does not redistribute them |
| nolibc (Linux v6.12 `tools/include/nolibc`, vendored in `assets/nolibc/`) | this package | `LGPL-2.1 OR MIT` (SPDX header in each file); Exhumo elects **MIT** | header-only C runtime for the guest init |
| **unkernel `0.3.0-261129-61519ce`** (exact pin) | **Exhumo's frozen fork** (`engine/`): upstream's npm tarball (sha256 `bc592605…` as published) vendored in `engine/upstream/` without the two renderer wasm files (`…-stripped.tgz`, sha256 `9c8370de…`) plus `engine/patches/`; bundled in the npm package as `node_modules/unkernel`; upstream [github.com/pithings/unkernel](https://github.com/pithings/unkernel) | package.json: `MIT AND GPL-2.0-only`. Its own THIRD-PARTY.md: unkernel's own code GPL-2.0-or-later, `js/` and `web/` MIT, kernel patches GPL-2.0-only, wasm-ld patches `Apache-2.0 WITH LLVM-exception` | imported as a library; `unkernel.wasm` is booted as the guest kernel |
| Linux 7.3.4 (+ unkernel's arch/wasm patches) | inside `unkernel.wasm` | GPL-2.0-only | the guest kernel |
| BusyBox 1.37.0 | base initramfs inside `unkernel.wasm` | GPL-2.0-only | present in the kernel bundle; Exhumo guests boot Exhumo's own `/init` instead |
| virglrenderer, naga, … | `virgl.wasm`, `kwvk-naga.wasm` in the unkernel package | MIT / Apache-2.0 / GPL-2.0-or-later | not used by Exhumo; **removed from the fork** (`engine/patches/0004`), so no Exhumo package or bundle contains them. Not in the vendored tarball either (stripped re-pack); earlier commits of the git repository still hold upstream's full tarball (see [docs/licensing.md](docs/licensing.md)) |
| @modelcontextprotocol/sdk 1.32.2, zod 4 and their dependencies (95 packages) | npm dependencies | MIT (85), ISC (7), BSD-3-Clause (2: `qs`, `fast-uri`), BSD-2-Clause (1: `json-schema-typed`) | the MCP server |

### The engine fork, pinning and runtime verification

Exhumo no longer installs unkernel from the npm registry. `engine/` holds the upstream package without its two renderer
wasm files (`engine/upstream/unkernel-0.3.0-261129-61519ce-stripped.tgz`; its sha256 and npm integrity, and those of
upstream's package as published, in `engine/fork.json`), our changes as
reviewable patch files (`engine/patches/series`), and the sha256 of every file of the result. `npm install` takes
unkernel from the vendored tarball (no network) and `engine/apply.mjs` (postinstall) applies the series and verifies
every file. The npm package bundles the patched fork (`bundleDependencies`), so installing Exhumo needs neither the
registry nor install scripts. Layout and interface: [docs/engine-interface.md](docs/engine-interface.md).

- At runtime (`lib/unkernel-pin.mjs`), every engine process checks the installed version, **the SHA-256 of
  `unkernel.wasm`** (`041e9575851adc93bd7f3b99a7e5fb00cc94db88326bff521371262de22270e9`) and the patched host files
  before it boots anything, and refuses to run on another build (exit 3). `EXHUMO_ALLOW_UNPINNED=1` overrides this;
  `run.json` then records `pinned: false`. `exhumo doctor` shows the check.
- The patches change three files of unkernel's MIT-licensed JavaScript SDK (`dist/_chunks/core.mjs`,
  `dist/_chunks/node.mjs`, `dist/web.mjs`: the leak fix v2 and JIT determinism; every changed line is marked
  `[exhumo patch]` or listed in the `.edits` file) and remove `virgl.wasm` and `kwvk-naga.wasm`. The MIT notice stays
  in place. `unkernel.wasm` is not modified.
- `tools/upstream-watch.mjs` reports what a new upstream release would change (patches, interface, hashes). It never
  upgrades anything.

## GPL-2.0 source availability

Exhumo now **ships `unkernel.wasm`** (Linux, kwemu, BusyBox: GPL-2.0) in its npm package and in every share viewer
bundle, so it has the source obligations of a distributor (GPL-2.0 §3). What is distributed where, what must go with
it, the automated check (`tools/check-gpl-source.mjs`, run by `prepack`, `test/engine.mjs` and `tools/release.sh`)
and the open questions for counsel are in **[docs/licensing.md](docs/licensing.md)**. In short:

- every copy of `unkernel.wasm` travels with the GPL text and `engine/gpl/` (source notices, where to download the source, source
  list, the hash of the corresponding-source archive that `engine/gpl/assemble-corresponding-source.sh` rebuilds);
- self-hosted and offline deliveries must contain the corresponding-source archive itself;
- the corresponding-source archive is published as a release asset next to every release (`engine/gpl/SOURCE-DOWNLOAD.txt`);
  `tools/release.sh --release` checks that the notice names it;
- the renderers (`virgl.wasm`, `kwvk-naga.wasm`), whose source is not in the kit, are not shipped; the private git
  repository still contains them inside the vendored tarball and must not be published as is;
- programs that run *on* Linux (the user's binaries, Exhumo's `/init`, the example images) are not derivative works
  of the kernel (the kernel's `COPYING` syscall note); whether code that the SMP rewriter links into the kernel's
  call table is, is question Q1 of docs/licensing.md;
- hosted runners (running the engine on our servers) are not distribution under GPL-2.0 (no network clause; Q10);
- unkernel's package.json says `GPL-2.0-only`, its THIRD-PARTY.md says its own code is `GPL-2.0-or-later` (Q4, Q13).

## Example programs and the Go modules compiled into the published images

The load programs, oracles and `examples/flaky-demo` are Apache-2.0 (Exhumo's own). Only the images built by
`examples/real-bugs/build.sh` from this repository (with the nolibc `/init`, SHA-256 in `docs/SHA256SUMS`) are
release assets; older images built with a static-glibc `/init` must not be published. The published images are built with
`examples/real-bugs/build.sh` (Go 1.24.7, reproducible flags) and statically include these modules (from
`go version -m`, generated by `tools/gen-notices.py`). Any release that attaches the images attaches
`NOTICES-examples.txt` with the full license texts.

| module | version(s) | license |
|---|---|---|
| `google.golang.org/grpc` | v1.60.0 (buggy), v1.60.1 (fixed) | Apache-2.0 |
| `google.golang.org/genproto/googleapis/rpc` | v0.0.0-20231002182017-d307bd883b97 | Apache-2.0 |
| `google.golang.org/protobuf` | v1.31.0 | BSD-3-Clause |
| `github.com/golang/protobuf` | v1.5.3 | BSD-3-Clause |
| `github.com/quic-go/quic-go` | v0.48.0 (buggy), v0.48.1 (fixed) | MIT |
| `github.com/quic-go/qpack` | v0.5.1 | MIT |
| `github.com/nats-io/nats.go` | v1.43.0 (buggy), v1.45.0 (fixed) | Apache-2.0 |
| `github.com/nats-io/nats-server/v2` | v2.10.29 | Apache-2.0 |
| `github.com/nats-io/jwt/v2`, `nkeys`, `nuid` | v2.7.4, v0.4.11, v1.0.1 | Apache-2.0 |
| `github.com/minio/highwayhash` | v1.0.3 | Apache-2.0 |
| `github.com/valyala/fasthttp` | v1.33.0 (buggy), v1.34.0 (fixed) | MIT |
| `github.com/valyala/bytebufferpool` | v1.0.0 | MIT |
| `github.com/andybalholm/brotli` | v1.0.4 | MIT |
| `github.com/klauspost/compress` | v1.15.0, v1.18.0 | Apache-2.0 AND BSD-3-Clause AND MIT (per directory) |
| `golang.org/x/crypto`, `x/net`, `x/sys`, `x/text`, `x/time`, `x/exp` | several | BSD-3-Clause |
| Go standard library and runtime | go1.24.7 | BSD-3-Clause |

The images are release assets, not part of the git tree or the npm package.

## Optional redaction tooling

`contrib/capture-redact` (Go module `exhumo/capture-redact`: packages `capture` and `redact`, commands `redact`
and `leakscan`, default rules) is Apache-2.0 and uses only the Go standard library. `exhumo redact` builds it with the
local Go toolchain on first use.

## Trademark

"exhumo" is a working name. It has not been checked.
