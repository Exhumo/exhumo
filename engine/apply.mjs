#!/usr/bin/env node
// engine/apply.mjs: Exhumo's frozen fork of unkernel = the vendored upstream tarball (engine/upstream/) + the patch
// series (engine/patches/series), checked file by file against engine/fork.json. No network, no dependencies.
//
//   node engine/apply.mjs [dir]                 bring an installed unkernel (default: the one Exhumo resolves) to the
//                                               fork: apply the patches it does not have yet, then verify (postinstall)
//   node engine/apply.mjs --check [dir]         verify only; exit 1 if the tree is not exactly the fork
//   node engine/apply.mjs --build OUT [--from TGZ] [--patches DIR]
//                                               materialize the fork from a tarball into OUT (default: the vendored one)
//   node engine/apply.mjs --manifest            maintainers: rewrite engine/fork.json from the tarball and the series
//   node engine/apply.mjs --strip ORIGINAL.tgz  maintainers: from upstream's published tarball (sha256 and sha512 as in
//                                               fork.json "upstream"), write the vendored one: the same files minus
//                                               those patch 0004 deletes (no source for them), as a deterministic tar
//   node engine/apply.mjs --check [dir] [--original ORIGINAL.tgz]
//                                               also: ORIGINAL is upstream's tarball and stripping it gives the vendored one
//
// The vendored tarball (engine/upstream/, fork.json "vendored") is upstream's npm package without dist/virgl.wasm and
// dist/kwvk-naga.wasm; fork.json "upstream" keeps the identity (sha256, npm integrity) of the package as published.
// Both build the same fork: 0004's deletions are "already in" on the stripped one, every other file is upstream's.
//
// Patch formats: unified diffs (*.patch, paths a/<file> b/<file>, exact context, no fuzz; a hunk may move by an offset)
// and Exhumo's edit files (*.edits) for minified lines and deletions:
//   replace <file> <count>  then  -<exact text>  +<replacement>   (the text must occur exactly <count> times)
//   delete <file> <sha256>
// Every patch is detected as "in" or "not in" before anything is written, so the tool is idempotent and refuses a
// tree that is neither (another unkernel version, a hand edit).
import { readFileSync, writeFileSync, renameSync, existsSync, readdirSync, statSync, mkdirSync, unlinkSync, chmodSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { readTgz, writeTar } from "./tar.mjs";

export const ENGINE_DIR = dirname(fileURLToPath(import.meta.url));
export const PATCH_DIR = join(ENGINE_DIR, "patches");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const sha512i = (b) => "sha512-" + createHash("sha512").update(b).digest("base64");

let FORK = null;
/** engine/fork.json: upstream identity (tarball sha256/integrity, commit) and the sha256 of every file of the fork */
export function forkManifest() { return (FORK ??= JSON.parse(readFileSync(join(ENGINE_DIR, "fork.json"), "utf8"))); }
/** the vendored tarball (the stripped re-pack when fork.json has "vendored", else upstream's bytes) */
export const upstreamTarball = () => join(ENGINE_DIR, (forkManifest().vendored ?? forkManifest().upstream).tarball);

/** directory of the unkernel package that Exhumo's modules resolve (node_modules/unkernel, or the bundled copy) */
export function installedDir() {
  // measurement only (tools/upstream-watch.mjs --hashes): run on another build of the engine; the pin check then
  // refuses it unless EXHUMO_ALLOW_UNPINNED=1, and run.json records pinned: false
  if (process.env.EXHUMO_ENGINE_DIR) return process.env.EXHUMO_ENGINE_DIR;
  const req = createRequire(join(ENGINE_DIR, "index.mjs"));
  // the real path: ESM resolution follows symlinks, and sdkFileUrl() must name the very modules import("unkernel") loads
  for (const base of req.resolve.paths("unkernel") || []) { const d = join(base, "unkernel"); if (existsSync(join(d, "package.json"))) return realpathSync(d); }
  throw new Error("unkernel is not installed (run npm install in the exhumo directory)");
}

// ------------------------------------------------------------------------------------------------ trees
/** Map(rel path with "/" -> { data, mode }) of a directory (or a .tgz file) */
export function readTree(src) {
  if (/\.t?gz$/.test(src)) return readTgz(readFileSync(src));
  const out = new Map();
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); }
    else if (e.isFile() && !/\.exhumo-\d+\.tmp$/.test(e.name)) out.set(relative(src, p).split(sep).join("/"), { data: readFileSync(p), mode: statSync(p).mode & 0o777 });
  } };
  walk(src);
  return out;
}
export const treeHashes = (tree) => Object.fromEntries([...tree].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sha256(v.data)]));

