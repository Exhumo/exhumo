// exhumo.capsule: the one object a bug travels as (capture -> link -> certificate -> Atlas). Opt-in: loaded by
// exhumo share, exhumo capsule, exhumo certify / check-cert, exhumo atlas build-site and the dashboard; nothing on the
// hunt / replay path loads it, and no seed, hash or published fingerprint depends on it.
//
// A capsule is one run of one image: the image (its layers, a runtime layer of Python / Node.js images included),
// the seed, the program args, the whole schedule (any clock: exhumo-clock-1, explore, faithful, exhumo-park-1,
// --pp, --smp with its rewritten SMP kernel's hash, fork mode), the expected result, the timeline, the explanation,
// other seeds of the same image and schedule (a certificate's failing seeds), and optionally park points of an
// exhumo-park-1 run (snapshots that restore to the same run: instant seeking).
//
// exhumo.capsule/2, one file (<name>.capsule; "exhumo.capsule" inside a share bundle):
//   "EXHCAP02" | u32 LE length of the header | header (JSON, UTF-8) | payload (the blobs, each at its offset)
// or a directory (exhumo share --split, for hosts that want small files): capsule/capsule.json (the same header) +
// one file per blob (blobs[name].file, optionally base64: enc "b64"). Every blob carries its SHA-256.
// exhumo.capsule/1 (capsule.exh, capsule/capsule.json + image.NNN) still loads: openCapsule() gives both versions
// the same view (format docs/capsule.md).
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync, rmSync, mkdtempSync, openSync, readSync, closeSync } from "node:fs";
import { join, dirname, resolve, basename, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { checkView, scheduleOnly, galleryReplay, name as plainName } from "./capsule-guard.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CAPSULE_V1 = "exhumo.capsule/1";
export const CAPSULE_V2 = "exhumo.capsule/2";
export const MAGIC1 = "EXHCAP01", MAGIC2 = "EXHCAP02";
export const BUNDLE_NAME = "exhumo.capsule";
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const rel = (p) => { const r = relative(process.cwd(), p); return r && !r.startsWith("..") && !isAbsolute(r) ? r : p; };
const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
const size = (n) => (n >= 1 << 20 ? `${(n / 2 ** 20).toFixed(2)} MiB` : `${(n / 1024).toFixed(1)} KiB`);

// ---------------------------------------------------------------- canonical JSON and the run id
function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}
/** the schedule parameters that define a run (what replays need; tmo is a real-time limit, not part of it) */
export const runParams = (p) => { const { tmo, ...rest } = p || {}; return rest; };
/**
 * The identity of the run a capsule holds: sha256 over (image, seed, args, schedule, engine build, expected hash).
 * Two capsules of the same run have the same id whatever else they carry (title, timeline, snapshots, created).
 * Certificates and Atlas families refer to capsules by it.
 */
export function runId(h) {
  const v = view(h);
  return `sha256:${sha256(canonical({ image: v.image.sha256, seed: v.run.seed, args: v.run.args || [], params: runParams(v.run.params), engine: v.engine?.wasmSha256 || null, smpKernel: v.engine?.smpKernel || null, hash: v.expected?.hash || null }))}`;
}

// ---------------------------------------------------------------- the container
/** header + blobs (Map name -> Buffer) -> the bytes of one .capsule file */
export function encodeCapsule(header, blobs) {
  const h = JSON.parse(JSON.stringify(header)); let off = 0; const parts = [];
  for (const [name, b] of blobs) { h.blobs[name] = { ...h.blobs[name], offset: off, size: b.length, sha256: h.blobs[name]?.sha256 || sha256(b) }; delete h.blobs[name].file; delete h.blobs[name].enc; off += b.length; parts.push(b); }
  const head = Buffer.from(JSON.stringify(h)); const len = Buffer.alloc(4); len.writeUInt32LE(head.length);
  return Buffer.concat([Buffer.from(MAGIC2), len, head, ...parts]);
}
/** header + blobs -> <dir>/capsule.json + one file per blob; b64: text files (for stores that only take text) */
export function writeCapsuleDir(dir, header, blobs, { b64 = false } = {}) {
  mkdirSync(dir, { recursive: true }); const h = JSON.parse(JSON.stringify(header)); const written = [];
  for (const [name, b] of blobs) {
    const file = b64 ? `${name}.b64.txt` : name; const data = b64 ? Buffer.from(b.toString("base64")) : b;
    writeFileSync(join(dir, file), data); written.push({ file, bytes: data.length });
    h.blobs[name] = { size: b.length, sha256: h.blobs[name]?.sha256 || sha256(b), file, ...(b64 ? { enc: "b64" } : {}) };
  }
  const j = JSON.stringify(h); writeFileSync(join(dir, "capsule.json"), j); written.push({ file: "capsule.json", bytes: j.length });
  return written;
}

/**
 * openCapsule(src) -> { version, header, view, file, dir, blob(name), image(), bytes }. src: a .capsule (v2) or .exh
 * (v1) file, a capsule.json, a directory holding capsule.json, capsule/capsule.json, exhumo.capsule or capsule.exh,
 * or a Buffer. Blobs are checked against their SHA-256 when read.
 */
