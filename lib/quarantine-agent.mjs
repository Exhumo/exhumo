// exhumo-agent/1 sections of `exhumo quarantine run|status|sync` (used by lib/agent.mjs). The rule for agents: a
// capture is a replayable failing seed (quote its replay command and fingerprint); "nothing caught" is a budget spent,
// never evidence that the test is not flaky.
export function quarantineSections(doc, { agent = "--format agent" } = {}) {
  const limits = "A seed budget searched; no capture is not evidence that a test is not flaky. Captures on explore / --pp schedules replay with the same flags.";
  if (doc.command === "quarantine sync") return { verdict: `SYNCED: ${doc.tests} test(s) from ${doc.source}, ${doc.added} new, ${doc.hunting} hunting`, repro: "none", fingerprint: "none", rootCause: "n/a",
    evidence: (doc.unrunnable || []).map((u) => `not runnable here: ${u.name} (${u.why})`), next: `exhumo quarantine run --budget 50 ${agent}`, confidence: "n/a", limits: "Only the list was read; nothing ran." };
  const caps = doc.command === "quarantine run" ? (doc.captures || []).map((c) => ({ test: c.test, seed: c.seed, schedule: c.schedule, hash: c.hash, replay: c.replay, root: c.explained?.file ? `${c.explained.file}:${c.explained.line}` : null }))
    : (doc.tests || []).filter((t) => t.capture).map((t) => ({ test: t.key, seed: t.capture.seed, schedule: t.capture.schedule, hash: t.capture.hash, replay: t.capture.replay, root: null }));
  const fixes = (doc.fixes || []).map((f) => `fix check ${f.test}: ${f.verdict}${f.certificate ? ` (${f.certificate})` : ""}`);
  const notices = (doc.notices || []).map((n) => `plan: ${n}`);
  const seeds = doc.command === "quarantine run" ? `${doc.ran ?? 0} seeds this run` : `${(doc.tests || []).reduce((a, t) => a + t.seeds, 0)} seeds so far`;
  if (!caps.length) return { verdict: `NOTHING CAUGHT YET: ${seeds}${doc.preview ? " (preview: nothing ran)" : ""}`, repro: "none", fingerprint: "none", rootCause: "not computed", evidence: [...fixes, ...notices],
    next: doc.preview ? "see the plan notice" : "run the lane again (the budget accumulates; seeds are never repeated)", confidence: "none", limits };
  const c = caps[0];
  return { verdict: `CAUGHT: ${caps.length} quarantined test(s) fail on a replayable seed (${seeds})`, repro: c.replay.includes(" -- ") ? c.replay.replace(" -- ", ` ${agent} -- `) : `${c.replay} ${agent}`, fingerprint: `seed=${c.seed} hash=${c.hash} schedule=${c.schedule} test=${c.test}`,
    rootCause: c.root || "not computed: exhumo explain <image> --seed S --from <hunt dir> (exhumo-clock-1 seeds)", evidence: [...caps.slice(1).map((x) => `also caught ${x.test}: seed ${x.seed} (${x.schedule}) ${x.hash}`), ...fixes, ...notices],
    next: "fix the race, then run the lane again: it replays the captured seeds on the new build and certifies the fix", confidence: "the seed replays bit for bit (same hash)", limits };
}