// ------------------------------------------------------------------------------------------------ patch parsing
const lines = (t) => t.split("\n").map((l) => l.replace(/\r$/, "")); // CRLF-tolerant (a Windows checkout of the patches)
export function parseUnified(text) {
  const files = []; let cur = null, h = null, left = [0, 0];
  for (const l of lines(text)) {
    if (h && (left[0] > 0 || left[1] > 0)) {
      if (l.startsWith("\\")) continue; // "\ No newline at end of file"
      const c = l === "" ? " " : l[0], body = l.slice(1); // "" = a context line whose space an editor stripped
      if (c === " ") { h.old.push(body); h.new.push(body); left[0]--; left[1]--; }
      else if (c === "-") { h.old.push(body); left[0]--; }
      else if (c === "+") { h.new.push(body); left[1]--; }
      else throw new Error(`unified diff: bad hunk line: ${l.slice(0, 60)}`);
      continue;
    }
    h = null;
    if (l.startsWith("--- ")) { cur = { file: null, hunks: [] }; files.push(cur); continue; }
    if (l.startsWith("+++ ") && cur) { cur.file = l.slice(4).split("\t")[0].replace(/^b\//, ""); continue; }
    const m = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m && cur) { h = { oldStart: +m[1], newStart: +m[3], old: [], new: [] }; left = [m[2] === undefined ? 1 : +m[2], m[4] === undefined ? 1 : +m[4]]; cur.hunks.push(h); }
  }
  if (h && (left[0] > 0 || left[1] > 0)) throw new Error("unified diff: truncated hunk");
  if (!files.length || files.some((f) => !f.file || !f.hunks.length)) throw new Error("not a unified diff (no file or no hunk)");
  return files;
}
export function parseEdits(text) {
  const ops = []; let cur = null;
  for (const l of lines(text)) {
    if (!l || l.startsWith("#")) continue;
    let m;
    if ((m = l.match(/^replace (\S+) (\d+)$/))) { cur = { op: "replace", file: m[1], count: +m[2], from: null, to: null }; ops.push(cur); continue; }
    if ((m = l.match(/^delete (\S+) ([0-9a-f]{64})$/))) { ops.push({ op: "delete", file: m[1], sha256: m[2] }); cur = null; continue; }
    if (cur && l[0] === "-" && cur.from === null) { cur.from = l.slice(1); continue; }
    if (cur && l[0] === "+" && cur.to === null) { cur.to = l.slice(1); continue; }
    throw new Error(`edit file: unexpected line: ${l.slice(0, 80)}`);
  }
  for (const o of ops) if (o.op === "replace" && (!o.from || o.to === null || o.from === o.to)) throw new Error(`edit file: incomplete replace of ${o.file}`);
  return ops;
}
/** the patch series: [{ name, kind, text, files }] in application order */
export function loadSeries(dir = PATCH_DIR) {
  return lines(readFileSync(join(dir, "series"), "utf8")).map((s) => s.trim()).filter((s) => s && !s.startsWith("#")).map((name) => {
    const text = readFileSync(join(dir, name), "utf8");
    if (name.endsWith(".patch")) return { name, kind: "diff", text, files: parseUnified(text) };
    if (name.endsWith(".edits")) return { name, kind: "edits", text, ops: parseEdits(text) };
    throw new Error(`unknown patch type: ${name}`);
  });
}

// ------------------------------------------------------------------------------------------------ applying
const count = (t, s) => { let n = 0, i = 0; while ((i = t.indexOf(s, i)) >= 0) { n++; i += s.length; } return n; };
function findBlock(L, block, want) {
  const ok = (i) => i >= 0 && i + block.length <= L.length && block.every((x, k) => L[i + k] === x);
  if (ok(want)) return want;
  for (let d = 1; d < L.length; d++) { if (ok(want - d)) return want - d; if (ok(want + d)) return want + d; }
  return -1;
}
/** one unified-diff file section on a text: -> { state: "in" | "out" | "conflict", text?, offsets, why? } */
function diffOnText(t, f) {
  const L = t.split("\n");
  // search each hunk near where the previous one was found (the offset carries over, as patch(1) does)
  const fwd = [], rev = []; let drift = 0, driftR = 0;
  for (const h of f.hunks) {
    const i = findBlock(L, h.old, h.oldStart - 1 + drift), j = findBlock(L, h.new, h.newStart - 1 + driftR);
    fwd.push(i); rev.push(j);
    if (i >= 0) drift = i - (h.oldStart - 1);
    if (j >= 0) driftR = j - (h.newStart - 1);
  }
  if (fwd.every((i) => i >= 0) && !rev.every((i) => i >= 0)) {
    // apply bottom-up so earlier indexes stay valid
    const order = f.hunks.map((h, k) => ({ h, i: fwd[k] })).sort((a, b) => b.i - a.i);
    for (const { h, i } of order) L.splice(i, h.old.length, ...h.new);
    return { state: "out", text: L.join("\n"), offsets: f.hunks.map((h, k) => fwd[k] - (h.oldStart - 1)) };
  }
  if (rev.every((i) => i >= 0)) return { state: "in", offsets: [] };
  const bad = f.hunks.map((h, k) => (fwd[k] < 0 && rev[k] < 0 ? `@@ -${h.oldStart}` : null)).filter(Boolean);
  return { state: "conflict", why: `${f.file}: hunk(s) ${bad.join(", ")} match neither the original nor the patched text` };
}
function editOnTree(tree, o) {
  const e = tree.get(o.file);
  if (o.op === "delete") {
    if (!e) return { state: "in" };
    return sha256(e.data) === o.sha256 ? { state: "out", del: o.file } : { state: "conflict", why: `${o.file}: not the file this patch deletes (sha256 ${sha256(e.data).slice(0, 16)})` };
  }
  if (!e) return { state: "conflict", why: `${o.file}: missing` };
  const t = e.data.toString("utf8"), nf = count(t, o.from), nt = count(t, o.to);
  if (nt === 0 && nf === o.count) return { state: "out", text: t.split(o.from).join(o.to) };
  if (nt === o.count && nf === o.count * count(o.to, o.from)) return { state: "in" };
  return { state: "conflict", why: `${o.file}: "${o.from.slice(0, 40)}" occurs ${nf} times, its replacement ${nt} times (expected ${o.count} of one and 0 of the other)` };
}
/** -> { state: "in" | "out" | "conflict", next: tree after the patch, detail } (never mutates tree) */
export function applyPatch(tree, p) {
  const next = new Map(tree); const states = [], why = [], detail = [];
  if (p.kind === "diff") {
    for (const f of p.files) {
      const e = next.get(f.file); if (!e) { states.push("conflict"); why.push(`${f.file}: missing`); continue; }
      const r = diffOnText(e.data.toString("utf8"), f); states.push(r.state);
      if (r.state === "out") { next.set(f.file, { ...e, data: Buffer.from(r.text, "utf8") }); if (r.offsets.some(Boolean)) detail.push(`${f.file}: offsets ${r.offsets.join(",")}`); }
      if (r.why) why.push(r.why);
    }
  } else {
    // edits on the same file are sequential; evaluate them in order on the evolving tree
    for (const o of p.ops) {
      const r = editOnTree(next, o); states.push(r.state); if (r.why) why.push(r.why);
      if (r.state === "out") { if (r.del) next.delete(r.del); else next.set(o.file, { ...next.get(o.file), data: Buffer.from(r.text, "utf8") }); }
    }
  }
  const state = states.every((s) => s === "out") ? "out" : states.every((s) => s === "in") ? "in" : "conflict";
  if (state === "conflict" && !why.length) why.push("partly applied");
  return { state, next: state === "out" ? next : tree, detail: [...why, ...detail].join("; ") };
}
/** apply every patch of the series that is not in yet -> { tree, report: [{ name, state, detail }], ok } */
export function applySeries(tree, series = loadSeries()) {
  const report = []; let t = tree, ok = true;
  for (const p of series) {
    const r = applyPatch(t, p);
    report.push({ name: p.name, state: r.state === "out" ? "applied" : r.state === "in" ? "already in" : "CONFLICT", detail: r.detail });
    if (r.state === "conflict") ok = false; else t = r.next;
  }
  return { tree: t, report, ok };
}
/** differences between a tree and the fork manifest (empty = exactly the fork) */
export function verifyTree(tree, manifest = forkManifest()) {
  const want = manifest.files, got = treeHashes(tree), problems = [];
  for (const [f, h] of Object.entries(want)) if (!(f in got)) problems.push(`missing ${f}`); else if (got[f] !== h) problems.push(`${f} differs (sha256 ${got[f].slice(0, 16)}, fork ${h.slice(0, 16)})`);
  for (const f of Object.keys(got)) if (!(f in want)) problems.push(`unexpected ${f}`);
  return problems;
}
export function writeTree(dir, tree, before = null) {
  for (const [f, e] of tree) {
    if (before && before.get(f)?.data.equals(e.data)) continue;
    const p = join(dir, ...f.split("/")); mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.exhumo-${process.pid}.tmp`; writeFileSync(tmp, e.data); try { chmodSync(tmp, e.mode || 0o644); } catch {} renameSync(tmp, p); // atomic: running engines read these
  }
  if (before) for (const f of before.keys()) if (!tree.has(f)) unlinkSync(join(dir, ...f.split("/")));
}

/** bring a directory to the fork in place -> { ok, status, report, problems } */
export function applyInPlace(dir = installedDir(), series = loadSeries()) {
  const before = readTree(dir);
  if (!verifyTree(before).length) return { ok: true, dir, status: "fork verified (all patches in)", report: [], problems: [] };
  const r = applySeries(before, series);
  if (!r.ok) return { ok: false, dir, status: "NOT patched: " + r.report.filter((x) => x.state === "CONFLICT").map((x) => `${x.name}: ${x.detail}`).join("; "), report: r.report, problems: [] };
  const problems = verifyTree(r.tree);
  if (problems.length) return { ok: false, dir, status: `NOT patched: the result is not the fork (${problems.slice(0, 3).join("; ")})`, report: r.report, problems };
  writeTree(dir, r.tree, before);
  const done = r.report.filter((x) => x.state === "applied").map((x) => x.name);
  return { ok: true, dir, status: `fork applied (${done.join(", ") || "nothing to do"})`, report: r.report, problems: [] };
}
/** build the fork from a tarball (default: the vendored upstream one) -> { tree, report, ok, problems, tarballSha256 } */
export function buildFromTarball(tgz = upstreamTarball(), { patchDir = PATCH_DIR, manifest = forkManifest() } = {}) {
  const bytes = readFileSync(tgz);
  const r = applySeries(readTgz(bytes), loadSeries(patchDir));
  return { ...r, problems: manifest ? verifyTree(r.tree, manifest) : [], tarballSha256: sha256(bytes) };
}
/** files of upstream's package that Exhumo never carries: the deletions of the series (0004: no source in the kit) */
export function strippedFiles(series = loadSeries()) {
  return series.flatMap((p) => (p.ops || []).filter((o) => o.op === "delete").map((o) => ({ file: o.file, sha256: o.sha256 })));
}
/** upstream's published tarball -> the vendored one: the same files minus strippedFiles() -> { tar, tgz, removed } */
export function stripUpstream(bytes, series = loadSeries()) {
  const t = readTgz(bytes), removed = [];
  for (const s of strippedFiles(series)) {
    const e = t.get(s.file); if (!e) continue;
    if (sha256(e.data) !== s.sha256) throw new Error(`${s.file}: sha256 ${sha256(e.data).slice(0, 16)}, not the file the series deletes`);
    t.delete(s.file); removed.push(s);
  }
  const tar = writeTar(t);
  return { tar, tgz: gzipSync(tar, { level: 9 }), removed };
}
/** upstream's published tarball is the one fork.json "upstream" records (sha256 and npm integrity) */
export function checkOriginalTarball(bytes) {
  const m = forkManifest().upstream, problems = [];
  if (sha256(bytes) !== m.sha256) problems.push(`upstream tarball: sha256 ${sha256(bytes)}, expected ${m.sha256}`);
  if (sha512i(bytes) !== m.integrity) problems.push(`upstream tarball: integrity ${sha512i(bytes)}, expected ${m.integrity}`);
  return problems;
}
/** the vendored tarball is the one recorded in fork.json (sha256, npm integrity, sha256 of the tar inside, no stripped
 *  file left); with { original }: that file is upstream's tarball and stripping it gives exactly the vendored tar */
export function checkUpstreamTarball({ original = null } = {}) {
  const M = forkManifest(), v = M.vendored, b = readFileSync(upstreamTarball());
  if (!v) return checkOriginalTarball(b);
  const problems = [];
  if (sha256(b) !== v.sha256) problems.push(`${v.tarball}: sha256 ${sha256(b)}, expected ${v.sha256}`);
  if (sha512i(b) !== v.integrity) problems.push(`${v.tarball}: integrity ${sha512i(b)}, expected ${v.integrity}`);
  if (sha256(gunzipSync(b)) !== v.tarSha256) problems.push(`${v.tarball}: the tar inside is ${sha256(gunzipSync(b)).slice(0, 16)}, expected ${v.tarSha256.slice(0, 16)}`);
  const t = readTgz(b), left = strippedFiles().filter((s) => t.has(s.file)).map((s) => s.file);
  if (left.length) problems.push(`${v.tarball} still contains ${left.join(", ")}`);
  if (original) {
    const o = readFileSync(original);
    problems.push(...checkOriginalTarball(o));
    if (!problems.length) { const r = stripUpstream(o); if (sha256(r.tar) !== v.tarSha256) problems.push(`stripping ${original} gives the tar ${sha256(r.tar).slice(0, 16)}, not the vendored ${v.tarSha256.slice(0, 16)}`); }
  }
  return problems;
}

// ------------------------------------------------------------------------------------------------ CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = process.argv.slice(2), flag = (f) => { const i = a.indexOf(f); return i < 0 ? null : a.splice(i, 2)[1] ?? true; };
  const say = (s) => process.stderr.write(`exhumo engine: ${s}\n`);
  try {
    if (a[0] === "--strip") {
      const src = a[1]; if (!src) throw new Error("--strip ORIGINAL.tgz (upstream's tarball: " + forkManifest().upstream.registry + ")");
      const o = readFileSync(src), bad = checkOriginalTarball(o);
      if (bad.length) throw new Error(bad.join("; "));
      const r = stripUpstream(o), m = forkManifest();
      const rel = m.vendored?.tarball || m.upstream.tarball.replace(/\.tgz$/, "-stripped.tgz"), out = join(ENGINE_DIR, rel);
      writeFileSync(out, r.tgz); writeFileSync(`${out}.sha256`, `${sha256(r.tgz)}  ${rel.split("/").pop()}\n`);
      const next = { ...m, vendored: { tarball: rel, sha256: sha256(r.tgz), integrity: sha512i(r.tgz), tarSha256: sha256(r.tar), strippedFrom: m.upstream.sha256, removed: r.removed } };
      writeFileSync(join(ENGINE_DIR, "fork.json"), JSON.stringify(next, null, 2) + "\n"); FORK = null;
      say(`vendored tarball written: ${rel} (sha256 ${sha256(r.tgz).slice(0, 16)}, tar ${sha256(r.tar).slice(0, 16)}), without ${r.removed.map((x) => x.file).join(", ")}`);
    } else if (a[0] === "--manifest") {
      const m = forkManifest(), b = readFileSync(upstreamTarball());
      const r = applySeries(readTgz(b));
      if (!r.ok) throw new Error(r.report.map((x) => `${x.name}: ${x.state} ${x.detail}`).join("; "));
      const up = treeHashes(readTgz(b)), files = treeHashes(r.tree);
      // "upstream" (the package as published) is only rewritten when the vendored tarball is upstream's own bytes
      const upstream = m.vendored ? m.upstream : { ...m.upstream, sha256: sha256(b), integrity: sha512i(b) };
      const vendored = m.vendored ? { ...m.vendored, sha256: sha256(b), integrity: sha512i(b), tarSha256: sha256(gunzipSync(b)) } : undefined;
      const removed = [...new Set([...Object.keys(up).filter((f) => !(f in files)), ...strippedFiles().map((x) => x.file)])].sort();
      const next = { ...m, upstream, ...(vendored ? { vendored } : {}),
        series: loadSeries().map((p) => ({ name: p.name, sha256: sha256(Buffer.from(p.text.replace(/\r\n/g, "\n"))) })),
        changed: Object.keys(files).filter((f) => f in up && up[f] !== files[f]), removed, files };
      writeFileSync(join(ENGINE_DIR, "fork.json"), JSON.stringify(next, null, 2) + "\n");
      say(`fork.json written: ${Object.keys(files).length} files, changed ${next.changed.join(", ")}, removed ${next.removed.join(", ")}`);
    } else if (a[0] === "--build") {
      const out = a[1]; if (!out) throw new Error("--build OUT");
      const r = buildFromTarball(flag("--from") || undefined, { patchDir: flag("--patches") || PATCH_DIR });
      for (const x of r.report) say(`${x.name}: ${x.state}${x.detail ? ` (${x.detail})` : ""}`);
      if (!r.ok) process.exit(1);
      writeTree(out, r.tree);
      say(r.problems.length ? `built in ${out}, NOT the fork: ${r.problems.join("; ")}` : `built in ${out}: exactly the fork`);
      process.exit(r.problems.length ? 1 : 0);
    } else if (a[0] === "--check") {
      const original = flag("--original"), dir = a[1] || installedDir(), problems = verifyTree(readTree(dir));
      const tp = existsSync(upstreamTarball()) ? checkUpstreamTarball({ original: original === true ? null : original }) : [];
      for (const p of [...problems, ...tp]) say(p);
      say(problems.length || tp.length ? `NOT the fork: ${dir}` : `fork verified: ${dir} (unkernel ${forkManifest().upstream.version} + ${forkManifest().series.length} patches)`);
      process.exit(problems.length || tp.length ? 1 : 0);
    } else {
      const r = applyInPlace(a[0] || undefined);
      say(`${r.status} (${r.dir})`);
      if (!r.ok && a.includes("--strict")) process.exit(1);
    }
  } catch (e) { say(`error: ${e.message}`); process.exit(a[0]?.startsWith("--") ? 2 : 0); }
}
