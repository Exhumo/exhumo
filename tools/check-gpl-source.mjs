#!/usr/bin/env node
// check-gpl-source.mjs: wherever Exhumo's engine wasm ships, its GPL corresponding source (or the notices that point to
// it) must ship too. Scans a distribution (directory, npm tarball, viewer bundle) for every copy of the GPL engine
// binaries (by content, also gzipped or base64: renaming does not hide one) and checks what travels with each copy.
// Policy and channels: docs/licensing.md. This is an engineering gate, not a legal opinion.
//
//   node tools/check-gpl-source.mjs [--channel npm|viewer|selfhosted|repo] [--release] [--no-history] [--json] TARGET...
//   node tools/check-gpl-source.mjs --tree . --channel npm-prepack      (npm prepack: the bundled engine + engine/gpl)
// TARGET: a directory, a .tgz/.tar.gz (e.g. npm pack output) or a .tar. Exit 1 if any copy lacks what must go with it.
//   every channel     GPL text (LICENSE) and engine notices (GPL-SOURCE.md, SOURCE-DOWNLOAD.txt, SOURCES.md,
//                     corresponding-source.sha256) beside the copy or in an enclosing directory (or its engine/gpl/),
//                     naming the same binary (sha256) and the same source archive (sha256) as engine/fork.json;
//                     no GL/Vulkan renderer wasm (their source is not in the kit), no SMP-rewritten kernel module
//   selfhosted        the corresponding-source archive itself (sha256 as recorded), anywhere in the distribution
//   --release         SOURCE-DOWNLOAD.txt is complete: no [PLACEHOLDER] left, the archive's sha256, and an https URL of
//                     the archive (the release asset that is published next to the release; docs/licensing.md)
//   repo              TARGET is a git checkout: also every blob of its history (git rev-list --objects --all), since
//                     publishing the repository publishes its history: a renderer or SMP module in any commit fails
//                     (--no-history: the files of the snapshot only, e.g. a fresh repository made from it)
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { join, relative, sep, dirname, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readTgz, readTar } from "../engine/tar.mjs";
import { forkManifest, ENGINE_DIR } from "../engine/apply.mjs";

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const NOTICES = ["GPL-SOURCE.md", "SOURCE-DOWNLOAD.txt", "SOURCES.md", "corresponding-source.sha256"];
const SOURCE_TAR = "unkernel-0.3.0-261129-61519ce-corresponding-source.tar";
const kitSourceSha = () => readFileSync(join(ENGINE_DIR, "gpl", "corresponding-source.sha256"), "utf8").trim().split(/\s+/)[0];

// GPL binaries we know by hash: the engine (source in the kit) and the renderers dropped by patch 0004 (no source)
function knownBinaries() {
  const m = forkManifest();
  const dropped = {};
  for (const l of readFileSync(join(ENGINE_DIR, "patches", "0004-drop-gl-renderers.edits"), "utf8").split("\n")) { const x = l.match(/^delete (\S+) ([0-9a-f]{64})/); if (x) dropped[x[2]] = basename(x[1]); }
  return { engine: { [m.wasmSha256]: "unkernel.wasm" }, dropped, smp: m.smp?.moduleSha256 ? { [m.smp.moduleSha256]: "SMP-rewritten kernel" } : {} };
}

/** a tree: Map(rel -> Buffer) from a directory, a tarball, or a list of subpaths of a directory */
export function loadTree(target, only = null) {
  const out = new Map();
  if (/\.(tgz|tar\.gz)$/.test(target)) { for (const [k, v] of readTgz(readFileSync(target))) out.set(k, v.data); return out; }
  if (/\.tar$/.test(target)) { for (const [k, v] of readTar(readFileSync(target))) out.set(k, v.data); return out; }
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) { if (e.name !== ".git") walk(p); } else if (e.isFile()) out.set(relative(target, p).split(sep).join("/"), p);
  } };
  for (const s of only || ["."]) { const p = join(target, s); if (existsSync(p)) statSync(p).isDirectory() ? walk(p) : out.set(s, p); }
  return out;
}

