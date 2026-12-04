// gosym.mjs: a dependency-free Go symbolizer and runtime-layout reader for exhumo explain/record, used when
// llvm-symbolizer / llvm-dwarfdump / llvm-nm are not installed (llvm stays the first choice when present).
//   * ELF64 little-endian reader (sections, SHF_COMPRESSED zlib sections, .symtab)
//   * Go pclntab (Go 1.18+: magic 0xfffffff0 / 0xfffffff1): pc -> function, file:line, with inlined frames
//     (FUNCDATA_InlTree + PCDATA_InlTreeIndex), innermost first, like `llvm-symbolizer --inlining`.
//     .gopclntab survives `-s -w`, so stripped test binaries symbolize too.
//   * DWARF 4/5 .debug_info walk for struct member offsets (runtime.g, runtime.m, runtime.gobuf)
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

// ---------------------------------------------------------------- ELF
export function readElf(bufOrPath) {
  const b = typeof bufOrPath === "string" ? readFileSync(bufOrPath) : bufOrPath;
  if (b.length < 64 || b.readUInt32BE(0) !== 0x7f454c46) throw new Error("not an ELF file");
  if (b[4] !== 2 || b[5] !== 1) throw new Error("only 64-bit little-endian ELF is supported");
  const shoff = Number(b.readBigUInt64LE(40)), shentsize = b.readUInt16LE(58), shnum = b.readUInt16LE(60), shstrndx = b.readUInt16LE(62);
  const raw = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    raw.push({ nameOff: b.readUInt32LE(o), type: b.readUInt32LE(o + 4), flags: Number(b.readBigUInt64LE(o + 8)), addr: b.readBigUInt64LE(o + 16), offset: Number(b.readBigUInt64LE(o + 24)), size: Number(b.readBigUInt64LE(o + 32)), link: b.readUInt32LE(o + 40), entsize: Number(b.readBigUInt64LE(o + 56)) });
  }
  const strtab = raw[shstrndx];
  const cstr = (buf, off) => { let e = off; while (e < buf.length && buf[e]) e++; return buf.toString("utf8", off, e); };
  const sections = raw.map((s) => ({ ...s, name: strtab ? cstr(b, strtab.offset + s.nameOff) : "" }));
  const byName = new Map(sections.map((s) => [s.name, s]));
  const cache = new Map();
  const data = (name) => {
    if (cache.has(name)) return cache.get(name);
    const s = byName.get(name); if (!s || s.type === 8 /* NOBITS */) return null;
    let d = b.subarray(s.offset, s.offset + s.size);
    if (s.flags & 0x800) { // SHF_COMPRESSED: Elf64_Chdr { ch_type, reserved, ch_size, ch_addralign }, then zlib
      if (d.readUInt32LE(0) !== 1) throw new Error(`${name}: unsupported compression type ${d.readUInt32LE(0)}`);
      d = inflateSync(d.subarray(24));
    } else if (name.startsWith(".zdebug") && d.toString("ascii", 0, 4) === "ZLIB") d = inflateSync(d.subarray(12));
    cache.set(name, d); return d;
  };
  const symbols = () => {
    const st = byName.get(".symtab"); if (!st) return [];
    const strs = sections[st.link]; const out = [];
    for (let o = st.offset; o + 24 <= st.offset + st.size; o += 24) {
      const nm = b.readUInt32LE(o); if (!nm) continue;
      out.push({ name: cstr(b, strs.offset + nm), info: b[o + 4], shndx: b.readUInt16LE(o + 6), value: b.readBigUInt64LE(o + 8), size: Number(b.readBigUInt64LE(o + 16)) });
    }
    return out;
  };
  /** bytes at a virtual address (from the allocated section that holds it) */
  const at = (addr, len) => {
    const a = BigInt(addr);
    for (const s of sections) if (s.type !== 8 && s.addr && a >= s.addr && a + BigInt(len) <= s.addr + BigInt(s.size)) { const o = s.offset + Number(a - s.addr); return b.subarray(o, o + len); }
    return null;
  };
  return { buf: b, sections, section: (n) => byName.get(n) || null, data, symbols, at };
}

