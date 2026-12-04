# Crash Atlas search

Paste a crash, get one of three answers, each with a confidence:

- **known family**: the cause in plain words, affected versions, the fix (PR / commit), Exhumo's own evidence
  (reproduced with seed S and hash H, fix proven on N seeds) and the commands to replay it;
- **related, not confirmed**: some parts match (for example the same frame, but your version is after the fix);
- **new family**: no public family matches, and the steps to capture it with Exhumo.

It reads Go panics, `fatal error: concurrent map writes`, data race reports, goroutine dumps and goleak output, with
or without line numbers, partial pastes, vendored paths, log prefixes, markdown from GitHub pages and JSON-escaped log
lines; also Python tracebacks, Node.js stacks, `go test -json`, JUnit and Sentry / Datadog / New Relic payloads.

## Where

```sh
exhumo atlas search trace.txt                 # terminal; exit 0 = known family, 1 = related or new
exhumo atlas search - --format agent < trace  # exhumo-agent/1 report for coding agents
exhumo atlas search trace.txt --as markdown   # PR comment
exhumo atlas search trace.txt --as slack      # Slack Block Kit JSON (post it with your webhook)
exhumo atlas build-site -o site/              # static search page + one page per public family (EN/FR)
exhumo atlas build-site -o site/ --capsules caps/   # + replay/: families whose canonical capsule is in caps/ link "Replay in your browser"
```

MCP: `atlas_lookup` with `engine: "search"` (the default engine is unchanged).

CI (GitHub Actions): annotate a red job, never fail it:

```yaml
- name: Known crash?
  if: failure()
  run: go test ./... 2>&1 | tail -400 > crash.txt || true; npx exhumo atlas search crash.txt --as github --exit-zero
```

The annotation reads, for example, `Exhumo: known crash grpc-go#6854, fixed in v1.60.1`.

## Privacy

Matching runs where the trace is: in your terminal, your CI runner, or your browser. The search page carries the
engine and the index (about 30 kB gzipped) inline and forbids network requests (`connect-src 'none'`).

## Plans (docs/plans.md)

- Free: the public atlas, everywhere above.
- Team and Business: also the team's private atlas (`--team`; families learned from your own CI and embargoed bugs),
  alerts when a new crash matches a known family (`.exhumo/atlas-alerts.jsonl`) and a local search history
  (`.exhumo/atlas-history.jsonl`: verdict, family and a hash of the query, never the trace). On Free, `--team` searches
  the public atlas and says what Team adds: a notice, never an error.

Private families never appear in a shareable output (`--as markdown|github|slack`): those say "a private team family
matches" and nothing else. `build-site` fails and deletes its output if any string of the team atlas is found in it.

## What a text search cannot copy

Every family was reproduced by Exhumo: a deterministic replay (image digest, seed, expected hash) and, where shown,
a fix check on the fixed build. A match therefore comes with a command that reproduces the bug bit for bit, not only
a link to a similar issue.

## Canonical capsules

A family's `capsule` field names the run that reproduces it, as an `exhumo.capsule/2` run id ([capsule.md](capsule.md)):
image digest, seed, args, schedule, engine build and expected hash. The four gallery families have one
(`exhumo capsule pack grpc-go-6854 -o grpc-go-6854.capsule` builds it from the gallery image). `exhumo atlas build-site
--capsules <dir>` copies each family's capsule found in `<dir>` (matched by run id, not by name) to
`replay/capsules/`, writes the share viewer once under `replay/`, and adds "Replay in your browser" to the family's
pages (`replay/index.html?capsule=capsules/<family>.capsule`). The search answer shows `exhumo capsule verify <file>`
among the reproduce commands.
