// Local, file-based store of incidents and what Exhumo did with them, under <root>/.exhumo/incidents/:
//   <inc-id>/incident.json  lookup.json  job.json  result.json  notify/<target>.json
//   events.jsonl            append-only: {t, type, incident, ...}   (incident.received, job.planned, job.result, notify)
// The dashboard reads only this (plus the hunts `exhumo ui` already reads). Same id twice = same directory, so a
// re-delivered webhook updates instead of duplicating.
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, appendFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";

const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const atomic = (f, x) => { writeFileSync(f + ".tmp", JSON.stringify(x, null, 1) + "\n"); renameSync(f + ".tmp", f); };

export class Store {
  constructor(root = process.cwd()) { this.root = resolve(root); this.dir = join(this.root, ".exhumo", "incidents"); }
  path(id, ...p) { if (!/^inc-[0-9a-f]{12}$/.test(id)) throw new Error(`bad incident id ${id}`); return join(this.dir, id, ...p); }
  event(type, incident, extra = {}) { mkdirSync(this.dir, { recursive: true }); appendFileSync(join(this.dir, "events.jsonl"), JSON.stringify({ t: new Date().toISOString(), type, incident, ...extra }) + "\n"); }
  /** returns true when the incident is new */
  putIncident(inc) {
    const d = this.path(inc.id); const fresh = !existsSync(join(d, "incident.json"));
    mkdirSync(join(d, "notify"), { recursive: true });
    const prev = fresh ? null : readJson(join(d, "incident.json"));
    if (prev) { inc.timestamps.firstSeen = [prev.timestamps.firstSeen || prev.timestamps.occurred, inc.timestamps.firstSeen || inc.timestamps.occurred].sort()[0]; inc.deliveries = (prev.deliveries || 1) + 1; }
    atomic(join(d, "incident.json"), inc);
    this.event(fresh ? "incident.received" : "incident.repeated", inc.id, { system: inc.source.system, kind: inc.source.kind });
    return fresh;
  }
  put(id, name, x) { atomic(this.path(id, `${name}.json`), x); }
  putNotify(id, target, x) { mkdirSync(this.path(id, "notify"), { recursive: true }); atomic(this.path(id, "notify", `${target}.json`), x); }
  get(id) {
    const d = this.path(id); const inc = readJson(join(d, "incident.json")); if (!inc) return null;
    const notify = existsSync(join(d, "notify")) ? Object.fromEntries(readdirSync(join(d, "notify")).filter((f) => f.endsWith(".json")).map((f) => [f.slice(0, -5), readJson(join(d, "notify", f))])) : {};
    const result = readJson(join(d, "result.json"));
    return { incident: inc, lookup: readJson(join(d, "lookup.json")), job: readJson(join(d, "job.json")), result, notify, status: result?.proof?.status || (readJson(join(d, "job.json")) ? "pending" : "received") };
  }
  ids() { return existsSync(this.dir) ? readdirSync(this.dir).filter((n) => /^inc-[0-9a-f]{12}$/.test(n)) : []; }
  all() { return this.ids().map((id) => this.get(id)).filter(Boolean).sort((a, b) => Date.parse(b.incident.timestamps.occurred) - Date.parse(a.incident.timestamps.occurred)); }
  events() { const f = join(this.dir, "events.jsonl"); return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []; }
  /** incidents of the same service (or repo) in the `hours` before this one: the postmortem's evidence */
  related(inc, { hours = 6 } = {}) {
    const t = Date.parse(inc.timestamps.occurred), lo = t - hours * 3600e3;
    const svc = inc.service?.name, repo = inc.repo?.name;
    const win = this.all().filter((r) => r.incident.id !== inc.id && r.incident.source.kind !== "alert").filter((r) => { const x = Date.parse(r.incident.timestamps.occurred); return x >= lo && x <= t + 600e3; });
    const same = win.filter((r) => (svc && r.incident.service?.name === svc) || (repo && r.incident.repo?.name === repo));
    return same.length ? same : win;   // alert services are often named differently from the code's services
  }
}