const bytesOf = (v) => (Buffer.isBuffer(v) ? v : readFileSync(v));
const sizeOf = (v) => (Buffer.isBuffer(v) ? v.length : statSync(v).size);
/** decoded variants of a file that could be a wasm: raw, gunzip, base64 -> gunzip */
function variants(name, b) {
  const out = [b];
  if (b[0] === 0x1f && b[1] === 0x8b) { try { out.push(gunzipSync(b)); } catch {} }
  if (/\.(b64|txt)$/.test(name) && b.length > 1000 && /^[A-Za-z0-9+/=\s]+$/.test(b.subarray(0, 200).toString("latin1"))) { try { const d = Buffer.from(b.toString("latin1"), "base64"); out.push(d); if (d[0] === 0x1f && d[1] === 0x8b) out.push(gunzipSync(d)); } catch {} }
  return out;
}

const isGplText = (b) => { const t = b.toString("utf8"); return /GNU GENERAL PUBLIC LICENSE/.test(t) && /Version 2/.test(t); };

/** `known`: extra hashes by kind ({ dropped: { sha256: name } }), for tests */
export function checkTree(tree, { channel = "npm", release = false, label = "", known = null } = {}) {
  const K = knownBinaries(), m = forkManifest(), srcSha = kitSourceSha();
  if (known) for (const k of Object.keys(known)) Object.assign(K[k], known[k]);
  const carriers = [], problems = [], notes = [];
  const hashes = new Map(); // rel -> sha256 of raw bytes (for the source tar lookup)
  for (const [rel, v] of tree) {
    if (sizeOf(v) < 64 || sizeOf(v) > 512 << 20) continue;
    const isCand = /\.(wasm|gz|b64|txt|tgz|tar|bin)$/.test(rel) || /unkernel|virgl|naga/i.test(rel);
    if (!isCand && channel !== "selfhosted") continue;
    const b = bytesOf(v);
    if (rel.endsWith(".tar") || channel === "selfhosted") hashes.set(rel, sha256(b));
    // a tarball inside the distribution (e.g. the vendored upstream package in the git repository): look inside
    // (a copy inside it may rely on the GPL text inside the same package: its LICENSE at the package root)
    if (/\.(tgz|tar\.gz)$/.test(rel)) { try { const inner = readTgz(b); const innerGpl = inner.has("LICENSE") && isGplText(inner.get("LICENSE").data); for (const [r2, e] of inner) { const h = sha256(e.data); if (K.engine[h] || K.dropped[h] || K.smp[h]) carriers.push({ rel: `${rel}!/${r2}`, sha: h, kind: K.engine[h] ? "engine" : K.smp[h] ? "smp" : "dropped", nested: true, innerGpl: innerGpl ? "LICENSE" : null }); } } catch {} continue; }
    for (const d of variants(rel, b)) { const h = sha256(d); if (K.engine[h] || K.dropped[h] || K.smp[h]) { carriers.push({ rel, sha: h, kind: K.engine[h] ? "engine" : K.smp[h] ? "smp" : "dropped" }); break; } }
    // a wasm that claims to be unkernel but is no build we hold the source for
    if (!carriers.some((c) => c.rel === rel) && b[0] === 0 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d && b.includes("unkernel.initrd")) carriers.push({ rel, sha: sha256(b), kind: "unknown" });
  }
  const has = (p) => tree.has(p);
  const read = (p) => bytesOf(tree.get(p)).toString("utf8");
  for (const c of carriers) {
    const where = c.rel.split("!/")[0];
    if (c.kind === "dropped") { problems.push(`${c.rel}: a GL/Vulkan renderer (GPL-2.0-or-later) whose corresponding source is not in the kit: do not ship it (engine/patches/0004)`); continue; }
    if (c.kind === "smp") { problems.push(`${c.rel}: the SMP-rewritten kernel module (made at run time by engine/smp/wasmrw.mjs): no channel ships it until the licensing questions on the rewriter are answered (docs/licensing.md, Q1)`); continue; }
    if (c.kind === "unknown") { problems.push(`${c.rel}: an unkernel kernel wasm (sha256 ${c.sha.slice(0, 16)}) that is not the build engine/gpl/ holds the source for`); continue; }
    // the notices: beside the copy, in an enclosing directory, or in an enclosing directory's engine/gpl/
    const dirs = []; let d = c.nested ? dirname(where) : dirname(c.rel);
    for (;;) { dirs.push(d === "." ? "" : d); if (d === "." || d === "" || d === "/") break; d = dirname(d); }
    const at = (dir, f) => (dir ? `${dir}/${f}` : f);
    const nd = dirs.flatMap((x) => [x, at(x, "engine/gpl")]).find((x) => NOTICES.every((f) => has(at(x, f))));
    const lic = (c.innerGpl ? `${where}!/${c.innerGpl}` : null) || dirs.flatMap((x) => [at(x, "LICENSE"), at(x, "engine/gpl/LICENSE")]).find((p) => has(p) && isGplText(bytesOf(tree.get(p))));
    const why = [];
    if (!lic) why.push("no GPL-2.0 text (LICENSE) beside it or above it");
    if (nd === undefined) why.push(`no source notices (${NOTICES.join(", ")}) beside it or above it`);
    else {
      if (!read(at(nd, "GPL-SOURCE.md")).includes(c.sha)) why.push(`${at(nd, "GPL-SOURCE.md")} does not name this binary (sha256 ${c.sha.slice(0, 16)})`);
      if (!read(at(nd, "SOURCES.md")).includes(c.sha)) why.push(`${at(nd, "SOURCES.md")} is not the source list of this binary`);
      if (read(at(nd, "corresponding-source.sha256")).trim().split(/\s+/)[0] !== srcSha) why.push(`${at(nd, "corresponding-source.sha256")} names another source archive than engine/gpl/`);
      if (release) { const dl = read(at(nd, "SOURCE-DOWNLOAD.txt"));
        if (/\[[A-Z][A-Z0-9 ,]+\]/.test(dl)) why.push(`${at(nd, "SOURCE-DOWNLOAD.txt")} is still a template (fill in the [FIELDS])`);
        if (!dl.includes(srcSha)) why.push(`${at(nd, "SOURCE-DOWNLOAD.txt")} does not name the source archive's sha256 (${srcSha.slice(0, 16)}...)`);
        if (!new RegExp(`https://\\S+/${SOURCE_TAR.replace(/\./g, "\\.")}(?:\\s|$)`).test(dl)) why.push(`${at(nd, "SOURCE-DOWNLOAD.txt")} gives no https download URL of ${SOURCE_TAR}`); }
    }
    if (channel === "selfhosted") {
      const tarRel = [...hashes].find(([, h]) => h === srcSha)?.[0];
      if (!tarRel) why.push(`self-hosted/offline distribution without the corresponding-source archive (${SOURCE_TAR}, sha256 ${srcSha.slice(0, 16)}...)`);
      else notes.push(`${c.rel}: source archive ${tarRel}`);
    }
    if (why.length) problems.push(`${c.rel}: ${why.join("; ")}`); else notes.push(`${c.rel}: ok (notices in ${nd || "."}/, GPL text ${lic})`);
  }
  return { label, channel, release, carriers: carriers.map((c) => ({ path: c.rel, kind: c.kind, sha256: c.sha })), ok: !problems.length, problems, notes };
}

