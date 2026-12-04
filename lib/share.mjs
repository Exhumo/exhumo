// exhumo share: a bug report as a folder to host or attach ("clickable bug" once hosted). Opt-in; nothing else in exhumo loads this module.
//
//   exhumo share <run dir | gallery case | image> [--seed S] [--explain <explain dir>] [-o dir] [--split] [--no-image]
//                [--no-runtime] [--snapshots K] [--title T] [--url URL] [--lang en|fr] [--no-viewer] [--chunk MiB]
//                [--capsule-format 1] -- [<program args>, for an image]
//
// It writes a CAPSULE (exhumo.capsule/2, lib/capsule.mjs: one file, exhumo.capsule; with --split capsule/capsule.json
// + one file per blob) and, unless --no-viewer, the static VIEWER next to it (index.html + viewer/*.js + lib/ (the
// clocks the browser runs) + the pinned engine). Opened in a browser, the viewer boots the engine, replays the
// capsule's seed, checks that the output hash equals the reporter's ("verified: same execution as the reporter"), and
// shows the console on a timeline with the crash and the explanation. Host the directory on any static server (GitHub
// Pages, an artifact store, a bucket); it loads nothing from anywhere else.
//
// Any run can be shared: exhumo-clock-1, explore, faithful, --pp, --smp and exhumo-park-1 runs, fork mode (--at), Go
// and Python / Node.js runtime images. The browser replays boot-mode exhumo-clock-1, explore/faithful (with or without
// --pp) and --smp runs; the others show the reporter's recording, and `exhumo capsule verify` replays them in Node.
// Before writing anything, share records the run (with viewer/replay-core.js, the code the browser runs, wherever the
// browser can replay it) and refuses if its hash is not the run's hash. --capsule-format 1 writes the exhumo.capsule/1 layout
// of exhumo 0.4.0-dev.2 (exhumo-clock-1 boot-mode runs only). Format: docs/capsule.md, docs/share.md.
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, readdirSync, copyFileSync, rmSync } from "node:fs";
import { join, resolve, dirname, basename, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { galleryReplay } from "./capsule-guard.mjs";
import { copyEngineNotices } from "../engine/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CAPSULE_FORMAT = "exhumo.capsule/1";
export const EXH_MAGIC = "EXHCAP01"; // capsule.exh: magic (8 bytes), u32 LE header length, header JSON, payload
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
const rel = (p) => { const r = relative(process.cwd(), p); return r && !r.startsWith("..") && !isAbsolute(r) ? r : p; };
/** flags of this command that take no value (lib/args.mjs keeps its own list for the other commands) */
export const SHARE_BOOL = ["exh", "no-image", "no-viewer", "fixed", "b64", "private", "split", "no-runtime"];
export const shareArgv = (argv) => { const dd = argv.indexOf("--"); const head = dd < 0 ? argv : argv.slice(0, dd); return [...head.map((a) => (SHARE_BOOL.includes(a.slice(2)) && a.startsWith("--") ? `${a}=true` : a)), ...(dd < 0 ? [] : argv.slice(dd))]; };
const truthy = (v) => v === true || v === "true" || v === "1";

// ---------------------------------------------------------------- what is shared: one seed of one image
/**
 * -> { title, url, image (path), imageSha256, seed, args, params, expected: { hash, status, sig }, replay, source }
 * src: a run directory (hunt, replay or flaky package dir with run.json), a gallery case (grpc-go-6854), or an image.
 */
export async function resolveRun(src, o = {}, rest = []) {
  const { engineParams, readResults, replayCommand, canonClock, CMD } = await import("./hunt.mjs");
  if (!src) throw new Error("share needs a run: a hunt or replay directory, a gallery case (exhumo gallery list), or an image with --seed");
  const isDir = existsSync(src) && statSync(src).isDirectory();
  // a capsule (any version): its run, with its image written back under .exhumo/capsules/ (checked)
  if ((!isDir && existsSync(src) && /\.(capsule|exh)$/.test(src)) || (isDir && !existsSync(join(src, "run.json")) && ["exhumo.capsule", "capsule.exh", "capsule.json", "capsule/capsule.json"].some((f) => existsSync(join(src, f))))) {
    const { openCapsule, runParams } = await import("./capsule.mjs");
    const c = openCapsule(src); const v = c.view;
    const dir = resolve(".exhumo", "capsules"); mkdirSync(dir, { recursive: true });
    const image = join(dir, `${v.image.sha256.slice(0, 16)}.cpio.gz`);
    if (!existsSync(image) || sha256(readFileSync(image)) !== v.image.sha256) writeFileSync(image, c.image());
    const params = engineParams({ ...runParams(v.run.params), ...(v.run.params.smp ? { smp: v.run.params.smp } : {}) });
    return { title: o.title || v.title, url: v.url || null, image, imageSha256: v.image.sha256, seed: v.run.seed, args: v.run.args || [], params, expected: { hash: v.expected.hash, status: v.expected.status, sig: v.expected.sig ?? null },
      source: v.source?.kind === "gallery" ? v.source : { kind: "capsule", from: v.source?.kind || null }, seeds: v.seeds || [], explain: v.explain || null, replay: replayCommand(basename(image), v.run.seed, params, v.run.args || [], v.expected.hash) };
  }
  if (!existsSync(src)) {
    const G = await import("./gallery.mjs");
    const refs = G.loadRefs(); const c = G.findCase(refs, src);
    if (!c) throw new Error(`${src}: no such file, directory or gallery case`);
    const which = truthy(o.fixed) ? "fixed" : "buggy"; const e = c[which];
    const img = G.locateImage(e, o);
    if (!img.path) throw new Error(`${e.file} not found (looked in ${G.imageDirs(o).join(", ")})`);
    if (!img.ok) throw new Error(`${img.path}: SHA-256 ${img.sha256}, but the gallery image is ${e.sha256}`);
    const P = refs.engine.params;
    const params = engineParams({ clock: canonClock(P.clock ?? refs.engine.model), chaos: P.chaos, jump: P.jump, step: P.step, jitter: P.jitter, mem: P.mem });
    return { title: o.title || `${c.issue}: ${c.crash.replace(/`/g, "")}${which === "fixed" ? ` (fixed release ${c.fixedRelease})` : ""}`, url: c.url, image: img.path, imageSha256: e.sha256,
      seed: e.seed, args: c.args, params, expected: { hash: e.hash, status: e.status, sig: e.sig }, source: { kind: "gallery", case: c.case, which },
      replay: `${CMD} gallery replay ${c.case}${which === "fixed" ? " --fixed" : ""}` };
  }
  if (isDir) {
    const runFile = join(src, "run.json");
    if (!existsSync(runFile)) throw new Error(`${src} has no run.json (pass a hunt, replay or flaky package directory)`);
    const m = JSON.parse(readFileSync(runFile, "utf8"));
    const recs = ["replay.jsonl", "results.jsonl"].filter((f) => existsSync(join(src, f))).flatMap((f) => readResults(join(src, f))).filter((r) => !r.rep);
    let r;
    if (o.seed !== undefined) { r = recs.find((x) => x.seed === +o.seed); if (!r) throw new Error(`${src}: no result for seed ${o.seed}`); }
    else { r = recs.find((x) => x.match) || recs.find((x) => x.status !== "ok"); if (!r) throw new Error(`${src}: no failing seed (pass --seed S to share a passing run)`); }
    const params = engineParams({ ...m.params });
    const image = resolve(src, m.initrd);
    if (!existsSync(image)) throw new Error(`${m.initrd}: the run's image is not there any more`);
    const tests = r.tests?.length ? r.tests.join(", ") : null;
    return { title: o.title || (r.sig ? `${r.sig}${tests ? ` in ${tests}` : ""}` : tests ? `${tests} fails` : `${basename(m.initrd)} seed ${r.seed}`), url: o.issue || null, image, imageSha256: sha256(readFileSync(image)),
      seed: r.seed, args: m.args, params, expected: { hash: r.hash, status: r.status, sig: r.sig ?? null }, source: { kind: "run" },
      // the image by its file name: the capsule carries it (exhumo share unpack writes it back)
      replay: replayCommand(basename(image), r.seed, params, m.args, r.hash) };
  }
  if (o.seed === undefined) throw new Error("share <image> needs --seed S (and the program args after --)");
  const params = engineParams(o);
  const image = resolve(src);
  return { title: o.title || `${basename(src)} seed ${o.seed}`, url: o.issue || null, image, imageSha256: sha256(readFileSync(image)), seed: +o.seed, args: rest, params,
    expected: o.expect ? { hash: o.expect, status: null, sig: null } : null, source: { kind: "image" }, replay: replayCommand(basename(image), +o.seed, params, rest, o.expect || null) };
}

