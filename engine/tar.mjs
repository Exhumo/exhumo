// engine/tar.mjs: read an npm package tarball (.tgz, ustar with optional pax headers) into memory. No dependencies, so
// the fork can be built and checked offline on any machine Node.js runs on (Linux, macOS, Windows).
import { gunzipSync, gzipSync } from "node:zlib";

const str = (b, o, n) => { const s = b.subarray(o, o + n); const z = s.indexOf(0); return (z < 0 ? s : s.subarray(0, z)).toString("utf8"); };
const oct = (b, o, n) => parseInt(str(b, o, n).trim() || "0", 8);

/** tgz bytes -> Map(path relative to the package root -> { data: Buffer, mode }) (the leading "package/" is removed) */
export const readTgz = (tgz) => readTar(gunzipSync(tgz));
/** tar bytes (uncompressed) -> the same Map */
export function readTar(b) {
  const out = new Map();
  let p = 0, pax = null;
  while (p + 512 <= b.length) {
    const h = b.subarray(p, p + 512);
    if (h.every((x) => x === 0)) break;
    const size = oct(h, 124, 12), type = String.fromCharCode(h[156] || 48), data = b.subarray(p + 512, p + 512 + size);
    p += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") { // pax extended header: "len key=value\n" records; only path matters here
      pax = {}; for (const rec of data.toString("utf8").split("\n")) { const m = rec.match(/^\d+ ([^=]+)=(.*)$/); if (m) pax[m[1]] = m[2]; }
      continue;
    }
    if (type === "g") continue;
    let name = pax?.path || (str(h, 345, 155) ? `${str(h, 345, 155)}/${str(h, 0, 100)}` : str(h, 0, 100));
    pax = null;
    if (type !== "0" && type !== "\0" && type !== "7") continue; // directories, links: npm packages have none that matter
    name = name.replace(/^\.?\/?package\//, "").replace(/^\/+/, "");
    if (!name || name.split("/").includes("..")) throw new Error(`tarball entry with an unsafe path: ${name}`);
    out.set(name, { data: Buffer.from(data), mode: oct(h, 100, 8) & 0o777 });
  }
  return out;
}

/** Map(rel -> { data, mode }) -> deterministic npm-style tar bytes (package/ prefix, fixed mtime, sorted, uncompressed) */
export function writeTar(files, { mtime = 499162500 } = {}) {
  const blocks = [];
  for (const [rel, e] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const name = `package/${rel}`; const h = Buffer.alloc(512);
    let n = name, prefix = "";
    if (Buffer.byteLength(n) > 100) { const i = n.lastIndexOf("/", 154); prefix = n.slice(0, i); n = n.slice(i + 1); }
    h.write(n, 0, 100); h.write(((e.mode || 0o644) & 0o777).toString(8).padStart(7, "0") + "\0", 100);
    h.write("0000000\0", 108); h.write("0000000\0", 116); h.write(e.data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write(mtime.toString(8).padStart(11, "0") + "\0", 136); h.write("        ", 148); h.write("0", 156);
    h.write("ustar\0", 257); h.write("00", 263); h.write(prefix, 345, 155);
    let sum = 0; for (const x of h) sum += x; h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, e.data, Buffer.alloc((512 - (e.data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
/** the same as a .tgz (gzip level 9; the tar inside is deterministic, the gzip bytes depend on the zlib build) */
export const writeTgz = (files, opts = {}) => gzipSync(writeTar(files, opts), { level: 9 });
