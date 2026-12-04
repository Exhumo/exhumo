# Exhumo

**Your agent fixes. Exhumo proves.**

Exhumo turns a flaky Go test into a seed that replays the failure bit for bit, on any machine. Then it runs your fix
on the failing seeds plus fresh ones and writes a certificate anyone can re-check. It runs on your machine: no
account, no service, nothing uploaded.

[Apache-2.0](LICENSE) · [npm: exhumo](https://www.npmjs.com/package/exhumo) · local only, no telemetry

**[Replay a real grpc-go crash in your browser](https://exhumo.github.io/exhumo/demo/grpc-go-6854/)** ·
[Try it in 30 seconds](#try-it-in-30-seconds) · [What it catches](#what-it-catches) ·
[What it does not do](#what-it-does-not-do)

[![The same grpc-go crash, replayed bit for bit: seed 138 fails with hash 860a2ea8aa97; the fixed version passes with 200ebbec5256](assets/readme-replay.png)](https://exhumo.github.io/exhumo/demo/grpc-go-6854/)

## Try it in 30 seconds

You need Node.js 24 or later. With an older `node`, Exhumo finds a Node.js 24 on the machine or offers to download
the official one, checked against nodejs.org's checksums.

```sh
npm install -g exhumo        # about 10 s
exhumo gallery replay grpc-go-6854
#   exhumo gallery: grpc-go #6854 reproduced bit for bit: seed 138, hash 860a2ea8aa97 (expected 860a2ea8aa97), status FAIL
#     panic: send on closed channel
exhumo gallery replay grpc-go-6854 --fixed
#   the same seed on grpc-go v1.60.1: passes (hash 200ebbec5256)
```

That is a real production crash from grpc-go issue #6854 ("panic: send on closed channel" after `GracefulStop`).
Seed 138 gives the issue's stack on v1.60.0, every time, on Linux, macOS, Windows and in a browser tab.

## Find and prove your own flake

Needs Go as well (`exhumo doctor` says how to get it).

```sh
# a small demo module first (10 s the first time, for the Go build)
cp -r "$(npm root -g)/exhumo/examples/flaky-demo" . && cd flaky-demo
exhumo flaky --seeds 1..10 -- go test ./...
#   | example.com/flaky-demo/registry | TestGetDialsOnce | flaky | 2, 4 | 2/10 | registry_test.go:21: ... dialed 2 times, want 1 |

# then your own module: every flaky test gets a seed and the exact command that replays it
cd ~/src/my-go-module
exhumo flaky -- go test ./...
```

The report prints the next commands with your seed filled in:

| command | what you get |
|---|---|
| `exhumo replay` | the same output and hash, every time |
| `exhumo explain` | the few preemptions the failure needs, with goroutine and file:line |
| `exhumo verify-fix` | the failing seeds plus fresh ones, run on your fixed build |
| `exhumo certify` | a certificate for the pull request; re-check it anywhere with `exhumo check-cert certificate.json --all` |

The whole path, step by step: [docs/reference.md](docs/reference.md#60-second-quickstart).

To share a failing run: `exhumo share <run dir>` writes a folder with the run and a static viewer that replays it in
a browser tab and checks the hash. Host it anywhere static (GitHub Pages works) or attach it. See
[docs/share.md](docs/share.md).

## What it catches

Measured with the product as shipped (default schedule rotation, every catch replayed 3 times, fixed-build controls)
on our own sets of real Go CI flakes from public issues (etcd, Prometheus, Kubernetes, go-ethereum, grpc-go and
others), with each project's own test and command, no harness written for the bug.

| set | within 100 seeds | within 1,000 seeds |
|---|---|---|
| **fresh set**: 22 flakes registered before we looked (21 countable) | **6 of 21** | **8 of 21** |
| all fresh flakes measured so far | 7 of 26 (27%) | 10 of 26 (38%) |
| the original 13 CI flakes | 6 of 13 found, 3 to 4 confirmed against a fixed build | 8 of 13 found, 4 to 5 confirmed |

- **Roughly 1 in 4 to 1 in 3 real flakes it has never seen.** The fresh set is the honest number for unseen bugs;
  the original 13 are the flakes the schedules were developed on. n is small (95% interval for 10 of 26: 22% to 57%),
  and we chose these sets: yours may differ. One fresh flake cannot be counted: its fixed build also fails in our
  guest.
- **No false alarms on fixes.** 0 runs with the bug's symptom on fixed builds.
- **Every catch replays bit for bit.** Each one replayed 3 times out of 3 with the same hash; 18,233 runs made on both
  a Windows PC and a Mac gave 0 hash differences. The gallery's seeds give the same hashes on Linux, macOS, Windows
  and in the browser.
- **Fixes are proven, not hoped.** `exhumo certify` passes only when the buggy build fails on recorded seeds and
  enough fixed runs pass to bound its failure rate below the buggy one (Clopper-Pearson, 95%). The certificate lists
  every seed and output hash; `exhumo check-cert --all` re-runs all of them (without `--all` it re-runs a sample,
  which can miss a forged entry).

| demo | seed | buggy build | fixed build |
|---|---|---|---|
| grpc-go #6854 ([in the browser](https://exhumo.github.io/exhumo/demo/grpc-go-6854/)) | 138 | FAIL, hash `860a2ea8aa97` | ok, hash `200ebbec5256` |
| etcd #20271, data loss after a snapshot and a defragment ([capsule](https://github.com/Exhumo/exhumo/releases/download/v0.5.0-rc.6/etcd-20271-seed4.capsule)) | 4 | FAIL, hash `b75c049f4b4c` (114 of 120 seeds fail) | 0 of 120 seeds fail |

The etcd case uses a driver written from the fix's own reproducer (`exhumo capsule verify etcd-20271-seed4.capsule`
replays it). The grpc-go case is in the gallery:


<!-- gallery:begin (generated by tools/refs.mjs docs) -->
| issue | crash | gallery seed and hash | buggy build | fixed build |
|---|---|---|---|---|
| [grpc-go #6854](https://github.com/grpc/grpc-go/issues/6854) | `panic: send on closed channel` after `GracefulStop` | seed 138, `860a2ea8aa97` | exact stack on 1 of 152 seeds | 0 of 101 fail |
| [quic-go #4705](https://github.com/quic-go/quic-go/issues/4705) | `panic: close of closed channel` in `http3.Server` | seed 1, `8fa3f07d3a86` | exact stack on 50 of 50 seeds | 0 of 50 fail |
| [nats.go #1882](https://github.com/nats-io/nats.go/issues/1882) | `panic: send on closed channel` at shutdown, with a concurrent `Drain` | seed 1, `67fc5407d141` | exact stack on 50 of 50 seeds | 0 of 50 fail |
| [fasthttp #1205](https://github.com/valyala/fasthttp/issues/1205) | nil pointer dereference in `RequestCtx.Done` | seed 1, `c47ec216e1ce` | exact stack on 50 of 50 seeds | 0 of 50 fail |
<!-- gallery:end -->

## What it does not do

- **Go first.** Go, C and Rust programs built as static linux/arm64 binaries (`CGO_ENABLED=0`; cgo only for `-race`).
  Python test suites are a beta. Node.js runs, but we have not shown that it catches real Node.js flakes (across
  Python and Node.js: 1 solid catch out of 11 real bugs).
- **No external services, inside or outside.** The guest has loopback only: no real network, no real disk, no
  external database (stub them, or ship fixtures with `--file`). Exhumo itself makes no network request unless you
  ask it to (download Node.js or Go, send a result to your CI or chat with `--send`).
- **A miss proves nothing.** If no seed fails, your code is not shown to be correct: the schedule search did not
  reach the bug. The flakes it misses most are timing bugs of overloaded CI machines and rare real races.
- **A certificate needs a frequent enough failure.** With its default plan (seeds 1 to 30 plus a short probe per
  schedule), `certify` proves fixes for flakes that fail on roughly 1 seed in 10 or more. For rarer flakes it answers
  "not proven" instead of guessing; raise the seed count to go further.
- **Seeds belong to one binary.** Changing code, Go version, build flags or test arguments changes what a seed does.
- **Slower than native.** About 0.3 to 2 CPU-seconds per run for a small Go test; a 3-member etcd cluster takes 10 to
  60 s per seed.
- **A shared capsule contains your compiled test binary.** Do not share one for code you may not distribute.

## Troubleshooting

- `exhumo doctor` checks Node.js, the pinned engine, Go and the optional tools, and says how to get what is missing.
- npm 11 may warn that the package's `postinstall` script is not in `allowScripts`. It is harmless: Exhumo applies
  the engine's patches on first use, and `exhumo doctor` confirms the engine is the pinned one.
- Nothing found? Try more seeds (`--seeds 1..1000`), `--smp 2`, `--sick gentle`; see
  [docs/reference.md](docs/reference.md). A miss proves nothing about your code.

## How it works

1. `exhumo build` compiles the test binary for linux/arm64, reproducibly, and wraps it in a tiny initrd.
2. The binary boots as PID 1 in Linux 7.3 compiled to WebAssembly ([unkernel](https://github.com/pithings/unkernel)), run by Node.js.
3. The guest sees only a virtual clock and seeded randomness; the seed decides where timer interrupts, and so preemptions, land.
4. Exhumo searches seeds until the test fails with your CI's message; same seed, same binary: same run, same output hash.
5. `explain` shrinks a failing run to the preemptions that matter; `verify-fix` and `certify` re-run the seeds on the fix.

## Works with coding agents

An agent can hunt the seed, write the fix and attach the certificate to the pull request; the reviewer re-runs
`exhumo check-cert --all` instead of trusting it. JSON output (`--format agent`), an MCP server, a GitHub Action and
`exhumo init --agents`: see [docs/agents.md](docs/agents.md) and [llms.txt](llms.txt).

## Documentation

- [docs/reference.md](docs/reference.md): every command, option, clock and schedule, output layout, limits
- [docs/certificates.md](docs/certificates.md), [docs/capsule.md](docs/capsule.md), [docs/share.md](docs/share.md)
- [docs/agents.md](docs/agents.md) (MCP server, `--format agent`, `exhumo init --agents`), [llms.txt](llms.txt)
- [docs/integrations.md](docs/integrations.md) (GitHub, GitLab, Slack, trackers), [docs/runtimes.md](docs/runtimes.md) (Python, Node.js)
- [docs/gallery.md](docs/gallery.md) (the real-bug gallery), [docs/licensing.md](docs/licensing.md) (what ships under which licence)

## Bring me your flaky test

The most useful contribution is a flaky test Exhumo misses. Open a
[capture report](https://github.com/Exhumo/exhumo/issues/new?labels=capture-report) with the CI log and the
`summary.json` of the hunt directory: no code needed, and a miss is as useful as a catch. New gallery reproductions
are welcome too. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Exhumo's own code is licensed under the Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)). It is free and
fully unlocked. The npm package bundles the engine it runs on, a frozen fork of unkernel 0.3.0 whose `unkernel.wasm`
contains the Linux kernel and BusyBox (GPL-2.0) and the kwemu emulator (GPL-2.0-or-later), unmodified. Its complete
corresponding source is published as a release asset next to every release: see
[engine/gpl/GPL-SOURCE.md](engine/gpl/GPL-SOURCE.md), [THIRD-PARTY.md](THIRD-PARTY.md) and
[docs/licensing.md](docs/licensing.md).
