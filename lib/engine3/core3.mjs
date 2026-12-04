// core3.mjs: engine3 library: the exhumo-clock-2 engine semantics (insn clock, syscall cost, leak fix v2; lib/engine.mjs), refactored so that a run is a
// PATH of levels: level 0 boots, every later level restores the snapshot that ended the previous level. Each level has its
// own seed and clock profile, so a fork tree (boot -> P1 -> P2 -> leaf) and a per-run profile search share one code path.
//
//   path = [{ seed, prof, nominal?, at? }, ...]   (every level but the last has `at`, the trigger that seals its snapshot)
//   at   = "vms:<ms>" (absolute visible ms) | "vms:+<ms>" (relative to the level's start) | "out:<text>" | "ic:+<n>"
//   prof = { nsi, nspread, eps, chaos, jump, jmode, syscost, scale, csw }  (see PROFILES; clock "insn" only)
//
// A level marked nominal:true consumes the seeded NSI draw and then runs at the profile's nominal NSI, exactly like the
// pre-snapshot boot of lib/engine.mjs fork mode (so its snapshot digests and fork hashes are reproduced bit for bit).
// Snapshots: kept in memory only (an LRU of sealed bases), never written to disk.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { installSyscallCost, parseCosts, CAL_FAITHFUL } from "../syscost.mjs";
import { fastKernelBytes } from "../../engine/fastmod.mjs";
import * as Engine from "../../engine/index.mjs"; // the engine layer (docs/engine-interface.md)

const env = process.env;
export const PROFILES = {
  faithful: { nsi: 0.092, nspread: 1, eps: 0.00005, syscost: "cal", scale: 1, chaos: 0, jump: 20, jmode: "raw", csw: 0 },
  explore: { nsi: 60, nspread: 2, eps: 0.00005, syscost: "0", scale: 1, chaos: 0, jump: 20, jmode: "raw", csw: 0 },
};
export function prof(p) { // name | partial object -> full profile
  const base = typeof p === "string" ? PROFILES[p] : { ...PROFILES[p?.base || "explore"], ...p };
  if (!base) throw new Error(`unknown profile ${p}`);
  const o = { ...base }; delete o.base; return o;
}
export const profKey = (p) => `nsi=${+(+p.nsi).toPrecision(4)},nspread=${p.nspread},eps=${p.eps},syscost=${p.syscost},scale=${p.scale},chaos=${p.chaos},jump=${p.jump},jmode=${p.jmode}`;

