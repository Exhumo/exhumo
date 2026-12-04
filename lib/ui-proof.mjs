// The public-safe proof page of a fix check (the same rules as the CI proof bundle's proof.html): test and package
// names, seed, schedule parameters, fingerprint, engine and Go versions, failure rate, the explain pointer, the fix-check
// result, and the LAST lines of the failing output after redaction. Never: environment, logs, absolute paths, the image.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const REDACT = [
  [/\/(?:home|Users|root|tmp|var|opt|github\/workspace|__w|runner)\/[^\s:'"]*/g, "<path>"],
  [/[A-Za-z]:\\[^\s:'"]*/g, "<path>"],
  [/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, "<email>"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abp]-[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+)\b/g, "<secret>"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>"],
  [/\b[0-9a-f]{32,}\b/gi, "<hex>"],
];
export const redact = (s) => REDACT.reduce((x, [re, r]) => x.replace(re, r), String(s ?? ""));
const luck = (p) => (p == null ? "not computed" : p < 1e-20 ? "< 1e-20" : Number(p).toExponential(1));

const ICON = `<svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true"><g fill="#10131A"><rect x="2" y="2" width="28" height="4" rx="1.4"/><rect x="2" y="10" width="8" height="4" rx="1.4"/><rect x="22" y="10" width="8" height="4" rx="1.4"/><rect x="2" y="18" width="6" height="4" rx="1.4"/><rect x="24" y="18" width="6" height="4" rx="1.4"/></g><rect x="2" y="26" width="28" height="4" rx="1.4" fill="#0B4F8A"/><circle cx="16" cy="16" r="5" fill="#C1121F"/></svg>`;

/** verify = Workspace.verify(id) */
export function proofHtml(V) {
  const v = V.v, h = V.huntInfo || {}, test = (V.first?.tests || h.tests || [])[0] || h.label || "the test";
  const fixed = v.verdict === "fixed", same = v.buggy?.failingSeeds || [], fixedFail = v.fixed?.failing || [];
  const sameFail = fixedFail.filter((s) => same.includes(s)).length, fresh = (v.fixed?.runs || 0) - same.length, freshFail = fixedFail.length - sameFail;
  const ex = V.explain?.victim;
  const eng = h.engine || {};
  const rows = [
    ["package", h.label ? `<code>${esc(h.label)}</code>` : "-"],
    ["failing seeds", `${esc(same.join(", "))} of seeds <code>${esc(h.seeds || "?")}</code> on the buggy build`],
    ["fingerprint", V.first ? `<code>${esc(V.first.hash)}</code>, seed ${esc(V.first.seed)} (hash of the full guest output; a replay must print the same)` : "-"],
    ["schedule", `<code>${esc(v.clock)}</code>${v.params?.park ? ` (park every ${esc(v.params.park.every)} reads${v.params.zeroFree === false ? ", free pages not zeroed" : ""})` : ""}, chaos ${esc(v.params?.chaos)}, jump ${esc(v.params?.jump)} ms, ${esc(v.params?.mode)} mode`],
    ["image", h.initrdSha ? `<code>sha256 ${esc(h.initrdSha)}…</code>` : "-"],
    ...(h.goVersion || v.fixed?.goVersion ? [["Go", `<code>${esc(h.goVersion || v.buggy?.goVersion || "?")}</code>${v.fixed?.goVersion && v.fixed.goVersion !== (h.goVersion || v.buggy?.goVersion) ? `, fixed build <code>${esc(v.fixed.goVersion)}</code>` : ""}`]] : []),
    ["engine", eng.unkernel ? `unkernel <code>${esc(eng.unkernel)}</code>, wasm <code>${esc(eng.unkernelWasm)}</code>, ${esc(eng.node)}` : "-"],
    ["root cause", ex ? `${ex.uncertain ? "location uncertain: " : ""}${ex.how === "data-race" ? "data race reported by the race detector" : `<code>${esc(ex.who)}</code> ${ex.how === "PREEMPTED" ? "is preempted" : "is switched out"}`} at <code>${esc(redact(ex.fn || ex.where))}</code> (${esc(ex.path ? ex.path.split("/").pop() : "")}:${esc(ex.line ?? "")})` : "not explained yet"],
    ["fix check", `${fixed ? "fixed" : esc(v.verdict)}: ${sameFail}/${same.length} of the same seeds and ${freshFail}/${fresh} fresh seeds fail on the fixed build; P(all pass by luck if the bug were still there) ${esc(luck(v.pAllPassByChance))}`],
  ];
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(test)}: ${fixed ? "fixed" : "not fixed"}, checked by exhumo</title>
<style>
:root{--ink:#10131A;--ink2:#2B303B;--mut:#4B5262;--sur:#F5F6F8;--line:#DADDE3;--red:#C1121F;--redt:#FBEBEC;--blu:#0B4F8A;--blut:#E8F0F8;--term:#0F1217}
body{margin:0;background:#fff;color:var(--ink);font:17px/1.6 Literata,Georgia,serif}
main{max-width:52rem;margin:0 auto;padding:40px 20px 56px}
.brand{display:flex;gap:10px;align-items:center;font-weight:700;font-size:20px;letter-spacing:-.03em}
h1{font-size:clamp(28px,4vw,40px);line-height:1.1;letter-spacing:-.025em;margin:28px 0 10px;font-weight:600}
h2{font-size:22px;margin:34px 0 8px;font-weight:600}
.v{display:inline-block;border-radius:999px;padding:2px 14px;font-weight:600;border:1.5px solid}
.v.ok{color:var(--blu);border-color:var(--blu);background:var(--blut)}.v.bad{color:var(--red);border-color:var(--red);background:var(--redt)}
table{border-collapse:collapse;width:100%;margin-top:18px}td{padding:9px 10px;border-top:1px solid var(--line);vertical-align:top}td:first-child{color:var(--mut);width:11em}
code,pre{font-family:"Geist Mono",ui-monospace,Menlo,Consolas,monospace;font-size:.86em}
pre{background:var(--term);color:#E8EAEE;border-radius:10px;padding:12px 14px;white-space:pre-wrap;overflow-wrap:anywhere}
footer{margin-top:40px;color:var(--mut);font-size:15px}
</style></head><body><main>
<div class="brand">${ICON}exhumo</div>
<h1>${esc(test)} ${fixed ? `no longer fails on the seeds that broke it` : `still fails after the fix`}</h1>
<p><span class="v ${fixed ? "ok" : "bad"}">${fixed ? `fixed: ${sameFail}/${same.length} same seeds fail` : `not fixed: ${fixedFail.length}/${v.fixed?.runs} runs fail`}</span></p>
<table>${rows.map(([k, x]) => `<tr><td>${k}</td><td>${x}</td></tr>`).join("")}</table>
${V.first ? `<h2>Replay the failure</h2><pre>${esc(redact(V.first.replay))}</pre>` : ""}
${V.tail ? `<h2>End of the failing output (redacted)</h2><pre>${esc(redact(V.tail))}</pre>` : ""}
<footer>A seed is a schedule of one binary image: on the fixed build the same seed numbers are new schedules, so this check is statistical. Same image, same seed and same engine give the same bytes. This page holds no environment, logs or local paths.</footer>
</main></body></html>
`;
}
