// A small JSON Schema (draft 2020-12) validator for the subset exhumo's schemas use (no dependency):
// type, enum, const, properties, required, additionalProperties, items, pattern, minimum, maximum, allOf, anyOf,
// oneOf, if/then/else, $ref (same file "#/$defs/x" and sibling files "other.schema.json#/$defs/x").
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function loader(dir) {
  const cache = new Map();
  return (file) => { if (!cache.has(file)) cache.set(file, JSON.parse(readFileSync(join(dir, file), "utf8"))); return cache.get(file); };
}

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const typeOk = (t, v) => { const a = typeOf(v); return t === a || (t === "number" && a === "integer"); };
const ptr = (doc, p) => p.split("/").slice(1).reduce((o, k) => o?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], doc);

/** validate(value, file, load) -> array of error strings (empty = valid) */
export function validate(value, file, load) {
  const errs = [];
  const v = (x, s, file, at) => {
    if (s === true || s === undefined) return true;
    if (s === false) { errs.push(`${at}: not allowed`); return false; }
    const before = errs.length;
    if (s.$ref) {
      const [f, frag = ""] = s.$ref.split("#"); const tf = f || file; const root = load(tf);
      const target = frag ? ptr(root, frag) : root;
      if (!target) errs.push(`${at}: unresolved $ref ${s.$ref}`); else v(x, target, tf, at);
    }
    if (s.type) { const ts = [].concat(s.type); if (!ts.some((t) => typeOk(t, x))) errs.push(`${at}: expected ${ts.join("|")}, got ${typeOf(x)}`); }
    if ("const" in s && JSON.stringify(s.const) !== JSON.stringify(x)) errs.push(`${at}: expected ${JSON.stringify(s.const)}`);
    if (s.enum && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(x))) errs.push(`${at}: ${JSON.stringify(x)} not in ${JSON.stringify(s.enum)}`);
    if (typeof x === "string" && s.pattern && !new RegExp(s.pattern, "u").test(x)) errs.push(`${at}: ${JSON.stringify(x).slice(0, 60)} does not match ${s.pattern}`);
    if (typeof x === "number") { if (s.minimum !== undefined && x < s.minimum) errs.push(`${at}: < ${s.minimum}`); if (s.maximum !== undefined && x > s.maximum) errs.push(`${at}: > ${s.maximum}`); }
    if (typeOf(x) === "object") {
      for (const r of s.required || []) if (!(r in x)) errs.push(`${at}: missing required ${r}`);
      for (const [k, val] of Object.entries(x)) {
        if (s.properties && k in s.properties) v(val, s.properties[k], file, `${at}.${k}`);
        else if (s.additionalProperties !== undefined && s.additionalProperties !== true) v(val, s.additionalProperties, file, `${at}.${k}`);
      }
    }
    if (Array.isArray(x) && s.items) x.forEach((it, i) => v(it, s.items, file, `${at}[${i}]`));
    for (const sub of s.allOf || []) v(x, sub, file, at);
    const alt = (list, need) => {
      const res = list.map((sub) => { const e = errs.length; v(x, sub, file, at); const bad = errs.splice(e); return bad; });
      const n = res.filter((r) => !r.length).length;
      if (need === "any" ? n === 0 : n !== 1) errs.push(`${at}: ${need === "any" ? "matches none of anyOf" : `matches ${n} of oneOf`} (${res.map((r) => r[0]).filter(Boolean).slice(0, 2).join("; ")})`);
    };
    if (s.anyOf) alt(s.anyOf, "any");
    if (s.oneOf) alt(s.oneOf, "one");
    if (s.if) { const e = errs.length; v(x, s.if, file, at); const failed = errs.splice(e).length > 0; if (!failed && s.then) v(x, s.then, file, at); if (failed && s.else) v(x, s.else, file, at); }
    return errs.length === before;
  };
  v(value, load(file), file, "$");
  return errs;
}
