// exhumo engine: runs a list of seeds of one initrd in ONE process and prints one JSON line per seed.
// Derived from the fork-mode prototype (same virtual-clock model, same output hash), so seeds/hashes are comparable
// with `fork.mjs` runs that use the same mode/trigger/parameters.
//
//   node lib/engine.mjs '<json config>'
//
// config: { initrd, args[], seeds[] | {first,count}, mode: "boot"|"fork", at: "out:..|line:..|vms:N",
//           chaos, jump, step, jitter, mem, tmo (ms), kenv, snapfile, snapseed, prechaos,
//           oracle: [ordered substrings] | null, match: regex string | null,
//           outdir, save: "none"|"fail"|"all", stopOnMatch: bool, deadline (s), reps,
//           clock: "step" (default, "exhumo-clock-1") | "insn" ("exhumo-clock-2", see clock2.mjs) | "park" ("exhumo-park-1",
//             lib/park-engine.mjs; park: { every, unit: "reads" }, zeroFree),
//           profile: "faithful" | "explore" (sets clock=insn + nsi/nspread/eps/syscost/chaos unless given),
//           nsi, nspread, eps, jmode, repay, idlemax, syscost: "0"|"cal"|"<spec>", syscostScale, csw,
//           memlog: bool (add rss/ext MiB after each seed; after a full GC when node runs with --expose-gc) }
// stdout: {"hdr":1,...} then {"seed":..,"status":"ok|FAIL|TOUT","match":bool,"hash":..} ... then {"end":1,...}
// A seed sets the host randomness and a seeded jitter on the virtual clock, so it picks where the guest kernel's
// timer interrupts (preemptions) fall. The same seed + parameters + initrd + unkernel build => the same run.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyProfile, installInsnClock } from "./clock2.mjs";
import * as Engine from "../engine/index.mjs"; // the engine layer (docs/engine-interface.md)

const C = applyProfile(JSON.parse(process.argv[2]));
// exhumo-park-1 (opt-in): its own engine module; nothing below runs, so the step and insn clocks are untouched
if (C.clock === "park") await (await import("./park-engine.mjs")).main(C);
// --smp (opt-in, exhumo-smp-1): its own engine module (N vCPUs on one thread, lib/smp/detsmp.mjs); nothing below runs
if (C.smp) await (await import("./smp-engine.mjs")).main(C);
const CLOCK = C.clock || "step";
// the clock name recorded with every result: a replay must use the same one
const CLOCK_NAME = CLOCK === "insn" ? (C.profile || "exhumo-clock-2") : "exhumo-clock-1";
const MODE = C.mode || "boot", AT = C.at || null, REPS = C.reps || 1;
const realNow = performance.now.bind(performance); const rst = globalThis.setTimeout;
const M = (1n << 64n) - 1n;
let V = 0, s = 1n, j = 1, CHAOS = 0;
const STEP = C.step ?? 0.02, JIT = C.jitter ?? 1, JUMP = C.jump ?? 20;
const rj = () => { j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; return j / 4294967296; };
// --sick (opt-in, lib/sick.mjs): installed BEFORE the clock below, so the clock wraps the kernel's clock import first and
// the sick-machine model edits the value the guest reads. Absent = never loaded (hashes unchanged).
const SICK = C.sick ? (await import("./sick.mjs")).installSick(C.sick) : null;
if (SICK && (C.mode || "boot") !== "boot") throw new Error("--sick runs in boot mode only: drop --at");
let onClock = null; // deterministic vms: trigger, called synchronously from the guest's clock read
const clk = CLOCK === "insn" ? installInsnClock(C, rj) : null; // exhumo-clock-2: only guest clock reads move time
const vnow = () => (clk ? clk.now() : V);
const setOnClock = (f) => { if (clk) clk.st.onClock = f; else onClock = f; };
if (!clk) {
  performance.now = () => { V += STEP * (1 + JIT * rj()) + (CHAOS && rj() < CHAOS ? JUMP : 0); if (onClock) onClock(); return V; };
  Date.now = () => 1796000000000 + Math.floor(V);
  globalThis.setTimeout = (fn, ms = 0, ...a) => { if (ms > 0 && ms <= 1000) { V += ms; ms = 0; } return rst(fn, ms, ...a); };
}
// one seed's clock + RNG state: base = snapshot { V, ic } or null (fresh boot)
const startSeed = (seed, base, chaos, nominal = false) => { V = base ? base.V : 0; seedRngs(seed); SICK?.setSeed(seed); CHAOS = chaos; if (clk) { clk.reset(base, nominal); clk.setChaos(chaos); } };
crypto.getRandomValues = (a) => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < u.length; i++) { s ^= (s << 13n) & M; s ^= s >> 7n; s ^= (s << 17n) & M; u[i] = Number(s & 255n); } return a; };
let liveKernels = 0; const KREG = new FinalizationRegistry(() => { liveKernels--; }); // memlog: kernels not yet collected
const cpuS = (c0) => { const c = process.cpuUsage(c0); return (c.user + c.system) / 1e6; };
const seedRngs = (seed) => { s = BigInt(seed) * 0x9e3779b97f4a7c15n & M || 1n; j = (seed * 2654435761) >>> 0 || 1; };
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");

