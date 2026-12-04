// One entry point for every input: detect what a file / payload is and normalize it to incidents.
import { fromJUnit, fromGoTestJson } from "./ci.mjs";
import { fromSentry, fromDatadog, fromNewRelic } from "./trackers.mjs";
import { fromOtel, fromPagerDuty, fromLog } from "./signals.mjs";

export const INPUTS = {
  junit: { label: "JUnit XML (GitLab CI, Jenkins, CircleCI, Buildkite, any runner)", parse: (t, o) => fromJUnit(t, o) },
  "go-test-json": { label: "go test -json", parse: (t, o) => fromGoTestJson(t, o) },
  sentry: { label: "Sentry webhook (event_alert, error, issue)", parse: (t, o) => fromSentry(t, o) },
  datadog: { label: "Datadog webhook (Exhumo payload template)", parse: (t) => fromDatadog(t) },
  newrelic: { label: "New Relic workflow webhook (Exhumo payload template)", parse: (t) => fromNewRelic(t) },
  otel: { label: "OpenTelemetry OTLP/JSON traces", parse: (t, o) => fromOtel(t, o) },
  pagerduty: { label: "PagerDuty webhook v3 (incident.triggered)", parse: (t) => fromPagerDuty(t) },
  log: { label: "plain log", parse: (t, o) => fromLog(t, o) },
};

/** Guess the format from content (and webhook headers when there are any). */
export function detect(text, headers = {}) {
  if (headers["sentry-hook-resource"]) return "sentry";
  if (headers["x-pagerduty-signature"] || /^pagerduty/i.test(headers["user-agent"] || "")) return "pagerduty";
  const t = text.trimStart();
  if (t.startsWith("<")) return /<testsuites?[\s>]/.test(t.slice(0, 4096)) ? "junit" : "log";
  if (t.startsWith("{")) {
    const first = t.split("\n", 1)[0];
    try { const e = JSON.parse(first); if (e.Action && ("Package" in e || "Test" in e)) return "go-test-json"; if (e.resourceSpans) return "otel"; } catch {}
    let j; try { j = JSON.parse(t); } catch { return "log"; }
    if (j.resourceSpans) return "otel";
    if (j.event?.event_type?.startsWith("incident.")) return "pagerduty";
    if (j.data && (j.data.event || j.data.error || j.data.issue) && (j.installation || j.actor || j.action)) return "sentry";
    if (j.source === "newrelic" || ("issueId" in j && "issueUrl" in j)) return "newrelic";
    if (j.source === "datadog" || ("alert_transition" in j && "aggreg_key" in j)) return "datadog";
  }
  return "log";
}

export function ingestText(text, { format, headers = {}, ...o } = {}) {
  const f = format || detect(text, headers);
  const inp = INPUTS[f];
  if (!inp) throw new Error(`unknown format ${f} (have: ${Object.keys(INPUTS).join(", ")})`);
  return { format: f, incidents: inp.parse(text, { resource: headers["sentry-hook-resource"], ...o }) };
}