/** --capsule-format 1 (exhumo.capsule/1): exhumo-clock-1 boot-mode runs only, as in exhumo 0.4.0-dev.2 */
export function shareableV1(p) {
  if (p.smp) return `--smp runs (${p.clock}) need exhumo.capsule/2 (drop --capsule-format 1)`;
  if (p.pp) return "--pp runs need exhumo.capsule/2 (drop --capsule-format 1)";
  if (p.sick) return "--sick runs need exhumo.capsule/2 (drop --capsule-format 1)";
  if (p.clock !== "exhumo-clock-1") return `exhumo.capsule/1 holds exhumo-clock-1 runs only (this run uses ${p.clock}; drop --capsule-format 1)`;
  if (p.mode !== "boot") return "exhumo.capsule/1 holds boot-mode runs only (this run forks from a snapshot: --at; drop --capsule-format 1)";
  return null;
}
/** null when the browser viewer replays runs of these parameters, else why it shows the recording only */
export function shareable(p) {
  const k = p.smp ? "smp" : p.clock === "exhumo-park-1" ? "park" : p.clock === "exhumo-clock-1" || !p.clock ? "clock1" : ["explore", "faithful"].includes(p.clock) ? "insn" : "unknown";
  if (k === "unknown") return `the browser does not replay the clock ${p.clock}`;
  if (k === "park") return "exhumo-park-1 runs replay in Node only for now (exhumo capsule verify); the browser shows the recording";
  if (p.sick) return "--sick runs replay in Node only for now (exhumo capsule verify); the browser shows the recording";
  if ((p.mode || "boot") !== "boot" || p.at) return `fork-mode runs (--at ${p.at}) replay in Node only for now (exhumo capsule verify); the browser shows the recording`;
  return null;
}

// ---------------------------------------------------------------- the Node run of the viewer's code
/** run lib/share-trace.mjs (a fresh process, as the engine) -> { status, hash, sig, reads, vms, chunks, ms } */
export function traceRun(run, { stopAt = null, tmo = 300000, nice = 0 } = {}) {
  const cfg = { initrd: run.image, seed: run.seed, args: run.args, params: run.params, stopAt, tmo };
  const node = process.execPath;
  const argv = [join(ROOT, "lib", "share-trace.mjs"), JSON.stringify(cfg)];
  const r = nice ? spawnSync("nice", ["-n", String(nice), node, ...argv], { encoding: "utf8", maxBuffer: 1 << 28 }) : spawnSync(node, argv, { encoding: "utf8", maxBuffer: 1 << 28 });
  const line = (r.stdout || "").trim().split("\n").filter(Boolean).pop();
  let j; try { j = JSON.parse(line); } catch { throw new Error(`share: the trace run printed no result (exit ${r.status}): ${(r.stderr || "").slice(-800)}`); }
  if (j.error) throw new Error(`share: the trace run failed: ${j.error}`);
  return j;
}

