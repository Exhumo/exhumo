# Replay gallery

Every entry is a real crash from a public issue, an image built from the issue text, a seed that reproduces the
crash, and the hash of the run. Replaying the seed gives the same guest output, bit for bit, on any machine with the
same Exhumo engine. This file, the README table and the case READMEs are generated from [refs.json](refs.json).

Engine for every entry: `exhumo-clock-1`, unkernel 0.3.0-261129-61519ce (unkernel.wasm `041e9575851adc93bd7f3b99a7e5fb00cc94db88326bff521371262de22270e9`), boot mode,
`--chaos 0.05 --jump 4`, step 0.02, jitter 1, 256 MiB guest. Recorded with Node.js v24.x.

## Crashes (buggy release)

| issue | image | seed | args | expected | hash |
|---|---|---:|---|---|---|
| [grpc-go #6854](https://github.com/grpc/grpc-go/issues/6854) | `grpc6854-buggy.cpio.gz` | 138 | `1 1 4 1000` | FAIL: `panic: send on closed channel` | `860a2ea8aa97` |
| [quic-go #4705](https://github.com/quic-go/quic-go/issues/4705) | `quic4705-buggy.cpio.gz` | 1 | `4 3 3` | FAIL: `panic: close of closed channel` | `8fa3f07d3a86` |
| [nats.go #1882](https://github.com/nats-io/nats.go/issues/1882) | `nats1882-buggy.cpio.gz` | 1 | `4 50 1 3` | FAIL: `panic: send on closed channel` | `67fc5407d141` |
| [fasthttp #1205](https://github.com/valyala/fasthttp/issues/1205) | `fh1205-buggy.cpio.gz` | 1 | `8 50 1` | FAIL: `panic: runtime error: invalid memory address or nil pointer dereference` | `c47ec216e1ce` |

## Fixes (same seed, fixed release)

| issue | image | seed | expected | hash |
|---|---|---:|---|---|
| grpc-go #6854 (v1.60.1) | `grpc6854-fixed.cpio.gz` | 138 | ok | `200ebbec5256` |
| quic-go #4705 (v0.48.1) | `quic4705-fixed.cpio.gz` | 1 | ok | `887df5007b35` |
| nats.go #1882 (v1.45.0) | `nats1882-fixed.cpio.gz` | 1 | ok | `fca0a53287b2` |
| fasthttp #1205 (v1.34.0) | `fh1205-fixed.cpio.gz` | 1 | ok | `c41c6b7657a8` |

## Commands

```sh
exhumo gallery replay grpc-go-6854          # checks the image SHA-256, then replays with --expect
exhumo gallery verify                         # every entry whose image is present

exhumo replay grpc6854-buggy.cpio.gz --seed 138 --chaos 0.05 --jump 4 --expect 860a2ea8aa97 -- 1 1 4 1000
exhumo replay quic4705-buggy.cpio.gz --seed 1 --chaos 0.05 --jump 4 --expect 8fa3f07d3a86 -- 4 3 3
exhumo replay nats1882-buggy.cpio.gz --seed 1 --chaos 0.05 --jump 4 --expect 67fc5407d141 -- 4 50 1 3
exhumo replay fh1205-buggy.cpio.gz --seed 1 --chaos 0.05 --jump 4 --expect c47ec216e1ce -- 8 50 1
exhumo replay grpc6854-fixed.cpio.gz --seed 138 --chaos 0.05 --jump 4 --expect 200ebbec5256 -- 1 1 4 1000
exhumo replay quic4705-fixed.cpio.gz --seed 1 --chaos 0.05 --jump 4 --expect 887df5007b35 -- 4 3 3
exhumo replay nats1882-fixed.cpio.gz --seed 1 --chaos 0.05 --jump 4 --expect fca0a53287b2 -- 4 50 1 3
exhumo replay fh1205-fixed.cpio.gz --seed 1 --chaos 0.05 --jump 4 --expect c41c6b7657a8 -- 8 50 1
```

Exit code 1 means the run failed as expected (a crash), 0 that it passed. Exit code 2 means the hash differs: please open
an issue with your `run.json`, OS, CPU and Node.js version. Cross-machine determinism is what this gallery exists to test.

## Search statistics (the published images)

| issue | buggy: seeds run | matched the oracle | other failures | first match | fixed: seeds run | failed |
|---|---:|---:|---:|---:|---:|---:|
| grpc-go #6854 | 152 | 1 | 81 | seed 138 | 101 | 0 |
| quic-go #4705 | 50 | 50 | 0 | seed 1 | 50 | 0 |
| nats.go #1882 | 50 | 50 | 0 | seed 1 | 50 | 0 |
| fasthttp #1205 | 50 | 50 | 0 | seed 1 | 50 | 0 |

## Images (SHA-256)

The images are reproducible: `examples/real-bugs/build.sh all` rebuilds them byte for byte with Go 1.24.7 from any
checkout path. Check downloaded ones with `sha256sum -c SHA256SUMS`.

| image | sha256 |
|---|---|
| `grpc6854-buggy.cpio.gz` | `80f16b32ca7b2ab8867f0a00024a4ed2d6ca047d88341db23337ce4ebbbcc179` |
| `grpc6854-fixed.cpio.gz` | `62342e96b133557d007d5088d9362aafbeb8c63f4de8875991cf7163e7716380` |
| `quic4705-buggy.cpio.gz` | `2d91a8a07e27af7d1c1ba9bd2e6dcda292fb48587cb7ebec1f66da68a6fe85da` |
| `quic4705-fixed.cpio.gz` | `01e17d6a151bd661cca6a1d9167f96c0f7b8e698c0ff5667ec20ced4283956e5` |
| `nats1882-buggy.cpio.gz` | `45e41f14bb4ed44fde20e5cb55866855d91e2c4f7968ebc6b2b93be622728cfe` |
| `nats1882-fixed.cpio.gz` | `fe6f3b0c68728da0384722be23f4f66b1526936c131a060547c6e6f26a274399` |
| `fh1205-buggy.cpio.gz` | `2f2ed83062c7071f2fff3edc22ec166b808e65606e711b6d3a3f18743014aeda` |
| `fh1205-fixed.cpio.gz` | `8f284968d3494c0bbde06cf33e74b14dfe232c07eb64962a1cf9b8417e82d86e` |

## One engine

The browser demo, the research engine and the Exhumo CLI share one clock model. Cross-check: on the research build
of the gRPC image (SHA-256 `fe244cc43c20b595…`, not reproducible), seed 26 with args `1 1 4 1000` gives
hash `bc10e4ccfb5d` (`panic: send on closed channel`) in all three. The gallery above uses the reproducible rebuilds instead, so its
seeds and hashes differ from that research run; the browser demo must load these images to show the same numbers.

## Add an entry

Open a pull request with a case directory under `examples/real-bugs/` (load program, go.mod pairs, oracle, README),
a line in `examples/real-bugs/cases.tsv`, and the hunt results; `node tools/refs.mjs make` and `docs` regenerate
this page. A maintainer replays it on a second machine before merging.
