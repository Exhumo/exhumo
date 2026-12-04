# Exhumo for VS Code

Turn a flaky Go test into a seed you can replay, see why it fails, and check your fix, with the
exhumo CLI (Node.js 24+).

- **CodeLens above each `func TestXxx(t *testing.T)`**: *Hunt flaky* runs `exhumo flaky` on that test alone. Once a
  seed fails: *▶ Replay with Exhumo (seed, fingerprint)* replays it bit for bit, *Explain* / *Why it fails*, *Record* /
  *Timeline*, *Verify my fix*. In the Test Explorer, right-click a test: *Hunt this test with Exhumo*.
- **Root cause in the editor**: the explain report's root cause is a warning on the line where the victim goroutine is
  interrupted; the code the other goroutines run meanwhile and the essential preemption sites are information and
  hints, with an inline note at the end of each line.
- **Exhumo timeline**: the recorded run as a tape you scrub. Click a probe instant to open each goroutine's
  file:line in the editor (marked with what it does there); click a frame to open it.
- **Verify my fix**: rebuilds the package with your change and runs `exhumo verify-fix` on the seeds that failed
  plus fresh ones. The verdict stays in the status bar.

Everything is read from `.exhumo/` in the workspace. The CLI runs as a VS Code task (no shell) and only in a trusted
workspace; in an untrusted one the extension shows existing results and runs nothing.

## Settings

| setting | default | |
|---|---|---|
| `exhumo.cliPath` | `exhumo` | the CLI on the PATH, or a path to `bin/exhumo.mjs` |
| `exhumo.nodePath` | `node` | Node.js 24+, used when `cliPath` is a `.mjs` file |
| `exhumo.clock` | `exhumo-clock-1` | clock profile of hunts (`faithful`, `explore`); explain and record need the default |
| `exhumo.seeds` | `1..20` | seeds budget of a hunt |
| `exhumo.verifyOthers` | `20` | fresh seeds of a fix check |
| `exhumo.codeLens` | `true` | show the CodeLens |

`exhumo record` and the `verify.json` / `source.json` files need exhumo 0.3.0 or later.
