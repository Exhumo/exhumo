// End-to-end: runs test/demo.mjs (real engine replay of grpc-go #6854 from the gallery image, ~10 s) and checks
// every hand-off. Skips when the Exhumo package or its gallery image is not here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PRODUCT } from "../../lib/integrations/product.mjs";

const here = PRODUCT && existsSync(join(PRODUCT, "gallery", "grpc6854-buggy.cpio.gz"));
test("Sentry webhook -> atlas -> replay -> Slack + Jira + PagerDuty dry runs -> dashboard", { skip: !here && "Exhumo package or gallery image not found", timeout: 240e3 }, async () => {
  const { demo } = await import("./demo.mjs");
  const { rep, pm, slack, jira, note, dash } = demo;
  assert.equal(rep.lookup.family.id, "grpc-go#6854");
  assert.equal(rep.job.command, "exhumo gallery replay grpc-go-6854 --reps 2");
  assert.equal(rep.result.status, "reproduced");
  assert.equal(rep.result.proof.reproduced.hash, "860a2ea8aa97"); assert.equal(rep.result.proof.reproduced.expected, "860a2ea8aa97"); assert.equal(rep.result.proof.reproduced.reps, 2);
  assert.equal(rep.result.proof.status, "fixed-and-proven"); assert.equal(rep.result.proof.fixed.version, "v1.60.1");
  assert.equal(pm.job.kind, "postmortem"); assert.equal(pm.job.related.length, 1); assert.equal(pm.job.related[0].family, "grpc-go#6854");
  for (const n of [slack, jira, note]) assert.equal(n.dryRun, true);
  assert.equal(slack.request.url, "${SLACK_WEBHOOK_URL}"); assert.match(JSON.stringify(slack.request.body), /860a2ea8aa97/);
  assert.equal(jira.request.body.fields.project.key, "EDGE");
  assert.equal(note.request.url, "https://api.pagerduty.com/incidents/Q2ABCDEF0GHIJK/notes"); assert.match(note.request.body.note.content, /grpc-go#6854/);
  const e = dash.feed.find((x) => x.id === rep.incident.id);
  assert.equal(e.status, "fixed-and-proven"); assert.equal(dash.kpis.fixedProven, 1); assert.equal(dash.kpis.alerts, 1);
});
