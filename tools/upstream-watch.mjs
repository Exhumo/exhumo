#!/usr/bin/env node
// upstream-watch.mjs: compare a new upstream unkernel release with Exhumo's frozen fork (engine/). REPORT ONLY: it
// never changes engine/, package.json or node_modules; upgrading is a deliberate, reviewed change (docs/licensing.md,
// docs/engine-interface.md "Upgrading the engine").
//
//   node tools/upstream-watch.mjs                       latest release on the npm registry (npm pack, network)
//   node tools/upstream-watch.mjs --version V           that release
//   node tools/upstream-watch.mjs --tarball FILE.tgz    a release you downloaded (offline)
//   options: --json   --hashes --images DIR (also replay the gallery on the candidate fork and compare every hash)
//            --keep DIR (leave the candidate fork there)
// Reports: what changed in the package (files, sizes, the kernel wasm), whether each patch of engine/patches/series
// still applies (cleanly, with offsets, already upstream, or conflicting), the interface symbols Exhumo uses that
// disappeared, and the hash verdict: "unchanged" (same kernel wasm and same patched host files: same runs), "changes"
// (another kernel build: its build id is part of every schedule, so every seed hash changes) or "unknown" (host JS
// changed: measure with --hashes). Exit 0 when every patch applies and no hash changes; 1 otherwise; 2 on error.
import { readFileSync, mkdtempSync, rmSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readTgz } from "../engine/tar.mjs";
import { forkManifest, upstreamTarball, applySeries, loadSeries, treeHashes, writeTree } from "../engine/apply.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
// the SDK surface Exhumo uses (docs/engine-interface.md): [file, token]
const SURFACE = [
  ["dist/node.mjs", "createKernel"], ["dist/node.mjs", "loadKernelModule"], ["dist/node.mjs", "encodeSnapshot"], ["dist/node.mjs", "decodeSnapshot"],
  ["dist/_chunks/core.mjs", "smpKernelFromBundle"], ["dist/_chunks/core.mjs", "gunzipIfNeeded"], ["dist/_chunks/core.mjs", "createKernelOn"], ["dist/_chunks/core.mjs", "var Kernel = class"],
  ["dist/_chunks/core.mjs", "setIrqBits"], ["dist/_chunks/node.mjs", "nodePlatform"], ["dist/_chunks/node.mjs", "/*unkernel-worker:cpu*/"], ["dist/web.mjs", "createKernel"],
];

export function compare(newTree, { base = readTgz(readFileSync(upstreamTarball())), series = loadSeries() } = {}) {
  const m = forkManifest();
  const hb = treeHashes(base), hn = treeHashes(newTree);
  const pkg = (t) => { try { return JSON.parse(t.get("package.json").data.toString("utf8")); } catch { return {}; } };
  const files = { added: [], removed: [], changed: [] };
  // the vendored base has no renderer wasm (fork.json "removed"): a release that has them did not add them
  for (const f of Object.keys(hn)) if (!(f in hb)) { if (!m.removed.includes(f)) files.added.push(f); } else if (hb[f] !== hn[f]) files.changed.push({ file: f, size: [base.get(f).data.length, newTree.get(f).data.length] });
  for (const f of Object.keys(hb)) if (!(f in hn)) files.removed.push(f);
  const r = applySeries(newTree, series);
  const fork = r.ok ? treeHashes(r.tree) : null;
  const wasm = hn["dist/unkernel.wasm"] ?? null;
  const hostSame = !!fork && m.changed.every((f) => fork[f] === m.files[f]) && ["dist/node.mjs", "dist/_chunks/client.mjs"].every((f) => fork[f] === m.files[f]);
  const surface = SURFACE.filter(([f, tok]) => !newTree.get(f)?.data.toString("utf8").includes(tok)).map(([f, tok]) => `${f}: ${tok}`);
  let verdict, why;
  if (wasm !== m.wasmSha256) { verdict = "changes"; why = `unkernel.wasm differs (sha256 ${String(wasm).slice(0, 16)}, fork ${m.wasmSha256.slice(0, 16)}): another kernel build; every seed hash, gallery and reference must be re-recorded`; }
  else if (!r.ok) { verdict = "unknown"; why = "same kernel wasm, but a patch does not apply: the candidate fork cannot be built"; }
  else if (hostSame) { verdict = "unchanged"; why = "same kernel wasm and byte-identical patched host files: same runs"; }
  else { verdict = "unknown"; why = "same kernel wasm, JS host changed: measure (--hashes)"; }
  return {
    base: { version: m.upstream.version, tarballSha256: m.upstream.sha256 }, candidate: { version: pkg(newTree).version ?? null, license: pkg(newTree).license ?? null, wasmSha256: wasm },
    files, patches: r.report, patchesApply: r.ok, surfaceMissing: surface, hash: { verdict, why }, fork: r.ok ? r.tree : null,
  };
}

