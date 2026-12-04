// Machine-readable PR/issue comments: every comment exhumo's CI writes keeps its human markdown and carries one hidden
// HTML comment with a JSON document (schemas/v1/comment-data.schema.json) that agents and bots can parse:
//   <!-- exhumo-data:v1 {"schema":"exhumo-comment/1",...} -->
// '<', '>' and '&' are \u-escaped (they only occur inside JSON strings), so the JSON can never end the HTML comment.
export const DATA_RE = /<!-- exhumo-data:v1 (\{[\s\S]*?\}) -->/g;
const esc = (s) => s.replace(/[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function encodeCommentData(obj) { return `<!-- exhumo-data:v1 ${esc(JSON.stringify(obj))} -->`; }

/** every exhumo data block in a comment body (markdown), parsed; malformed blocks are skipped */
export function parseCommentData(md) {
  const out = [];
  for (const m of String(md).matchAll(DATA_RE)) { try { const j = JSON.parse(m[1]); if (j && j.schema === "exhumo-comment/1") out.push(j); } catch {} }
  return out;
}

/** the data block of an `exhumo flaky` report (summary.md, posted by action/action.yml) */
export function flakyCommentData(rep, { version, env = process.env } = {}) {
  const ci = env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? { repo: env.GITHUB_REPOSITORY, sha: env.GITHUB_SHA || "", runId: env.GITHUB_RUN_ID, artifact: env.EXHUMO_ARTIFACT || "" } : null;
  const uri = ci?.artifact ? `exhumo://gh/${ci.repo}/runs/${ci.runId}/${ci.artifact}` : null;
  const rows = [...(rep.flaky || []), ...(rep.broken || [])];
  return {
    schema: "exhumo-comment/1", kind: "repro", tool: { name: "exhumo", version: version || null, unkernel: null, clock: rep.clock || null },
    ci: ci || {}, bundle: { id: null, uri: uri || "", fetch: uri ? `exhumo report ${uri} --format agent` : "exhumo report <downloaded artifact dir> --format agent", download: ci?.artifact ? `gh run download ${ci.runId} -R ${ci.repo} -n ${ci.artifact}` : "" },
    tests: rows.map((t) => ({ pkg: t.pkg, test: t.test, verdict: "reproduced", seed: t.failSeeds[0] ?? null, fingerprint: t.hash || null, imageSha256: null, params: null, args: rep.testArgs || [],
      // the artifact holds the image at build/<name>.cpio.gz: the replay command, run from the artifact's root
      replay: t.replay ? t.replay.replace(/ replay (\S+)/, (m, p) => ` replay ${p.split("/").slice(-2).join("/")}`) : null,
      rootCause: null, failSeeds: t.failSeeds.length, runs: t.runs, pLuck: null, same: null, fresh: null })),
    untrusted: ["tests[].test"],
  };
}
