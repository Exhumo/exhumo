// The options each command accepts, for strict parsing (lib/args.mjs): an unknown option is an error with a
// "did you mean" suggestion, never silently ignored. Also: the per-command help (sections of the full help text),
// the missing "--" check, and the next steps of a test that never failed.
//
// Keep a command's list in step with the options its code reads (o.<name> / o["<name>"]). test/unit.mjs checks that
// every option written in the README, docs/ and llms*.txt parses for its command.

const G = {
  common: ["help", "format", "json", "quiet", "nice"],
  // schedule and engine parameters (lib/commands.mjs huntOpts, lib/hunt.mjs)
  sched: ["at", "clock", "park-every", "zero-free", "pp", "smp", "sick", "chaos", "jump", "step", "jitter", "mem", "kenv", "tmo", "jobs", "chunk", "oracle", "match"],
  // building a Go package (lib/build.mjs) and runtime images (lib/rt)
  build: ["test", "main", "race", "go", "tags", "dir", "name", "build-dir", "file", "no-fixtures", "fixtures-max"],
  rt: ["python", "python-version", "node-version", "node-modules", "env", "boot", "image", "root"],
};
const cert = ["seeds", "fresh", "failing", "from", "out", "all", "buggy-commit", "fixed-commit", "repo", "repo-url", "pkg", "subdir", "work-dir", "capsules", "from-capsules", "no-capsules",
  "force", "history", "images", "buggy-image", "fixed-image", "keep", "key-id", "keygen", "sign-key", "pubkey", "policy", "pr", "mr", "project", "sha", "to", "send", "rebuild", "sample", "sample-seed",
  "self-check", "title", "issue", "confidence", "max-fresh", "visibility", "others", "probe"];
const share = ["exh", "seed", "from", "explain", "out", "url", "split", "no-image", "no-runtime", "no-viewer", "snapshots", "lang", "tier", "title", "capsule-format", "private", "visibility",
  "retention", "preview", "fonts", "b64", "issue", "expect", "fixed"];

export const OPTIONS = {
  build: [...G.common, ...G.build, ...G.rt, "out"],
  hunt: [...G.common, ...G.sched, ...G.build, ...G.rt, "seeds", "out", "first", "all-output", "rotate", "console"],
  replay: [...G.common, ...G.sched, ...G.build, ...G.rt, "seed", "from", "out", "reps", "expect", "console"],
  explain: [...G.common, ...G.sched, ...G.build, ...G.rt, "seed", "from", "out", "bin", "sig", "exact", "window", "end", "patience", "budget", "max-essential", "anchored", "subsets", "no-early", "no-snapshots", "keep-snapshots"],
  "verify-fix": [...G.common, ...G.sched, ...G.build, ...G.rt, "seeds", "failing", "from", "others", "out", "probe"],
  flaky: [...G.common, ...G.sched, ...G.build, ...G.rt, "seeds", "out", "rotate"],
  redact: [...G.common],
  doctor: [...G.common],
  gallery: [...G.common, ...G.sched, "images", "fixed", "out", "reps", "console"],
  // exhumo setup go [version] (lib/setup.mjs); --yes is the Node.js gate's flag (bin/exhumo.mjs, lib/node-gate.mjs)
  setup: [...G.common, "yes"],
  atlas: [...G.common, "atlas", "public-only", "k", "text", "as", "lang", "team", "exit-zero", "input", "base-url", "capsules", "check-leaks", "history", "no-history", "file", "out", "o"],
  init: [...G.common, "agents", "file", "mcp", "dry-run", "dir", "out"],
  report: [...G.common, "dir", "out"],
  share: [...G.common, ...G.sched, ...G.build, ...G.rt, ...share],
  capsule: [...G.common, ...G.sched, ...G.build, ...G.rt, ...share, "all", "trace", "browser", "chunk", "crash", "engine", "explain", "failure", "image", "lang", "name", "no-snapshots", "no-runtime", "no-image", "split", "b64", "fixed", "now", "out", "runtime", "snapshots", "tier", "version", "work-dir"],
  certify: [...G.common, ...G.sched, ...G.build, ...cert],
  "check-cert": [...G.common, ...G.sched, ...G.build, ...cert],
  "cert-notify": [...G.common, ...cert],
  quarantine: [...G.common, ...G.sched, "root", "source", "from", "all-flaky", "request", "repository", "budget", "max-minutes", "schedules", "name", "no-explain", "no-share", "no-certify", "send",
    "pr", "dry-run", "markdown", "as", "repo", "git", "ci", "min-chunk", "replay-reps", "explain-budget", "base", "collection", "org", "pipeline", "plan", "project", "query", "ref", "site", "suite",
    "verify", "certify", "explain", "share"],
  ui: [...G.common, "root", "port", "no-open", "dir", "days", "page", "sample"],
  record: [...G.common, ...G.sched, "from", "seed", "bin", "every", "out", "snapshots", "verify", "forks", "fork-points", "fork-check", "trim", "end", "expect", "all", "sample"],
};

/** Levenshtein distance (small strings) */
export function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
/** the closest candidate, if it is close enough to be a typo (or one is a prefix of the other) */
export function closest(word, candidates) {
  let best = null, bd = Infinity;
  for (const c of new Set(candidates)) { const x = c.startsWith(word) || word.startsWith(c) ? Math.min(1, distance(word, c)) : distance(word, c); if (x < bd) { bd = x; best = c; } }
  return best && bd <= Math.max(1, Math.floor(word.length / 3)) ? best : null;
}

