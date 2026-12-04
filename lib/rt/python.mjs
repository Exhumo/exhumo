// Python runtime profile: CPython (official python:X.Y-alpine image, musl, arm64) + the project's environment.
//   exhumo flaky -- pytest tests/test_x.py::test_y        exhumo flaky -- python -m pytest -k name
//   exhumo flaky -- python script.py args
// Dependencies come from the project's own Python environment (the .venv next to the project, $VIRTUAL_ENV,
// EXHUMO_PYTHON or --python, else python3 on the PATH): pure-Python distributions are copied file by file from its
// site-packages (sources and metadata only: no .pyc, no RECORD), distributions with compiled modules are replaced
// by the musllinux aarch64 wheel of the same version from PyPI (verified sha256, cached).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname, basename, relative, resolve as presolve, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheDir, sha256 } from "./oci.mjs";
import { zipEntries } from "./zip.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** arm64 manifests of the official images (python:X.Y-alpine), pinned: the runtime of a Python image */
export const PY_IMAGES = {
  "3.11": "python:3.11-alpine@sha256:9c0d98ba174919c03786152f9d993a16ab3a094d9a065ce708a028d815af3535",
  "3.12": "python:3.12-alpine@sha256:218ad6ba54faeb7f1089f391c597a80c9d69ca88e561f71ebd77fb452d39249b",
  "3.13": "python:3.13-alpine@sha256:9cf2fdca7b3dd6082fd160ff5b8664f108c7441e200018a36554b2e8028f45df",
  "3.14": "python:3.14-alpine@sha256:f0b25c48745f2cedc4e06b32b410ef83835ee0248e8cfcbfe0dcdbce8542dc03",
};
export const PY_DEFAULT = "3.12";

const DROP_STDLIB = ["test", "idlelib", "tkinter", "turtledemo", "ensurepip", "lib2to3", "pydoc_data", "site-packages", "__phello__"];
/** base layer filter: musl, shared libraries, the interpreter and its stdlib (no tests, no pip, no headers) */
export function pyFilter(ver) {
  const std = `usr/local/lib/python${ver}/`;
  return (p, e) => {
    if (p === "lib/ld-musl-aarch64.so.1" || p === "lib/libc.musl-aarch64.so.1") return true;
    // shared libraries, minus apk's and the GPL-3.0 ones only interactive or dbm modules load (readline, gdbm)
    if (/^(lib|usr\/lib)\/[^/]+\.so[.\d]*$/.test(p)) return !/lib(apk|readline|history|gdbm)/.test(p);
    if (p.startsWith("usr/local/bin/python")) return true;
    if (/^usr\/local\/lib\/libpython/.test(p)) return true;
    if (p === "etc/passwd" || p === "etc/group" || p === "etc/os-release" || p === "etc/ssl/certs/ca-certificates.crt") return true;
    if (p.startsWith(std)) { const top = p.slice(std.length).split("/")[0]; return !DROP_STDLIB.includes(top) && !top.startsWith("config-") && e.type !== "dir"; }
    return false;
  };
}

// ---------------------------------------------------------------- the user's command
/** ["pytest", ...] | ["python", "-m", "pytest", ...] | ["python", "x.py", ...] -> { kind, args } or null */
export function parsePyCommand(rest) {
  const a = [...rest]; if (!a.length) return null;
  const exe = basename(a[0]);
  if (/^(pytest|py\.test)$/.test(exe)) return { kind: "pytest", args: a.slice(1) };
  if (/^python(3(\.\d+)?)?$/.test(exe)) {
    const r = a.slice(1);
    if (r[0] === "-m" && /^(pytest|py\.test)$/.test(r[1])) return { kind: "pytest", args: r.slice(2) };
    if (r[0] === "-m" && r[1] === "unittest") return { kind: "unittest", args: r.slice(2) };
    return { kind: "python", args: r };
  }
  return null;
}

