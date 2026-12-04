// exhumo.capsule/2 (lib/capsule.mjs): the container, the run id, layered runtime images, and every clock end to end on
// the flaky demo: exhumo-clock-1, explore and faithful with --pp, --smp, exhumo-park-1 with park points (instant
// seeking), fork mode. Each capsule is packed from a hunt, re-executed by `exhumo capsule verify` (lib/engine.mjs, and
// the viewer's code with --trace) and unpacked; the published flaky-demo fingerprint (seed 2 6514aa287864) must hold.
//   node test/capsule.mjs          (needs Go for the demo image; about 1 to 2 minutes)
// The browser half: python3 test/capsule-browser.py <share dir>... (headless Chrome, the same hashes in the browser).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as C from "../lib/capsule.mjs";
import { cpioTree, gzMember } from "../lib/rt/rootfs.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/exhumo.mjs");
const W = mkdtempSync(join(process.env.EXHUMO_TEST_TMP || tmpdir(), "exhumo-capsule-"));
let fails = 0, n = 0; const check = (c, m) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const ex = (args, env = {}) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: W, encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, EXHUMO_HOME: join(W, "home"), ...env } }); let j = null; try { j = JSON.parse(r.stdout); } catch {} return { ...r, j }; };
const { validate, loader } = await import("./schema-lite.mjs");
const schema = (h) => validate(h, "capsule.schema.json", loader(join(ROOT, "schemas/v1")));

// ---- 1. container units (no guest)
{
  const blobs = new Map([["image.000", Buffer.from("abc")], ["image.001", Buffer.from("defg")]]);
  const h = { format: C.CAPSULE_V2, created: "x", run: { seed: 1, args: [], params: { mode: "boot", clock: "exhumo-clock-1", mem: 256 } }, expected: { hash: "0123456789ab", status: "ok" }, engine: { version: "v", wasmSha256: "0".repeat(64) },
    image: { sha256: sha(Buffer.from("abcdefg")), size: 7, embedded: true, layers: [{ role: "image", offset: 0, size: 7, sha256: sha(Buffer.from("abcdefg")), embedded: true, chunks: ["image.000", "image.001"] }], runtime: null }, blobs: {} };
  h.id = C.runId(h);
  const b = C.encodeCapsule(h, blobs); const c = C.openCapsule(b);
  check(b.subarray(0, 8).toString() === "EXHCAP02" && c.version === 2 && c.image().toString() === "abcdefg" && c.view.blobs["image.001"].offset === 3, "one file: EXHCAP02, u32 header length, header, blobs at their offsets; the image reassembles");
  const d = join(W, "split"); C.writeCapsuleDir(d, h, blobs, { b64: true }); const c2 = C.openCapsule(d);
  check(existsSync(join(d, "image.000.b64.txt")) && c2.image().toString() === "abcdefg" && C.runId(c2.header) === h.id, "split capsule (capsule.json + base64 blobs): the same image and run id");
  const bad = Buffer.from(b); bad[bad.length - 1] ^= 1; let e1 = null; try { C.openCapsule(bad).image(); } catch (e) { e1 = e.message; }
  check(/damaged|SHA-256/.test(e1 || ""), `a flipped byte is detected (${e1})`);
  check(C.runId({ ...h, title: "other", created: "y", trace: { chunks: [] } }) === h.id && C.runId({ ...h, run: { ...h.run, seed: 2 } }) !== h.id && C.runId({ ...h, run: { ...h.run, params: { ...h.run.params, tmo: 5 } } }) === h.id, "run id: the run (image, seed, args, schedule, engine, hash), not the title, the date, the timeline or the real-time limit");
  check(!schema(h).length && schema({ ...h, format: "exhumo.capsule/3" }).length > 0, "schemas/v1/capsule.schema.json validates a header and rejects another format");
  // v1 (exhumo 0.4.0-dev.2) through the same view
  const v1 = { format: C.CAPSULE_V1, run: h.run, expected: h.expected, engine: { version: "v", wasmSha256: "0".repeat(64) }, image: { sha256: h.image.sha256, size: 7, embedded: true, chunks: [{ offset: 0, size: 3, sha256: sha(Buffer.from("abc")) }, { offset: 3, size: 4, sha256: sha(Buffer.from("defg")) }] } };
  const hb = Buffer.from(JSON.stringify(v1)); const len = Buffer.alloc(4); len.writeUInt32LE(hb.length);
  const c1 = C.openCapsule(Buffer.concat([Buffer.from("EXHCAP01"), len, hb, Buffer.from("abcdefg")]));
  check(c1.version === 1 && c1.image().toString() === "abcdefg" && c1.view.image.layers[0].chunks.length === 2 && C.runId(c1.header) === h.id, "exhumo.capsule/1 (.exh): the same view, image and run id as /2");
}

