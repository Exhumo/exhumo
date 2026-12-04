// rotate.mjs: the default schedule rotation of `exhumo hunt` and `exhumo flaky` (when no schedule option is given).
//
// One schedule does not find every flake: a race wants preemption at an exact instruction (--pp), a timing bug with a
// fixed budget wants a machine that stalls (--sick gentle), a test that starts a multi-member cluster wants more than
// one vCPU (--smp). The rotation runs the seeds under the default schedule first, exactly as before (so every published
// seed and hash is unchanged), and only when that finds nothing goes on to the next schedule, on the same seed numbers
// (a seed is a schedule of its own under each). It stops at the first schedule that finds the failure.
//
// "Cannot make progress on 1 vCPU": when the first seeds of a single-vCPU schedule all end the same way before the
// test's own check (the same failure that is not the target, or a timeout), the guest is starved, not the program
// buggy: e.g. an in-process 3-member etcd cluster never forms on one vCPU (raft re-elections, late heartbeats) and the
// test fails in setup ("WaitMembersMatch failed: context deadline exceeded") or times out while starting. That pass is
// stopped, and the seeds run again with --smp 2, then --smp 4. --smp is also added when the failing seeds' goroutine
// dumps show many goroutines. Both rules are the ones of the sick-CI study (2,171 --smp seeds, 0 such failures).
import { readFileSync, existsSync } from "node:fs";
import { memoryError } from "./hunt.mjs";

export const PP_SPEC = "p=0.1,qmax=5000,jump=4";
/** the single-vCPU passes, in order; default first (its seeds are the published ones) */
export const ROTATION = [
  { id: "default", flags: "", opts: {} },
  { id: "explore-pp", flags: `--clock explore --pp ${PP_SPEC}`, opts: { clock: "explore", pp: PP_SPEC } },
  { id: "sick-gentle", flags: "--sick gentle", opts: { sick: "gentle" } },
  { id: "explore-sick-gentle", flags: "--clock explore --sick gentle", opts: { clock: "explore", sick: "gentle" } },
];
export const SMP_PASSES = [
  { id: "smp2", flags: "--smp 2", opts: { smp: "2" }, smp: true },
  { id: "smp4", flags: "--smp 4", opts: { smp: "4" }, smp: true },
];
/** first batch for the starvation check: the first K results of a pass */
export const FIRST_BATCH = 4;
/** guest memory of an --smp pass: at least this (MiB), or what the 1-vCPU pass settled on; N vCPUs need more
 * (etcd #21980 under --smp 2: 8/39 seeds exit without any output at 256 MiB, the same seeds pass at 512 MiB) */
export const SMP_MEM_FLOOR = 512;
/** goroutine-heavy: a failing seed's dump lists at least this many goroutines (or a goroutine id this high) */
export const MANY_GOROUTINES = 50, HIGH_GOROUTINE_ID = 1000;

/** schedule options the user can give; any of them means "my schedule": no rotation */
export const ROTATE_KEYS = ["at", "clock", "pp", "smp", "sick", "park-every", "zero-free", "chaos", "jump", "step", "jitter"];
/** --rotate off|on|<ids>: null = off, else the list of ids (smp passes are added by the rules unless listed/omitted) */
export function rotationOf(o) {
  const v = o.rotate === undefined ? "on" : String(o.rotate).toLowerCase();
  if (["off", "false", "no", "0", "none"].includes(v)) return null;
  if (ROTATE_KEYS.some((k) => o[k] !== undefined)) return null;
  if (["on", "true", "yes", "1", "default"].includes(v)) return { passes: ROTATION.map((p) => p.id), smp: "auto" };
  const ids = v.split(",").map((x) => x.trim()).filter(Boolean);
  const known = [...ROTATION, ...SMP_PASSES].map((p) => p.id);
  for (const id of ids) if (!known.includes(id)) throw new Error(`--rotate wants on, off or a list of ${known.join(", ")} (not ${id})`);
  return { passes: ids.filter((id) => !id.startsWith("smp")), smp: ids.some((id) => id.startsWith("smp")) ? ids.filter((id) => id.startsWith("smp")) : "never" };
}

const readOut = (r) => { try { return r.output && existsSync(r.output) ? readFileSync(r.output, "utf8") : ""; } catch { return ""; } };
// what a "1 vCPU cannot progress" failure looks like in the output (the study's pre-registered markers)
const STARVE = [/WaitMembersMatch failed/, /context deadline exceeded/, /leader failed to send out heartbeat on time/, /panic: test timed out after/, /timed out waiting for/];
const keyOf = (r) => (r.status === "TOUT" ? "timeout" : r.sig || (r.tests?.length ? `FAIL ${r.tests.join(",")}` : `exit ${r.exit}`));

/**
 * starvationCheck({ target }) -> (rec) => reason | null. target: the hunt has an oracle/--match (a target failure).
 * Looks at the first FIRST_BATCH results of a pass: all failed, none is the target, and they share one failure (or are
 * all timeouts). Without a target, a starvation marker must also appear in their output (else it is just a failure).
 */
