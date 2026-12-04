// fastmod.mjs: cheaper kernel instantiation for snapshot restores ("fast restore").
// V8 spends most of WebAssembly.instantiate() on the export object: unkernel.wasm exports 14252 symbols (13113 functions,
// 1138 globals) and only ~500 are ever read by the host. pruneExports() rewrites the export section to keep the names the
// host can reach (every identifier that occurs in the unkernel JS + our engine, plus the kw_/wasm_/__wasm_sys_ families).
// stripStart() drops the start function (__wasm_init_memory: data-segment copy + .bss fill), which a restore overwrites
// anyway: loadSnapshot copies every non-zero chunk of the snapshot and zeroes the rest below _end.
// Neither touches code, data, tables or the name section, so guest behaviour and hashes are unchanged (checked on boot and fork runs of both insn-clock profiles).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as Engine from "./index.mjs";
const uleb = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
function sections(b) {
  let p = 8; const out = [];
  const u = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  while (p < b.length) { const st = p; const id = b[p++]; const n = u(); out.push({ id, st, body: p, end: p + n }); p += n; }
  return out;
}
export function rewrite(b, { keepExport = null, start = true } = {}) {
  const parts = [b.subarray(0, 8)];
  for (const s of sections(b)) {
    if (s.id === 8 && !start) continue;
    if (s.id === 7 && keepExport) {
      let p = s.body; const u = () => { let r = 0, sh = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** sh; sh += 7; } while (x & 0x80); return r; };
      const n = u(); const kept = [];
      for (let i = 0; i < n; i++) { const e0 = p; const L = u(); const name = b.subarray(p, p + L).toString(); p += L; p++; u(); if (keepExport(name)) kept.push(b.subarray(e0, p)); }
      const body = Buffer.concat([Buffer.from(uleb(kept.length)), ...kept]);
      parts.push(Buffer.from([7, ...uleb(body.length)]), body); continue;
    }
    parts.push(b.subarray(s.st, s.end));
  }
  return Buffer.concat(parts);
}
export function hostWords(extraFiles = []) {
  const files = ["_chunks/core.mjs", "_chunks/node.mjs", "node.mjs", "_chunks/client.mjs"].map((f) => Engine.sdkFilePath(f));
  const txt = [...files, ...extraFiles].map((f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } }).join("\n");
  return new Set(txt.match(/[A-Za-z_$][\w$]*/g));
}
export function fastKernelBytes(bytes, { restore = false, extraFiles = [] } = {}) {
  const w = hostWords(extraFiles);
  return rewrite(bytes, { keepExport: (n) => w.has(n) || /^(__wasm_sys_|kw_|wasm_|__wasm)/.test(n), start: !restore });
}