// ---------------- deterministic host: rng, clock ----------------
const realNow = performance.now.bind(performance); const rst = globalThis.setTimeout;
const M = (1n << 64n) - 1n;
let s = 1n, j = 1;
const rj = () => { j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; return j / 4294967296; };
const seedRngs = (seed) => { s = BigInt(seed) * 0x9e3779b97f4a7c15n & M || 1n; j = (seed * 2654435761) >>> 0 || 1; };
crypto.getRandomValues = (a) => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < u.length; i++) { s ^= (s << 13n) & M; s ^= s >> 7n; s ^= (s << 17n) & M; u[i] = Number(s & 255n); } return a; };
let P = prof("explore"); // current level's profile
let onClock = null;
let NSI = 60, B = 0, B0 = 0, IC0 = 0, idle = 0, nreads = 0, O = 0, CUR = 0, VIS = 0, lastB = 0, SW0 = 0;
let MEMO = null, cpuPtrAddr = 0, SC = null, KST = null, COSTS = null;
const IDLEMAX = +(env.IDLEMAX || 1000);
const icount = () => { if (!MEMO || !cpuPtrAddr) return 0; const dv = new DataView(MEMO.buffer); const p = dv.getUint32(cpuPtrAddr, true); return p ? Number(dv.getBigUint64(p + 32, true)) : 0; };
const sysNs = () => (SC ? Number(SC.ns.value) : 0) + (P.csw && KST ? (KST.switches - SW0) * P.csw : 0);
function advance() {
  nreads++;
  const EPS = P.eps;
  B = Math.max(B, B0 + (icount() - IC0) * NSI / 1e6 + sysNs() / 1e6 + idle + (EPS ? nreads * EPS + EPS * 1 * rj() : 0));
  const d = Math.max(0, B - lastB); lastB = B; if (P.jmode === "comp" && O > 0) O = Math.max(0, O - d);
  if (P.chaos && rj() < P.chaos) O += P.jump;
  VIS = Math.max(VIS, B + O);
  return VIS;
}
function idleSkip(ms) { idle += ms; B += ms; const d = Math.max(0, B - lastB); lastB = B; if (P.jmode === "comp" && O > 0) O = Math.max(0, O - d); VIS = Math.max(VIS, B + O); CUR = Math.max(CUR, VIS); }
export const vnow = () => VIS;
function resetClock(seed, base, p, nominal, inherit) {
  P = p; seedRngs(seed);
  NSI = P.nspread > 1 ? P.nsi * Math.pow(P.nspread, 2 * rj() - 1) : P.nsi;
  if (nominal) NSI = P.nsi;
  // inherit: the sub-fork keeps the parent's seeded CPU speed (true), or perturbs it by a factor in [1/k, k] (number k);
  // the seed also moves the EPS jitter and the host rng
  if (inherit && base?.nsi) NSI = base.nsi * (inherit === true ? 1 : Math.pow(+inherit, 2 * rj() - 1));
  const t = base ? base.V : 0;
  B = B0 = VIS = CUR = lastB = t; O = 0; idle = 0; nreads = 0; SW0 = 0;
  IC0 = base ? base.ic : 0;
  const key = P.syscost && P.syscost !== "0" ? `${P.syscost}*${P.scale}` : "";
  COSTS = key ? parseCosts(P.syscost === "cal" ? CAL_FAITHFUL : P.syscost, +P.scale || 1) : null;
}
export const curNsi = () => NSI;
performance.now = () => CUR;
Date.now = () => 1796000000000 + Math.floor(CUR);
globalThis.setTimeout = (fn, ms = 0, ...a) => { if (ms > 0 && ms <= IDLEMAX) { idleSkip(ms); ms = 0; } return rst(fn, ms, ...a); };
const oi = WebAssembly.instantiate;
WebAssembly.instantiate = async function (m, imports) {
  const w = imports?.wasi_snapshot_preview1, isKernel = !!(w?.clock_time_get && imports?.env?.memory);
  if (isKernel) {
    MEMO = imports.env.memory; cpuPtrAddr = 0; SC = null; KST = null; const orig = w.clock_time_get;
    w.clock_time_get = function (id, p, t) {
      if (id === 0) return orig(id, p, t);
      const v = advance(); const keep = CUR; CUR = v;
      if (onClock) onClock();
      const r = orig(id, p, t); CUR = Math.max(keep, VIS); return r;
    };
  }
  const r = await oi.call(this, m, imports); const inst = r.instance ?? r;
  if (isKernel && inst.exports?.wasm_kw_cpu) {
    cpuPtrAddr = Number(inst.exports.wasm_kw_cpu.value);
    if (COSTS) SC = installSyscallCost(inst.exports, imports.env.memory, COSTS);
  }
  return r;
};

// ---------------- kernel ----------------
const U = await Engine.loadSdk();
const { createKernel, encodeSnapshot, decodeSnapshot } = U;
const kernelBytes = Engine.kernelWasmBytes();
const FASTMOD = env.FASTMOD !== "0";
const extra = [fileURLToPath(import.meta.url), fileURLToPath(new URL("../syscost.mjs", import.meta.url))];
let kmod = null, kmodR = null;
async function kernelModule(restore) {
  if (!FASTMOD) return (kmod ??= await U.loadKernelModule(kernelBytes));
  if (restore) return (kmodR ??= await U.loadKernelModule(fastKernelBytes(kernelBytes, { restore: true, extraFiles: extra })));
  return (kmod ??= await U.loadKernelModule(fastKernelBytes(kernelBytes, { extraFiles: extra })));
}
export const cpuNow = () => { const c = process.cpuUsage(); return (c.user + c.system) / 1e6; };
const filt = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
export const verdict = (out) => { const done = out.includes("KA_DONE"); return { done, fail: !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out) }; };
export const hashOut = (out) => createHash("sha256").update(filt(out).join("\n")).digest("hex").slice(0, 12);
export const lastLine = (out) => filt(out).slice(-1)[0] || "";