// ---------------------------------------------------------------- explanation (agent format, as JSON)
/** an explain output dir -> the explanation block of the capsule, or null */
export async function loadExplain(dir) {
  if (!dir) return null;
  const f = ["report.json", "explain.json"].map((n) => join(dir, n)).find((p) => existsSync(p));
  if (!f) throw new Error(`${dir}: no report.json (run exhumo explain ... -o ${dir} first)`);
  return explainBlock(JSON.parse(readFileSync(f, "utf8")));
}
/** explain result document -> { format, text, sections, rootCause, preemptions: [{ n, where, goroutine, why }] } */
export async function explainBlock(doc) {
  const { agentReport, parseAgentReport, rootCause } = await import("./agent.mjs");
  const text = agentReport("explain", { exitCode: 0, ...doc }, { cwd: process.cwd(), nonce: "000000000000" });
  const parsed = parseAgentReport(text);
  const one = (x) => (typeof x === "string" ? x.replace(/\s+/g, " ").slice(0, 300) : null);
  const ess = (doc.essential || []).map((e) => ({
    n: e.read ?? e.n ?? null, thread: e.comm ? `${e.comm} tid ${e.tid}` : null, why: one(e.why),
    victim: e.race?.victim ? { who: e.race.victim.who, where: one(e.race.victim.where), how: e.race.victim.how } : null,
    passes: /^ok\b/.test(String(e.passSig || e.passStatus || "")),
    without: e.passSig && !/^ok\b/.test(e.passSig) ? one(String(e.passSig).split("|").slice(1).join("|") || e.passSig) : null,
  }));
  // the same attribution as the agent format (recomputed: a report from an older version may carry an older one)
  let rc = null; try { rc = (doc.essential || doc.dataRace ? rootCause(doc, { cwd: process.cwd() }) : null) || doc.rootCause || null; } catch { rc = doc.rootCause || null; }
  const side = (x) => (x ? { who: x.who ?? null, fn: x.short || x.fn || null, file: x.file ?? null, line: x.line ?? null, module: x.module ?? null } : null);
  const dr = rc?.kind === "data-race";
  const o0 = dr ? (rc.other ? { ...rc.other, who: rc.other.goroutine != null ? String(rc.other.goroutine) : null } : null) : rc?.other || (rc?.others?.[0] ? { ...rc.others[0], who: [].concat(rc.others[0].who || []).join(", ") || null } : null);
  const at = rc ? rc.location || rc.candidates?.[0] || null : null;
  const race = rc ? { kind: rc.kind ?? null, how: rc.how ?? null, crash: at ? side({ ...at, who: dr ? (rc.access?.goroutine != null ? String(rc.access.goroutine) : null) : rc.who }) : null, callers: (rc.callers || []).slice(0, 2).map(side), other: side(o0), crashStack: rc.crashStack || [], otherOrder: rc.otherOrderStack || [], jump: rc.jump ?? null,
    uncertain: !!rc.uncertain, candidates: (rc.candidates || []).slice(0, 4).map(side) } : null;
  return { format: "exhumo-agent/1", text, sections: parsed.sections, evidence: parsed.evidence, rootCause: parsed.sections["ROOT CAUSE"] || null, verdict: parsed.sections.VERDICT || null, race, jumps: { before: doc.jumpsBefore ?? null, after: doc.jumpsAfter ?? null, fixed: doc.fixed ?? null, runs: doc.runs ?? null }, preemptions: ess };
}
/** the newest explain dir of this seed and image under .exhumo/ (source.json written by exhumo explain), or null */
export function findExplain(run, base = ".exhumo") {
  if (!existsSync(base)) return null;
  const c = [];
  for (const d of readdirSync(base)) {
    const s = join(base, d, "source.json");
    if (!d.startsWith("explain-") || !existsSync(s)) continue;
    try { const j = JSON.parse(readFileSync(s, "utf8")); if (j.seed === run.seed && j.hash === run.expected?.hash && existsSync(join(base, d, "report.json"))) c.push({ d: join(base, d), t: j.created }); } catch {}
  }
  return c.sort((a, b) => String(b.t).localeCompare(String(a.t)))[0]?.d ?? null;
}

// ---------------------------------------------------------------- share tiers (flags/config only; no billing here)
// free: public capsules, 30-day retention, size cap, "made with Exhumo" footer, recording + live replay + re-execution
// team: private capsules, 1-year retention, bigger cap, no footer, SSO-gated hosting, embedded snapshots (when the
//       run's clock allows faithful ones). Picked by --tier, else $EXHUMO_SHARE_TIER, else ~/.exhumo/share.json.
export const TIERS = {
  free: { tier: "free", visibility: "public", retentionDays: 30, maxMiB: 32, branding: true, snapshots: false, sso: false },
  team: { tier: "team", visibility: "private", retentionDays: 365, maxMiB: 512, branding: false, snapshots: true, sso: true },
};
export function shareTier(o = {}, env = process.env) {
  let name = o.tier || env.EXHUMO_SHARE_TIER;
  if (!name) { try { const home = env.EXHUMO_HOME || join(env.HOME || ".", ".exhumo"); name = JSON.parse(readFileSync(join(home, "share.json"), "utf8")).tier; } catch {} }
  name = name || "free";
  const t = TIERS[name]; if (!t) throw new Error(`--tier must be ${Object.keys(TIERS).join(" or ")} (not ${name})`);
  const days = o.retention !== undefined ? +o.retention : t.retentionDays;
  if (!(days > 0) || days > t.retentionDays) throw new Error(`--retention: 1 to ${t.retentionDays} days on the ${t.tier} tier`);
  const visibility = o.private !== undefined || o.visibility === "private" ? "private" : o.visibility || t.visibility;
  if (visibility === "private" && t.visibility !== "private") throw new Error("private capsules need the team tier (--tier team)");
  return { ...t, retentionDays: days, visibility };
}

// ---------------------------------------------------------------- capsule
/** the crash marker: the output piece that holds the failure signature (else the last piece before KA_DONE) */
/** the line that says what failed: the panic/fatal signature, else the first Go test assertion or --- FAIL line */
export function failureLine(text, sig) {
  if (sig) return sig;
  const L = text.split(/\r?\n/);
  const a = L.find((l) => /^\s+\S+_test\.go:\d+: /.test(l)); if (a) return a.trim().slice(0, 200);
  const f = L.find((l) => /^\s*--- FAIL: /.test(l)); return f ? f.trim().slice(0, 200) : null;
}
export function crashMarker(chunks, sig) {
  const body = chunks.filter((c) => !/KA_DONE/.test(c[2]));
  const Vend = body.length ? body[body.length - 1][1] : null; // the end of the failure's output (its whole stack)
  let acc = "";
  if (sig) for (const [n, V, t] of chunks) { acc += t; if (acc.includes(sig)) return { n, V, Vend, line: sig }; }
  const last = body[body.length - 1];
  return last ? { n: last[0], V: last[1], Vend, line: null } : null;
}

