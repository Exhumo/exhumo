# The capsule (`exhumo.capsule`)

A capsule is one run of one program, as a single file. It is the object a bug travels as:

```
capture (hunt, flaky, quarantine lane) -> capsule -> link (exhumo share) -> certificate (exhumo certify) -> Atlas family
```

| where | what refers to the capsule |
|---|---|
| `exhumo share` | writes `exhumo.capsule` next to the viewer; the page replays it in the browser |
| `exhumo certify` | writes `capsules/buggy.capsule` (the buggy image and its failing seeds) and `capsules/fixed.capsule`; `certificate.json` names them by file, SHA-256 and run id; `check-cert` re-runs from them alone |
| Crash Atlas | a family's `capsule` is its canonical run (run id); `exhumo atlas build-site --capsules <dir>` links its page to the capsule replayed in the browser |
| quarantine lane | a capture is shared with `exhumo share`, so it is a capsule |
| `exhumo ui` / dashboard | lists the capsules under `.exhumo/` (headers only) and links each to its hunt; `/api/capsule?id=` gives `capsule inspect` |

Nothing on the hunt / replay path reads capsules. No seed, hash or published fingerprint depends on them.

## Commands

```sh
exhumo capsule pack .exhumo/hunt-x --seed 7 -o bug.capsule    # a run (hunt / replay dir, gallery case, or image --seed S -- args)
exhumo capsule pack grpc-go-6854 -o grpc-go-6854.capsule       # a gallery case
exhumo capsule pack .exhumo/park-hunt --seed 3 --snapshots 4   # exhumo-park-1: embed 4 park points
exhumo capsule pack .exhumo/py-hunt --seed 2 --no-runtime      # a Python / Node.js image: the runtime layer by reference
exhumo capsule inspect bug.capsule [--json]                    # what is in it (no run)
exhumo capsule verify bug.capsule [--all] [--trace]            # re-execute it here
exhumo capsule unpack bug.capsule -o dir                       # the image (+ runtime sidecar, park points) and the replay command
exhumo share bug.capsule                                       # the capsule as a link
```

`verify` checks, in order: every blob's SHA-256, every layer's and the image's; the run id; that this exhumo runs the
capsule's unkernel build (else exit 2, "cannot check here": another build gives other runs); then it re-executes the
seed with `lib/engine.mjs`, the reference engine, under the capsule's clock (`--all`: its other seeds too), and an
`--smp` run must use the recorded rewritten SMP kernel. Each embedded park point is restored and run to the end, and
must give the run's hash. `--trace` also runs the viewer's code in Node and compares the hash and the timeline.
Exit 0 verified, 1 does not hold, 2 cannot check here.

## What a capsule holds

