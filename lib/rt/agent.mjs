// --format agent sections for runtime images (Python, Node.js): flaky and explain. Same fixed order and helpers as
// lib/agent.mjs; the root cause names the failing project frame of the program's own stack trace (file:line,
// function, code) instead of a symbolized machine thread.
const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
const stripDD = (c) => (c ? c.replace(/ --\s*$/, "") : c);
// guest-derived text is shown outside the untrusted EVIDENCE block only when identifier-safe (lib/agent.mjs safeId)
const safeFrame = (f, safeId) => (f && safeId(f.file) ? `${f.file}:${f.line}${f.func && safeId(f.func) ? ` in ${f.func}` : ""}` : null);

export function rtFlakySections(rep, ctx, h) {
  const { fp, pct, withFlags, AGENT, CMDNAME, imageId, runJson, SEEDNOTE, fixCheckRunsNote, NOTCOMPUTED, safeId, relp } = h;
  const rows = [...(rep.flaky || []), ...(rep.broken || [])];
  const p0 = (rep.packages || [])[0] || {};
  const cmd = (rep.command || []).map(q).join(" ");
  if (!rows.length) return {
    verdict: p0.incomplete ? `INCOMPLETE: 0 failures in ${p0.runs || 0} runs, but ${(p0.lost || []).length} planned runs have no result (engine process killed)` : p0.fail ? `FAILS WITHOUT A TEST NAME: ${p0.fail}/${p0.runs} runs failed (crash, timeout or import error)` : `NO FLAKY TEST: 0 failures in ${p0.runs || 0} runs of ${rep.runtime} ${rep.command?.[0] || ""}`,
    repro: "none", fingerprint: fp({ seeds: rep.seeds, clock: rep.clock, runtime: rep.runtime }), rootCause: NOTCOMPUTED(p0.fail ? "no test name in the output" : "nothing failed"),
    evidence: (p0.warnings || []).slice(0, 4),
    next: p0.fail ? `${CMDNAME()} report ${q(relp(p0.results || ""))} ${AGENT}` : `${CMDNAME()} flaky --seeds 1..100 ${AGENT} -- ${cmd}`,
    confidence: `0 failures in ${p0.runs || 0} runs (seeds ${rep.seeds})`, limits: "No failure is not proof of absence: more seeds or another --chaos may still find one." };
  const t = rows[0]; const seed = t.failSeeds[0];
  const others = rows.slice(1, 4).map((x) => `${safeId(x.test) || "?"} (${x.failSeeds.length}/${x.runs})`);
  const where = safeFrame(t.frameAt, safeId);
  return {
    verdict: `${t.kind === "flaky" ? "FLAKY" : "ALWAYS FAILS"}: ${safeId(t.test) || "<test name withheld: see EVIDENCE>"} (${rep.runtime}) fails ${t.failSeeds.length}/${t.runs} seeds${others.length ? `; also: ${others.join(", ")}` : ""}`,
    repro: withFlags(stripDD(t.replay), AGENT),
    fingerprint: fp({ hash: t.hash, seed, image: imageId(t.initrd, runJson(t.huntDir)), clock: rep.clock, runtime: rep.runtime, test: safeId(t.test) }),
    rootCause: where ? `failure point ${where} (innermost project frame of the failing stack; the exception is in EVIDENCE); why this schedule fails: run NEXT ACTION` : NOTCOMPUTED("run NEXT ACTION"),
    evidence: [...(safeId(t.test) ? [] : [`failing test: ${t.test}`]), t.assert, t.sig && t.sig !== t.assert ? `signature: ${t.sig}` : null,
      ...(t.frames || []).slice(-5).map((f) => `${f.lib ? "  " : "> "}${f.file}:${f.line}${f.func ? ` in ${f.func}` : ""}${f.code ? `: ${f.code}` : ""}`)].filter(Boolean),
    next: t.kind === "flaky" ? `${CMDNAME()} explain --from ${q(relp(t.huntDir))} --seed ${seed} ${AGENT}` : `${cmd}`,
    confidence: `${pct(t.failSeeds.length, t.runs)} seeds fail; seeds ${t.failSeeds.slice(0, 10).join(",")}${t.failSeeds.length > 10 ? ",..." : ""}; deterministic: the replay prints hash ${t.hash}${t.baselineChaos0 ? `; without preemption pressure (chaos 0) it ${t.baselineChaos0}` : ""}${fixCheckRunsNote(t.failSeeds.length / t.runs)}`,
    limits: `${SEEDNOTE} The image holds the interpreter, the dependencies, the project files and the command: any change to them (a fix included) makes another image; check a fix with: ${CMDNAME()} verify-fix ${q(relp(t.initrd))} <fixed project dir> --from ${q(relp(t.results))} ${AGENT} -- ${cmd}`,
  };
}