/** -> { capsule (JSON), files: [{ name, bytes }] }: the image split into chunks of `chunk` bytes */
export function buildCapsule(run, trace, { explain = null, image = true, chunk = 2 << 20, lang = null, version = null, unkernel = null, tier = TIERS.free, now = Date.now() } = {}) {
  const bytes = readFileSync(run.image);
  const files = [];
  const img = { sha256: run.imageSha256, size: bytes.length, encoding: bytes[0] === 0x1f && bytes[1] === 0x8b ? "cpio+gzip" : "cpio", embedded: !!image };
  if (image) {
    img.chunkSize = chunk; img.chunks = [];
    for (let i = 0, k = 0; i < bytes.length; i += chunk, k++) {
      const b = bytes.subarray(i, Math.min(i + chunk, bytes.length)); const name = `image.${String(k).padStart(3, "0")}`;
      img.chunks.push({ file: name, size: b.length, sha256: sha256(b) }); files.push({ name, bytes: b });
    }
  }
  const p = run.params;
  const capsule = {
    format: CAPSULE_FORMAT, created: new Date(now).toISOString(),
    share: { tier: tier.tier, visibility: tier.visibility, expires: new Date(now + tier.retentionDays * 864e5).toISOString(), branding: tier.branding, sso: tier.sso }, exhumo: version, lang: lang || undefined,
    title: run.title, url: run.url || null, source: run.source.kind === "gallery" ? { kind: "gallery", case: run.source.case, which: run.source.which } : { kind: run.source.kind },
    run: { seed: run.seed, args: run.args, params: { mode: p.mode, clock: p.clock, chaos: p.chaos, jump: p.jump, step: p.step, jitter: p.jitter, mem: p.mem, kenv: p.kenv || "" } },
    expected: { hash: trace.hash, status: trace.status, sig: trace.sig, failure: failureLine(trace.chunks.map((c) => c[2]).join(""), trace.sig), reads: trace.reads, vms: trace.vms },
    engine: unkernel,
    image: img,
    trace: { unit: "n = clock reads so far, V = virtual ms; vAt[i] = V at n = i * every", every: 256, vAt: trace.vAt, chunks: trace.chunks },
    crash: trace.status === "ok" ? null : crashMarker(trace.chunks, trace.sig || failureLine(trace.chunks.map((c) => c[2]).join(""), null)),
    explain,
    // snapshots of exhumo-clock-1 runs are not part of the run: taking one moves the schedule (the run with snapshots
    // is another deterministic run), so the viewer seeks by re-execution (the same seed, cut at a clock read)
    snapshots: null,
    replay: run.replay,
  };
  return { capsule, files };
}

/** capsule.exh: one file. EXHCAP01, u32 LE length of the header JSON, the header (capsule.json, each chunk with its
 *  offset in the payload), the payload (the chunks in order). */
export function packExh(capsule, files) {
  const c = JSON.parse(JSON.stringify(capsule)); let off = 0;
  if (c.image.chunks) for (const ch of c.image.chunks) { ch.offset = off; off += ch.size; delete ch.file; }
  const head = Buffer.from(JSON.stringify(c)); const len = Buffer.alloc(4); len.writeUInt32LE(head.length);
  return Buffer.concat([Buffer.from(EXH_MAGIC), len, head, ...files.map((f) => f.bytes)]);
}
export function unpackExh(buf) {
  if (buf.subarray(0, 8).toString() !== EXH_MAGIC) throw new Error("not an Exhumo capsule (.exh)");
  const n = buf.readUInt32LE(8); const capsule = JSON.parse(buf.subarray(12, 12 + n).toString()); const base = 12 + n;
  const parts = (capsule.image.chunks || []).map((ch) => buf.subarray(base + ch.offset, base + ch.offset + ch.size));
  return { capsule, image: parts.length ? Buffer.concat(parts) : null };
}

// ---------------------------------------------------------------- viewer bundle
const VIEWER_FILES = ["index.html", "viewer.js", "worker.js", "replay-core.js", "smp-web.js", "coi-sw.js"];
// the clocks the browser runs, from the package itself, at the same relative place (viewer/../lib/, and the SMP
// rewriter and its thunks at viewer/../engine/smp/): the same files
const LIB_FILES = ["lib/clock2.mjs", "lib/pp.mjs", "lib/syscost.mjs", "lib/smp/core.mjs", "engine/smp/thunks.mjs", "engine/smp/wasmrw.mjs"];
/** copy the viewer and the pinned engine into out/ (engine: web build + gzipped kernel, with its licences) */
export function writeViewer(out, { b64 = false } = {}) {
  const { unkernelDir } = awaitPin();
  const U = unkernelDir();
  const vd = join(ROOT, "viewer");
  mkdirSync(join(out, "viewer"), { recursive: true });
  for (const f of VIEWER_FILES) copyFileSync(join(vd, f), f === "index.html" ? join(out, "index.html") : f === "coi-sw.js" ? join(out, f) : join(out, "viewer", f));
  for (const f of LIB_FILES) { mkdirSync(dirname(join(out, f)), { recursive: true }); copyFileSync(join(ROOT, f), join(out, f)); }
  const ve = join(out, "viewer", "unkernel"); mkdirSync(join(ve, "_chunks"), { recursive: true });
  copyFileSync(join(U, "dist", "web.mjs"), join(ve, "web.mjs"));
  for (const f of ["core.mjs", "client.mjs", "vk-host.mjs", "vk-shader.mjs", "rolldown-runtime.mjs"]) if (existsSync(join(U, "dist", "_chunks", f))) copyFileSync(join(U, "dist", "_chunks", f), join(ve, "_chunks", f));
  copyEngineNotices(ve); // the engine's licences and its GPL source notices go wherever unkernel.wasm goes (docs/licensing.md)
  const wasm = readFileSync(join(U, "dist", "unkernel.wasm"));
  const gz = gzipSync(wasm, { level: 9 });
  const kfile = b64 ? "unkernel.wasm.gz.b64.txt" : "unkernel.wasm.gz";
  writeFileSync(join(ve, kfile), b64 ? gz.toString("base64") : gz);
  return { kernel: { file: `viewer/unkernel/${kfile}`, enc: b64 ? "b64" : null, gzip: true, size: wasm.length, sha256: sha256(wasm), gzSize: gz.length } };
}
let PIN = null;
/** load the unkernel pin for writeViewer() outside exhumo share (the Atlas site's replay viewer) */
export async function VIEWER_PIN() { PIN ??= await import("./unkernel-pin.mjs"); PIN.assertPinned(); return PIN; }
function awaitPin() { if (!PIN) throw new Error("internal: pin not loaded"); return PIN; }

