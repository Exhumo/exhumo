// smp-engine.mjs: the engine for --smp (clock exhumo-smp-1, lib/smp.mjs). Same protocol as engine.mjs: one JSON header,
// one record per seed, one end line. Every seed boots the SMP kernel with N vCPUs on this thread (lib/smp/detsmp.mjs).
// config: { initrd, args, seeds, smp: {cpus,qmin,qmax,nsi,nsk,eps}, mem, kenv, tmo, oracle, match, outdir, save, reps,
//           stopOnMatch, deadline, inline }
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { SMP_CLOCK, parseSMP } from "./smp.mjs";
import * as Engine from "../engine/index.mjs"; // the engine layer (docs/engine-interface.md)

const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const filt = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
const verdict = (out) => { const done = out.includes("KA_DONE"); return { done, fail: !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out) }; };
const signature = (out) => (out.match(/^(panic: .*|fatal error: .*|WARNING: DATA RACE.*|Segmentation fault.*|thread '.*' panicked.*)$/m) || [])[1]?.slice(0, 160) ?? null;
const failedTests = (out) => [...new Set([...out.matchAll(/^\s*--- FAIL: (\S+)/gm)].map((m) => m[1]))];
const exitStatus = (out) => { const m = out.match(/KA_DONE status=(\d+)/); return m ? +m[1] : null; };
const cpuS = (c0) => { const c = process.cpuUsage(c0); return (c.user + c.system) / 1e6; };

export async function main(C) {
  try {
    const smp = parseSMP(C.smp);
    if (!smp) throw new Error("smp-engine: no smp parameters");
    if ((C.mode || "boot") !== "boot" || C.at) throw new Error(`--smp runs in boot mode only (no --at)`);
    const { assertPinned } = await import("./unkernel-pin.mjs");
    const PINNED = assertPinned();
    const { boot, smpModule } = await import("./smp/detsmp.mjs");
    const oracle = (out) => {
      if (C.match) return new RegExp(C.match, "m").test(out);
      if (!C.oracle?.length) return null;
      let i = 0; for (const p of C.oracle) { const k = out.indexOf(p, i); if (k < 0) return false; i = k + p.length; } return true;
    };
    const initrd = readFileSync(C.initrd);
    const MEM = C.mem ?? 256, TMO = C.tmo ?? 300000, REPS = C.reps || 1;
    // GOMAXPROCS follows the vCPU count unless kenv sets it (the cmdline is part of a run's identity: keep its form)
    const gomax = /(^|\s)GOMAXPROCS=/.test(C.kenv || "") ? "" : `GOMAXPROCS=${smp.cpus}`;
    const kenv = `${C.kenv || ""} ${gomax}`;
    const cmdline = `console=hvc0 rdinit=/init quiet ${kenv} -- /prog ${(C.args || []).join(" ")}`;
    const seeds = C.seeds ?? Array.from({ length: C.count ?? 0 }, (_, i) => (C.first ?? 1) + i);
    const unkernelVer = Engine.sdkVersion();
    const kmod = await smpModule();
    emit({ hdr: 1, mode: "boot", at: null, snap: null, V: 0, clock: SMP_CLOCK, smp, mem: MEM, kenv: kenv.trim(), initrd: createHash("sha256").update(initrd).digest("hex").slice(0, 12), args: C.args || [], node: process.version, unkernel: unkernelVer, unkernelWasm: PINNED.wasmSha256.slice(0, 12), smpKernel: kmod.sha, pinned: PINNED.ok, model: SMP_CLOCK, patched: !!globalThis.__unkernelReap, reapV2: !!globalThis.__unkernelReapV2, jit: false });
    if (C.outdir) mkdirSync(C.outdir, { recursive: true });
    const tAll = performance.now(), cAll = process.cpuUsage(); let n = 0, nfail = 0, done = 0, matched = false;
    for (const seed of seeds) {
      if (C.deadline && process.uptime() > C.deadline) break;
      for (let rep = 0; rep < REPS; rep++) {
        const t0 = performance.now(), c0 = process.cpuUsage();
        let onDl = null;
        const { vm, S } = await boot({ seed, ...smp, initrd, cmdline, memoryMiB: MEM, deadline: performance.now() + TMO, onDeadline: () => onDl?.() });
        let out = ""; const dec = new TextDecoder();
        const why = await new Promise((res) => {
          const tm = setTimeout(() => res("timeout"), TMO); onDl = () => { clearTimeout(tm); res("timeout"); };
          vm.onOutput((b) => { out += dec.decode(b, { stream: true }); if (/KA_DONE status=\d+\r?\n/.test(out)) { clearTimeout(tm); res("done"); } });
        });
        try { await vm.stop?.(); } catch {}
        if (globalThis.__unkernelReap) { globalThis.__unkernelReap(vm.kernel); for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); }
        const lines = filt(out); const { done: fin, fail } = verdict(out);
        const h = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12);
        const m = oracle(out);
        const status = !fin ? "TOUT" : fail ? "FAIL" : "ok";
        n++; if (status !== "ok") nfail++;
        const rec = { seed, rep, clock: SMP_CLOCK, status, match: m ?? status !== "ok", hash: h, exit: exitStatus(out), sig: signature(out), tests: failedTests(out), secs: +((performance.now() - t0) / 1000).toFixed(3), cpu: +cpuS(c0).toFixed(3), vms: Math.round(S.G), smpStats: { switches: S.st.switches, slices: S.st.slices, forced: S.st.forced, ...(S.host?.st.ops || S.host?.st.at ? { host: S.host.st } : {}) }, last: lines.slice(-1)[0] || "" };
        if (why === "timeout") rec.why = "timeout";
        if (C.outdir && (C.save === "all" || (C.save !== "none" && (rec.match || status !== "ok")))) {
          const f = join(C.outdir, `seed-${seed}${rep ? `-r${rep}` : ""}.txt`); writeFileSync(f, out); rec.output = f;
        }
        if (C.inline) rec.out = out;
        emit(rec);
        if (rep === 0) done++;
        if (rec.match) matched = true;
      }
      if (C.stopOnMatch && matched) break;
    }
    emit({ end: 1, done, runs: n, fail: nfail, wall: +((performance.now() - tAll) / 1000).toFixed(2), cpu: +cpuS(cAll).toFixed(2), rss: process.memoryUsage().rss >> 20 });
    process.exit(0);
  } catch (e) {
    emit({ error: String(e?.stack || e) });
    process.exit(3);
  }
}
