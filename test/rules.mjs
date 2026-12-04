// Mechanism rules and focused-harness templates (lib/rules, templates/): the Go source scanner on small fixtures,
// symptom ranking, plans (exact seed budget), the CLI (rules list|match, template list|<lib> <pattern>), the opt-in
// hunt suggestion (EXHUMO_RULES) on the stand-in engine (stdout and exit code unchanged), and the shipped data
// (every template names an existing family and test, carries the shared window helpers). Runs in about a second.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { stripGo, splitFuncs, match, plan, traceFuncs, readGoMod } from "../lib/rules/scan.mjs";
import { FAMILIES, SCHEDULES } from "../lib/rules/families.mjs";
import { listTemplates, TEMPLATES_DIR } from "../lib/rules/cli.mjs";
import { suggestion } from "../lib/rules/hint.mjs";
import { scan } from "../tools/check-hygiene.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FX = join(ROOT, "test/fixtures/rules");
const W = mkdtempSync(join(tmpdir(), "exhumo-rules-test-"));
let n = 0, failures = 0;
const check = (c, msg) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const ex = (args, env = {}, cwd = W) => { const r = spawnSync(process.execPath, [join(ROOT, "bin/exhumo.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, EXHUMO_RULES: "", ...env } }); let j = null; try { j = JSON.parse(r.stdout); } catch { } return { ...r, j }; };
const top = (dir, symptom) => match({ dir, deps: "none", symptom }).families[0]?.id;

// ---- 1. source handling
const s = stripGo('x := "close(ch)" // close(ch)\n/* close(ch)\n */ y := `a\nb`\n');
check(!/close/.test(s) && s.split("\n").length === 5, "stripGo drops comments and literal contents, keeps lines");
const fns = splitFuncs("package x\nfunc (s *S) Stop() {\n\tclose(s.c)\n}\nfunc F[T any](t T) {}\ntype Q int\n");
check(fns.length === 2 && fns[0].name === "Stop" && fns[0].recv === "S" && fns[0].start === 2 && fns[1].name === "F", "splitFuncs: methods, generics, line numbers");
check(traceFuncs("goroutine 1 [running]:\ngoogle.golang.org/grpc.(*Server).serveStreams.func2()\nmain.main()\n").has("Server.serveStreams"), "traceFuncs normalizes stack frames");
writeFileSync(join(W, "go.mod"), "module m\n\ngo 1.24\n\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgithub.com/c/d v0.1.0 // indirect\n)\n");
const gm = readGoMod(W);
check(gm.module === "m" && gm.require.length === 2 && gm.require[1].indirect, "readGoMod: requires and indirect marks");

// ---- 2. detectors on fixtures (one mechanism each)
for (const [d, want] of [["sendclosed", "send-on-closed"], ["doubleclose", "double-close"], ["mapnolock", "map-no-lock"], ["lockorder", "lock-order"], ["wgmisuse", "waitgroup-misuse"], ["cbunderlock", "callback-under-lock"]])
  check(top(join(FX, d)) === want, `fixture ${d}: top family ${want} (got ${top(join(FX, d))})`);
const lo = match({ dir: join(FX, "lockorder"), deps: "none" }).families[0];
check(/locks t\.a then t\.b/.test(lo.hits[0].detail) && /x\.go:\d+/.test(lo.hits[0].where), "lock-order hit names both locks and a file:line");
check(!match({ dir: join(FX, "sendclosed"), deps: "none" }).families.find((f) => f.id === "send-on-closed").hits.some((h) => /comment/.test(h.detail || "")), "a close() in a comment is not evidence");

// ---- 3. symptoms rank families
for (const [sym, want] of [["panic: close of closed channel", "double-close"], ["panic: send on closed channel", "send-on-closed"], ["fatal error: concurrent map writes", "map-no-lock"], ["panic: sync: WaitGroup is reused before previous Wait has returned", "waitgroup-misuse"], ["HANG: Close did not return", "hang-on-shutdown"]])
  check(top(join(FX, "mapnolock"), sym) === want, `symptom "${sym.slice(0, 40)}" -> ${want}`);

// ---- 4. plans: exact budget, existing schedules only
let okPlans = true;
for (const f of FAMILIES) for (const N of [1, 7, 60, 100]) { const p = plan(f.id, N); if (p.reduce((a, x) => a + x.n, 0) !== N || p.some((x) => !SCHEDULES[x.schedule])) okPlans = false; }
check(okPlans, `every family's plan spends exactly the seed budget on known schedules (${FAMILIES.length} families)`);
check(FAMILIES.every((f) => f.title.en && f.title.fr && f.explain.en.length > 40 && f.explain.fr.length > 40 && f.aim.en.length === f.aim.fr.length), "every family has EN and FR title, aim and explanation");
check(new Set(FAMILIES.map((f) => f.id)).size === FAMILIES.length && FAMILIES.length >= 12, "family ids are unique");

// ---- 5. CLI
const l = ex(["rules", "list", "--json"]);
check(l.status === 0 && l.j?.families?.length === FAMILIES.length && l.j.families.every((f) => f.status), "exhumo rules list --json");
const m = ex(["rules", "match", join(FX, "sendclosed"), "--deps", "none", "--match", "send on closed channel", "--seeds", "40", "--target", "img.cpio.gz", "--json", "--", "-test.run=^TestX$"]);
const mf = m.j?.families?.[0];
check(m.status === 0 && mf?.id === "send-on-closed" && mf.plan.reduce((a, p) => a + p.n, 0) === 40 && /exhumo hunt img\.cpio\.gz --seeds 1\.\.\d+ .*--match 'send on closed channel' -- '-test\.run=\^TestX\$'/.test(mf.plan[0].command), "exhumo rules match --json: family, 40-seed plan, runnable commands");
const mt = ex(["rules", "match", join(FX, "doubleclose"), "--deps", "none", "--lang", "fr"]);
check(mt.status === 0 && /Double fermeture/.test(mt.stdout) && /plan \(même budget/.test(mt.stdout), "exhumo rules match --lang fr");
check(ex(["rules", "match", join(W, "nope")]).status === 64, "rules match on a missing dir: usage error");
const tl = ex(["template", "list", "--json"]);
const libs = tl.j?.templates?.map((t) => t.lib) || [];
const wantLibs = ["grpc-go", "nats.go", "gin", "fasthttp", "etcd", "quic-go", "golang-lru", "ttlcache"];
check(tl.status === 0 && libs.length === wantLibs.length && wantLibs.every((x) => libs.includes(x)), `exhumo template list: the ${wantLibs.length} libraries`);
const tw = ex(["template", "grpc", "close-conn-during-rpc", "-o", join(W, "h1"), "--version", "v1.60.0", "--json"]);
const hsrc = existsSync(join(W, "h1/h_test.go")) ? readFileSync(join(W, "h1/h_test.go"), "utf8") : "";
check(tw.status === 0 && /func TestCloseDuringRPC\(/.test(hsrc) && /google\.golang\.org\/grpc v1\.60\.0/.test(readFileSync(join(W, "h1/go.mod"), "utf8")) && /-test\.run=\^TestCloseDuringRPC\$/.test(readFileSync(join(W, "h1/INSTRUCTIONS.md"), "utf8")), "exhumo template grpc close-conn-during-rpc -o dir (alias, pinned version, instructions)");
check(ex(["template", "grpc", "close-conn-during-rpc", "-o", join(W, "h1")]).status === 64, "template refuses to overwrite without --force");
check(ex(["template", "nosuchlib", "x", "-o", join(W, "h2")]).status === 64, "unknown library: usage error");

// ---- 6. shipped templates: consistent data
let tOk = true, why = "";
for (const t of listTemplates()) for (const p of t.patterns) {
  const f = join(TEMPLATES_DIR, t.lib, p.file); const src = existsSync(f) ? readFileSync(f, "utf8") : "";
  if (!src || !src.includes(`func ${p.test}(`) || !FAMILIES.find((x) => x.id === p.family) || !/func offset\(r int\)/.test(src) || !/func watch\(what string\)/.test(src) || !/FILL/.test(src) || !/^package h$/m.test(src)) { tOk = false; why = `${t.lib}/${p.id}`; }
  try { new RegExp(p.match); } catch { tOk = false; why = `${t.lib}/${p.id} match`; }
}
check(tOk, `every template pattern: file, test name, family, helpers, FILL marks, valid match regex${why ? ` (${why})` : ""}`);
const shipped = [join(ROOT, "lib/rules/families.mjs"), ...listTemplates().flatMap((t) => [join(TEMPLATES_DIR, t.lib, "template.json"), ...t.patterns.map((p) => join(TEMPLATES_DIR, t.lib, p.file))])].map((f) => readFileSync(f, "utf8")).join("\n");
const aiFindings = scan([{ rel: "rules-and-templates", data: Buffer.from(shipped) }], { keys: { needles: [] }, embargo: { res: [], from: [] } }).findings.filter((f) => f.rule === "ai");
check(!aiFindings.length, `rule and template text names no assistant or vendor (the hygiene check's ai rule)${aiFindings.length ? `: ${aiFindings[0].text}` : ""}`);

// ---- 7. hunt suggestion: opt-in, stderr only, nothing else changes
const env0 = { EXHUMO_EDITION: "hosted", EXHUMO_TEST_ENGINE: join(ROOT, "test/fixtures/cert-engine.mjs"), EXHUMO_HOME: join(W, "home"), EXHUMO_LICENSE: "", GITHUB_ACTIONS: "" };
const img = join(W, "b.cpio.gz"); writeFileSync(img, gzipSync(Buffer.from(JSON.stringify({ name: "b", fail: [2] }))));
writeFileSync(join(W, "x.go"), readFileSync(join(FX, "sendclosed/x.go")));
const h0 = ex(["hunt", img, "--seeds", "1..3", "-j", "1", "-o", "h0", "--json"], env0);
const h1 = ex(["hunt", img, "--seeds", "1..3", "-j", "1", "-o", "h1", "--json"], { ...env0, EXHUMO_RULES: "all" });
const strip = (d) => JSON.stringify(d, (k, v) => (/^(wallSeconds|cpuSeconds|out|dir|startedAt|finishedAt|secs|cpu|replay|replayCommand|elapsed)$/i.test(k) ? undefined : v));
check(h0.status === 1 && h1.status === 1 && strip(h0.j?.matched) === strip(h1.j?.matched) && h0.j?.firstMatch?.hash === h1.j?.firstMatch?.hash, "EXHUMO_RULES does not change the hunt result or its exit code");
const ht = ex(["hunt", img, "--seeds", "1..3", "-j", "1", "-o", "h2"], { ...env0, EXHUMO_RULES: "all" });
const hn = ex(["hunt", img, "--seeds", "1..3", "-j", "1", "-o", "h3"], env0);
check(/exhumo rules: likely mechanism "Send on closed channel"/.test(ht.stderr) && !/exhumo rules/.test(hn.stderr) && !/exhumo rules/.test(ht.stdout), "the suggestion goes to stderr, only when EXHUMO_RULES is set");
check(/no validated family matches \(\d+ unvalidated/.test(suggestion("hunt", { pos: [W], opt: { match: "send on closed channel" }, rest: [] }, {}, { EXHUMO_RULES: "1" }) || ""), "EXHUMO_RULES=1 shows only validated families and says so");
check(suggestion("hunt", { pos: [W], opt: {}, rest: [] }, {}, {}) === null, "no EXHUMO_RULES: no suggestion");

rmSync(W, { recursive: true, force: true });
console.log(`\n${n - failures}/${n} rules checks passed`);
process.exit(failures ? 1 : 0);
