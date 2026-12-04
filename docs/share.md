# Clickable bug reports (`exhumo share`)

`exhumo share` turns one failing run into a folder you can host or attach: the run's capsule and a static viewer.
Nothing is uploaded; host the folder (GitHub Pages, a bucket, any static server) to get a link, or try it locally
with `cd <folder> && python3 -m http.server` and http://localhost:8000/ (a page opened straight from the file system
cannot load the capsule, and says so). Whoever opens the page watches the real program fail in their browser,
with nothing to install. The page then checks that it was the same execution as the reporter's, bit for bit, and lets
them scrub through the run to the exact moment of the failure, with the explanation drawn on the timeline.

This command is opt-in. Nothing on the hunt / replay path loads `lib/share*.mjs`, `lib/capsule*.mjs` or `viewer/`,
and no seed, hash or published fingerprint changes. Any run can be shared: every clock, `--pp`, `--smp`, fork mode,
Python / Node.js runtime images.

```sh
exhumo share grpc-go-6854                                   # a gallery case
exhumo share .exhumo/replay-138-1796293592614               # a replay or hunt directory (run.json): its failing seed
exhumo share .exhumo/flaky/example.com_flaky-demo_registry  # a package of `exhumo flaky` (a red CI run)
exhumo share .exhumo/build/cache.test.cpio.gz --seed 4 -- -test.run '^TestGet$'   # an image, a seed and the args
#   --explain <explain dir>   attach an `exhumo explain` report (found automatically under .exhumo/ when it exists)
#   -o <dir>                  output directory (default .exhumo/share/<name>)
#   --url <URL>               where the directory will be hosted: used for the snippets and the link preview
#   --split                   capsule/capsule.json + one file per blob instead of one exhumo.capsule file
#   --no-runtime              a Python / Node.js image's runtime layer by reference (exhumo cache), not embedded
#   --snapshots K             exhumo-park-1 runs: embed K park points (instant seeking; team tier)
#   --capsule-format 1        the earlier exhumo.capsule/1 layout (exhumo-clock-1 boot runs only)
#   --no-image                put only the image's SHA-256 in the capsule (the viewer then shows the recording)
#   --lang en|fr              language of the page (default: the visitor's browser)
#   --tier free|team          see "Tiers" below
exhumo share unpack exhumo.capsule -o bug.cpio.gz           # the image back out of a capsule (/2 or /1), checked
exhumo share bug.capsule                                    # a capsule (from exhumo capsule pack, certify, quarantine) as a link
```

Before it writes anything, `share` runs the seed in Node with `viewer/replay-core.js`, the same file the browser runs
(for the runs the browser replays; `lib/capsule-park.mjs` for `exhumo-park-1`, `lib/engine.mjs` for fork mode). If
that run's hash differs from the run's own hash, it stops with exit 2, and no capsule is written. The same run records
the timeline.

It writes:

