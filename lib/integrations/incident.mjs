// The common "Incident" document every input connector produces. One incident = one failure signal that Exhumo can
// try to turn into a deterministic reproduction: a failed CI test, an error-tracker event, a failing trace, an alert,
// or an uploaded log. Connectors only normalize; they never run anything.
//
//   {
//     schema: "exhumo.incident/1",
//     id: "inc-<12 hex>"               stable: same source + source id -> same incident (re-delivered webhooks dedupe)
//     source: { system, kind, id, url?, receivedAt }
//              system: github-actions|gitlab-ci|jenkins|circleci|buildkite|junit|go-test-json|sentry|datadog|newrelic|
//                      otel|pagerduty|log
//              kind:   test-failure|error-event|trace|alert|log
//     title,
//     severity?: critical|error|warning|info
//     repo?: { url?, name?, commit?, branch?, ref? }
//     test?: { id, pkg?, name, file?, runs?, failures?, durationMs? }   (id = "<pkg>/<name>" when the package is known)
//     stack?: { lang, message, frames: [{ fn, file?, line?, module?, inApp? }], raw }   raw = text the atlas reads
//     service?: { name?, release?, environment?, host? }
//     timestamps: { occurred, firstSeen?, lastSeen? }        ISO-8601
//     count?: number                                          occurrences the source reports (error trackers)
//     evidence: [{ kind, name, bytes, sha256, excerpt }]      what was received; excerpt <= 4 KB, never the secrets
//     links?: [{ label, url }]
//     tags?: { [k]: string }
//   }
import { createHash } from "node:crypto";

export const SCHEMA = "exhumo.incident/1";
export const SYSTEMS = ["github-actions", "gitlab-ci", "jenkins", "circleci", "buildkite", "junit", "go-test-json", "sentry", "datadog", "newrelic", "otel", "pagerduty", "log", "quarantine"];
export const KINDS = ["test-failure", "error-event", "trace", "alert", "log"];
const SEV = ["critical", "error", "warning", "info"];

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const incidentId = (system, sourceId) => "inc-" + sha256(`${system}\0${sourceId}`).slice(0, 12);

/** ISO-8601 from seconds, milliseconds, nanoseconds (string or number) or a date string; null if unknown. */
export function iso(t) {
  if (t == null || t === "") return null;
  if (typeof t === "string" && !/^\d+(\.\d+)?$/.test(t)) { const d = Date.parse(t); return Number.isNaN(d) ? null : new Date(d).toISOString(); }
  let n = Number(t);
  if (!Number.isFinite(n)) return null;
  if (n > 1e17) n = n / 1e6;        // ns
  else if (n > 1e14) n = n / 1e3;   // µs
  else if (n < 1e11) n = n * 1e3;   // s
  return new Date(Math.round(n)).toISOString();
}

/** An evidence record: hash and size of what arrived, plus a bounded excerpt with obvious secrets masked. */
export function evidence(kind, name, text) {
  const s = String(text ?? "");
  return { kind, name, bytes: Buffer.byteLength(s), sha256: sha256(s), excerpt: redact(s.length > 4096 ? s.slice(0, 4096) + "\n…" : s) };
}

/** Masks tokens that commonly end up in logs and payloads (bearer tokens, keys, passwords in URLs). */
export function redact(s) {
  return String(s)
    .replace(/\b(Bearer|Token|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, "$1 ***")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|lin_api_[A-Za-z0-9]{20,})/g, "***")
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1***@")
    .replace(/("?(?:password|passwd|secret|api[_-]?key|token|authorization)"?\s*[:=]\s*"?)[^"\s,}]+/gi, "$1***");
}

/** Build a validated incident; throws with every problem listed. */
export function makeIncident(x) {
  const inc = {
    schema: SCHEMA,
    id: x.id || incidentId(x.source.system, x.source.id),
    source: { receivedAt: new Date().toISOString(), ...x.source },
    title: String(x.title || "").slice(0, 300),
    ...(x.severity ? { severity: x.severity } : {}),
    ...(x.repo && Object.values(x.repo).some(Boolean) ? { repo: prune(x.repo) } : {}),
    ...(x.test ? { test: prune(x.test) } : {}),
    ...(x.stack ? { stack: x.stack } : {}),
    ...(x.service && Object.values(x.service).some(Boolean) ? { service: prune(x.service) } : {}),
    timestamps: prune(x.timestamps || {}),
    ...(x.count != null ? { count: x.count } : {}),
    evidence: x.evidence || [],
    ...(x.links?.length ? { links: x.links } : {}),
    ...(x.tags && Object.keys(x.tags).length ? { tags: x.tags } : {}),
  };
  if (!inc.timestamps.occurred) inc.timestamps.occurred = inc.source.receivedAt;
  const errs = validate(inc);
  if (errs.length) throw new Error(`invalid incident: ${errs.join("; ")}`);
  return inc;
}
const prune = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== ""));

export function validate(inc) {
  const e = [];
  if (inc.schema !== SCHEMA) e.push(`schema must be ${SCHEMA}`);
  if (!/^inc-[0-9a-f]{12}$/.test(inc.id || "")) e.push("id must be inc-<12 hex>");
  if (!SYSTEMS.includes(inc.source?.system)) e.push(`source.system ${inc.source?.system} unknown`);
  if (!KINDS.includes(inc.source?.kind)) e.push(`source.kind ${inc.source?.kind} unknown`);
  if (!inc.source?.id) e.push("source.id missing");
  if (!inc.title) e.push("title missing");
  if (inc.severity && !SEV.includes(inc.severity)) e.push(`severity ${inc.severity} unknown`);
  if (!inc.timestamps?.occurred || Number.isNaN(Date.parse(inc.timestamps.occurred))) e.push("timestamps.occurred must be ISO-8601");
  if (inc.test && !inc.test.name) e.push("test.name missing");
  if (inc.stack && !Array.isArray(inc.stack.frames)) e.push("stack.frames must be an array");
  if (inc.source?.kind === "test-failure" && !inc.test) e.push("a test-failure needs test");
  if (!Array.isArray(inc.evidence)) e.push("evidence must be an array");
  for (const v of inc.evidence || []) if (!v.sha256 || v.bytes == null) e.push(`evidence ${v.name} needs sha256 and bytes`);
  return e;
}

/** Text the Crash Atlas should read for this incident: the raw stack, else message + frames, else title + test. */
export function atlasText(inc) {
  if (inc.stack?.raw) return inc.stack.raw;
  const L = [];
  if (inc.stack?.message) L.push(inc.stack.message);
  for (const f of inc.stack?.frames || []) L.push(`${f.fn}${f.file ? `\n\t${f.file}:${f.line ?? 0}` : ""}`);
  if (!L.length) L.push(inc.title, inc.test ? `--- FAIL: ${inc.test.name}` : "");
  return L.join("\n");
}

/** Go panics carried as structured frames (error trackers) -> the text a Go runtime would have printed. */
export function goPanicText(message, frames, { goroutine = 1, state = "running" } = {}) {
  const L = [message.startsWith("panic:") || message.startsWith("fatal error:") ? message : `panic: ${message}`, "", `goroutine ${goroutine} [${state}]:`];
  // error trackers list frames outermost first; the Go runtime prints innermost first
  for (const f of [...frames].reverse()) { L.push(`${f.module ? f.module + "." : ""}${f.fn}(...)`); L.push(`\t${f.file || "?"}:${f.line ?? 0} +0x0`); }
  return L.join("\n");
}
