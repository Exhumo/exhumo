// Runtime base layers for interpreted languages, from OCI images (Docker Hub official images by default).
// An image is pinned by its linux/arm64 manifest digest; every blob is verified against its sha256 and cached under
// the exhumo cache (EXHUMO_CACHE, default ~/.exhumo/cache), so the same pin gives the same bytes on every machine,
// and a pinned runtime is fetched once.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { gunzipSync } from "node:zlib";

export const cacheDir = (...p) => join(process.env.EXHUMO_CACHE || join(homedir(), ".exhumo", "cache"), ...p);
export const sha256 = (b) => createHash("sha256").update(b).digest("hex");

const ACCEPT_INDEX = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";
const ACCEPT_MANIFEST = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

/** "python:3.12-alpine@sha256:..." | "docker.io/library/node:24-alpine" -> { registry, repo, tag, digest } */
export function parseRef(ref) {
  let r = String(ref), digest = null;
  const at = r.indexOf("@"); if (at >= 0) { digest = r.slice(at + 1); r = r.slice(0, at); }
  let registry = "registry-1.docker.io";
  const first = r.split("/")[0];
  if (r.includes("/") && (first.includes(".") || first.includes(":"))) { registry = first === "docker.io" ? registry : first; r = r.slice(first.length + 1); }
  let tag = "latest"; const c = r.lastIndexOf(":"); if (c > r.lastIndexOf("/")) { tag = r.slice(c + 1); r = r.slice(0, c); }
  if (registry === "registry-1.docker.io" && !r.includes("/")) r = `library/${r}`;
  return { registry, repo: r, tag, digest };
}