// ---------------------------------------------------------------- link preview (Open Graph card) and snippets
const xml = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
function wrapWords(t, n, max) { const out = []; let cur = ""; for (const w of String(t).split(/\s+/)) { if ((cur + " " + w).trim().length > n && cur) { out.push(cur); cur = w; } else cur = (cur + " " + w).trim(); } if (cur) out.push(cur); return out.length > max ? [...out.slice(0, max - 1), out.slice(max - 1).join(" ").slice(0, n - 1) + "\u2026"] : out; }
/** preview.svg (1200x630): the title, the failure, the run's timeline with the crash mark, the fingerprint */
export function previewSvg(c, lang = "en") {
  const fr = lang === "fr";
  const L = wrapWords(c.title, 34, 2), end = c.expected.vms || 1, cx = c.crash ? 80 + (1040 * c.crash.V) / end : 1120;
  const ticks = []; const seen = new Set();
  for (const [, V, t] of c.trace.chunks) { if (!/\S/.test(t)) continue; const x = Math.round(80 + (1040 * V) / end); if (seen.has(x >> 2)) continue; seen.add(x >> 2); ticks.push(`<rect x="${x}" y="448" width="2" height="28" fill="#5A6170"/>`); }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630">
<rect width="1200" height="630" fill="#fff"/>
<g transform="translate(80 56) scale(1.25)"><g fill="#10131A"><rect x="2" y="2" width="28" height="4" rx="1.4"/><rect x="2" y="10" width="8" height="4" rx="1.4"/><rect x="22" y="10" width="8" height="4" rx="1.4"/><rect x="2" y="18" width="6" height="4" rx="1.4"/><rect x="24" y="18" width="6" height="4" rx="1.4"/></g><rect x="2" y="26" width="28" height="4" rx="1.4" fill="#0B4F8A"/><circle cx="16" cy="16" r="5" fill="#C1121F"/></g>
<text x="134" y="92" font-family="Literata, Georgia, serif" font-weight="700" font-size="36" fill="#10131A">exhumo</text>
<text x="1120" y="92" text-anchor="end" font-family="Literata, Georgia, serif" font-size="26" fill="#4B5262">${fr ? "Rapport de bug cliquable" : "Clickable bug report"}</text>
${L.map((l, i) => `<text x="80" y="${206 + i * 64}" font-family="Literata, Georgia, serif" font-weight="600" font-size="56" fill="#10131A">${xml(l)}</text>`).join("\n")}
<text x="80" y="${206 + L.length * 64 + 8}" font-family="Geist Mono, Menlo, monospace" font-size="28" fill="#C1121F">${xml((c.expected.failure || c.expected.sig || c.expected.status || "").slice(0, 60))}</text>
<rect x="40" y="404" width="1120" height="110" rx="18" fill="#0F1217"/>
<rect x="80" y="460" width="1040" height="5" rx="2.5" fill="#2F3541"/>
${ticks.join("")}
<circle cx="${cx.toFixed(1)}" cy="462" r="15" fill="#C1121F" stroke="#FF7A80" stroke-width="3"/>
<text x="80" y="440" font-family="Literata, Georgia, serif" font-size="22" fill="#A9B0BD">0 s</text>
<text x="1120" y="440" text-anchor="end" font-family="Literata, Georgia, serif" font-size="22" fill="#FF7A80">${fr ? "plantage" : "crash"} ${(c.crash ? c.crash.V / 1000 : end / 1000).toFixed(2)} s</text>
<text x="80" y="572" font-family="Literata, Georgia, serif" font-size="28" fill="#0B4F8A">${fr ? "Regardez-le planter dans votre navigateur, vérifié octet pour octet" : "Watch it crash in your browser, verified bit for bit"}</text>
<text x="1120" y="572" text-anchor="end" font-family="Geist Mono, Menlo, monospace" font-size="24" fill="#4B5262">${xml(c.expected.hash)}</text>
</svg>`;
}
/** preview.png from preview.svg with a headless Chrome, when one is installed ($EXHUMO_CHROME, else on the PATH) */
export function previewPng(svgPath, pngPath, env = process.env) {
  const cands = [env.EXHUMO_CHROME, "google-chrome", "chromium", "chromium-browser", "chrome"].filter(Boolean);
  for (const exe of cands) {
    const r = spawnSync(exe, ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--window-size=1200,630", `--screenshot=${pngPath}`, "file://" + resolve(svgPath)], { encoding: "utf8", timeout: 60000 });
    if (r.status === 0 && existsSync(pngPath)) return exe;
  }
  return null;
}

/** the text to paste into a GitHub issue */
export function issueSnippet(c, url, { png = false, capsuleRef = "exhumo.capsule", dir = "exhumo-share" } = {}) {
  const link = url ? url.replace(/\/?$/, "/") : null;
  const short = c.image.sha256.slice(0, 12);
  // what the recipient runs: a gallery case replays from its published image; anything else from the capsule alone
  const own = galleryReplay(c.replay) ? [c.replay.replace(/^npx exhumo/, "exhumo")]
    : [...(link && !capsuleRef.includes("/") ? [`curl -LO ${link}${capsuleRef}`] : []), `exhumo capsule verify ${capsuleRef}   # re-executes the run, checks the hash`, `exhumo capsule unpack ${capsuleRef}   # the image back, with its replay command`];
  return [
    ...(png && link ? [`[![${c.title.replace(/[[\]]/g, "")}](${link}preview.png)](${link})`, ""] : []),
    link ? `**Clickable bug report** (Exhumo capsule): **[watch this crash happen in your browser](${link})**`
      : `**Bug report with a replayable capsule** (Exhumo): the folder \`${dir}\` holds the capsule (\`${capsuleRef}\`) and a viewer that replays this run in the browser.`,
    "",
    link ? `The link replays the exact run below in the browser (Chrome or Edge 137+, nothing to install) and checks that it is the same execution, bit for bit.`
      : `Attach the folder (or the capsule file), or host it (GitHub Pages, a bucket) for a link. To try it locally: \`cd ${dir} && python3 -m http.server\`, then open http://localhost:8000/.`,
    "",
    `| | |`, `|---|---|`,
    `| failure | \`${(c.expected.failure || c.expected.sig || c.expected.status || "").replace(/`/g, "'").replace(/\|/g, "\\|")}\` |`,
    `| seed | ${c.run.seed} (${schedLabel(c.run.params)}) |`,
    `| output hash | \`${c.expected.hash}\` |`,
    `| image | sha256:\`${short}\`${c.image.embedded ? "" : " (not in the capsule)"}${c.image.runtime ? ` (${c.image.runtime.lang} ${c.image.runtime.version})` : ""} |`,
    ...(c.explain?.rootCause ? [`| root cause | ${c.explain.rootCause.replace(/\|/g, "\\|")} |`] : []),
    "",
    "Run it yourself (Node.js 24 and exhumo):",
    "```sh",
    ...own,
    "```",
  ].join("\n");
}

