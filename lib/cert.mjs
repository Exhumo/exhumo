// Fix certificates ("Proven by Exhumo", exhumo-cert/1): the document, its statistics, its content hash, an optional
// ed25519 signature and its human renderings (summary.md, PR comment, badge). Pure functions: the runs that fill a
// certificate are in lib/cert-run.mjs (exhumo certify / exhumo check-cert).
//
// A certificate is a claim that anyone can re-execute: the buggy image fails on the listed seeds (with these output
// hashes), the fixed image passes on the listed seeds (with these output hashes), under one engine build and one set
// of schedule parameters. The statistical part is computed from the counts alone (exact Clopper-Pearson bounds), so a
// checker recomputes it instead of trusting it. The content hash (id) names the document; it proves nothing by itself.
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";

export const CERT_SCHEMA = "exhumo-cert/1";
export const CONFIDENCE = 0.95;
export const LEVELS = ["fixed", "passes", "reduced", "not-fixed"];
/** "fixed" needs the bounds to show at least this reduction of the failure rate (fixed upper <= buggy lower / R) */
export const MIN_REDUCTION = 4;

// ---------------------------------------------------------------- statistics (exact binomial, one-sided)
const lnFact = (() => { const c = [0]; return (n) => { for (let i = c.length; i <= n; i++) c[i] = c[i - 1] + Math.log(i); return c[n]; }; })();
const lnC = (n, k) => lnFact(n) - lnFact(k) - lnFact(n - k);
/** P(X <= k) for X ~ Binomial(n, p) */
export function binomCdf(k, n, p) {
  if (k < 0) return 0; if (k >= n) return 1; if (p <= 0) return 1; if (p >= 1) return 0;
  let s = 0; for (let i = 0; i <= k; i++) s += Math.exp(lnC(n, i) + i * Math.log(p) + (n - i) * Math.log1p(-p));
  return Math.min(1, s);
}
const bisect = (f, lo = 0, hi = 1) => { for (let i = 0; i < 200 && hi - lo > 1e-15; i++) { const m = (lo + hi) / 2; if (f(m)) lo = m; else hi = m; } return (lo + hi) / 2; };
/** one-sided upper confidence bound of a failure rate (Clopper-Pearson): k failures in n runs */
export function cpUpper(k, n, conf = CONFIDENCE) {
  if (!(n > 0)) return 1; if (k >= n) return 1; const a = 1 - conf;
  if (k === 0) return 1 - Math.pow(a, 1 / n);
  return bisect((p) => binomCdf(k, n, p) > a); // largest p with P(X <= k | p) >= alpha
}
/** one-sided lower confidence bound (Clopper-Pearson): k failures in n runs */
export function cpLower(k, n, conf = CONFIDENCE) {
  if (!(n > 0) || k <= 0) return 0; const a = 1 - conf;
  if (k >= n) return Math.pow(a, 1 / n);
  return bisect((p) => 1 - binomCdf(k - 1, n, p) < a); // largest p with P(X >= k | p) < alpha
}
/** passing runs needed (0 failures) so that the upper bound falls below `rate` */
export const runsToBeat = (rate, conf = CONFIDENCE) => (rate > 0 && rate < 1 ? Math.floor(Math.log(1 - conf) / Math.log(1 - rate)) + 1 : rate >= 1 ? 1 : null);
const r6 = (x) => +x.toPrecision(6);

/**
 * The claim of a certificate, from its counts only. buggy: k failing of n runs; fixed: kf failing of nf runs.
 *   fixed      0 fixed runs fail and the fixed upper bound is at most the buggy lower bound / R (R = 4: at 95%
 *              the failure rate went down at least 4x; a change that only narrows the race window still fails
 *              at a rate these runs can see)
 *   passes     0 fixed runs fail, but too few runs to show that reduction (weaker, labelled)
 *   reduced    some fixed runs fail; the rate went down significantly, but the bug is still there (NOT a fix)
 *   not-fixed  no significant change
 */
