// Tracing (OpenTelemetry OTLP/JSON), alerting (PagerDuty webhooks v3) and plain logs.
import { createHmac, timingSafeEqual } from "node:crypto";
import { makeIncident, evidence, iso } from "../incident.mjs";
import { stackFromOutput } from "./ci.mjs";

// ------------------------------------------------------------------ OpenTelemetry
const attrVal = (v) => v == null ? undefined : v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? (v.arrayValue ? v.arrayValue.values?.map(attrVal) : undefined);
const attrs = (a) => Object.fromEntries((a || []).map((x) => [x.key, attrVal(x.value)]));

/** OTLP/JSON spans (an export or a collector file exporter's line) -> flat spans. */
export function otlpSpans(doc) {
  const out = [];
  for (const rs of doc.resourceSpans || []) {
    const ra = attrs(rs.resource?.attributes);
    for (const ss of rs.scopeSpans || rs.instrumentationLibrarySpans || []) for (const s of ss.spans || []) {
      out.push({ service: ra["service.name"], version: ra["service.version"], res: ra, traceId: s.traceId, spanId: s.spanId, parent: s.parentSpanId || "", name: s.name,
        t0: s.startTimeUnixNano, t1: s.endTimeUnixNano, status: s.status?.code === 2 || s.status?.code === "STATUS_CODE_ERROR" ? "error" : "ok", statusMsg: s.status?.message || "", attrs: attrs(s.attributes),
        events: (s.events || []).map((e) => ({ name: e.name, t: e.timeUnixNano, attrs: attrs(e.attributes) })) });
    }
  }
  return out;
}

/** One incident per trace that holds an error span. The whole export is the evidence: its root spans are the
 *  workload a trace-guided hunt replays (arrival times, payload keys), as in the prior trace-guided search work. */
