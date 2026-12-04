# Mechanism rules and focused-harness templates (opt-in)

Many real concurrency bugs are missed not because the engine's search is too weak but because the test does not
run the racing operations at the moment that matters. A focused harness aimed at the bug's window, plus a schedule
that suits the mechanism, is what turns "0 of 120 seeds" into "19 of 20" (etcd #20271: a generic load against a load weighted 70% toward
the maintenance operation the fix names).

Exhumo ships two things for this. Both are plain code and data: no network, no model, same answer every time.

## `exhumo rules list | match <dir>`

`exhumo rules list` prints the mechanism families: close during use, double close, send on closed channel,
check-then-act, lost update, map without lock, goroutine leak / hang on shutdown, retry vs cancel, timer reset race,
snapshot / compaction vs concurrent operation, callback under lock, WaitGroup misuse, use after release (pooled
object), lock order (AB-BA). Each family has

- a detector over Go source (functions and cross-function checks: a field reset by Close and read elsewhere, a
  channel closed in one function and sent on in another, two functions taking two locks in opposite orders, ...)
  and over a failure's message and stack;
- a search plan: how to split a seed budget over deterministic schedules (`exhumo-clock-1`, `explore`,
  `explore + --pp`, `--smp 2`, `--smp cpus=4,q=200..2000`), where to aim, what to run concurrently;
- an explanation template, in English and French.

`exhumo rules match <package or module dir> [--match REGEX | --symptom TEXT] [--trace failure.txt]` reads the
package's Go files and, by default, the source of its direct dependencies found in the Go module cache
(`--deps direct|all|none|<module prefix,...>`; nothing is downloaded: run `go mod download` first). It ranks the
families by evidence, shows the functions (file:line) that gave it, and prints the exact `exhumo hunt` commands of
the plan for the seed budget (`--seeds 60`, `--target <image>`, test arguments after `--`). It also says what the
tests in the directory do not do yet (no goroutines, nothing closed while they run, a window that runs once, no
watchdog). `--json` gives the same as one document; `--lang fr` in French.

## Suggestion during a search (`EXHUMO_RULES`)

With `EXHUMO_RULES=1`, `exhumo hunt` and `exhumo flaky` print, after the search and on stderr only, the schedules
to try next for the best-matching **validated** family; `EXHUMO_RULES=all` includes unvalidated ones. Without the
variable nothing changes, and with it the search, its result, stdout and the exit code are the same.

## `exhumo template list | <lib> <pattern> -o dir`

Focused-harness templates for the libraries most common in our corpus of reproduced bugs: grpc-go, quic-go, etcd,
gin, fasthttp, nats.go, golang-lru, ttlcache. Each pattern is one Go test aimed at one of the library's race windows
(a ClientConn closed during RPCs, Unsubscribe during delivery, Disconnect during reconnect, a connection closed while
streams are written, ...). It repeats the window in rounds at offsets that change every round, bounds every close with a watchdog that fails with `HANG` and all stacks,
and has its parameters as constants at the top. `exhumo template` writes `h_test.go`, a `go.mod` pinned with
`--version` and `INSTRUCTIONS.md` (what to fill in from the issue, the parameters, the build and hunt commands).

## Validation status

A family or template is shown by default only once it has lifted the capture rate on real bugs it was not written
from, at the same seed budget (pre-registered protocol: a development set the rules were written from, and a
held-out set of real bugs with known buggy and fixed commits; capture = the buggy build fails with the reported
symptom, the fixed build passes the same seeds, the failing seed replays with the same hash). The status of each
family is in `lib/rules/families.mjs` (`STATUS`) and of each template in its `template.json`; `exhumo rules list`
and `exhumo template list` print it. Until a held-out result exists, a family or template is `unvalidated`: a
suggestion, not a claim.