// ---- 2. layered runtime images (lib/rt): the runtime layer is a layer of its own, embedded or by reference
const DEMO = join(ROOT, "examples/flaky-demo");
const b = ex(["build", "./registry", "--test", "--dir", DEMO, "-o", join(W, "build"), "--json"]);
if (b.status !== 0) { console.log(`SKIP the guest part: no demo image (${(b.stderr || "").slice(-200)})`); }
else {
  const IMG = b.j.initrd, ARGS = ["--", "-test.timeout", "120s"];
  {
    // a stand-in runtime image: the demo image as the "runtime" base layer (cached as lib/rt/rootfs.mjs caches one),
    // plus an application gzip member; Linux unpacks both, the program is the same
    const base = readFileSync(IMG); const cache = join(W, "cache"); mkdirSync(join(cache, "rootfs"), { recursive: true });
    const key = "0123456789abcdef.cpio.gz"; writeFileSync(join(cache, "rootfs", key), base);
    const app = gzMember(cpioTree(new Map([["etc/exhumo-note", { type: "file", mode: 0o644, data: Buffer.from("app layer\n") }]])));
    const rt = join(W, "rt", "app.cpio.gz"); mkdirSync(dirname(rt), { recursive: true }); writeFileSync(rt, Buffer.concat([base, app]));
    writeFileSync(rt.replace(/\.cpio\.gz$/, ".json"), JSON.stringify({ tool: "exhumo", kind: "runtime-image", lang: "python", command: ["pytest", "x"], cwd: "/src/x", at: null, mem: 256, python: { version: "3.13", image: "python:3.13-alpine@sha256:9cf2fdca7b3dd6082fd160ff5b8664f108c7441e200018a36554b2e8028f45df" }, base: { file: join(cache, "rootfs", key), sha: sha(base).slice(0, 12), bytes: base.length } }));
    const L = C.imageLayers(rt);
    check(L.layers.length === 2 && L.layers[0].role === "runtime" && L.layers[0].size === base.length && L.layers[1].role === "app" && L.runtime.lang === "python" && L.runtime.version === "3.13", `runtime image: runtime layer ${L.layers[0].size} B + app layer ${L.layers[1].size} B`);
    const full = ex(["capsule", "pack", rt, "--seed", "2", "-o", join(W, "rt-full.capsule"), "--json", ...ARGS]);
    const ref = ex(["capsule", "pack", rt, "--seed", "2", "--no-runtime", "-o", join(W, "rt-ref.capsule"), "--json", ...ARGS]);
    const cf = full.j && C.openCapsule(join(W, "rt-full.capsule")), cr = ref.j && C.openCapsule(join(W, "rt-ref.capsule"));
    check(cf && cr && cf.view.image.runtime?.lang === "python" && cf.view.image.layers[0].embedded && !cr.view.image.layers[0].embedded && cr.view.image.layers[0].ref?.cacheKey === key && cr.bytes < cf.bytes / 3 && !schema(cf.header).length,
      `capsule of a runtime image: ${cf?.bytes} B with the runtime layer, ${cr?.bytes} B with it by reference (--no-runtime)`);
    let e2 = null; try { cr.image({ cache: false }); } catch (e) { e2 = e.message; }
    process.env.EXHUMO_CACHE = cache; const img2 = cr.image(); delete process.env.EXHUMO_CACHE;
    check(/runtime layer/.test(e2 || "") && sha(img2) === cf.view.image.sha256, "a runtime layer by reference comes back from the exhumo cache (and a clear error without it)");
    const u = ex(["capsule", "unpack", join(W, "rt-full.capsule"), "-o", join(W, "rt-unpacked"), "--json"]);
    const side = u.j?.files?.find((f) => f.endsWith(".json") && !f.endsWith("header.json"));
    check(u.status === 0 && sha(readFileSync(u.j.image)) === cf.view.image.sha256 && side && JSON.parse(readFileSync(side, "utf8")).kind === "runtime-image" && C.imageLayers(u.j.image).layers.length === 2, "unpack: the image and its runtime sidecar (the layers are found again)");
  }

  // ---- 3. every clock: hunt -> capsule pack -> capsule verify (engine; --trace: the viewer's code) -> unpack
  const cases = [
    { name: "clock-1", flags: [], seed: 2, want: "6514aa287864", browser: true },
    { name: "explore --pp", flags: ["--clock", "explore", "--pp", "p=0.1,qmax=5000,jump=4"], browser: true },
    { name: "faithful --pp", flags: ["--clock", "faithful", "--pp", "p=0.2,qmax=2000,jump=4"], browser: true },
    { name: "--smp 2", flags: ["--smp", "2"], browser: true },
    { name: "--smp cpus=3", flags: ["--smp", "cpus=3,q=500..5000"], browser: true },
    { name: "exhumo-park-1", flags: ["--clock", "exhumo-park-1", "--park-every", "200"], snapshots: 3, browser: false },
    { name: "fork mode", flags: ["--at", "out:init: lo up"], browser: false },
  ];
  for (const k of cases) {
    const hd = join(W, `hunt-${k.name.replace(/\W+/g, "-")}`);
    const h = ex(["hunt", IMG, "--seeds", "1..4", "-j", "1", ...k.flags, "-o", hd, "--json", ...ARGS]);
    const rows = existsSync(join(hd, "results.jsonl")) ? readFileSync(join(hd, "results.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
    const pick = rows.find((r) => (k.seed ? r.seed === k.seed : r.status !== "ok")) || rows[0];
    if (!pick) { check(false, `${k.name}: hunt gave no result (${(h.stderr || "").slice(-300)})`); continue; }
    const f = join(W, `${k.name.replace(/\W+/g, "-")}.capsule`);
    const p = ex(["capsule", "pack", hd, "--seed", String(pick.seed), ...(k.snapshots ? ["--snapshots", String(k.snapshots)] : []), "-o", f, "--json"]);
    const c = p.status === 0 ? C.openCapsule(f) : null; const v = c?.view;
    check(c && v.expected.hash === pick.hash && (!k.want || pick.hash === k.want) && !!v.browser?.replay === k.browser && !schema(c.header).length && (k.flags.includes("--smp") ? /^[0-9a-f]{12}$/.test(v.engine.smpKernel || "") && v.run.params.smp.cpus >= 2 : true) && (k.flags.includes("--pp") ? v.run.params.pp?.qmax > 0 : true),
      `${k.name}: seed ${pick.seed} -> capsule ${p.j?.fileBytes} B, hash ${v?.expected?.hash} (hunt ${pick.hash}${k.want ? `, published ${k.want}` : ""}), ${v?.browser?.replay ? "replays in the browser" : `recording only: ${v?.browser?.why?.slice(0, 60)}`}${v?.engine?.smpKernel ? `, SMP kernel ${v.engine.smpKernel}` : ""}${p.status ? ` [${(p.stderr || "").slice(-200)}]` : ""}`);
    if (!c) continue;
    const vr = ex(["capsule", "verify", f, ...(k.browser ? ["--trace"] : []), "--json"]);
    check(vr.status === 0 && vr.j?.verdict === "verified" && vr.j.rows[0]?.got?.hash === pick.hash && (!k.browser || (vr.j.trace?.sameHash && vr.j.trace.sameTimeline)) && (!k.snapshots || (vr.j.seeks?.length === k.snapshots && vr.j.seeks.every((s) => s.ok))),
      `${k.name}: exhumo capsule verify: engine ${vr.j?.rows?.[0]?.got?.hash}${k.browser ? `, viewer code ${vr.j?.trace?.hash} (timeline ${vr.j?.trace?.sameTimeline ? "identical" : "DIFFERENT"})` : ""}${k.snapshots ? `, ${vr.j?.seeks?.filter((s) => s.ok).length}/${k.snapshots} park points restore to it (${vr.j?.seeks?.map((s) => `read ${s.fromRead}: ${(s.ms / 1000).toFixed(1)} s`).join(", ")})` : ""}`);
    if (k.name === "--smp 2") {
      const u = ex(["capsule", "unpack", f, "-o", join(W, "smp-unpacked"), "--json"]);
      const rp = u.j?.replay ? spawnSync("sh", ["-c", u.j.replay.replace(/^exhumo /, `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} `).replace(" -- ", " --json -- ")], { cwd: W, encoding: "utf8", env: { ...process.env, EXHUMO_HOME: join(W, "home") } }) : null;
      let rj = null; try { rj = JSON.parse(rp?.stdout || ""); } catch {}
      check(u.status === 0 && / --smp 2 /.test(u.j.replay) && rj?.hash === pick.hash, `--smp capsule unpacked: its replay command (${u.j?.replay?.slice(0, 70)}...) gives ${rj?.hash}`);
      const s = ex(["share", f, "-o", join(W, "share-smp"), "--preview", "none", "--json"]);
      check(s.status === 0 && s.j?.hash === pick.hash && s.j.format === "exhumo.capsule/2" && existsSync(join(W, "share-smp", "lib", "smp", "core.mjs")) && existsSync(join(W, "share-smp", "engine", "smp", "wasmrw.mjs")) && existsSync(join(W, "share-smp", "engine", "smp", "thunks.mjs")) && existsSync(join(W, "share-smp", "coi-sw.js")), `exhumo share <capsule>: an --smp bundle (viewer + lib/smp + engine/smp + coi-sw.js), hash ${s.j?.hash}`);
    }
    if (k.name === "exhumo-park-1") check(v.snapshots?.points?.length === k.snapshots && v.snapshots.points.every((x, i, a) => !i || x.n > a[i - 1].n), `park points embedded in order (reads ${v.snapshots?.points?.map((x) => x.n).join(", ")}, ${(v.snapshots?.points?.reduce((a, x) => a + c.view.blobs[x.blob].size, 0) / 2 ** 20).toFixed(1)} MiB)`);
    if (k.name === "clock-1") {
      // a tampered expected hash is caught by re-execution, not only by the blob digests
      const h2 = JSON.parse(JSON.stringify(c.header)); h2.expected.hash = "000000000000"; h2.id = C.runId(h2);
      const blobs = new Map(Object.keys(h2.blobs).map((nm) => [nm, c.blob(nm)])); writeFileSync(join(W, "forged.capsule"), C.encodeCapsule(h2, blobs));
      const fv = ex(["capsule", "verify", join(W, "forged.capsule"), "--json"]);
      check(fv.status === 1 && fv.j?.verdict === "failed" && /000000000000/.test(fv.j.problems.join(" ")), "a forged expected hash fails exhumo capsule verify (exit 1)");
      const ins = ex(["capsule", "inspect", f]);
      check(ins.status === 0 && /exhumo\.capsule\/2/.test(ins.stdout) && /6514aa287864/.test(ins.stdout) && /replays in the browser/.test(ins.stdout), "exhumo capsule inspect: format, run, expected hash, where it replays");
    }
  }
}
rmSync(W, { recursive: true, force: true });
console.log(fails ? `\ncapsule: ${fails}/${n} FAILED` : `\ncapsule: ${n}/${n} passed`);
process.exit(fails ? 1 : 0);
