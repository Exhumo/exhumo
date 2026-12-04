// park-check.mjs: validate exhumo-park-1 on an image (one guest at a time).
//   node tools/park-check.mjs '<json>'
//   { initrd, args[], seeds[], every, zeroFree, chaos, jump, step, jitter, mem, tmo (ms), caps: "all" | [idx..],
//     reps (uninterrupted runs per seed, for determinism), forkSeeds: [..], forkAt: [k..] (fork: snapshot vs boot) }
// Per seed, one JSON line: the uninterrupted run (no memory kept), the recording run (memory kept at the chosen park
// points), and each kept point restored and run to the end. Every hash must equal the uninterrupted hash.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { installParkClock, parkRun } from "../lib/park.mjs";
import * as Engine from "../engine/index.mjs"; // the engine layer (docs/engine-interface.md)

const C = { every: 4000, zeroFree: true, chaos: 0.05, jump: 4, step: 0.02, jitter: 1, mem: 256, tmo: 120000, caps: "all", reps: 1, ...JSON.parse(process.argv[2]) };
const S = installParkClock(C);
const U = await Engine.loadSdk();
const initrd = readFileSync(C.initrd);
const cmdline = `console=hvc0 rdinit=/init quiet ${C.kenv || ""} -- /prog ${(C.args || []).join(" ")}`;
const filt = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
const hashOf = (out) => createHash("sha256").update(filt(out).join("\n")).digest("hex").slice(0, 12);
const statusOf = (out) => (!out.includes("KA_DONE") ? "TOUT" : /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out) ? "FAIL" : "ok");
const base = { U, S, initrd, cmdline, mem: C.mem, every: C.every, zeroFree: C.zeroFree, tmo: C.tmo };
async function run(seed, extra = {}) {
  if (!extra.from) S.seed(seed);
  S.chaos = C.chaos; S.replay = null;
  const r = await parkRun({ ...base, ...extra });
  return { hash: hashOf(r.out), status: statusOf(r.out), reads: S.n, V: +S.V.toFixed(1), parks: r.parks, cpu: r.cpu, reCpu: r.reCpu, ckCpu: r.ckCpu, jumps: S.jumps.slice() };
}
for (const seed of C.seeds) {
  const line = { seed, every: C.every, zeroFree: C.zeroFree };
  const plain = []; for (let k = 0; k < C.reps; k++) plain.push(await run(seed));
  const P = plain[0]; line.plain = { hash: P.hash, status: P.status, reads: P.reads, parks: P.parks, cpu: P.cpu, reCpu: P.reCpu };
  line.det = plain.every((x) => x.hash === P.hash && x.reads === P.reads); if (C.reps > 1) line.reps = plain.map((x) => x.hash);
  const caps = new Map();
  const want = C.caps === "all" ? () => true : (i) => C.caps.includes(i);
  const R = await run(seed, { want, onCapture: (idx, snap, st, prefix) => caps.set(idx, { snap, st, prefix }) });
  line.rec = { hash: R.hash, reads: R.reads, cpu: R.cpu, kept: caps.size, same: R.hash === P.hash && R.reads === P.reads };
  for (const c of caps.values()) c.jumps = R.jumps;
  line.restores = [];
  for (const [idx, c] of [...caps].sort((a, b) => a[0] - b[0])) {
    const x = await run(seed, { from: c });
    line.restores.push({ idx, atRead: c.st.n, hash: x.hash, reads: x.reads, cpu: x.cpu, ckCpu: x.ckCpu, same: x.hash === P.hash && x.reads === P.reads });
  }
  if (C.forkSeeds?.length) {
    line.forks = [];
    for (const k of C.forkAt || []) {
      const c = caps.get(k); if (!c) continue;
      for (const fs of C.forkSeeds) {
        const b = await run(seed, { reseed: { k, seed: fs } }); const y = await run(seed, { from: c, reseed: { k, seed: fs } });
        line.forks.push({ k, seed: fs, boot: b.hash, snap: y.hash, status: b.status, same: b.hash === y.hash && b.reads === y.reads, cpuBoot: b.cpu, cpuSnap: y.cpu });
      }
    }
  }
  caps.clear();
  line.allSame = line.det && line.rec.same && line.restores.every((x) => x.same) && (line.forks || []).every((f) => f.same);
  console.log(JSON.stringify(line));
}
process.exit(0);
