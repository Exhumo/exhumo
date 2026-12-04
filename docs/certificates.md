# Fix certificates: "Proven by Exhumo"

A certificate is a small JSON document attached to a bug fix (a PR, a commit, an agent's change). It says:

- the **buggy** image fails on these seeds, each with its output hash;
- the **fixed** image passes on these seeds (the buggy-failing seeds plus fresh ones), each with its output hash;
- therefore, under this search, the fixed image's failure rate is **< p at 95%** (exact Clopper-Pearson bound), below
  the buggy image's rate.

Anyone can check it: `exhumo check-cert certificate.json` re-runs a random sample of the seeds on both images and
compares every status and hash. The proof is the re-execution, not a signature or a trusted server.

```sh
# make one: the two images (or two Go packages / two commits), the test arguments
exhumo certify .exhumo/build/cache.test.cpio.gz .exhumo/fixed/cache.test.cpio.gz -- -test.run '^TestConcurrentGet$' -test.timeout 60s
#   PROVEN: the fixed image passed all 48 runs: under this search its failure rate is < 6.1% (95%, Clopper-Pearson), at least 4x
#   below the buggy image's >= 88.3% (24/24 runs fail)
#   certificate 3b1f0c...: .exhumo/cert-.../certificate.json (summary.md, comment.md, badge.svg next to it)

# from two commits of a repository: both images are built reproducibly and the recipe is recorded
exhumo certify --repo . --buggy-commit main --fixed-commit HEAD --pkg ./cache -- -test.run '^TestConcurrentGet$' -test.timeout 60s

# check one (minutes, any machine with the same exhumo engine build)
exhumo check-cert certificate.json --images <dir with both images>     # or --buggy-image f --fixed-image f
exhumo check-cert certificate.json --rebuild --repo <clone>             # rebuild both images from the recorded commits
exhumo check-cert certificate.json --all                                # re-run every seed, not a sample
```

## What a reviewer sees

`summary.md` (also the PR comment, `comment.md`) leads with four lines:

| | |
|---|---|
| **Before** (buggy) | failed **24/24** seeds |
| **After** (fixed) | passed **48/48** seeds |
| **Claim** | failure rate < **6.1%** at 95% (was >= 88.3%) |
| **Re-check** | `exhumo check-cert certificate.json` (minutes, any machine) |

Details (seeds and hashes, image digests, engine, clock) are folded below. `badge.svg` is a self-contained badge
(no external request). `comment.md` starts with `<!-- exhumo-certificate -->` (so a CI step edits its own comment)
and ends with a hidden `exhumo-data:v1` JSON block (`kind: "certificate"`) for bots and agents.

## Levels: only one of them is a proof

The level is computed from the counts alone, so `check-cert` recomputes it instead of trusting it.

| level | condition | `certify` exit | badge |
|---|---|---|---|
| `fixed` | 0 fixed runs fail, and the fixed upper bound is at most a quarter of the buggy lower bound (the rate went down at least 4x, at 95%) | 0 | **Proven by Exhumo** |
| `passes` | 0 fixed runs fail, but too few runs to show that (rare bug, small budget) | 2 | passes, NOT proven (says how many runs are needed) |
| `reduced` | the fixed image still fails some runs, at a significantly lower rate | 1 | NOT a fix (rate reduced only) |
| `not-fixed` | no significant change | 1 | NOT fixed |

A "fix" that only narrows a race window (a sleep, a retry, a smaller critical section) still fails some runs: it gets
`reduced` (or `not-fixed`), never `fixed`. The 4x margin is what keeps a window-narrowing change from being certified
by luck: a change that leaves a quarter of the old failure rate or more fails, at 95%, within the runs that `fixed`
requires. A change that cuts the rate by more than 4x but not to zero can pass; its certificate then says only what
is true (the rate bound), and more runs (`--fresh`, a higher `--confidence`) tighten it. With a rare bug (1 failing seed in 152), a fixed image that passes 101 runs gets `passes`:
the numbers do not exclude a remaining rate of 0.7%, and the certificate says so.

Statistics: one-sided exact Clopper-Pearson bounds at the certificate's confidence (0.95; 0.99 and 0.999 on the team
plan). The buggy lower bound comes from k failing of n buggy runs; the fixed upper bound from 0 (or k') of N fixed runs.
The number of fresh seeds is decided before the fixed image runs (no optional stopping): by default enough to beat the
buggy lower bound by 4x, at least 20, at most `--max-fresh` (200).

When the buggy failure rate is too low for a proof within the plan (the runs needed exceed the buggy-failing seeds
plus `--max-fresh`), `certify` first probes two other schedules on the buggy image, before any fixed run: `--smp 2`
and `--clock explore --pp p=0.1,qmax=5000,jump=4`, 10 seeds each (seeds 900001..900010). A schedule that fails at
least 30% of its probe runs and 3x the default rate becomes the certificate's schedule: the buggy image runs its
planned seeds (`--seeds`, default 1..30) again under it, and those fresh runs are the buggy side of the claim. The
probe's seeds are not in the certificate's results and never count, so the choice does not bias the buggy rate the
claim rests on; the statistics and the 4x rule are the same. The probe is recorded under `schedule.probe` (default
rate, each schedule tried and its count, the one chosen) and printed in the output and `summary.md`. `check-cert`
re-runs under the recorded schedule like any other. Nothing is probed with `--from`, `--fresh`, `--probe off`, or
when a schedule option is given. When no schedule raises the rate, the output says how many passing runs a proof
needs and how many the plan can run. `verify-fix` uses the same probe when its P(luck) would stay above 0.001.

Before sealing, `certify` runs one buggy-failing seed and one fixed seed a second time in a fresh engine process:
runs that do not repeat bit for bit get no certificate (exit 3).

## The document (`exhumo-cert/1`, schemas/v1/certificate.schema.json)

| field | content |
|---|---|
| `subject` | repository, buggy and fixed commits (and the refs given), the test, issue / PR links |
| `args` | the program arguments (the test selection) |
| `images.buggy`, `images.fixed` | SHA-256, size, file name, Go version, and the build recipe (`kind: "go"`: commit, package, tags, `-race` and its C compiler, Go version, Node.js line) |
| `engine` | exhumo version, unkernel version and **unkernel.wasm SHA-256**, clock model, guest JIT flags; the node and platform that made it (informational) |
| `schedule.params` | the clock configuration: clock, chaos, jump, step, jitter, guest memory, fork trigger, park / pp / smp parameters, timeout |
| `failure` | what counts as a failure: any failing run (default) or an oracle (`--oracle` / `--match`, embedded); on the fixed side any failing run counts |
| `buggy`, `fixed` | the planned seed list and every result: seed, status, 12-hex output hash (the same fingerprint as everywhere in exhumo), oracle match, signature line |
| `claim` | level, counts, rates, Clopper-Pearson bounds, runs needed, one-sentence statement |
| `limits` | what it does not prove |
| `id` | `sha256:` of the canonical JSON (sorted keys, no whitespace) of everything above |
| `signature` | optional, see below |

## Signatures: optional, and not what makes it true

The content hash (`id`) names the document: cite it in a PR, and any edit to the document changes it. It does not
make the claim true; a forger can recompute it. What makes the claim true is that `check-cert` re-executes it:
a recorded pass that is really a failure shows up as a status or hash mismatch on the first re-run of that seed.

An ed25519 signature (`exhumo certify --keygen key.pem`, then `--sign-key key.pem`) adds one thing: who vouches for
the document. That is useful for an audit trail and for a merge policy that only accepts certificates from the team's
CI key (`check-cert --pubkey key.pem.pub`, or `require_signer` in a policy). It never replaces the re-execution:
`check-cert` re-runs a signed certificate exactly like an unsigned one, and a valid signature on a certificate whose
runs do not reproduce is a FAILED check. No sigstore, no server, no network: the public key is in the document.

## What check-cert checks

1. Without running anything: schema, content hash, complete seed lists (every planned seed has a result, none extra),
   counts, the claim (recomputed), the confidence level, and the signature if there is one.
2. The engine: the local unkernel.wasm must be the certificate's (else `CANNOT CHECK HERE`, exit 2: a seed is a
   schedule of one engine build).