export class Guest {
  constructor({ initrd, args = [], mem = 256, kenv = "", tmo = 300000 }) {
    this.initrdPath = initrd; this.initrd = readFileSync(initrd); this.args = args; this.mem = mem; this.tmo = tmo;
    this.cmdline = `console=hvc0 rdinit=/init quiet ${kenv} -- /prog ${args.join(" ")}`;
    this.initrdSha = createHash("sha256").update(this.initrd).digest("hex").slice(0, 12);
    this.cache = new Map(); this.cacheMax = +(env.SNAPCACHE || 14);
    this.stats = { levels: 0, restores: 0, boots: 0, snaps: 0, cpu: 0 };
    this.icMax = +(env.ICMAX || 0); // guest-instruction budget per level (0 = none): a run past it ends as TOUT
  }
  // run one level. base = sealed snapshot of the previous level or null.
  //   stopAt: "vms:<ms>" | "vms:+<ms>" | "out:<text>" | "line:<text>" | "ic:+<n>" -> stop-snapshot (engine fork semantics), or
  //           "mid:<unit>:<t1>,<t2>,..." with unit vms|ic and "+" = relative to the level start -> NON-stop snapshots at
  //           every t_i (the guest keeps running; the run is aborted after the last one unless midRun=true).
  async runLevel({ base, seed, prof: p, nominal = false, inherit = false, stopAt = null, midRun = false, midKeep = true }) {
    const c0 = cpuNow();
    resetClock(seed, base, p, nominal, inherit);
    let out = ""; const dec = new TextDecoder();
    let vm = await createKernel({ initrd: this.initrd, cmdline: this.cmdline, memoryMiB: this.mem, kernel: await kernelModule(!!base), ...(base ? { restore: base.snap } : {}) });
    const cCreate = cpuNow() - c0;
    this.stats.levels++; base ? this.stats.restores++ : this.stats.boots++;
    KST = vm.kernel?.stats ?? null; SW0 = KST?.switches ?? 0;
    const baseV = base ? base.V : 0, baseIc = base ? base.ic : 0;
    let stopWhen = null, vmsAt = null, icAt = null, mids = null;
    if (stopAt) {
      const mm = /^mid:(vms|ic):(.*)$/.exec(stopAt);
      if (mm) mids = mm[2].split(",").map((t) => ({ unit: mm[1], t: t.startsWith("+") ? (mm[1] === "vms" ? baseV : baseIc) + +t.slice(1) : +t, label: t }));
      else {
        const m = /^(vms|out|line|ic):(\+?)(.*)$/s.exec(stopAt); if (!m) throw new Error(`bad trigger ${stopAt}`);
        const [, kind, rel, val] = m;
        if (kind === "vms") vmsAt = rel ? baseV + +val : +val;
        else if (kind === "ic") icAt = (rel ? baseIc : 0) + +val;
        else if (kind === "out") stopWhen = (o) => o.includes(val);
        else stopWhen = (o) => o.includes(`\n${val}\n`) || o.includes(`\n${val}\r\n`) || o.startsWith(`${val}\n`);
      }
    }
    const mid = []; let midWant = null; // pending mid snapshot request {label}
    if (mids && vm.kernel) { const prev = vm.kernel.onSnapshot; vm.kernel.onSnapshot = (snap) => { if (midWant) { midWant.ic = icount(); midWant.vis = VIS; } prev?.(snap); }; }
    let snapP = null, midBusy = null;
    const r = await new Promise((res) => {
      const tm = rst(() => res("timeout"), this.tmo);
      const seal = () => { if (snapP) return; snapP = vm.snapshot({ stop: true }); snapP.then(() => { clearTimeout(tm); res("snap"); }, (e) => { clearTimeout(tm); res(e); }); };
      const check = () => { if (!snapP && stopWhen && stopWhen(out)) seal(); };
      const midSnap = () => {
        if (midBusy || !mids.length) return;
        const m0 = mids[0]; if ((m0.unit === "vms" ? vnow() : icount()) < m0.t) return;
        mids.shift(); midWant = { label: m0.label, unit: m0.unit, t: m0.t }; const w = midWant; const vOut = out;
        midBusy = vm.snapshot({ stop: false }).then((snap) => {
          const V = snap.monotonicMs; const isLast = !mids.length;
          let enc = null;
          if (!midKeep || (midKeep === "last" && !isLast)) snap = null;
          else if (env.COMPACT !== "0" && !isLast) { enc = encodeSnapshot(snap); snap = null; }
          mid.push({ ...w, snap, enc, V, prefix: (base ? base.prefix : "") + vOut, outLen: vOut.length });
          midBusy = null; midWant = null; if (!mids.length && !midRun) { clearTimeout(tm); res("midstop"); }
        }, (e) => { mid.push({ ...w, err: String(e) }); midBusy = null; midWant = null; if (!mids.length && !midRun) { clearTimeout(tm); res("midstop"); } });
      };
      vm.onOutput((b) => { out += dec.decode(b, { stream: true }); if (out.includes("KA_DONE")) { clearTimeout(tm); res("done"); } else check(); });
      const icMax = this.icMax ? baseIc + this.icMax : 0; let nck = 0;
      onClock = () => {
        if (icMax && (++nck & 255) === 0 && icount() > icMax) { clearTimeout(tm); res("budget"); return; }
        if (vmsAt !== null && vnow() >= vmsAt) { vmsAt = null; seal(); }
        else if (icAt !== null && icount() >= icAt) { icAt = null; seal(); }
        if (mids && mids.length) midSnap();
      };
    });
    onClock = null;
    if (midBusy) await midBusy.catch(() => {});
    if (r instanceof Error) throw r;
    const snap = r === "snap" ? await snapP : undefined;
    const info = { switches: KST?.switches, icEnd: icount(), nsi: NSI, reads: nreads, vms: vnow() };
    const cRun = cpuNow() - c0;
    if (r === "midstop" || r === "budget") { try { await vm.stop?.(); } catch {} }
    const ex = vm.exited ?? vm.kernel?.exited; if (ex) await Promise.race([ex, new Promise((r) => rst(r, 3000))]);
    try { await vm.stop?.(); } catch {}
    if (env.REAP !== "0" && globalThis.__unkernelReap) { globalThis.__unkernelReap(vm.kernel); for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); }
    MEMO = null; cpuPtrAddr = 0; SC = null; KST = null; vm = null;
    const full = (base ? base.prefix : "") + out;
    const sealed = snap ? { snap, prefix: full, V: snap.monotonicMs, ic: info.icEnd, nsi: NSI } : null;
    for (const m of mid) if (m.snap || m.enc) { m.sealed = { snap: m.snap, enc: m.enc, prefix: m.prefix, V: m.V, ic: m.ic, nsi: NSI }; delete m.snap; delete m.enc; }
    if (snap) this.stats.snaps++; this.stats.snaps += mid.length;
    const cpu = cpuNow() - c0; this.stats.cpu += cpu;
    if (env.TIMING) console.error(`[timing] create ${cCreate.toFixed(3)} run ${(cRun - cCreate).toFixed(3)} teardown ${(cpu - cRun).toFixed(3)} ic ${info.icEnd - baseIc}`);
    return { out, full, why: r, sealed, mid, info, cpu, icStart: baseIc, ended: r === "done" || r === "timeout" };
  }
  // run a full path: seal every level but the last through the snapshot cache, then run the leaf to its end.
  async runPath(path) {
    const head = path.slice(0, -1), L = path[path.length - 1];
    const hb = await this.basePath(head); if (head.length && !hb.base) return hb.leaf;
    const r = await this.runLevel({ base: hb.base, seed: L.seed, prof: prof(L.prof), nominal: !!L.nominal, inherit: L.inherit || false });
    return this.result(r, path, hb.cpu + r.cpu);
  }
  // like runPath for all but the last level, which runs with mid snapshots and to its END (midRun), returning both the
  // leaf result and the sealed mid snapshots (used by the adaptive tree: one child run probes several sub-fork points).
  async runWithMids(path, midAt) {
    const head = path.slice(0, -1), L = path[path.length - 1];
    let base = null, cpu = 0;
    // resolve the base of `head` through the cache
    if (head.length) { const r = await this.basePath(head); base = r.base; cpu += r.cpu; if (!base) return { leaf: r.leaf, mids: [], cpu }; }
    const r = await this.runLevel({ base, seed: L.seed, prof: prof(L.prof), nominal: !!L.nominal, stopAt: midAt, midRun: true, midKeep: false });
    cpu += r.cpu;
    return { leaf: this.result(r, path, cpu), mids: r.mid.filter((m) => !m.err), cpu, levelCpu: r.cpu };
  }
  // seal every level of head (all have `at`) through the cache, return the last base. A "mid:" level fills the cache for
  // every prefix of its schedule (mid:u:t1 ... mid:u:t1,..,tk): snapshot i does not depend on the later ones.
  async basePath(head, { keepAllMids = false } = {}) {
    let base = null, cpu = 0, key = "";
    for (let i = 0; i < head.length; i++) {
      const L = head[i]; const p = prof(L.prof);
      const kpre = key + JSON.stringify([L.seed, profKey(p), !!L.nominal, ...(L.inherit ? ["inherit" + L.inherit] : [])]); const k = kpre + L.at + "|";
      const hit = this.get(k); if (hit) { base = hit; key = k; continue; }
      const r = await this.runLevel({ base, seed: L.seed, prof: p, nominal: !!L.nominal, inherit: L.inherit || false, stopAt: L.at, midKeep: keepAllMids ? true : "last" }); cpu += r.cpu;
      let sealed = r.sealed;
      if (/^mid:/.test(L.at)) {
        const [, unit, list] = /^mid:(vms|ic):(.*)$/.exec(L.at); const ts = list.split(",");
        r.mid.forEach((m, idx) => { if (m.sealed) this.put(kpre + `mid:${unit}:${ts.slice(0, idx + 1).join(",")}|`, m.sealed); });
        sealed = r.mid.length === ts.length ? r.mid[ts.length - 1].sealed : null;
      } else if (sealed) this.put(k, sealed);
      if (!sealed) return { base: null, cpu, leaf: this.result(r, head.slice(0, i + 1), cpu, `trigger ${L.at} never fired`) };
      base = sealed; key = k;
    }
    return { base, cpu };
  }
  // snapshot cache: every entry is kept encoded (only the used 64 KiB chunks, ~20-60 MiB) and the HOT most recent ones
  // decoded (a decoded snapshot is a 256 MiB buffer whose untouched pages are never faulted in, so RSS ~ used size too).
  put(key, v) {
    const e = { enc: null, ...v };
    this.cache.set(key, e); this.hot(key, e);
    while (this.cache.size > this.cacheMax) this.cache.delete(this.cache.keys().next().value);
  }
  hot(key, e) {
    this.hotKeys = (this.hotKeys || []).filter((k) => k !== key); this.hotKeys.push(key);
    while (this.hotKeys.length > +(env.HOT || 1)) { const k = this.hotKeys.shift(); const x = this.cache.get(k); if (x && x.snap && env.COMPACT !== "0") { x.enc ??= encodeSnapshot(x.snap); x.snap = null; } }
  }
  drop(pred) { for (const k of [...this.cache.keys()]) if (pred(k)) this.cache.delete(k); this.hotKeys = (this.hotKeys || []).filter((k) => this.cache.has(k)); }
  get(key) {
    const e = this.cache.get(key); if (!e) return null;
    if (!e.snap && !e.enc) return null;
    if (!e.snap) e.snap = decodeSnapshot(e.enc);
    this.cache.delete(key); this.cache.set(key, e); this.hot(key, e); return e;
  }
  clear() { this.cache.clear(); this.hotKeys = []; }
  result(r, path, cpu, note) {
    const { done, fail } = verdict(r.full);
    // BUDGET: the engine stopped the run at its guest-instruction budget (ICMAX): not a verdict about the program
    const status = r.why === "budget" ? "BUDGET" : !done ? "TOUT" : fail ? "FAIL" : "ok";
    return { path, status, hash: hashOut(r.full), sig: signature(r.full, status), last: lastLine(r.full), cpu, levelCpu: r.cpu, vms: Math.round(r.info.vms), nsi: r.info.nsi, icEnd: r.info.icEnd, icStart: r.icStart, full: r.full, note, ended: !!note };
  }
}
export function snapDigest(snap) {
  const h = createHash("sha256"); h.update(snap.memory); h.update(String(snap.monotonicMs)); h.update(snap.input ?? new Uint8Array());
  return h.digest("hex").slice(0, 12);
}

