// Go toolchain selection (--go, go.mod auto-select) and Go version recording. No guest runs, no real compile
// (fake SDKs whose `go` is a shell script), except one optional real build when a `go` is on the PATH.
// Run: node test/gosdk.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseGoVersion, cmpGoVersion, goModRequirement, listSdks, resolveGoSpec, pickSdkFor, selectGo, sdkEnv, goBuildVersion, goVersionOfImage, sdkDirs } from "../lib/gosdk.mjs";
import { build, mkinitrd, extractFromInitrd, goEnv } from "../lib/build.mjs";

let failures = 0, n = 0;
const check = (c, msg) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };
const W = mkdtempSync(join(tmpdir(), "exhumo-gosdk-"));

// a build-info blob as the Go linker writes it (Go >= 1.18: inline strings, flags bit 2)
const blob = (v) => { const h = Buffer.alloc(32); Buffer.from("\xff Go buildinf:", "latin1").copy(h); h[14] = 8; h[15] = 2; const elf = Buffer.alloc(64); Buffer.from("\x7fELF\x02\x01\x01", "latin1").copy(elf); elf[16] = 2; elf[18] = 183; /* an aarch64 executable header */ return Buffer.concat([elf, Buffer.from("padding..."), h, Buffer.from([v.length]), Buffer.from(v), Buffer.from([0])]); };

// fake SDK: VERSION file + bin/go answering `env GOVERSION`, and writing a fake binary for `test -c -o <out>` / `build -o`
function fakeSdk(dir, v) {
  const root = join(dir, v); mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "VERSION"), `${v}\ntime 2026-11-01T00:00:00Z\n`);
  writeFileSync(join(root, "blob"), blob(v));
  writeFileSync(join(root, "bin", "go"), `#!/bin/sh
if [ "$1" = env ] && [ "$2" = GOVERSION ]; then echo ${v}; exit 0; fi
if [ "$1" = list ] && [ "$3" = "{{.Name}}" ]; then echo main; exit 0; fi
if [ "$1" = list ]; then echo "example.com/m/p 1 0"; exit 0; fi
out=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done
echo "GOROOT=\${GOROOT-unset} PATH1=\${PATH%%:*} GOTOOLCHAIN=$GOTOOLCHAIN GOARCH=$GOARCH" > "$out.env"
cp "${root}/blob" "$out"
`);
  chmodSync(join(root, "bin", "go"), 0o755);
  return root;
}

// ---- versions
{
  const order = ["1.24", "go1.24.7", "1.25", "go1.25rc1", "go1.25.0", "go1.25.14", "go1.26beta1", "go1.26rc2", "go1.26.0", "go1.26.11", "go1.27.4"];
  const sorted = [...order].sort(cmpGoVersion);
  check(JSON.stringify(sorted) === JSON.stringify(order), `Go version order: language < beta < rc < releases (${sorted.join(" ")})`);
  check(parseGoVersion("1.26").rank === 0 && parseGoVersion("go1.26.11").release && !parseGoVersion("go1.26.x") && !parseGoVersion("devel"), "parseGoVersion: language versions, releases, garbage refused");
}

// ---- go.mod: nearest one upwards, go and toolchain lines, comments ignored
{
  const m = join(W, "mod"); mkdirSync(join(m, "a", "b"), { recursive: true });
  writeFileSync(join(m, "go.mod"), "module x\n\n// go 1.99\ngo 1.26.0 // the minimum\n\ntoolchain go1.26.3\n\nrequire y v1.0.0\n");
  const r = goModRequirement(join(m, "a", "b"));
  check(r?.go === "1.26.0" && r.toolchain === "go1.26.3" && r.gomod === join(m, "go.mod"), `goModRequirement: nearest go.mod, go + toolchain lines (${JSON.stringify(r)})`);
  check(goModRequirement("/") === null, "goModRequirement: none above / -> null");
}