// ---------------------------------------------------------------- Go pclntab
function uvarint(b, o) { let v = 0, s = 0, x; do { x = b[o.p++]; v += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return v; }

export function goPclntab(elf) {
  const t = elf.data(".gopclntab"); if (!t) return null;
  const magic = t.readUInt32LE(0);
  if (magic !== 0xfffffff1 && magic !== 0xfffffff0) return null; // Go < 1.18: not supported
  const minLC = t[6], ptr = t[7]; if (ptr !== 8) return null;
  const word = (i) => Number(t.readBigUInt64LE(8 + i * 8));
  const nfunc = word(0); let textStart = BigInt(word(2));
  // newer linkers leave the header's textStart 0 (the runtime takes it from moduledata.text): runtime.text, else .text
  if (textStart === 0n) { let s0 = null; try { s0 = elf.symbols().find((x) => x.name === "runtime.text"); } catch {} textStart = s0 ? s0.value : (elf.section(".text")?.addr ?? 0n); }
  const funcname = word(3), cu = word(4), filetab = word(5), pctab = word(6), pcln = word(7);
  const ftab = t.subarray(pcln);
  const cstr = (off) => { let e = off; while (e < t.length && t[e]) e++; return t.toString("utf8", off, e); };
  const entryOff = (i) => ftab.readUInt32LE(i * 8), funcOff = (i) => ftab.readUInt32LE(i * 8 + 4);
  // the base of the funcdata offsets (Go 1.18+): the go:func.* symbol (moduledata.gofunc)
  let gofunc = null; const abi0 = new Set(); // entries of assembly functions: their ELF/DWARF name has the ".abi0" suffix
  try { for (const x of elf.symbols()) { if (x.name === "go:func.*" || x.name === "go.func.*") gofunc = x.value; else if (x.name.endsWith(".abi0")) abi0.add(x.value); } } catch {}
  const fn = (i) => {
    const o = funcOff(i), f = ftab.subarray(o);
    const npcdata = f.readUInt32LE(28), nfuncdata = f[43];
    return { entry: textStart + BigInt(f.readUInt32LE(0)), name: cstr(funcname + f.readInt32LE(4)), pcfile: f.readUInt32LE(20), pcln: f.readUInt32LE(24), npcdata, cuOff: f.readUInt32LE(32), startLine: f.readInt32LE(36),
      pcdata: (k) => (k < npcdata ? f.readUInt32LE(44 + 4 * k) : 0), funcdata: (k) => (k < nfuncdata ? f.readUInt32LE(44 + 4 * npcdata + 4 * k) : 0xffffffff) };
  };
  const pcvalue = (off, entry, target) => {
    if (!off) return -1;
    const o = { p: pctab + off }; let val = -1, pc = entry, first = true;
    for (;;) {
      const uv = uvarint(t, o); if (uv === 0 && !first) return -1;
      first = false;
      val += (uv & 1) ? -((uv + 1) / 2) : uv / 2; // zigzag (uv < 2^53)
      pc += BigInt(uvarint(t, o) * minLC);
      if (target < pc) return val;
    }
  };
  const file = (f, pc) => { const k = pcvalue(f.pcfile, f.entry, pc); if (k < 0) return "?"; const fo = t.readUInt32LE(cu + 4 * (f.cuOff + k)); return fo === 0xffffffff ? "?" : cstr(filetab + fo); };
  const find = (pc) => {
    if (pc < entryOffAbs(0) || pc >= entryOffAbs(nfunc)) return -1;
    let lo = 0, hi = nfunc; // largest i with entry(i) <= pc
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (entryOffAbs(m) <= pc) lo = m; else hi = m; }
    return lo;
  };
  function entryOffAbs(i) { return textStart + BigInt(entryOff(i)); }
  const inl = (f) => { // inline tree of f: entries { nameOff, parentPc, startLine } (Go 1.20+ layout, 16 bytes)
    const fd = f.funcdata(3); if (fd === 0xffffffff || gofunc === null) return null;
    return (ix) => { const e = elf.at(gofunc + BigInt(fd) + BigInt(16 * ix), 16); return e ? { name: cstr(funcname + e.readInt32LE(4)), parentPc: e.readInt32LE(8) } : null; };
  };
  /** pc -> [{ fn, file, line }] innermost first; [] if pc is not in Go code */
  const lookup = (pc0) => {
    const pc = BigInt(pc0); const i = find(pc); if (i < 0) return [];
    const f = fn(i); const frames = [];
    const tree = magic === 0xfffffff1 && f.npcdata > 2 ? inl(f) : null;
    let p = pc;
    for (let guard = 0; tree && guard < 64; guard++) {
      const ix = pcvalue(f.pcdata(2), f.entry, p); if (ix < 0) break;
      const e = tree(ix); if (!e) break;
      frames.push({ fn: e.name, file: file(f, p), line: pcvalue(f.pcln, f.entry, p) });
      p = f.entry + BigInt(e.parentPc);
    }
    frames.push({ fn: abi0.has(f.entry) ? f.name + ".abi0" : f.name, file: file(f, p), line: pcvalue(f.pcln, f.entry, p) });
    return frames;
  };
  return { lookup, nfunc, textStart };
}

