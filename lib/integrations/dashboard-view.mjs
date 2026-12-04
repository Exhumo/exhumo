// What the Dashboard page of `exhumo ui` shows: buildDashboard() over the incidents (.exhumo/incidents) plus local
// hunts (local-records.mjs), with what a non-expert needs on top of it:
//   funnel    bugs found -> reproduced -> explained -> fixed with proof (crash families, the unit people talk about)
//   weekly    per week: bugs first seen, bugs proven fixed
//   saved     an ESTIMATE of hours saved, from two assumptions the team can change in .exhumo/config.yml
//   cards     the newest results as result cards (out/card.mjs), the same card the PR comment and Slack carry
//   plan      the history the plan keeps, and what is older (kept on disk, shown with a plan that keeps it)
import { buildDashboard, familyKey } from "./dashboard-data.mjs";
import { cardModel, cardHtml } from "./out/card.mjs";
import { localRecords } from "./local-records.mjs";
import { currentPlan, upsell } from "../plan.mjs";
import { dashboardSection } from "../quarantine.mjs";

const DAY = 86400e3;
export const TIME_SAVED_DEFAULTS = { repro_hours: 3, rerun_minutes: 10 };
const RANK = { pending: 0, reproduced: 1, explained: 2, "fixed-and-proven": 3 };

export function timeSaved(model, records, cfg = {}) {
  const a = { ...TIME_SAVED_DEFAULTS, ...(cfg.time_saved || {}) };
  // real counts only: families that came in from CI, trackers or production (exhumo ingest, hooks, the quarantine
  // lane), never local experiments, which nobody would have spent hours reproducing by hand
  const reproducedFams = model.families.filter((f) => RANK[f.status] >= 1 && (f.sources || []).some((x) => x !== "local"));
  // repeat failures of a family after it was reproduced: each one is a CI re-run and a triage nobody had to do
  const repeats = reproducedFams.reduce((n, f) => n + Math.max(0, f.windowCount - 1), 0);
  const hours = reproducedFams.length * a.repro_hours + (repeats * a.rerun_minutes) / 60;
  return { hours: +hours.toFixed(1), reproducedFamilies: reproducedFams.length, repeats, assumptions: a, estimate: true, basis: "ingested failures (CI, trackers, production); local runs are not counted" };
}

export function funnel(model) {
  const fams = model.families;
  const at = (k) => fams.filter((f) => RANK[f.status] >= k).length;
  return [
    { key: "found", label: "Found", n: fams.length, plain: "distinct bugs seen (failures grouped by crash family)" },
    { key: "reproduced", label: "Reproduced", n: at(1), plain: "a seed replays the failure, identical every time" },
    { key: "explained", label: "Explained", n: fams.filter((f) => RANK[f.status] >= 2 || (f.known && RANK[f.status] >= 1)).length, plain: "the cause is located: goroutine and line" },
    { key: "fixed-and-proven", label: "Fixed with proof", n: at(3), plain: "the fix passes every failing seed and fresh ones" },
  ];
}

export function weekly(model, now) {
  const weeks = Math.max(1, Math.ceil(model.window.days / 7));
  const out = Array.from({ length: weeks }, (_, i) => ({ from: new Date(now - (weeks - i) * 7 * DAY).toISOString(), found: 0, proven: 0 }));
  const idx = (t) => weeks - 1 - Math.floor((now - Date.parse(t)) / (7 * DAY));
  for (const f of model.families) {
    const i = idx(f.firstSeen); if (i >= 0 && i < weeks) out[i].found++;
    if (f.provenAt) { const j = idx(f.provenAt); if (j >= 0 && j < weeks) out[j].proven++; }
  }
  return out;
}

/**
 * records: incident-store records; ws: a ui-data Workspace (local hunts) or null.
 * opts: {days, now, sample, team, quota, config, plan}
 */
export function dashboardModel(records, { ws = null, days = 28, now = Date.now(), sample = false, team = null, quota = null, config = {}, plan = currentPlan() } = {}) {
  const all = [...records, ...(ws ? localRecords(ws) : [])];
  const keep = sample ? days : Math.min(days, plan.historyDays);
  const m = buildDashboard(all, { now, days: keep, quota, sample, team });
  // what the plan does not show: older records, kept on disk
  const older = sample || keep >= days ? [] : all.filter((r) => { const t = Date.parse(r.incident.timestamps.occurred); return t < now - keep * DAY && t >= now - days * DAY; });
  m.plan = { id: plan.id, label: plan.label, historyDays: plan.historyDays, requestedDays: days, shownDays: keep,
    hidden: older.length ? { incidents: older.length, families: new Set(older.map((r) => familyKey(r).id)).size, from: new Date(now - days * DAY).toISOString(), to: new Date(now - keep * DAY).toISOString(),
      ...upsell("dashboard.history", plan, { done: `${older.length} older incident${older.length === 1 ? " is" : "s are"} kept on this machine.` }) } : null };
  m.funnel = funnel(m);
  m.weekly = weekly(m, now);
  m.saved = timeSaved(m, all, config.dashboard || {});
  m.local = ws ? all.filter((r) => r.incident.source.system === "local").length : 0;
  m.quarantine = ws?.root ? dashboardSection(ws.root) : null;   // "Caught from quarantine" (exhumo quarantine run)
  const byId = new Map(all.map((r) => [r.incident.id, r]));
  m.cards = m.feed.filter((x) => x.status !== "pending" && x.kind !== "alert").slice(0, 3).map((x) => byId.get(x.id)).filter(Boolean)
    .map((r) => { const c = cardModel(r); return { id: c.id, status: c.status, html: cardHtml(c) }; });
  return m;
}
