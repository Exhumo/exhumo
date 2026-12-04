// exhumo record: a goroutine timeline of one seed, for the time-travel view of `exhumo ui` and the editor extension.
// Runs the seed once more (boot mode, exhumo-clock-1) with read-only goroutine probes every --every virtual ms,
// symbolizes the stacks with the binary's DWARF (llvm-symbolizer) and writes <hunt dir>/recording-<seed>.json in the
// time-travel data format: probes with goroutine groups (status, wait reason, interned stack, creator), console output,
// final hash. The run must give the hunt's hash for that seed: the recording says so in its checks.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { engineParams, readResults, DEFAULT_CLOCK, PARK_CLOCK, NODE } from "./hunt.mjs";

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "record-engine.mjs");
import { goSymbolizer, goRuntimeLayoutJS } from "./gosym.mjs";
const has = (cmd) => { if (process.env.EXHUMO_NO_LLVM && /^llvm-/.test(cmd)) return false; try { execFileSync(cmd, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };

/** Go runtime layout for the goroutine reader: struct offsets of runtime.g/gobuf/m (DWARF) and symbol addresses. */
export function goRuntimeLayout(bin) {
  if (!bin) return null;
  if (!has("llvm-dwarfdump") || !has("llvm-nm")) return goRuntimeLayoutJS(bin);
  try {
    const d = execFileSync("llvm-dwarfdump", ["--name=runtime.g", "--name=runtime.gobuf", "--name=runtime.m", "--show-children", bin], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
    const L = {}; let cur = null;
    for (const blk of d.split(/\n(?=0x[0-9a-f]+:)/)) {
      const t = blk.match(/DW_TAG_(\w+)/); if (!t) continue;
      const nm = blk.match(/DW_AT_name\s+\("([^"]+)"\)/);
      if (t[1] === "structure_type") { cur = nm ? nm[1] : null; continue; }
      if (t[1] === "member" && nm && ["runtime.g", "runtime.gobuf", "runtime.m"].includes(cur)) {
        const loc = blk.match(/DW_AT_data_member_location\s+\((\d+)\)/);
        if (loc) { L[cur] ??= {}; L[cur][nm[1]] ??= +loc[1]; }
      }
    }
    const S = {};
    for (const line of execFileSync("llvm-nm", [bin], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n")) {
      const p = line.trim().split(/\s+/);
      if (p.length === 3 && ["runtime.allgs", "runtime.allglen", "runtime.waitReasonStrings", "runtime.allm"].includes(p[2])) S[p[2]] = parseInt(p[0], 16);
    }
    const g = L["runtime.g"], gb = L["runtime.gobuf"], m = L["runtime.m"];
    if (!g || !gb || !m || S["runtime.allgs"] === undefined) return null;
    const pick = (o, ks) => Object.fromEntries(ks.filter((k) => k in o).map((k) => [k, o[k]]));
    return { g: pick(g, ["m", "sched", "atomicstatus", "goid", "waitreason", "gopc"]), gobuf: pick(gb, ["sp", "pc", "lr", "bp"]), m: pick(m, ["curg"]), sym: S };
  } catch { return null; }
}

function symbolizer(bin) {
  const cache = new Map();
  if (!has("llvm-symbolizer")) { // bundled pclntab reader: the outermost frame (llvm --no-inlines), at pc-1 like llvm
    const S = goSymbolizer(bin);
    return (addrs) => (a) => { const k = BigInt(a).toString(16); if (!cache.has(k)) { const fr = S ? S(BigInt(a) - 1n) : []; const f = fr[fr.length - 1]; cache.set(k, f ? { fn: f.fn, file: f.file, line: f.line > 0 ? f.line : 0 } : { fn: "0x" + k, file: "", line: 0 }); } return cache.get(k); };
  }
  return (addrs) => {
    const need = [...new Set(addrs.map((a) => BigInt(a).toString(16)))].filter((a) => !cache.has(a));
    for (let i = 0; i < need.length; i += 5000) {
      const chunk = need.slice(i, i + 5000);
      let o = "";
      try { o = execFileSync("llvm-symbolizer", ["--obj=" + bin, "--output-style=JSON", "--no-inlines"], { input: chunk.map((a) => "0x" + (BigInt("0x" + a) - 1n).toString(16)).join("\n"), maxBuffer: 1 << 28, encoding: "utf8" }); } catch {}
      const ls = o.trim().split("\n");
      chunk.forEach((a, k) => { try { const r = JSON.parse(ls[k]).Symbol?.[0] || {}; cache.set(a, { fn: r.FunctionName || "?", file: (r.FileName || "").replace(/^.*\/(pkg\/mod|src)\//, ""), line: r.Line || 0 }); } catch { cache.set(a, { fn: "0x" + a, file: "", line: 0 }); } });
    }
    return (a) => cache.get(BigInt(a).toString(16));
  };
}

export const HIDE = /^runtime\.(gopark|goparkunlock|mcall|park_m|schedule|goexit|systemstack|asyncPreempt|asyncPreempt2|gosched_m|goschedImpl|semacquire1|notetsleepg|selectgo)/;

/** raw probes (symbolized) -> the compact time-travel format: goroutines grouped by (status, wait, stack, creator). */
export function compact(T) {
  const frames = [], fidx = new Map(), stacks = [], sidx = new Map();
  const fr = (f) => { if (!f) return -1; const key = `${f.fn}\t${f.file}:${f.line}`; if (!fidx.has(key)) { fidx.set(key, frames.length); frames.push(key); } return fidx.get(key); };
  const st = (ids) => { const key = ids.join(","); if (!sidx.has(key)) { sidx.set(key, stacks.length); stacks.push(ids); } return sidx.get(key); };
  const raw = T.out; const map = (n) => raw.slice(0, n).replace(/\r/g, "").length;
  const probes = T.probes.map((p) => {
    const groups = new Map();
    for (const g of p.gs || []) {
      const stack = st(g.frames.map(fr)); const key = `${g.status}|${g.wait}|${stack}|${fr(g.created)}`;
      if (!groups.has(key)) groups.set(key, { status: g.status, wait: g.wait, stack, created: fr(g.created), goids: [], oncpu: false });
      const G = groups.get(key); G.goids.push(g.goid); if (g.oncpu) G.oncpu = true;
    }
    const L = [...groups.values()].map((G) => [G.status, G.wait, G.stack, G.created, G.goids.length, G.goids.slice(0, 12), G.oncpu ? 1 : 0]);
    L.sort((a, b) => (b[6] - a[6]) || (b[4] - a[4]) || (a[5][0] - b[5][0]));
    return { V: +p.V.toFixed(3), at: p.at, outLen: map(p.outLen), cur: p.cur ? { tid: p.cur.tid, at: fr(p.cur.at) } : null, n: (p.gs || []).length, groups: L };
  });
  return { frames, stacks, probes };
}

export async function cmdRecord({ pos, opt: o, rest }) {
  if (o.seed === undefined) throw new Error("record needs --seed S (and --from <hunt dir>, or <initrd> with the hunt's parameters)");
  let args = rest, ho = { clock: o.clock, "park-every": o["park-every"], "zero-free": o["zero-free"], chaos: o.chaos, jump: o.jump, step: o.step, jitter: o.jitter, mem: o.mem, kenv: o.kenv }, initrd = pos[0], huntDir = null, expect = o.expect || null;
  if (o.from) {
    huntDir = resolve(o.from);
    const m = JSON.parse(readFileSync(join(huntDir, "run.json"), "utf8"));
    if (!rest.length) args = m.args;
    ho = { ...m.params, ...Object.fromEntries(Object.entries(ho).filter(([, v]) => v !== undefined)) };
    initrd ||= m.initrd;
    if (!expect && existsSync(join(huntDir, "results.jsonl"))) expect = readResults(join(huntDir, "results.jsonl")).find((r) => r.seed === +o.seed && !r.rep)?.hash || null;
  }
  if (!initrd || !existsSync(initrd)) throw new Error(`initrd ${initrd || "(none)"} not found`);
  const p = engineParams(ho);
  const park = p.clock === PARK_CLOCK;
  if (p.pp) throw new Error("record does not support --pp (precision preemption) seeds yet");
  if (p.smp) throw new Error("record does not support --smp seeds yet");
  if (p.sick) throw new Error("record does not support --sick seeds yet");
  if (p.mode === "fork" || (p.clock !== DEFAULT_CLOCK && !park)) throw new Error(`record works on boot-mode ${DEFAULT_CLOCK} or ${PARK_CLOCK} seeds only (like explain)`);
  let bin = o.bin ? resolve(o.bin) : null;
  if (!bin) { const sib = initrd.replace(/\.cpio\.gz$/, ""); if (sib !== initrd && existsSync(sib)) bin = sib; }
  if (!bin) throw new Error("record needs the Go binary with symbols: --bin <binary> (exhumo build/flaky keep it next to the initrd)");
  const layout = goRuntimeLayout(bin);
  if (!layout) throw new Error("could not read the Go runtime layout from the binary (a Go binary with DWARF is needed)");
  // probe spacing: ~600 probe times over the run (only those that land in a clock read of the program are kept) (the hunt recorded each seed's virtual run length)
  const vms = huntDir ? readResults(join(huntDir, "results.jsonl")).find((r) => r.seed === +o.seed)?.vms : null;
  const every = +(o.every || Math.max(0.25, +((vms || 3000) / 600).toFixed(2)));
  const end = +(o.end || (vms ? vms * 1.5 + 50 : 60000));
  const probes = []; for (let t = every; t <= end; t += every) probes.push(+t.toFixed(3));
  const say = (m) => { if (!o.json && !o.quiet) process.stderr.write(m + "\n"); };
  say(`record seed ${o.seed} of ${basename(initrd)}: probes every ${every} virtual ms${expect ? `, expecting hash ${expect}` : ""}`);
  const file = resolve(o.out || join(huntDir || ".exhumo", `recording-${o.seed}.json`));
  // exhumo-park-1: the park points are kept (gzipped) next to the recording, restores and forks are checked
  const snaps = park ? String(o.snapshots ?? "all") : "none";
  if (park && !/^(all|none|every:\d+)$/.test(snaps)) throw new Error(`--snapshots must be all, none or every:M (not ${snaps})`);
  const snapdir = park && snaps !== "none" ? file.replace(/\.json$/, "") + ".snaps" : null;
  const cfg = { initrd: resolve(initrd), args, seed: +o.seed, chaos: p.chaos, jump: p.jump, step: p.step, jitter: p.jitter, mem: p.mem, kenv: p.kenv, tmo: o.tmo ? +o.tmo * 1000 : 300000, probes, layout,
    ...(park ? { clock: "park", park: p.park, zeroFree: p.zeroFree, verify: o.verify ?? "all", forks: +(o.forks ?? 0), forkPoints: o["fork-points"] ?? "all", forkCheck: +(o["fork-check"] ?? 1), snapdir, keep: snaps === "all" ? "all" : snaps.replace("every:", "") } : {}) };
  const r = await new Promise((res, rej) => {
    const ch = spawn(NODE, [ENGINE, JSON.stringify(cfg)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; ch.stdout.on("data", (b) => (out += b)); ch.stderr.on("data", (b) => { err += b; if (park) say(String(b).trimEnd()); });
    ch.on("close", () => { try { const j = JSON.parse(out.trim().split("\n").pop()); if (j.error) rej(new Error(j.error)); else res(j); } catch (e) { rej(new Error(`record engine failed (${e.message}; ${out.length} bytes of output): ${err.slice(-2000)}`)); } });
  });
  const look = symbolizer(bin)(r.probes.flatMap((q) => [BigInt(q.cur.pc) + 1n, ...(q.gs || []).flatMap((g) => [...g.pcs, g.gopc])]));
  for (const q of r.probes) { q.cur.at = look(BigInt(q.cur.pc) + 1n); for (const g of q.gs || []) { g.frames = g.pcs.map((x) => look(x)); g.created = look(g.gopc); delete g.pcs; delete g.gopc; } }
  const c = compact(r);
  const same = expect ? expect === r.hash : null;
  const K = r.park || null;
  const outMap = (n) => r.out.slice(0, n).replace(/\r/g, "").length;
  const parkData = K ? {
    clock: PARK_CLOCK, park: K.park, zeroFree: K.zeroFree,
    snaps: K.points.map((q) => ({ k: q.k, V: +q.V.toFixed(3), why: "park", outLen: outMap(q.outLen), raw: q.raw, gz: q.gz, digest: q.digest, reads: q.n })),
    outTimes: (K.outTimes || []).map(([n, v]) => [outMap(n), v]),
    forks: Object.fromEntries(Object.entries(K.forks).map(([k, L]) => [k, L.map((x) => x.slice(0, 5))])),
    parkCheck: { plain: K.plain, restores: K.restores, forkChecks: K.forkChecks, written: K.written, snapdir: K.snapdir, encCpu: K.encCpu, forkCpu: Object.values(K.forks).flat().map((x) => x[6]) },
  } : null;
  const okR = K ? K.restores.filter((x) => x.same).length : 0, okF = K ? K.forkChecks.filter((x) => x.same).length : 0;
  const plainSame = K ? K.plain.hash === r.hash && K.plain.reads === r.reads : null;
  const D = {
    format: "exhumo-recording/1", name: basename(initrd).replace(/\.cpio\.gz$/, ""), seed: +o.seed, args, chaos: p.chaos, jump: p.jump, step: p.step, jitter: p.jitter,
    initrdSha: createHash("sha256").update(readFileSync(initrd)).digest("hex").slice(0, 12), dt: every * 2, every,
    final: { hash: r.hash, sig: r.sig, status: r.status, Vend: r.Vend, reads: r.reads, wall: r.wall, cpu: r.cpu },
    out: r.out.replace(/\r/g, ""), outRaw: r.out.length, snaps: [], fine: [], ...c, forks: {}, calm: {}, hide: HIDE.source, ...(parkData || {}),
    source: { hunt: huntDir, initrd: resolve(initrd), bin, expect },
    verify: [
      ["Goroutine probes", `${c.probes.length} probes, every ${every} virtual ms, read from guest memory (${r.wall} s wall, ${r.cpu} cpu-s)`],
      ["Same run as the hunt", expect ? (same ? `final hash ${r.hash} = the hunt's hash for seed ${o.seed}: probing did not change the run` : `final hash ${r.hash} differs from the hunt's ${expect}: this recording is not the hunted run`) : `final hash ${r.hash} (no hunt hash to compare with)`],
      ...(K ? [
        ["Park points", `${K.points.length} snapshots kept at the canonical park points of ${PARK_CLOCK} (every ${K.park.every} guest clock reads${K.zeroFree ? "" : ", free pages not zeroed"}), ${(K.points.reduce((a, q) => a + (q.gz || 0), 0) / 1e6).toFixed(1)} MB gzipped`],
        ["Same seed, nothing kept", `${K.plain.status}, hash ${K.plain.hash}, ${K.plain.reads} clock reads: ${plainSame ? "the recorded run IS the unrecorded run" : "DIFFERS from the recording"}`],
        ["Restore a park point, run to the end", `${okR}/${K.restores.length} park points give the recorded hash ${r.hash} and the same ${r.reads} clock reads`],
        ...(K.forkChecks.length ? [["Forks", `${Object.values(K.forks).flat().length} forked runs from ${Object.keys(K.forks).length} park points; ${okF}/${K.forkChecks.length} checked against the same fork from boot (streams switched at the park point): same hash`]] : []),
      ] : []),
    ],
  };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(D));
  const res = { seed: +o.seed, hash: r.hash, status: r.status, sig: r.sig, expected: expect, sameAsHunt: same, probes: c.probes.length, file,
    ...(K ? { clock: PARK_CLOCK, parkPoints: K.points.length, plainHash: K.plain.hash, sameAsPlain: plainSame, restores: `${okR}/${K.restores.length}`, forkChecks: `${okF}/${K.forkChecks.length}`, snapshots: K.snapdir } : {}) };
  const bad = (expect && !same) || (K && (!plainSame || okR < K.restores.length || okF < K.forkChecks.length));
  const text = `recorded seed ${o.seed}: ${r.status} hash ${r.hash}${expect ? (same ? " (= hunt)" : ` (hunt had ${expect}: NOT the same run)`) : ""}, ${c.probes.length} goroutine probes` +
    (K ? `\n${PARK_CLOCK}: ${K.points.length} park points; unrecorded run ${plainSame ? "=" : "!="} recording; restores ${okR}/${K.restores.length} = recording${K.forkChecks.length ? `; fork checks ${okF}/${K.forkChecks.length}` : ""}${K.snapdir ? `\nsnapshots: ${K.snapdir}` : ""}` : "") +
    `\nrecording: ${file}\nview it: exhumo ui`;
  return { code: bad ? 2 : 0, result: res, text };
}