// ---------------------------------------------------------------- the project's environment
export function hostPython(dir, o = {}) {
  const win = process.platform === "win32";
  const inVenv = (d) => (win ? [join(d, "Scripts", "python.exe")] : [join(d, "bin", "python")]);
  const c = [o.python, process.env.EXHUMO_PYTHON, ...inVenv(join(dir, ".venv")), ...inVenv(join(dir, "venv")), ...(o.root ? [...inVenv(join(o.root, ".venv"))] : []), ...(process.env.VIRTUAL_ENV ? inVenv(process.env.VIRTUAL_ENV) : []), ...(win ? ["python", "python3"] : ["python3", "python"])].filter(Boolean);
  for (const p of c) { if (p.includes("/") && !existsSync(p)) continue; try { execFileSync(p, ["-c", "pass"], { stdio: "ignore" }); return p; } catch {} }
  return null;
}
export function scanVersion(py) {
  const v = execFileSync(py, ["-I", "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], { encoding: "utf8" }).trim();
  return PY_IMAGES[v] ? v : null;
}
export function scanEnv(py, guestVer) {
  return JSON.parse(execFileSync(py, ["-I", join(HERE, "py-scan.py"), ...(guestVer ? [guestVer] : [])], { encoding: "utf8", maxBuffer: 1 << 28 }));
}

const SKIP_DISTS = new Set(["pip", "wheel", "exhumo"]);
const DROP_META = /\.dist-info\/(RECORD|INSTALLER|REQUESTED|direct_url\.json)$/;
const norm = (n) => n.toLowerCase().replace(/[-_.]+/g, "-");

/** musllinux aarch64 wheel of name==version for CPython ver ("3.12"), from PyPI, cached; null if none */
export async function nativeWheel(name, version, ver, log = () => {}) {
  const cp = `cp${ver.replace(".", "")}`;
  const r = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`);
  if (!r.ok) return null;
  const j = await r.json();
  const ok = (f) => {
    const m = /-([^-]+)-([^-]+)-([^-]+)\.whl$/.exec(f.filename); if (!m) return 0;
    const [, py, abi, plat] = m;
    if (!plat.split(".").some((t) => /^musllinux_1_[0-2]_aarch64$/.test(t))) return 0;
    if (py.split(".").includes(cp) && (abi === cp || abi === "none")) return 3;
    if (abi === "abi3" && py.split(".").some((t) => /^cp3\d+$/.test(t) && +t.slice(3) <= +cp.slice(3))) return 2;
    if (py.split(".").some((t) => /^py3/.test(t)) && abi === "none") return 1;
    return 0;
  };
  const best = (j.urls || []).filter((f) => f.packagetype === "bdist_wheel").map((f) => [ok(f), f]).filter(([s]) => s).sort((a, b) => b[0] - a[0] || (a[1].filename < b[1].filename ? -1 : 1))[0]?.[1];
  if (!best) return null;
  const f = cacheDir("wheels", best.digests.sha256 + ".whl");
  if (!existsSync(f)) {
    log(`python: fetching ${best.filename}`);
    const b = Buffer.from(await (await fetch(best.url)).arrayBuffer());
    if (sha256(b) !== best.digests.sha256) throw new Error(`${best.filename}: sha256 mismatch`);
    mkdirSync(dirname(f), { recursive: true }); writeFileSync(f + ".tmp", b); renameSync(f + ".tmp", f);
  }
  return { file: f, filename: best.filename, sha256: best.digests.sha256 };
}

/** add a wheel's files under site-packages (purelib/platlib data dirs folded in, scripts and headers dropped) */
export function addWheel(tree, sp, file) {
  for (const e of zipEntries(readFileSync(file))) {
    let n = e.name;
    const d = /^[^/]+\.data\/(purelib|platlib|scripts|headers|data)\/(.*)$/.exec(n);
    if (d) { if (d[1] !== "purelib" && d[1] !== "platlib") continue; n = d[2]; }
    if (DROP_META.test(n) || n.endsWith(".pyc")) continue;
    tree.set(`${sp}/${n}`, { type: "file", mode: e.exec ? 0o755 : 0o644, data: e.data });
  }
}

/**
 * pythonLayer({ dir, root, guestRoot, ver, o, log }) -> { tree entries added, deps: [...], warnings }
 * Adds the environment's distributions to the image tree under the guest site-packages.
 */
export async function addPythonEnv(tree, { dir, root, guestRoot, ver, o = {}, log = () => {} }) {
  const sp = `usr/local/lib/python${ver}/site-packages`;
  const py = hostPython(dir, o); const warnings = []; const deps = []; const paths = []; const generated = [];
  if (!py) { warnings.push("no Python found on this machine to read the project's environment from: only the standard library is in the guest (set EXHUMO_PYTHON or --python)"); return { deps, warnings, python: null }; }
  const env = scanEnv(py, ver);
  const hostOnly = new Set((env.hostOnly || []).map(norm));
  if (hostOnly.size) warnings.push(`left out (required only on this machine's platform or Python version): ${[...hostOnly].join(", ")}`);
  if (!env.python.startsWith(ver + ".") ) warnings.push(`the project's Python is ${env.python}, the guest runs CPython ${ver}: pure-Python packages are shared as they are (pick the guest version with --python-version)`);
  for (const d of env.dists.sort((a, b) => (norm(a.name) < norm(b.name) ? -1 : 1))) {
    if (SKIP_DISTS.has(norm(d.name)) || hostOnly.has(norm(d.name))) continue;
    if (d.editable) {
      // the project itself (pip install -e): its sources are shipped with the project; map its import roots
      let p; try { p = fileURLToPath(d.editable); } catch { p = decodeURIComponent(d.editable.replace(/^file:\/\//, "")); }
      const rel = relative(root, p);
      if (!rel.startsWith("..") && !isAbsolute(rel)) {
        const g = `/${guestRoot}${rel ? "/" + rel.split(sep).join("/") : ""}`;
        paths.push(existsSync(join(p, "src")) ? `${g}/src` : g);
        // files the build generated in the source tree and git ignores (a hatch-vcs / setuptools-scm version.py):
        // the editable install imports them from there, so they ship with the project
        try {
          const ign = execFileSync("git", ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", "."], { cwd: p, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 }).split("\0").filter((f) => /\.py$/.test(f) && !/(^|\/)(\.venv|venv|\.tox|\.nox|build|dist|node_modules|\.git|__pycache__|\.eggs)\//.test(f));
          for (const f of ign.sort()) tree.set(`${g.slice(1)}/${f}`, { type: "file", mode: 0o644, data: readFileSync(join(p, f)) });
          if (ign.length) generated.push(...ign);
        } catch {}
      } else warnings.push(`${d.name} is installed in editable mode from ${p}, outside the project: not shipped`);
      for (const f of d.files) if (/\.dist-info\//.test(f) && !DROP_META.test(f) && !/__editable__/.test(f) && existsSync(join(d.base, f))) tree.set(`${sp}/${f}`, { type: "file", mode: 0o644, data: readFileSync(join(d.base, f)) });
      deps.push({ name: d.name, version: d.version, how: "editable" });
      continue;
    }
    if (d.native) {
      const w = await nativeWheel(d.name, d.version, ver, log).catch((e) => { warnings.push(`${d.name}==${d.version}: ${e.message}`); return null; });
      if (!w) { warnings.push(`${d.name}==${d.version} has compiled modules and no musllinux aarch64 wheel for CPython ${ver} on PyPI: not in the guest`); continue; }
      addWheel(tree, sp, w.file); deps.push({ name: d.name, version: d.version, how: "wheel", wheel: w.filename, sha256: w.sha256 });
      continue;
    }
    let n = 0;
    for (const f of d.files) {
      if (DROP_META.test(f) || /__editable__/.test(f)) continue;
      const src = join(d.base, f); if (!existsSync(src)) continue;
      tree.set(`${sp}/${f}`, { type: "file", mode: 0o644, data: readFileSync(src) }); n++;
    }
    deps.push({ name: d.name, version: d.version, how: "copied", files: n });
  }
  if (generated.length) warnings.push(`shipped ${generated.length} git-ignored file(s) the build generated in the editable source tree: ${generated.slice(0, 4).join(", ")}${generated.length > 4 ? ", ..." : ""}`);
  if (paths.length) tree.set(`${sp}/exhumo-project.pth`, { type: "file", mode: 0o644, data: Buffer.from(paths.join("\n") + "\n") });
  return { deps, warnings, python: { exe: py, version: env.python } };
}

// ---------------------------------------------------------------- guest-side helpers (shipped in /opt/exhumo/py)
// The seeded lever: sys.setswitchinterval drawn log-uniform in 1 us .. 10 ms from the guest's getrandom (a function
// of the seed), AFTER the fork marker, so every seed forked from one snapshot draws its own.
export const SITECUSTOMIZE = `# exhumo guest profile (Python): fork marker + seeded GIL switch interval
import os, sys
def _exhumo_lever():
    if os.environ.get("EXHUMO_SWITCH"):
        sys.setswitchinterval(float(os.environ["EXHUMO_SWITCH"])); return
    u = int.from_bytes(os.urandom(4), "little") / 4294967296.0
    sys.setswitchinterval(10 ** (-6 + 4 * u))
if os.environ.get("EXHUMO_READY") == "start":
    sys.stdout.write("\\n@EXHUMO_READY\\n"); sys.stdout.flush()
    _exhumo_lever()
`;
export const PYTEST_PLUGIN = `# exhumo pytest plugin: the fork marker after collection (interpreter start-up, imports and collection are paid
# once per snapshot, not once per seed), then the seeded lever
import sys
def pytest_collection_finish(session):
    sys.stdout.write("\\n@EXHUMO_READY\\n"); sys.stdout.flush()
    import sitecustomize
    sitecustomize._exhumo_lever()
`;

/** guest argv + env of the user's Python command */
export function pyProgram(cmd, ver) {
  const exe = `/usr/local/bin/python${ver}`;
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C.UTF-8", TZ: "UTC", TERM: "dumb", PYTHONUNBUFFERED: "1", PYTHONPATH: "/opt/exhumo/py", PY_COLORS: "0", NO_COLOR: "1", EXHUMO: "1" };
  if (cmd.kind === "pytest") {
    env.EXHUMO_READY = "pytest";
    return { argv: [exe, "-m", "pytest", "-p", "exhumo_pytest", "-p", "no:cacheprovider", ...cmd.args], env };
  }
  env.EXHUMO_READY = "start";
  return { argv: cmd.kind === "unittest" ? [exe, "-m", "unittest", ...cmd.args] : [exe, ...cmd.args], env };
}
