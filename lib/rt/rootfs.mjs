// Guest root file systems for interpreted runtimes, as layered initrds: a base layer (the runtime, from a pinned OCI
// image, cached by hash) followed by an application layer (exhumo's /init and runner, the program description, the
// dependencies and the project files). Linux unpacks concatenated gzip'd newc archives in order, so the base layer
// is built once per runtime pin and reused byte for byte by every image.
// Reproducible by construction like lib/build.mjs: sorted paths, inode/uid/gid/mtime 0, fixed modes, gzip mtime 0
// and OS byte 3; the bytes depend only on the inputs and on the zlib of the running Node.js release line.
import { gzipSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { resolve as ociResolve, blob, applyLayers, cacheDir, sha256 } from "./oci.mjs";

function ent(name, mode, data = Buffer.alloc(0)) {
  const n = Buffer.from(name + "\0");
  const fields = [0, mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, n.length, 0];
  const h = Buffer.from("070701" + fields.map((x) => x.toString(16).toUpperCase().padStart(8, "0")).join(""));
  const pad = (len) => Buffer.alloc((4 - (len % 4)) % 4);
  const head = Buffer.concat([h, n]);
  return Buffer.concat([head, pad(head.length), data, pad(data.length)]);
}

/**
 * tree: Map(guestPath -> { type: "file"|"dir"|"symlink", mode, data, link }) -> raw newc archive.
 * Parent directories are added; a file's mode keeps only its execute bits (0755 or 0644).
 */
export function cpioTree(tree) {
  const items = new Map();
  const addDirs = (p) => { const s = p.split("/"); for (let i = 1; i < s.length; i++) { const d = s.slice(0, i).join("/"); if (!items.has(d)) items.set(d, [0o40755, Buffer.alloc(0)]); } };
  for (const [p0, e] of tree) {
    const p = p0.replace(/^\/+/, ""); if (!p) continue; addDirs(p);
    if (e.type === "dir") items.set(p, [0o40755, Buffer.alloc(0)]);
    else if (e.type === "symlink") items.set(p, [0o120777, Buffer.from(e.link)]);
    else items.set(p, [(e.mode & 0o111 ? 0o100755 : 0o100644), Buffer.from(e.data)]);
  }
  const names = [...items.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([...names.map((k) => ent(k, ...items.get(k))), ent("TRAILER!!!", 0)]);
}

export function gzMember(raw, level = 6) {
  const gz = gzipSync(raw, { level }); gz[4] = gz[5] = gz[6] = gz[7] = 0; gz[9] = 3; return gz;
}

/**
 * baseLayer({ image, keep, drop, tag }) -> { file, sha, pinned, bytes }
 * image: OCI ref (with @sha256 pin for reproducibility); keep(path) / drop(path) filter the merged tree.
 * Cached as <cache>/rootfs/<key>.cpio.gz where key = sha256(pinned ref + filter tag).
 */
export async function baseLayer({ image, filter, tag, log = () => {}, transform = null }) {
  const r = await ociResolve(image);
  const key = sha256(`${r.pinned}\n${tag}`).slice(0, 16);
  const file = cacheDir("rootfs", `${key}.cpio.gz`);
  if (existsSync(file)) { const b = readFileSync(file); return { file, sha: sha256(b).slice(0, 12), pinned: r.pinned, bytes: b.length, config: r.config, cached: true }; }
  log(`runtime: fetching ${r.pinned} (${r.layers.length} layers)`);
  const bufs = []; for (const d of r.layers) bufs.push(await blob(image, d));
  const fs = applyLayers(bufs);
  const tree = new Map(); for (const [p, e] of fs) if (filter(p, e)) tree.set(p, e);
  if (transform) transform(tree);
  const gz = gzMember(cpioTree(tree), 9);
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file + ".tmp", gz); renameSync(file + ".tmp", file);
  log(`runtime: base layer ${file} (${(gz.length / 1e6).toFixed(1)} MB)`);
  return { file, sha: sha256(gz).slice(0, 12), pinned: r.pinned, bytes: gz.length, config: r.config, cached: false };
}

/** image = base layer bytes ++ application layer (gzip member) */
export function writeImage(out, baseFile, appTree) {
  const app = gzMember(cpioTree(appTree), 6);
  const img = Buffer.concat([readFileSync(baseFile), app]);
  mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, img);
  return { out, bytes: img.length, appBytes: app.length, sha: sha256(img).slice(0, 12) };
}
