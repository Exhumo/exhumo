// capsule-guard.mjs: a capsule (and its header) is a file from a stranger: a GitHub issue attachment, a PR, a Slack
// paste. openCapsule() checks its header with checkView() before anything reads a blob, writes a file, starts the
// engine or prints a command, so that:
//   - every name that becomes a file name (blob names and files, park point numbers, a gallery case, a cached
//     runtime layer key) is a plain name: no separator, no "..", no drive letter, no UNC prefix;
//   - every value that becomes part of a printed command or of the engine's configuration (seed, schedule
//     parameters, hashes) has its type and range: the schedule is an allow-list of known parameters, so a capsule
//     cannot hand the engine a snapshot file, an output directory or a regular expression;
//   - every blob lies inside the payload.
// It changes nothing in a capsule exhumo writes: the same header passes, the same run id comes out.

export class CapsuleError extends Error {}
const bad = (m) => { throw new CapsuleError(`unsafe capsule: ${m}`); };
const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const CTRL = /[\u0000-\u001f\u007f]/;
// quotes that end a quoted word: exhumo prints commands POSIX-quoted ('...'), and PowerShell also ends a '...' string at
// a typographic single quote, so a value that holds one breaks out of the quoting there (tested on Windows)
export const QUOTES = /['\u2018\u2019\u201a\u201b]/;
const printable = (v, what, max) => { text(v, what, max); if (QUOTES.test(v)) bad(`${what} must not contain a single quote (it would end the quoting of a printed command)`); return v; };
const HEX64 = /^[0-9a-f]{64}$/, HEX12 = /^[0-9a-f]{12}$/;

/** a plain file name: letters, digits, _ . - (no separator, no "..", no drive or UNC prefix, not empty) */
export const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,159}$/;
export const isName = (s) => typeof s === "string" && NAME.test(s) && !s.includes("..");
export function name(s, what) { if (!isName(s)) bad(`${what} ${JSON.stringify(String(s).slice(0, 80))} is not a plain file name`); return s; }

const int = (v, what, lo = 0, hi = Number.MAX_SAFE_INTEGER) => { if (!Number.isSafeInteger(v) || v < lo || v > hi) bad(`${what} must be an integer in [${lo}, ${hi}], not ${JSON.stringify(v)}`); return v; };
const num = (v, what, lo, hi) => { if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) bad(`${what} must be a number in [${lo}, ${hi}], not ${JSON.stringify(v)}`); return v; };
const text = (v, what, max = 4096) => { if (typeof v !== "string" || v.length > max || CTRL.test(v)) bad(`${what} must be a string of at most ${max} characters without control characters`); return v; };
const optText = (v, what, max) => (v == null ? v : text(v, what, max));
const hex = (v, re, what) => { if (typeof v !== "string" || !re.test(v)) bad(`${what} must be ${re === HEX64 ? "64" : "12"} lowercase hex characters`); return v; };

