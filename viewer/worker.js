// worker.js: the viewer's engine thread (a module worker). It installs the capsule's clock before the engine loads,
// then runs the capsule's seed with replay-core.js, the same code `exhumo share` runs in Node to record the timeline.
// Messages in:  { type: "init", sdk, kernel (bytes of unkernel.wasm), initrd (bytes of the image), capsule, smpKernel?,
//                 smpRewritten? (the rewritten SMP kernel from an earlier run of the page: re-runs skip the rewrite) }
//               { type: "run", stopAt?: { reads } }
// Messages out: { type: "ready", smp? } { type: "out", chunks } { type: "result", r } { type: "error", message }
import { installFor, runCapsule, engineOf } from "./replay-core.js";

const LIB = new URL("../lib/", import.meta.url); // lib/clock2.mjs, lib/pp.mjs, lib/smp/core.mjs (and ../engine/smp/*): copied there by exhumo share
let E = null, capsule = null;
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      capsule = m.capsule;
      const kind = engineOf(capsule.params);
      await installFor(capsule.params, { lib: LIB }); // before the engine module loads: it must see the virtual clock from the start
      // The guest JIT's host frees compiled blocks through a FinalizationRegistry; with one, how many are still
      // uncollected (V8's GC timing) decides when it "nudges" the GC and, on an unpatched engine, adds clock reads.
      // Without one it never nudges and never refuses a compile: the same clock reads as exhumo's patched engine in
      // Node (lib/patch-unkernel.mjs), whatever the browser's GC does, and whether or not this engine copy is patched.
      try { delete self.FinalizationRegistry; } catch {}
      if (typeof self.FinalizationRegistry === "function") self.FinalizationRegistry = undefined;
      let smp = null;
      if (kind === "smp") {
        const { makeSmpBoot } = await import("./smp-web.js");
        smp = await makeSmpBoot({ sdk: m.sdk, lib: LIB, kernelBytes: m.kernel, expectSha: m.smpKernel || null, rewritten: m.smpRewritten || null });
      }
      const { createKernel } = await import(m.sdk);
      E = { createKernel, initrd: m.initrd, browser: true };
      if (kind === "clock1") {
        // the kernel goes in as a URL, so the engine takes its usual load path (a precompiled module would read the
        // clock a different number of times, and the run would not be the reporter's run)
        E.kernel = URL.createObjectURL(new Blob([m.kernel], { type: "application/wasm" }));
      } else if (kind === "insn") {
        // the insn clock ignores host-side clock reads: a module compiled here is what lib/engine.mjs hands over too
        E.kernelModule = await WebAssembly.compile(m.kernel);
      } else if (kind === "smp") E.bootSmp = smp.boot;
      self.postMessage({ type: "ready", smp: smp ? { sha: smp.sha, ms: smp.ms, rewritten: smp.rewritten } : null });
    } else if (m.type === "run") {
      let pend = [], last = 0;
      const flush = () => { if (pend.length) { self.postMessage({ type: "out", chunks: pend }); pend = []; } };
      const r = await runCapsule(capsule, E, {
        stopAt: m.stopAt, tmo: m.tmo,
        onChunk: (text, n, V) => { pend.push([n, +V.toFixed(3), text]); const t = Date.now(); if (pend.length > 8 || t !== last) { last = t; flush(); } },
      });
      flush();
      const { out, ...rest } = r;
      self.postMessage({ type: "result", id: m.id, r: { ...rest, out } });
    }
  } catch (err) {
    self.postMessage({ type: "error", id: m.id, message: String(err?.message || err), stack: String(err?.stack || "") });
  }
};
