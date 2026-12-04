// Local work as dashboard records: every failing test found by a hunt under .exhumo/ (exhumo flaky, exhumo hunt) is
// one incident of source "local", with its proof read from what exists next to it: a failing seed with its hash
// (reproduced), an explain report of one of its hunts (explained), a verify-fix that says fixed or a PROVEN
// certificate of its image (fixed and proven). So the dashboard is not empty after the first `exhumo flaky` on a laptop.
//
// One bug is one record: the hunts of the same test in the same package (again, with -race, under another image
// name) are grouped, and the runs certify and verify-fix make for themselves are not hunts (ui-data.mjs internalRun).
import { basename } from "node:path";
import { incidentId } from "./incident.mjs";

/** a package key that is the same for "example.com/x/bank", "example.com_x_bank.test" and "example.com_x_bank.test.race" */
export const pkgKey = (label) => String(label || "").replace(/\.cpio\.gz$/, "").replace(/\.test(\.race)?$/, "").replace(/[^\w.-]+/g, "_");

export function localRecords(ws, { repo = null } = {}) {
  let all; try { all = ws.scan(); } catch { return []; }
  const groups = new Map();
  for (const h of all.hunts) {
    if (!h.fail) continue;
    let d; try { d = ws.hunt(h.id); } catch { d = null; }
    const failing = (d?.results || []).filter((r) => !r.rep && r.status !== "ok" && r.status !== "TOUT");
    if (!failing.length) continue;
    const test = (failing[0].tests || h.tests || [])[0] || null;
    const k = `${pkgKey(h.label)}/${test || "?"}`;
    const g = groups.get(k) || { hunts: [] }; g.hunts.push({ h, failing, test }); groups.set(k, g);
  }
  const out = [];
  for (const [key, g] of groups) {
    // the oldest hunt is when the bug was found; a labelled one (a package path) names it best
    g.hunts.sort((a, b) => (a.h.created || 0) - (b.h.created || 0));
    const first = g.hunts[0]; const named = g.hunts.find((x) => x.h.label.includes("/")) || first;
    const ids = new Set(g.hunts.map((x) => x.h.id));
    const f0 = first.failing[0], test = first.test, pkg = named.h.label;
    const occurred = new Date(first.h.created || Date.now()).toISOString();
    const ex = all.explains.find((x) => ids.has(x.hunt));
    const vf = all.verifies.filter((v) => ids.has(v.hunt) && v.verdict === "fixed").sort((a, b) => (b.created || 0) - (a.created || 0))[0];
    const cert = (all.certificates || []).filter((c) => ids.has(c.hunt) && c.proven).sort((a, b) => (b.created || 0) - (a.created || 0))[0];
    const fixed = cert ? { scope: "local", certificate: cert.id, seeds: +cert.fixed.split("/")[1] || 0, failed: 0, at: new Date(cert.created).toISOString(), commit: "fixed build" }
      : vf ? { scope: "local", seeds: (vf.fixedRuns || 0), failed: (vf.fixedFailing || []).length, pLuck: vf.pLuck, at: new Date(vf.created).toISOString(), commit: basename(String(vf.fixedInitrd || "fixed build")) } : null;
    const failSeeds = first.failing.map((r) => r.seed);
    const reproduced = { seed: f0.seed, hash: f0.hash, failSeeds, runs: first.h.runs, command: f0.replay, signature: (f0.sig || "").split("\n")[0] || null, ...(g.hunts.length > 1 ? { hunts: g.hunts.length } : {}) };
    const explained = ex ? { file: ex.victim?.file || ex.victim?.path || null, line: ex.victim?.line || null, fn: ex.victim?.fn || null, report: ex.id } : null;
    const status = fixed ? "fixed-and-proven" : explained?.file ? "explained" : "reproduced";
    out.push({
      incident: { schema: "exhumo.incident/1", id: incidentId("local", first.h.id), source: { system: "local", kind: "test-failure", id: first.h.id },
        // the title is the family key of a local bug (dashboard-data familyKey): package and test, not the signature,
        // which differs between a plain run and a -race run of the same bug
        title: `${test || "run"} failed in ${pkg}`,
        repo: { name: repo || basename(ws.root) }, test: { id: `${pkg}/${test || "?"}`, key, pkg, name: test || "?", failures: 1, runs: first.h.runs },
        timestamps: { occurred, firstSeen: occurred }, links: [], tags: { local: first.h.id } },
      lookup: null,
      job: { kind: "local-hunt", command: f0.replay },
      result: { status, seedMinutes: 0, finished: occurred, proof: { status, reproduced, explained: explained?.file ? explained : null, fixed } },
      local: { hunt: first.h.id, hunts: [...ids], explain: ex?.id || null, verify: vf?.id || null, certificate: cert?.id || null },
    });
  }
  return out;
}