export function starvationCheck({ target, n = FIRST_BATCH }) {
  const seen = [];
  return (r) => {
    if (r.rep || seen.length >= n) return null;
    seen.push(r);
    if (seen.length < n) return null;
    if (seen.some((x) => x.status === "ok" || (target && x.match))) return null;
    if (seen.every((x) => memoryError(x))) return null; // out of guest memory: --mem (or the automatic sizing), not --smp
    const keys = new Set(seen.map(keyOf));
    const outs = seen.map(readOut);
    const timeouts = seen.every((x, i) => x.status === "TOUT" || /panic: test timed out after|context deadline exceeded/.test(outs[i]));
    const marker = outs.map((t) => STARVE.find((re) => re.test(t))).find(Boolean);
    if (!(keys.size === 1 || timeouts)) return null;
    if (!target && !marker && !timeouts) return null;
    const what = marker ? marker.source.replace(/\\/g, "") : [...keys][0];
    return `the first ${n} seeds all failed the same way before reaching the test's own check (${what})${target ? ", none with the target failure" : ""}`;
  };
}

/** the goroutine count of a Go dump in a failing seed's output: { n distinct, max id } */
export function goroutines(text) {
  const ids = [...String(text).matchAll(/^goroutine (\d+) \[/gm)].map((m) => +m[1]);
  return { n: new Set(ids).size, max: ids.length ? Math.max(...ids) : 0 };
}
export function manyGoroutines(recs) {
  for (const r of recs) { if (r.status === "ok") continue; const g = goroutines(readOut(r)); if (g.n >= MANY_GOROUTINES || g.max >= HIGH_GOROUTINE_ID) return g; }
  return null;
}

/**
 * rotate({ rot, target, found(s), run(pass, extra) -> summary, say, isGo }) -> { s: final summary, passes: [...] }
 * run(pass, { makeStopIf }) runs one pass (pass.opts merged into the schedule options) and returns its summary.
 */
export async function rotate({ rot, target, found, run, say, readRecs, isGo = true }) {
  const passes = []; let smpQueued = false, smpDone = false, best = null, starvedAny = false;
  const list = rot.passes.map((id) => ROTATION.find((p) => p.id === id));
  const smpList = rot.smp === "auto" ? SMP_PASSES : rot.smp === "never" ? [] : SMP_PASSES.filter((p) => rot.smp.includes(p.id));
  const doPass = async (pass, i) => {
    const s = await run(pass, { makeStopIf: () => starvationCheck({ target }) });
    const starved = !!(s.stopReason);
    passes.push({ id: pass.id, flags: pass.flags || "default", dir: s.dir, runs: s.runs, fail: s.fail, matched: s.matched, ...(starved ? { starved: s.stopReason } : {}), found: !starved && found(s) });
    return { s, starved };
  };
  for (let i = 0; i < list.length; i++) {
    const pass = list[i];
    if (i > 0) say(`rotation: nothing found under ${list[i - 1].flags || "the default schedule"}; next schedule: ${pass.flags}`);
    const { s, starved } = await doPass(pass, i);
    best ??= s;
    if (starved) {
      starvedAny = true;
      say(`rotation: under ${pass.flags || "the default schedule"} ${s.stopReason}: the guest cannot make progress on 1 vCPU (e.g. an in-process cluster that never forms); stopped this schedule after ${s.runs} seeds${isGo && smpList.length && !smpDone ? `, running the seeds again with ${smpList.map((p) => p.flags).join(", then ")}` : ""}`);
    } else if (found(s)) return { s, passes };
    // --smp: right after the first starved pass, or (goroutine-heavy test) after the single-vCPU passes
    if (isGo && !smpDone && smpList.length && starved) {
      smpDone = true;
      for (const sp of smpList) {
        const r = await doPass(sp);
        if (r.starved) { say(`rotation: under ${sp.flags} ${r.s.stopReason} too: not a 1-vCPU problem; no more --smp passes`); break; }
        if (found(r.s)) return { s: r.s, passes };
        say(`rotation: nothing found under ${sp.flags}`);
      }
    }
    if (isGo && !smpDone && !smpQueued && smpList.length) {
      const g = manyGoroutines(readRecs(s));
      if (g) { smpQueued = true; say(`rotation: the failing seeds' goroutine dumps show ${g.n} goroutines (ids up to ${g.max}): --smp passes added at the end of the rotation`); }
    }
  }
  if (isGo && !smpDone && smpQueued) {
    smpDone = true;
    for (const sp of smpList) {
      say(`rotation: next schedule: ${sp.flags}`);
      const r = await doPass(sp);
      if (r.starved) break;
      if (found(r.s)) return { s: r.s, passes };
    }
  }
  if (starvedAny) say("rotation: no schedule found the failure");
  return { s: best, passes };
}