/** the schedule in a few words: the clock and what selects the run */
export const schedLabel = (p) => (p.smp ? `exhumo-smp-1, ${p.smp.cpus} vCPUs, q ${p.smp.qmin}..${p.smp.qmax}` : `${p.clock}, chaos ${p.chaos}, jump ${p.jump}${p.pp ? `, --pp p=${p.pp.p},qmax=${p.pp.qmax}` : ""}${p.sick ? `, --sick ${p.sick.profile}` : ""}${p.park ? `, park every ${p.park.every}` : ""}${p.at ? `, fork at ${p.at}` : ""}`);
/** one line for chat (Slack unfurls the link with the preview card) and Jira wiki markup */
export function chatSnippet(c, url) { const link = url ? url.replace(/\/?$/, "/") : null; return link ? `${c.title}: watch it crash in your browser, verified bit for bit (seed ${c.run.seed}, hash ${c.expected.hash}) ${link}` : `${c.title}: a replayable capsule (seed ${c.run.seed}, hash ${c.expected.hash}) is attached; exhumo capsule verify re-runs it bit for bit`; }
export function jiraSnippet(c, url) { const link = url ? url.replace(/\/?$/, "/") : null; return [link ? `*Clickable bug report:* [Watch this crash happen in your browser|${link}]` : `*Bug report with a replayable capsule* (attached; exhumo capsule verify re-runs it bit for bit)`, `||failure|{{${(c.expected.failure || c.expected.sig || c.expected.status || "").replace(/[{}|]/g, "")}}}|`, `||seed|${c.run.seed} (${schedLabel(c.run.params)})|`, `||output hash|{{${c.expected.hash}}}|`, `{code:bash}${galleryReplay(c.replay) || "exhumo capsule verify <capsule file>"}{code}`].join("\n"); }

// ---------------------------------------------------------------- the command
/** exhumo share unpack <capsule (any version) | capsule dir | capsule.json> [-o image file]: the image back, checked */
export async function unpackCapsule(src, outFile) {
  const { openCapsule } = await import("./capsule.mjs");
  const c = openCapsule(src);
  let image;
  try { image = c.image(); } catch (e) { throw new Error(/hash only|--no-image/.test(e.message) ? "this capsule holds only the image's hash (shared with --no-image)" : e.message); }
  writeFileSync(outFile, image);
  return c.view;
}

/**
 * The capsule of one run, recorded: -> { run, trace, header, blobs, secs }. Shared by exhumo share, exhumo capsule
 * pack, exhumo certify (its buggy and fixed capsules) and the quarantine lane (through exhumo share).
 * opts: o (CLI options: seed, fixed, title, explain, chunk, lang, no-image, no-runtime, snapshots, nice, tier, url),
 *       { run (already resolved), seeds (other seeds of the same image and schedule), tier, say }
 */
export async function captureCapsule(src, o = {}, rest = [], { run = null, seeds = null, tier = null, say = () => {}, explain: ex0 = undefined } = {}) {
  const C = await import("./capsule.mjs");
  PIN ??= await import("./unkernel-pin.mjs");
  const pin = PIN.assertPinned();
  run ??= await resolveRun(src, o, rest);
  const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  const sup = await C.replaySupport(run.params);
  say(`capsule: recording seed ${run.seed} (${schedLabel(run.params)}) ${sup.browser ? "with the reference engine (the browser shows the recording: " + sup.browser + ")" : "with the viewer's code (Node), to check its hash and record the timeline"}`);
  const t0 = Date.now();
  const trace = await C.recordRun(run, { snapshots: o.snapshots !== undefined ? +o.snapshots : 0, nice: o.nice ? +o.nice : 0 });
  const secs = (Date.now() - t0) / 1000;
  if (run.expected?.hash && trace.hash !== run.expected.hash) return { mismatch: true, run, trace, secs };
  // a run given as image + seed has no recorded hash: the reference engine must agree with the recording
  if (!run.expected?.hash && sup.kind !== "park" && !trace.coarse) {
    const r = await C.engineRun({ initrd: run.image, args: run.args, params: run.params, seeds: [run.seed] });
    const g = r.recs[0]; if (!g || g.hash !== trace.hash) return { mismatch: true, run, trace: { ...trace, engineHash: g?.hash ?? null }, secs };
  }
  let explain = null;
  if (ex0 !== undefined) explain = ex0;
  else if (run.explain && !o.explain) explain = run.explain; // a capsule shared again keeps its explanation
  else { const exDir = o.explain || (run.source.kind !== "gallery" ? findExplain({ ...run, expected: { hash: trace.hash } }) : null); if (exDir) { explain = await loadExplain(exDir); say(`capsule: explanation from ${rel(exDir)}`); } }
  const chunk = Math.round(+(o.chunk ?? 2) * 2 ** 20);
  if (!(chunk >= 65536)) throw new Error("--chunk must be at least 0.0625 (MiB)");
  const text = trace.chunks.map((c) => c[2]).join("");
  const failure = failureLine(text, trace.sig);
  const crash = trace.status === "ok" || trace.coarse ? null : crashMarker(trace.chunks, trace.sig || failureLine(text, null));
  const p = run.params;
  const smpKernel = p.smp ? trace.smpKernel || null : null;
  const browser = sup.browser ? { replay: false, why: sup.browser } : { replay: true, ...(p.smp ? { needs: "a cross-origin isolated page (COOP/COEP; the bundle's service worker sets them)" } : {}) };
  const built = C.buildCapsule2({ ...run, seeds: seeds || run.seeds || [] }, trace, { explain, image: !truthy(o["no-image"]), runtime: !truthy(o["no-runtime"]), chunk, lang: o.lang, version,
    engine: { version: pin.version, wasmSha256: pin.wasmSha256, ...(smpKernel ? { smpKernel } : {}), clock: p.smp ? "exhumo-smp-1" : p.clock }, tier, failure, crash, browser, snapshots: trace.snapshots || null });
  if (trace.snapshots?.dir) rmSync(trace.snapshots.dir, { recursive: true, force: true });
  return { run, trace, ...built, secs };
}
const mismatchText = (m) => `share: the ${m.trace.engineHash !== undefined ? "reference engine gives " + m.trace.engineHash + " and the recording " + m.trace.hash : `recording gives hash ${m.trace.hash}, the run has ${m.run.expected.hash}`}: not shared (the capsule would not hold the same execution)`;

