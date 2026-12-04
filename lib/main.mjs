// exhumo's command line (Node.js 24+). bin/exhumo.mjs runs first, on any Node.js: when the running Node.js is older
// than 24 it finds or fetches a Node.js 24 and re-executes under it (lib/node-gate.mjs), then imports this module.
// --yes (accept the one-time Node.js 24 download) is the gate's flag: it is taken out of the arguments here.
{ const dd = process.argv.indexOf("--"); for (let i = process.argv.length - 1; i >= 2; i--) if (process.argv[i] === "--yes" && (dd < 0 || i < dd)) { process.argv.splice(i, 1); process.env.EXHUMO_YES = "1"; } }
const { parse } = await import("./args.mjs");
const C = await import("./commands.mjs");

const HELP = `exhumo: deterministic bug reproduction for Go/C/Rust Linux binaries

  exhumo build <go-pkg|binary> [--test] [--race] [--go 1.26|go1.26.11|/path/to/go] [-o dir] [--file /guest=host]
        static linux/arm64 binary (go build / go test -c) + initrd. --go picks an installed Go SDK (EXHUMO_GO_SDKS,
        ~/.exhumo/go, ~/sdk); without it, an SDK is picked when go.mod needs a newer Go than the default go. --race (also hunt <pkg> --race, flaky -- go test
        -race): the Go race detector in the guest, if an aarch64 C cross compiler is found (EXHUMO_RACE_CC; doctor).
        --test of one package with fixture files (testdata/, data files next to the tests): they are shipped under
        /src/<path in module> and the test starts there, as with go test (--fixtures-max MiB, default 32;
        --no-fixtures: cwd /, no files). Packages without such files build the same image as before.
  exhumo hunt <initrd|binary|go-pkg> [--seeds 1..N] [-j J] [--chaos 0.05 --jump 4] [--at TRIGGER]
              [--oracle patterns.txt | --match REGEX] [--first] [-o dir] -- <program args>
        parallel seed search; writes <dir>/results.jsonl; prints the first matching seed and its replay command.
        --at out:<text> | line:<text> | vms:<ms> boots once, snapshots at the trigger, forks every seed from it.
        --clock exhumo-clock-1 | faithful | explore | exhumo-park-1 picks the virtual clock (default exhumo-clock-1;
        see README). exhumo-park-1 (opt-in): park points every --park-every N guest clock reads (default 4000)
        whose snapshots restore to the very same run; --zero-free false skips zeroing free pages at a park.
        --pp p=0.1,qmax=5000,jump=4 (explore, faithful, exhumo-park-1; opt-in): precision preemption: at a guest
        clock read, with probability p, the emulator is stopped exactly Q (1..qmax) user instructions later and the
        clock jumps by jump ms there, so a preemption can land on any instruction, not only at clock reads.
        Recorded with every result (replays need the same --pp).
        --smp N | cpus=N,q=2000..20000,nsi=3,nsk=50 (opt-in, clock exhumo-smp-1): N vCPUs (2..8) of the SMP kernel,
        all on one host thread under a deterministic virtual-time scheduler: goroutines run in parallel and
        interleave at seeded quanta of Q user instructions, so races that need two CPUs at once show up, and a seed
        still replays bit for bit. GOMAXPROCS=N unless --kenv sets it. Boot mode only; not with --clock/--pp.
        Recorded with every result (replays need the same --smp).
        --sick gentle (default clock or --clock explore; opt-in): a sick CI machine, seeded: whole-guest stalls
        (<= 50 ms, rare ones <= 300 ms), busy episodes (slowdown <= 1.5x), slow disk (fsync <= 50 ms) and a seeded
        boot time of day, for timing bugs that only an overloaded runner breaks. Recorded with every result.
        Schedule rotation (when no schedule option is given; --rotate off: the default schedule only): the seeds run
        under the default schedule first; if nothing is found, again under --clock explore --pp, --sick gentle and
        --clock explore --sick gentle, stopping at the first that finds it. If the first seeds of a 1-vCPU schedule
        all fail the same way before the test's own check (an in-process cluster that never forms, a setup timeout),
        that schedule is stopped and the seeds run with --smp 2, then --smp 4. --rotate explore-pp,smp2 picks passes.
  exhumo replay <initrd> --seed S [same params as the hunt | --from <hunt dir>] [--expect HASH] [--reps K] [--console] -- <args>
        deterministic replay: a result block first (verdict, seed, hash, first panic or failure line and where), then
        the guest console without the engine's own lines (boot messages, KA_DONE, power down; the hash is unchanged):
        all of it when the run fails and it is short, else its tail; the whole raw console is in the file it names.
        --console prints all of it
  exhumo verify-fix <buggy> <fixed> [--seeds 1..20 | --failing 3,7 | --from results.jsonl] [--others K] -- <args>
        runs the buggy-failing seeds + K fresh seeds on the fixed build; exit 0 only if none fails.
        Schedule probe: when the buggy build fails too rarely for a strong verdict, a few other schedules (--smp 2,
        --clock explore --pp ...) are tried on it first (10 seeds each), and one that fails much more often becomes the
        schedule of the check, named in the verdict. --probe off keeps the hunt's schedule; so does a schedule you
        give (--smp, --clock, --chaos). After FIXED, next: exhumo certify on the same two images
  exhumo record --from <hunt dir> --seed S [--bin <binary with symbols>] [--every ms] [-o file]
        records one seed's goroutine timeline (read-only probes, same run and hash as the hunt) for the time-travel view.
        On exhumo-park-1 it also keeps a snapshot at every park point (<file>.snaps/, gzipped; --snapshots
        all|none|every:M), checks that each restores to the recorded run (--verify all|none|k,..) and that the
        unrecorded run is the same, and with --forks F runs F forks per park point (--fork-points, --fork-check N
        of them also from boot)
  exhumo share <run dir | gallery case | image --seed S> [--explain <explain dir>] [-o dir] [--url URL] [--split]
              [--no-image] [--no-runtime] [--snapshots K] [--lang en|fr] [--tier free|team] [--title T] [--capsule-format 1]
        a bug report as a folder you can host or attach (nothing is uploaded): the run's capsule (exhumo.capsule/2:
        image, seed, schedule of any clock, expected hash, timeline, explanation) and a static viewer that replays the
        run in the browser and checks the hash; try it locally through python3 -m http.server. Prints the snippet for
        the issue, whose "run it yourself" commands need only the capsule (docs/share.md)
  exhumo capsule inspect|verify|unpack <capsule> [--all] [--trace] [-o dir]   |   exhumo capsule pack <run> [-o f.capsule]
        the capsule, Exhumo's single object (docs/capsule.md): what is in it; re-execute it with the reference engine
        (its seed, --all its other seeds, its park points, --trace the viewer's code too); its image (+ runtime
        sidecar, park points) back as files with the replay command; pack: a capsule without the viewer
  exhumo ui [--root dir] [--port N] [--no-open]
        local, read-only browser view of .exhumo/: runs, seeds, replay commands, explain reports, fix checks, recordings
  exhumo explain <initrd> --seed S [--from <hunt dir>] [--bin <binary with symbols>] [--sig REGEX] [-j J] [-o dir] -- <args>
        why a seed fails: shrinks its clock jumps to a minimal set (ddmin), locates the preempted thread or
        goroutine at each essential jump, and diffs the failing run against the nearest passing run.
        --budget N: at most N guest runs for the search (default 120; a number of runs, not seconds).
        Symbols: llvm-symbolizer when installed, else the bundled Go symbolizer (pclntab + DWARF of the binary).
        -j J guests at once (default 2; same report and run count for any J), --subsets also tries each ddmin
        part on its own (more runs), --no-early runs every probe to the end instead of stopping once decided.
        On exhumo-park-1 seeds, runs start from the last park point before their first edited jump (same report;
        --no-snapshots to boot every run, --keep-snapshots to keep <out>/park)
  exhumo redact [-- <redact flags>]
        privacy tooling for production captures (optional; needs Go): runs contrib/capture-redact/cmd/redact
  exhumo flaky [--seeds 1..20] [-j J] [-o dir] -- go test [flags] [packages]
        builds each test package for the guest, hunts, reports flaky tests with seeds (flaky.json, summary.md).
        Nothing fails? --seeds 1..200; --smp 2 (two vCPUs, for races that need two goroutines at once); -- go test
        -race ./... (the Go race detector in the guest; needs an aarch64 C cross compiler, see exhumo doctor);
        --clock explore [--pp p=0.1]. Without a schedule option the schedule rotation of hunt applies (--rotate off)
  exhumo flaky [--seeds 1..20] [-j J] [-o dir] -- pytest tests/test_x.py::test_y | python -m pytest ... | python x.py
  exhumo flaky ... -- node --test test/x.test.js | npx jest ... | npx mocha ... | npx vitest run ...
        Python / Node.js (opt-in by the command; docs/runtimes.md): builds an image with the pinned interpreter, the
        project's dependencies (its .venv / node_modules) and files, hunts forked after start-up (--boot: boot each
        seed). --python-version X.Y, --python <exe>, --node-version N, --env K=V, --node-modules all|trace.
        Also: hunt|build [dir] -- <cmd>, verify-fix <image> <fixed dir> -- <cmd>, explain --from <hunt dir>
  exhumo certify <buggy> <fixed> [--seeds 1..30] [--fresh K] [--oracle f] [--sign-key k.pem] [-o dir] -- args
  exhumo certify --repo <git dir> --buggy-commit A --fixed-commit B --pkg ./x [--race] -- args
        fix certificate ("Proven by Exhumo", docs/certificates.md): the buggy image fails these seeds, the fixed image
        passes these (all hashes recorded), failure rate < p at 95% (Clopper-Pearson). Writes certificate.json,
        summary.md, comment.md, badge.svg. Exit 0 proven, 1 not a fix (still fails), 2 passes but not proven.
        Schedule probe: when the buggy rate is too low to prove a fix within the plan's fresh seeds, a few other
        schedules (--smp 2, --clock explore --pp ..., --sick gentle) are tried on the buggy image first (10 seeds
        each); one that fails much more often becomes the certificate's schedule (recorded; check-cert re-runs under it). --probe off skips it
  exhumo check-cert <certificate.json> [--sample N | --all] [--images dir | --buggy-image f --fixed-image f | --rebuild --repo dir]
        re-checks a certificate independently: recomputes the claim, checks the image digests, re-runs a random
        sample of seeds and compares every hash. Exit 0 verified, 1 does not hold, 2 cannot check here
  exhumo cert-notify <certificate.json> [--to github,github-check,gitlab,gitlab-status,slack,jira,linear] [--send]
        the certificate as a PR comment, check run, MR note, Slack/Jira/Linear message (dry run unless --send)
  exhumo quarantine sync|run|status [--source trunk|buildpulse|datadog|buildkite|gitlab | --from list|junit dir] [--budget N]
        (opt-in) the quarantine lane: the tests a flake tool already quarantines get a seed budget on every CI run,
        schedules rotating (exhumo-clock-1, explore, explore + --pp, --sick gentle), seeds never repeated, so rare flakes are caught
        over days; a capture is replayed, explained, shared and reported; a fixed build is certified (exhumo quarantine help)
  exhumo mcp
        MCP server on stdio (tools: hunt_start, job_status, replay, verify_fix, explain, build, atlas_lookup, certify_fix)
  exhumo gallery [list | replay <case> [--fixed] [--console] | verify] [--images dir]
        the replay gallery: real crashes from public issues, replayed bit for bit from their published images
  exhumo atlas lookup [<file>|-] [--atlas public:team] [--public-only] [--k N]   |   exhumo atlas stats
        Crash Atlas: match a stack trace, panic message, test name or issue text against known crash families
        (version- and line-number-independent). Prints the family, affected/fixed versions and fix, the replay
        (image digest + seed + hash) and the scenario prior for a hunt. Exit 0 = known family, 1 = new family.
        --atlas / EXHUMO_ATLAS: ':'-list of dirs or public (bundled) and team ($EXHUMO_HOME/atlas-team)
  exhumo atlas search [<file>|-] [--text "..."] [--as text|markdown|github|slack] [--lang en|fr] [--team] [--exit-zero]
        crash search: "known family X (cause, affected versions, fix, replay command)" or "new family (how to capture
        it)", with a confidence. Reads a pasted trace, a log, go test -json, JUnit or a Sentry/Datadog/New Relic payload
        (--input). --as github: a CI annotation; markdown: a PR comment; slack: a Block Kit message. Public atlas by
        default; --team adds the team's private atlas (Team plan), never in shareable outputs.
  exhumo atlas build-site [-o dir]
        the static, client-side search page and one page per public family (no server: pasted text stays in the browser)
  exhumo lab families|adapt|sigsearch|fixedsweep|run3 ...      (EXPERIMENTAL; exhumo lab help)
        insn-clock research tools: crash-family report (cluster failing runs by function-name stack, replay each
        family 3x, run the fixed build N x per family), adaptive fork point (boot-distribution test), profile search
  exhumo connect [github|gitlab|slack|teams|jira|linear|webhook|<other> --print]   |   exhumo plan
        plug & play: with no system, detects the repo (CI, host, languages) and says what to connect next; with one,
        writes the CI workflow and .exhumo/config.yml (variable names only) and stores the credential outside the repo
        (OAuth device flow or a pasted token). exhumo plan: Free / Team / Business, what is included, the licence
  exhumo ingest <file|url|-> [--repro]   |   exhumo notify [--send]
        CI system, error tracker, tracer, pager or chat/tracker;
        turn a JUnit / go test -json report, Sentry/Datadog/New Relic/PagerDuty payload, OTLP trace or log into
        incidents (atlas lookup + reproduction job); send results where .exhumo/config.yml says (dry run by default)
  exhumo hooks [--port 8787]   |   exhumo dashboard [--port N] [--no-open] [--sample]
        webhook receiver (signatures checked); exhumo dashboard = exhumo ui on its Dashboard page (incidents and
        local hunts: found, reproduced, fixed with proof, families, trends, time saved)
  exhumo doctor
        checks Node, unkernel (pinned version + unkernel.wasm SHA-256), the leak fix, Go, and the symbolizer; says how to
        get what is missing. On a Node.js older than 24 every command first finds a Node.js 24 on the machine (nvm, fnm,
        volta, asdf, Homebrew, node24 on the PATH, EXHUMO_NODE) or offers a one-time download of the official one into
        ~/.exhumo/node, checked against nodejs.org's SHASUMS256 (asks first; --yes accepts; in CI only with
        EXHUMO_NODE_AUTO=1), then runs under it
  exhumo setup go [1.26|go1.26.11]
        downloads the official Go for this platform into ~/.exhumo/go (SHA-256 checked against go.dev's release list),
        used by build/flaky when there is no go on the PATH. Replaying gallery cases and shared capsules needs no Go
  exhumo report <result dir | proof bundle dir | exhumo://gh/OWNER/REPO/runs/RUN_ID/ARTIFACT> [--format agent|json]
        re-renders a saved result (hunt, flaky, replay, explain, verify-fix dir, or a CI proof bundle) without running
        anything; an exhumo:// reference downloads the CI proof bundle first (needs the gh CLI) and checks its sha256s
  exhumo init --agents [--file <name>] [--mcp] [--dry-run]
        writes (or updates in place) a short "how to use exhumo" block for coding agents into AGENTS.md, or into the
        file --file names (a relative path, e.g. a tool's own instruction file); --mcp also adds the MCP server to
        .mcp.json and .vscode/mcp.json. Only when asked: nothing else ever writes these files

Output: --format text (default) | json (= --json: one JSON document on stdout, schemas/v1/) | agent (a compact fixed-order
  report for coding agents and scripts: VERDICT, REPRO, FINGERPRINT, ROOT CAUSE, EVIDENCE, NEXT ACTION, CONFIDENCE,
  LIMITS; docs/agent-format.md). EXHUMO_FORMAT sets the default.
Common options: --quiet, --nice N, --step, --jitter,
  --mem MiB (guest memory; part of a seed's identity, recorded in every result). Without --mem a hunt starts at 256
  and, if its first seed runs out of guest memory (Go "out of memory", OOM kill, ENOSPC on tmpfs), starts again at
  512, then 1024 (summary memAuto says what was tried); replays use the recorded value,
  --clock exhumo-clock-1|faithful|explore|exhumo-park-1 (recorded in run.json and every result; replay --from reuses
  it), --park-every N and --zero-free false (exhumo-park-1 only; recorded too),
  --tmo <real seconds per run>, --kenv "<extra kernel cmdline>", --dir <go module dir>, --tags <go build tags>,
  --go <version|path> (the Go toolchain of builds; the version is recorded in run.json).
Exit codes: hunt 1 = a matching seed was found, 0 = none; verify-fix 0 = fixed, 1 = not fixed, 2 = inconclusive;
  replay 0 ok / 1 the run failed / 2 hash differs from --expect; 3 = engine error; 4 = wrong Node;
  5 = the image does not start (its /prog cannot run: no verdict, rebuild it; hunt, replay, verify-fix, certify).`;

