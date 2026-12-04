// CLI paths for runtime images (Python, Node.js): `exhumo flaky|hunt|build|verify-fix -- pytest ...` etc.
// Opt-in by the command itself: commands.mjs hands over only when the words after -- are a Python or Node.js test
// command (pytest, python, node, npx jest/mocha/vitest); every Go/C/Rust path is untouched.
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join, resolve, relative, isAbsolute, basename } from "node:path";
import { buildRuntimeImage, runtimeOf, READY, runtimeMeta } from "./image.mjs";
import { rtFrames, rtSignature, userFrame, rtSection } from "./testout.mjs";

export { runtimeOf, runtimeMeta };
const rel = (p) => { const r = relative(process.cwd(), p); return r && !r.startsWith("..") && !isAbsolute(r) ? r : p; };
const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);

export const buildOpts = (o, extra = {}) => ({ dir: o.dir, root: o.root, python: o.python, pythonVersion: o["python-version"] ? String(o["python-version"]) : undefined, nodeVersion: o["node-version"] ? String(o["node-version"]) : undefined, image: o.image, name: o.name, env: o.env, nodeModules: o["node-modules"], ...extra });

/** schedule defaults of a runtime image: fork at the profile's marker (unless --boot or --at), its memory size */
export function rtSched(o, meta) {
  return { at: o.boot ? undefined : o.at ?? READY, mem: o.mem ?? meta.mem };
}

/** guest path -> project path (as the user sees it), for frames and messages */
export function hostPath(meta, f) {
  if (!f || !meta) return f;
  const g = meta.cwd.split("/").slice(0, 3).join("/"); // /src/<project>
  if (f.startsWith(g + "/")) return relative(process.cwd(), join(meta.project, f.slice(g.length + 1))) || f;
  if (!f.startsWith("/") && !f.startsWith("node:") && meta.cwd !== g) return relative(process.cwd(), join(meta.project, meta.cwd.slice(g.length + 1), f)) || f;
  return f;
}

/** what a failing run shows, for reports: the signature, the innermost project frame, a few key lines */
export function failureInfo(meta, file, test = null) {
  if (!file || !existsSync(file)) return {};
  const out = rtSection(readFileSync(file, "utf8"), test && !/^\(no test name/.test(test) ? test : null);
  const frames = rtFrames(out).map((f) => ({ ...f, file: hostPath(meta, f.file) }));
  const uf = userFrame(frames);
  const E = out.split(/\r?\n/).filter((l) => /^E\s{2,}\S/.test(l)).slice(0, 4).map((l) => l.trim());
  return { sig: rtSignature(out), frame: uf ? `${uf.file}:${uf.line}${uf.func ? ` in ${uf.func}` : ""}` : null, frameAt: uf ? { file: uf.file, line: uf.line, func: uf.func } : null, frames: frames.slice(-8), assertLines: E };
}

export async function rtBuild(rest, o, say, extra = {}) {
  return buildRuntimeImage(rest, { ...buildOpts(o, extra), log: say });
}

/** exhumo flaky -- <python|node test command> */
export async function rtFlaky({ o, rest, ho, say, runSeeds, readResults, replayCommand, engineParams, version, encode }) {
  const base = resolve(o.out || ".exhumo/flaky");
  const seeds = o.seeds || "1..20";
  const { initrd, meta } = await rtBuild(rest, o, say, { out: join(base, "build") });
  const sched = rtSched(o, meta);
  const label = rest.join(" ");
  const report = { seeds, clock: engineParams({ ...ho, ...sched }).clock, runtime: meta.lang, command: rest, testArgs: [], packages: [], flaky: [], broken: [] };
  say(`flaky: ${meta.lang} (${meta.lang === "python" ? `CPython ${meta.python.version}` : `Node.js ${meta.node.version}`}), seeds ${seeds}, ${sched.at ? `fork at ${sched.at}` : "boot mode"}, mem ${sched.mem} MiB: ${label}`);
  const outDir = join(base, `${meta.lang}-${basename(initrd, ".cpio.gz")}`);
  const onRecord = (x) => { if (!o.json && !o.quiet) process.stderr.write(`  seed ${x.seed}: ${x.status} ${x.hash}${x.tests?.length ? ` ${x.tests.slice(0, 3).join(",")}` : x.sig ? ` ${x.sig}` : ""}\n`); };
  let s, startup = null;
  try { s = await runSeeds({ ...ho, ...sched, initrd, args: [], seeds, outDir, label, onRecord }); }
  catch (e) {
    // the program ended before the profile's fork marker (an import, conftest or configuration error): there is no
    // schedule to explore, so one boot-mode run shows what fails, and the report says so instead of an engine error
    if (!/never fired/.test(String(e.message))) throw e;
    say(`the command ended before the fork marker (${sched.at}): import or collection error; one boot-mode run shows it`);
    sched.at = undefined;
    s = await runSeeds({ ...ho, ...sched, initrd, args: [], seeds: "1", outDir: join(outDir, "startup"), label, onRecord });
    startup = { error: "the command ended before the fork marker: an import, conftest or configuration error in the guest (see the failing output; check the warnings about missing compiled packages)" };
  }
  const recs = readResults(s.results);
  const rec0 = (seed) => recs.find((x) => x.seed === seed && !x.rep);
  let tests = Object.entries(s.byTest).map(([test, fs]) => {
    const r = rec0(fs[0]); const fi = failureInfo(meta, r?.output, test);
    return { pkg: label, test, failSeeds: fs, runs: s.runs, rate: +(fs.length / s.runs).toFixed(3), kind: "flaky", hash: r?.hash, initrd, results: s.results, huntDir: s.dir,
      replay: replayCommand(rel(initrd), fs[0], s.params, [], r?.hash).replace(/ --$/, ""), assert: fi.assertLines?.[0] || fi.sig || null, sig: fi.sig || r?.sig || null, frame: fi.frame || null, frameAt: fi.frameAt || null, frames: fi.frames || [] };
  });
  if (!startup && tests.some((t) => t.failSeeds.length === s.runs)) {
    const b = await runSeeds({ ...ho, ...sched, chaos: 0, initrd, args: [], seeds: "1", outDir: join(outDir, "baseline-chaos0") });
    const bad = new Set(Object.keys(b.byTest)); const allBad = b.fail > 0 && !Object.keys(b.byTest).length;
    tests = tests.map((t) => t.failSeeds.length < s.runs ? t : { ...t, kind: bad.has(t.test) || allBad ? "always-fails" : "flaky", baselineChaos0: bad.has(t.test) || allBad ? "fails" : "passes" });
  }
  if (startup) tests = tests.map((t) => ({ ...t, kind: "always-fails", baselineChaos0: "fails before the tests run" }));
  report.packages.push({ pkg: label, initrd, image: meta, mem: sched.mem, ...(startup ? { startupFailure: startup.error } : {}), runs: s.runs, planned: s.planned, fail: s.fail, results: s.results, tests, ...(s.complete ? {} : { incomplete: true, lost: s.lost, errors: s.errors }), warnings: meta.warnings });
  for (const t of tests) (t.kind === "flaky" ? report.flaky : report.broken).push(t);
  report.incomplete = report.packages.some((p) => p.incomplete);
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, "flaky.json"), JSON.stringify(report, null, 1));
  const md = markdownRt(report);
  writeFileSync(join(base, "summary.md"), md + (encode && (report.flaky.length || report.broken.length) ? `\n${encode(report, version)}\n` : ""));
  report.summaryMarkdown = join(base, "summary.md");
  return { code: report.flaky.length || report.broken.length ? 1 : report.incomplete ? 3 : 0, result: report, text: md };
}