// ---------------------------------------------------------------- the schedule
export const CLOCK_NAMES = ["exhumo-clock-1", "exhumo-clock-2", "explore", "faithful", "exhumo-park-1", "exhumo-smp-1"];
/** what engineParams() (lib/hunt.mjs) produces: nothing else is a schedule parameter */
const PARAM_KEYS = new Set(["mode", "at", "clock", "chaos", "jump", "step", "jitter", "mem", "kenv", "tmo", "smp", "pp", "sick", "park", "zeroFree"]);
// guest memory a capsule may ask for (MiB): a stranger's capsule must not size the host's allocation freely
export const MAX_MEM = 16384;
export const capsuleMaxMem = (env = process.env) => Math.min(MAX_MEM, +(env.EXHUMO_CAPSULE_MAX_MEM || 4096) || 4096);
export function checkParams(p, what = "run.params") {
  if (p === undefined || p === null) return p;
  if (!isObj(p)) bad(`${what} must be an object`);
  for (const k of Object.keys(p)) if (!PARAM_KEYS.has(k)) bad(`${what}.${k} is not a schedule parameter`);
  if (p.mode !== undefined && p.mode !== "boot" && p.mode !== "fork") bad(`${what}.mode must be boot or fork`);
  if (p.at != null) { printable(p.at, `${what}.at`, 1000); if (!/^(out|line):[\s\S]+$|^vms:\d+(\.\d+)?$/.test(p.at)) bad(`${what}.at must be out:<text>, line:<text> or vms:<ms>`); }
  if (p.clock != null && !CLOCK_NAMES.includes(p.clock)) bad(`${what}.clock ${JSON.stringify(String(p.clock).slice(0, 40))} is not a clock`);
  if (p.chaos !== undefined) num(p.chaos, `${what}.chaos`, 0, 1);
  if (p.jump !== undefined) num(p.jump, `${what}.jump`, 0, 1e6);
  if (p.step !== undefined) num(p.step, `${what}.step`, 0, 1e6);
  if (p.jitter !== undefined) num(p.jitter, `${what}.jitter`, 0, 1e6);
  if (p.mem !== undefined) int(p.mem, `${what}.mem`, 16, MAX_MEM);
  if (p.tmo !== undefined) num(p.tmo, `${what}.tmo`, 0, 1e9);
  if (p.kenv !== undefined && p.kenv !== null) printable(p.kenv, `${what}.kenv`, 2048);
  if (p.zeroFree !== undefined && typeof p.zeroFree !== "boolean") bad(`${what}.zeroFree must be true or false`);
  if (p.pp != null) {
    if (!isObj(p.pp)) bad(`${what}.pp must be an object`);
    for (const [k, v] of Object.entries(p.pp)) { if (!["p", "qmax", "jump"].includes(k)) bad(`${what}.pp.${k} is not a --pp parameter`); num(v, `${what}.pp.${k}`, 0, 1e9); }
  }
  if (p.smp != null) {
    if (!isObj(p.smp)) bad(`${what}.smp must be an object`);
    for (const [k, v] of Object.entries(p.smp)) { if (!["cpus", "qmin", "qmax", "nsi", "nsk", "eps"].includes(k)) bad(`${what}.smp.${k} is not an --smp parameter`); num(v, `${what}.smp.${k}`, 0, 1e9); }
    if (p.smp.cpus !== undefined) int(p.smp.cpus, `${what}.smp.cpus`, 1, 64);
  }
  if (p.sick != null) {
    if (!isObj(p.sick)) bad(`${what}.sick must be an object`);
    for (const k of Object.keys(p.sick)) if (!["profile", "version"].includes(k)) bad(`${what}.sick.${k} is not a --sick parameter`);
    if (!["gentle"].includes(p.sick.profile)) bad(`${what}.sick.profile must be gentle`);
    if (p.sick.version !== undefined && p.sick.version !== "sick-1") bad(`${what}.sick.version must be sick-1`);
  }
  if (p.park != null) {
    if (!isObj(p.park)) bad(`${what}.park must be an object`);
    for (const k of Object.keys(p.park)) if (!["every", "unit"].includes(k)) bad(`${what}.park.${k} is not a park parameter`);
    if (p.park.every !== undefined) int(p.park.every, `${what}.park.every`, 1);
    if (p.park.unit !== undefined && p.park.unit !== "reads") bad(`${what}.park.unit must be reads`);
  }
  return p;
}
/** only the known schedule parameters, for the engine's configuration (defence in depth: the header was checked) */
export const scheduleOnly = (p) => Object.fromEntries(Object.entries(p || {}).filter(([k]) => PARAM_KEYS.has(k)));