const { assertPinned } = await import("./unkernel-pin.mjs");
let PINNED;
try { PINNED = assertPinned(); } catch (e) { emit({ error: String(e.message) }); process.exit(3); }
const U = await Engine.loadSdk();
const { createKernel, encodeSnapshot, decodeSnapshot } = U;
const initrd = readFileSync(C.initrd);
const MEM = C.mem ?? 256, TMO = C.tmo ?? 300000, JITON = C.jit !== false;
const cmdline = `console=hvc0 rdinit=/init quiet ${C.kenv || ""} -- /prog ${(C.args || []).join(" ")}`;

const filt = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
const verdict = (out) => { const done = out.includes("KA_DONE"); return { done, fail: !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out) }; };
const oracle = (out) => {
  if (C.match) return new RegExp(C.match, "m").test(out);
  if (!C.oracle?.length) return null;
  let i = 0; for (const p of C.oracle) { const k = out.indexOf(p, i); if (k < 0) return false; i = k + p.length; } return true;
};
// Python/JavaScript patterns (lib/rt/testout.mjs): only for runtime images (their profile prints the fork marker,
// in boot mode too) and only where the Go/C/Rust patterns find nothing
const { rtTests: rtT, rtSignature: rtS } = await import("./rt/testout.mjs");
const isRt = (out) => /\n@EXHUMO_READY\r?\n/.test(out);
const rtTests = (out) => (isRt(out) ? rtT(out) : []), rtSignature = (out) => (isRt(out) ? rtS(out) : null);
const signature = (out) => (out.match(/^(panic: .*|fatal error: .*|WARNING: DATA RACE.*|Segmentation fault.*|thread '.*' panicked.*)$/m) || [])[1]?.slice(0, 160) ?? rtSignature(out);
const failedTests = (out) => { const go = [...new Set([...out.matchAll(/^\s*--- FAIL: (\S+)/gm)].map((m) => m[1]))]; return go.length ? go : rtTests(out); };
const exitStatus = (out) => { const m = out.match(/KA_DONE status=(\d+)/); return m ? +m[1] : null; };