| file | what |
|---|---|
| `exhumo.capsule` | the capsule (`exhumo.capsule/2`, [docs/capsule.md](capsule.md)): run, schedule, expected result, timeline, explanation, image |
| `capsule/capsule.json` + one file per blob (with `--split`, or `--b64`) | the same capsule for hosts that want small files |
| `index.html`, `viewer/`, `lib/`, `engine/smp/`, `coi-sw.js` | the static viewer, the clocks the browser runs (`lib/clock2.mjs`, `lib/pp.mjs`, `lib/smp/core.mjs`, and the SMP rewriter and its thunks `engine/smp/wasmrw.mjs`, `engine/smp/thunks.mjs`: the package's own files), the pinned engine (unkernel web build, gzipped kernel, licences), and the service worker that makes the page cross-origin isolated for `--smp` capsules |
| `viewer.json` | where the viewer finds the capsule and the kernel |
| `preview.svg`, `preview.png` | the link-preview card (`og:image`); the PNG needs a headless Chrome (`$EXHUMO_CHROME` or on the `PATH`) |
| `ISSUE.md`, `chat.txt`, `jira.txt` | text to paste into a GitHub or GitLab issue (Markdown with the card), Slack or Linear (one line, unfurled from the card), and Jira (wiki markup) |

`--capsule-format 1` writes the `exhumo.capsule/1` layout of earlier releases instead (`capsule/capsule.json` +
`image.NNN`, or `capsule.exh` with `--exh`), for `exhumo-clock-1` boot-mode runs only. Viewers and `exhumo capsule`
read both versions.

### Which runs replay in the browser

| run | in the browser | elsewhere |
|---|---|---|
| `exhumo-clock-1` (the default), boot mode | yes | `exhumo capsule verify` |
| `--clock explore` / `faithful`, with or without `--pp` | yes: the viewer runs `lib/clock2.mjs` and `lib/pp.mjs`, the files the engine runs | same |
| `--smp N` | yes, on a cross-origin isolated page: N vCPUs on the engine worker's thread through JSPI, the scheduler `lib/smp/core.mjs` that `lib/smp/detsmp.mjs` runs in Node; the SMP kernel is rewritten in the tab and must hash to the capsule's `engine.smpKernel` | same |
| `exhumo-park-1` (with or without park points) | the recording, with the reason | `exhumo capsule verify` (and each park point restored) |
| fork mode (`--at`), Python / Node.js runtime images (they fork after start-up) | the recording, with the reason | `exhumo capsule verify` |

`--smp` needs `SharedArrayBuffer`, which browsers give only to cross-origin isolated pages. Where the host sends
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`, nothing else is needed.
Elsewhere (GitHub Pages, most buckets) the viewer installs `coi-sw.js`, which adds those headers to the bundle's own
responses, and reloads once. Without service workers (or over plain http from another host) it shows the recording
and says what the page needs.

Host the directory on any static server: GitHub Pages, a bucket, an artifact store. The page loads nothing from
anywhere else. To try it locally: `cd <dir> && python3 -m http.server`.

## What the viewer does

1. It shows the reporter's recording at once: the console, the timeline (output, explanation marks, the failure in
   carmine, an enlarged view of the last moments when they are close together) and the explanation in plain words.
2. Where the browser has WebAssembly JSPI (Chrome and Edge 137 or later, on computers and Android), it downloads the
   engine and the image, checks both SHA-256 digests, boots Linux in a worker and runs the same seed with the same
   clock. The console fills live.
3. It compares the hash of the output with the capsule's, and the whole timeline with the recorded one. If both are
   equal it says "verified: same execution as the reporter".
4. Scrubbing the timeline is instant: it shows the console of the run at that moment. **Re-run up to here** runs the
   same seed again and cuts it at that moment's clock read: the real program, stopped there. The viewer checks that its
   screen equals the recording up to that point.

Browsers without JSPI (Firefox and Safari today) get the recording, with a message saying why. On a phone the page
opens on the recording. **Run it here** starts the real run (about 12 MB to download for grpc-go #6854).

### Why seeking re-executes instead of loading snapshots

On `exhumo-clock-1`, every clock read is a draw of the seeded schedule. Taking a snapshot makes the guest pass through
its snapshot point, and those clock reads move every later preemption. A run with snapshots is therefore another
deterministic run, with another hash: the time-travel recording of grpc-go seed 26 gives `1321240ef418` with snapshots
and `bc10e4ccfb5d` without. A capsule of a published seed cannot embed snapshots and still be the reporter's run.
`capsule.snapshots` is `null` for these runs, and the viewer seeks by re-execution. It measured about 0.6 to 1.4 s on
the flaky demo and 1.7 to 2.7 s on grpc-go #6854.

`exhumo-park-1` runs, where snapshots are part of every run, can embed park points: `--snapshots K` keeps K evenly
spaced ones (team tier). Each restores the run's memory, clock and PRNG state at a guest clock read; run to the end it
gives the run's hash (`exhumo capsule verify` checks every one). The browser does not replay that clock yet: it shows
the recording, and seeking from a park point is a Node operation for now.

## Capsule format

The capsule is `exhumo.capsule/2`, described in [docs/capsule.md](capsule.md): the same object certificates, Atlas
families, quarantine captures and the dashboard refer to. Its timeline (`trace`) is the one described below.

### `exhumo.capsule/1` (earlier releases, still read)

`capsule.json`:

```jsonc
{
  "format": "exhumo.capsule/1", "created": "...", "exhumo": "...", "lang": "fr",
  "share": { "tier": "free", "visibility": "public", "expires": "...", "branding": true, "sso": false },
  "title": "grpc-go #6854: panic: send on closed channel after GracefulStop", "url": "https://github.com/...",
  "source": { "kind": "gallery|run|image", "case": "grpc-go-6854", "which": "buggy" },
  "run": { "seed": 138, "args": ["1", "1", "4", "1000"],
           "params": { "mode": "boot", "clock": "exhumo-clock-1", "chaos": 0.05, "jump": 4, "step": 0.02, "jitter": 1, "mem": 256, "kenv": "" } },
  "expected": { "hash": "860a2ea8aa97", "status": "FAIL", "sig": "panic: send on closed channel", "failure": "...", "reads": 41626, "vms": 11389.399 },
  "engine": { "version": "0.3.0-261129-61519ce", "wasmSha256": "041e9575..." },
  "image": { "sha256": "80f16b32...", "size": 7381903, "encoding": "cpio+gzip", "embedded": true, "chunkSize": 2097152,
             "chunks": [{ "file": "image.000", "size": 2097152, "sha256": "..." }] },
  "trace": { "every": 256, "vAt": [0, 61.7, ...], "chunks": [[1014, 246.77, "init: lo up"], ...] },
  "crash": { "n": 41580, "V": 11383.45, "Vend": 11383.981, "line": "panic: send on closed channel" },
  "explain": { "format": "exhumo-agent/1", "text": "EXHUMO-AGENT/1 command=explain ...", "sections": { "VERDICT": "..." },
               "rootCause": "...", "race": { "kind": "crash-race", "crash": {...}, "other": {...} },
               "jumps": { "before": 2163, "after": 13, "runs": 67 }, "preemptions": [{ "n": 41278, "without": "panic: close of closed channel" }] },
  "snapshots": null,
  "replay": "exhumo gallery replay grpc-go-6854"
}
```

- `trace.chunks`: every piece of console output as `[n, V, text]`, where `n` is the number of clock reads so far and `V`
  the virtual time in ms. `vAt[i]` is V at clock read `i * every`. Explain's jumps are clock reads, so they are placed
  on the timeline exactly.
- The hash is the first 12 hex digits of the SHA-256 of the output lines, without kernel log lines and the `KA_DONE`
  marker, as in `lib/engine.mjs`.
- `capsule.exh`: the 8 bytes `EXHCAP01`, a little-endian u32 length, the capsule JSON (each chunk has an `offset`
  instead of a `file`), then the chunks.
- With `--b64` the chunks and the kernel are stored base64-encoded as `.b64.txt`, for hosts that serve only text.

## Privacy

A capsule holds the program image (your compiled binary and any files built into it), the arguments, and the
program's console output. Share it like you would share the binary. `--no-image` keeps only the image's hash. The
capsule holds no local paths: the replay command names the image by its file name.

## Tiers

Exhumo hosts nothing yet, so the page and the CLI say nothing about a tier, a link or a retention period. The tier
recorded in the capsule (below) is for the hosting to come. Tiers are set by flags and configuration only. Nothing
here bills anyone. Set the tier with `--tier`, else
`$EXHUMO_SHARE_TIER`, else `{"tier": ...}` in `~/.exhumo/share.json`.

| | free | team |
|---|---|---|
| visibility | public | private (`--private`), behind the team's SSO where the host enforces it |
| retention (`--retention days`) | up to 30 days | up to 365 days |
| capsule size | 32 MiB | 512 MiB |
| page footer | "Made with Exhumo" | none |
| embedded snapshots for instant seek | no | `--snapshots K` (`exhumo-park-1` capsules) |

## In CI

A failing `exhumo flaky` or `exhumo hunt` step leaves a run directory. Share it and upload the directory as a Pages
site or an artifact:

```sh
exhumo flaky --seeds 1..20 -o .exhumo/flaky -- go test ./...  || \
  for d in .exhumo/flaky/*/; do [ -f "$d/run.json" ] && exhumo share "$d" -o "site/$(basename "$d")" --url "$PAGES_URL/$(basename "$d")"; done
```

## Checking a bundle in headless Chrome

The source repository has a script for this (`test/share-browser.py`, not in the npm package). It needs Python
Playwright. It replays in Chromium, checks that the browser's hash and timeline equal the
capsule's, and measures the time until the failure is on screen and the time to re-run to three moments. It also opens
the page without JSPI and at phone width.
