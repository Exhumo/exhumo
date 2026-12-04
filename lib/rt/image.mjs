// Runtime images (opt-in): an initrd that runs a Python or Node.js test command of a project inside the guest.
//   image = base layer (runtime from a pinned OCI image, cached by hash) ++ application layer:
//     /init (assets/init-aarch64), /prog (assets/runner-aarch64), /etc/exhumo-{argv,env,cwd},
//     /opt/exhumo/<lang>/ (the profile: fork marker + seeded levers), dependencies, /src/<project>/...
// A sidecar <image>.json records how it was made (runtime pin, dependencies, command); nothing in it is needed to
// replay: the image alone defines the program, so `exhumo replay <image> --seed S` reproduces the run.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve, basename, relative, dirname, sep, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { baseLayer, writeImage } from "./rootfs.mjs";
import { projectFiles, addProject, gitRoot } from "./project.mjs";
import * as PY from "./python.mjs";
import * as JS from "./node.mjs";
import { sha256 } from "./oci.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const INIT = process.env.EXHUMO_INIT || join(HERE, "../../assets/init-aarch64");
export const RUNNER = process.env.EXHUMO_RUNNER || join(HERE, "../../assets/runner-aarch64");
export const READY = "line:@EXHUMO_READY";

/** which runtime a command line is for: "python" | "node" | null (null = not a runtime command: the Go paths) */
export function runtimeOf(rest) {
  if (!rest?.length) return null;
  if (PY.parsePyCommand(rest)) return "python";
  if (JS.parseNodeCommand(rest)) return "node";
  return null;
}

const nul = (a) => Buffer.from(a.map((x) => x + "\0").join(""));

/**
 * buildRuntimeImage(rest, { dir, out, name, pythonVersion, python, nodeVersion, log }) -> { initrd, meta }
 */