export function computeClaim({ k, n, kf, nf, conf = CONFIDENCE, minReduction = MIN_REDUCTION }) {
  const lo = cpLower(k, n, conf), up = cpUpper(kf, nf, conf);
  const level = kf === 0 ? (up * minReduction <= lo ? "fixed" : "passes") : up < lo ? "reduced" : "not-fixed";
  const pc = `${+(conf * 100).toFixed(1)}%`;
  const need = runsToBeat(lo / minReduction, conf);
  const statement = {
    fixed: `the fixed image passed all ${nf} runs: under this search its failure rate is < ${fmtRate(up)} (${pc}, Clopper-Pearson), at least ${minReduction}x below the buggy image's >= ${fmtRate(lo)} (${k}/${n} runs fail)`,
    passes: `the fixed image passed all ${nf} runs (failure rate < ${fmtRate(up)}, ${pc}), but that does not show a ${minReduction}x reduction from the buggy rate (>= ${fmtRate(lo)}, ${k}/${n}): ${need ? `>= ${need} passing runs are needed` : "the buggy rate is unknown"}; NOT proven`,
    reduced: `NOT a fix: the fixed image still fails ${kf}/${nf} runs; the failure rate went down (from >= ${fmtRate(lo)} to <= ${fmtRate(up)}, ${pc}) but the bug is still there`,
    "not-fixed": `NOT fixed: the fixed image fails ${kf}/${nf} runs (rate <= ${fmtRate(up)}, ${pc}) against the buggy image's ${k}/${n} (>= ${fmtRate(lo)}): no significant change`,
  }[level];
  return { level, proven: level === "fixed", confidence: conf, method: "clopper-pearson-one-sided", minReduction, buggyFail: k, buggyRuns: n, fixedFail: kf, fixedRuns: nf,
    buggyRate: n ? r6(k / n) : null, buggyRateLower: r6(lo), fixedRate: nf ? r6(kf / nf) : null, fixedRateUpper: r6(up), runsNeeded: need, statement };
}
export const fmtRate = (p) => (p == null ? "n/a" : p === 0 ? "0" : p >= 0.1 ? `${+(p * 100).toFixed(1)}%` : p >= 0.001 ? `${+(p * 100).toPrecision(2)}%` : p.toExponential(1));

// ---------------------------------------------------------------- canonical form, content hash, signature
/** JSON with sorted keys and no whitespace: the bytes the id and the signature are computed over */
export function canonical(v) {
  if (v === null || typeof v !== "object") { if (typeof v === "number" && !Number.isFinite(v)) throw new Error("non-finite number in a certificate"); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}
export const body = (cert) => { const { id, signature, ...b } = cert; return b; };
export const certId = (cert) => `sha256:${createHash("sha256").update(canonical(body(cert))).digest("hex")}`;
export const shortId = (id) => String(id || "").replace(/^sha256:/, "").slice(0, 12);
export function seal(cert) { const c = { ...body(cert) }; c.id = certId(c); return c; }

/** ed25519 key pair (PEM): the private key stays with the user; the public key is embedded in each signed certificate */
export function keygen() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { privatePem: privateKey.export({ type: "pkcs8", format: "pem" }), publicPem: publicKey.export({ type: "spki", format: "pem" }) };
}
const keyIdOf = (pub) => `ed25519:${createHash("sha256").update(pub.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16)}`;
/** sign the content hash (the id): binds the signer to this exact document */
export function signCert(cert, privatePem) {
  const c = seal(cert); const priv = createPrivateKey(privatePem); const pub = createPublicKey(priv);
  if (pub.asymmetricKeyType !== "ed25519") throw new Error("--sign-key must be an ed25519 private key (exhumo certify --keygen <file>)");
  c.signature = { alg: "ed25519", keyId: keyIdOf(pub), publicKey: pub.export({ type: "spki", format: "der" }).toString("base64"), signed: c.id, sig: edSign(null, Buffer.from(c.id), priv).toString("base64") };
  return c;
}
/** -> { present, ok, keyId, pinned, why } ; pin: an expected public key (PEM) or key id */
export function verifySignature(cert, pin = null) {
  const s = cert.signature; if (!s) return { present: false, ok: null, pinned: pin ? false : null, why: pin ? "the certificate is not signed, but a signer was required" : null };
  try {
    const pub = createPublicKey({ key: Buffer.from(s.publicKey, "base64"), format: "der", type: "spki" });
    const kid = keyIdOf(pub);
    const ok = s.alg === "ed25519" && s.signed === cert.id && cert.id === certId(cert) && kid === s.keyId && edVerify(null, Buffer.from(s.signed), pub, Buffer.from(s.sig, "base64"));
    let pinned = null;
    if (pin) { const want = /^ed25519:[0-9a-f]{16}$/.test(pin.trim()) ? pin.trim() : keyIdOf(createPublicKey(pin)); pinned = want === kid; }
    return { present: true, ok, keyId: kid, pinned, why: !ok ? "the signature does not match this document" : pinned === false ? `signed by ${kid}, not by the required key` : null };
  } catch (e) { return { present: true, ok: false, pinned: pin ? false : null, why: `bad signature block: ${e.message}` }; }
}