/** exhumo capsule pack: the capsule alone, one file (or --split dir) */
export async function packCapsule(src, o, rest) {
  const say = (s) => { if (!o.json && !o.quiet) process.stderr.write(s + "\n"); };
  const cap = await captureCapsule(src, o, rest, { say, tier: o.tier ? shareTier(o) : null });
  if (cap.mismatch) return { code: 2, result: { ok: false, hash: cap.trace.hash, expected: cap.run.expected?.hash ?? null, engineHash: cap.trace.engineHash ?? null }, text: mismatchText(cap) };
  const { encodeCapsule, writeCapsuleDir, inspect, openCapsule, inspectText } = await import("./capsule.mjs");
  const slug = String(o.name || (cap.run.source.case ? `${cap.run.source.case}${cap.run.source.which === "fixed" ? "-fixed" : ""}` : `seed-${cap.run.seed}-${cap.header.expected.hash}`)).replace(/[^\w.-]+/g, "-");
  let file;
  if (truthy(o.split)) { file = resolve(o.out || o.o || join(".exhumo", "capsules", slug)); writeCapsuleDir(file, cap.header, cap.blobs, { b64: truthy(o.b64) }); file = join(file, "capsule.json"); }
  else { file = resolve(o.out || o.o || join(".exhumo", "capsules", `${slug}.capsule`)); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, encodeCapsule(cap.header, cap.blobs)); }
  const s = inspect(openCapsule(file));
  return { code: 0, result: { ok: true, file, ...s, recordSeconds: +cap.secs.toFixed(2) }, text: `${rel(file)}\n${inspectText(s)}` };
}

