#!/usr/bin/env node
// share-trace.mjs: run one capsule seed in Node with viewer/replay-core.js (the code the browser viewer runs, for every
// clock it replays: exhumo-clock-1, explore/faithful with or without --pp, --smp) and
// print one JSON line: { status, hash, sig, reads, vms, chunks: [[n, V, text]], ms }. Used by `exhumo share` to record
// the capsule's timeline and to check, before anything is written, that this code gives the run's published hash.
//
//   node lib/share-trace.mjs '<json: { initrd, seed, args, params, stopAt? }>'
import { readFileSync } from "node:fs";
import * as Engine from "../engine/index.mjs"; // the engine layer (docs/engine-interface.md); no side effect, the SDK loads below

const C = JSON.parse(process.argv[2]);
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
try {
  const { assertPinned } = await import("./unkernel-pin.mjs");
  assertPinned();
  const core = await import("../viewer/replay-core.js");
  await core.installFor(C.params); // the run's clock, before unkernel loads, as lib/engine.mjs does
  const U = await Engine.loadSdk();
  const initrd = readFileSync(C.initrd);
  const env = { createKernel: U.createKernel, initrd };
  if (core.engineOf(C.params) === "smp") env.bootSmp = (await import("./smp/detsmp.mjs")).boot; // the scheduler of --smp runs
  const r = await core.runCapsule({ seed: C.seed, args: C.args, params: C.params }, env, { stopAt: C.stopAt, tmo: C.tmo });
  const { out, ...rest } = r;
  if (env.bootSmp) rest.smpKernel = (await (await import("./smp/detsmp.mjs")).smpModule()).sha; // the rewritten SMP kernel this run used
  emit({ ...rest, out: C.withOut ? out : undefined });
  process.exit(0);
} catch (e) {
  emit({ error: String(e?.stack || e) });
  process.exit(3);
}
