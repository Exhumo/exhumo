// incidents -> store -> atlas lookup -> job plan -> (run, when asked and possible) -> notification plan.
import { Store } from "./store.mjs";
import { lookup, planJob, runJob, proofOf } from "./job.mjs";
import { loadConfig, plan as notifyPlan, send } from "./notify.mjs";

export async function processIncidents(incidents, { root = process.cwd(), repro = false, sendNow = false, cfg = loadConfig(root), runOpts = {}, log = () => {} } = {}) {
  const store = new Store(root);
  const out = [];
  for (const inc of incidents) {
    const fresh = store.putIncident(inc);
    const lk = await lookup(inc);
    store.put(inc.id, "lookup", lk);
    const job = await planJob(inc, lk, { store });
    store.put(inc.id, "job", job);
    store.event("job.planned", inc.id, { kind: job.kind, family: lk.family?.id || null, command: job.command });
    log(`${inc.id} ${inc.source.system}/${inc.source.kind}: ${lk.verdict}${lk.family ? ` ${lk.family.id} (${lk.family.score})` : ""} -> ${job.kind}${job.command ? `: ${job.command}` : ""}`);
    let result = null;
    if (repro || job.kind === "postmortem") {
      result = runJob(job, { cwd: root, ...runOpts });
      store.put(inc.id, "result", result);
      store.event("job.result", inc.id, { status: result.status, proof: result.proof.status, seedMinutes: result.seedMinutes || 0, family: lk.family?.id || null });
      log(`${inc.id} ${job.kind}: ${result.status}, proof ${result.proof.status}${result.seconds ? ` in ${result.seconds} s` : ""}`);
    } else {
      result = { schema: "exhumo.result/1", job: job.id, status: "planned", needs: job.needs, command: job.command, proof: proofOf(job, null), seedMinutes: 0 };
      store.put(inc.id, "result", result);
    }
    const report = { incident: inc, lookup: lk, job, result };
    const np = notifyPlan(report, cfg);
    const dry = cfg.notify.dry_run || !sendNow;
    for (const r of np.requests) store.putNotify(inc.id, r.target, { dryRun: dry, request: r, at: new Date().toISOString() });
    if (np.requests.length) store.event("notify", inc.id, { dryRun: dry, targets: np.requests.map((r) => r.target) });
    if (!dry) for (const r of np.requests) { try { const s = await send(r); store.putNotify(inc.id, r.target + ".sent", s); } catch (e) { store.putNotify(inc.id, r.target + ".error", { error: e.message }); } }
    out.push({ fresh, report, notify: { ...np, dryRun: dry } });
  }
  return out;
}