// ---------------------------------------------------------------- commands a capsule may carry
/** a gallery case's replay command, the only command a capsule header may carry (shown as "Run it yourself") */
export const GALLERY_REPLAY = /^(?:npx )?exhumo gallery replay [A-Za-z0-9][A-Za-z0-9_.-]{0,99}(?: --fixed)?$/;
export const galleryReplay = (s) => (typeof s === "string" && GALLERY_REPLAY.test(s) && !s.includes("..") ? s : null);
export const httpUrl = (s) => (typeof s === "string" && /^https?:\/\/[^\s"'<>\\]+$/i.test(s) ? s : null);

// ---------------------------------------------------------------- the whole view (lib/capsule.mjs view())
/**
 * checkView(V, { payload }) -> V, or throws CapsuleError. V: the /2 view of a header (view() of a /1 header too).
 * payload: the byte length of the payload of a one-file capsule (blobs must lie inside it), or null (split capsule).
 */
export function checkView(V, { payload = null } = {}) {
  if (!isObj(V)) bad("the header is not a JSON object");
  // run
  if (!isObj(V.run)) bad("run must be an object");
  int(V.run.seed, "run.seed", 0, 2 ** 53 - 1);
  if (V.run.args !== undefined && V.run.args !== null) { if (!Array.isArray(V.run.args) || V.run.args.length > 1024) bad("run.args must be a list of at most 1024 strings"); V.run.args.forEach((a, i) => printable(a, `run.args[${i}]`, 8192)); }
  checkParams(V.run.params);
  if (V.run.params?.mem !== undefined && V.run.params.mem > capsuleMaxMem()) bad(`run.params.mem ${V.run.params.mem} MiB is more than this host allows for a capsule (${capsuleMaxMem()} MiB; EXHUMO_CAPSULE_MAX_MEM raises it)`);
  // expected
  if (V.expected != null) {
    if (!isObj(V.expected)) bad("expected must be an object");
    if (V.expected.hash != null) hex(V.expected.hash, HEX12, "expected.hash");
    if (V.expected.status != null && (typeof V.expected.status !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(V.expected.status))) bad("expected.status must be a status word (ok, FAIL, TOUT...)");
    optText(V.expected.sig, "expected.sig", 8192); optText(V.expected.failure, "expected.failure", 8192);
  }
  if (V.seeds != null) {
    if (!Array.isArray(V.seeds) || V.seeds.length > 100000) bad("seeds must be a list");
    V.seeds.forEach((s, i) => { if (!isObj(s)) bad(`seeds[${i}] must be an object`); int(s.seed, `seeds[${i}].seed`, 0, 2 ** 53 - 1); if (s.hash != null) hex(s.hash, HEX12, `seeds[${i}].hash`); if (s.status != null && (typeof s.status !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(s.status))) bad(`seeds[${i}].status must be a status word`); });
  }
  // engine
  if (V.engine != null) {
    if (!isObj(V.engine)) bad("engine must be an object");
    if (V.engine.wasmSha256 != null) hex(V.engine.wasmSha256, HEX64, "engine.wasmSha256");
    if (V.engine.smpKernel != null && (typeof V.engine.smpKernel !== "string" || !/^[0-9a-f]{6,64}$/.test(V.engine.smpKernel))) bad("engine.smpKernel must be hex");
    optText(V.engine.version, "engine.version", 200);
  }
  if (V.id != null && (typeof V.id !== "string" || !/^sha256:[0-9a-f]{64}$/.test(V.id))) bad("id must be sha256:<64 hex>");
  optText(V.title, "title", 4096);
  if (V.url != null && !httpUrl(V.url)) bad("url must be an http(s) URL");
  if (V.source != null) {
    if (!isObj(V.source)) bad("source must be an object");
    if (V.source.kind != null && (typeof V.source.kind !== "string" || !/^[\w-]{1,40}$/.test(V.source.kind))) bad("source.kind must be a word");
    if (V.source.case != null) name(V.source.case, "source.case");
    if (V.source.which != null && !["buggy", "fixed"].includes(V.source.which)) bad("source.which must be buggy or fixed");
  }
  if (V.replay != null && typeof V.replay !== "string") bad("replay must be a string");
  // blobs: plain names, inside the payload
  if (!isObj(V.blobs)) bad("blobs must be an object");
  for (const [n, b] of Object.entries(V.blobs)) {
    name(n, "blob name");
    if (!isObj(b)) bad(`blob ${n} must be an object`);
    int(b.size, `blob ${n} size`, 0, 2 ** 32);
    hex(b.sha256, HEX64, `blob ${n} sha256`);
    if (b.file != null) name(b.file, `blob ${n} file`);
    if (b.enc != null && b.enc !== "b64") bad(`blob ${n} enc must be b64`);
    if (payload !== null) { int(b.offset, `blob ${n} offset`, 0, 2 ** 53 - 1); if (b.offset + b.size > payload) bad(`blob ${n} lies past the end of the file (offset ${b.offset} + size ${b.size} > ${payload})`); }
    else if (b.file == null) bad(`blob ${n} has no file`);
  }
  // image
  if (!isObj(V.image)) bad("image must be an object");
  hex(V.image.sha256, HEX64, "image.sha256");
  if (V.image.size != null) int(V.image.size, "image.size", 0, 2 ** 40);
  if (!Array.isArray(V.image.layers) || V.image.layers.length > 16) bad("image.layers must be a list");
  for (const [i, L] of V.image.layers.entries()) {
    if (!isObj(L)) bad(`image.layers[${i}] must be an object`);
    if (!["image", "runtime", "app"].includes(L.role)) bad(`image.layers[${i}].role must be image, runtime or app`);
    hex(L.sha256, HEX64, `image.layers[${i}].sha256`);
    if (L.size != null) int(L.size, `image.layers[${i}].size`, 0, 2 ** 40);
    if (!Array.isArray(L.chunks || [])) bad(`image.layers[${i}].chunks must be a list`);
    for (const c of L.chunks || []) if (!own(V.blobs, c)) bad(`image.layers[${i}] names a blob ${JSON.stringify(String(c).slice(0, 40))} the capsule does not carry`);
    if (L.ref != null) {
      if (!isObj(L.ref)) bad(`image.layers[${i}].ref must be an object`);
      if (L.ref.cacheKey != null) name(L.ref.cacheKey, `image.layers[${i}].ref.cacheKey`);
      optText(L.ref.oci, `image.layers[${i}].ref.oci`, 400);
    }
  }
  if (V.image.runtime != null) {
    const r = V.image.runtime; if (!isObj(r)) bad("image.runtime must be an object");
    if (r.lang != null && !/^[a-z]{1,20}$/.test(String(r.lang))) bad("image.runtime.lang must be a word");
    for (const k of ["version", "image", "runner", "command", "cwd", "at"]) if (r[k] != null && typeof r[k] === "string") text(r[k], `image.runtime.${k}`, 4096);
  }
  // park points
  if (V.snapshots != null) {
    if (!isObj(V.snapshots) || !Array.isArray(V.snapshots.points)) bad("snapshots must be an object with points");
    for (const [i, pt] of V.snapshots.points.entries()) {
      if (!isObj(pt)) bad(`snapshots.points[${i}] must be an object`);
      int(pt.k, `snapshots.points[${i}].k`, 0, 1e9); int(pt.n, `snapshots.points[${i}].n`, 0);
      // the snapshot's inflated size is bounded by the guest memory (decodePark inflates no more than meta.raw)
      const lim = ((V.run.params?.mem ?? 256) + 512) * 2 ** 20;
      if (pt.raw != null) int(pt.raw, `snapshots.points[${i}].raw`, 1, lim);
      if (isObj(pt.meta) && pt.meta.raw != null) { int(pt.meta.raw, `snapshots.points[${i}].meta.raw`, 1, lim); if (pt.raw != null && pt.raw !== pt.meta.raw) bad(`snapshots.points[${i}]: raw sizes differ`); }
      if (!own(V.blobs, pt.blob)) bad(`snapshots.points[${i}] names a blob the capsule does not carry`);
    }
  }
  // the timeline (the viewer draws it)
  if (V.trace != null) {
    if (!isObj(V.trace)) bad("trace must be an object");
    if (V.trace.vAt != null && (!Array.isArray(V.trace.vAt) || V.trace.vAt.some((x) => typeof x !== "number" || !Number.isFinite(x)))) bad("trace.vAt must be a list of numbers");
    if (V.trace.every != null) int(V.trace.every, "trace.every", 1);
    if (V.trace.chunks != null && (!Array.isArray(V.trace.chunks) || V.trace.chunks.some((c) => !Array.isArray(c) || typeof c[0] !== "number" || typeof c[1] !== "number" || typeof c[2] !== "string"))) bad("trace.chunks must be [n, V, text] triples");
  }
  if (V.crash != null) { if (!isObj(V.crash)) bad("crash must be an object"); for (const k of ["V", "Vend", "n"]) if (V.crash[k] != null) num(V.crash[k], `crash.${k}`, -1e15, 1e15); }
  return V;
}
