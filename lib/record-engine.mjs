// exhumo record engine: one boot-mode seed under exhumo-clock-1 (the clock model of lib/engine.mjs: same RNG streams,
// same output hash), with goroutine probes. At each probe time the host reads every goroutine of the Go program
// straight from guest memory (allgs, status, wait reason, saved registers, frame-pointer unwind) inside a clock read
// made by a thread of the program. Nothing runs in the guest, so probing does not change the run: the recording's
// final hash must equal the hunt's hash for the same seed (lib/record.mjs checks it).
//
//   node lib/record-engine.mjs '<json config>'
//   config: { initrd, args[], seed, chaos, jump, step, jitter, mem, tmo (ms), kenv, probes: [V ms...], layout,
//             clock: "park" + park, zeroFree, verify, forks, forkPoints, forkCheck, snapdir, keep (exhumo-park-1) }
//   stdout: one JSON document { hash, status, sig, out, Vend, reads, probes: [{ at, V, reads, outLen, cur, gs }] }
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as Engine from "../engine/index.mjs"; // the engine layer (docs/engine-interface.md)

const C = JSON.parse(process.argv[2]);
const realNow = performance.now.bind(performance); const rst = globalThis.setTimeout;
const M = (1n << 64n) - 1n;
let V = 0, s = 1n, j = 1, CHAOS = 0, reads = 0;
const STEP = C.step ?? 0.02, JIT = C.jitter ?? 1, JUMP = C.jump ?? 4;
const rj = () => { j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; return j / 4294967296; };
let onClock = null;
// exhumo-park-1 (config clock "park"): lib/park.mjs is the clock; see recordPark() below
const PARKM = C.clock === "park";
const PK = PARKM ? await import("./park.mjs") : null;
const S = PARKM ? PK.installParkClock({ step: STEP, jitter: JIT, jump: JUMP }) : null;
if (S) S.onRead = () => { V = S.V; reads = S.n; if (onClock) onClock(); };
else {
performance.now = () => { V += STEP * (1 + JIT * rj()) + (CHAOS && rj() < CHAOS ? JUMP : 0); reads++; if (onClock) onClock(); return V; };
Date.now = () => 1796000000000 + Math.floor(V);
globalThis.setTimeout = (fn, ms = 0, ...a) => { if (ms > 0 && ms <= 1000) { V += ms; ms = 0; } return rst(fn, ms, ...a); };
crypto.getRandomValues = (a) => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < u.length; i++) { s ^= (s << 13n) & M; s ^= s >> 7n; s ^= (s << 17n) & M; u[i] = Number(s & 255n); } return a; };
}
const seedRngs = (seed) => { s = BigInt(seed) * 0x9e3779b97f4a7c15n & M || 1n; j = (seed * 2654435761) >>> 0 || 1; };
const emit = (o) => process.stdout.write(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? "0x" + v.toString(16) : v)) + "\n");

// ---- guest introspection: the kernel's wasm instance and memory (read only) ----
let inst = null, MEMORY = null;
const findMem = (imp) => { for (const m of Object.values(imp || {})) for (const v of Object.values(m || {})) if (v instanceof WebAssembly.Memory) return v; };
const oi = WebAssembly.instantiate;
WebAssembly.instantiate = async function (...a) { const r = await oi.apply(this, a); const i = r.instance || r; if (i.exports?.current && i.exports?.kw_user_addr) { inst = i; MEMORY = findMem(a[1]); } return r; };
const COMM = 1448, STACK = 0x20, REGS = 0x3cb0; // task_struct.comm, task_struct.stack, pt_regs at the kernel stack top
const UMAX = 0x0001000000000000n;
function curTask() {
  const e = inst.exports, dv = new DataView(MEMORY.buffer), u8 = new Uint8Array(MEMORY.buffer);
  const task = Number(e.current.value); let comm = "";
  for (let i = 0; i < 16 && u8[task + COMM + i]; i++) comm += String.fromCharCode(u8[task + COMM + i]);
  let tid = -1; try { tid = e.__task_pid_nr_ns(BigInt(task), 0, 0n); } catch {}
  const r = { comm, tid };
  const stk = Number(dv.getBigUint64(task + STACK, true));
  if (stk) { const pr = stk + REGS; const reg = (k) => dv.getBigUint64(pr + 8 * k, true); const pc = reg(32); if (pc && pc < UMAX) Object.assign(r, { pc, lr: reg(30), fp: reg(29), x28: reg(28) }); }
  return r;
}
const rd64 = (a) => { try { const w = Number(inst.exports.kw_user_addr(a, 8n, 0)); return w ? new DataView(MEMORY.buffer).getBigUint64(w, true) : null; } catch { return null; } };
const rd32 = (a) => { const v = rd64(a & ~7n); return v === null ? null : Number((v >> (8n * (a & 7n))) & 0xffffffffn); };
const rd8 = (a) => { const v = rd64(a & ~7n); return v === null ? null : Number((v >> (8n * (a & 7n))) & 0xffn); };
function rdStr(p, n) { let t = ""; for (let i = 0n; i < BigInt(Math.min(n, 80)); i++) { const c = rd8(p + i); if (c === null) break; t += String.fromCharCode(c); } return t; }
const unwind = (pc, lr, fp, max = 32) => { const fr = [pc + 1n]; // +1: the symbolizer looks up pc-1 (right for return addresses)
  if (lr) fr.push(lr); for (let k = 0; k < max && fp && fp < UMAX; k++) { const ra = rd64(fp + 8n), nfp = rd64(fp); if (!ra) break; fr.push(ra); if (!nfp || nfp <= fp) break; fp = nfp; } return fr; };
