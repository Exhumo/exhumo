// thunks.mjs: a tiny wasm module whose exported functions forward to JS imports (so they can sit in a funcref table
// and be call_indirect'ed by the kernel). sigs: array of {params:[0x7f|0x7e...], result: 0x7f}; import i is env.f<i>.
const leb = (v) => { const o = []; do { let x = v & 0x7f; v >>>= 7; if (v) x |= 0x80; o.push(x); } while (v); return o; };
const str = (s) => { const b = [...new TextEncoder().encode(s)]; return [...leb(b.length), ...b]; };
const sec = (id, body) => [id, ...leb(body.length), ...body];
export function thunkModule(sigs) {
  const n = sigs.length;
  const types = sigs.flatMap((s) => [0x60, ...leb(s.params.length), ...s.params, ...(s.result ? [1, s.result] : [0])]);
  const imports = sigs.flatMap((_, i) => [...str("env"), ...str("f" + i), 0x00, ...leb(i)]);
  const funcs = sigs.flatMap((_, i) => leb(i));
  const exps = sigs.flatMap((_, i) => [...str("t" + i), 0x00, ...leb(n + i)]);
  const bodies = sigs.flatMap((s, i) => { const code = [0x00, ...s.params.flatMap((_, k) => [0x20, ...leb(k)]), 0x10, ...leb(i), 0x0b]; return [...leb(code.length), ...code]; });
  const bytes = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...sec(1, [...leb(n), ...types]), ...sec(2, [...leb(n), ...imports]), ...sec(3, [...leb(n), ...funcs]),
    ...sec(7, [...leb(n), ...exps]), ...sec(10, [...leb(n), ...bodies])];
  return new WebAssembly.Module(Uint8Array.from(bytes));
}