/** repo channel: every blob of a git checkout's history that is (or holds) a renderer, an SMP module or an unknown
 *  kernel build -> problems [{ path, kind, commits }] (the files of HEAD are checked by checkTree) */
export function checkHistory(dir) {
  const git = (args, input) => spawnSync("git", ["-C", dir, ...args], { input, maxBuffer: 1 << 30 });
  const rl = git(["rev-list", "--objects", "--all"]);
  if (rl.status !== 0) return { ok: true, scanned: 0, problems: [], note: "not a git checkout: no history" };
  const objs = rl.stdout.toString("utf8").split("\n").map((l) => { const i = l.indexOf(" "); return i < 0 ? null : { id: l.slice(0, i), path: l.slice(i + 1) }; })
    .filter((o) => o && (/\.(wasm|gz|b64|tgz|tar|bin)$/.test(o.path) || /unkernel|virgl|naga/i.test(o.path)));
  const sizes = git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], objs.map((o) => o.id).join("\n") + "\n").stdout.toString("utf8").split("\n");
  const K = knownBinaries(), problems = []; let scanned = 0;
  objs.forEach((o, i) => {
    const [, type, size] = (sizes[i] || "").split(" ");
    if (type !== "blob" || +size < 64 || +size > 512 << 20) return;
    const b = git(["cat-file", "blob", o.id]).stdout; scanned++;
    const hit = (h, name) => { const kind = K.dropped[h] ? "renderer" : K.smp[h] ? "SMP-rewritten module" : null; if (kind) problems.push({ path: name, blob: o.id, kind, name: K.dropped[h] || K.smp[h] }); };
    if (/\.(tgz|tar\.gz)$/.test(o.path)) { try { for (const [r2, e] of readTgz(b)) hit(sha256(e.data), `${o.path}!/${r2}`); } catch {} return; }
    for (const d of variants(o.path, b)) hit(sha256(d), o.path);
  });
  for (const p of problems) { const c = git(["log", "--all", "--format=%h", "--find-object=" + p.blob]); p.commits = c.stdout.toString("utf8").trim().split("\n").filter(Boolean); }
  return { ok: !problems.length, scanned, problems };
}