/** symbolize(bin) -> (addr) -> [{ fn, file, line }] (innermost first), or null if bin has no Go pclntab */
export function goSymbolizer(bin) {
  let tab; try { tab = goPclntab(readElf(bin)); } catch { return null; }
  if (!tab) return null;
  const memo = new Map();
  return (a) => { const k = BigInt(a); if (!memo.has(k)) { let r = []; try { r = tab.lookup(k); } catch {} memo.set(k, r); } return memo.get(k); };
}

// ---------------------------------------------------------------- DWARF struct layouts
const DW = { TAG_structure_type: 0x13, TAG_member: 0x0d, AT_name: 0x03, AT_data_member_location: 0x38 };
/**
 * structLayouts(bin, names) -> { "runtime.g": { m: 48, sched: 56, ... }, ... } for the named struct types (first
 * definition wins), from .debug_info (DWARF 2..5, 64-bit addresses). Throws if the binary has no DWARF.
 */
export function structLayouts(binOrElf, names) {
  const elf = typeof binOrElf === "string" ? readElf(binOrElf) : binOrElf;
  const info = elf.data(".debug_info") || elf.data(".zdebug_info"), abbrevSec = elf.data(".debug_abbrev") || elf.data(".zdebug_abbrev");
  if (!info || !abbrevSec) throw new Error("no DWARF in the binary");
  const str = elf.data(".debug_str") || elf.data(".zdebug_str"), lstr = elf.data(".debug_line_str"), stroff = elf.data(".debug_str_offsets");
  const want = new Set(names); const out = {};
  const cstr = (b, off) => { if (!b) return ""; let e = off; while (e < b.length && b[e]) e++; return b.toString("utf8", off, e); };
  const abbrevCache = new Map();
  const abbrevs = (off) => {
    if (abbrevCache.has(off)) return abbrevCache.get(off);
    const m = new Map(); const o = { p: off };
    for (;;) {
      const code = uvarint(abbrevSec, o); if (!code) break;
      const tag = uvarint(abbrevSec, o); const children = abbrevSec[o.p++] === 1; const attrs = [];
      for (;;) { const at = uvarint(abbrevSec, o), form = uvarint(abbrevSec, o); let ic; if (form === 0x21) ic = svarint(abbrevSec, o); if (!at && !form) break; attrs.push([at, form, ic]); }
      m.set(code, { tag, children, attrs });
    }
    abbrevCache.set(off, m); return m;
  };
  function svarint(b, o) { let v = 0, s = 0, x; do { x = b[o.p++]; v += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); if (x & 0x40) v -= 2 ** s; return v; }
  let off = 0;
  while (off + 11 <= info.length && Object.keys(out).length < want.size) {
    let len = info.readUInt32LE(off), dw64 = false, hdr = 4;
    if (len === 0xffffffff) { len = Number(info.readBigUInt64LE(off + 4)); dw64 = true; hdr = 12; }
    const end = off + hdr + len; let p = off + hdr;
    const ver = info.readUInt16LE(p); p += 2;
    let abOff, asz;
    if (ver >= 5) { const ut = info[p++]; asz = info[p++]; abOff = dw64 ? Number(info.readBigUInt64LE(p)) : info.readUInt32LE(p); p += dw64 ? 8 : 4; if (ut === 2 || ut === 6) p += 8 + (dw64 ? 8 : 4); else if (ut === 4 || ut === 5) p += 8; }
    else { abOff = dw64 ? Number(info.readBigUInt64LE(p)) : info.readUInt32LE(p); p += dw64 ? 8 : 4; asz = info[p++]; }
    const ab = abbrevs(abOff); const osz = dw64 ? 8 : 4; let strBase = 8;
    const o = { p }; let depth = 0, cur = null, curDepth = -1;
    while (o.p < end) {
      const code = uvarint(info, o);
      if (!code) { depth--; if (depth < curDepth) { cur = null; curDepth = -1; } if (depth < 0) break; continue; }
      const a = ab.get(code); if (!a) break;
      let name = null, loc = null;
      for (const [at, form, ic] of a.attrs) {
        let v = null; let f = form;
        if (f === 0x16) f = uvarint(info, o); // indirect
        switch (f) {
          case 0x01: o.p += asz; break; // addr
          case 0x0b: case 0x11: case 0x25: case 0x29: v = info[o.p]; o.p += 1; break; // data1 ref1 strx1 addrx1
          case 0x05: case 0x12: case 0x26: case 0x2a: v = info.readUInt16LE(o.p); o.p += 2; break; // data2 ref2 strx2 addrx2
          case 0x27: case 0x2b: v = info.readUIntLE(o.p, 3); o.p += 3; break; // strx3 addrx3
          case 0x06: case 0x13: case 0x1c: case 0x28: case 0x2c: v = info.readUInt32LE(o.p); o.p += 4; break; // data4 ref4 ref_sup4 strx4 addrx4
          case 0x07: case 0x14: case 0x20: case 0x24: v = Number(info.readBigUInt64LE(o.p)); o.p += 8; break; // data8 ref8 ref_sig8 ref_sup8
          case 0x1e: o.p += 16; break; // data16
          case 0x0d: v = svarint(info, o); break; // sdata
          case 0x0f: case 0x15: case 0x1a: case 0x1b: case 0x22: case 0x23: v = uvarint(info, o); break; // udata ref_udata strx addrx loclistx rnglistx
          case 0x08: { const s0 = o.p; while (info[o.p]) o.p++; v = info.toString("utf8", s0, o.p); o.p++; break; } // string
          case 0x0e: v = cstr(str, dw64 ? Number(info.readBigUInt64LE(o.p)) : info.readUInt32LE(o.p)); o.p += osz; break; // strp
          case 0x1f: v = cstr(lstr, dw64 ? Number(info.readBigUInt64LE(o.p)) : info.readUInt32LE(o.p)); o.p += osz; break; // line_strp
          case 0x10: case 0x17: case 0x1d: o.p += osz; break; // ref_addr sec_offset strp_sup
          case 0x0c: o.p += 1; break; // flag
          case 0x19: break; // flag_present
          case 0x21: v = ic; break; // implicit_const
          case 0x0a: { const n = info[o.p]; o.p += 1 + n; break; } // block1
          case 0x03: { const n = info.readUInt16LE(o.p); o.p += 2 + n; break; }
          case 0x04: { const n = info.readUInt32LE(o.p); o.p += 4 + n; break; }
          case 0x09: case 0x18: { const n = uvarint(info, o); const s0 = o.p; o.p += n; if (at === DW.AT_data_member_location && info[s0] === 0x23) v = uvarint(info, { p: s0 + 1 }); break; } // block exprloc (DW_OP_plus_uconst)
          default: throw new Error(`DWARF form 0x${f.toString(16)} not supported`);
        }
        if (at === DW.AT_name) name = typeof v === "string" ? v : ((f >= 0x25 && f <= 0x28) || f === 0x1a) && stroff ? cstr(str, stroff.readUInt32LE(strBase + 4 * v)) : name;
        if (at === DW.AT_data_member_location && typeof v === "number") loc = v;
      }
      if (a.tag === DW.TAG_structure_type && name && want.has(name) && !out[name] && a.children) { cur = (out[name] = {}); curDepth = depth + 1; }
      else if (cur && a.tag === DW.TAG_member && depth === curDepth && name && loc !== null && !(name in cur)) cur[name] = loc;
      if (a.children) depth++;
    }
    off = end;
  }
  return out;
}

