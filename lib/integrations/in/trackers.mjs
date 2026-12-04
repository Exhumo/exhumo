// Error trackers: Sentry (integration-platform webhooks), Datadog (Webhooks integration, payload template below),
// New Relic (Workflows webhook destination, payload template below). Each event becomes an error-event incident
// whose stack is rebuilt as the text the runtime would have printed, so the Crash Atlas can read it.
import { createHmac, timingSafeEqual } from "node:crypto";
import { makeIncident, evidence, iso, goPanicText } from "../incident.mjs";
import { stackFromOutput } from "./ci.mjs";

const tagMap = (tags) => Array.isArray(tags) ? Object.fromEntries(tags.map((t) => Array.isArray(t) ? t : [t.key, t.value])) : typeof tags === "string" ? Object.fromEntries(tags.split(",").map((t) => t.trim()).filter(Boolean).map((t) => [t.split(":")[0], t.split(":").slice(1).join(":")])) : (tags || {});
const hmacOk = (secret, body, sig) => {
  if (!secret || !sig) return false;
  const want = Buffer.from(createHmac("sha256", secret).update(body).digest("hex")); const got = Buffer.from(String(sig).trim());
  return want.length === got.length && timingSafeEqual(want, got);
};

// ------------------------------------------------------------------ Sentry
/** Sentry-Hook-Signature = HMAC-SHA256 hex digest of the raw request body, keyed with the integration's client secret. */
export const verifySentry = (secret, rawBody, headers) => hmacOk(secret, rawBody, headers["sentry-hook-signature"]);

function sentryStack(ev) {
  const ex = ev.exception?.values || [];
  const last = ex[ex.length - 1];                       // Sentry lists chained exceptions oldest first; the last is what was thrown
  const frames = (last?.stacktrace?.frames || []).map((f) => ({ fn: f.function || "?", file: f.abs_path || f.filename, line: f.lineno, module: f.module, inApp: f.in_app }));
  const platform = ev.platform || ev.contexts?.runtime?.name || "";
  const message = last ? (last.value || last.type || "") : (ev.message || ev.title || "");
  if (/^go/.test(platform)) {
    const isPanic = (last?.mechanism?.type === "panic") || /^(send on closed channel|close of closed channel|assignment to entry in nil map|runtime error:|all goroutines are asleep)/.test(message) || /panic/i.test(ev.title || "");
    const msg = isPanic && !/^(panic|fatal error): /.test(message) ? `panic: ${message}` : message;
    return { lang: "go", message: msg, frames, raw: frames.length ? goPanicText(msg, frames) : msg };
  }
  const lang = /python/.test(platform) ? "python" : /node|javascript/.test(platform) ? "node" : /java/.test(platform) ? "java" : platform || "unknown";
  const raw = [`${last?.type ? last.type + ": " : ""}${message}`, ...[...frames].reverse().map((f) => `    at ${f.fn} (${f.file || "?"}:${f.line ?? 0})`)].join("\n");
  return { lang, message: `${last?.type ? last.type + ": " : ""}${message}`, frames, raw };
}