- **the image**, as layers. A Go / C / Rust image is one layer. A Python or Node.js runtime image (`lib/rt`) is two:
  the runtime layer (the pinned CPython or Node.js root file system, the same bytes for every project) and the
  application layer (exhumo's init and runner, the program description, dependencies, project files). With
  `--no-runtime` the runtime layer is carried by reference (its SHA-256, its OCI pin and its exhumo cache key) and comes
  back from the exhumo cache on unpack. The `image.runtime` block names the language, version, OCI pin and command.
- **the schedule**: seed, program args and every schedule parameter of the clock: `exhumo-clock-1` (chaos, jump, step,
  jitter), `explore` / `faithful` (with `--pp` p, qmax, jump), `exhumo-smp-1` (`--smp` cpus, q range, nsi, nsk, eps;
  `engine.smpKernel` is the SHA-256 prefix of the rewritten SMP kernel), `exhumo-park-1` (park every, zero-free), fork
  mode (`at`), memory and kernel environment.
- **the expected result**: output hash, status, signature, failure line, clock reads, virtual time; and `seeds`: other
  seeds of the same image and schedule with their hashes (a certificate's failing seeds).
- **the engine**: unkernel version and `unkernel.wasm` SHA-256.
- **the timeline** (`trace`): every piece of console output with the clock reads and virtual time at which it appeared,
  recorded by the viewer's own code (`coarse: true` for fork-mode runs: the output, without the moments).
- the **explanation** (an `exhumo explain` report), the **crash marker**, the **park points** (`snapshots`), where the
  run replays (`browser`: in the browser, or why not), the replay command, the share tier.

### Run id

`id` = `sha256:` of the canonical JSON (sorted keys) of `{ image (SHA-256), seed, args, params (without tmo), engine
(unkernel.wasm SHA-256), smpKernel, hash }`. Two capsules of the same run have the same id, whatever else they carry.
Certificates and Atlas families refer to capsules by it.

## File format (`exhumo.capsule/2`)

One file, `<name>.capsule` (`exhumo.capsule` inside a share bundle):

```
"EXHCAP02" (8 bytes) | header length (u32, little-endian) | header (JSON, UTF-8) | payload (the blobs)
```

`header.blobs` maps each blob name to `{ offset (in the payload), size, sha256 }`. Blobs: `image.NNN` (or
`runtime.NNN` and `app.NNN`), 2 MiB each (`--chunk`), and `park.KKKK` (a gzip'd unkernel snapshot of a park point; its
clock state, output prefix and jump list are in `snapshots.points[].meta`). Split form (`exhumo share --split`,
`capsule pack --split`): `capsule.json` (the same header) and one file per blob, named by `blobs[name].file`,
base64 text when `enc` is `"b64"`.

```jsonc
{
  "format": "exhumo.capsule/2", "id": "sha256:3b7e3e73...", "created": "...", "exhumo": "...",
  "title": "grpc-go #6854: panic: send on closed channel after GracefulStop", "url": "https://github.com/...",
  "source": { "kind": "gallery|run|image|capsule|certificate", "case": "grpc-go-6854", "which": "buggy" },
  "run": { "seed": 138, "args": ["1", "1", "4", "1000"],
           "params": { "mode": "boot", "at": null, "clock": "exhumo-clock-1", "chaos": 0.05, "jump": 4, "step": 0.02, "jitter": 1, "mem": 256, "kenv": "" } },
  //       --smp:   { "mode": "boot", "clock": "exhumo-smp-1", "smp": { "cpus": 2, "qmin": 2000, "qmax": 20000, "nsi": 3, "nsk": 50, "eps": 0.00005 }, ... }
  //       --pp:    { "clock": "explore", "pp": { "p": 0.1, "qmax": 5000, "jump": 4 }, ... }
  //       park:    { "clock": "exhumo-park-1", "park": { "every": 4000, "unit": "reads" }, "zeroFree": true, ... }
  "seeds": [{ "seed": 141, "status": "FAIL", "hash": "..." }],
  "expected": { "hash": "860a2ea8aa97", "status": "FAIL", "sig": "panic: send on closed channel", "failure": "...", "reads": 41626, "vms": 11389.4 },
  "engine": { "version": "0.3.0-261129-61519ce", "wasmSha256": "041e9575...", "clock": "exhumo-clock-1", "smpKernel": "b29dcd707355 (--smp only)" },
  "image": { "sha256": "80f16b32...", "size": 7381903, "encoding": "cpio+gzip", "embedded": true, "chunkSize": 2097152,
             "layers": [{ "role": "image", "offset": 0, "size": 7381903, "sha256": "80f16b32...", "embedded": true, "chunks": ["image.000", "image.001", "image.002", "image.003"] }],
             "runtime": null },
  "blobs": { "image.000": { "offset": 0, "size": 2097152, "sha256": "..." } },
  "trace": { "every": 256, "vAt": [0, 61.7], "chunks": [[1014, 246.77, "init: lo up"]], "by": "viewer/replay-core.js (Node)" },
  "crash": { "n": 41580, "V": 11383.45, "Vend": 11383.981, "line": "panic: send on closed channel" },
  "explain": null,
  "snapshots": null,
  "browser": { "replay": true },
  "replay": "exhumo gallery replay grpc-go-6854"
}
```

Schema: [schemas/v1/capsule.schema.json](../schemas/v1/capsule.schema.json).

### `exhumo.capsule/1`

The format of earlier releases (`capsule.exh`: `EXHCAP01` + the same layout, or `capsule/capsule.json` +
`image.NNN`), [docs/share.md](share.md). Every reader (`exhumo capsule`, `share unpack`, `share <capsule>`, check-cert,
the viewer) opens it as a one-layer `/2` capsule; its run id is computed the same way. `exhumo share --capsule-format 1`
still writes it, for `exhumo-clock-1` boot-mode runs.

## Limits

- The browser replays boot-mode `exhumo-clock-1`, `explore` / `faithful` (with or without `--pp`) and `--smp` runs.
  `exhumo-park-1` and fork-mode capsules (Python / Node.js runtime images fork after start-up by default) show the
  recording in the browser and replay in Node (`exhumo capsule verify`).
- `--smp` in the browser needs a cross-origin isolated page and JSPI (Chrome or Edge 137+); the SMP kernel is
  rewritten in the tab (about 1.5 to 5 s, once per page).
- Park points restore in Node only. Each is a few MiB gzip'd (about 3 MiB for the flaky demo at 256 MiB of guest
  memory); they are a team-tier feature of `exhumo share`.
- A capsule holds the program image (your compiled binary and the files built into it), its arguments and its console
  output: share it as you would share the binary. `--no-image` keeps only the image's hash.