export function openCapsule(src) {
  let buf = null, jsonFile = null, file = null;
  if (Buffer.isBuffer(src)) buf = src;
  else {
    if (!existsSync(src)) throw new Error(`${src}: no such capsule`);
    if (statSync(src).isDirectory()) {
      const c = [join(src, BUNDLE_NAME), join(src, "capsule.exh"), join(src, "capsule.json"), join(src, "capsule", "capsule.json")].find((p) => existsSync(p));
      if (!c) throw new Error(`${src}: no capsule here (${BUNDLE_NAME}, capsule.exh or capsule/capsule.json)`);
      src = c;
    }
    if (src.endsWith(".json")) jsonFile = src; else { buf = readFileSync(src); file = src; }
  }
  let header, payload = null;
  if (buf) {
    const magic = buf.subarray(0, 8).toString();
    if (magic !== MAGIC1 && magic !== MAGIC2) throw new Error(`${file || "buffer"}: not an Exhumo capsule (no ${MAGIC2} / ${MAGIC1} header)`);
    if (buf.length < 12) throw new Error(`${file || "buffer"}: truncated capsule (no header length)`);
    const n = buf.readUInt32LE(8); if (12 + n > buf.length) throw new Error(`${file || "buffer"}: truncated capsule (the header says ${n} bytes, the file has ${buf.length - 12})`);
    header = JSON.parse(buf.subarray(12, 12 + n).toString()); payload = buf.subarray(12 + n);
  } else header = JSON.parse(readFileSync(jsonFile, "utf8"));
  const dir = jsonFile ? dirname(jsonFile) : null;
  const version = header.format === CAPSULE_V2 ? 2 : header.format === CAPSULE_V1 ? 1 : 0;
  if (!version) throw new Error(`unknown capsule format ${header.format} (this exhumo reads ${CAPSULE_V1} and ${CAPSULE_V2})`);
  const V = checkView(view(header), { payload: payload ? payload.length : null });
  const blob = (name) => {
    const b = Object.hasOwn(V.blobs, name) ? V.blobs[name] : null; if (!b) throw new Error(`the capsule has no blob ${name}`);
    let data;
    if (payload) data = payload.subarray(b.offset, b.offset + b.size);
    else {
      if (!dir) throw new Error("internal: no capsule directory");
      // a plain file next to capsule.json (checkView: a plain name), not a device, a FIFO or something far larger than the blob
      const f = join(dir, plainName(b.file, `blob ${name} file`)); const st = existsSync(f) ? statSync(f) : null;
      if (!st || !st.isFile()) throw new Error(`capsule blob ${name}: ${b.file} is not a file next to capsule.json`);
      if (st.size > (b.enc === "b64" ? Math.ceil(b.size / 3) * 4 + 64 : b.size)) throw new Error(`capsule blob ${name} is damaged (size or SHA-256 differs)`);
      const raw = readFileSync(f); data = b.enc === "b64" ? Buffer.from(raw.toString().trim(), "base64") : raw;
    }
    if (data.length !== b.size || sha256(data) !== b.sha256) throw new Error(`capsule blob ${name} is damaged (size or SHA-256 differs)`);
    return data;
  };
  return { version, header, view: V, file: file ? resolve(file) : jsonFile ? resolve(jsonFile) : null, dir, blob, bytes: buf ? buf.length : null,
    image: (o = {}) => imageOf(V, blob, o), layer: (L, o = {}) => layerOf(L, blob, o) };
}

