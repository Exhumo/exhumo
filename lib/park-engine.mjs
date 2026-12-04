// park-engine.mjs: lib/engine.mjs for --clock exhumo-park-1 (engine config clock: "park"). Same stdout protocol
// (hdr line, one line per seed, end line), same output hash, verdict, oracle and save rules as the step clock; the
// clock is lib/park.mjs. Boot mode only: the park points are this clock's snapshots.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { installParkClock, parkRun, parkParams, PARK_CLOCK } from "./park.mjs";
import * as Engine from "../engine/index.mjs"; // the engine layer (docs/engine-interface.md)

export async function main(C) {
  const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const realNow = performance.now.bind(performance);
  const STEP = C.step ?? 0.02, JIT = C.jitter ?? 1, JUMP = C.jump ?? 20;
  const PP = parkParams(C);
  const S = installParkClock({ step: STEP, jitter: JIT, jump: JUMP, pp: C.pp || null });
  const cpuS = (c0) => { const c = process.cpuUsage(c0); return (c.user + c.system) / 1e6; };
  try {
    if ((C.mode || "boot") !== "boot") throw new Error(`${PARK_CLOCK} runs in boot mode only`);
    const { assertPinned } = await import("./unkernel-pin.mjs");
    const PINNED = assertPinned();
    const U = await Engine.loadSdk();
    const initrd = readFileSync(C.initrd);
    const MEM = C.mem ?? 256, TMO = C.tmo ?? 300000, REPS = C.reps || 1;
    const cmdline = `console=hvc0 rdinit=/init quiet ${C.kenv || ""} -- /prog ${(C.args || []).join(" ")}`;
    const filt = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
    const verdict = (out) => { const done = out.includes("KA_DONE"); return { done, fail: !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out) }; };
    const oracle = (out) => {
      if (C.match) return new RegExp(C.match, "m").test(out);
      if (!C.oracle?.length) return null;
      let i = 0; for (const p of C.oracle) { const k = out.indexOf(p, i); if (k < 0) return false; i = k + p.length; } return true;
    };
    const signature = (out) => (out.match(/^(panic: .*|fatal error: .*|WARNING: DATA RACE.*|Segmentation fault.*|thread '.*' panicked.*)$/m) || [])[1]?.slice(0, 160) ?? null;
    const failedTests = (out) => [...new Set([...out.matchAll(/^\s*--- FAIL: (\S+)/gm)].map((m) => m[1]))];
    const exitStatus = (out) => { const m = out.match(/KA_DONE status=(\d+)/); return m ? +m[1] : null; };
    const seeds = C.seeds ?? Array.from({ length: C.count ?? 0 }, (_, i) => (C.first ?? 1) + i);
    const unkernelVer = Engine.sdkVersion();
    emit({ hdr: 1, mode: "boot", at: null, snap: null, V: 0, chaos: C.chaos ?? 0, jump: JUMP, step: STEP, jitter: JIT, ...PP, ...(C.pp ? { pp: S.pp.params } : {}), mem: MEM, initrd: createHash("sha256").update(initrd).digest("hex").slice(0, 12), args: C.args || [], node: process.version, unkernel: unkernelVer, unkernelWasm: PINNED.wasmSha256.slice(0, 12), pinned: PINNED.ok, model: PARK_CLOCK, patched: !!globalThis.__unkernelReap, reapV2: !!globalThis.__unkernelReapV2 });
    if (C.outdir) mkdirSync(C.outdir, { recursive: true });
    const tAll = realNow(), cAll = process.cpuUsage(); let n = 0, nfail = 0, matched = false; const done = [];
    for (const seed of seeds) {
      if (C.deadline && process.uptime() > C.deadline) break;
      for (let rep = 0; rep < REPS; rep++) {
        const t0 = realNow(), c0 = process.cpuUsage();
        S.seed(seed); S.chaos = C.chaos ?? 0; S.replay = null;
        const rr = await parkRun({ U, S, initrd, cmdline, mem: MEM, every: PP.park.every, zeroFree: PP.zeroFree, tmo: TMO });
        const out = rr.out;
        const lines = filt(out); const { done: fin, fail } = verdict(out);
        const h = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12);
        const m = oracle(out);
        const status = !fin ? "TOUT" : fail ? "FAIL" : "ok";
        n++; if (status !== "ok") nfail++;
        const rec = { seed, rep, clock: PARK_CLOCK, status, match: m ?? status !== "ok", hash: h, exit: exitStatus(out), sig: signature(out), tests: failedTests(out), secs: +((realNow() - t0) / 1000).toFixed(3), cpu: +cpuS(c0).toFixed(3), vms: Math.round(S.V), reads: S.n, park: PP.park, zeroFree: PP.zeroFree, parks: rr.parks, ...(S.pp ? { pp: S.pp.stats() } : {}), last: lines.slice(-1)[0] || "" };
        if (C.outdir && (C.save === "all" || (C.save !== "none" && (rec.match || status !== "ok")))) {
          const f = join(C.outdir, `seed-${seed}${rep ? `-r${rep}` : ""}.txt`); writeFileSync(f, out); rec.output = f;
        }
        if (C.inline) rec.out = out;
        if (C.memlog) { if (globalThis.gc) { for (let i = 0; i < 3; i++) { globalThis.gc(); await new Promise((r) => setImmediate(r)); } } const mu = process.memoryUsage(); rec.rss = +(mu.rss / 2 ** 20).toFixed(1); rec.ext = +(mu.external / 2 ** 20).toFixed(1); rec.gc = !!globalThis.gc; }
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
}