3. The images: their SHA-256, found next to the certificate, in `--images`, given with `--buggy-image` /
   `--fixed-image`, taken from the certificate's capsules (below; `--capsules <dir>`, `--buggy-capsule` /
   `--fixed-capsule`, `--from-capsules` to use nothing else), or rebuilt from the recorded commits with
   `--rebuild --repo <clone>`.
4. Re-execution: a random sample (default 12 runs: about a third buggy-failing seeds, the rest fixed seeds), or every
   seed with `--all`. Each must give the recorded status and output hash.

Exit 0 `VERIFIED`, 1 `FAILED` (with the reasons), 2 `CANNOT CHECK` (never reported as verified). A random sample of s
of the N fixed entries catches one false pass with probability s/N per check; a merge gate should use `--all`
(`require_full_check` in a policy).

## Capsules

`certify` also writes the two runs as capsules ([capsule.md](capsule.md)): `capsules/buggy.capsule` holds the buggy
image, its first failing seed (with the timeline) and every other failing seed with its hash; `capsules/fixed.capsule`
holds the fixed image and its seeds. `certificate.json` names them in `capsules` (file, SHA-256 of the file, run id,
seeds, image SHA-256), so they are part of the content hash. With the certificate and its `capsules/` directory alone
(no images, no rebuild), `check-cert` takes each image from its capsule after checking the file's SHA-256, the run id,
the image's SHA-256 and the schedule, then re-runs as above. `exhumo share capsules/buggy.capsule` turns the bug into a
link; `exhumo capsule verify capsules/buggy.capsule --all` re-runs every failing seed. `--no-capsules` skips them
(certificates without `capsules` check as before).