export async function buildRuntimeImage(rest, o = {}) {
  const log = o.log || (() => {});
  const lang = runtimeOf(rest); if (!lang) throw new Error(`not a Python or Node.js command: ${rest.join(" ")}`);
  const dir = resolve(o.dir || ".");
  const root = o.root ? resolve(o.root) : gitRoot(dir) || dir;
  const pname = basename(root).replace(/[^\w.-]+/g, "_") || "project";
  const guestRoot = `src/${pname}`;
  const relCwd = relative(root, dir).split(sep).join("/");
  const cwd = `/${guestRoot}${relCwd ? "/" + relCwd : ""}`;
  const tree = new Map();
  tree.set("init", { type: "file", mode: 0o755, data: readFileSync(INIT) });
  tree.set("prog", { type: "file", mode: 0o755, data: readFileSync(RUNNER) });
  tree.set("etc/hosts", { type: "file", mode: 0o644, data: Buffer.from("127.0.0.1 localhost\n::1 localhost\n") });
  tree.set("root", { type: "dir" });
  const meta = { tool: "exhumo", kind: "runtime-image", lang, command: rest, project: root, cwd, at: READY, warnings: [] };
  let base, prog;
  if (lang === "python") {
    const ver = o.pythonVersion || process.env.EXHUMO_PYTHON_VERSION || guessPyVersion(dir, o) || PY.PY_DEFAULT;
    if (!PY.PY_IMAGES[ver] && !o.image) throw new Error(`no pinned runtime for Python ${ver} (have ${Object.keys(PY.PY_IMAGES).join(", ")}; or give --image python:${ver}-alpine@sha256:...)`);
    const image = o.image || PY.PY_IMAGES[ver];
    base = await baseLayer({ image, filter: PY.pyFilter(ver), tag: `py2:${ver}`, log });
    const cmd = PY.parsePyCommand(rest);
    prog = PY.pyProgram(cmd, ver);
    tree.set("opt/exhumo/py/sitecustomize.py", { type: "file", mode: 0o644, data: Buffer.from(PY.SITECUSTOMIZE) });
    tree.set("opt/exhumo/py/exhumo_pytest.py", { type: "file", mode: 0o644, data: Buffer.from(PY.PYTEST_PLUGIN) });
    const env = await PY.addPythonEnv(tree, { dir, root, guestRoot, ver, o, log });
    meta.python = { version: ver, image: base.pinned, host: env.python }; meta.deps = env.deps; meta.warnings.push(...env.warnings);
    meta.mem = 384;
  } else {
    const ver = o.nodeVersion || process.env.EXHUMO_NODE_VERSION || JS.NODE_DEFAULT;
    if (!JS.NODE_IMAGES[ver] && !o.image) throw new Error(`no pinned runtime for Node.js ${ver} (have ${Object.keys(JS.NODE_IMAGES).join(", ")}; or give --image node:${ver}-alpine@sha256:...)`);
    const image = o.image || JS.NODE_IMAGES[ver];
    base = await baseLayer({ image, filter: JS.nodeFilter(), tag: `node1:${ver}`, log, transform: JS.stripNode });
    const cmd = JS.parseNodeCommand(rest);
    const r = await JS.nodeProgram(cmd, { root, dir, guestRoot, tree, log, nodeModules: o.nodeModules });
    prog = r; meta.node = { version: ver, image: base.pinned, runner: cmd.kind }; meta.warnings.push(...(r.warnings || []));
    meta.mem = 768;
  }
  // project files (node_modules is added by the node profile when needed)
  const pf = projectFiles(root, { skipDirs: lang === "node" ? ["node_modules"] : ["node_modules"], log });
  addProject(tree, guestRoot, pf.files);
  meta.projectFiles = pf.files.length; meta.projectBytes = pf.bytes;
  for (const kv of [].concat(o.env || [])) { const i = String(kv).indexOf("="); if (i < 1) throw new Error(`--env wants KEY=VALUE, got ${kv}`); prog.env[kv.slice(0, i)] = kv.slice(i + 1); }
  tree.set("etc/exhumo-argv", { type: "file", mode: 0o644, data: nul(prog.argv) });
  tree.set("etc/exhumo-env", { type: "file", mode: 0o644, data: nul(Object.entries(prog.env).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`)) });
  tree.set("etc/exhumo-cwd", { type: "file", mode: 0o644, data: Buffer.from(cwd + "\n") });
  meta.argv = prog.argv; meta.env = prog.env; meta.base = { file: base.file, sha: base.sha, bytes: base.bytes };
  // memory: the unpacked image lives in guest RAM; give the runtime room on top of it
  let raw = 0; for (const e of tree.values()) raw += e.data?.length || 0;
  meta.mem = Math.max(meta.mem, 64 * Math.ceil((raw / 2 ** 20 + base.bytes * 3 / 2 ** 20 + (lang === "node" ? 512 : 256)) / 64));
  const outDir = resolve(o.out || ".exhumo/build");
  const name = o.name || `${pname}-${sha256(rest.join("\0")).slice(0, 8)}`;
  const img = writeImage(join(outDir, `${name}.cpio.gz`), base.file, tree);
  meta.initrd = img.out; meta.bytes = img.bytes; meta.sha = img.sha;
  writeFileSync(img.out.replace(/\.cpio\.gz$/, ".json"), JSON.stringify(meta, null, 1));
  log(`image ${img.out} (${(img.bytes / 1e6).toFixed(1)} MB: runtime ${(base.bytes / 1e6).toFixed(1)} MB${base.cached ? " cached" : ""} + app ${(img.appBytes / 1e6).toFixed(1)} MB), ${lang}, mem ${meta.mem} MiB`);
  for (const w of meta.warnings) log(`warning: ${w}`);
  return { initrd: img.out, meta };
}

function guessPyVersion(dir, o) {
  try { const py = PY.hostPython(dir, o); if (!py) return null; const v = PY.scanVersion ? PY.scanVersion(py) : null; return v; } catch { return null; }
}

/** the sidecar of a runtime image, or null (Go/C/Rust images have none) */
export function runtimeMeta(initrd) {
  const f = String(initrd).replace(/\.cpio\.gz$/, ".json");
  if (f === initrd || !existsSync(f)) return null;
  try { const m = JSON.parse(readFileSync(f, "utf8")); return m.kind === "runtime-image" ? m : null; } catch { return null; }
}