const GST = ["idle", "runnable", "running", "syscall", "waiting", "moribund", "dead", "enqueue", "copystack", "preempted"];
function goroutines(GL, cur) {
  const G = GL.g, B = GL.gobuf, S = GL.sym;
  const allgs = rd64(BigInt(S["runtime.allgs"])), n = Number(rd64(BigInt(S["runtime.allglen"])) ?? 0n);
  if (!allgs || !n) return null;
  let curg = null; if (cur.x28) { const m = rd64(cur.x28 + BigInt(G.m)); if (m) curg = rd64(m + BigInt(GL.m.curg)); }
  const wrs = new Map(), list = [];
  for (let i = 0; i < n && i < 20000; i++) {
    const g = rd64(allgs + BigInt(8 * i)); if (!g) continue;
    const st = rd32(g + BigInt(G.atomicstatus)); if (st === null) continue;
    const status = st & ~0x1000; if (status === 6) continue; // dead
    const goid = Number(rd64(g + BigInt(G.goid)) ?? 0n);
    const wr = rd8(g + BigInt(G.waitreason)) ?? 0;
    if (!wrs.has(wr)) { const p = rd64(BigInt(S["runtime.waitReasonStrings"]) + BigInt(16 * wr)), l = Number(rd64(BigInt(S["runtime.waitReasonStrings"]) + BigInt(16 * wr + 8)) ?? 0n); wrs.set(wr, p ? rdStr(p, l) : ""); }
    const oncpu = curg !== null && g === curg;
    let pcs;
    if (oncpu && cur.pc) pcs = unwind(cur.pc, cur.lr, cur.fp);
    else { const sb = g + BigInt(G.sched); const pc = rd64(sb + BigInt(B.pc)), lr = rd64(sb + BigInt(B.lr)), bp = rd64(sb + BigInt(B.bp)); pcs = pc ? unwind(pc, lr || 0n, bp || 0n) : []; }
    const gopc = rd64(g + BigInt(G.gopc)) ?? 0n;
    list.push({ goid, status: GST[status] ?? String(status), wait: status === 4 ? wrs.get(wr) : "", oncpu, pcs, gopc });
  }
  list.sort((a, b) => a.goid - b.goid);
  return list;
}

const { assertPinned } = await import("./unkernel-pin.mjs");
try { assertPinned(); } catch (e) { emit({ error: String(e.message) }); process.exit(3); }
const { createKernel } = await Engine.loadSdk();
const initrd = readFileSync(C.initrd);
const cmdline = `console=hvc0 rdinit=/init quiet ${C.kenv || ""} -- /prog ${(C.args || []).join(" ")}`;
const filt = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
const verdict = (out) => { const done = out.includes("KA_DONE"); return { done, fail: !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out) }; };
const SIGRE = /panic: .*|fatal error: .*|--- FAIL: \S+|BUG.*/;

const sigOf = (status, lines) => { const l = lines.find((x) => SIGRE.test(x)); return status + (l ? "|" + l.match(SIGRE)[0].replace(/\(.*\)/, "").replace(/0x[0-9a-f]+/g, "0x#").trim() : ""); };
const outcome = (out) => { const { done, fail } = verdict(out); const lines = filt(out); const status = !done ? "TOUT" : fail ? "FAIL" : "ok"; return { status, sig: sigOf(status, lines), hash: createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12) }; };
const cpuS = (c0) => { const c = process.cpuUsage(c0); return +((c.user + c.system) / 1e6).toFixed(2); };

