# `exhumo ui` and `exhumo record`

## `exhumo ui`

```sh
exhumo ui                 # in the project directory (where .exhumo/ is)
exhumo ui --root ../svc   # another project
exhumo ui --port 7777 --no-open
```

A local web view of what is already in `.exhumo/` (and in any `.exhumo/` up to three directories down):

- **Runs**: every hunt (`exhumo hunt`, `exhumo flaky`) with its seed ribbon: one square per seed, carmine when it fails.
- **A hunt**: the seed ribbon, the selected seed's fingerprint, its saved guest output, the replay command to copy,
  and what to do next: the explain, record and verify-fix commands for that seed, or links to their results.
- **Explain reports** (`exhumo explain`): the race in one sentence, the source line of the root cause, the essential
  clock jumps in order, the failing and passing interleavings side by side, the full text report.
- **Fix checks** (`exhumo verify-fix`, which now also writes `verify.json` next to its runs): the verdict, same and
  fresh seeds, the chance of passing by luck, and a shareable proof page (`/proof`) with local paths, e-mail
  addresses, tokens and IP addresses redacted.
- **Recordings** (`exhumo record`): the time-travel view. Scrub the run tape and see every goroutine's stack at that
  instant; frames inside the project open the source around that line.
- **Capsules** (`exhumo.capsule`, [capsule.md](capsule.md)): every capsule under `.exhumo/` (share bundles,
  `exhumo capsule pack`, certificates' `capsules/`, quarantine captures), read from its header only: seed, clock,
  hash, other seeds, park points, whether it replays in the browser, its viewer page and the hunt it came from.
  `/api/capsule?id=` gives `exhumo capsule inspect --json`.

- **Dashboard** (`/dashboard/`, or `exhumo dashboard`, which opens `exhumo ui` there): the monitoring view, local and
  read-only, over `.exhumo/incidents` (CI reports, error trackers, logs: `exhumo ingest`, `exhumo hooks`) and the
  hunts of this machine. From failure to proof (bugs found, reproduced, explained, fixed with proof, counted by crash
  family), week by week, time saved (an estimate from two assumptions you set in `.exhumo/config.yml`:
  `dashboard: { time_saved: { repro_hours: 3, rerun_minutes: 10 } }`), the newest results as result cards (the card the
  PR comment and Slack carry), flaky tests per repository, crash families, root-cause files and every incident with
  its replay command. A glossary explains seed, fingerprint, crash family and proof. `--sample` shows a fictional team.
  History: 14 days on Free, 90 on Team, 13 months on Business; older incidents stay on disk and the page says so.

What it does not do: it never writes, never runs a hunt or a replay, and makes no request outside the machine (the
fonts ship in `assets/ui/fonts`, under the SIL Open Font License, see `OFL.txt`).

Access: the server listens on `127.0.0.1` only, on a free port unless `--port` is given. The URL it prints carries a
random token; the first visit trades it for an HttpOnly, SameSite=Strict cookie. Requests without the token get 403,
requests with another `Host` header get 421 (no DNS rebinding), anything but GET/HEAD gets 405. Every response has a
strict Content-Security-Policy (no inline script, no external origin). The only process it starts is the browser
opener (`open` on macOS, `start` on Windows, `xdg-open` elsewhere); `--no-open` or `EXHUMO_UI_NO_OPEN=1` skips it.
`--json` prints `{ url, port, root }` on one line, for tools that start it.

## `exhumo record`

```sh
exhumo record --from .exhumo/flaky/<pkg> --seed 2
```

Runs one boot-mode `exhumo-clock-1` seed again with read-only goroutine probes and writes
`<hunt dir>/recording-<seed>.json`. At each probe time the host reads every goroutine of the Go program from guest
memory (status, wait reason, saved registers, a frame-pointer walk), symbolized with the binary's DWARF. Nothing runs
in the guest, so the run is the hunted run: the recording compares its final hash with the hunt's hash for that seed
and says so (exit 2 if they differ).

Needs: the Go test binary with symbols (exhumo keeps it next to the initrd; else `--bin`), and `llvm-dwarfdump`,
`llvm-nm` and `llvm-symbolizer` on the PATH. `--every <ms>` sets the probe spacing (default: about 600 probe times
over the run; only those that fall on a clock read made by the program are kept). Forked (`--at`) and insn-clock
seeds are not supported, as for `explain`.

On an `exhumo-park-1` hunt (`--clock exhumo-park-1`), the recording also keeps a whole-machine snapshot at every park
point (`recording-<seed>.snaps/park-<k>.gz` + `.json`: the gzipped snapshot and the clock and PRNG state; `--snapshots
none` or `every:M` to keep fewer). Because the park points are part of that clock's schedule, the recorded run is the
unrecorded run: the recording checks it (`Same seed, nothing kept`), restores every kept point and runs it to the end
(`--verify all|none|k,..`), and with `--forks F` launches F futures from each park point (`--fork-points`,
`--fork-check N` of them compared with the same fork run from boot). The data goes into `snaps`, `forks` and
`parkCheck`, and `outTimes` gives the virtual time of each output line.

The research recordings with whole-machine snapshots and forked futures use the same data format (plus `snaps`,
`fine` and `forks`); the time-travel view shows their futures and the point of no return when present.

## Files the views read

| file | written by | shown as |
|---|---|---|
| `run.json`, `results.jsonl`, `summary.json`, `out/seed-N.txt` | hunt, flaky, verify-fix | runs, seeds, output |
| `report.json`, `explain.txt`, `source.json` (new) | explain | explain report, linked to its hunt |
| `verify.json` (new) | verify-fix | fix check, proof page |
| `recording-N.json` (new) | record | time-travel view |
| `manifest.json` (`*proof*` schema) | CI proof bundles | proof bundle summary |

Reports written before `source.json` existed are linked to the newest hunt in the same work dir where that seed
failed with the same test.