export function rtExplainSections(res, ctx, h) {
  const { fp, withFlags, AGENT, CMDNAME, NOTCOMPUTED, safeId, relp } = h;
  if (res.ok === false) return { verdict: `NOT FAILING: seed ${res.seed} does not fail (${res.status})`, repro: "none", fingerprint: fp({ hash: res.hash, seed: res.seed }), rootCause: NOTCOMPUTED("the seed passes"), evidence: [], next: "none", confidence: "n/a", limits: "Explain needs a failing seed of the hunt given with --from." };
  const n = res.nearestPassing; const c0 = res.chaos0;
  const kind = c0 ? (c0.status === "ok" ? "a schedule-dependent failure (it needs this seed's extra preemptions or clock jumps)" : "an ordering the default schedule already produces") : "a failure";
  const where = safeFrame(res.frame, safeId);
  return {
    verdict: `EXPLAINED (${res.runtime}): seed ${res.seed} fails${res.tests?.length ? ` in ${res.tests.slice(0, 2).map((x) => safeId(x) || "?").join(", ")}` : ""}: ${kind}`,
    repro: withFlags(stripDD(res.replay), AGENT),
    fingerprint: fp({ hash: res.hash, seed: res.seed, clock: res.params?.clock, chaos: res.params?.chaos, jump: res.params?.jump, runtime: res.runtime }),
    rootCause: `${where ? `${where} (innermost project frame of the failing stack) — ` : ""}${kind}; ${n ? `the failing run parts from the nearest passing run (seed ${n.seed}) after ${n.at} identical output lines (EVIDENCE: - failing, + passing)` : "no passing run to compare with"}`,
    evidence: [res.signature ? `failure: ${res.signature}` : null, n ? `- ${n.fail}` : null, n ? `+ ${n.pass}` : null, ...(res.hints || []).slice(0, 4), ...(res.frames || []).slice(-4).map((f) => `${f.lib ? "  " : "> "}${f.file}:${f.line}${f.func ? ` in ${f.func}` : ""}`)].filter(Boolean),
    next: where ? `edit ${where} or the state it shares, then: ${CMDNAME()} verify-fix ${q(relp(res.initrd))} <fixed project dir> --from ${q(relp(res.from + "/results.jsonl"))} ${AGENT} -- <the same command>` : `${CMDNAME()} verify-fix ${q(relp(res.initrd))} <fixed project dir> --from ${q(relp(res.from + "/results.jsonl"))} ${AGENT} -- <the same command>`,
    confidence: `deterministic: ${res.deterministic ? `replay hash ${res.hash} equals the hunt's` : res.deterministic === false ? `replay hash ${res.hash} DIFFERS from the hunt's ${res.recordedHash}` : `hash ${res.hash}`}; chaos 0: ${c0 ? c0.status : "not run"}`,
    limits: "Interpreted code: the location is the failing frame of the program's own stack trace and the first output line where the failing and the nearest passing runs differ; the preempted machine thread is the interpreter, so jump-level attribution (the Go explain) does not apply. Never call it fixed without verify-fix.",
  };
}
