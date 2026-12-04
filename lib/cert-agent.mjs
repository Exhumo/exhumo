// exhumo-agent/1 sections of the certificate commands (certify, check-cert, cert-notify); used by lib/agent.mjs.
// The rule for agents: cite a fix as proven only when certify says VERDICT: PROVEN, and quote the certificate id and
// its check command, so that a reviewer can re-execute it (docs/agent-format.md, "Certificates").
import { fmtRate, shortId } from "./cert.mjs";

const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
export const citation = (r) => `Proven by Exhumo: certificate ${shortId(r.id)}, buggy ${r.claim.buggyFail}/${r.claim.buggyRuns} fail, fixed ${r.claim.fixedRuns}/${r.claim.fixedRuns} pass, failure rate < ${fmtRate(r.claim.fixedRateUpper)} at ${Math.round(r.claim.confidence * 1000) / 10}% (Clopper-Pearson); re-check: ${r.check}`;

export function certifySections(res, { cmd = "exhumo", agent = "--format agent" } = {}) {
  if (!res.claim) return { verdict: `${res.verdict === "non-deterministic" ? "REFUSED: not deterministic" : "INCONCLUSIVE"}: ${res.reason || "no certificate"}`, repro: "none", fingerprint: "none", rootCause: "not computed (certify does not explain)", evidence: [],
    next: res.verdict === "non-deterministic" ? `${cmd} doctor` : "widen --seeds (the buggy image must fail on at least one seed), then certify again",
    confidence: "none", limits: "No certificate was written. Do not claim the fix is proven." };
  const c = res.claim; const fp = `cert=${shortId(res.id)} buggy_image=sha256:${String(res.buggy.image).slice(0, 12)} fixed_image=sha256:${String(res.fixed.image).slice(0, 12)} clock=${res.params?.clock} chaos=${res.params?.chaos ?? "-"} jump=${res.params?.jump ?? "-"}${res.signed ? ` signer=${res.signed}` : ""}`;
  const pr = res.probe; const probeNote = pr ? (pr.chosen ? `; schedule ${pr.chosen} chosen by a probe of the buggy image (probe seeds ${pr.seeds} not counted)` : `; probed schedules did not raise the buggy rate (${pr.tried.map((t) => `${t.flags}: ${t.error ? "not run" : `${t.failing}/${t.runs}`}`).join(", ")})`) : "";
  const B = res.budget;
  const base = { fingerprint: fp, rootCause: "not computed (certify does not explain)", evidence: [], limits: "Statistical claim about this failure under these schedule parameters: on the fixed image a seed is a new schedule. Not a proof about other bugs." };
  if (c.level === "fixed") return { ...base, verdict: `PROVEN: buggy fails ${c.buggyFail}/${c.buggyRuns} seeds, fixed passes ${c.fixedRuns}/${c.fixedRuns}; failure rate < ${fmtRate(c.fixedRateUpper)} at ${c.confidence * 100}%`, repro: `${res.check} ${agent}`,
    next: `cite in the PR: "${citation(res)}" and attach ${res.comment ? q(res.comment) : "comment.md"} (or: ${cmd} cert-notify ${q(res.certificate)} --to github,github-check)`, confidence: c.statement + probeNote };
  if (c.level === "passes") return { ...base, verdict: `NOT PROVEN: fixed passes ${c.fixedRuns}/${c.fixedRuns}, but that does not exclude the buggy rate (>= ${fmtRate(c.buggyRateLower)})`, repro: "none",
    next: B && !B.withinPlan ? `none within the ${B.plan} plan: >= ${B.needed} passing runs are needed and it runs up to ${B.maxFresh} fresh seeds; raise the buggy failure rate (certify with --smp 2, or --clock explore --pp p=0.1,qmax=5000,jump=4, or more buggy seeds) and certify again ${agent}`
      : `certify again with --fresh ${c.runsNeeded ? Math.max(c.runsNeeded, c.fixedRuns + 1) : c.fixedRuns * 2} (or more buggy seeds) ${agent}`, confidence: c.statement + probeNote };
  return { ...base, verdict: `NOT CERTIFIED: ${c.level === "reduced" ? "NOT A FIX, the failure rate is only reduced" : "NOT FIXED"}: fixed still fails ${c.fixedFail}/${c.fixedRuns} seeds (${(res.fixed.failing || []).slice(0, 6).join(",")})`, repro: res.fixed.failing?.length ? `${cmd} replay <fixed image> --seed ${res.fixed.failing[0]} ${agent} -- <args>` : "none",
    next: `do not claim a fix; ${cmd} explain <fixed image> --seed ${res.fixed.failing?.[0] ?? "<seed>"} ${agent} -- <args>, change the code, certify again`, confidence: c.statement,
    limits: "The fixed image still fails under some schedules: the change narrowed the window or moved the race, it did not remove it." };
}

export function checkCertSections(res) {
  const c = res.claim || {};
  if (res.verdict === "cannot-check") return { verdict: `CANNOT CHECK HERE: ${res.reason}`, repro: "none", fingerprint: `cert=${shortId(res.id)}`, rootCause: "n/a", evidence: [], next: "pass the images (--buggy-image/--fixed-image, --images dir, or --rebuild --repo <clone>) or install the certificate's exhumo/unkernel build", confidence: "none", limits: "Nothing was re-executed: the certificate is neither confirmed nor refuted." };
  if (res.verdict !== "verified") return { verdict: `FAILED: certificate ${shortId(res.id)} does not hold (${(res.problems || []).length} problem(s))`, repro: "none", fingerprint: `cert=${shortId(res.id)}`, rootCause: "n/a", evidence: (res.problems || []).slice(0, 8),
    next: "do not trust this certificate or the fix claim it carries; certify the fix again", confidence: "none", limits: "A modified, mismatched or non-reproducing certificate proves nothing." };
  return { verdict: `VERIFIED: certificate ${shortId(res.id)} (${c.level}${c.level === "fixed" ? ", proven fix" : ", NOT a proven fix"}); ${res.checked}/${res.total} seeds re-run, all identical`,
    repro: "none", fingerprint: `cert=${shortId(res.id)} buggy_image=sha256:${String(res.images?.buggy?.sha256).slice(0, 12)} fixed_image=sha256:${String(res.images?.fixed?.sha256).slice(0, 12)}${res.signature?.ok ? ` signer=${res.signature.keyId}` : ""}`,
    rootCause: "n/a", evidence: [], next: c.level === "fixed" ? "none: the claim re-executes here" : "the certificate is genuine but does not prove a fix: treat the fix as unproven",
    confidence: `${c.statement}${res.all ? "" : `; random sample: one false fixed-side entry is caught with probability ${Math.round((res.catchOneFalseFixedEntry ?? 0) * 100)}% (--all checks every seed)`}`,
    limits: "Re-execution confirms the recorded runs; the fix claim stays statistical (Clopper-Pearson over the recorded runs)." };
}