## Where certificates go

- **CLI**: `exhumo certify`, `exhumo check-cert`.
- **Agents (MCP)**: the `certify_fix` tool runs `certify` as a job and returns the agent-format report
  ([agent-format.md](agent-format.md#certificates)).
- **CI**: [`action/certify/action.yml`](../action/certify/action.yml) (GitHub: PR comment with the badge and the
  certificate, a check run, the certificate as an artifact); for GitLab, `exhumo connect certify` prints the job.
- **Notifications**: `exhumo cert-notify certificate.json --to github,github-check,gitlab,gitlab-status,slack,jira,linear,webhook`
  builds the exact requests (dry run unless `.exhumo/config.yml` says `dry_run: false` and `--send` is given; secrets
  are `${ENV}` placeholders), like `exhumo notify`.

## Plans

The plan is the licence in force ([plans.md](plans.md), `exhumo plan`; Free without one). A plan never changes what a
certificate says or how it is checked: `check-cert` is the same for everyone. Limits never break a command.

| | Free | Team | Business |
|---|---|---|---|
| repositories | public | public and private | public and private |
| budget | 60 buggy seeds, 200 fresh fixed seeds | 2000 / 5000 | 2000 / 5000 |
| confidence | 95% | 95%, 99%, 99.9% | 95%, 99%, 99.9% |
| certificate history (audit log) | | | `.exhumo/certs/history.jsonl`: append-only, each entry chained to the previous one |
| merge policy | | | `check-cert --policy policy.json`: required level, confidence, fixed runs, rate bound, signer, full check, commit |

- On a private (or unknown) repository on Free, the fix is still verified and the certificate saved locally; the
  summary says it needs Team, no PR comment or badge is written, and `cert-notify` keeps its requests as previews.
  Visibility comes from the GitHub event (`repository.private`), GitLab's `CI_PROJECT_VISIBILITY`,
  `repo: { visibility: public }` in `.exhumo/config.yml`, `--visibility` or `EXHUMO_REPO_VISIBILITY`.
- A larger budget or confidence than the plan has is brought down to the plan's, and the result says so.
- Jira, Linear and webhook requests are previews on Free, like `exhumo notify`.

## Limits

- A seed is a schedule of one image: on the fixed image the same seed number is a new schedule. The fix claim is a
  statistical statement about this search (these schedule parameters, seeds from the engine's seed space), not a
  replay of the old failure and not a proof about other schedulers, machines or inputs.
- A passing Go test prints nearly the same output on every seed, so fixed-side hashes repeat; the check that matters
  on the fixed side is the status of the re-run. Sampled checks can miss a single forged entry: use `--all` for gates.
- The images must be the ones certified: a rebuild with another Go version, other flags or another Node.js zlib is
  another image (`check-cert` says which digest it got).