/** -> null, or the error message for an option `cmd` does not take */
export function unknownOption(cmd, key) {
  const known = OPTIONS[cmd]; if (!known || known.includes(key)) return null;
  const s = closest(key, known);
  const other = Object.keys(OPTIONS).filter((c) => c !== cmd && OPTIONS[c].includes(key) && !G.common.includes(key));
  return `exhumo ${cmd}: unknown option --${key}${s ? ` (did you mean --${s}?)` : other.length ? ` (--${key} is an option of ${other.slice(0, 3).map((c) => `exhumo ${c}`).join(", ")})` : ""}. Options: exhumo ${cmd} --help`;
}

// commands that run a test or program given after "--"
const TAKES_COMMAND = new Set(["hunt", "replay", "explain", "verify-fix", "flaky", "certify", "build"]);
const PROGRAMS = new Set(["go", "pytest", "python", "python3", "node", "npx", "npm", "yarn", "pnpm", "jest", "mocha", "vitest"]);
/**
 * A test command written without "--" in front (exhumo flaky go test ./...): the words arrive as positionals.
 * -> null, or the error message that says exactly how to fix it.
 */
export function missingDashDash(cmd, argv) {
  if (!TAKES_COMMAND.has(cmd) || argv.includes("--")) return null;
  const words = argv.filter((a) => !a.startsWith("--"));
  const i = words.findIndex((w) => PROGRAMS.has(w));
  const dash = words.find((w) => /^-[A-Za-z]/.test(w) && !["-j", "-o", "-h"].includes(w));
  if (i < 0 && !dash) return null;
  const at = i >= 0 ? argv.indexOf(words[i]) : argv.indexOf(dash);
  // option values before the command stay in front ("--seeds 1..10 go test ./..." -> "--seeds 1..10 -- go test ./...")
  const fixed = [...argv.slice(0, at), "--", ...argv.slice(at)].map((a) => (/[\s'"$*?]/.test(a) ? `'${a}'` : a)).join(" ");
  return `exhumo ${cmd}: put -- before the ${i >= 0 ? "test command" : "program arguments"}, so exhumo does not read them as its own:\n  exhumo ${cmd} ${fixed}`;
}

/** the next steps of a run in which no seed failed */
export function neverFailedHints(cmd = "exhumo", { seeds } = {}) {
  const more = /^1\.\.(\d+)$/.exec(String(seeds || "1..20")); const n = more ? Math.max(200, +more[1] * 10) : 200;
  return [
    "Next steps when a known-flaky test never fails here:",
    `  - more seeds: --seeds 1..${n}`,
    "  - two vCPUs, for races that need two goroutines running at once: --smp 2",
    "  - a different schedule search: --clock explore, or --clock explore --pp p=0.1",
    "  - the race detector: go test -race (needs an aarch64 C cross compiler; exhumo doctor)",
    `  - a rare flake: let the quarantine lane give it seeds on every CI run (${cmd} quarantine help)`,
  ];
}

// ------------------------------------------------------------------ help
/** the sections of the full help text that document `cmd` (its usage lines and their indented description) */
export function commandHelp(full, cmd) {
  const L = full.split("\n"); const out = []; let take = false;
  for (const l of L) {
    const m = /^  exhumo (\S+)/.exec(l);
    if (m) { take = m[1] === cmd || (cmd === "record" && m[1] === "record") || l.includes(`|   exhumo ${cmd} `) || l.endsWith(`|   exhumo ${cmd}`); if (take) out.push(l); continue; }
    if (take && (/^ {6,}\S/.test(l))) { out.push(l); continue; }
    if (!/^\s/.test(l) || !l.trim()) take = false;
  }
  return out.length ? out.join("\n") : null;
}

export const SHORT_HELP = (cmd = "exhumo") => `exhumo: replay flaky tests and concurrency bugs bit for bit (Go, C, Rust, Python, Node.js on Linux)

  ${cmd} gallery replay grpc-go-6854              a real production panic, replayed (start here)
  ${cmd} flaky -- go test ./...                    find the seeds that make your tests fail
  ${cmd} replay --from <run dir> --seed S          replay one failing seed, same output and hash every time
  ${cmd} explain --from <run dir> --seed S         why it fails: the essential preemptions and where they land
  ${cmd} verify-fix <buggy> <fixed> --from <dir>   does the fix hold on the failing seeds and fresh ones?
  ${cmd} certify <buggy> <fixed>                   a fix certificate anyone can re-check (exhumo check-cert)
  ${cmd} share <run dir>                           a folder with the capsule and a viewer that replays it in a browser
  ${cmd} ui                                        browse runs, explanations, fix checks and certificates locally
  ${cmd} doctor                                    check Node, the engine, Go and the symbolizer

Help on one command: ${cmd} <command> --help. Every command and option: ${cmd} help all
Output: --format text|json|agent. Exit codes and more: README.md and docs/ in the package.`;

export const COMMANDS = ["build", "hunt", "replay", "verify-fix", "record", "share", "capsule", "ui", "explain", "redact", "flaky", "certify", "check-cert", "cert-notify", "quarantine", "mcp", "gallery",
  "atlas", "lab", "connect", "plan", "ingest", "notify", "hooks", "dashboard", "doctor", "setup", "report", "init", "help", "version"];
