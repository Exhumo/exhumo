// wasmrw.mjs: minimal wasm binary rewriter for the unkernel SMP kernel (exhumo --smp).
// Replaces memory.atomic.wait32 / wait64 / notify with call_indirect through a new, appended table
// (no function-index renumbering needed: appended types/tables/exports shift nothing).
//   wait32  (addr, expected i32, timeout i64) -> i32   ==> i32.const slot ; call_indirect (type W32) HOOKTABLE
//   notify  (addr, count i32) -> i32                    ==> i32.const slot ; call_indirect (type N)   HOOKTABLE
// one slot per (op, memarg offset); the host fills the hook table with thunks that add the offset.
// export { scan, rewrite }
const td = new TextDecoder();
class R {
  constructor(b, p = 0) { this.b = b; this.p = p; }
  u8() { return this.b[this.p++]; }
  u32() { let r = 0, s = 0, x; do { x = this.b[this.p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; }
  skipLeb() { while (this.b[this.p++] & 0x80); }
  s33() { let r = 0n, s = 0n, x; do { x = this.b[this.p++]; r |= BigInt(x & 0x7f) << s; s += 7n; } while (x & 0x80); if (x & 0x40) r -= 1n << s; return r; }
  name() { const n = this.u32(); const s = td.decode(this.b.subarray(this.p, this.p + n)); this.p += n; return s; }
}
const leb = (v) => { const o = []; do { let x = v & 0x7f; v = Math.floor(v / 128); if (v) x |= 0x80; o.push(x); } while (v); return o; };
const sleb = (v) => { const o = []; for (;;) { const x = v & 0x7f; v >>= 7; if ((v === 0 && !(x & 0x40)) || (v === -1 && (x & 0x40))) { o.push(x); return o; } o.push(x | 0x80); } };

export function sections(b) {
  const r = new R(b, 8), out = [];
  while (r.p < b.length) { const start = r.p, id = r.u8(), len = r.u32(), payload = r.p; out.push({ id, start, payload, end: payload + len }); r.p = payload + len; }
  return out;
}
function valtype(r) { const t = r.u8(); if (t === 0x63 || t === 0x64) r.s33(); return t; }
function memarg(r) { const a = r.u32(); if (a & 0x40) r.u32(); let off = 0, s = 0, x; do { x = r.u8(); off += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return off; }
// decode one function body's instructions; callback(op, sub, startPos, endPos, offset) for atomics of interest
function walk(b, p0, end, cb) {
  const r = new R(b, p0);
  const nl = r.u32(); for (let i = 0; i < nl; i++) { r.u32(); valtype(r); }
  while (r.p < end) {
    const at = r.p, op = r.u8();
    switch (op) {
      case 0x02: case 0x03: case 0x04: case 0x06: r.s33(); break;
      case 0x1f: { r.s33(); const n = r.u32(); for (let i = 0; i < n; i++) { const k = r.u8(); if (k < 2) r.u32(); r.u32(); } break; }
      case 0x07: case 0x08: case 0x09: case 0x18: case 0x0c: case 0x0d: case 0x10: case 0x12: case 0x14: case 0x15:
      case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0xd2: case 0xd5: case 0xd6: r.u32(); break;
      case 0x0e: { const n = r.u32(); for (let i = 0; i <= n; i++) r.u32(); break; }
      case 0x11: case 0x13: r.u32(); r.u32(); break;
      case 0x1c: { const n = r.u32(); for (let i = 0; i < n; i++) valtype(r); break; }
      case 0x3f: case 0x40: r.u32(); break;
      case 0x41: r.skipLeb(); break;
      case 0x42: { const v = r.s33(); if (cb.i64) cb.i64(v, at, r.p); break; }
      case 0x43: r.p += 4; break;
      case 0x44: r.p += 8; break;
      case 0xd0: r.s33(); break;
      case 0xfc: { const s = r.u32();
        if (s === 8 || s === 10 || s === 12 || s === 14) { r.u32(); r.u32(); }
        else if (s === 9 || s === 11 || s === 13 || s === 15 || s === 16 || s === 17) r.u32();
        break; }
      case 0xfd: { const s = r.u32();
        if (s <= 11 || s === 92 || s === 93) memarg(r);
        else if (s === 12 || s === 13) r.p += 16;
        else if (s >= 21 && s <= 34) r.p += 1;
        else if (s >= 84 && s <= 91) { memarg(r); r.p += 1; }
        break; }
      case 0xfe: { const s = r.u32();
        if (s === 3) r.p += 1;
        else { const off = memarg(r); if (s <= 2) cb(s, at, r.p, off); }
        break; }
      case 0xfb: throw new Error(`GC opcode at ${at}: unsupported`);
      default:
        if ((op >= 0x28 && op <= 0x3e)) memarg(r);
        else if (op <= 0x01 || op === 0x05 || op === 0x0b || op === 0x0a || op === 0x0f || op === 0x19 || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4) || op === 0xd1 || op === 0xd3 || op === 0xd4) {}
        else throw new Error(`unknown opcode 0x${op.toString(16)} at ${at}`);
    }
  }
}
export function parse(b) {
  const secs = sections(b), m = { secs, nImportFuncs: 0, nTables: 0, nTypes: 0, names: new Map(), bodies: [], memory: null, table64: false };
  for (const s of secs) {
    const r = new R(b, s.payload);
    if (s.id === 1) m.nTypes = r.u32();
    else if (s.id === 2) { const n = r.u32(); for (let i = 0; i < n; i++) { const mod = r.name(), nm = r.name(), k = r.u8();
      if (k === 0) { r.u32(); m.nImportFuncs++; } else if (k === 1) { m.nTables++; valtype(r); const f = r.u8(); r.u32(); if (f & 1) r.u32(); }
      else if (k === 2) { const f = r.u8(); r.u32(); if (f & 1) r.u32(); m.memory = { mod, nm, flags: f }; } else if (k === 3) { valtype(r); r.u8(); m.nImportGlobals = (m.nImportGlobals || 0) + 1; } else if (k === 4) { r.u8(); r.u32(); } } }
    else if (s.id === 4) { const n = r.u32(); for (let i = 0; i < n; i++) { if (b[r.p] === 0x40) throw new Error("table with init expr"); valtype(r); const f = r.u8(); if (f & 4) m.table64 = m.table64 || i === 0; r.u32(); if (f & 1) r.u32(); m.nTables++; } }
    else if (s.id === 6) m.nGlobals = r.u32();
    else if (s.id === 10) { const n = r.u32(); for (let i = 0; i < n; i++) { const sz = r.u32(); m.bodies.push({ start: r.p, end: r.p + sz, idx: m.nImportFuncs + i }); r.p += sz; } }
    else if (s.id === 0) { const nm = r.name(); if (nm === "name") { while (r.p < s.end) { const sid = r.u8(), sl = r.u32(), e = r.p + sl; if (sid === 1) { const n = r.u32(); for (let i = 0; i < n; i++) { const idx = r.u32(); m.names.set(idx, r.name()); } } r.p = e; } } }
  }
  return m;
}
export function scan(b) {
  const m = parse(b), hits = [];
  for (const f of m.bodies) { if (m.names.get(f.idx) === "__wasm_init_memory") continue; // runs at instantiation, before the hook table is filled
    const cb = (s, a, e, off) => hits.push({ fn: f.idx, name: m.names.get(f.idx), op: ["notify", "wait32", "wait64"][s], at: a, len: e - a, off });
    if (m.names.get(f.idx) === "user_mode_loop") cb.i64 = (v, a, e) => { if (v === 200000n) hits.push({ fn: f.idx, name: "user_mode_loop", op: "slice", at: a, len: e - a, off: 0 }); };
    walk(b, f.start, f.end, cb); }
  hits.sort((x, y) => x.at - y.at);
  return { m, hits };
}
// rewrite(bytes) -> { bytes, slots: [{op, off}], hookTableExport }
export function rewrite(b, hookExport = "__smp_hooks", relaxFns = ["kw_cpu_relax"], kcount = true) {
  const { m, hits } = scan(b);
  const mem64 = !!(m.memory && (m.memory.flags & 4));
  const A = mem64 ? 0x7e : 0x7f;
  // new types appended: notify (A,i32)->i32, wait32 (A,i32,i64)->i32, wait64 (A,i64,i64)->i32
  const tN = m.nTypes, tW32 = m.nTypes + 1, tW64 = m.nTypes + 2, tR = m.nTypes + 3;
  const newTypes = [[0x60, 2, A, 0x7f, 1, 0x7f], [0x60, 3, A, 0x7f, 0x7e, 1, 0x7f], [0x60, 3, A, 0x7e, 0x7e, 1, 0x7f], [0x60, 0, 0]];
  const hookTable = m.nTables;
  const slots = [], slotOf = new Map();
  const G = (m.nImportGlobals || 0) + (m.nGlobals || 0);
  for (const h of hits) { if (h.op === "slice") continue; const k = h.op + "@" + h.off; if (!slotOf.has(k)) { slotOf.set(k, slots.length); slots.push({ op: h.op, off: h.off }); } h.slot = slotOf.get(k); }
  for (const f of m.bodies) if (relaxFns.includes(m.names.get(f.idx))) { const r = new R(b, f.start); const nl = r.u32(); for (let i = 0; i < nl; i++) { r.u32(); valtype(r); }
    slots.push({ op: "relax", off: 0, fn: m.names.get(f.idx) }); hits.push({ fn: f.idx, name: m.names.get(f.idx), op: "relax", at: r.p, len: 0, off: 0, slot: slots.length - 1 }); }
  if (kcount) for (const f of m.bodies) { const r = new R(b, f.start); const nl = r.u32(); for (let i = 0; i < nl; i++) { r.u32(); valtype(r); }
    hits.push({ fn: f.idx, name: m.names.get(f.idx), op: "kcount", at: r.p, len: 0, off: 0 }); }
  hits.sort((x, y) => x.at - y.at || (x.op === "kcount" ? -1 : 1));
  const byFn = new Map(); for (const h of hits) { if (!byFn.has(h.fn)) byFn.set(h.fn, []); byFn.get(h.fn).push(h); }
  const out = [b.subarray(0, 8)];
  const sec = (id, payload) => { out.push(Uint8Array.of(id, ...leb(payload.length))); out.push(payload); };
  const cat = (parts) => { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); n = 0; for (const p of parts) { o.set(p, n); n += p.length; } return o; };
  let sawTable = false;
  for (const s of m.secs) {
    const r = new R(b, s.payload);
    if (s.id === 1) { const n = r.u32(); sec(1, cat([Uint8Array.from(leb(n + 4)), b.subarray(r.p, s.end), ...newTypes.map((t) => Uint8Array.from(t))])); continue; }
    if (s.id === 4) { sawTable = true; const n = r.u32(); const tt = Uint8Array.of(0x70, 0x00, ...leb(Math.max(1, slots.length))); sec(4, cat([Uint8Array.from(leb(n + 1)), b.subarray(r.p, s.end), tt])); continue; }
    if (!sawTable && (s.id === 5 || s.id === 13 || s.id === 6 || s.id === 7)) { sawTable = true; sec(4, Uint8Array.of(1, 0x70, 0x00, ...leb(Math.max(1, slots.length)))); }
    if (s.id === 6) { const n = r.u32(); sec(6, cat([Uint8Array.from(leb(n + 2)), b.subarray(r.p, s.end), Uint8Array.from([0x7e, 0x01, 0x42, ...sleb(200000), 0x0b, 0x7e, 0x01, 0x42, 0, 0x0b])])); continue; }
    if (s.id === 7) { const n = r.u32(); const te = new TextEncoder(), nm = te.encode(hookExport), ns = te.encode("__smp_slice"), nk = te.encode("__smp_kcount");
      sec(7, cat([Uint8Array.from(leb(n + 3)), b.subarray(r.p, s.end), Uint8Array.from(leb(nm.length)), nm, Uint8Array.from([0x01, ...leb(hookTable)]), Uint8Array.from(leb(ns.length)), ns, Uint8Array.from([0x03, ...leb(G)]), Uint8Array.from(leb(nk.length)), nk, Uint8Array.from([0x03, ...leb(G + 1)])])); continue; }
    if (s.id === 10) {
      const parts = [Uint8Array.from(leb(m.bodies.length))];
      for (const f of m.bodies) {
        const hs = byFn.get(f.idx);
        if (!hs) { parts.push(Uint8Array.from(leb(f.end - f.start))); parts.push(b.subarray(f.start, f.end)); continue; }
        const bp = []; let p = f.start;
        for (const h of hs) { bp.push(b.subarray(p, h.at));
          if (h.op === "slice") { bp.push(Uint8Array.from([0x23, ...leb(G)])); p = h.at + h.len; continue; }
          if (h.op === "kcount") { bp.push(Uint8Array.from([0x23, ...leb(G + 1), 0x42, 1, 0x7c, 0x24, ...leb(G + 1)])); p = h.at; continue; }
          const ty = h.op === "notify" ? tN : h.op === "wait32" ? tW32 : h.op === "relax" ? tR : tW64;
          bp.push(Uint8Array.from([0x41, ...sleb(h.slot), 0x11, ...leb(ty), ...leb(hookTable)])); p = h.at + h.len; }
        bp.push(b.subarray(p, f.end)); const body = cat(bp);
        parts.push(Uint8Array.from(leb(body.length))); parts.push(body);
      }
      sec(10, cat(parts)); continue;
    }
    out.push(b.subarray(s.start, s.end));
  }
  return { bytes: cat(out), slots, hits, mem64, nSlice: hits.filter((h) => h.op === "slice").length };
}