const tokens = new Map();
async function token(reg, repo, www) {
  const k = `${reg}/${repo}`; if (tokens.has(k)) return tokens.get(k);
  const m = /realm="([^"]+)"(?:,service="([^"]+)")?/.exec(www || "");
  if (!m) return null;
  const u = `${m[1]}?${m[2] ? `service=${encodeURIComponent(m[2])}&` : ""}scope=repository:${repo}:pull`;
  const r = await fetch(u); if (!r.ok) throw new Error(`registry token ${u}: HTTP ${r.status}`);
  const j = await r.json(); const t = j.token || j.access_token; tokens.set(k, t); return t;
}
async function get(reg, repo, path, accept) {
  const url = `https://${reg}/v2/${repo}/${path}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const t = tokens.get(`${reg}/${repo}`);
    const r = await fetch(url, { headers: { ...(accept ? { Accept: accept } : {}), ...(t ? { Authorization: `Bearer ${t}` } : {}) } });
    if (r.status === 401) { tokens.delete(`${reg}/${repo}`); await token(reg, repo, r.headers.get("www-authenticate")); continue; }
    if (r.status === 429 || r.status >= 500) { await new Promise((ok) => setTimeout(ok, 2000 * (attempt + 1))); continue; }
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }
  throw new Error(`${url}: giving up after retries`);
}

/** blob by digest, verified and cached */
export async function blob(ref, digest) {
  const hex = digest.replace(/^sha256:/, ""); const f = cacheDir("oci", "sha256", hex);
  if (existsSync(f)) return readFileSync(f);
  const { registry, repo } = parseRef(ref);
  const b = await get(registry, repo, `blobs/${digest}`);
  if (sha256(b) !== hex) throw new Error(`blob ${digest} of ${ref}: sha256 mismatch`);
  mkdirSync(dirname(f), { recursive: true }); writeFileSync(f + ".tmp", b); renameSync(f + ".tmp", f);
  return b;
}

/**
 * resolve(ref) -> { ref, pinned: "repo:tag@sha256:<arm64 manifest>", layers: [digest...], config }
 * A ref with @digest names the arm64 manifest (or an index, from which arm64 is taken) and needs no tag lookup
 * once its blobs are cached: the manifest itself is cached by digest too.
 */
export async function resolve(ref) {
  const p = parseRef(ref);
  const cached = (d) => { const f = cacheDir("oci", "sha256", d.replace(/^sha256:/, "")); return existsSync(f) ? readFileSync(f) : null; };
  const fetchManifest = async (d, accept) => {
    const c = cached(d); if (c) return JSON.parse(c);
    const b = await get(p.registry, p.repo, `manifests/${d}`, accept);
    if (d.startsWith("sha256:") && sha256(b) !== d.slice(7)) throw new Error(`manifest ${d}: sha256 mismatch`);
    if (d.startsWith("sha256:")) { const f = cacheDir("oci", "sha256", d.slice(7)); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, b); }
    return JSON.parse(b);
  };
  let m = await fetchManifest(p.digest || p.tag, `${ACCEPT_INDEX}, ${ACCEPT_MANIFEST}`);
  let digest = p.digest;
  if (m.manifests) {
    const arm = m.manifests.find((x) => x.platform?.architecture === "arm64" && x.platform?.os === "linux");
    if (!arm) throw new Error(`${ref}: no linux/arm64 image`);
    digest = arm.digest; m = await fetchManifest(arm.digest, ACCEPT_MANIFEST);
  }
  if (!digest) throw new Error(`${ref}: tag resolves to a single-platform manifest; pin it with @sha256:...`);
  const config = JSON.parse(await blob(ref, m.config.digest));
  if (config.architecture && config.architecture !== "arm64") throw new Error(`${ref}: image is ${config.architecture}, the guest is arm64`);
  return { ref, pinned: `${p.repo.replace(/^library\//, "")}:${p.tag}@${digest}`, layers: m.layers.map((l) => l.digest), config };
}

// ---------------------------------------------------------------- tar (ustar + pax + GNU long names)
/** entries of a (gzip'd) tar: { path, type: "file"|"dir"|"symlink"|"link", mode, data, link } */
export function* tarEntries(buf) {
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  let off = 0, pax = {}, longName = null, longLink = null;
  const str = (b) => { const i = b.indexOf(0); return b.subarray(0, i < 0 ? b.length : i).toString("utf8"); };
  const oct = (b) => { const s = str(b).trim(); return s ? parseInt(s, 8) : 0; };
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512); if (h.every((x) => x === 0)) break;
    let size = oct(h.subarray(124, 136)); const tf = String.fromCharCode(h[156] || 48);
    if (h[124] & 0x80) { size = 0; for (let i = 125; i < 136; i++) size = size * 256 + h[i]; }
    const data = buf.subarray(off + 512, off + 512 + size); off += 512 + Math.ceil(size / 512) * 512;
    if (tf === "x") { const t = data.toString("utf8"); let i = 0; while (i < t.length) { const sp = t.indexOf(" ", i); const n = +t.slice(i, sp); const kv = t.slice(sp + 1, i + n - 1); const eq = kv.indexOf("="); pax[kv.slice(0, eq)] = kv.slice(eq + 1); i += n; } continue; }
    if (tf === "g") continue;
    if (tf === "L") { longName = str(data); continue; }
    if (tf === "K") { longLink = str(data); continue; }
    const prefix = str(h.subarray(345, 500)); let path = pax.path || longName || (prefix ? `${prefix}/${str(h.subarray(0, 100))}` : str(h.subarray(0, 100)));
    const link = pax.linkpath || longLink || str(h.subarray(157, 257));
    pax = {}; longName = longLink = null;
    path = path.replace(/^\.?\/+/, "").replace(/\/+$/, "");
    const mode = oct(h.subarray(100, 108)) & 0o7777;
    const type = tf === "5" ? "dir" : tf === "2" ? "symlink" : tf === "1" ? "link" : tf === "0" || tf === "7" || tf === "\0" ? "file" : null;
    if (type && path) yield { path, type, mode, data: type === "file" ? data : null, link };
  }
}

/** apply OCI layers in order (with whiteouts) -> Map(path -> entry) */
export function applyLayers(bufs) {
  const fs = new Map();
  for (const b of bufs) {
    for (const e of tarEntries(b)) {
      const base = e.path.split("/").pop(), dir = e.path.slice(0, -base.length - 1);
      if (base === ".wh..wh..opq") { for (const k of [...fs.keys()]) if (k.startsWith(dir + "/")) fs.delete(k); continue; }
      if (base.startsWith(".wh.")) { const t = (dir ? dir + "/" : "") + base.slice(4); fs.delete(t); for (const k of [...fs.keys()]) if (k.startsWith(t + "/")) fs.delete(k); continue; }
      if (e.type === "link") { const t = fs.get(e.link.replace(/^\.?\/+/, "")); if (t) fs.set(e.path, { ...t, path: e.path }); continue; }
      fs.set(e.path, e);
    }
  }
  return fs;
}
