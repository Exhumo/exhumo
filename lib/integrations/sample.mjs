// SAMPLE DATA for the dashboard mock and the empty-store demo: a fictional team ("acme") over 28 days. Every
// record is generated here, deterministically, in the same shape the store holds; nothing is real except the
// public Crash Atlas families it names (grpc-go#6854, nats.go#1882, quic-go#4705) and their published facts.
import { makeIncident, incidentId } from "./incident.mjs";

const DAY = 86400e3;
function rng(seed) { let s = seed % 2147483647; if (s <= 0) s += 2147483646; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

// families: who, where, how often, how far up the proof ladder, and when it got there
const FAMS = [
  { id: "grpc-go#6854", known: true, title: "grpc-go #6854: panic: send on closed channel after GracefulStop", repo: "acme/edge-gateway", service: "edge-gateway", src: "sentry", rate: 0.9, start: 2, proven: 3.2,
    msg: "panic: send on closed channel", file: "google.golang.org/grpc@v1.60.0/server.go", fix: { scope: "upstream", version: "v1.60.1", ref: "grpc-go #6856", seeds: 101, failed: 0 }, seed: 138, hash: "860a2ea8aa97" },
  { id: "new:ledger-batcher", title: "panic: send on closed channel in batcher.(*Batcher).flush", repo: "acme/ledger-sync", service: "ledger-sync", src: "gitlab-ci", test: "ledger/batch.TestFlushOnClose", rate: 1.6, start: 0, explained: 6, proven: 11.5,
    msg: "panic: send on closed channel", file: "internal/batch/batcher.go", line: 142, seed: 17, hash: "3b9e0c41d2aa" },
  { id: "new:route-cache", title: "fatal error: concurrent map writes in routes.(*Cache).Put", repo: "acme/edge-gateway", service: "edge-gateway", src: "github-actions", test: "edge/routes.TestReloadUnderLoad", rate: 1.1, start: 4, explained: 4.6, proven: 6.1,
    msg: "fatal error: concurrent map writes", file: "routes/cache.go", line: 88, seed: 5, hash: "a07c55e91f30" },
  { id: "new:settle-deadlock", title: "TestSettleIdempotent timed out: all goroutines are asleep (deadlock)", repo: "acme/payments-api", service: "payments-api", src: "buildkite", test: "payments/settle.TestSettleIdempotent", rate: 0.8, start: 12, explained: 14.2,
    msg: "fatal error: all goroutines are asleep - deadlock!", file: "settle/lock.go", line: 51, seed: 29, hash: "5f12e8b07c9d" },
  { id: "nats.go#1882", known: true, title: "nats.go #1882: panic: send on closed channel at shutdown, with a concurrent Drain", repo: "acme/notifier", service: "notifier", src: "datadog", rate: 0.35, start: 15, proven: 15.4,
    msg: "panic: send on closed channel", file: "github.com/nats-io/nats.go@v1.37.0/nats.go", fix: { scope: "upstream", version: "v1.38.0", ref: "nats.go #1883", seeds: 60, failed: 0 }, seed: 1, hash: "67fc5407d141" },
  { id: "new:retry-nil", title: "panic: runtime error: invalid memory address or nil pointer dereference in retry.(*Backoff).Next", repo: "acme/notifier", service: "notifier", src: "sentry", rate: 0.5, start: 19,
    msg: "panic: runtime error: invalid memory address or nil pointer dereference", file: "retry/backoff.go", line: 63 },
  { id: "new:ws-hub", title: "TestHubBroadcast failed: got 9 messages, want 10", repo: "acme/notifier", service: "notifier", src: "circleci", test: "notifier/ws.TestHubBroadcast", rate: 0.9, start: 7, reproducedOnly: 9,
    msg: "hub_test.go:77: got 9 messages, want 10", file: "ws/hub.go", line: 120, seed: 44, hash: "c2d9a1f60b37" },
  { id: "new:checkout-trace", title: "checkout: 409 on retried POST /orders (duplicate reservation)", repo: "acme/payments-api", service: "payments-api", src: "otel", rate: 0.6, start: 18,
    msg: "duplicate reservation for order", file: "orders/reserve.go", line: 210 },
  { id: "quic-go#4705", known: true, title: "quic-go #4705: panic: close of closed channel in http3.Server", repo: "acme/edge-gateway", service: "edge-gateway", src: "jenkins", test: "edge/h3.TestShutdownDrain", rate: 0.7, start: 22, proven: 24.3,
    msg: "panic: close of closed channel", file: "github.com/quic-go/quic-go@v0.48.1/http3/server.go", fix: { scope: "upstream", version: "v0.48.2", ref: "quic-go #4706", seeds: 50, failed: 0 }, seed: 1, hash: "8fa3f07d3a86" },
];
const PD = [{ day: 3.1, title: "edge-gateway: 5xx rate above 2% (pod restarts)", service: "edge-gateway" }, { day: 15.3, title: "notifier: delivery lag > 5 min", service: "notifier" }, { day: 22.5, title: "payments-api: checkout error budget burn", service: "payments-api" }];

export function sampleRecords({ now = Date.parse("2026-12-02T16:00:00Z"), days = 28, seed = 6854 } = {}) {
  const R = rng(seed); const t0 = now - days * DAY; const out = [];
  const at = (d) => new Date(t0 + d * DAY).toISOString();
  for (const f of FAMS) {
    for (let d = f.start; d < days; d += 1) {
      const n = Math.floor(1.8 * f.rate * (0.4 + 1.2 * R()) * (f.proven && d > f.proven + 1 ? 0.12 : 1) + (R() < 0.25 ? 1 : 0)) - (R() < 0.35 ? 1 : 0);
      for (let k = 0; k < Math.max(0, n); k++) {
        const when = d + R() * 0.95; if (when > days) continue;
        const status = f.known ? "fixed-and-proven" : f.proven && when >= f.proven ? "fixed-and-proven" : f.explained && when >= f.explained ? "explained" : (f.seed && (f.known || f.explained || f.reproducedOnly) && when >= (f.reproducedOnly || f.start + 0.3)) ? "reproduced" : "pending";
        const isTest = f.test && !["sentry", "datadog", "otel"].includes(f.src);
        const sid = `${f.id}#${d}#${k}`;
        const commit = Math.floor(R() * 0xffffffff).toString(16).padStart(8, "0") + "c0ffee";
        const inc = makeIncident({
          id: incidentId(f.src, sid),
          source: { system: f.src, kind: isTest ? "test-failure" : f.src === "otel" ? "trace" : "error-event", id: sid, receivedAt: at(when) },
          title: isTest ? `${f.test.split(".").pop()} failed in ${f.test.split(".")[0]}: ${f.msg}` : f.title.replace(/^[\w.-]+ #\d+: /, ""), severity: "error",
          repo: { name: f.repo, url: `https://git.example.com/${f.repo}`, commit, branch: R() < 0.7 ? "main" : `feature/${["retry", "batch", "h3", "rates"][Math.floor(R() * 4)]}` },
          ...(isTest ? { test: { id: f.test.replace(/\.(?=Test)/, "/"), pkg: f.test.split(".")[0], name: f.test.split(".").pop(), failures: 1, runs: 1 } } : {}),
          stack: { lang: "go", message: f.msg, frames: [{ fn: f.title.split(" in ").pop() || "main", file: f.file, line: f.line || 1, inApp: true }], raw: f.msg },
          service: { name: f.service, environment: "production" },
          timestamps: { occurred: at(when) }, evidence: [], links: [{ label: `${f.src} event`, url: `https://${f.src}.example.com/acme/${sid.replace(/\W+/g, "-")}` }],
        });
        const lookup = { verdict: f.known ? "known family" : "new family", query: { msgClass: f.msg, frames: [f.title.split(" in ").pop()] }, family: f.known ? { id: f.id, title: f.title, score: 0.9, status: "fixed", replay: { seed: f.seed, hash: f.hash } } : null, related: [] };
        const job = { kind: f.known ? "replay-known" : isTest ? "flaky-hunt" : f.src === "otel" ? "trace-hunt" : "triage", command: f.known ? `exhumo gallery replay ${f.id.replace("#", "-")}` : isTest ? `exhumo flaky --seeds 1..24 -- go test -run '^${f.test.split(".").pop()}$' ./${f.test.split(".")[0].split("/").pop()}` : null };
        const rep = status !== "pending" ? { seed: f.seed, hash: f.hash, identical: true, reps: 2, command: job.command || `exhumo replay --seed ${f.seed}` } : null;
        const proof = { status, reproduced: rep, explained: (status === "explained" || (status === "fixed-and-proven" && !f.known)) ? { file: f.file, line: f.line } : null,
          fixed: status === "fixed-and-proven" ? (f.fix ? { ...f.fix, at: at(when + 0.003) } : { scope: "team", commit: "fix", seeds: 24, failed: 0, at: at(Math.max(f.proven, when)) }) : null };
        const sm = status === "pending" ? (job.kind === "triage" ? 0 : 6 + R() * 8) : f.known ? 0.6 : 8 + R() * 10 + (proof.explained ? 5 : 0);
        out.push({ incident: inc, lookup, job, result: { status: status === "pending" ? "planned" : "reproduced", proof, seedMinutes: +sm.toFixed(1), finished: at(Math.min(days, when + 0.02)) } });
      }
    }
  }
  PD.forEach((p, i) => {
    const inc = makeIncident({ id: incidentId("pagerduty", `PD${i}`), source: { system: "pagerduty", kind: "alert", id: `PD${i}`, receivedAt: at(p.day) }, title: p.title, severity: "critical", service: { name: p.service }, timestamps: { occurred: at(p.day) }, evidence: [], links: [{ label: `PagerDuty #${1400 + i}`, url: `https://acme.pagerduty.example/incidents/Q${i}ABC` }] });
    out.push({ incident: inc, lookup: { verdict: "new family", query: { msgClass: "", frames: [] }, related: [] }, job: { kind: "postmortem" }, result: { status: "done", proof: { status: "pending" }, seedMinutes: 0, finished: at(p.day) } });
  });
  return out;
}