/** the header of a capsule file without reading its blobs (the dashboard lists capsules this way) -> view or null */
export function readHeader(file) {
  try {
    if (file.endsWith(".json")) { const h = JSON.parse(readFileSync(file, "utf8")); return /^exhumo\.capsule\//.test(h.format) ? checkView(view(h)) : null; }
    const fd = openSync(file, "r");
    try {
      const b = Buffer.alloc(12); if (readSync(fd, b, 0, 12, 0) !== 12) return null;
      const m = b.subarray(0, 8).toString(); if (m !== MAGIC1 && m !== MAGIC2) return null;
      const n = b.readUInt32LE(8); if (n > 256 << 20) return null; const hb = Buffer.alloc(n); if (readSync(fd, hb, 0, n, 12) !== n) return null;
      return checkView(view(JSON.parse(hb.toString())), { payload: statSync(file).size - 12 - n });
    } finally { closeSync(fd); }
  } catch { return null; }
}
/** one view of both versions: { format, run, expected, engine, image: { sha256, size, layers }, blobs, snapshots, ... } */
export function view(h) {
  if (h.format !== CAPSULE_V1) return h;
  // v1: the image as one layer of chunks; the blobs are those chunks (offsets in a .exh, files in capsule/)
  const v = { ...h, blobs: {}, seeds: [], engine: h.engine ? { version: h.engine.version, wasmSha256: h.engine.wasmSha256 } : null };
  const im = h.image || {};
  const names = (im.chunks || []).map((ch, i) => { const n = ch.file && !ch.file.startsWith("image.") ? ch.file : `image.${String(i).padStart(3, "0")}`; v.blobs[n] = { size: ch.size, sha256: ch.sha256, offset: ch.offset, file: ch.file, enc: ch.enc }; return n; });
  v.image = { sha256: im.sha256, size: im.size, encoding: im.encoding, embedded: !!im.embedded, layers: [{ role: "image", offset: 0, size: im.size, sha256: im.sha256, embedded: !!im.embedded, chunks: names }], runtime: null };
  return v;
}
function layerOf(L, blob, { cache = true } = {}) {
  if (L.embedded) return Buffer.concat(L.chunks.map(blob));
  // a runtime layer shared by reference: the exhumo cache keeps built base layers by key (lib/rt/rootfs.mjs)
  if (cache && L.ref?.cacheKey) {
    const dirs = [process.env.EXHUMO_CACHE, join(process.env.HOME || ".", ".exhumo", "cache")].filter(Boolean);
    for (const d of dirs) { const f = join(d, "rootfs", plainName(L.ref.cacheKey, "runtime layer cache key")); if (existsSync(f)) { const b = readFileSync(f); if (sha256(b) === L.sha256) return b; } }
  }
  throw new Error(`the capsule refers to its ${L.role} layer (sha256 ${L.sha256.slice(0, 16)}${L.ref?.oci ? `, ${L.ref.oci}` : ""}) without carrying it, and it is not in the exhumo cache: build any image of that runtime once (exhumo build ... -- <command>), or ask for a capsule made without --no-runtime`);
}
function imageOf(V, blob, o) {
  const im = V.image; if (!im.layers?.length || !im.layers.some((L) => L.embedded || L.ref)) throw new Error("this capsule holds only the image's hash (made with --no-image)");
  const parts = im.layers.map((L) => { const b = layerOf(L, blob, o); if (sha256(b) !== L.sha256) throw new Error(`the capsule's ${L.role} layer does not match its SHA-256`); return b; });
  const img = Buffer.concat(parts);
  if (sha256(img) !== im.sha256) throw new Error("the capsule's image does not match its SHA-256");
  return img;
}

// ---------------------------------------------------------------- building a capsule
/**
 * The image's layers. A runtime image (lib/rt: sidecar <image>.json with base { file, sha, bytes }) is its runtime
 * layer (the pinned Python / Node.js root file system, the same bytes for every project) then its application layer;
 * any other image is one layer. -> { layers: [{ role, offset, size, sha256, bytes, ref }], runtime }
 */
export function imageLayers(imagePath, bytes = readFileSync(imagePath)) {
  let meta = null; const side = String(imagePath).replace(/\.cpio\.gz$/, ".json");
  if (side !== imagePath && existsSync(side)) try { const m = JSON.parse(readFileSync(side, "utf8")); if (m.kind === "runtime-image") meta = m; } catch {}
  const n = meta?.base?.bytes;
  if (meta && n > 0 && n < bytes.length && sha256(bytes.subarray(0, n)).slice(0, 12) === meta.base.sha) {
    const lang = meta.lang, r = meta[lang] || {};
    const runtime = { lang, version: r.version || null, image: r.image || null, runner: r.runner || null, command: meta.command || null, cwd: meta.cwd || null, at: meta.at || null, mem: meta.mem || null };
    return { runtime, layers: [
      { role: "runtime", offset: 0, size: n, sha256: sha256(bytes.subarray(0, n)), bytes: bytes.subarray(0, n), ref: { oci: r.image || null, cacheKey: meta.base.file ? basename(meta.base.file) : null } },
      { role: "app", offset: n, size: bytes.length - n, sha256: sha256(bytes.subarray(n)), bytes: bytes.subarray(n), ref: null },
    ] };
  }
  return { runtime: null, layers: [{ role: "image", offset: 0, size: bytes.length, sha256: sha256(bytes), bytes, ref: null }] };
}

/**
 * buildCapsule2(run, trace, opts) -> { header, blobs (Map) }.
 * run: { title, url, image (path), imageSha256, seed, args, params, expected, replay, source, seeds? [{seed,status,hash,sig}] }
 * trace: { status, hash, sig, reads, vms, chunks, vAt, coarse? } (lib/share-trace.mjs, lib/capsule-park.mjs or an engine run)
 * opts: { explain, image (embed? default true), runtime (embed the runtime layer? default true), chunk, lang, version,
 *         engine: { version, wasmSha256, smpKernel? }, tier, now, snapshots: capsule-park result | null, crash, failure }
 */
export function buildCapsule2(run, trace, o = {}) {
  const bytes = readFileSync(run.image); const chunk = o.chunk ?? 2 << 20;
  const { layers, runtime } = imageLayers(run.image, bytes);
  const blobs = new Map(), blobMeta = {};
  const put = (name, b) => { blobs.set(name, b); blobMeta[name] = { size: b.length, sha256: sha256(b) }; return name; };
  const embedImage = o.image !== false;
  const L = layers.map((x) => {
    const embedded = embedImage && !(x.role === "runtime" && o.runtime === false);
    const out = { role: x.role, offset: x.offset, size: x.size, sha256: x.sha256, embedded, chunks: [] };
    if (x.ref) out.ref = x.ref;
    if (embedded) for (let i = 0, k = 0; i < x.bytes.length; i += chunk, k++) out.chunks.push(put(`${x.role}.${String(k).padStart(3, "0")}`, x.bytes.subarray(i, Math.min(i + chunk, x.bytes.length))));
    return out;
  });
  const p = runParams(run.params);
  let snapshots = null;
  if (o.snapshots?.kept?.length) {
    const S = o.snapshots;
    snapshots = { clock: "exhumo-park-1", every: S.every, zeroFree: S.zeroFree, parks: S.parks, unit: "a park point restores the run's memory, clock and PRNG state at guest clock read n; running it to the end gives the run's hash",
      points: S.kept.map((k) => { const meta = JSON.parse(readFileSync(k.meta, "utf8")); return { k: k.k, n: k.n, V: k.V, outLen: k.outLen, raw: k.raw, digest: k.digest, blob: put(`park.${String(k.k).padStart(4, "0")}`, readFileSync(k.gz)), meta }; }) };
  }
  const now = o.now ?? Date.now(); const tier = o.tier || null;
  const header = {
    format: CAPSULE_V2, created: new Date(now).toISOString(), exhumo: o.version || null, lang: o.lang || undefined,
    ...(tier ? { share: { tier: tier.tier, visibility: tier.visibility, expires: new Date(now + tier.retentionDays * 864e5).toISOString(), branding: tier.branding, sso: tier.sso } } : {}),
    title: run.title, url: run.url || null, source: run.source || { kind: "image" },
    run: { seed: run.seed, args: run.args || [], params: p },
    seeds: (run.seeds || []).filter((s) => s.seed !== run.seed).map((s) => ({ seed: s.seed, status: s.status, hash: s.hash, ...(s.sig ? { sig: s.sig } : {}), ...(s.match ? { match: true } : {}) })),
    expected: { hash: trace.hash, status: trace.status, sig: trace.sig ?? null, failure: o.failure ?? null, reads: trace.reads ?? null, vms: trace.vms ?? null, ...(trace.tests?.length ? { tests: trace.tests } : {}) },
    engine: o.engine || null,
    image: { sha256: run.imageSha256 || sha256(bytes), size: bytes.length, encoding: bytes[0] === 0x1f && bytes[1] === 0x8b ? "cpio+gzip" : "cpio", embedded: L.every((x) => x.embedded), chunkSize: chunk, layers: L, runtime },
    blobs: blobMeta,
    trace: trace.chunks ? { unit: "n = clock reads so far, V = virtual ms; vAt[i] = V at n = i * every", every: 256, vAt: trace.vAt || [0], chunks: trace.chunks, ...(trace.coarse ? { coarse: true } : {}), by: trace.by || null } : null,
    crash: o.crash ?? null,
    explain: o.explain ?? null,
    snapshots,
    browser: o.browser ?? null,
    replay: run.replay || null,
  };
  header.id = runId(header);
  return { header, blobs };
}

// ---------------------------------------------------------------- engine runs (Node: the reference)
/** schedule parameters -> lib/engine.mjs config, as hunt / replay build it */
async function engineCfg(params) { const { engineConfig } = await import("./hunt.mjs"); return engineConfig(runParams(params)); }
/** run seeds of an image with lib/engine.mjs (one fresh process) -> { hdr, recs, end, error } */
export async function engineRun({ initrd, args, params, seeds, tmo = 300000, inline = false, nice = 0 }) {
  const cfg = { ...(await engineCfg(scheduleOnly(params))), initrd, args: args || [], seeds, tmo, save: "none", inline };
  // EXHUMO_TEST_ENGINE: the stand-in engine of the tests (as lib/hunt.mjs)
  const argv = [process.env.EXHUMO_TEST_ENGINE || join(ROOT, "lib", "engine.mjs"), JSON.stringify(cfg)];
  const r = nice ? spawnSync("nice", ["-n", String(nice), process.execPath, ...argv], { encoding: "utf8", maxBuffer: 1 << 28 }) : spawnSync(process.execPath, argv, { encoding: "utf8", maxBuffer: 1 << 28 });
  const lines = (r.stdout || "").split("\n").filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const err = lines.find((l) => l.error);
  return { hdr: lines.find((l) => l.hdr) || null, recs: lines.filter((l) => l.seed !== undefined), end: lines.find((l) => l.end) || null, error: err ? err.error : r.status !== 0 ? `engine exit ${r.status}: ${(r.stderr || "").slice(-600)}` : null };
}
/** the park clock side (lib/capsule-park.mjs, one process) */
export function parkCall(cfg) {
  const r = spawnSync(process.execPath, [join(ROOT, "lib", "capsule-park.mjs"), JSON.stringify(cfg)], { encoding: "utf8", maxBuffer: 1 << 28 });
  const line = (r.stdout || "").trim().split("\n").filter(Boolean).pop();
  let j; try { j = JSON.parse(line); } catch { throw new Error(`capsule: the park run printed no result (exit ${r.status}): ${(r.stderr || "").slice(-600)}`); }
  if (j.error) throw new Error(`capsule: the park run failed: ${j.error}`);
  return j;
}

/** which engine replays these parameters, and where: { kind, browser: null | why not } */
export async function replaySupport(params) {
  const core = await import("../viewer/replay-core.js");
  return { kind: core.engineOf(params), browser: core.browserSupport(params) };
}

/**
 * The run's timeline and result, recorded for a capsule. clock-1, explore/faithful (+ --pp) and --smp boot runs: the
 * viewer's own code in Node (lib/share-trace.mjs), so the browser replays exactly what was recorded. exhumo-park-1:
 * lib/capsule-park.mjs (with park points kept when snapshots > 0). Fork mode: lib/engine.mjs, output only (a coarse
 * timeline: the console, without the moment of each piece).
 * -> trace { status, hash, sig, reads, vms, chunks, vAt, by, coarse?, snapshots?, ms }
 */
export async function recordRun(run, { snapshots = 0, work = null, nice = 0, tmo = 300000 } = {}) {
  const { kind } = await replaySupport(run.params);
  const p = runParams(run.params);
  const t0 = Date.now();
  // --sick: the viewer's code has no sick-CI model; the reference engine records it (output only, below)
  if ((p.mode || "boot") === "boot" && !p.at && !p.sick && ["clock1", "insn", "smp"].includes(kind) && !process.env.EXHUMO_TEST_ENGINE) {
    const { traceRun } = await import("./share.mjs");
    const t = traceRun({ ...run, params: p }, { nice, tmo });
    return { ...t, by: "viewer/replay-core.js (Node)", secs: (Date.now() - t0) / 1000 };
  }
  if (kind === "park" && !process.env.EXHUMO_TEST_ENGINE) {
    const dir = snapshots > 0 ? mkdtempSync(join(work || tmpdir(), "exhumo-park-")) : null;
    const t = parkCall({ initrd: run.image, seed: run.seed, args: run.args, params: p, keep: snapshots, snapdir: dir, tmo });
    if (t.keptRunHash && t.keptRunHash !== t.hash) throw new Error(`capsule: keeping park points changed the run (${t.hash} -> ${t.keptRunHash}); no snapshots`);
    return { ...t, by: "lib/capsule-park.mjs", snapshots: t.kept?.length ? { ...t, dir } : null, secs: (Date.now() - t0) / 1000 };
  }
  // fork mode, or a clock the viewer does not run: the reference engine, output only
  const r = await engineRun({ initrd: run.image, args: run.args, params: p, seeds: [run.seed], inline: true, tmo, nice });
  if (r.error) throw new Error(`capsule: the engine failed: ${r.error}`);
  const x = r.recs[0]; if (!x) throw new Error("capsule: the engine gave no result");
  return { status: x.status, hash: x.hash, sig: x.sig, tests: x.tests, reads: x.reads ?? null, vms: x.vms, chunks: [[0, x.vms, x.out || ""]], vAt: [0], coarse: true, by: "lib/engine.mjs (output only)", secs: (Date.now() - t0) / 1000 };
}

// ---------------------------------------------------------------- inspect / verify / unpack
/** a summary of a capsule (no run) */
export function inspect(c) {
  const v = c.view, p = v.run.params || {};
  const blobs = Object.entries(v.blobs || {}); const total = blobs.reduce((a, [, b]) => a + (b.size || 0), 0);
  return {
    format: v.format, version: c.version, id: c.version === 2 ? v.id || runId(c.header) : runId(c.header), title: v.title, created: v.created, exhumo: v.exhumo || null, source: v.source,
    seed: v.run.seed, args: v.run.args, clock: p.smp ? "exhumo-smp-1" : p.clock || "exhumo-clock-1", mode: p.mode || "boot", at: p.at || null, params: p,
    expected: v.expected, seeds: v.seeds || [], engine: v.engine,
    image: { sha256: v.image.sha256, size: v.image.size, embedded: v.image.embedded, runtime: v.image.runtime || null, layers: (v.image.layers || []).map((L) => ({ role: L.role, size: L.size, sha256: L.sha256, embedded: L.embedded, chunks: L.chunks?.length || 0, ref: L.ref || null })) },
    blobs: blobs.length, blobBytes: total, fileBytes: c.bytes,
    trace: v.trace ? { pieces: v.trace.chunks?.length || 0, coarse: !!v.trace.coarse, by: v.trace.by || null } : null,
    crash: v.crash || null, explained: !!v.explain,
    snapshots: v.snapshots ? { clock: v.snapshots.clock, every: v.snapshots.every, points: v.snapshots.points.map((x) => ({ k: x.k, n: x.n, V: x.V, bytes: v.blobs[x.blob]?.size, raw: x.raw })) } : null,
    browser: v.browser || null, share: v.share || null, replay: v.replay || null,
  };
}
/** the commands that run a capsule from the file at `ref`: verify (and unpack, when the image is in it); a gallery
 *  case: its gallery replay */
export function runItYourself(view, ref) {
  const cq = q(ref || "exhumo.capsule");
  const gr = galleryReplay(view.replay); // the only command a capsule may carry: a gallery case's replay, nothing else
  if (gr) return [gr.replace(/^npx exhumo/, "exhumo")];
  return [`exhumo capsule verify ${cq}   # re-executes the run, checks the hash`, ...(view.image?.embedded === false ? [] : [`exhumo capsule unpack ${cq}   # the image back, with its replay command`])];
}
export function inspectText(s) {
  const p = s.params || {};
  const sched = p.smp ? `exhumo-smp-1 (${p.smp.cpus} vCPUs, q ${p.smp.qmin}..${p.smp.qmax}, nsi ${p.smp.nsi}, nsk ${p.smp.nsk})` : `${s.clock}, chaos ${p.chaos}, jump ${p.jump}${p.pp ? `, --pp p=${p.pp.p},qmax=${p.pp.qmax},jump=${p.pp.jump}` : ""}${p.sick ? `, --sick ${p.sick.profile}` : ""}${p.park ? `, park every ${p.park.every}${p.zeroFree === false ? " (no zeroing)" : ""}` : ""}`;
  return [
    `${s.format}: ${s.title || "(untitled)"}`,
    `  run      seed ${s.seed}, ${sched}, mem ${p.mem} MiB, ${s.mode}${s.at ? ` at ${s.at}` : ""}${p.kenv ? `, kenv ${p.kenv}` : ""}${s.args?.length ? `, args ${s.args.map(q).join(" ")}` : ""}`,
    `  expected ${s.expected?.hash} (${s.expected?.status}${s.expected?.sig ? `, ${s.expected.sig}` : ""})${s.seeds.length ? `; ${s.seeds.length} more seed(s) of this image: ${s.seeds.slice(0, 8).map((x) => `${x.seed} ${x.hash}`).join(", ")}${s.seeds.length > 8 ? ", ..." : ""}` : ""}`,
    `  image    sha256:${s.image.sha256.slice(0, 16)} ${size(s.image.size)}: ${s.image.layers.map((L) => `${L.role} ${size(L.size)}${L.embedded ? "" : L.ref ? " (by reference)" : " (hash only)"}`).join(" + ")}${s.image.runtime ? `; ${s.image.runtime.lang} ${s.image.runtime.version}` : ""}`,
    `  engine   ${s.engine ? `unkernel ${s.engine.version} (wasm ${String(s.engine.wasmSha256).slice(0, 12)})${s.engine.smpKernel ? `, SMP kernel ${s.engine.smpKernel}` : ""}` : "?"}`,
    `  timeline ${s.trace ? `${s.trace.pieces} pieces${s.trace.coarse ? " (output only)" : ""}` : "none"}${s.crash ? `, failure at ${(s.crash.V / 1000).toFixed(3)} s virtual` : ""}; explanation ${s.explained ? "yes" : "no"}`,
    `  snapshots ${s.snapshots ? `${s.snapshots.points.length} park points (every ${s.snapshots.every} reads): ${s.snapshots.points.map((x) => `k${x.k}@n${x.n} ${size(x.bytes)}`).join(", ")}` : "none"}`,
    `  browser  ${s.browser ? (s.browser.replay ? `replays in the browser${s.browser.needs ? ` (${s.browser.needs})` : ""}` : `recording only: ${s.browser.why}`) : "?"}`,
    `  size     ${s.fileBytes ? size(s.fileBytes) : `${size(s.blobBytes)} of blobs`} (${s.blobs} blobs); id ${s.id.slice(0, 19)}`,
    // what to run with this capsule: on the capsule file itself, never on the reporter's image file (not in hand here)
    ...(s.run?.length ? s.run.map((x, i) => `  ${i ? "        " : "run it  "} ${x}`) : []),
  ].join("\n");
}

/** write the capsule's image (and runtime sidecar, park points) next to each other -> { image, files[] } */
export function unpack(c, out, { name = null } = {}) {
  mkdirSync(out, { recursive: true });
  const v = c.view; const img = c.image();
  // file names from the capsule are plain names (checkView); checked again here, where they become paths
  const base = name || plainName(v.source?.case ? `${v.source.case}${v.source.which === "fixed" ? "-fixed" : ""}` : `capsule-${v.image.sha256.slice(0, 12)}`, "image file name");
  const imgFile = join(out, `${base}.cpio.gz`); writeFileSync(imgFile, img); const files = [imgFile];
  const rt = v.image.runtime;
  if (rt) { const side = join(out, `${base}.json`); writeFileSync(side, JSON.stringify({ tool: "exhumo", kind: "runtime-image", lang: rt.lang, command: rt.command, cwd: rt.cwd, at: rt.at, mem: rt.mem, [rt.lang]: { version: rt.version, image: rt.image, runner: rt.runner }, base: { sha: v.image.layers[0].sha256.slice(0, 12), bytes: v.image.layers[0].size }, initrd: imgFile, fromCapsule: true }, null, 1)); files.push(side); }
  if (v.snapshots) for (const pt of v.snapshots.points) { if (!Number.isSafeInteger(pt.k) || pt.k < 0) throw new Error("unsafe capsule: park point number"); const g = join(out, "park", `park-${pt.k}.gz`), m = join(out, "park", `park-${pt.k}.json`); mkdirSync(dirname(g), { recursive: true }); writeFileSync(g, c.blob(pt.blob)); writeFileSync(m, JSON.stringify(pt.meta)); files.push(g, m); }
  const hf = join(out, "capsule.header.json"); writeFileSync(hf, JSON.stringify(c.header, null, 1)); files.push(hf);
  return { image: imgFile, files, base };
}
/** the replay command of the capsule's run with the image at `imagePath` */
export async function replayFor(v, imagePath, seed = v.run.seed, hash = v.expected?.hash) {
  const { replayCommand } = await import("./hunt.mjs");
  return replayCommand(rel(imagePath), seed, { ...runParams(v.run.params), clock: v.run.params.smp ? "exhumo-smp-1" : v.run.params.clock }, v.run.args || [], hash);
}

/**
 * verify(c, opts) -> { verdict: verified | failed | cannot-check, ok, problems[], rows[], ... }. Checks, in order:
 *   1. structure: every blob's SHA-256, every layer's, the image's; the run id;
 *   2. the engine: the unkernel build here is the capsule's (else cannot-check: another build gives other runs);
 *   3. re-execution with lib/engine.mjs (the reference, any clock): the capsule's seed (and with --all its other
 *      seeds) must give the recorded status and output hash; an SMP run's rewritten kernel must be the recorded one;
 *   4. park points (exhumo-park-1 with snapshots): each restores and runs to the end with the run's hash;
 *   5. --trace: the viewer's code (Node) gives the hash and the timeline the capsule recorded.
 */
export async function verify(c, { all = false, snapshots = true, trace = false, work = null, nice = 0, say = () => {} } = {}) {
  const v = c.view, problems = [], rows = [], notes = [];
  const t0 = Date.now();
  // 1
  for (const name of Object.keys(v.blobs || {})) { try { c.blob(name); } catch (e) { problems.push(e.message); } }
  let img = null;
  try { img = c.image(); } catch (e) { problems.push(e.message); }
  if (c.version === 2 && v.id && v.id !== runId(c.header)) problems.push(`run id: the capsule says ${v.id.slice(0, 19)}, its content gives ${runId(c.header).slice(0, 19)}`);
  const base = { id: runId(c.header), format: v.format, seed: v.run.seed, expected: v.expected?.hash };
  if (problems.length || !img) return { verdict: problems.length ? "failed" : "cannot-check", ok: false, problems, rows, ...base, reason: img ? null : "no image in the capsule" };
  // 2
  const { checkUnkernel } = await import("./unkernel-pin.mjs");
  const pin = checkUnkernel();
  if (v.engine?.wasmSha256 && pin.wasmSha256 !== v.engine.wasmSha256) return { verdict: "cannot-check", ok: false, problems, rows, ...base, reason: `this exhumo runs unkernel.wasm ${pin.wasmSha256.slice(0, 16)}, the capsule was made with ${String(v.engine.wasmSha256).slice(0, 16)} (unkernel ${v.engine.version}): install that build to re-execute it` };
  if (!pin.jitDet) return { verdict: "cannot-check", ok: false, problems, rows, ...base, reason: "unkernel's guest JIT is not patched for determinism here (node lib/patch-unkernel.mjs)" };
  const W = mkdtempSync(join(work || tmpdir(), "exhumo-capsule-"));
  try {
    const imgFile = join(W, "image.cpio.gz"); writeFileSync(imgFile, img);
    const p = runParams(v.run.params);
    // 3
    const want = [{ seed: v.run.seed, status: v.expected.status, hash: v.expected.hash }, ...(all ? v.seeds || [] : [])];
    say(`capsule: re-running seed${want.length > 1 ? "s" : ""} ${want.map((x) => x.seed).join(",")} with lib/engine.mjs (${p.smp ? "exhumo-smp-1" : p.clock})`);
    const t1 = Date.now();
    const r = await engineRun({ initrd: imgFile, args: v.run.args, params: p, seeds: want.map((x) => x.seed), nice });
    const engineSecs = (Date.now() - t1) / 1000;
    if (r.error) problems.push(`engine: ${String(r.error).split("\n")[0]}`);
    if (p.smp && v.engine?.smpKernel && r.hdr?.smpKernel && r.hdr.smpKernel !== v.engine.smpKernel) problems.push(`SMP kernel: rewritten here ${r.hdr.smpKernel}, the capsule's ${v.engine.smpKernel}`);
    for (const w of want) {
      const g = r.recs.find((x) => x.seed === w.seed && !x.rep);
      const ok = !!g && g.hash === w.hash && (!w.status || g.status === w.status);
      rows.push({ seed: w.seed, want: { status: w.status, hash: w.hash }, got: g ? { status: g.status, hash: g.hash, secs: g.secs } : null, ok, by: "lib/engine.mjs" });
      if (!ok) problems.push(`seed ${w.seed}: the capsule says ${w.status} ${w.hash}, the engine gives ${g ? `${g.status} ${g.hash}` : "no result"}`);
    }
    // 4
    const seeks = [];
    if (snapshots && v.snapshots?.points?.length) {
      for (const pt of v.snapshots.points) {
        if (!Number.isSafeInteger(pt.k) || pt.k < 0) throw new Error("unsafe capsule: park point number");
        const g = join(W, `park-${pt.k}.gz`), m = join(W, `park-${pt.k}.json`); writeFileSync(g, c.blob(pt.blob)); writeFileSync(m, JSON.stringify(pt.meta));
        const t2 = Date.now(); const x = parkCall({ initrd: imgFile, seed: v.run.seed, args: v.run.args, params: p, from: { gz: g, meta: m } });
        const ok = x.hash === v.expected.hash;
        seeks.push({ k: pt.k, fromRead: pt.n, hash: x.hash, ok, ms: Date.now() - t2, runMs: x.ms });
        if (!ok) problems.push(`park point ${pt.k} (read ${pt.n}): restored and run to the end gives ${x.hash}, the run's hash is ${v.expected.hash}`);
      }
      say(`capsule: ${seeks.filter((s) => s.ok).length}/${seeks.length} park points restore to the run's hash`);
    }
    // 5
    let tr = null;
    if (trace && v.trace && !v.trace.coarse) {
      const { traceRun } = await import("./share.mjs");
      const t = traceRun({ image: imgFile, seed: v.run.seed, args: v.run.args, params: p }, { nice });
      const same = t.chunks.map((x) => x[2]).join("") === v.trace.chunks.map((x) => x[2]).join("") && JSON.stringify(t.chunks.map((x) => [x[0], x[1]])) === JSON.stringify(v.trace.chunks.map((x) => [x[0], x[1]]));
      tr = { hash: t.hash, sameHash: t.hash === v.expected.hash, sameTimeline: same, ms: t.ms };
      if (!tr.sameHash) problems.push(`the viewer's code gives ${t.hash}, the capsule says ${v.expected.hash}`);
      else if (!same) problems.push("the viewer's code gives the hash but another timeline");
    } else if (trace) notes.push(v.trace?.coarse ? "the timeline is output only (fork mode): not compared" : "no timeline in the capsule");
    return { verdict: problems.length ? "failed" : "verified", ok: !problems.length, problems, notes, rows, seeks, trace: tr, engineSecs, secs: (Date.now() - t0) / 1000, ...base };
  } finally { rmSync(W, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- exhumo capsule
const USAGE = `exhumo capsule inspect <capsule> [--json]
exhumo capsule verify <capsule> [--all] [--trace] [--no-snapshots] [--work-dir d]
exhumo capsule unpack <capsule> [-o dir]
exhumo capsule pack <run dir | gallery case | image --seed S> [-o file.capsule] [--snapshots K] [--no-runtime] [--explain dir] -- [args]
  <capsule>: a .capsule file (exhumo.capsule/2), a capsule.exh (/1), a capsule.json, or a share directory`;
export async function cmdCapsule({ pos, opt: o, rest }) {
  const say = (s) => { if (!o.json && !o.quiet) process.stderr.write(s + "\n"); };
  const sub = pos[0];
  if (!sub || sub === "help") return { code: sub ? 0 : 64, result: { usage: USAGE }, text: USAGE };
  if (sub === "pack") {
    const { packCapsule } = await import("./share.mjs");
    return packCapsule(pos[1], o, rest || []);
  }
  if (!pos[1]) throw new Error(`capsule ${sub} needs a capsule\n${USAGE}`);
  const c = openCapsule(pos[1]);
  if (sub === "inspect") { const s = inspect(c); s.run = runItYourself(c.view, rel(pos[1] ? resolve(pos[1]) : "exhumo.capsule")); return { code: 0, result: s, text: inspectText(s) }; }
  if (sub === "unpack") {
    const out = resolve(o.out || o.o || ".");
    const u = unpack(c, out, { name: o.name || null });
    const cmd = await replayFor(c.view, u.image);
    return { code: 0, result: { ...u, sha256: c.view.image.sha256, seed: c.view.run.seed, hash: c.view.expected?.hash, replay: cmd }, text: [`image ${rel(u.image)} (sha256 ${c.view.image.sha256.slice(0, 12)}, checked)${u.files.length > 2 ? `; ${u.files.length - 2} more file(s): ${u.files.slice(1, -1).map(rel).join(", ")}` : ""}`, `replay: ${cmd}`].join("\n") };
  }
  if (sub === "verify") {
    const r = await verify(c, { all: !!o.all, snapshots: o["no-snapshots"] === undefined && o.snapshots !== "false", trace: !!o.trace, work: o["work-dir"] ? resolve(o["work-dir"]) : null, nice: o.nice ? +o.nice : 0, say });
    const text = [
      r.verdict === "verified" ? `VERIFIED: ${c.view.format} ${r.id.slice(0, 19)}: seed ${r.seed} gives ${r.expected} again` : r.verdict === "failed" ? `FAILED: ${r.problems.join("; ")}` : `CANNOT CHECK HERE: ${r.reason}`,
      ...r.rows.map((x) => `  seed ${x.seed}: ${x.got ? `${x.got.status} ${x.got.hash}` : "no result"} ${x.ok ? "==" : "!="} ${x.want.status || ""} ${x.want.hash} (${x.by})`),
      ...(r.seeks || []).map((s) => `  park point ${s.k} (read ${s.fromRead}): restored, run to the end: ${s.hash} ${s.ok ? "==" : "!="} ${r.expected} (${(s.ms / 1000).toFixed(1)} s)`),
      ...(r.trace ? [`  viewer code (Node): ${r.trace.hash}, timeline ${r.trace.sameTimeline ? "identical" : "DIFFERENT"}`] : []),
      ...(r.notes || []).map((n) => `  note: ${n}`),
    ].join("\n");
    return { code: r.verdict === "verified" ? 0 : r.verdict === "failed" ? 1 : 2, result: r, text };
  }
  throw new Error(`unknown capsule sub-command ${sub}\n${USAGE}`);
}
export const CAPSULE_BOOL = ["all", "trace", "no-snapshots", "no-runtime", "no-image", "split", "b64", "fixed"];
