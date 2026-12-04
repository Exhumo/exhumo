// Build step: Go package (or prebuilt static aarch64 binary) -> /prog + /init in a gzip'd newc cpio initrd.
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, lstatSync, readdirSync, openSync, readSync, closeSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, resolve, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { selectGo, sdkEnv, goBuildVersion } from "./gosdk.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const INIT = process.env.EXHUMO_INIT || join(HERE, "../assets/init-aarch64");
/** PID 1 for images with package fixtures: the same init, plus a chdir to the directory named by /etc/exhumo-cwd */
export const INIT_CWD = process.env.EXHUMO_INIT_CWD || join(HERE, "../assets/init-cwd-aarch64");

// --- cpio (newc) writer. Reproducible by construction: entries sorted by path, inode/uid/gid/mtime all 0, fixed modes,
// gzip header with mtime 0 and a fixed OS byte. The image depends only on /init, /prog, the extra files and the
// deflate implementation of the running Node.js (zlib is pinned per Node.js release line).
function ent(name, mode, data = Buffer.alloc(0)) {
  const n = Buffer.from(name + "\0");
  const fields = [0, mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, n.length, 0];
  const h = Buffer.from("070701" + fields.map((x) => x.toString(16).toUpperCase().padStart(8, "0")).join(""));
  const pad = (len) => Buffer.alloc((4 - (len % 4)) % 4);
  const head = Buffer.concat([h, n]);
  return Buffer.concat([head, pad(head.length), data, pad(data.length)]);
}

/** Raw (uncompressed) newc archive of the guest tree; exported for tests. */
export function cpioArchive(prog, { files = {}, hosts = true, init = INIT, cwd = null } = {}) {
  const items = new Map(); // path -> [mode, data]
  const dirs = new Set(["dev", "proc", "tmp"]);
  if (hosts) dirs.add("etc");
  for (const g of Object.keys(files)) { const segs = g.replace(/^\/+/, "").split("/").slice(0, -1); for (let i = 1; i <= segs.length; i++) dirs.add(segs.slice(0, i).join("/")); }
  for (const d of dirs) items.set(d, [0o40755, Buffer.alloc(0)]);
  if (hosts) items.set("etc/hosts", [0o100644, Buffer.from("127.0.0.1 localhost\n")]);
  if (cwd) { dirs.add("etc"); items.set("etc", [0o40755, Buffer.alloc(0)]); items.set("etc/exhumo-cwd", [0o100644, Buffer.from(cwd + "\n")]); }
  items.set("init", [0o100755, readFileSync(init)]);
  items.set("prog", [0o100755, readFileSync(prog)]);
  for (const [g, h] of Object.entries(files)) items.set(g.replace(/^\/+/, ""), [0o100644, readFileSync(h)]);
  // byte-wise order: a parent directory always sorts before its children
  const names = [...items.keys()].sort((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
  return Buffer.concat([...names.map((k) => ent(k, ...items.get(k))), ent("TRAILER!!!", 0)]);
}

/** mkinitrd(prog, out, { files: {"/guest/path": "/host/path"}, hosts: true }) -> out */
export function mkinitrd(prog, out, o = {}) {
  const gz = gzipSync(cpioArchive(prog, o), { level: 9 });
  gz[4] = gz[5] = gz[6] = gz[7] = 0; // MTIME = 0
  gz[9] = 3; // OS = Unix, whatever platform built it (zlib writes 0x0a on Windows)
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, gz);
  return out;
}

/** Inspect an ELF header: { elf, arch, static } */
export function elfInfo(path) {
  const fd = openSync(path, "r"); const b = Buffer.alloc(64); readSync(fd, b, 0, 64, 0);
  if (b.readUInt32BE(0) !== 0x7f454c46) { closeSync(fd); return { elf: false }; }
  const machine = b.readUInt16LE(18); const phoff = Number(b.readBigUInt64LE(32)); const phentsize = b.readUInt16LE(54), phnum = b.readUInt16LE(56);
  let interp = false; const ph = Buffer.alloc(phentsize * phnum); readSync(fd, ph, 0, ph.length, phoff); closeSync(fd);
  for (let i = 0; i < phnum; i++) if (ph.readUInt32LE(i * phentsize) === 3) interp = true; // PT_INTERP
  return { elf: true, arch: machine === 183 ? "arm64" : machine === 62 ? "amd64" : `machine-${machine}`, static: !interp };
}

/**
 * Environment for reproducible guest builds: the same source + Go version + module versions give the same bytes,
 * whatever the source directory, user, machine or clock. User GOFLAGS are replaced (not merged): put build tags in
 * --tags. EXHUMO_GOFLAGS adds flags on purpose (for example -mod=mod), and is part of what defines the build.
 */
export function goEnv() {
  const env = { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "arm64", GOARM64: "v8.0", GOFLAGS: process.env.EXHUMO_GOFLAGS || "", GOEXPERIMENT: "", SOURCE_DATE_EPOCH: "0", GOTOOLCHAIN: process.env.GOTOOLCHAIN || "local" };
  for (const k of ["GOAMD64", "GOARM", "GO386", "CGO_CFLAGS", "CGO_LDFLAGS", "GODEBUG"]) delete env[k];
  return env;
}

/**
 * The aarch64 Linux C toolchain that `-race` needs (the race runtime is cgo: CGO_ENABLED=1, external static link).
 * EXHUMO_RACE_CC names it explicitly; else aarch64-linux-gnu-gcc on the PATH, else `gcc` on an arm64 Linux host.
 * Returns { cc, version } or null. Probing runs `<cc> --version` only.
 */
export function raceToolchain(env = process.env) {
  const cands = env.EXHUMO_RACE_CC ? [env.EXHUMO_RACE_CC] : ["aarch64-linux-gnu-gcc", ...(process.platform === "linux" && process.arch === "arm64" ? ["gcc"] : [])];
  for (const cc of cands) {
    try { const v = execFileSync(cc, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env }).split("\n")[0].trim(); return { cc, version: v }; } catch {}
  }
  return null;
}
export const RACE_HINT = "-race needs an aarch64 Linux C cross compiler with a static libc: apt install gcc-aarch64-linux-gnu (Debian/Ubuntu), dnf install gcc-aarch64-linux-gnu sysroot-aarch64-fc*-glibc (Fedora), or set EXHUMO_RACE_CC";
export const RACE_IGNORED = "-race needs cgo and an aarch64 C cross compiler (none found: see exhumo doctor) and is ignored: exhumo finds races by exploring schedules instead";
/** Environment and go flags of a -race build (TSan inside the guest): cgo on, the cross compiler, external static link. */
export function raceBuild(tc) {
  return { env: { CGO_ENABLED: "1", CC: tc.cc }, flags: ["-race", "-ldflags=-buildid= -linkmode=external -extldflags=-static"] };
}

