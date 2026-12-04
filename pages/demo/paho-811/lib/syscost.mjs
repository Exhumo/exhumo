// syscost.mjs: per-syscall virtual-time cost for the unkernel insn clock.
// The kernel dispatches syscalls through sys_call_table (linear memory: nr -> funcref table index) and call_indirect.
// We swap each referenced table slot for a tiny pure-wasm trampoline that adds the syscall's cost (ns) to a shared
// i64 global and bumps a call counter, then tail-calls the original export. No JS frame on the path, so JSPI
// suspension inside a syscall (futex, epoll, read...) still works. Linear memory is not touched, so snapshots/digests
// are unchanged; re-install on every new kernel instance (fresh boot or restore).
const leb = (n) => { const o = []; n = BigInt(n); for (;;) { const b = Number(n & 0x7fn); n >>= 7n; if ((n === 0n && !(b & 0x40)) || (n === -1n && (b & 0x40))) { o.push(b); return o; } o.push(b | 0x80); } };
const uleb = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
const str = (s) => { const b = new TextEncoder().encode(s); return [...uleb(b.length), ...b]; }; // (no Buffer: the browser viewer loads this file too)
const sec = (id, body) => [id, ...uleb(body.length), ...body];
const vec = (items) => [...uleb(items.length), ...items.flat()];
// module: imports g.ns (mut i64), g.n (mut i64), f.<i> (i64)->i64 for each i; exports t<i> = trampoline with weight w[i]
function buildModule(weights) {
  const N = weights.length;
  const types = sec(1, vec([[0x60, 1, 0x7e, 1, 0x7e]]));
  const imps = [[...str("g"), ...str("ns"), 0x03, 0x7e, 1], [...str("g"), ...str("n"), 0x03, 0x7e, 1]];
  for (let i = 0; i < N; i++) imps.push([...str("f"), ...str("" + i), 0x00, 0]);
  const funcs = sec(3, vec(weights.map(() => [0])));
  // body: ns += w; n += 1; cnt[i] += 1 (own 1-page memory, exported as "m"); return_call f_i (tail call: no extra frame)
  const bodies = weights.map((w, i) => { const o = leb(8 * i); const b = [0, 0x23, 0, 0x42, ...leb(w), 0x7c, 0x24, 0, 0x23, 1, 0x42, 1, 0x7c, 0x24, 1,
    0x41, ...o, 0x41, ...o, 0x29, 3, 0, 0x42, 1, 0x7c, 0x37, 3, 0, 0x20, 0, 0x12, ...uleb(i), 0x0b]; return [...uleb(b.length), ...b]; });
  const mem = sec(5, vec([[0x00, ...uleb(Math.ceil((8 * N + 8) / 65536))]]));
  const exps = sec(7, vec([...weights.map((_, i) => [...str("t" + i), 0x00, ...uleb(N + i)]), [...str("m"), 0x02, 0]]));
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...sec(2, vec(imps)), ...funcs, ...mem, ...exps, ...sec(10, vec(bodies))]);
}
// Cost table (ns per call) by syscall name; DEFAULT for the rest.
// Calibrated on one host (2 vCPU x86-64, load ~18) against the native Go build of the same workload (min of 15 runs):
//   getpid x20000: native 1.61 ms -> 80 ns/syscall (guest without cost: 0.05 ms)
//   http GET x100 (loopback, net/http): native 2.47 ms; guest per GET = 4 read + 2 write + 2 epoll_pwait (+25 vDSO-less
//   clock_gettime, already charged EPS by the clock read) -> rd 1150 / wr 4200 / poll 500 ns closes the gap.
// rd/wr cannot tell a socket from a pipe/file: file and pipe I/O is charged the same (errs on the slow side).
export const CAL_FAITHFUL = "default=80,clock=0,rd=1150,wr=4200,poll=500,conn=10000";
export function parseCosts(spec, scale = 1) { // "default=80,getpid=80,wr=4200" -> {name|group: ns}; groups below
  const o = { _default: 0 };
  for (const kv of (spec || "").split(",")) { const [k, v] = kv.split("="); if (k && v !== undefined) o[k === "default" ? "_default" : k] = +v; }
  for (const k in o) o[k] *= scale; return o;
}
const GROUPS = { // exact syscall names win over groups; first matching group wins
  clock: /^(clock_gettime|clock_getres|gettimeofday)$/,
  rd: /^(read|readv|pread64|preadv2?|recvfrom|recvmsg|recvmmsg)$/,
  wr: /^(write|writev|pwrite64|pwritev2?|sendto|sendmsg|sendmmsg|sendfile64|splice)$/,
  poll: /^(epoll_pwait2?|ppoll|pselect6)$/,
  conn: /^(connect|accept4?)$/,
};
export function costOf(name, costs) {
  const n = name.replace(/^__wasm_sys_/, "");
  if (costs[n] !== undefined) return costs[n];
  for (const [g, re] of Object.entries(GROUPS)) if (re.test(n) && costs[g] !== undefined) return costs[g];
  return costs._default;
}
let cachedMod = null, cachedKey = "";
// install(instanceExports, memory, costs) -> { ns: Global, n: Global, slots }
export function installSyscallCost(ex, memory, costs) {
  const tab = ex.__indirect_function_table, base = Number(ex.sys_call_table.value), dv = new DataView(memory.buffer);
  const names = new Map(); for (const [k, v] of Object.entries(ex)) if (typeof v === "function" && k.startsWith("__wasm_sys_")) names.set(v, k);
  const slots = []; const seen = new Set();
  for (let nr = 0; nr < 512; nr++) { const t = Number(dv.getBigUint64(base + 8 * nr, true)); if (!(t > 0 && t < tab.length) || seen.has(t)) continue; const f = tab.get(t); const nm = names.get(f); if (!nm) { if (nr > 470) break; continue; } seen.add(t); slots.push({ t, f, nm }); }
  const weights = slots.map((s) => Math.round(costOf(s.nm, costs)));
  const key = weights.join(",");
  if (cachedKey !== key) { cachedMod = new WebAssembly.Module(buildModule(weights)); cachedKey = key; }
  const g = { ns: new WebAssembly.Global({ value: "i64", mutable: true }, 0n), n: new WebAssembly.Global({ value: "i64", mutable: true }, 0n) };
  const f = {}; slots.forEach((s, i) => f[i] = s.f);
  const inst = new WebAssembly.Instance(cachedMod, { g, f });
  slots.forEach((s, i) => tab.set(s.t, inst.exports["t" + i]));
  const counts = () => { const c = new BigUint64Array(inst.exports.m.buffer); const o = {}; slots.forEach((s, i) => { if (c[i]) o[s.nm.slice(11)] = Number(c[i]); }); return o; };
  return { ns: g.ns, n: g.n, slots: slots.length, counts, weights: Object.fromEntries(slots.map((s, i) => [s.nm.slice(11), weights[i]])) };
}