// ---------------------------------------------------------------- structural checks (no runs)
const isHash = (h) => typeof h === "string" && /^[0-9a-f]{12}$/.test(h);
const failsBuggy = (cert, r) => (cert.failure?.definition === "oracle" ? !!r.match : r.status !== "ok");
export const failsFixed = (r) => r.status !== "ok" || !!r.match;
/**
 * Everything a checker can verify without running anything: schema, content hash, complete seed lists, recomputed
 * counts and claim. -> { ok, problems[], claim (recomputed) }
 */
export function checkStructure(cert) {
  const P = []; const bad = (m) => P.push(m);
  if (cert?.schema !== CERT_SCHEMA) return { ok: false, problems: [`not an ${CERT_SCHEMA} document (schema ${cert?.schema})`], claim: null };
  if (cert.id !== certId(cert)) bad(`content hash mismatch: the document says ${shortId(cert.id)}, its content hashes to ${shortId(certId(cert))} (modified after it was made)`);
  for (const side of ["buggy", "fixed"]) {
    const s = cert[side]; if (!s || !Array.isArray(s.results)) { bad(`${side}: no results`); continue; }
    const seen = new Set();
    for (const r of s.results) {
      if (!Number.isInteger(r.seed) || r.seed < 0) bad(`${side}: bad seed ${r.seed}`);
      if (seen.has(r.seed)) bad(`${side}: seed ${r.seed} listed twice`); seen.add(r.seed);
      if (!["ok", "FAIL", "TOUT"].includes(r.status)) bad(`${side}: seed ${r.seed} has status ${r.status}`);
      if (!isHash(r.hash)) bad(`${side}: seed ${r.seed} has no 12-hex output hash`);
    }
    // the seed list is part of the claim: every planned seed must be there (no dropped runs)
    const planned = expandSeeds(s.planned);
    if (planned) { const miss = planned.filter((x) => !seen.has(x)), extra = [...seen].filter((x) => !planned.includes(x)); if (miss.length) bad(`${side}: ${miss.length} planned seed(s) have no result (${miss.slice(0, 6).join(",")})`); if (extra.length) bad(`${side}: ${extra.length} result(s) for unplanned seeds (${extra.slice(0, 6).join(",")})`); }
    else bad(`${side}: no planned seed list`);
  }
  if (!isSha(cert.images?.buggy?.sha256) || !isSha(cert.images?.fixed?.sha256)) bad("images: both sha256 digests are required");
  if (cert.images?.buggy?.sha256 && cert.images.buggy.sha256 === cert.images?.fixed?.sha256) bad("images: the buggy and fixed images are the same file");
  if (!cert.engine?.unkernelWasm || !cert.schedule?.params) bad("engine / schedule: missing");
  let claim = null;
  if (cert.buggy?.results && cert.fixed?.results) {
    const bf = cert.buggy.results.filter((r) => failsBuggy(cert, r));
    const k = bf.length, n = cert.buggy.results.length, kf = cert.fixed.results.filter(failsFixed).length, nf = cert.fixed.results.length;
    // the failing seeds of the buggy image are on the fixed side too (as new schedules of the fixed image)
    const fixedSeeds = new Set(cert.fixed.results.map((r) => r.seed)); const missing = bf.filter((r) => !fixedSeeds.has(r.seed));
    if (missing.length) bad(`fixed: buggy-failing seed(s) ${missing.slice(0, 6).map((r) => r.seed).join(",")} were not run on the fixed image`);
    const conf = cert.claim?.confidence ?? CONFIDENCE;
    if (![0.95, 0.99, 0.999].includes(conf)) bad(`claim.confidence ${conf}: certificates use 0.95, 0.99 or 0.999`);
    const R = cert.claim?.minReduction ?? MIN_REDUCTION;
    if (!(R >= MIN_REDUCTION)) bad(`claim.minReduction ${R}: certificates require at least ${MIN_REDUCTION}`);
    claim = computeClaim({ k, n, kf, nf, conf: [0.95, 0.99, 0.999].includes(conf) ? conf : CONFIDENCE, minReduction: R >= MIN_REDUCTION ? R : MIN_REDUCTION });
    if (!k) bad("buggy: no failing seed: a certificate needs the bug to reproduce");
    const c = cert.claim || {};
    for (const f of ["level", "minReduction", "buggyFail", "buggyRuns", "fixedFail", "fixedRuns", "buggyRateLower", "fixedRateUpper"]) if (c[f] !== claim[f]) bad(`claim.${f}: the document says ${c[f]}, the results give ${claim[f]}`);
  }
  return { ok: !P.length, problems: P, claim };
}
const isSha = (h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
/** "1..40", "1,3,9", [..] -> sorted unique numbers (null if absent) */
export function expandSeeds(spec) {
  if (spec == null) return null; if (Array.isArray(spec)) return [...new Set(spec.map(Number))].sort((a, b) => a - b);
  const out = [];
  for (const part of String(spec).split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)\.\.(\d+)$/);
    if (m) { if (+m[2] - +m[1] > 100000) throw new Error(`seed range ${part} too large`); for (let s = +m[1]; s <= +m[2]; s++) out.push(s); } else if (/^\d+$/.test(part)) out.push(+part); else return null;
  }
  return [...new Set(out)].sort((a, b) => a - b);
}
/** sorted seeds -> compact spec "1..40,57" */
export function compactSeeds(list) {
  const s = [...new Set(list)].sort((a, b) => a - b); const parts = []; let i = 0;
  while (i < s.length) { let j = i; while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++; parts.push(j - i >= 2 ? `${s[i]}..${s[j]}` : j > i ? `${s[i]},${s[j]}` : `${s[i]}`); i = j + 1; }
  return parts.join(",");
}