/** explain's goroutine layout string "m=..,sched=..,goid=..,curg=.." from DWARF, or null */
export function goLayoutJS(bin) {
  try {
    const L = structLayouts(bin, ["runtime.g", "runtime.m"]);
    const g = L["runtime.g"] || {}, m = L["runtime.m"] || {};
    const v = { m: g.m, sched: g.sched, goid: g.goid, curg: m.curg };
    return Object.values(v).every((x) => typeof x === "number") ? Object.entries(v).map(([k, x]) => `${k}=${x}`).join(",") : null;
  } catch { return null; }
}

/** record's goroutine-reader layout (struct offsets + symbol addresses), or null */
export function goRuntimeLayoutJS(bin) {
  try {
    const elf = readElf(bin);
    const L = structLayouts(elf, ["runtime.g", "runtime.gobuf", "runtime.m"]);
    const S = {};
    for (const s of elf.symbols()) if (["runtime.allgs", "runtime.allglen", "runtime.waitReasonStrings", "runtime.allm"].includes(s.name)) S[s.name] = Number(s.value);
    const g = L["runtime.g"], gb = L["runtime.gobuf"], m = L["runtime.m"];
    if (!g || !gb || !m || S["runtime.allgs"] === undefined) return null;
    const pick = (o, ks) => Object.fromEntries(ks.filter((k) => k in o).map((k) => [k, o[k]]));
    return { g: pick(g, ["m", "sched", "atomicstatus", "goid", "waitreason", "gopc"]), gobuf: pick(gb, ["sp", "pc", "lr", "bp"]), m: pick(m, ["curg"]), sym: S };
  } catch { return null; }
}