// ---- SDK discovery and --go resolution
const S1 = join(W, "sdks1"), S2 = join(W, "sdks2");
for (const v of ["go1.25.14", "go1.26.0", "go1.26.11"]) fakeSdk(S1, v);
fakeSdk(S2, "go1.27.4"); fakeSdk(S2, "go1.26.11"); mkdirSync(join(S2, "not-a-goroot"));
const env = { ...process.env, EXHUMO_GO_SDKS: [S1, S2].join(":") }; delete env.EXHUMO_GO;
{
  const k = listSdks(env);
  check(JSON.stringify(k.map((x) => x.version)) === JSON.stringify(["go1.27.4", "go1.26.11", "go1.26.0", "go1.25.14"]) && k.find((x) => x.version === "go1.26.11").root === join(S1, "go1.26.11"),
    `listSdks: newest first, first directory wins for a duplicate, non-GOROOTs ignored (${k.map((x) => x.version)})`);
  const d0 = { ...process.env, HOME: "/h" }; delete d0.EXHUMO_GO_SDKS; delete d0.EXHUMO_HOME;
  check(JSON.stringify(sdkDirs(d0)) === JSON.stringify(["/h/.exhumo/go", "/h/sdk"]), "default SDK dirs: ~/.exhumo/go and ~/sdk (golang.org/dl)");
  check(resolveGoSpec("1.26", env).version === "go1.26.11" && resolveGoSpec("go1.26.0", env).version === "go1.26.0" && resolveGoSpec("1.25.14", env).version === "go1.25.14",
    "--go 1.26 -> newest 1.26.x installed; --go go1.26.0 / 1.25.14 -> that exact SDK");
  const byRoot = resolveGoSpec(join(S2, "go1.27.4"), env), byBin = resolveGoSpec(join(S2, "go1.27.4", "bin", "go"), env);
  check(byRoot.version === "go1.27.4" && byRoot.root === join(S2, "go1.27.4") && byBin.version === "go1.27.4" && byBin.bin === join(S2, "go1.27.4", "bin", "go"), "--go <GOROOT> and --go <go binary> both work, the version is asked from the binary");
  check(throws(() => resolveGoSpec("1.23", env), /no such Go SDK installed \(have: go1\.27\.4, go1\.26\.11, go1\.26\.0, go1\.25\.14.*golang\.org\/dl\/go1\.23\.0/), "--go 1.23 not installed: error lists the SDKs and how to install one");
  check(throws(() => resolveGoSpec("/nope/go", env), /does not exist/) && throws(() => resolveGoSpec("banana", env), /not a Go version/), "--go: missing path and garbage refused");
  check(resolveGoSpec("default", env) === null, "--go default: the default toolchain");
}

// ---- auto-selection from go.mod
{
  const k = listSdks(env);
  check(pickSdkFor({ go: "1.24.7" }, "go1.24.7", k) === null && pickSdkFor({ go: "1.22" }, "go1.24.7", k) === null && pickSdkFor(null, "go1.24.7", k) === null,
    "default go satisfies go.mod -> no SDK (existing images and hashes unchanged)");
  check(pickSdkFor({ go: "1.24.7", toolchain: "go1.26.11" }, "go1.24.7", k) === null, "a newer toolchain line alone does not switch (GOTOOLCHAIN=local semantics)");
  check(pickSdkFor({ go: "1.26.0" }, "go1.24.7", k).version === "go1.26.11", "go 1.26.0 on go1.24.7 -> newest 1.26.x");
  check(pickSdkFor({ go: "1.26.0", toolchain: "go1.26.0" }, "go1.24.7", k).version === "go1.26.0", "toolchain line naming an installed SDK -> exactly that one");
  check(pickSdkFor({ go: "1.25.5" }, null, k).version === "go1.25.14", "go 1.25.5 with no default go -> go1.25.14");
  check(pickSdkFor({ go: "1.26.20" }, "go1.24.7", k).version === "go1.27.4", "go 1.26.20 (no such 1.26 installed) -> the oldest newer line, go1.27.4");
  check(pickSdkFor({ go: "1.28" }, "go1.24.7", k) === undefined, "go 1.28 -> nothing fits (undefined)");
  const m = join(W, "m126"); mkdirSync(m); writeFileSync(join(m, "go.mod"), "module m\n\ngo 1.26.0\n");
  const old = join(W, "m122"); mkdirSync(old); writeFileSync(join(old, "go.mod"), "module m\n\ngo 1.22\n");
  const fakeDefault = fakeSdk(join(W, "def"), "go1.24.7");
  const e2 = { ...env, PATH: `${join(fakeDefault, "bin")}:${process.env.PATH}` };
  const s1 = selectGo(undefined, m, { env: e2 }), s2 = selectGo(undefined, old, { env: e2 });
  check(s1.source === "go.mod" && s1.version === "go1.26.11" && s2.source === "default" && s2.bin === "go", `selectGo: go 1.26.0 -> ${s1.version} from go.mod; go 1.22 -> default go`);
  check(selectGo(undefined, m, { env: { ...e2, EXHUMO_GO: "/x/go" } }).source === "EXHUMO_GO", "EXHUMO_GO is explicit: used as before, no auto-selection");
  check(selectGo("1.25", m, { env: { ...e2, EXHUMO_GO: "/x/go" } }).version === "go1.25.14", "--go beats EXHUMO_GO");
  check(throws(() => selectGo(undefined, m, { env: { ...e2, EXHUMO_GO_SDKS: join(W, "empty") } }), /requires go >= 1\.26\.0.*default go is go1\.24\.7.*no installed Go SDK.*--go/), "go.mod too new and no SDK: one clear error");
  const se = sdkEnv({ GOROOT: "/usr/local/go", PATH: "/usr/bin" }, s1);
  check(se.GOROOT === undefined && se.PATH === `${join(S1, "go1.26.11", "bin")}:/usr/bin`, "an SDK runs with its own GOROOT (caller's GOROOT dropped, its bin first on PATH)");

  // build(): the selected SDK compiles, the binary's Go version is recorded
  const r = build("./p", { test: true, dir: m, outDir: join(W, "out"), go: selectGo(undefined, m, { env: e2 }) });
  const envSeen = readFileSync(r.binary + ".env", "utf8");
  check(r.go?.version === "go1.26.11" && r.go.source === "go.mod" && /GOROOT=unset/.test(envSeen) && envSeen.includes(`PATH1=${join(S1, "go1.26.11", "bin")}`) && /GOTOOLCHAIN=local/.test(envSeen) && /GOARCH=arm64/.test(envSeen),
    `build(): auto-selected SDK compiles with GOTOOLCHAIN=local, own GOROOT; result.go ${JSON.stringify(r.go)}`);
  check(goVersionOfImage(r.initrd, extractFromInitrd) === "go1.26.11" && goVersionOfImage(r.binary, extractFromInitrd) === "go1.26.11", "goVersionOfImage: from the initrd's /prog and from the binary");
}

// ---- build info decoding
{
  check(goBuildVersion(blob("go1.27.4")) === "go1.27.4" && goBuildVersion(Buffer.from("no build info here")) === null, "goBuildVersion: inline build info decoded; none -> null");
  const old = blob("go1.17"); old[old.indexOf("\xff Go buildinf:", 0, "latin1") + 15] = 0;
  check(goBuildVersion(old) === null, "goBuildVersion: pre-1.18 pointer format -> null (not guessed)");
  const p = join(W, "prog.bin"); writeFileSync(p, "#!/bin/sh\necho not go\n");
  check(goVersionOfImage(mkinitrd(p, join(W, "c.cpio.gz")), extractFromInitrd) === null, "non-Go image: goVersion null");
}

// ---- optional: a real Go binary (the default go on the PATH)
{
  let goOk = false; try { execFileSync("go", ["version"], { stdio: "ignore" }); goOk = true; } catch {}
  if (goOk) {
    const d = join(W, "real"); mkdirSync(d); writeFileSync(join(d, "go.mod"), "module r\n\ngo 1.21\n"); writeFileSync(join(d, "main.go"), "package main\n\nfunc main() { println(\"hi\") }\n");
    const v = execFileSync("go", ["env", "GOVERSION"], { encoding: "utf8", env: { ...process.env, GOTOOLCHAIN: "local" } }).trim();
    const saved = process.env.EXHUMO_GO; delete process.env.EXHUMO_GO;
    const r = build(".", { dir: d, outDir: join(W, "rout") });
    if (saved !== undefined) process.env.EXHUMO_GO = saved;
    check(r.go?.version === v && r.go.source === "default", `real build with the default go: binary records ${r.go?.version} (go env GOVERSION ${v})`);
  } else console.log("SKIP real Go build (no go on PATH)");
}

rmSync(W, { recursive: true, force: true });
console.log(`\ngosdk: ${n - failures}/${n} passed`);
process.exit(failures ? 1 : 0);