export async function cmdShare({ pos, opt: o, rest }) {
  if (pos[0] === "unpack") {
    if (!pos[1]) throw new Error("share unpack needs a capsule (.capsule or .exh file, or capsule directory)");
    const out0 = resolve(o.out || "capsule-image.cpio.gz");
    const c = await unpackCapsule(pos[1], out0);
    // the replay command is rebuilt from the run's checked fields, never copied from the capsule (a stranger's text)
    const cmd = await (await import("./capsule.mjs")).replayFor(c, out0);
    return { code: 0, result: { image: out0, sha256: c.image.sha256, seed: c.run.seed, hash: c.expected.hash, replay: cmd }, text: `image ${rel(out0)} (sha256 ${c.image.sha256.slice(0, 12)}, checked)${cmd && /replay /.test(cmd) ? `\nreplay: ${cmd}` : ""}` };
  }
  PIN = await import("./unkernel-pin.mjs");
  const pin = PIN.assertPinned();
  const say = (s) => { if (!o.json && !o.quiet) process.stderr.write(s + "\n"); };
  const run = await resolveRun(pos[0], o, rest);
  const v1 = String(o["capsule-format"] ?? "") === "1";
  if (v1) { const why = shareableV1(run.params); if (why) throw new Error(`share: ${why}`); }
  const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  const tier = shareTier(o);
  const t0 = Date.now();
  let capsule, files = null, cap = null, trace, secs;
  if (v1) {
    say(`share: replaying seed ${run.seed} with the viewer's code (Node) to check its hash and record the timeline`);
    trace = traceRun(run, { nice: o.nice ? +o.nice : 0 }); secs = (Date.now() - t0) / 1000;
    if (run.expected?.hash && trace.hash !== run.expected.hash)
      return { code: 2, result: { ok: false, hash: trace.hash, expected: run.expected.hash }, text: `share: the viewer's code gives hash ${trace.hash}, the run has ${run.expected.hash}: not shared (the browser would not show the same execution)` };
    let explain = null;
    const exDir = o.explain || (run.source.kind !== "gallery" ? findExplain({ ...run, expected: { hash: trace.hash } }) : null);
    if (exDir) { explain = await loadExplain(exDir); say(`share: explanation from ${rel(exDir)}`); }
    const chunk = Math.round(+(o.chunk ?? 2) * 2 ** 20);
    if (!(chunk >= 65536)) throw new Error("--chunk must be at least 0.0625 (MiB)");
    ({ capsule, files } = buildCapsule(run, trace, { explain, image: !truthy(o["no-image"]), chunk, lang: o.lang, version, unkernel: { version: pin.version, wasmSha256: pin.wasmSha256 }, tier }));
  } else {
    cap = await captureCapsule(null, o, rest, { run, tier, say });
    if (cap.mismatch) return { code: 2, result: { ok: false, hash: cap.trace.hash, expected: run.expected?.hash ?? null, engineHash: cap.trace.engineHash ?? null }, text: mismatchText(cap) };
    capsule = cap.header; trace = cap.trace; secs = cap.secs;
  }
  const explain = capsule.explain;
  const slug = String(o.name || (run.source.case ? `${run.source.case}${run.source.which === "fixed" ? "-fixed" : ""}` : `seed-${run.seed}-${trace.hash}`)).replace(/[^\w.-]+/g, "-");
  const out = resolve(o.out || join(".exhumo", "share", slug));
  mkdirSync(out, { recursive: true });
  const imageBytes = v1 ? files.reduce((a, f) => a + f.bytes.length, 0) : [...cap.blobs].filter(([n]) => !n.startsWith("park.")).reduce((a, [, b]) => a + b.length, 0);
  if (imageBytes > tier.maxMiB * 2 ** 20) throw new Error(`share: the capsule is ${(imageBytes / 2 ** 20).toFixed(1)} MiB, over the ${tier.tier} tier's ${tier.maxMiB} MiB (share the hash only with --no-image${capsule.image.runtime ? ", the runtime by reference with --no-runtime" : ""}, or use --tier team)`);
  if (!v1 && capsule.snapshots && !tier.snapshots) throw new Error(`share: embedded snapshots (--snapshots) are a team tier feature (--tier team)`);
  const written = [];
  let capsuleRef;
  const b64 = truthy(o.b64);
  if (v1) {
    if (truthy(o.exh)) {
      const b = packExh(capsule, files); writeFileSync(join(out, "capsule.exh"), b); written.push({ file: "capsule.exh", bytes: b.length }); capsuleRef = "capsule.exh";
    } else {
      const cd = join(out, "capsule"); mkdirSync(cd, { recursive: true });
      if (b64) for (const ch of capsule.image.chunks || []) { ch.file += ".b64.txt"; ch.enc = "b64"; }
      for (const f of files) { const name = b64 ? `${f.name}.b64.txt` : f.name; const data = b64 ? Buffer.from(f.bytes).toString("base64") : f.bytes; writeFileSync(join(cd, name), data); written.push({ file: `capsule/${name}`, bytes: data.length }); }
      const cj = JSON.stringify(capsule); writeFileSync(join(cd, "capsule.json"), cj); written.push({ file: "capsule/capsule.json", bytes: cj.length }); capsuleRef = "capsule/capsule.json";
    }
  } else {
    const C = await import("./capsule.mjs");
    if (truthy(o.split) || b64) { for (const w of C.writeCapsuleDir(join(out, "capsule"), capsule, cap.blobs, { b64 })) written.push({ ...w, file: `capsule/${w.file}` }); capsuleRef = "capsule/capsule.json"; }
    else { const b = C.encodeCapsule(capsule, cap.blobs); writeFileSync(join(out, C.BUNDLE_NAME), b); written.push({ file: C.BUNDLE_NAME, bytes: b.length }); capsuleRef = C.BUNDLE_NAME; }
  }
  let viewer = null;
  if (!truthy(o["no-viewer"])) {
    viewer = writeViewer(out, { b64 });
    const vj = { format: "exhumo.viewer/1", capsule: capsuleRef, kernel: viewer.kernel, sdk: "viewer/unkernel/web.mjs", lang: o.lang || null };
    writeFileSync(join(out, "viewer.json"), JSON.stringify(vj, null, 1));
  }
  const capBytes = written.reduce((a, f) => a + f.bytes, 0);
  const size = (n) => (n >= 1 << 20 ? `${(n / 2 ** 20).toFixed(2)} MiB` : `${(n / 1024).toFixed(1)} KiB`);
  // link preview: preview.svg always, preview.png when a headless Chrome is here; og:image needs an absolute --url
  writeFileSync(join(out, "preview.svg"), previewSvg(capsule, o.lang));
  const pngBy = o.preview === "none" ? null : previewPng(join(out, "preview.svg"), join(out, "preview.png"));
  if (viewer) {
    const link = o.url ? o.url.replace(/\/?$/, "/") : null, im = pngBy ? "preview.png" : "preview.svg";
    const meta = [`<meta property="og:type" content="website">`, `<meta name="twitter:card" content="summary_large_image">`, ...(link ? [`<meta property="og:url" content="${xml(link)}">`, `<meta property="og:image" content="${xml(link + im)}">`, `<meta name="twitter:image" content="${xml(link + im)}">`] : [])].join("\n");
    const ip = join(out, "index.html"); let h = readFileSync(ip, "utf8");
    // --fonts google: Literata and Geist Mono from Google Fonts (the default page loads nothing from other origins)
    if (o.fonts === "google") h = h.replace("style-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com").replace("font-src 'self' data:", "font-src 'self' data: https://fonts.gstatic.com");
    if (o.fonts === "google") h = h.replace("<!--fonts-->", '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Literata:opsz,wght@7..72,400..700&family=Geist+Mono:wght@400;600&display=swap" rel="stylesheet">');
    if (o.lang === "fr") h = h.replace('<html lang="en">', '<html lang="fr">').replace('content="Watch this crash happen again in your browser, verified bit for bit against the original run."', 'content="Regardez ce plantage se reproduire dans votre navigateur, vérifié octet pour octet par rapport à l\'exécution d\'origine."').replace('content="A bug report you can watch: the real program crashes in your browser, verified bit for bit."', 'content="Un rapport de bug à regarder : le vrai programme plante dans votre navigateur, vérifié octet pour octet."');
    h = h.replace("<title>Exhumo clickable bug</title>", `<title>${xml(capsule.title.slice(0, 80))} · Exhumo</title>`).replace('<meta property="og:title" content="Exhumo clickable bug">', `<meta property="og:title" content="${xml(capsule.title)}">`).replace("<!--og:image-->", meta);
    writeFileSync(ip, h);
  }
  const snippet = issueSnippet(capsule, o.url, { png: !!pngBy, capsuleRef, dir: basename(out) });
  writeFileSync(join(out, "ISSUE.md"), snippet + "\n");
  writeFileSync(join(out, "chat.txt"), chatSnippet(capsule, o.url) + "\n");
  writeFileSync(join(out, "jira.txt"), jiraSnippet(capsule, o.url) + "\n");
  const browserWhy = v1 ? null : capsule.browser?.replay ? null : capsule.browser?.why;
  const res = { ok: true, out, capsule: join(out, capsuleRef), capsuleRef, format: capsule.format, id: capsule.id || null, capsuleBytes: capBytes, imageBytes: capsule.image.size, imageEmbedded: capsule.image.embedded, jsonBytes: written.find((f) => f.file.endsWith(".json") || f.file.endsWith(".exh") || f.file.endsWith(".capsule"))?.bytes,
    seed: run.seed, hash: trace.hash, status: trace.status, sig: trace.sig, reads: trace.reads, vms: trace.vms, traceSeconds: +secs.toFixed(2), recordedBy: trace.by || "viewer/replay-core.js (Node)", explained: !!explain, preview: pngBy ? "preview.png" : "preview.svg", tier: capsule.share, viewer: viewer ? { kernelGzBytes: viewer.kernel.gzSize } : null,
    browser: v1 ? { replay: true } : capsule.browser, snapshots: capsule.snapshots ? capsule.snapshots.points.length : 0, snippet };
  const text = [
    `exhumo share: ${capsule.title}`,
    `  seed ${run.seed}, hash ${trace.hash} (${trace.status}${trace.sig ? `, ${trace.sig}` : ""}): ${browserWhy ? `recorded with ${trace.by}` : "the viewer's code replays it exactly"} (Node, ${secs.toFixed(1)} s)`,
    `  capsule: ${rel(join(out, capsuleRef))} ${size(capBytes)} (${capsule.format}; image ${capsule.image.embedded ? size(capsule.image.size) : capsule.image.layers?.some((L) => L.embedded) ? "runtime layer by reference" : "not included: hash only"}, timeline ${trace.chunks.length} pieces${trace.coarse ? " (output only)" : ""}, ${explain ? "with" : "no"} explanation${capsule.snapshots ? `, ${capsule.snapshots.points.length} park points` : ""})`,
    viewer ? `  viewer:  ${rel(join(out, "index.html"))} (+ engine ${size(viewer.kernel.gzSize)} gzipped, shared by every capsule)${browserWhy ? `; the browser shows the recording: ${browserWhy}` : capsule.run?.params?.smp ? "; --smp: needs a cross-origin isolated page (COOP/COEP headers, or the bundle's service worker on https/localhost)" : ""}` : `  viewer:  not written (--no-viewer)`,
    `  a folder you can host or attach (nothing was uploaded); to try it, serve it locally and open index.html: cd ${q(rel(out))} && python3 -m http.server, then http://localhost:8000/`,
    `  preview: ${pngBy ? "preview.png (and preview.svg)" : o.preview === "none" ? "preview.svg (--preview none)" : "preview.svg (no headless Chrome found for preview.png)"}; chat and Jira text: chat.txt, jira.txt`,
    "", "Paste into the issue (also in ISSUE.md):", "", snippet,
  ].join("\n");
  return { code: 0, result: res, text };
}