// exhumo-park-1: the recorded run keeps the memory of every park point (in this process, gzipped); keeping it does not
// change the run, so the recording IS the run a hunt makes for this seed. Then, one guest at a time:
//   plain: the same seed without keeping anything (its hash must be the recording's);
//   restores (C.verify: park indices): restore the point, run to the end: the recording's hash, the recording's reads;
//   forks (C.forks seeds at C.forkPoints): restore the point with the PRNG streams of fork seed f switched there;
//   fork checks (the first C.forkCheck fork seeds of each point): the same fork from boot (switch at the point).
// C.snapdir: write the kept points (park-<k>.gz + park-<k>.json; C.keep: "all" or every M-th point).
async function recordPark() {
  const U = await Engine.loadSdk(); const PP = PK.parkParams(C);
  const base = { U, S, initrd, cmdline, mem: C.mem ?? 256, every: PP.park.every, zeroFree: PP.zeroFree, tmo: C.tmo ?? 300000 };
  const say = (m) => process.stderr.write(m + "\n");
  const t0 = realNow(), c0 = process.cpuUsage();
  S.seed(+C.seed); S.chaos = C.chaos ?? 0; S.replay = null;
  const prb = [...(C.probes || [])].sort((a, b) => a - b); let pi = 0; const probes = [];
  const GL = C.layout || null; let out = "";
  onClock = () => {
    if (pi < prb.length && V >= prb[pi] && GL && inst) {
      const c = curTask();
      if (c.comm === "prog" && c.pc) { probes.push({ at: prb[pi], V, reads, outLen: out.length, cur: { tid: c.tid, pc: c.pc }, gs: goroutines(GL, c) }); while (pi < prb.length && prb[pi] <= V) pi++; }
    }
  };
  const points = [], caps = new Map(), outTimes = []; let encCpu = 0; // outTimes: [output length, virtual ms] at each new line
  const r = await PK.parkRun({ ...base, want: () => true,
    onData: (o) => { if (o.lastIndexOf("\n") >= out.length) outTimes.push([o.length, +S.V.toFixed(3)]); out = o; },
    onPark: (k, st) => points.push({ k, n: st.n, V: st.V, outLen: st.outLen }),
    onCapture: (k, snap, st, prefix) => { const e0 = process.cpuUsage(); S.hostFree = true; try { caps.set(k, PK.encodePark(U, snap, st, prefix, S.jumps, 1)); } finally { S.hostFree = false; } encCpu += cpuS(e0); } });
  onClock = null; out = r.out;
  const rec = outcome(out), recReads = S.n, Vend = S.V, recCpu = cpuS(c0), recWall = +((realNow() - t0) / 1000).toFixed(2);
  for (const p of points) { const c = caps.get(p.k); if (c) Object.assign(p, { raw: c.meta.raw, gz: c.gz.length, digest: c.meta.digest }); }
  say(`recorded: ${rec.status} hash ${rec.hash}, ${recReads} reads, ${points.length} park points kept (${(points.reduce((a, p) => a + (p.gz || 0), 0) / 1e6).toFixed(1)} MB gzipped)`);
  // the same seed, nothing kept
  S.seed(+C.seed); S.chaos = C.chaos ?? 0; const pc0 = process.cpuUsage();
  const pr = await PK.parkRun(base); const plain = { ...outcome(pr.out), reads: S.n, cpu: cpuS(pc0) };
  say(`plain run: hash ${plain.hash} ${plain.hash === rec.hash && plain.reads === recReads ? "== recorded" : "!= recorded"}`);
  const dec = (k) => PK.decodePark(U, caps.get(k).gz, caps.get(k).meta);
  const ks = points.map((p) => p.k).filter((k) => caps.has(k));
  const pick = (spec) => (spec === "all" ? ks : spec === "none" || !spec ? [] : String(spec).startsWith("every:") ? ks.filter((k) => k % +String(spec).slice(6) === 0 || k === ks[ks.length - 1]) : String(spec).split(",").map(Number).filter((k) => caps.has(k)));
  const restores = [];
  for (const k of pick(C.verify ?? "all")) {
    const q0 = process.cpuUsage(); const x = await PK.parkRun({ ...base, from: dec(k) }); const o = outcome(x.out);
    restores.push({ k, atRead: caps.get(k).meta.st.n, hash: o.hash, reads: S.n, same: o.hash === rec.hash && S.n === recReads, cpu: cpuS(q0) });
  }
  say(`restores: ${restores.filter((x) => x.same).length}/${restores.length} give the recorded hash`);
  const forks = {}, forkChecks = []; const F = +(C.forks || 0);
  if (F > 0) for (const k of pick(C.forkPoints ?? "all")) {
    const from = dec(k); forks[k] = [];
    for (let f = 1; f <= F; f++) {
      const q0 = process.cpuUsage(); const x = await PK.parkRun({ ...base, from, reseed: { k, seed: f } }); const o = outcome(x.out);
      forks[k].push([f, o.status, o.sig, o.hash, +S.V.toFixed(1), S.n, cpuS(q0)]);
      if (f <= (C.forkCheck ?? 1)) {
        S.seed(+C.seed); S.chaos = C.chaos ?? 0; const b0 = process.cpuUsage();
        const b = await PK.parkRun({ ...base, reseed: { k, seed: f } }); const ob = outcome(b.out);
        forkChecks.push({ k, seed: f, snap: o.hash, boot: ob.hash, same: ob.hash === o.hash, cpuSnap: forks[k][forks[k].length - 1][6], cpuBoot: cpuS(b0) });
      }
    }
    say(`forks at park point ${k}: ${forks[k].map((x) => x[1]).join(" ")}`);
  }
  const written = [];
  if (C.snapdir) {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(C.snapdir, { recursive: true });
    const keep = C.keep ?? "all";
    for (const k of pick(keep === "all" ? "all" : `every:${keep}`)) { writeFileSync(`${C.snapdir}/park-${k}.gz`, caps.get(k).gz); writeFileSync(`${C.snapdir}/park-${k}.json`, JSON.stringify({ ...caps.get(k).meta, clock: PK.PARK_CLOCK, ...PP, seed: +C.seed, chaos: C.chaos, jump: JUMP, step: STEP, jitter: JIT, mem: C.mem ?? 256 })); written.push(k); }
  }
  caps.clear();
  // a large document: exit only once it is written (process.exit can cut a pending pipe write)
  const doc = JSON.stringify({ ...rec, why: r.why, out, Vend, reads: recReads, wall: recWall, cpu: recCpu, probes,
    park: { clock: PK.PARK_CLOCK, ...PP, points, outTimes, encCpu: +encCpu.toFixed(2), plain, restores, forks, forkChecks, written, snapdir: C.snapdir || null } }, (k, v) => (typeof v === "bigint" ? "0x" + v.toString(16) : v)) + "\n";
  await new Promise((res) => process.stdout.write(doc, res));
  process.exit(0);
}