const isInitrd = (p) => /\.cpio(\.gz)?$/.test(p) || (existsSync(p) && statSync(p).isFile() && readFileSync(p).subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])));

/**
 * build(target, { test, outDir, dir, files, name, goFlags, race, go, log }) -> { kind, binary, initrd, race?, go? }
 * target: a .cpio.gz (returned as is), a static aarch64 ELF (wrapped), or a Go package/dir (compiled; `go test -c` if test).
 * race: { cc } from raceToolchain(): build with the Go race detector (cgo, static external link); the binary and
 * initrd get a `.race` suffix so they never replace the plain build.
 * go: --go <version|path> (see gosdk.mjs), or the result of selectGo(). Without it: EXHUMO_GO, else `go` on the PATH,
 * else, when go.mod needs a newer Go than that, the matching installed SDK. The result's `go` is the Go version
 * recorded in the binary (runtime.Version()) and where the toolchain came from.
 */
export function build(target, o = {}) {
  const log = o.log || (() => {});
  const outDir = resolve(o.outDir || ".exhumo/build");
  if (existsSync(target) && statSync(target).isFile()) {
    if (isInitrd(target)) return { kind: "initrd", initrd: resolve(target) };
    if (!statSync(target).size) throw new Error(`${target}: empty file, not a program`);
    const e = elfInfo(target);
    if (!e.elf) throw new Error(`${target}: neither an initrd (.cpio.gz) nor an ELF binary`);
    if (e.arch !== "arm64") throw new Error(`${target}: is ${e.arch}; the guest is aarch64 (GOARCH=arm64, --target aarch64-unknown-linux-musl, aarch64-linux-gnu-gcc -static)`);
    if (!e.static) throw new Error(`${target}: is dynamically linked; the guest has no libc. Link statically (CGO_ENABLED=0, musl, -static)`);
    const name = o.name || basename(target);
    const initrd = mkinitrd(target, join(outDir, `${name}.cpio.gz`), { files: o.files });
    log(`initrd ${initrd} (${(statSync(initrd).size / 1e6).toFixed(1)} MB) from binary ${target}`);
    return { kind: "binary", binary: resolve(target), initrd };
  }
  // Go package (import path, ./relative or directory): never a flag (go test -c -toolexec=... runs a program)
  if (typeof target !== "string" || !target || target.startsWith("-")) throw new Error(`${target}: not a Go package (a package path must not start with "-")`);
  const cwd = resolve(o.dir || ".");
  const pkg = target;
  const name = (o.name || (pkg === "." ? basename(cwd) : basename(pkg.replace(/\/\.\.\.$/, ""))) + (o.test ? ".test" : "")) + (o.race ? ".race" : "");
  const bin = join(outDir, name);
  const rb = o.race ? raceBuild(o.race) : null;
  const sel = o.go && typeof o.go === "object" ? o.go : selectGo(o.go, cwd, { log });
  const env = sdkEnv({ ...goEnv(), ...(rb ? rb.env : {}) }, sel);
  const repro = ["-trimpath", "-buildvcs=false", ...(rb ? rb.flags : ["-ldflags=-buildid="])];
  const args = o.test ? ["test", "-c", "-o", bin, ...repro, ...(o.goFlags || []), pkg] : ["build", "-o", bin, ...repro, ...(o.goFlags || []), pkg];
  // `go build` of a package that is not main writes a package archive (ar), not a program: an image of it never starts
  if (!o.test) {
    let names = null;
    try { names = execFileSync(sel.bin, ["list", "-f", "{{.Name}}", ...(o.goFlags || []), pkg], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").filter(Boolean); } catch {}
    if (names && names.length === 1 && names[0] !== "main") {
      const e = new Error(`${pkg} is package ${names[0]}, not a main package: go build makes no program of it, so its image would not start. To run its tests, build them with --test`);
      e.notMain = names[0]; e.exitCode = 64; throw e;
    }
  }
  mkdirSync(outDir, { recursive: true }); // after the checks above: a refused build writes nothing
  log(`go ${args.join(" ")}  (in ${cwd}, GOOS=linux GOARCH=arm64 ${rb ? `CGO_ENABLED=1 CC=${rb.env.CC}` : "CGO_ENABLED=0"}${sel.source !== "default" && sel.source !== "EXHUMO_GO" ? `, ${sel.version} from ${sel.source}` : ""})`);
  // go test runs a test binary in its package directory: with fixture files (testdata/, data files next to the tests)
  // the image carries them under /src/<path in module> and starts the test there. No fixture files: the image is the
  // same as before 0.4.0 (cwd /, plain init), so its seeds and hashes are unchanged.
  let fx = null, files = o.files, init, guestCwd = null;
  if (o.test && o.fixtures !== false && o.fixtures !== "off") {
    fx = packageFixtures(sel, env, cwd, pkg, { maxBytes: o.fixturesMax, log });
    if (fx && fx.files.length) { files = { ...fx.map, ...(o.files || {}) }; init = INIT_CWD; guestCwd = fx.guestDir; }
    else fx = null;
  }
  try { execFileSync(sel.bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }); }
  catch (e) { throw new Error(`go ${args[0]} failed for ${pkg}:\n${(e.stderr || e.stdout || e.message).toString().trim()}`); }
  if (!existsSync(bin)) { if (o.test) return { kind: "notests", pkg }; throw new Error(`go build produced no binary for ${pkg}`); }
  { const why = progProblem(readFileSync(bin)); if (why) throw new Error(`${pkg}: the build output ${bin} is not a program the guest can start (${why.replace(/^\/prog/, "it")}); no image written${o.test ? "" : ". To run its tests, build them with --test"}`); }
  const initrd = mkinitrd(bin, join(outDir, `${name}.cpio.gz`), { files, ...(init ? { init, cwd: guestCwd } : {}) });
  log(`binary ${bin}\ninitrd ${initrd} (${(statSync(initrd).size / 1e6).toFixed(1)} MB)`);
  const version = goBuildVersion(readFileSync(bin));
  return { kind: "go", pkg, binary: bin, initrd, ...(rb ? { race: true } : {}), go: { version, source: sel.source, ...(sel.root ? { root: sel.root } : {}) },
    ...(fx ? { fixtures: { cwd: fx.guestDir, files: fx.files.length, bytes: fx.bytes, ...(fx.skipped.length ? { skipped: fx.skipped.length } : {}) } } : {}) };
}

export const FIXTURES_MAX_DEFAULT = 32 * 2 ** 20; // bytes of fixture files per image (they live in guest RAM, twice)
const NOT_FIXTURE = new Set(["go.mod", "go.sum", "go.work", "go.work.sum"]);
/**
 * The non-Go files of a package directory, as go test sees them from the package's cwd: every regular file except
 * .go files, go.mod/go.sum/go.work, hidden files and dirs (.git, ...) and vendor/; subdirectories are walked except
 * those holding Go files (other packages), testdata/ always. Sorted, capped at maxBytes (files past the cap are skipped
 * with a warning). Returns { dir, guestDir, files: [rel], map: {guest: host}, bytes, skipped: [rel] } or null.
 */
export function listFixtures(dir, { modDir = dir, maxBytes = FIXTURES_MAX_DEFAULT } = {}) {
  const found = [];
  const walk = (d, inTestdata) => {
    let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        const td = inTestdata || e.name === "testdata";
        let pkgDir = false; try { pkgDir = readdirSync(p).some((n) => n.endsWith(".go")); } catch {}
        if (!td && (e.name === "vendor" || pkgDir)) continue; // another package
        walk(p, td);
      } else if (e.isFile()) {
        if (!inTestdata && (e.name.endsWith(".go") || NOT_FIXTURE.has(e.name))) continue;
        found.push(p);
      } // symlinks and special files are not shipped
    }
  };
  walk(dir, false);
  const rel0 = relative(modDir, dir).split(sep).join("/");
  const guestDir = "/src" + (rel0 && !rel0.startsWith("..") ? "/" + rel0 : "");
  const files = [], skipped = [], map = {}; let bytes = 0;
  for (const p of found) {
    const r = relative(dir, p).split(sep).join("/"); const sz = lstatSync(p).size;
    if (bytes + sz > maxBytes) { skipped.push(r); continue; }
    bytes += sz; files.push(r); map[`${guestDir}/${r}`] = p;
  }
  return { dir, guestDir, files, map, bytes, skipped };
}