let fastMods = null;
async function fastModule(restore) {
  if (!fastMods) {
    const { fastKernelBytes } = await import("../engine/fastmod.mjs");
    const bytes = Engine.kernelWasmBytes();
    const extra = [fileURLToPath(import.meta.url), fileURLToPath(new URL("./clock2.mjs", import.meta.url)), fileURLToPath(new URL("./syscost.mjs", import.meta.url))];
    fastMods = { bytes, extra, fastKernelBytes, boot: null, restore: null };
  }
  const k = restore ? "restore" : "boot";
  return (fastMods[k] ??= await WebAssembly.compile(fastMods.fastKernelBytes(fastMods.bytes, { restore, extraFiles: fastMods.extra })));
}
async function runKernel(opts, stopWhen) {
  let out = ""; const dec = new TextDecoder();
  // Reference semantics (shared with the browser gallery and the research engine): createKernel() with only
  // initrd/cmdline/memory. Do NOT pass jit:true or a pre-compiled kernel module: the kernel's boot path reads the
  // (virtual) clock while it compiles unkernel.wasm, so either option shifts every later clock read and changes the run.
  // exhumo-clock-2 only (C.fastmod !== false): the insn clock ignores host-side clock reads, so a pre-compiled kernel
  // module is safe there and the module can be the fast-restore variant (engine/fastmod.mjs: pruned export section, and
  // no start function for restores). Same hashes; restores ~35% cheaper. The step clock keeps the reference semantics.
  if (clk && C.fastmod !== false) opts = { ...opts, kernel: await fastModule(!!opts.restore) };
  // Guest JIT (kwemu blocks -> wasm modules): on by default, as in every published reference. jit:false is another
  // run universe (different hashes for the same seed); it is recorded in the header, and a replay must use the same.
  let vm = await createKernel({ initrd, cmdline, memoryMiB: MEM, jit: JITON, ...opts });
  clk?.attach(vm);
  if (C.memlog) { liveKernels++; KREG.register(vm.kernel ?? vm, 0); }
  let snapP = null;
  const r = await new Promise((res) => {
    const tm = rst(() => res("timeout"), TMO);
    const check = () => { if (!snapP && stopWhen && stopWhen(out)) { snapP = vm.snapshot({ stop: true }); snapP.then(() => { clearTimeout(tm); res("snap"); }, (e) => { clearTimeout(tm); res(e); }); } };
    vm.onOutput((b) => { out += dec.decode(b, { stream: true }); if (out.includes("KA_DONE")) { clearTimeout(tm); res("done"); } else check(); });
    if (stopWhen && AT?.startsWith("vms:")) setOnClock(() => { if (vnow() >= +AT.slice(4)) { setOnClock(null); check(); } });
  });
  setOnClock(null);
  if (r instanceof Error) throw r;
  const snap = r === "snap" ? await snapP : undefined;
  const ic = clk ? clk.icount() : 0, cinfo = clk?.info();
  const ex = vm.exited ?? vm.kernel?.exited; if (ex) await Promise.race([ex, new Promise((r) => rst(r, 3000))]);
  try { await vm.stop?.(); } catch {}
  if (globalThis.__unkernelReap) { globalThis.__unkernelReap(vm.kernel); for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); }
  clk?.detach(); vm = null; // drop our references to the dead instance
  return { out, snap, why: r, ic, cinfo };
}

function snapDigest(snap) {
  const h = createHash("sha256"); h.update(snap.memory); h.update(String(snap.monotonicMs)); h.update(snap.input ?? new Uint8Array());
  return h.digest("hex").slice(0, 12);
}

