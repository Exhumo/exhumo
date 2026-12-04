// The project files shipped into a runtime image. In a git work tree: every tracked file and every untracked file
// that is not ignored. A tracked file without local changes is taken from the index blob, so the bytes are the
// committed ones whatever the checkout did to them (core.autocrlf on Windows); its mode is git's (0644, 0755 or a
// symlink). Changed and untracked files come from the work tree with mode 0644 (file systems disagree on
// execute bits). Outside git: a walk that skips the usual environment and cache directories. Sorted paths: the same
// tree gives the same layer on every machine.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, lstatSync, statSync, readlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SKIP_DIRS = new Set([".git", ".hg", ".svn", ".venv", "venv", ".tox", ".nox", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".exhumo", ".idea", ".vscode", ".cache", ".next", ".turbo", ".nyc_output", "node_modules"]);
const SKIP_FILE = /\.(pyc|pyo)$/;
const git = (cwd, args, enc = "utf8") => execFileSync("git", args, { cwd, encoding: enc, maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "ignore"] });

export function gitRoot(dir) {
  try { return git(dir, ["rev-parse", "--show-toplevel"]).trim(); } catch { return null; }
}

/** blob contents by sha, in one `git cat-file --batch` */
function blobs(cwd, shas) {
  const out = new Map(); if (!shas.length) return out;
  const r = spawnSync("git", ["cat-file", "--batch"], { cwd, input: shas.join("\n") + "\n", maxBuffer: 1 << 30 });
  if (r.status !== 0) return out;
  const b = r.stdout; let off = 0;
  while (off < b.length) {
    const nl = b.indexOf(10, off); const head = b.subarray(off, nl).toString(); const [sha, type, size] = head.split(" ");
    if (type === "missing" || size === undefined) { off = nl + 1; continue; }
    const n = +size; out.set(sha, b.subarray(nl + 1, nl + 1 + n)); off = nl + 1 + n + 1;
  }
  return out;
}

/**
 * projectFiles(root) -> { files: [{ rel, data | abs, mode, link? }], bytes, source: "git"|"walk" }
 * opts.skipDirs: more directory names to leave out; maxBytes: stop shipping (with a warning) past this size.
 */
export function projectFiles(root, { skipDirs = [], maxBytes = 64 * 2 ** 20, log = () => {} } = {}) {
  const skip = new Set([...SKIP_DIRS, ...skipDirs]);
  const keep = (f) => !f.split("/").some((s) => skip.has(s)) && !SKIP_FILE.test(f);
  const files = []; let total = 0, stopped = false;
  const push = (f) => {
    if (stopped) return;
    const size = f.data ? f.data.length : f.size || 0;
    if (total + size > maxBytes) { log(`warning: project files exceed ${maxBytes >> 20} MiB: ${f.rel} and later files are not shipped`); stopped = true; return; }
    total += size; files.push(f);
  };
  if (gitRoot(root)) {
    try {
      // tracked: "<mode> <sha> <stage>\t<path>"
      const idx = git(root, ["ls-files", "-s", "-z", "--", "."]).split("\0").filter(Boolean).map((l) => { const t = l.indexOf("\t"); const [mode, sha] = l.slice(0, t).split(" "); return { mode, sha, rel: l.slice(t + 1) }; });
      const changed = new Set(git(root, ["diff", "--name-only", "-z", "HEAD", "--", "."]).split("\0").filter(Boolean));
      const prefix = git(root, ["rev-parse", "--show-prefix"]).trim();
      const relOf = (p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
      const untracked = git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", "."]).split("\0").filter(Boolean);
      const clean = idx.filter((e) => !changed.has(prefix + e.rel) && !changed.has(e.rel) && e.mode !== "160000" && keep(e.rel));
      const bl = blobs(root, [...new Set(clean.map((e) => e.sha))]); const cleanSet = new Set(clean);
      const byRel = new Map();
      for (const e of idx) {
        if (!keep(e.rel) || e.mode === "160000") continue; // submodules are not followed
        const data = bl.get(e.sha);
        if (data && cleanSet.has(e)) byRel.set(e.rel, e.mode === "120000" ? { rel: e.rel, link: data.toString() } : { rel: e.rel, data, mode: e.mode === "100755" ? 0o755 : 0o644 });
        else byRel.set(e.rel, { rel: e.rel, wt: true });
      }
      for (const u of untracked) if (keep(relOf(u))) byRel.set(relOf(u), { rel: relOf(u), wt: true });
      for (const rel of [...byRel.keys()].sort()) {
        let f = byRel.get(rel);
        if (f.wt) {
          const p = join(root, rel); let st; try { st = lstatSync(p); } catch { continue; } // deleted in the work tree
          if (st.isSymbolicLink()) f = { rel, link: readlinkSync(p) };
          else if (st.isFile()) f = { rel, abs: p, size: st.size, mode: 0o644 };
          else continue;
        }
        push(f);
      }
      return { files, bytes: total, source: "git" };
    } catch (e) { log(`warning: git listing failed (${e.message.split("\n")[0]}): walking the directory instead`); files.length = 0; total = 0; stopped = false; }
  }
  const list = [];
  const walk = (d) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n); const st = lstatSync(p);
      if (st.isDirectory()) { if (!skip.has(n)) walk(p); }
      else if (st.isFile() || st.isSymbolicLink()) list.push(relative(root, p).split(sep).join("/"));
    }
  };
  walk(root);
  for (const rel of list.sort()) {
    if (!keep(rel)) continue;
    const p = join(root, rel); const st = lstatSync(p);
    push(st.isSymbolicLink() ? { rel, link: readlinkSync(p) } : { rel, abs: p, size: st.size, mode: 0o644 });
  }
  return { files, bytes: total, source: "walk" };
}

/** add project files to an image tree under guestRoot */
export function addProject(tree, guestRoot, files) {
  for (const f of files) {
    const g = `${guestRoot}/${f.rel}`.replace(/^\/+/, "");
    if (f.link !== undefined) tree.set(g, { type: "symlink", link: f.link });
    else tree.set(g, { type: "file", mode: f.mode ?? 0o644, data: f.data ?? readFileSync(f.abs) });
  }
}

export const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
export { existsSync };