function packageFixtures(sel, env, cwd, pkg, { maxBytes, log }) {
  let dir, modDir;
  try {
    const out = execFileSync(sel.bin, ["list", "-f", "{{.Dir}}\t{{if .Module}}{{.Module.Dir}}{{end}}", pkg], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n");
    if (out.length !== 1) return null; // a pattern with several packages: no single cwd
    [dir, modDir] = out[0].split("\t");
  } catch { return null; }
  if (!dir) return null;
  const fx = listFixtures(dir, { modDir: modDir || dir, maxBytes: maxBytes ?? FIXTURES_MAX_DEFAULT });
  if (fx.files.length) log(`fixtures: ${fx.files.length} file(s), ${(fx.bytes / 1e6).toFixed(1)} MB from ${dir} -> ${fx.guestDir} (test cwd)`);
  if (fx.skipped.length) log(`warning: fixtures over the ${((maxBytes ?? FIXTURES_MAX_DEFAULT) / 2 ** 20).toFixed(0)} MiB cap not shipped (${fx.skipped.length}): ${fx.skipped.slice(0, 5).join(", ")}${fx.skipped.length > 5 ? ", ..." : ""} (raise with --fixtures-max MiB, or add one with --file /guest=host)`);
  return fx;
}

export const sha12 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 12);

