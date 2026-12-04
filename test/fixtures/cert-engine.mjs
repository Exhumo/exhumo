// Stand-in for lib/engine.mjs in the certificate tests (EXHUMO_TEST_ENGINE): no guest. An "image" is a gzip'd JSON
// document { name, fail: [seeds], rate: 0..1 } and a seed fails if it is listed or if a hash of (image, seed) falls
// below rate. Output hashes are 12 hex digits derived from the image bytes, the seed and the status (a pass prints
// the same output for every seed, as a passing Go test does). FAKE_NONDET=1 makes hashes differ between runs.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
const cfg = JSON.parse(process.argv[2]);
const raw = readFileSync(cfg.initrd); const img = JSON.parse(gunzipSync(raw).toString("utf8"));
const H = (...a) => createHash("sha256").update(a.join("|")).digest("hex");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
emit({ hdr: 1, mode: "boot", model: "exhumo-clock-1", unkernel: "fake", patched: true, jit: true, jitDet: true });
if (cfg.outdir) mkdirSync(cfg.outdir, { recursive: true });
// smpRate / ppRate: the failure rate under --smp / --pp (the schedule probe of certify and verify-fix picks them)
const rate = cfg.smp && img.smpRate !== undefined ? img.smpRate : cfg.pp && img.ppRate !== undefined ? img.ppRate : img.rate || 0;
const fails = (s) => (img.fail || []).includes(s) || parseInt((cfg.smp || cfg.pp ? H(raw.toString("hex"), "rate", JSON.stringify(cfg.smp || cfg.pp), s) : H(raw.toString("hex"), "rate", s)).slice(0, 8), 16) / 2 ** 32 < rate;
for (const seed of cfg.seeds || []) {
  const bad = fails(seed);
  const out = bad ? `panic: ${img.panic || "send on closed channel"}\n--- FAIL: TestX\n` : "PASS\nok\n";
  const match = cfg.oracle?.length ? cfg.oracle.every((p) => out.includes(p)) : bad;
  const hash = H(raw.toString("hex"), bad ? seed : "pass", process.env.FAKE_NONDET ? randomBytes(4).toString("hex") : "").slice(0, 12);
  const rec = { seed, rep: 0, clock: "exhumo-clock-1", status: bad ? "FAIL" : "ok", match, hash, exit: bad ? 2 : 0, sig: bad ? `panic: ${img.panic || "send on closed channel"}` : null, tests: bad ? ["TestX"] : [], secs: 0.01, cpu: 0.01, vms: 1, last: "" };
  if (cfg.outdir && (bad || cfg.save === "all")) { const f = join(cfg.outdir, `seed-${seed}.txt`); writeFileSync(f, out); rec.output = f; }
  emit(rec);
}
emit({ end: 1 });
