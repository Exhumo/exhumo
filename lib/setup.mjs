// exhumo setup go [1.26 | go1.26.11]: a Go toolchain for building your own tests, for a machine without Go. It
// downloads the official archive for this platform from go.dev into ~/.exhumo/go/<version> (an SDK directory that
// exhumo already searches, lib/gosdk.mjs), after checking its SHA-256 against the one go.dev publishes in its release
// list (https://go.dev/dl/?mode=json): an archive that does not match is deleted, never unpacked or run.
// Nothing else changes: your PATH and shell are untouched; exhumo build / flaky use that Go when there is no `go` on
// the PATH (or when go.mod needs it). Replaying a gallery case or a shared capsule needs no Go at all.
// EXHUMO_GO_MIRROR replaces https://go.dev/dl (same layout; plain http only on loopback).
import { join } from "node:path";
import { existsSync } from "node:fs";
import { verifiedInstall, fetchText, exhumoHome, tilde } from "./node-gate.mjs";
import { parseGoVersion, cmpGoVersion, gorootVersion, listSdks } from "./gosdk.mjs";

export const GO_MIRROR = "https://go.dev/dl";

/** go.dev's names for this platform -> { os, arch } or null */
export function goTarget(platform = process.platform, arch = process.arch) {
  const os = { darwin: "darwin", linux: "linux", win32: "windows" }[platform];
  const a = { x64: "amd64", arm64: "arm64", ia32: "386", arm: "armv6l", ppc64: "ppc64le", s390x: "s390x", riscv64: "riscv64", loong64: "loong64" }[arch];
  return os && a ? { os, arch: a } : null;
}

/** from go.dev's release list (?mode=json): -> { version, filename, sha256, size } of the archive for target, or null */
export function pickGoRelease(list, target, want = null) {
  const w = want ? parseGoVersion(want) : null;
  if (want && !w) throw new Error(`setup go ${want}: not a Go version (1.26, go1.26.11)`);
  const rels = (Array.isArray(list) ? list : []).filter((r) => parseGoVersion(r.version) && (w ? (w.rank === 0 ? (() => { const v = parseGoVersion(r.version); return v.major === w.major && v.minor === w.minor && v.release; })() : cmpGoVersion(r.version, w) === 0) : r.stable));
  rels.sort((a, b) => cmpGoVersion(b.version, a.version));
  for (const r of rels) {
    const f = (r.files || []).find((x) => x.kind === "archive" && x.os === target.os && x.arch === target.arch);
    if (f && /^[0-9a-f]{64}$/.test(f.sha256) && /^go[\w.-]+\.(tar\.gz|zip)$/.test(f.filename)) return { version: r.version, filename: f.filename, sha256: f.sha256, size: f.size || 0 };
  }
  return null;
}

export async function setupGo({ want = null, env = process.env, platform = process.platform, arch = process.arch, log = () => {} } = {}) {
  const t = goTarget(platform, arch);
  if (!t) throw new Error(`go.dev has no Go build for ${platform}-${arch}`);
  const base = String(env.EXHUMO_GO_MIRROR || GO_MIRROR).replace(/\/+$/, "");
  const listUrl = `${base}/?mode=json${want ? "&include=all" : ""}`;
  let list; try { list = JSON.parse(await fetchText(listUrl, { env })); } catch (e) { throw new Error(`could not read go.dev's release list (${listUrl}): ${e.message}`); }
  const rel = pickGoRelease(list, t, want);
  if (!rel) throw new Error(`${listUrl} lists no ${want ? `${want} ` : "stable "}archive for ${t.os}-${t.arch}`);
  const root = join(exhumoHome(env), "go"), final = join(root, rel.version);
  if (gorootVersion(final) === rel.version && existsSync(join(final, ".exhumo-verified"))) return { version: rel.version, root: final, already: true };
  log(`downloading ${rel.filename}${rel.size ? ` (${Math.round(rel.size / 1e6)} MB)` : ""} from ${base}/${rel.filename}`);
  await verifiedInstall({ url: `${base}/${rel.filename}`, file: rel.filename, sha256: rel.sha256, root, inner: "go", final, env, record: { list: listUrl, version: rel.version } });
  if (gorootVersion(final) !== rel.version) throw new Error(`${final}: the unpacked archive is not ${rel.version} (VERSION file)`);
  return { version: rel.version, root: final, already: false };
}

export async function cmdSetup({ pos, opt: o }) {
  const what = pos[0];
  if (what !== "go") {
    const node = process.env.__EXHUMO_FROM_NODE ? ` (this command runs with Node.js ${process.version}, picked automatically: the default node is ${process.env.__EXHUMO_FROM_NODE})` : "";
    return { code: what ? 64 : 0, result: { ok: !what, error: what ? `setup ${what}: unknown (setup go)` : null }, text: `exhumo setup go [1.26 | go1.26.11]: download the official Go into ~/.exhumo/go (SHA-256 checked against go.dev), for building your own tests on a machine without Go.\nNode.js 24 needs no setup: on an older Node.js, exhumo finds a Node.js 24 on the machine or offers a verified download (--yes)${node}.` };
  }
  const env = process.env;
  const say = o.json || o.quiet ? () => {} : (m) => process.stderr.write(`exhumo: ${m}\n`);
  const r = await setupGo({ want: pos[1] || null, env, log: say });
  const bin = join(r.root, "bin", process.platform === "win32" ? "go.exe" : "go");
  const used = listSdks(env).some((x) => x.root === r.root);
  const text = [
    `${r.already ? "already installed" : "installed"}: ${r.version} in ${tilde(r.root, env)}${r.already ? "" : " (SHA-256 checked against go.dev's release list)"}`,
    used ? `exhumo build, flaky and hunt <pkg> use it when there is no go on the PATH, or when go.mod needs it (--go ${r.version.replace(/^go/, "")} picks it explicitly).`
      : `EXHUMO_GO_SDKS is set and does not list ${tilde(join(exhumoHome(env), "go"), env)}: pass --go ${bin}, or add that directory to EXHUMO_GO_SDKS.`,
    `To use it in your shell too: export PATH="${r.root}/bin:$PATH"`,
  ].join("\n");
  return { code: 0, result: { ok: true, version: r.version, root: r.root, bin, alreadyInstalled: r.already }, text };
}