async function buildSnapshot() {
  if (C.snapfile && existsSync(C.snapfile)) {
    const buf = readFileSync(C.snapfile); const meta = JSON.parse(readFileSync(C.snapfile + ".json", "utf8"));
    const snap = decodeSnapshot(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    if (meta.at !== AT) throw new Error(`snapshot ${C.snapfile} was taken at ${meta.at}, not ${AT}`);
    if ((meta.clock || "step") !== CLOCK || (meta.profile ?? null) !== (C.profile ?? null)) throw new Error(`snapshot ${C.snapfile} was taken with clock ${meta.profile || meta.clock || "step"}, not ${C.profile || CLOCK}`);
    return { snap, prefix: meta.prefix, V: meta.V, ic: meta.ic || 0, digest: snapDigest(snap), at: meta.at };
  }
  startSeed(C.snapseed ?? 0, null, C.prechaos ?? 0, true);
  let stopWhen;
  if (AT.startsWith("out:")) { const m = AT.slice(4); stopWhen = (out) => out.includes(m); }
  else if (AT.startsWith("line:")) { const m = AT.slice(5); stopWhen = (out) => out.includes(`\n${m}\n`) || out.includes(`\n${m}\r\n`) || out.startsWith(`${m}\n`); }
  else if (AT.startsWith("vms:")) { const ms = +AT.slice(4); stopWhen = () => vnow() >= ms; }
  else throw new Error(`trigger must be out:<text>, line:<text> or vms:<ms>, not ${AT}`);
  const { out, snap, why, ic } = await runKernel({}, stopWhen);
  if (!snap) throw new Error(`the trigger ${AT} never fired (run ended: ${why}); last output:\n${out.slice(-2000)}`);
  // snap.monotonicMs = the guest clock at the seal (performance.now() + monoOffset 0): V (step) / visible clock (insn)
  const res = { snap, prefix: out, V: snap.monotonicMs, ic, digest: snapDigest(snap), at: AT };
  if (C.snapfile) {
    writeFileSync(C.snapfile, encodeSnapshot(snap));
    writeFileSync(C.snapfile + ".json", JSON.stringify({ V: res.V, ic: res.ic, clock: CLOCK, profile: C.profile ?? null, prefix: out, at: AT, cmdline, initrd: createHash("sha256").update(initrd).digest("hex") }));
  }
  return res;
}

try {
  const base = MODE === "fork" ? await buildSnapshot() : null;
  const seeds = C.seeds ?? Array.from({ length: C.count ?? 0 }, (_, i) => (C.first ?? 1) + i);
  const initrdSha = createHash("sha256").update(initrd).digest("hex").slice(0, 12);
  const unkernelVer = Engine.sdkVersion();
  emit({ hdr: 1, mode: MODE, at: base?.at ?? null, snap: base?.digest ?? null, V: base?.V ?? 0, chaos: C.chaos ?? 0, jump: JUMP, ...(clk ? { clock: "insn", profile: C.profile ?? null, ...clk.config } : { step: STEP, jitter: JIT }), mem: MEM, initrd: initrdSha, args: C.args || [], node: process.version, unkernel: unkernelVer, unkernelWasm: PINNED.wasmSha256.slice(0, 12), pinned: PINNED.ok, model: clk ? "exhumo-clock-2" : "exhumo-clock-1", patched: !!globalThis.__unkernelReap, reapV2: !!globalThis.__unkernelReapV2, jit: JITON, jitDet: !!globalThis.__unkernelJitDet, ...(SICK ? { sick: SICK.header } : {}) });
  if (C.outdir) mkdirSync(C.outdir, { recursive: true });
  const tAll = realNow(), cAll = process.cpuUsage(); let n = 0, nfail = 0, done = [], matched = false;
  for (const seed of seeds) {
    if (C.deadline && process.uptime() > C.deadline) break;
    for (let rep = 0; rep < REPS; rep++) {
      const t0 = realNow(), c0 = process.cpuUsage();
      let out;
      startSeed(seed, base, C.chaos ?? 0);
      const rr = await runKernel(base ? { restore: base.snap } : {});
      out = (base ? base.prefix : "") + rr.out;
      const lines = filt(out); const { done: fin, fail } = verdict(out);
      const h = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12);
      const m = oracle(out);
      const status = !fin ? "TOUT" : fail ? "FAIL" : "ok";
      n++; if (status !== "ok") nfail++;
      const rec = { seed, rep, clock: CLOCK_NAME, status, match: m ?? status !== "ok", hash: h, exit: exitStatus(out), sig: signature(out), tests: failedTests(out), secs: +((realNow() - t0) / 1000).toFixed(3), cpu: +cpuS(c0).toFixed(3), vms: Math.round(vnow()), ...(clk ? { nsi: +rr.cinfo.nsi.toFixed(4), sysMs: rr.cinfo.sysMs, ...(rr.cinfo.pp ? { pp: rr.cinfo.pp } : {}) } : {}), last: lines.slice(-1)[0] || "", ...(SICK ? { sick: SICK.stats() } : {}) };
      if (C.outdir && (C.save === "all" || (C.save !== "none" && (rec.match || status !== "ok")))) {
        const f = join(C.outdir, `seed-${seed}${rep ? `-r${rep}` : ""}.txt`); writeFileSync(f, out); rec.output = f;
      }
      if (C.inline) rec.out = out;
      if (C.memlog) { // diagnostics (leak regression test): host memory after this seed's kernel was reaped
        if (globalThis.gc) { for (let i = 0; i < 3; i++) { globalThis.gc(); await new Promise((r) => setImmediate(r)); } }
        const mu = process.memoryUsage(); rec.rss = +(mu.rss / 2 ** 20).toFixed(1); rec.ext = +(mu.external / 2 ** 20).toFixed(1); rec.live = liveKernels; rec.gc = !!globalThis.gc;
      }
      emit(rec);
      if (rep === 0) done.push(seed);
      if (rec.match) matched = true;
    }
    if (C.stopOnMatch && matched) break;
  }
  emit({ end: 1, done: done.length, runs: n, fail: nfail, wall: +((realNow() - tAll) / 1000).toFixed(2), cpu: +cpuS(cAll).toFixed(2), rss: process.memoryUsage().rss >> 20 });
  process.exit(0);
} catch (e) {
  emit({ error: String(e?.stack || e) });
  process.exit(3);
}