const [cmd, ...argv] = process.argv.slice(2);
const S = await (await import("./args.mjs")).strict();
const ME = process.env.EXHUMO_CMD || (process.env.npm_command === "exec" ? "npx exhumo" : "exhumo");
// help: a short overview; `help all` (or --help --all) the full reference; `<command> --help` / `help <command>` one command
if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
  const what = cmd === "help" ? argv[0] : argv.includes("--all") ? "all" : null;
  if (what === "all") console.log(HELP);
  else if (what) { const h = S.commandHelp(HELP, what); if (!h) { const s = S.closest(what, S.COMMANDS); console.error(`no command ${what}${s ? ` (did you mean ${s}?)` : ""}\n\n${S.SHORT_HELP(ME)}`); process.exit(64); } console.log(h); }
  else console.log(S.SHORT_HELP(ME));
  process.exit(0);
}
{ const head = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  if ((head.includes("--help") || head.includes("-h")) && !["quarantine", "lab", "mcp"].includes(cmd)) {
    const h = S.commandHelp(HELP, cmd);
    if (h) { console.log(`${h}\n\nCommon options: --format text|json|agent, --quiet, --nice N. Every command: ${ME} help all`); process.exit(0); }
  } }
if (cmd === "--version" || cmd === "version") { const { readFileSync } = await import("node:fs"); console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version); process.exit(0); }
if (cmd === "mcp") { await import("./mcp.mjs"); }
else if (cmd === "ui" || cmd === "record") { const { main } = await import("./ui-cli.mjs"); await main(cmd, argv); }
else if (["connect", "ingest", "notify", "hooks", "dashboard", "plan"].includes(cmd)) { const { main } = await import("./integrations/cli.mjs"); await main(cmd, argv); }
else if (cmd === "lab") { const { lab } = await import("./lab.mjs"); process.exit(lab(argv)); }
else if (cmd === "rules" || cmd === "template") { const { main } = await import("./rules/cli.mjs"); process.exit(await main(cmd, argv)); } // mechanism rules, focused-harness templates (opt-in, lib/rules)
else {
  const table = { build: C.cmdBuild, hunt: C.cmdHunt, replay: C.cmdReplay, explain: C.cmdExplain, "verify-fix": C.cmdVerifyFix, flaky: C.cmdFlaky, redact: C.cmdRedact, doctor: C.cmdDoctor, gallery: C.cmdGallery, atlas: C.cmdAtlas };
  const fn = table[cmd];
  const AGENT_CMDS = { init: "cmdInit", report: "cmdReport" };
  // exhumo share (opt-in, lib/share.mjs): loaded only when used; it has value-less flags of its own
  if (cmd === "share") argv.splice(0, argv.length, ...(await import("./share.mjs")).shareArgv(argv));
  const SETUP = cmd === "setup" && (await import("./setup.mjs")).cmdSetup; // exhumo setup go (lib/setup.mjs)
  const CERT_CMDS = { certify: "cmdCertify", "check-cert": "cmdCheckCert", "cert-notify": "cmdCertNotify" }; // lib/cert*.mjs
  // exhumo capsule (lib/capsule.mjs): inspect | verify | unpack | pack, loaded only when used
  if (cmd === "capsule") { const { BOOL } = await import("./args.mjs"); for (const k of (await import("./capsule.mjs")).CAPSULE_BOOL) BOOL.add(k); }
  const run = fn || (AGENT_CMDS[cmd] && (await import("./agent-cli.mjs"))[AGENT_CMDS[cmd]]) || SETUP || (cmd === "share" && (await import("./share.mjs")).cmdShare) || (cmd === "capsule" && (await import("./capsule.mjs")).cmdCapsule) || (CERT_CMDS[cmd] && (await import("./cert-cli.mjs"))[CERT_CMDS[cmd]])
    || (cmd === "quarantine" && (await import("./quarantine.mjs")).cmdQuarantine); // the quarantine lane (opt-in)
  if (!run) { const sg = S.closest(cmd, S.COMMANDS); console.error(`unknown command ${cmd}${sg ? ` (did you mean ${ME} ${sg}?)` : ""}\n\n${S.SHORT_HELP(ME)}`); process.exit(64); }
  let a;
  if (cmd === "atlas") { const { BOOL } = await import("./args.mjs"); for (const k of ["team", "exit-zero", "no-history"]) BOOL.add(k); } // atlas search flags
  if (cmd === "quarantine") { const { BOOL } = await import("./args.mjs"); for (const k of ["all-flaky", "request", "no-explain", "no-share", "no-certify", "send", "markdown"]) BOOL.add(k); } // quarantine lane flags
  { const e = S.missingDashDash(cmd, argv); if (e) { console.error(e); process.exit(64); } }
  try { a = parse(argv, { cmd }); } catch (e) { console.error(e.message); process.exit(64); }
  if (a.opt.help) { console.log(S.commandHelp(HELP, cmd) || HELP); process.exit(0); }
  if (cmd === "flaky" && !argv.includes("--")) {
    console.error(`exhumo flaky: the test command goes after --:\n  ${ME} flaky [--seeds 1..20] -- go test ./...\n  ${ME} flaky [--seeds 1..20] -- pytest tests/   (or: -- node --test test/)${a.pos.length ? `\nFor your arguments: ${ME} flaky -- go test ${a.pos.join(" ")}` : ""}`);
    process.exit(64);
  }
  // --format text|json|agent (--json = --format json). agent: the command runs as with --json (structured result,
  // quiet stderr) and its document is rendered by lib/agent.mjs
  const format = String(a.opt.format || (a.opt.json ? "json" : process.env.EXHUMO_FORMAT || "text"));
  if (!["text", "json", "agent"].includes(format)) { console.error(`--format must be text, json or agent (not ${format})`); process.exit(64); }
  if (format !== "text") { a.opt.json = true; if (format === "agent" && !process.env.EXHUMO_AGENT_PROGRESS) a.opt.quiet = true; }
  const version = JSON.parse((await import("node:fs")).readFileSync(new URL("../package.json", import.meta.url))).version;
  const emit = async (doc) => {
    // `exhumo report` re-renders a saved result: it hands over the arguments of the run that produced it
    const ctx = doc._agentCtx || { pos: a.pos, opt: a.opt, rest: a.rest }; delete doc._agentCtx;
    if (format === "agent") { const { agentReport } = await import("./agent.mjs"); process.stdout.write(agentReport(cmd === "report" ? doc.command : cmd, doc, { ...ctx, version })); }
    else process.stdout.write(JSON.stringify(doc, null, 1) + "\n");
  };
  try {
    const { code, result, text, textToStdout } = await run(a);
    // every JSON document names its schema (schemas/v1/<command>.schema.json)
    if (a.opt.json) await emit({ schema: `exhumo.${cmd === "report" ? result.command : cmd}/1`, ok: code === 0 || (cmd === "hunt" && code === 1), command: cmd, exitCode: code, exhumo: version, ...result });
    else if (text) process.stdout.write(text.replace(/\n?$/, "\n"));
    // the visual next step, once something failed: the same result as a page (stderr: stdout stays the report)
    if (!a.opt.json && !a.opt.quiet && code === 1 && (cmd === "flaky" || cmd === "hunt")) process.stderr.write("\nSee it: exhumo ui   (seed ribbon, replay, explain; Dashboard: found, reproduced, fixed with proof)\n");
    if (process.env.EXHUMO_RULES && (cmd === "hunt" || cmd === "flaky")) (await import("./rules/hint.mjs")).hint(cmd, a, result); // opt-in schedule suggestion (lib/rules)
    process.exit(code);
  } catch (e) {
    // exit 3 = engine or other error; 5 = the image does not start (its /prog never runs: no verdict); 64 = usage
    const ec = Number.isInteger(e.exitCode) ? e.exitCode : 3;
    if (a.opt.json) await emit({ schema: "exhumo.error/1", ok: false, command: cmd, exitCode: ec, exhumo: version, error: e.message, ...(e.imageDoesNotStart ? { imageDoesNotStart: true, reason: e.reason, hint: e.hint || null } : {}), ...(e.notMain ? { notMain: e.notMain, hint: e.hint || null } : {}) });
    else console.error(`exhumo ${cmd}: ${e.message}`);
    process.exit(ec);
  }
}
