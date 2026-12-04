// Bundle the isomorphic search engine (lib/atlas/normalize.mjs, lib/atlas-search-core.mjs, lib/atlas-search-text.mjs)
// into one classic script for the static page: each module becomes a function scope, its imports are read from the
// modules before it. normalize.mjs's node:crypto (used only for a signature id) gets a small pure-JS hash.
import { readFileSync } from "node:fs";

const MODS = [
  ["normalize", new URL("../lib/atlas/normalize.mjs", import.meta.url)],
  ["core", new URL("../lib/atlas-search-core.mjs", import.meta.url)],
  ["text", new URL("../lib/atlas-search-text.mjs", import.meta.url)],
];
const NAME = { "./atlas/normalize.mjs": "normalize", "./atlas-search-core.mjs": "core", "./atlas-search-text.mjs": "text" };
const CRYPTO = `const createHash = () => { let s = ""; return { update(x) { s += x; return this; }, digest() { let h1 = 0x811c9dc5, h2 = 0x01000193; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = Math.imul(h2 ^ c, 2246822519) >>> 0; } return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")); } }; };`;

export function bundleEngine() {
  const out = ["(() => {", "\"use strict\";"];
  for (const [name, url] of MODS) {
    let src = readFileSync(url, "utf8");
    const exports = [];
    src = src.replace(/^import \{ createHash \} from "node:crypto";$/m, CRYPTO);
    src = src.replace(/^import \{([^}]+)\} from "([^"]+)";$/gm, (_, names, from) => {
      const m = NAME[from]; if (!m) throw new Error(`bundle: ${name} imports ${from}`);
      return `const {${names}} = M_${m};`;
    });
    if (/^import /m.test(src)) throw new Error(`bundle: unhandled import in ${name}`);
    src = src.replace(/^export (function|const|let|class) (\w+)/gm, (_, kw, id) => { exports.push(id); return `${kw} ${id}`; });
    if (/^export /m.test(src)) throw new Error(`bundle: unhandled export in ${name}`);
    out.push(`const M_${name} = (() => {\n${src}\nreturn { ${exports.join(", ")} };\n})();`);
  }
  out.push("window.ExhumoAtlas = { ...M_core, ...M_text };", "})();");
  return out.join("\n");
}
