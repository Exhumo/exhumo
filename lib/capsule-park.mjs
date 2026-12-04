#!/usr/bin/env node
// capsule-park.mjs: the exhumo-park-1 side of a capsule (opt-in; exhumo capsule / share --snapshots load it).
// One process per call, because the park clock is installed on the process globals (lib/park.mjs).
//
//   node lib/capsule-park.mjs '<json>'
//   capture: { initrd, args, seed, params (schedule parameters, clock exhumo-park-1), keep: K, snapdir, tmo }
//     run 1: the seed with nothing kept: hash, timeline (n = guest clock reads, V = virtual ms), park point count;
//     run 2: the same seed keeping K evenly spaced park points (park-<k>.gz + park-<k>.json in snapdir). Keeping a park
//            point does not change the run (lib/park.mjs: every run passes through every park point), so run 2 must
//            give run 1's hash; the capsule embeds those points for instant seeking.
//   restore: { initrd, args, params, from: { gz, meta } } -> the run from that park point to its end (status, hash).
// stdout: one JSON line.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const C = JSON.parse(process.argv[2]);
const realNow = performance.now.bind(performance); // the host's clock (the park clock replaces performance.now)
const emit = (o) => new Promise((res) => process.stdout.write(JSON.stringify(o) + "\n", res));
const filt = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
const outcome = (out) => {
  const done = out.includes("KA_DONE"), fail = !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out);
  const sig = (out.match(/^(panic: .*|fatal error: .*|WARNING: DATA RACE.*|Segmentation fault.*|thread '.*' panicked.*)$/m) || [])[1]?.slice(0, 160) ?? null;
  return { status: !done ? "TOUT" : fail ? "FAIL" : "ok", sig, hash: createHash("sha256").update(filt(out).join("\n")).digest("hex").slice(0, 12) };
};
try {
  const P = C.params;
  const PK = await import("./park.mjs");
  const S = PK.installParkClock({ step: P.step ?? 0.02, jitter: P.jitter ?? 1, jump: P.jump ?? 4, pp: P.pp || null });
  const { assertPinned } = await import("./unkernel-pin.mjs");
  assertPinned();
  const U = await (await import("../engine/index.mjs")).loadSdk(); // the engine layer (docs/engine-interface.md)
  const PP = PK.parkParams(P);
  const initrd = readFileSync(C.initrd);
  const cmdline = `console=hvc0 rdinit=/init quiet ${P.kenv || ""} -- /prog ${(C.args || []).join(" ")}`;
  const base = { U, S, initrd, cmdline, mem: P.mem ?? 256, every: PP.park.every, zeroFree: PP.zeroFree, tmo: C.tmo ?? 300000 };
  const start = () => { S.seed(+C.seed); S.chaos = P.chaos ?? 0; S.replay = null; };
  const t0 = realNow();
  if (C.from) {
    const from = PK.decodePark(U, readFileSync(C.from.gz), JSON.parse(readFileSync(C.from.meta, "utf8")));
    start(); // the chaos rate and the draw mode; parkRun then loads the point's clock and PRNG state
    const r = await PK.parkRun({ ...base, from });
    await emit({ ...outcome(r.out), why: r.why, reads: S.n, vms: +S.V.toFixed(3), fromRead: from.st.n, ms: Math.round(realNow() - t0) });
    process.exit(0);
  }
  // run 1: nothing kept; the timeline and the park points
  start();
  const chunks = [], vAt = [0], points = []; let prev = 0;
  S.onRead = () => { if ((S.n & 255) === 0) vAt.push(+S.V.toFixed(3)); };
  const r1 = await PK.parkRun({ ...base,
    onData: (o) => { if (o.length > prev) { chunks.push([S.n, +S.V.toFixed(3), o.slice(prev)]); prev = o.length; } },
    onPark: (k, st) => points.push({ k, n: st.n, V: +st.V.toFixed(3) }) });
  S.onRead = null;
  if (r1.out.length > prev) chunks.push([S.n, +S.V.toFixed(3), r1.out.slice(prev)]);
  const o1 = outcome(r1.out), reads = S.n, vms = +S.V.toFixed(3), ms1 = Math.round(realNow() - t0);
  // run 2: keep K evenly spaced points (the last one included)
  const K = Math.max(0, Math.min(+(C.keep ?? 4), points.length));
  const want = new Set(Array.from({ length: K }, (_, i) => points[Math.min(points.length - 1, Math.round(((i + 1) * points.length) / K) - 1)].k));
  const kept = [];
  let o2 = null;
  if (K) {
    mkdirSync(C.snapdir, { recursive: true });
    start();
    const r2 = await PK.parkRun({ ...base, want: (k) => want.has(k),
      onCapture: (k, snap, st, prefix) => { const h = S.hostFree; S.hostFree = true; try {
        const e = PK.encodePark(U, snap, st, prefix, S.jumps, 6);
        const gz = join(C.snapdir, `park-${k}.gz`), meta = join(C.snapdir, `park-${k}.json`);
        writeFileSync(gz, e.gz); writeFileSync(meta, JSON.stringify(e.meta));
        kept.push({ k, n: st.n, V: +st.V.toFixed(3), outLen: st.outLen, raw: e.meta.raw, gzBytes: e.gz.length, digest: e.meta.digest, gz, meta });
      } finally { S.hostFree = h; } } });
    o2 = outcome(r2.out);
  }
  await emit({ ...o1, why: r1.why, reads, vms, chunks, vAt, parks: points.length, every: PP.park.every, zeroFree: PP.zeroFree, kept: kept.sort((a, b) => a.k - b.k), keptRunHash: o2?.hash ?? null, ms: { run: ms1, total: Math.round(realNow() - t0) } });
  process.exit(0);
} catch (e) {
  await emit({ error: String(e?.stack || e) });
  process.exit(3);
}