// ---------------------------------------------------------------- human renderings
const LABEL = { fixed: "Proven by Exhumo", passes: "Exhumo: passes, not proven", reduced: "Exhumo: NOT a fix (rate reduced only)", "not-fixed": "Exhumo: NOT fixed" };
export const badgeText = (c) => `${LABEL[c.level]}: ${c.level === "fixed" || c.level === "passes" ? `0/${c.fixedRuns} fail, rate < ${fmtRate(c.fixedRateUpper)} @${Math.round(c.confidence * 100)}%` : `${c.fixedFail}/${c.fixedRuns} still fail`}`;
const COLORS = { fixed: "#2e7d32", passes: "#a66b00", reduced: "#b3261e", "not-fixed": "#b3261e" };
const xml = (s) => String(s).replace(/[<>&"]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[ch]);
/** a self-contained SVG badge (no external request): left "exhumo", right the claim */
export function badgeSvg(cert) {
  const c = cert.claim; const left = c.level === "fixed" ? "proven by exhumo" : "exhumo"; const bf = `buggy ${c.buggyFail}/${c.buggyRuns} fail`;
  const right = c.level === "fixed" ? `${bf} · fixed ${c.fixedRuns}/${c.fixedRuns} pass` : c.level === "passes" ? `${bf} · fixed ${c.fixedRuns}/${c.fixedRuns} pass · not proven` : `not a fix · fixed ${c.fixedFail}/${c.fixedRuns} fail`;
  const w1 = 8 + left.length * 7, w2 = 10 + right.length * 6.6, W = Math.round(w1 + w2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="20" role="img" aria-label="${xml(left)}: ${xml(right)}"><title>${xml(left)}: ${xml(right)} (cert ${shortId(cert.id)})</title>` +
    `<rect width="${Math.round(w1)}" height="20" fill="#444"/><rect x="${Math.round(w1)}" width="${Math.round(w2)}" height="20" fill="${COLORS[c.level]}"/>` +
    `<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="5" y="14">${xml(left)}</text><text x="${Math.round(w1) + 5}" y="14">${xml(right)}</text></g></svg>\n`;
}
const sideLine = (cert, side) => { const s = cert[side]; const f = side === "buggy" ? s.results.filter((r) => failsBuggy(cert, r)) : s.results.filter(failsFixed); return { s, f }; };
const code = (s) => `\`${String(s).replace(/`/g, "'")}\``;
const MARK = { fixed: "✅", passes: "⚠️", reduced: "❌", "not-fixed": "❌" };
/** summary.md: what a reviewer reads (also the body of the PR comment): the verdict and three numbers first */
export function summaryMd(cert, { checkCmd = null } = {}) {
  const c = cert.claim; const B = sideLine(cert, "buggy"), F = sideLine(cert, "fixed");
  const p = cert.schedule.params; const sub = cert.subject || {}; const pc = `${Math.round(c.confidence * 100 * 10) / 10}%`;
  const ex = B.f.slice(0, 4).map((r) => `${r.seed} \`${r.hash}\``).join(", ");
  const exF = F.s.results.filter((r) => !failsFixed(r)).slice(0, 3).map((r) => `${r.seed} \`${r.hash}\``).join(", ");
  const check = checkCmd || "exhumo check-cert certificate.json";
  const L = [
    `## ${MARK[c.level]} ${c.level === "fixed" ? "Proven by Exhumo" : LABEL[c.level]}`,
    "",
    "| | |",
    "|---|---|",
    `| **Before** (buggy) | failed **${B.f.length}/${B.s.results.length}** seeds |`,
    `| **After** (fixed) | ${F.f.length ? `still failed **${F.f.length}/${F.s.results.length}** seeds` : `passed **${F.s.results.length}/${F.s.results.length}** seeds`} |`,
    `| **Claim** | ${c.level === "fixed" ? `failure rate < **${fmtRate(c.fixedRateUpper)}** at ${pc} (was >= ${fmtRate(c.buggyRateLower)})` : c.level === "passes" ? `not proven: ${c.runsNeeded ? `>= ${c.runsNeeded}` : "more"} passing runs needed` : "not a fix: the failure still happens"} |`,
    `| **Re-check** | \`${check.replace(/`/g, "'")}\` (minutes, any machine) |`,
    "",
    `${c.statement.replace(/^./, (x) => x.toUpperCase())}.`,
    "",
    "<details><summary>Details: seeds, images, engine</summary>",
    "",
    `- Certificate ${code(shortId(cert.id))} (${cert.id})${cert.signature ? `, signed by ${code(cert.signature.keyId)}` : ", unsigned: it is verified by re-execution, not by trust"}.`,
    `- Buggy image: fails ${B.f.length}/${B.s.results.length} of seeds ${B.s.planned}${cert.failure?.definition === "oracle" ? " (oracle match)" : ""}; e.g. seed ${ex}.`,
    `- Fixed image: ${F.f.length ? `fails ${F.f.length}/${F.s.results.length} (seeds ${F.f.slice(0, 6).map((r) => r.seed).join(",")})` : `passes ${F.s.results.length}/${F.s.results.length}`} of seeds ${F.s.planned} (the buggy-failing seeds plus fresh ones); e.g. seed ${exF || "-"}.`,
    `- Subject: ${sub.repo ? `${code(sub.repo)} ` : ""}${sub.buggy?.commit ? `${code(String(sub.buggy.commit).slice(0, 12))} -> ${code(String(sub.fixed?.commit || "?").slice(0, 12))}` : "(no commits recorded)"}${sub.test ? `, test ${code(sub.test)}` : ""}, args ${code((cert.args || []).join(" ") || "(none)")}.`,
    `- Images: buggy ${code(cert.images.buggy.sha256.slice(0, 16))}, fixed ${code(cert.images.fixed.sha256.slice(0, 16))}${cert.images.buggy.goVersion ? ` (${cert.images.buggy.goVersion})` : ""}${cert.images.buggy.build?.kind === "go" && cert.images.buggy.build.commit ? "; reproducible builds of the commits (check-cert --rebuild)" : ""}.`,
    `- Engine: exhumo ${cert.engine.exhumo}, unkernel ${cert.engine.unkernel} (wasm ${code(cert.engine.unkernelWasm.slice(0, 16))}); clock ${code(p.clock)}, chaos ${p.chaos ?? "-"}, jump ${p.jump ?? "-"}, mem ${p.mem} MiB${p.at ? `, fork at ${code(p.at)}` : ""}${p.smp ? `, ${p.smp.cpus} vCPUs (--smp)` : ""}${p.pp ? `, precision preemption p=${p.pp.p} qmax=${p.pp.qmax}` : ""}${p.sick ? `, sick-CI machine (--sick ${p.sick.profile})` : ""}.`,
    ...(cert.schedule.probe?.chosen ? [`- Schedule: ${code(cert.schedule.probe.chosen)}, chosen by a probe before any fixed run: under the default schedule the buggy image failed ${cert.schedule.probe.baseline.failing}/${cert.schedule.probe.baseline.runs} seeds; probe seeds ${cert.schedule.probe.seeds} (${cert.schedule.probe.tried.map((t) => `${t.flags}: ${t.failing}/${t.runs}`).join(", ")}) are not part of the claim, whose buggy side is the fresh run of seeds ${B.s.planned} under that schedule.`] : []),
    ...(cert.capsules?.buggy ? [`- Capsules (${cert.capsules.format}): ${code(cert.capsules.buggy.file)} (the buggy image, its failing seeds ${cert.capsules.buggy.seeds}) and ${code(cert.capsules.fixed?.file || "-")} (the fixed image); check-cert re-runs from them alone, and the buggy one opens in the browser (\`exhumo share\`).`] : []),
    `- Statistics: exact one-sided Clopper-Pearson bounds at ${pc} from the counts above; check-cert recomputes them.`,
    "- Limits: a seed is a schedule of one image, so on the fixed image the same seed number is a new schedule: the fix claim is statistical. It covers this failure under these schedule parameters, not other bugs.",
    "",
    "</details>",
  ];
  return L.join("\n") + "\n";
}
/** the hidden machine-readable block of a PR comment (lib/comment-data.mjs format, kind "certificate") */
export function certCommentData(cert, { uri = "" } = {}) {
  const c = cert.claim;
  return { schema: "exhumo-comment/1", kind: "certificate", tool: { name: "exhumo", version: cert.engine.exhumo, unkernel: cert.engine.unkernel, clock: cert.schedule.params.clock },
    certificate: { id: cert.id, level: c.level, proven: c.proven, statement: c.statement, buggy: `${c.buggyFail}/${c.buggyRuns}`, fixed: `${c.fixedFail}/${c.fixedRuns}`, fixedRateUpper: c.fixedRateUpper, buggyRateLower: c.buggyRateLower, confidence: c.confidence,
      images: { buggy: cert.images.buggy.sha256, fixed: cert.images.fixed.sha256 }, signed: cert.signature ? cert.signature.keyId : null, uri, check: "exhumo check-cert <certificate.json>" } };
}