/** List Go packages (with test files) for a pattern like ./... */
export function goTestPackages(patterns, dir = ".", go) {
  const sel = go && typeof go === "object" ? go : selectGo(go, resolve(dir));
  const out = execFileSync(sel.bin, ["list", "-f", "{{.ImportPath}} {{len .TestGoFiles}} {{len .XTestGoFiles}}", ...patterns], { cwd: resolve(dir), encoding: "utf8", env: sdkEnv(goEnv(), sel) });
  return out.trim().split("\n").filter(Boolean).map((l) => l.split(" ")).filter(([, a, b]) => +a + +b > 0).map(([p]) => p);
}

/** Read one file out of a (gzip'd) newc initrd, e.g. "prog". Returns a Buffer or null. */
export function extractFromInitrd(initrdPath, name) {
  let b = readFileSync(initrdPath);
  if (b[0] === 0x1f && b[1] === 0x8b) b = gunzipSync(b);
  return cpioFind(b, name);
}
// An initrd may be several cpio archives one after the other (runtime images: the runtime layer, then the
// application layer with /prog; lib/rt). The kernel unpacks them in order and a later entry of the same name wins:
// read past each TRAILER!!! (and the zero padding after it) and return the last match.
function cpioFind(b, name) {
  let off = 0, hit = null;
  while (off + 110 <= b.length) {
    const magic = b.toString("ascii", off, off + 6); if (magic !== "070701" && magic !== "070702") break;
    const f = (i) => parseInt(b.toString("ascii", off + 6 + i * 8, off + 14 + i * 8), 16);
    const size = f(6), nlen = f(11);
    if (!(size >= 0) || !(nlen >= 1)) break;
    const nm = b.toString("utf8", off + 110, off + 110 + nlen - 1);
    const dataOff = (off + 110 + nlen + 3) & ~3;
    if (nm === name || nm === `./${name}` || nm === `/${name}`) hit = b.subarray(dataOff, dataOff + size);
    off = (dataOff + size + 3) & ~3;
    if (nm === "TRAILER!!!") while (off < b.length && b[off] === 0) off++;
  }
  return hit;
}

