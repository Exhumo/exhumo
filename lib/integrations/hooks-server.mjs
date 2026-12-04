// exhumo hooks: a webhook receiver for error trackers, alerting and collectors. POST /hooks/<system>.
// - binds 127.0.0.1 by default (--host to change; put it behind your own TLS reverse proxy or tunnel to receive SaaS
//   webhooks: a hosted endpoint is not part of this prototype)
// - checks each sender's own signature (Sentry: HMAC of the body with the integration's client secret; PagerDuty:
//   v1= HMAC with the webhook's signing secret) or, for senders that only support static headers (Datadog, New
//   Relic, OTLP exporters, CI uploads), the X-Exhumo-Token shared secret; refuses unsigned deliveries
// - 5 MB body limit; answers 202 at once and processes after (senders retry slow endpoints)
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { verifySentry } from "./in/trackers.mjs";
import { verifyPagerDuty } from "./in/signals.mjs";
import { ingestText } from "./in/index.mjs";
import { processIncidents } from "./pipeline.mjs";

const SYSTEMS = new Set(["sentry", "pagerduty", "datadog", "newrelic", "otel", "junit", "go-test-json", "log"]);
const eq = (a, b) => { const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || "")); return x.length > 0 && x.length === y.length && timingSafeEqual(x, y); };

export function authorize(system, raw, headers, env = process.env) {
  if (system === "sentry") return env.SENTRY_CLIENT_SECRET ? verifySentry(env.SENTRY_CLIENT_SECRET, raw, headers) : false;
  if (system === "pagerduty") return env.PAGERDUTY_WEBHOOK_SECRET ? verifyPagerDuty(env.PAGERDUTY_WEBHOOK_SECRET, raw, headers) : false;
  return env.EXHUMO_HOOK_TOKEN ? eq(headers["x-exhumo-token"], env.EXHUMO_HOOK_TOKEN) : false;
}

export function createHooksServer({ root = process.cwd(), env = process.env, repro = false, onDone = () => {}, log = () => {} } = {}) {
  const server = createServer((req, res) => {
    const reply = (code, x) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(x)); };
    const m = req.url.match(/^\/hooks\/([\w-]+)\/?(\?.*)?$/);
    if (req.method === "GET" && req.url === "/healthz") return reply(200, { ok: true });
    if (!m || !SYSTEMS.has(m[1])) return reply(404, { error: "POST /hooks/<sentry|pagerduty|datadog|newrelic|otel|junit|go-test-json|log>" });
    if (req.method !== "POST") return reply(405, { error: "POST only" });
    const chunks = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > 5e6) { reply(413, { error: "body over 5 MB" }); req.destroy(); } else chunks.push(c); });
    req.on("end", async () => {
      if (res.writableEnded) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!authorize(m[1], raw, req.headers, env)) return reply(401, { error: "signature or X-Exhumo-Token missing or wrong" });
      let parsed;
      try { parsed = ingestText(raw, { format: m[1] === "otel" ? "otel" : m[1], headers: req.headers, name: `${m[1]}-webhook.json` }); } catch (e) { return reply(400, { error: e.message }); }
      reply(202, { accepted: parsed.incidents.map((i) => i.id) });
      try { const out = await processIncidents(parsed.incidents, { root, repro, log }); onDone(out); } catch (e) { log(`processing failed: ${e.message}`); onDone(null, e); }
    });
  });
  return { server, listen: (port = 0, host = "127.0.0.1") => new Promise((ok) => server.listen(port, host, () => ok(server.address().port))), close: () => new Promise((ok) => server.close(ok)) };
}
