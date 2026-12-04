// Dashboard model: every number on the monitoring page, computed from the incident store's records
// ({incident, lookup, job, result}). The hosted mock runs the same function over sample records.
import { createHash } from "node:crypto";
import { LADDER } from "./job.mjs";

const DAY = 86400e3;
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const rank = (s) => Math.max(0, LADDER.indexOf(s));
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export function familyKey(r) {
  if (r.lookup?.family?.id) return { id: r.lookup.family.id, title: r.lookup.family.title, known: true };
  const q = r.lookup?.query || {};
  const sig = [q.msgClass || r.incident.stack?.message || r.incident.title, ...(q.frames || []).slice(0, 3)].join("|");
  const id = "new:" + createHash("sha1").update(sig).digest("hex").slice(0, 8);
  const top = (q.frames || [])[0];
  return { id, title: `${q.msgClass || r.incident.stack?.message || r.incident.title}${top ? ` in ${top}` : ""}`.slice(0, 120), known: false };
}

/** root-cause file: explain's answer when there is one, else the innermost in-app frame (labelled as such) */
export function rootFile(r) {
  const ex = r.result?.proof?.explained;
  if (ex?.file) return { file: ex.file, from: "explain" };
  const fr = r.incident.stack?.frames || [];
  const inApp = fr.filter((f) => f.inApp !== false && f.file);
  const pick = r.incident.source.system === "sentry" ? inApp[inApp.length - 1] : inApp[0];
  return pick ? { file: pick.file.replace(/^.*\/(pkg\/mod|src)\//, ""), from: "stack" } : null;
}

export function buildDashboard(records, { now = Date.now(), days = 28, quota = null, sample = false, team = null } = {}) {
  const from = now - days * DAY;
  const inWin = records.filter((r) => Date.parse(r.incident.timestamps.occurred) >= from && Date.parse(r.incident.timestamps.occurred) <= now + 60e3);
  const dayList = Array.from({ length: days }, (_, i) => dayKey(from + (i + 1) * DAY));
  const status = (r) => r.result?.proof?.status || "pending";

  // flaky tests over time, per repo
  const repos = new Map();
  for (const r of inWin) {
    if (r.incident.source.kind !== "test-failure") continue;
    const repo = r.incident.repo?.name || "unknown";
    const t = r.incident.test.id;
    if (!repos.has(repo)) repos.set(repo, new Map());
    const m = repos.get(repo); if (!m.has(t)) m.set(t, Array(days).fill(0));
    const i = dayList.indexOf(dayKey(Date.parse(r.incident.timestamps.occurred))); if (i >= 0) m.get(t)[i] += r.incident.test.failures || 1;
  }
  const flaky = { days: dayList, repos: [...repos].map(([repo, m]) => ({ repo, daily: dayList.map((_, i) => [...m.values()].reduce((a, v) => a + v[i], 0)), tests: [...m].map(([id, d]) => ({ id, total: d.reduce((a, b) => a + b, 0), days: d })).sort((a, b) => b.total - a.total) })).sort((a, b) => b.daily.reduce((x, y) => x + y, 0) - a.daily.reduce((x, y) => x + y, 0)) };

  // crash families with counts and best proof status
  const fams = new Map();
  for (const r of records) {
    if (r.incident.source.kind === "alert") continue;   // alerts carry no stack: they show in the feed, with their postmortem
    const k = familyKey(r); const t = Date.parse(r.incident.timestamps.firstSeen || r.incident.timestamps.occurred);
    const f = fams.get(k.id) || { ...k, count: 0, windowCount: 0, firstSeen: t, lastSeen: 0, status: "pending", repos: new Set(), services: new Set(), sources: new Set(), rootFile: null, provenAt: null, incidents: [] };
    f.count += r.incident.count || 1; if (inWin.includes(r)) f.windowCount += r.incident.count || 1;
    f.firstSeen = Math.min(f.firstSeen, t); f.lastSeen = Math.max(f.lastSeen, Date.parse(r.incident.timestamps.occurred));
    if (rank(status(r)) > rank(f.status)) f.status = status(r);
    if (status(r) === "fixed-and-proven") { const p = Date.parse(r.result.proof.fixed?.at || r.result.finished || r.incident.timestamps.occurred); f.provenAt = f.provenAt ? Math.min(f.provenAt, p) : p; }
    r.incident.repo?.name && f.repos.add(r.incident.repo.name); r.incident.service?.name && f.services.add(r.incident.service.name); f.sources.add(r.incident.source.system);
    const rf = rootFile(r); if (rf && (!f.rootFile || rf.from === "explain")) f.rootFile = rf;
    f.incidents.push(r.incident.id);
    fams.set(k.id, f);
  }
  const families = [...fams.values()].filter((f) => f.lastSeen >= from).map((f) => ({ ...f, repos: [...f.repos], services: [...f.services], sources: [...f.sources],
    firstSeen: new Date(f.firstSeen).toISOString(), lastSeen: new Date(f.lastSeen).toISOString(), provenAt: f.provenAt && new Date(f.provenAt).toISOString(),
    mttrHours: f.provenAt ? +(Math.max(0, f.provenAt - f.firstSeen) / 3600e3).toFixed(1) : null })).sort((a, b) => b.windowCount - a.windowCount || Date.parse(b.lastSeen) - Date.parse(a.lastSeen));

  // seed-minutes per day, root-cause files, feed
  const seedDaily = dayList.map(() => 0);
  for (const r of inWin) { const i = dayList.indexOf(dayKey(Date.parse(r.result?.finished || r.incident.timestamps.occurred))); if (i >= 0) seedDaily[i] += r.result?.seedMinutes || 0; }
  const files = new Map();
  for (const f of families) if (f.rootFile) { const x = files.get(f.rootFile.file) || { file: f.rootFile.file, from: f.rootFile.from, incidents: 0, families: [] }; x.incidents += f.windowCount; x.families.push(f.id); if (f.rootFile.from === "explain") x.from = "explain"; files.set(f.rootFile.file, x); }
  const feed = [...inWin].sort((a, b) => Date.parse(b.incident.timestamps.occurred) - Date.parse(a.incident.timestamps.occurred)).slice(0, 40).map((r) => ({
    id: r.incident.id, occurred: r.incident.timestamps.occurred, system: r.incident.source.system, kind: r.incident.source.kind, title: r.incident.title,
    where: r.incident.test?.id || r.incident.service?.name || r.incident.repo?.name || "", status: status(r), family: familyKey(r).id, job: r.job?.kind || null, command: r.result?.proof?.reproduced?.command || r.job?.command || null,
    link: (r.incident.links || []).find((l) => /^https?:/.test(l.url))?.url || null }));

  const mttr = families.filter((f) => f.mttrHours != null).map((f) => ({ family: f.id, title: f.title, hours: f.mttrHours, firstSeen: f.firstSeen, provenAt: f.provenAt }));
  const signals = inWin.filter((r) => r.incident.source.kind !== "alert");   // alerts have no stack to reproduce
  const reproduced = signals.filter((r) => rank(status(r)) >= 1).length;
  return {
    schema: "exhumo.dashboard/1", generated: new Date(now).toISOString(), sample, team, window: { from: new Date(from).toISOString(), to: new Date(now).toISOString(), days },
    kpis: { incidents: signals.length, alerts: inWin.length - signals.length, reproduced, reproducedPct: signals.length ? Math.round((100 * reproduced) / signals.length) : 0,
      fixedProven: families.filter((f) => f.status === "fixed-and-proven").length, openFamilies: families.filter((f) => f.status !== "fixed-and-proven").length, families: families.length,
      medianMttrHours: median(mttr.map((m) => m.hours)), seedMinutes: +seedDaily.reduce((a, b) => a + b, 0).toFixed(1), quota,
      flakyTests: flaky.repos.reduce((a, r) => a + r.tests.length, 0) },
    flaky, families, mttr, seedDaily, rootFiles: [...files.values()].sort((a, b) => b.incidents - a.incidents).slice(0, 8), feed,
  };
}
