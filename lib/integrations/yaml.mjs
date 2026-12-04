// The YAML subset .exhumo/config.yml uses: nested maps by indentation, "- " lists (of scalars or maps), inline
// [a, b] lists and {k: v} maps, quoted and plain scalars, booleans, numbers, null, # comments. No anchors, no
// multi-line strings, no tags: a config file that needs them is a config file that is too clever.
function scalar(s) {
  s = s.trim();
  if (s === "" || s === "~" || s === "null") return null;
  if (s === "true") return true; if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return +s;
  if (/^".*"$/.test(s)) return JSON.parse(s);
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^\[.*\]$/.test(s)) return splitTop(s.slice(1, -1)).map(scalar);
  if (/^\{.*\}$/.test(s)) return Object.fromEntries(splitTop(s.slice(1, -1)).map((kv) => { const i = kv.indexOf(":"); return [kv.slice(0, i).trim(), scalar(kv.slice(i + 1))]; }));
  return s;
}
function splitTop(s) {
  const out = []; let d = 0, q = null, cur = "";
  for (const c of s) { if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === "[" || c === "{") d++; else if (c === "]" || c === "}") d--; else if (c === "," && !d) { out.push(cur); cur = ""; continue; } cur += c; }
  if (cur.trim()) out.push(cur); return out;
}
const stripComment = (l) => { let q = null; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === "#" && (i === 0 || /\s/.test(l[i - 1]))) return l.slice(0, i); } return l; };

export function parseYaml(text) {
  const lines = text.split(/\r?\n/).map(stripComment).map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim() && l.trim() !== "---");
  let i = 0;
  const ind = (l) => l.match(/^ */)[0].length;
  function block(level) {
    if (i >= lines.length) return null;
    if (lines[i].trim().startsWith("- ") || lines[i].trim() === "-") {
      const arr = [];
      while (i < lines.length && ind(lines[i]) === level && lines[i].trim().startsWith("-")) {
        const rest = lines[i].trim().slice(1).trim();
        if (!rest) { i++; arr.push(block(ind(lines[i] || ""))); continue; }
        if (/^[\w.-]+\s*:(\s|$)/.test(rest) && !/^["'[{]/.test(rest)) {     // "- key: v" starts a map item
          lines[i] = " ".repeat(level + 2) + rest; arr.push(block(level + 2));
        } else { arr.push(scalar(rest)); i++; }
      }
      return arr;
    }
    const obj = {};
    while (i < lines.length && ind(lines[i]) === level) {
      const l = lines[i].trim(); const m = l.match(/^("[^"]+"|'[^']+'|[^:]+?)\s*:(?:\s+(.*))?$/);
      if (!m) throw new Error(`config.yml line "${l}": expected key: value`);
      const key = scalar(m[1]); i++;
      if (m[2] != null && m[2] !== "") obj[key] = scalar(m[2]);
      else obj[key] = i < lines.length && ind(lines[i]) > level ? block(ind(lines[i])) : (i < lines.length && ind(lines[i]) === level && lines[i].trim().startsWith("- ") ? block(level) : null);
    }
    return obj;
  }
  return lines.length ? block(ind(lines[0])) : {};
}