// ---------------------------------------------------------------- images whose program never starts
/**
 * An image whose /prog cannot be executed (a Go package archive from `go build` of a non-main package, an empty
 * file, an x86-64 binary, no /prog at all) boots, fails execve in /init and exits 127 on every seed: that is not a
 * failure of the program, it never ran. Commands that run an image report it with this error (exit code 5) instead
 * of a verdict.
 */
export const IMAGE_START_EXIT = 5;
export class ImageStartError extends Error {
  constructor(reason, hint = null) {
    super(`the image does not start: ${reason}${hint ? `\n${hint}` : ""}`);
    this.exitCode = IMAGE_START_EXIT; this.imageDoesNotStart = true; this.reason = reason; this.hint = hint;
  }
}
export const REBUILD_HINT = "a Go test package is built with --test: exhumo build <pkg> --test -o <dir> (a main package: exhumo build <pkg>)";

/** What is wrong with the bytes of a /prog, or null if it looks executable in the guest (an aarch64 ELF, or #!). */
export function progProblem(prog) {
  if (!prog) return "it has no /prog (the program the guest runs)";
  if (!prog.length) return "/prog is an empty file";
  if (prog.subarray(0, 8).toString("latin1") === "!<arch>\n") return "/prog is an ar archive (a Go package archive: go build of a package that is not main), not a program";
  if (prog.subarray(0, 2).toString("latin1") === "#!") return null; // a script: its interpreter may be in the image
  if (prog.length < 20 || prog.readUInt32BE(0) !== 0x7f454c46) return "/prog is not an ELF executable";
  const machine = prog.readUInt16LE(18);
  if (machine !== 183) return `/prog is ${machine === 62 ? "an x86-64 (amd64)" : `a machine-${machine}`} binary; the guest is aarch64 (GOARCH=arm64)`;
  return null;
}
const startCache = new Map();
/** imageStartProblem(initrd) -> reason or null. Only gzip'd/plain newc images are read; anything else is left to the engine. */
export function imageStartProblem(initrd) {
  let st; try { st = statSync(initrd); } catch { return null; }
  const key = `${resolve(initrd)}|${st.size}|${st.mtimeMs}`;
  if (startCache.has(key)) return startCache.get(key);
  let why = null;
  try {
    let b = readFileSync(initrd);
    if (b[0] === 0x1f && b[1] === 0x8b) b = gunzipSync(b);
    const magic = b.toString("ascii", 0, 6);
    if (magic === "070701" || magic === "070702") why = progProblem(cpioFind(b, "prog"));
  } catch { why = null; }
  startCache.set(key, why);
  return why;
}
/** throws ImageStartError when the image's /prog cannot start */
export function assertImageStarts(initrd) {
  const why = imageStartProblem(initrd);
  if (why) throw new ImageStartError(`${basename(initrd)}: ${why}`, /ar archive|empty/.test(why) ? REBUILD_HINT : null);
}
