// Crash Atlas search: engine, paste robustness, embargo (private families never in public results, shareable
// outputs, the shipped index or the site), CLI, MCP and the static site. Fast, no guest runs.
// Run: node test/atlas-search.mjs   (also run by test/unit.mjs)
import { readFileSync, mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildIndex, search, cleanPaste } from "../lib/atlas-search-core.mjs";
import { publicIndex, readFamilies, searchText, toMarkdown, toGithub, toSlack, toDoc, PUBLIC_DIR } from "../lib/atlas-search.mjs";
import { bundleEngine } from "../site/bundle.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FX = join(ROOT, "test/fixtures/atlas-search"), TEAM = join(FX, "team");
const W = mkdtempSync(join(tmpdir(), "exhumo-atlas-search-"));
let failures = 0, n = 0;
const check = (c, msg) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const CLI = join(ROOT, "bin/exhumo.mjs");
const HOME = join(W, "home"); mkdirSync(join(HOME, "atlas-team"), { recursive: true }); cpSync(join(TEAM, "families.jsonl"), join(HOME, "atlas-team", "families.jsonl"));
const cli = (args, { env = {}, input } = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", input, cwd: W, env: { ...process.env, EXHUMO_HOME: HOME, EXHUMO_EDITION: "hosted", EXHUMO_LICENSE: "", EXHUMO_FORMAT: "", ...env } });

const pub = readFamilies(PUBLIC_DIR); const team = readFamilies(TEAM);
const CANARIES = ["ZQX-CANARY", "zqxsock", "ReadBetweenCanary", "ReadCanaryMessage", "zqxpool", "TestZqxCanaryPoolSettles", "new:zqx-canary"];
const leaks = (s) => CANARIES.filter((c) => String(s).includes(c));
// a result echoes the caller's own query (message, frames): that is their text, not the atlas's; leaks are checked without it
const noQuery = (d) => JSON.stringify({ ...d, query: undefined });
const teamTrace = `panic: runtime error: invalid memory address or nil pointer dereference
[signal SIGSEGV: segmentation violation code=0x1 addr=0x0 pc=0x6d2f1a]

goroutine 88 [running]:
example.invalid/zqxsock.(*zqxFrameReader).ReadBetweenCanary(0x0, {0xc000420000, 0x8000, 0x8000})
	/go/pkg/mod/example.invalid/zqxsock@v9.9.9/read.go:311 +0x3a
example.invalid/zqxsock.(*ZqxConn).ReadCanaryMessage(0xc0001b2000, {0x9b1d40, 0xc0000ac000})
	/go/pkg/mod/example.invalid/zqxsock@v9.9.9/read.go:120 +0x8f
example.invalid/zqxsock.(*ZqxConn).canaryLoop.func1()
	/go/pkg/mod/example.invalid/zqxsock@v9.9.9/conn.go:77 +0x55
created by example.invalid/zqxsock.(*ZqxConn).canaryLoop in goroutine 12
	/go/pkg/mod/example.invalid/zqxsock@v9.9.9/conn.go:70 +0x9a`;

// ---------------------------------------------------------------- engine on real issue traces (fixture sample)
const rows = readFileSync(join(FX, "issues-sample.jsonl"), "utf8").split("\n").filter(Boolean).map(JSON.parse);
const idx = publicIndex();
let tp = 0, fp = 0, fn = 0, wrong = 0; const bad = [];
for (const r of rows) {
  const s = search(idx, r.text); const hit = s.verdict === "known" ? s.matches[0].id : null;
  if (r.expect) { if (hit === r.expect) tp++; else { fn++; if (hit) wrong++; bad.push(`miss ${r.url} -> ${hit}`); } } else if (hit) { fp++; bad.push(`fp ${r.url} -> ${hit}`); }
}
const pos = rows.filter((r) => r.expect).length;
check(fp === 0 && wrong === 0, `real issue traces: no false "known" on ${rows.length - pos} other bugs (${rows.filter((r) => r.group === "near-miss").length} near-misses: same library, same crash type) ${bad.filter((b) => b.startsWith("fp")).join(", ")}`);
check(tp >= pos - 1, `real issue traces: ${tp}/${pos} families found (${bad.filter((b) => b.startsWith("miss")).join(", ") || "all"})`);
const g = rows.find((r) => r.expect === "grpc-go#6854").text;
const fh = rows.find((r) => /fasthttp\/issues\/2026$/.test(r.url));
if (fh) { const s = search(idx, fh.text); check(s.verdict === "related" && s.matches[0].id === "fasthttp#1205" && s.matches[0].why.some((w) => /after the fix/.test(w)), "near-miss: same frame as fasthttp #1205 but v1.62.0 (after the v1.34.0 fix) is related, not known"); }

// ---------------------------------------------------------------- parsing robustness
const V = {
  "no goroutine header": g.replace(/^\s*goroutine \d+ \[[^\]]*\]:\s*$/gm, ""),
  "no line numbers": g.split("\n").filter((l) => !/\.go:\d+/.test(l)).join("\n"),
  "log-prefixed": g.split("\n").map((l) => `2026-01-02T03:04:05.678Z stderr F ${l}`).join("\n"),
  "markdown quote": g.split("\n").map((l) => `> ${l}`).join("\n"),
  "JSON-escaped one line": JSON.stringify(g),
  "vendored + other module version": g.replace(/google\.golang\.org\/grpc@v1\.60\.0/g, "google.golang.org/grpc@v1.60.0").replace(/\/src\/vendor\//g, "/app/vendor/"),
  "CRLF": g.replace(/\n/g, "\r\n"),
  "GitHub links around frames": g.replace(/^(google\.golang\.org\/grpc\S*)$/gm, (m) => `[${m}](https://${m})`),
};
for (const [k, t] of Object.entries(V)) { const s = search(idx, t); check(s.verdict === "known" && s.matches[0].id === "grpc-go#6854", `paste variant "${k}": grpc-go#6854 (${s.matches[0]?.id} ${s.matches[0]?.score})`); }
const race = `==================\nWARNING: DATA RACE\nWrite at 0x00c000124088 by goroutine 8:\n  main.(*Counter).Inc()\n      /tmp/x/main.go:12 +0x44\n\nPrevious read at 0x00c000124088 by goroutine 7:\n  main.(*Counter).Get()\n      /tmp/x/main.go:16 +0x3a\n==================\n`;
check(search(idx, race).verdict === "new" && search(idx, race).query.crashType === "race", "an unknown data race report: parsed as a race, verdict new");
check(search(idx, "fatal error: concurrent map writes").verdict !== "known", "a bare runtime message is never enough for a known verdict");
check(search(idx, "").verdict === "new" && search(idx, "hello").verdict === "new", "empty / unrelated input: new, no crash");
const py = `Traceback (most recent call last):\n  File "/app/x.py", line 3, in <module>\n    main()\n  File "/app/x.py", line 2, in main\n    raise ValueError("boom")\nValueError: boom\n`;
check(search(idx, py).query.lang === "python" && search(idx, py).verdict === "new", "Python traceback parsed (lang python), unknown -> new");
const js = `TypeError: Cannot read properties of undefined (reading 'x')\n    at f (/app/a.js:3:9)\n    at Object.<anonymous> (/app/a.js:5:1)\n`;
check(search(idx, js).query.lang === "node" && search(idx, js).verdict === "new", "Node.js stack parsed (lang node), unknown -> new");
check(/split joined frame lines/.test(cleanPaste("panic: x\ngoroutine 1 [running]:\nmain.f(0x1)    /x/main.go:3 +0x1").notes.join()), "a frame and its file:line joined on one line are split");

// ---------------------------------------------------------------- embargo
const mixed = buildIndex([...pub, ...team]);
check(mixed.n === pub.length && !mixed.fams.some((f) => f.vis) && !leaks(JSON.stringify(mixed)).length, `buildIndex keeps visibility === "public" only (${pub.length + team.length} in, ${mixed.n} out, no private string)`);
check(!pub.some((f) => f.visibility !== "public") && !leaks(readFileSync(join(PUBLIC_DIR, "families.jsonl"), "utf8") + readFileSync(join(PUBLIC_DIR, "obs.jsonl"), "utf8")).length, "the bundled public atlas has public families only");
for (const t of [teamTrace, "TestZqxCanaryPoolSettles fails: BUG zqxpool canary did not settle after quiescence", "ZQX-CANARY ReadBetweenCanary nil pointer"]) {
  const s = searchText(t, { team: false }); const d = noQuery(toDoc(s));
  check(!s.matches.some((m) => m.private) && !leaks(d).length && !leaks(toMarkdown(s) + toGithub(s) + JSON.stringify(toSlack(s))).length, `public search with an embargoed family's own evidence: no private family, no private string (${s.verdict})`);
}
let r = cli(["atlas", "search", "--text", teamTrace, "--format", "json"]);
check(!leaks(noQuery(JSON.parse(r.stdout))).length && JSON.parse(r.stdout).scope === "public", "CLI search (free plan, team atlas present on disk): public scope, no private string");
r = cli(["atlas", "search", "--team", "--text", teamTrace, "--format", "json"]);
check(r.status === 1 && /Team plan .*adds/.test(r.stderr) && JSON.parse(r.stdout).scope === "public" && !leaks(noQuery(JSON.parse(r.stdout))).length, "--team on the Free plan: public results and a notice of what Team adds (not an error), no private string");
// Team plan (a licence in real use; injected here): run in-process with the fixture team atlas
{
  const { PLANS } = await import("../lib/plan.mjs");
  const { cmdAtlasSearch } = await import("../lib/atlas-search-cli.mjs");
  const { parse } = await import("../lib/args.mjs"); const { BOOL } = await import("../lib/args.mjs"); for (const k of ["team", "exit-zero", "no-history"]) BOOL.add(k);
  const home0 = process.env.EXHUMO_HOME, cwd0 = process.cwd(); process.env.EXHUMO_HOME = HOME; process.chdir(W);
  const run = async (argv) => cmdAtlasSearch(parse(["search", ...argv]), { plan: PLANS.team });
  try {
    let t = await run(["--team", "--text", teamTrace]);
    check(t.code === 0 && /PRIVATE team family/.test(t.text) && /new:zqx-canary-frame-between/.test(t.text) && t.result.scope === "public+team", "Team plan + --team (local terminal): the private family is found and marked PRIVATE");
    for (const as of ["markdown", "github", "slack"]) { t = await run(["--team", "--as", as, "--text", teamTrace]); check(!leaks(t.text).length && /private team family/i.test(t.text), `Team plan --as ${as} (shareable): private match reduced to one line, no id/title/frames`); }
    check(existsSync(join(W, ".exhumo", "atlas-history.jsonl")) && !readFileSync(join(W, ".exhumo", "atlas-history.jsonl"), "utf8").includes("read.go") && existsSync(join(W, ".exhumo", "atlas-alerts.jsonl")), "Team plan: local history (verdict, family, query hash: no trace text) and an alert for the known match");
  } finally { process.chdir(cwd0); if (home0 === undefined) delete process.env.EXHUMO_HOME; else process.env.EXHUMO_HOME = home0; }
}

// ---------------------------------------------------------------- CLI outputs
writeFileSync(join(W, "g.txt"), g);
r = cli(["atlas", "search", join(W, "g.txt")]);
check(r.status === 0 && /^KNOWN BUG FAMILY/.test(r.stdout) && /exhumo gallery replay grpc-go-6854/.test(r.stdout) && /fixed in v1\.60\.1/.test(r.stdout) && /fix proven: 101\/101/.test(r.stdout), "atlas search (text): known family, fixed version, gallery replay, Exhumo's fix proof");
r = cli(["atlas", "search", join(W, "g.txt"), "--format", "agent"]);
check(r.status === 0 && /^VERDICT: KNOWN FAMILY: grpc-go#6854/m.test(r.stdout) && /^REPRO: exhumo gallery replay grpc-go-6854 --format agent$/m.test(r.stdout) && /END EXHUMO-AGENT\/1/.test(r.stdout), "atlas search --format agent: exhumo-agent/1 report with the replay command");
r = cli(["atlas", "search", join(W, "g.txt"), "--as", "github"]);
check(/^::error title=Exhumo: known crash grpc-go#6854, fixed in v1\.60\.1::/.test(r.stdout), "atlas search --as github: a CI annotation 'known crash X, fixed in vY'");
r = cli(["atlas", "search", "--text", race, "--exit-zero", "--as", "github"]);
check(r.status === 0 && /^::notice title=Exhumo: new crash family::/.test(r.stdout), "--exit-zero + new family: notice annotation, exit 0 (CI step that only annotates)");
r = cli(["atlas", "search", "--text", race]);
check(r.status === 1 && /exhumo flaky --seeds/.test(r.stdout), "new family: exit 1 and the capture steps");
r = cli(["atlas", "search", join(ROOT, "test/integrations/fixtures/sentry/event_alert-grpc6854.json"), "--format", "json"]);
const sj = JSON.parse(r.stdout || "{}");
check(sj.input === "sentry" && sj.verdict === "known" && sj.matches[0].family === "grpc-go#6854", "a Sentry webhook payload is read through the importer: known grpc-go#6854");
r = cli(["atlas", "search", join(W, "g.txt"), "--lang", "fr"]);
check(/FAMILLE DE BUG CONNUE/.test(r.stdout) && /Pendant GracefulStop/.test(r.stdout), "--lang fr: plain French");
r = cli(["atlas", "lookup", join(W, "g.txt"), "--format", "agent"]);
check(r.status === 0 && /^REPRO: exhumo replay grpc6854-buggy\.cpio\.gz --seed 138 --expect 860a2ea8aa97/m.test(r.stdout), "atlas lookup unchanged (default engine and output)");

// ---------------------------------------------------------------- MCP
{
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const tr = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env: { ...process.env, EXHUMO_HOME: HOME, EXHUMO_EDITION: "hosted", EXHUMO_LICENSE: "", EXHUMO_ATLAS: "public:team" }, stderr: "ignore" });
  const c = new Client({ name: "t", version: "1" }); await c.connect(tr);
  const a = await c.callTool({ name: "atlas_lookup", arguments: { evidence: g, engine: "search" } });
  const at = a.content[0].text;
  check(/^VERDICT: KNOWN FAMILY: grpc-go#6854/m.test(at) && /fix proven/.test(at), "MCP atlas_lookup engine=search (agent): known family + Exhumo evidence");
  const b = await c.callTool({ name: "atlas_lookup", arguments: { evidence: teamTrace, engine: "search", format: "json" } });
  check(!leaks(noQuery(JSON.parse(b.content[0].text))).length, "MCP atlas_lookup engine=search on the free plan: no private family even with the team atlas on disk");
  const d = await c.callTool({ name: "atlas_lookup", arguments: { evidence: g } });
  check(/^VERDICT: KNOWN FAMILY: grpc-go#6854 \(score/m.test(d.content[0].text), "MCP atlas_lookup default engine unchanged");
  await c.close();
}

// ---------------------------------------------------------------- static site
const out = join(W, "site");
r = cli(["atlas", "build-site", "-o", out, "--check-leaks", TEAM, "--format", "json"]);
const sr = JSON.parse(r.stdout || "{}");
check(r.status === 0 && sr.ok && sr.leaks.length === 0 && sr.canaries >= 5 && sr.pages === pub.length * 2, `build-site: ${sr.pages} family pages (EN+FR), leak check against the team atlas clean (${sr.canaries} canaries)`);
const html = existsSync(join(out, "index.html")) ? readFileSync(join(out, "index.html"), "utf8") : "";
check(/connect-src 'none'/.test(html) && !/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|navigator\.sendBeacon/.test(bundleEngine() + readFileSync(join(ROOT, "site/app.js"), "utf8")), "search page: CSP connect-src 'none', and the engine and UI contain no network call");
check(existsSync(join(out, "families/grpc-go-6854.html")) && /<title>grpc-go #6854/.test(readFileSync(join(out, "families/grpc-go-6854.html"), "utf8")) && existsSync(join(out, "fr/familles/grpc-go-6854.html")) && /Pendant GracefulStop/.test(readFileSync(join(out, "fr/familles/grpc-go-6854.html"), "utf8")), "family pages: grpc-go-6854 in English and French, with title, cause and reproduce command");
check(!leaks(spawnSync("grep", ["-rl", "ZQX", out], { encoding: "utf8" }).stdout).length, "no output file mentions a private family");
// the leak check works: a public atlas that (wrongly) carries a private string fails the build and leaves nothing
const badPub = join(W, "badpub"); mkdirSync(badPub); writeFileSync(join(badPub, "families.jsonl"), readFileSync(join(PUBLIC_DIR, "families.jsonl"), "utf8").replace("grpc-go #6854: panic: send on closed channel after GracefulStop", "grpc-go #6854: see ReadBetweenCanary"));
const { buildSite, canaries } = await import("../site/build.mjs");
const br = await buildSite({ out: join(W, "site-bad"), publicDir: badPub, teamDirs: [TEAM] });
check(canaries([TEAM]).length >= 5 && !br.ok && br.leaks.length > 0 && !existsSync(join(W, "site-bad")), "leak check: a private frame name in a public record fails the build and removes the output");
// the bundled engine gives the same answers as the Node engine
{
  const ctx = { window: {}, performance };
  new Function("window", "performance", bundleEngine())(ctx.window, performance);
  const B = ctx.window.ExhumoAtlas;
  const same = rows.slice(0, 30).every((x) => { const a = search(idx, x.text), b = B.search(idx, x.text); return a.verdict === b.verdict && a.matches[0]?.id === b.matches[0]?.id && a.confidence === b.confidence; });
  check(same && typeof B.causeOf === "function", "bundled browser engine: same verdicts and confidences as the Node engine on 30 real traces");
}

rmSync(W, { recursive: true, force: true });
console.log(`\natlas-search: ${n - failures}/${n} passed`);
process.exit(failures ? 1 : 0);