// ---------------- failure signatures (function-name stacks) ----------------
// Go panic: "panic: <msg>" + function names of the panicking goroutine (file:line and arguments dropped).
// Go test failure: "--- FAIL: <Test>" + the failure text with numbers normalised. Other failures: last line normalised.
const norm = (t) => t.replace(/0x[0-9a-f]+/gi, "0x#").replace(/\d+(\.\d+)?/g, "#").replace(/\s+/g, " ").trim();
export function goStack(out, maxFrames = 6) {
  const lines = out.split(/\r?\n/);
  const pi = lines.findIndex((l) => /^panic: |^fatal error: /.test(l));
  if (pi < 0) return null;
  const msg = lines[pi].replace(/\s*\[recovered\].*$/, "");
  const fns = []; let created = null;
  let g = lines.findIndex((l, i) => i > pi && /^goroutine \d+ \[/.test(l));
  if (g < 0) return { msg: norm(msg), fns };
  for (let i = g + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^goroutine \d+ \[/.test(l)) break;
    if (/^\s/.test(l)) continue; // file:line
    const cm = /^created by (\S+?)(?: in goroutine \d+)?$/.exec(l.trim());
    if (cm) { created = cm[1]; continue; }
    const fn = l.trim().replace(/\([^()]*\)$/, ""); // drop the argument list "(0x4000..., {...})"
    if (fn && !/\s/.test(fn)) fns.push(fn);
  }
  const app = fns.filter((f) => f !== "panic" && (!/^runtime\./.test(f) || /^runtime\.(chansend|closechan)/.test(f)));
  return { msg: norm(msg), fns: app.slice(0, maxFrames), created };
}
export function signature(out, status) {
  if (status === "ok") return "ok";
  if (status === "BUDGET") return "BUDGET (instruction budget exhausted, no verdict)";
  const st = goStack(out);
  if (st) return [st.msg, ...st.fns.map((f) => f.replace(/^.*\//, "")), st.created ? "created by " + st.created.replace(/^.*\//, "") : ""].filter(Boolean).join(" < ");
  const lines = filt(out);
  const ft = lines.findIndex((l) => /^--- FAIL: /.test(l));
  if (ft >= 0) {
    const name = lines[ft].replace(/^--- FAIL: (\S+).*/, "$1");
    const why = lines.slice(ft + 1).find((l) => /\.go:\d+:/.test(l)) || lines[ft - 1] || "";
    return `FAIL ${name}: ${norm(why.replace(/^\s*\S+\.go:\d+:\s*/, ""))}`;
  }
  if (status === "TOUT") return "TOUT " + norm(lines.slice(-1)[0] || "");
  return status + " " + norm(lines.slice(-1)[0] || "");
}
// function-name oracle: ordered list of "panic: msg" and function names (file:line lines are ignored)
export function fnOracle(file) {
  const want = readFileSync(file, "utf8").split("\n").map((l) => l.replace(/\r$/, "").trim()).filter((l) => l && !/^\S+\.go:\d+$/.test(l))
    .map((w) => (/^(panic|fatal error): /.test(w) ? norm(w) : w.replace(/\(\)?$/, "")));
  return (out) => {
    const st = goStack(out, 1000); if (!st) return false;
    const have = [st.msg, ...st.fns, ...(st.created ? ["created by " + st.created] : [])];
    let i = 0;
    for (const w of want) { while (i < have.length && have[i] !== w) i++; if (i >= have.length) return false; i++; }
    return true;
  };
}
// a recipe string that replays a result: path as compact JSON
export const recipe = (g, path) => JSON.stringify({ initrd: g.initrdPath, args: g.args, mem: g.mem, path: path.map((L) => ({ seed: L.seed, prof: L.prof, ...(L.nominal ? { nominal: true } : {}), ...(L.inherit ? { inherit: L.inherit } : {}), ...(L.at ? { at: L.at } : {}) })) });