export function fromOtel(body, { name = "traces.json" } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const docs = typeof body === "string" ? body.trim().split(/\n(?=\{)/).map((l) => JSON.parse(l)) : [body];
  const spans = docs.flatMap(otlpSpans);
  const byTrace = new Map(); for (const s of spans) { if (!byTrace.has(s.traceId)) byTrace.set(s.traceId, []); byTrace.get(s.traceId).push(s); }
  const ev = evidence("otlp-traces", name, raw);
  const roots = spans.filter((s) => !s.parent);
  const out = [];
  for (const [tid, tr] of byTrace) {
    const errs = tr.filter((s) => s.status === "error");
    if (!errs.length) continue;
    const exc = errs.flatMap((s) => s.events.filter((e) => e.name === "exception").map((e) => ({ s, e })))[0];
    const deepest = errs.sort((a, b) => Number(BigInt(b.t0 || 0) - BigInt(a.t0 || 0)))[0];
    const st = exc?.e.attrs["exception.stacktrace"];
    const message = exc ? [exc.e.attrs["exception.type"], exc.e.attrs["exception.message"]].filter(Boolean).join(": ") : deepest.statusMsg || `${deepest.name} failed`;
    const stack = st ? (stackFromOutput(st) || { lang: deepest.res["telemetry.sdk.language"] || "unknown", message, frames: [], raw: `${message}\n${st}` }) : { lang: deepest.res["telemetry.sdk.language"] || "unknown", message, frames: [], raw: message };
    const svc = (exc?.s || deepest).service;
    const ra = (exc?.s || deepest).res;
    out.push(makeIncident({
      source: { system: "otel", kind: "trace", id: `${tid}` },
      title: `${svc || "service"}: ${message}`.slice(0, 200),
      severity: "error",
      repo: { url: ra["vcs.repository.url.full"] || ra["vcs.repository_url"], commit: ra["vcs.ref.head.revision"] || ra["vcs.revision"] },
      stack,
      service: { name: svc, release: (exc?.s || deepest).version, environment: ra["deployment.environment.name"] || ra["deployment.environment"], host: ra["host.name"] },
      timestamps: { occurred: iso(deepest.t1 || deepest.t0), firstSeen: iso(tr.reduce((m, s) => (BigInt(s.t0) < BigInt(m) ? s.t0 : m), tr[0].t0)) },
      evidence: [ev],
      tags: { traceId: tid, spans: String(tr.length), errorSpans: String(errs.length), workloadRoots: String(roots.length), services: [...new Set(tr.map((s) => s.service))].join(",") },
    }));
  }
  return out;
}

// ------------------------------------------------------------------ PagerDuty (webhooks v3)
/** X-PagerDuty-Signature: one or more "v1=<hex HMAC-SHA256 of the raw body>" separated by commas (secret rotation). */
export function verifyPagerDuty(secret, rawBody, headers) {
  if (!secret) return false;
  const want = Buffer.from("v1=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  return String(headers["x-pagerduty-signature"] || "").split(",").map((s) => Buffer.from(s.trim())).some((g) => g.length === want.length && timingSafeEqual(g, want));
}
export function fromPagerDuty(body) {
  const p = typeof body === "string" ? JSON.parse(body) : body;
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const e = p.event || p;
  if (!/^incident\.(triggered|reopened|escalated|priority_updated)$/.test(e.event_type || "")) return [];
  const d = e.data || {};
  return [makeIncident({
    source: { system: "pagerduty", kind: "alert", id: `${d.id}`, url: d.html_url },
    title: d.title || `PagerDuty incident #${d.number}`,
    severity: d.urgency === "high" ? "critical" : "warning",
    service: { name: d.service?.summary },
    timestamps: { occurred: iso(e.occurred_at || d.created_at), firstSeen: iso(d.created_at) },
    evidence: [evidence("pagerduty-webhook", `pagerduty-${d.id}.json`, raw)],
    links: [d.html_url && { label: `PagerDuty #${d.number ?? d.id}`, url: d.html_url }].filter(Boolean),
    tags: { "pagerduty.incident": String(d.id), ...(d.number ? { number: String(d.number) } : {}), ...(d.priority?.summary ? { priority: d.priority.summary } : {}), ...(d.service?.id ? { "pagerduty.service": d.service.id } : {}) },
  })];
}

// ------------------------------------------------------------------ plain logs
/** A log file (container logs, journald export, CI console): every distinct crash in it becomes an incident. */
export function fromLog(text, { name = "log.txt", repo, service } = {}) {
  const out = []; const seen = new Set();
  const blocks = [];
  // Go panics / fatal errors / race reports: from the first line to the end of the goroutine dump
  const L = text.split("\n");
  for (let i = 0; i < L.length; i++) {
    const k = L[i].search(/(panic: |fatal error: |WARNING: DATA RACE)/);
    if (k < 0) continue;
    const b = [L[i].slice(k)];
    let j = i + 1;
    for (; j < L.length; j++) {
      const l = L[j];
      if (l === "" ) { if (/^(goroutine \d+|\[signal|created by|\t|\S+\(.*\)$)/.test(L[j + 1] || "")) { b.push(l); continue; } break; }
      if (/^(goroutine \d+ \[|\t|created by |\[signal |\S+\(.*\)$|\S+\.\S+\(\.\.\.\)$|exit status |Previous |Write at|Read at|==================)/.test(l)) { b.push(l); continue; }
      break;
    }
    blocks.push(b.join("\n")); i = j - 1;
  }
  for (const m of text.matchAll(/^(Traceback \(most recent call last\):\n(?:[ \t].*\n)+\S.*)$/gm)) blocks.push(m[1]);
  for (const m of text.matchAll(/^((?:Exception in thread "[^"]+" )?[\w.$]+(?:Exception|Error)(?::.*)?\n(?:\s+at .*\n?)+)/gm)) blocks.push(m[1]);
  for (const b of blocks) {
    const st = stackFromOutput(b) || { lang: /^Traceback/.test(b) ? "python" : /\bat .*\.java:/.test(b) ? "java" : /\bat .*\.(m?js|ts):/.test(b) ? "node" : "unknown", message: (/^Traceback/.test(b) ? b.trim().split("\n").pop() : b.split("\n")[0]).trim(), frames: [], raw: b };
    const key = st.message + "\n" + (st.frames.slice(0, 3).map((f) => f.fn).join("|"));
    if (seen.has(key)) continue; seen.add(key);
    const ts = (text.slice(0, text.indexOf(b)).match(/(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)(?![\s\S]*\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2})/) || [])[1];
    out.push(makeIncident({
      source: { system: "log", kind: "log", id: `${name}:${key}` },
      title: st.message.slice(0, 200), severity: "error", repo, service, stack: st,
      timestamps: { occurred: iso(ts) || undefined },
      evidence: [evidence("log", name, text)],
    }));
  }
  return out;
}