export function verifyNextRt(rep, t) {
  const cmd = (rep.command || []).map(q).join(" ");
  return `exhumo verify-fix ${q(rel(t.initrd))} <fixed project dir> --from ${q(rel(t.results))} -- ${cmd}`;
}

export function markdownRt(rep) {
  const L = [`## exhumo flaky-test report (${rep.runtime})`, ``, `Command \`${rep.command.join(" ")}\`, seeds \`${rep.seeds}\`.`, ``];
  const rows = [...rep.flaky, ...rep.broken];
  for (const p of rep.packages) for (const w of p.warnings || []) L.push(`> warning: ${w}`);
  if (rep.packages.some((p) => p.warnings?.length)) L.push(``);
  for (const p of rep.packages.filter((x) => x.startupFailure)) L.push(`**Fails before any test runs:** ${p.startupFailure}.`, ``);
  for (const p of rep.packages.filter((x) => x.incomplete)) L.push(`**Incomplete:** ${p.lost.length} of ${p.planned} seeds have no result (engine process killed, out of memory?). Re-run with fewer jobs (\`-j 1\`).`, ``);
  if (!rows.length) {
    const p = rep.packages[0];
    L.push(p && p.fail ? `${p.fail} of ${p.runs} runs failed without a test name (crash, timeout or import error): see ${rel(p.results)}` : `No failing test in ${rep.packages.reduce((s, p) => s + (p.runs || 0), 0)} runs.`);
  } else {
    L.push(`| test | kind | failing seeds | rate | failure | where |`, `|---|---|---|---|---|---|`);
    for (const t of rows) L.push(`| \`${t.test}\` | ${t.kind}${t.baselineChaos0 ? ` (chaos 0: ${t.baselineChaos0})` : ""} | ${t.failSeeds.slice(0, 8).join(", ")}${t.failSeeds.length > 8 ? ", ..." : ""} | ${t.failSeeds.length}/${t.runs} | ${(t.assert || t.sig || "test failure").replace(/\|/g, "\\|").slice(0, 100)} | ${t.frame ? `\`${t.frame}\`` : ""} |`);
    L.push(``, `Replay (bit-for-bit, prints the full guest output; expected hash in brackets):`, "```sh");
    for (const t of rows) L.push(`${t.replay}   # ${t.test} [${t.hash}]`);
    L.push("```");
    const t0 = rows[0];
    if (t0.frames?.length) { L.push(``, `Stack of the first failure (innermost last):`, "```"); for (const f of t0.frames) L.push(`${f.lib ? "  " : "> "}${f.file}:${f.line}${f.func ? ` in ${f.func}` : ""}${f.code ? `: ${f.code}` : ""}`); L.push("```"); }
    L.push(``, `After a fix, check the failing seeds plus fresh ones on the fixed project (same command):`, "```sh", verifyNextRt(rep, t0), "```");
  }
  L.push(``, `Each seed is a deterministic schedule of this image (interpreter, dependencies, project files and command): the replay reproduces the same run bit for bit (same output hash).`);
  return L.join("\n") + "\n";
}
