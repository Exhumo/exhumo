// A small, dependency-free XML reader, enough for JUnit reports: elements, attributes, text, CDATA, comments,
// processing instructions and the five predefined entities plus numeric ones. No DTDs, no namespaces (prefixes kept).
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export const unescapeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m);

/** parseXml(text) -> root element { name, attrs, children: [element], text } */
export function parseXml(src) {
  if (src.length > 50e6) throw new Error("XML larger than 50 MB");
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0;
  const top = () => stack[stack.length - 1];
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { top().text += unescapeXml(src.slice(i)); break; }
    if (lt > i) top().text += unescapeXml(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) { const e = src.indexOf("-->", lt); i = e < 0 ? src.length : e + 3; continue; }
    if (src.startsWith("<![CDATA[", lt)) { const e = src.indexOf("]]>", lt); top().text += src.slice(lt + 9, e < 0 ? src.length : e); i = e < 0 ? src.length : e + 3; continue; }
    if (src.startsWith("<?", lt) || src.startsWith("<!", lt)) { const e = src.indexOf(">", lt); i = e < 0 ? src.length : e + 1; continue; }
    if (src[lt + 1] === "/") {
      const e = src.indexOf(">", lt); const name = src.slice(lt + 2, e).trim();
      while (stack.length > 1 && top().name !== name) stack.pop();   // tolerate unclosed children
      if (stack.length > 1) stack.pop();
      i = e + 1; continue;
    }
    // start tag: find its end, skipping quoted attribute values
    let j = lt + 1, q = null;
    for (; j < src.length; j++) { const c = src[j]; if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === ">") break; }
    let body = src.slice(lt + 1, j); const self = body.endsWith("/"); if (self) body = body.slice(0, -1);
    const m = body.match(/^([^\s/>]+)/); const el = { name: m ? m[1] : "", attrs: {}, children: [], text: "" };
    for (const a of body.slice(el.name.length).matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) el.attrs[a[1]] = unescapeXml(a[3] ?? a[4] ?? "");
    top().children.push(el);
    if (!self) stack.push(el);
    i = j + 1;
  }
  return root;
}

export function* walk(el) { yield el; for (const c of el.children) yield* walk(c); }
export const child = (el, name) => el.children.find((c) => c.name === name);