function fetchRelease(spec, dir) {
  const r = spawnSync("npm", ["pack", spec, "--pack-destination", dir, "--silent"], { encoding: "utf8", shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(`npm pack ${spec}: ${(r.stderr || r.error?.message || "").trim().split("\n").pop()}`);
  return join(dir, r.stdout.trim().split("\n").pop());
}
function measure(forkDir, images) {
  // replay the gallery on the candidate fork (unpinned) and on the current fork; compare entry by entry
  const run = (env) => { const x = spawnSync(process.execPath, [join(ROOT, "bin/exhumo.mjs"), "gallery", "verify", "--json", ...(images ? ["--images", images] : [])], { encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, ...env } }); try { return JSON.parse(x.stdout).entries; } catch { return null; } };
  const cur = run({}), cand = run({ EXHUMO_ENGINE_DIR: forkDir, EXHUMO_ALLOW_UNPINNED: "1" });
  if (!cur || !cand) return { error: "gallery verify did not run" };
  return cur.filter((e) => e.hash).map((e) => { const c = cand.find((x) => x.case === e.case && x.which === e.which); return { entry: `${e.case} ${e.which}`, fork: e.hash, candidate: c?.hash ?? c?.state ?? null, same: c?.hash === e.hash }; });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = process.argv.slice(2);
  const opt = (f, v) => { const i = a.indexOf(f); if (i < 0) return null; const r = v ? a[i + 1] : true; a.splice(i, v ? 2 : 1); return r; };
  const json = opt("--json"), hashes = opt("--hashes"), images = opt("--images", 1), keep = opt("--keep", 1), tarball = opt("--tarball", 1), version = opt("--version", 1);
  const tmp = mkdtempSync(join(tmpdir(), "exhumo-upstream-"));
  try {
    const m = forkManifest();
    if (!tarball && !version) {
      const v = spawnSync("npm", ["view", "unkernel", "version"], { encoding: "utf8", shell: process.platform === "win32" });
      const latest = v.stdout?.trim();
      if (v.status !== 0 || !latest) throw new Error(`npm view unkernel version: ${(v.stderr || "no answer").trim().split("\n").pop()} (offline? use --tarball FILE)`);
      if (latest === m.upstream.version) { const out = { candidate: { version: latest }, base: { version: m.upstream.version }, note: "no newer release on the registry" }; console.log(json ? JSON.stringify(out, null, 2) : `upstream: latest unkernel is ${latest}, the fork's base: nothing to compare`); process.exit(0); }
    }
    const file = tarball ? resolve(tarball) : fetchRelease(`unkernel@${version || "latest"}`, tmp);
    const bytes = readFileSync(file);
    const r = compare(readTgz(bytes));
    r.candidate.tarballSha256 = sha256(bytes);
    if (r.fork && (hashes || keep)) {
      const dir = keep ? resolve(keep) : join(tmp, "fork"); mkdirSync(dir, { recursive: true }); writeTree(dir, r.fork);
      if (keep) r.kept = dir;
      if (hashes) r.measured = measure(dir, images);
    }
    delete r.fork;
    const bad = !r.patchesApply || r.hash.verdict !== "unchanged" || (r.measured && (r.measured.error || r.measured.some((x) => !x.same)));
    if (json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(`unkernel ${r.candidate.version} (${file}, sha256 ${r.candidate.tarballSha256.slice(0, 16)}) vs fork base ${r.base.version}`);
      console.log(`  licence: ${r.candidate.license}${r.candidate.license !== m.upstream.license ? `  (CHANGED from ${m.upstream.license}: review docs/licensing.md)` : ""}`);
      console.log(`  files: ${r.files.added.length} added, ${r.files.removed.length} removed, ${r.files.changed.length} changed`);
      for (const f of r.files.added) console.log(`    + ${f}`);
      for (const f of r.files.removed) console.log(`    - ${f}`);
      for (const f of r.files.changed) console.log(`    ~ ${f.file} (${f.size[0]} -> ${f.size[1]} bytes)`);
      console.log(`  patches: ${r.patchesApply ? "all apply" : "DO NOT all apply"}`);
      for (const p of r.patches) console.log(`    ${p.state.padEnd(10)} ${p.name}${p.detail ? `  (${p.detail})` : ""}`);
      if (r.surfaceMissing.length) console.log(`  interface: missing ${r.surfaceMissing.join("; ")}`);
      console.log(`  hashes: ${r.hash.verdict}: ${r.hash.why}`);
      if (r.measured?.error) console.log(`  measured: ${r.measured.error}`);
      else if (r.measured) for (const x of r.measured) console.log(`    ${x.same ? "same" : "DIFF"} ${x.entry}: fork ${x.fork}, candidate ${x.candidate}`);
      if (r.kept) console.log(`  candidate fork kept in ${r.kept} (not installed)`);
      console.log(`  report only: nothing was changed. ${bad ? "Upgrading needs work (see above)." : "An upgrade would keep every hash."}`);
    }
    process.exitCode = bad ? 1 : 0;
  } catch (e) { console.error(`upstream-watch: ${e.message}`); process.exitCode = 2; }
  finally { rmSync(tmp, { recursive: true, force: true }); }
}