// ------------------------------------------------------------------------------------------------ CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = process.argv.slice(2);
  const opt = (f, v) => { const i = a.indexOf(f); if (i < 0) return null; const r = v ? a[i + 1] : true; a.splice(i, v ? 2 : 1); return r; };
  const channel = opt("--channel", 1) || "npm", release = !!opt("--release"), json = !!opt("--json"), tree = opt("--tree", 1), noHistory = !!opt("--no-history");
  const results = [];
  if (tree) {
    // npm prepack: what the package will carry of the engine = the bundled fork + engine/gpl (the notices)
    const t = loadTree(resolve(tree), ["node_modules/unkernel", "engine/gpl"]);
    results.push(checkTree(t, { channel: "npm", release, label: `${tree} (npm package: bundled engine)` }));
  }
  for (const target of a) {
    const r = checkTree(loadTree(resolve(target)), { channel, release, label: target });
    if (channel === "repo" && !noHistory && existsSync(join(resolve(target), ".git"))) {
      const h = checkHistory(resolve(target));
      r.history = { scanned: h.scanned, problems: h.problems };
      for (const p of h.problems) r.problems.push(`git history: ${p.path} (blob ${p.blob.slice(0, 12)}, commits ${p.commits.join(" ")}) is the ${p.kind} ${p.name}: publishing this repository with its history distributes it (rewrite the history or publish a fresh repository from the snapshot: docs/licensing.md)`);
      if (!h.problems.length) r.notes.push(`git history: ${h.scanned} candidate blobs, no renderer or SMP module`);
      r.ok = !r.problems.length;
    }
    results.push(r);
  }
  if (!results.length) { console.error("usage: check-gpl-source.mjs [--channel npm|viewer|selfhosted|repo] [--release] [--json] TARGET... | --tree DIR"); process.exit(2); }
  if (json) console.log(JSON.stringify(results, null, 2));
  else for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.label} [${r.channel}${r.release ? ", release" : ""}]: ${r.carriers.length ? `${r.carriers.length} GPL binary copies` : "no GPL engine binary"}`);
    for (const n of r.notes) console.log(`  ok   ${n}`);
    for (const p of r.problems) console.log(`  FAIL ${p}`);
  }
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