try {
  if (PARKM) await recordPark();
  V = 0; seedRngs(+C.seed); CHAOS = C.chaos ?? 0;
  const t0 = realNow(), c0 = process.cpuUsage();
  let out = ""; const dec = new TextDecoder();
  // same createKernel() arguments as lib/engine.mjs: the kernel's boot reads the virtual clock while it compiles
  // unkernel.wasm, so any other option would shift every later clock read
  const vm = await createKernel({ initrd, cmdline, memoryMiB: C.mem ?? 256 });
  const prb = [...(C.probes || [])].sort((a, b) => a - b); let pi = 0; const probes = [];
  const GL = C.layout || null;
  onClock = () => {
    if (pi < prb.length && V >= prb[pi] && GL && inst) {
      const c = curTask();
      if (c.comm === "prog" && c.pc) { probes.push({ at: prb[pi], V, reads, outLen: out.length, cur: { tid: c.tid, pc: c.pc }, gs: goroutines(GL, c) }); while (pi < prb.length && prb[pi] <= V) pi++; }
    }
  };
  const why = await new Promise((res) => {
    const tm = rst(() => res("timeout"), C.tmo ?? 300000);
    vm.onOutput((b) => { out += dec.decode(b, { stream: true }); if (out.includes("KA_DONE")) { clearTimeout(tm); res("done"); } });
  });
  onClock = null;
  const ex = vm.exited ?? vm.kernel?.exited; if (ex) await Promise.race([ex, new Promise((r) => rst(r, 3000))]);
  try { await vm.stop?.(); } catch {}
  const { done, fail } = verdict(out);
  const lines = filt(out); const l = lines.find((x) => SIGRE.test(x));
  const status = !done ? "TOUT" : fail ? "FAIL" : "ok";
  const sig = status + (l ? "|" + l.match(SIGRE)[0].replace(/\(.*\)/, "").replace(/0x[0-9a-f]+/g, "0x#").trim() : "");
  const hash = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12);
  const cu = process.cpuUsage(c0);
  emit({ hash, status, sig, why, out, Vend: V, reads, wall: +((realNow() - t0) / 1000).toFixed(2), cpu: +((cu.user + cu.system) / 1e6).toFixed(2), probes });
  process.exit(0);
} catch (e) {
  emit({ error: String(e?.stack || e) });
  process.exit(3);
}