/** resource = the Sentry-Hook-Resource header: event_alert | error | issue (others are ignored). */
export function fromSentry(body, { resource } = {}) {
  const p = typeof body === "string" ? JSON.parse(body) : body;
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  resource = resource || (p.data?.event ? "event_alert" : p.data?.error ? "error" : p.data?.issue ? "issue" : null);
  if (resource === "event_alert" || resource === "error") {
    const ev = p.data.event || p.data.error;
    const tags = tagMap(ev.tags);
    const stack = sentryStack(ev);
    const repoUrl = tags["repo"] || ev.contexts?.vcs?.url;
    return [makeIncident({
      source: { system: "sentry", kind: "error-event", id: `${ev.issue_id || ev.group_id || "?"}:${ev.event_id}`, url: ev.web_url || ev.url },
      title: ev.title || stack.message,
      severity: ({ fatal: "critical", error: "error", warning: "warning", info: "info" })[ev.level || tags.level] || "error",
      repo: { url: repoUrl, name: tags["repo"]?.replace(/^https?:\/\/[^/]+\//, ""), commit: tags["commit"] || ev.contexts?.vcs?.commit || (ev.release && /^[0-9a-f]{7,40}$/.test(ev.release.split("@").pop()) ? ev.release.split("@").pop() : undefined) },
      stack,
      service: { name: tags["service"], release: ev.release, environment: ev.environment || tags.environment, host: ev.server_name || tags.server_name },
      timestamps: { occurred: iso(ev.timestamp ?? ev.datetime) },
      evidence: [evidence("sentry-event", `sentry-${ev.event_id}.json`, raw)],
      links: [ev.web_url && { label: "Sentry event", url: ev.web_url }].filter(Boolean),
      tags: { ...(p.data.triggered_rule ? { rule: p.data.triggered_rule } : {}), ...(ev.issue_id ? { "sentry.issue": String(ev.issue_id) } : {}), ...(ev.modules ? Object.fromEntries(Object.entries(ev.modules).filter(([m]) => !/^(golang\.org\/x|github\.com\/getsentry)/.test(m)).slice(0, 8).map(([m, v]) => [`module:${m}`, v])) : {}), ...(ev.contexts?.runtime?.version ? { runtime: `${ev.contexts.runtime.name} ${ev.contexts.runtime.version}` } : {}) },
    })];
  }
  if (resource === "issue") {
    if (!/^(created|unresolved)$/.test(p.action)) return [];   // resolved / ignored / assigned / archived: not a new failure
    const is = p.data.issue; const md = is.metadata || {};
    const message = [md.type, md.value].filter(Boolean).join(": ") || is.title;
    return [makeIncident({
      source: { system: "sentry", kind: "error-event", id: `${is.id}:issue`, url: is.permalink || is.web_url },
      title: is.title, severity: is.level === "fatal" ? "critical" : "error",
      stack: { lang: is.platform || "unknown", message, frames: md.function ? [{ fn: md.function, file: md.filename }] : [], raw: `${message}${md.function ? `\n${md.function}(...)\n\t${md.filename || "?"}:0` : ""}` },
      timestamps: { occurred: iso(is.lastSeen || is.firstSeen), firstSeen: iso(is.firstSeen), lastSeen: iso(is.lastSeen) },
      count: is.count != null ? +is.count : undefined,
      evidence: [evidence("sentry-issue", `sentry-issue-${is.id}.json`, raw)],
      links: [is.permalink && { label: "Sentry issue", url: is.permalink }].filter(Boolean),
      tags: { "sentry.issue": String(is.id), note: "issue webhooks carry no stack: the job fetches the latest event (token scope event:read) or asks for one" },
    })];
  }
  return [];
}

// ------------------------------------------------------------------ Datadog
/** The custom payload to paste in Datadog > Integrations > Webhooks. $-variables are Datadog's own. */
export const DATADOG_TEMPLATE = {
  source: "datadog", id: "$ID", alert_id: "$ALERT_ID", title: "$EVENT_TITLE", msg: "$EVENT_MSG", date: "$DATE", last_updated: "$LAST_UPDATED",
  event_type: "$EVENT_TYPE", alert_transition: "$ALERT_TRANSITION", priority: "$PRIORITY", hostname: "$HOSTNAME", tags: "$TAGS", link: "$LINK", aggreg_key: "$AGGREG_KEY",
};
export function fromDatadog(body) {
  const p = typeof body === "string" ? JSON.parse(body) : body;
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  if (/^(Recovered|OK)$/i.test(p.alert_transition || "")) return [];
  const tags = tagMap(p.tags);
  const msg = String(p.msg || "").replace(/^%%%\s*|\s*%%%$/g, "").replace(/\\n/g, "\n");
  const goStack = stackFromOutput(msg.replace(/^```\n?|```$/gm, ""));
  const stack = goStack || (msg ? { lang: tags.language || "unknown", message: msg.split("\n").find((l) => l.trim()) || p.title, frames: [], raw: msg } : undefined);
  return [makeIncident({
    source: { system: "datadog", kind: "error-event", id: `${p.aggreg_key || p.alert_id || "?"}:${p.id}`, url: p.link },
    title: String(p.title || stack?.message || "Datadog alert").replace(/^\[(Triggered|Warn|Alert)[^\]]*\]\s*/i, ""),
    severity: /^P1|critical/i.test(p.priority || "") ? "critical" : /warn/i.test(p.alert_transition || "") ? "warning" : "error",
    repo: { url: tags["git.repository_url"], name: tags["git.repository_url"]?.replace(/^https?:\/\/[^/]+\//, ""), commit: tags["git.commit.sha"] },
    stack,
    service: { name: tags.service, environment: tags.env, release: tags.version, host: p.hostname },
    timestamps: { occurred: iso(p.date || p.last_updated) },
    evidence: [evidence("datadog-alert", `datadog-${p.id}.json`, raw)],
    links: [p.link && { label: "Datadog", url: p.link }].filter(Boolean),
    tags: { ...(p.alert_transition ? { transition: p.alert_transition } : {}), ...(tags.service ? { service: tags.service } : {}) },
  })];
}

// ------------------------------------------------------------------ New Relic
/** The payload template to paste in New Relic > Workflows > Webhook destination (Handlebars variables are New Relic's). */
export const NEWRELIC_TEMPLATE = `{
  "source": "newrelic",
  "issueId": {{json issueId}},
  "title": {{json annotations.title.[0]}},
  "description": {{json annotations.description.[0]}},
  "priority": {{json priority}},
  "state": {{json state}},
  "issueUrl": {{json issuePageUrl}},
  "createdAt": {{createdAt}},
  "updatedAt": {{updatedAt}},
  "entityNames": {{json entitiesData.names}},
  "tags": {{json accumulations.tag}}
}`;
export function fromNewRelic(body) {
  const p = typeof body === "string" ? JSON.parse(body) : body;
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  if (/^(CLOSED|RESOLVED)$/i.test(p.state || "")) return [];
  const desc = String(p.description || "");
  const goStack = stackFromOutput(desc);
  const t = p.tags || {}; const first = (k) => Array.isArray(t[k]) ? t[k][0] : t[k];
  return [makeIncident({
    source: { system: "newrelic", kind: "error-event", id: String(p.issueId), url: p.issueUrl },
    title: p.title || desc.split("\n")[0] || "New Relic issue",
    severity: ({ CRITICAL: "critical", HIGH: "error", MEDIUM: "warning", LOW: "info" })[p.priority] || "error",
    repo: { url: first("tags.git.repository_url") || first("git.repository_url"), commit: first("tags.commit") || first("commit") },
    stack: goStack || (desc ? { lang: "unknown", message: desc.split("\n")[0], frames: [], raw: desc } : undefined),
    service: { name: first("appName") || p.entityNames?.[0] || p.entityNames, environment: first("environment") },
    timestamps: { occurred: iso(p.createdAt) },
    evidence: [evidence("newrelic-issue", `newrelic-${p.issueId}.json`, raw)],
    links: [p.issueUrl && { label: "New Relic issue", url: p.issueUrl }].filter(Boolean),
  })];
}
