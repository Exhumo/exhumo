// `exhumo init --agents` (agent instruction files, only on request) and `exhumo report` (re-render a saved result or a
// CI proof bundle, local or by exhumo:// reference). See docs/agents.md.
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve, dirname, basename, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentReport, renderSections, bundleSections, checkBundle } from "./agent.mjs";

const CMD = process.env.EXHUMO_CMD || (process.env.npm_command === "exec" ? "npx exhumo" : "exhumo");
const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const relp = (p) => { const r = relative(process.cwd(), p); return r && !r.startsWith("..") && !isAbsolute(r) ? r : p; };

// ---------------------------------------------------------------- init --agents
export const BLOCK_VERSION = 1;
const BEGIN = (v = BLOCK_VERSION) => `<!-- exhumo:agents v${v} begin (managed by \`exhumo init --agents\`; edits inside are replaced) -->`;
const END = "<!-- exhumo:agents end -->";
const BLOCK_RE = /<!-- exhumo:agents v\d+ begin[^>]*-->[\s\S]*?<!-- exhumo:agents end -->\n?/;
export const TEMPLATE = fileURLToPath(new URL("../agents/exhumo-agents.md", import.meta.url));
export const MCP_SERVER = { command: "npx", args: ["exhumo", "mcp"] };
// the file `init --agents` writes: AGENTS.md (the vendor-neutral convention), or the one --file names
export const DEFAULT_FILE = "AGENTS.md";
const MCP_FILES = [
  { file: ".mcp.json", key: "mcpServers", entry: MCP_SERVER },
  { file: ".vscode/mcp.json", key: "servers", entry: { type: "stdio", ...MCP_SERVER } },
];

/** --file: a relative path inside the repository (no absolute path, no "..") */
export function agentsFile(name, root) {
  const f = String(name ?? "").trim();
  if (!f || isAbsolute(f) || f.split(/[\\/]/).includes("..")) throw new Error(`--file: expected a file name or a relative path inside the repository, got ${JSON.stringify(name)}`);
  const r = relative(root, resolve(root, f));
  if (!r || r.startsWith("..") || isAbsolute(r)) throw new Error(`--file: ${f} is outside ${root}`);
  return r.split("\\").join("/");
}

export function agentsBlock() { return `${BEGIN()}\n${readFileSync(TEMPLATE, "utf8").replace(/\n+$/, "")}\n${END}\n`; }

/** the new content of an instruction file: the managed block replaced in place, or appended; null if unchanged */
export function upsertBlock(old, block, header = "") {
  if (old === null || old === undefined) return header + block;
  if (BLOCK_RE.test(old)) { const nw = old.replace(BLOCK_RE, block); return nw === old ? null : nw; }
  return old.replace(/\n*$/, old.trim() ? "\n\n" : "") + block;
}
export function upsertMcp(old, key, entry) {
  let j = {};
  if (old !== null && old !== undefined && old.trim()) { try { j = JSON.parse(old); } catch { return { skip: "not plain JSON (comments?): add the exhumo server by hand" }; } }
  if (typeof j !== "object" || Array.isArray(j) || j === null) return { skip: "not a JSON object" };
  const cur = j[key]?.exhumo;
  if (cur && JSON.stringify(cur) === JSON.stringify(entry)) return { content: null };
  if (cur) return { skip: `already has a different "${key}.exhumo" entry: left as is` };
  j[key] = { ...(j[key] || {}), exhumo: entry };
  return { content: JSON.stringify(j, null, 2) + "\n" };
}

export async function cmdInit({ opt: o, pos }) {
  if (!o.agents) return { code: 64, result: { ok: false, error: "init: pass --agents (writes the agent instruction block into AGENTS.md, or --file <name>) and optionally --mcp" }, text: "exhumo init: nothing to do. Pass --agents to write the agent instruction block into AGENTS.md (--file <name> for another file), and --mcp to add the MCP server config." };
  if (o.only !== undefined) throw new Error("init: --only was removed; init --agents writes AGENTS.md, or the file --file <name> names (run it once per file)");
  const root = resolve(pos[0] || o.dir || ".");
  const target = agentsFile(o.file === undefined || o.file === true ? DEFAULT_FILE : o.file, root);
  const block = agentsBlock(); const files = [];
  const put = (rel, content, action) => { const f = join(root, rel); if (!o["dry-run"]) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, content); } files.push({ file: rel, action: o["dry-run"] ? `would be ${action}` : action }); };
  {
    const f = join(root, target); const old = existsSync(f) ? readFileSync(f, "utf8") : null;
    const nw = upsertBlock(old, block);
    if (nw === null) files.push({ file: target, action: "unchanged" }); else put(target, nw, old === null ? "created" : "updated");
  }
  if (o.mcp) for (const m of MCP_FILES) {
    const f = join(root, m.file); const old = existsSync(f) ? readFileSync(f, "utf8") : null;
    const r = upsertMcp(old, m.key, m.entry);
    if (r.skip) files.push({ file: m.file, action: `skipped: ${r.skip}` }); else if (r.content === null) files.push({ file: m.file, action: "unchanged" }); else put(m.file, r.content, old === null ? "created" : "updated");
  }
  const text = [...files.map((x) => `${x.action.padEnd(10)} ${x.file}`), "", `MCP server config (any MCP client): ${JSON.stringify({ mcpServers: { exhumo: MCP_SERVER } })}`].join("\n");
  return { code: 0, result: { root, blockVersion: BLOCK_VERSION, files, mcp: { mcpServers: { exhumo: MCP_SERVER } } }, text };
}

// ---------------------------------------------------------------- exhumo:// references
// exhumo://gh/OWNER/REPO/runs/RUN_ID/ARTIFACT[?test=PKG/TEST]  ->  a proof bundle uploaded by the CI action
const URI = /^exhumo:\/\/gh\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/runs\/(\d{1,20})\/([A-Za-z0-9_.-]{1,100})(?:\?test=([\w.\/-]{1,300}))?$/;
export function parseUri(u) {
  const m = URI.exec(String(u)); if (!m) return null;
  const [, owner, repo, runId, artifact, test] = m;
  if ([owner, repo, artifact].some((x) => x.startsWith(".") || x.startsWith("-"))) return null;
  return { owner, repo, runId, artifact, test: test || null, uri: u, download: `gh run download ${runId} -R ${owner}/${repo} -n ${artifact} -D .exhumo/bundles/${owner}-${repo}-${runId}-${artifact}` };
}
export const bundleUri = ({ repo, runId, artifact }, test) => `exhumo://gh/${repo}/runs/${runId}/${artifact}${test ? `?test=${test}` : ""}`;

function fetchBundle(ref, o) {
  const dir = resolve(o.out || join(".exhumo", "bundles", `${ref.owner}-${ref.repo}-${ref.runId}-${ref.artifact}`));
  if (!existsSync(join(dir, "manifest.json"))) {
    mkdirSync(dir, { recursive: true });
    const r = spawnSync(process.env.EXHUMO_GH || "gh", ["run", "download", ref.runId, "-R", `${ref.owner}/${ref.repo}`, "-n", ref.artifact, "-D", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (r.error || r.status) throw new Error(`could not download ${ref.uri} (${r.error ? r.error.message : (r.stderr || "").trim().split("\n").slice(-1)[0]}). Download it yourself, then run exhumo report on the directory: ${ref.download}`);
  }
  return dir;
}

// ---------------------------------------------------------------- report: saved result -> document (+ agent context)
function docFor(path, o) {
  const st = existsSync(path) ? statSync(path) : null;
  if (!st) throw new Error(`${path}: no such file or directory`);
  const dir = st.isDirectory() ? path : dirname(path), name = st.isDirectory() ? null : basename(path);
  const has = (f) => (!name || name === f) && existsSync(join(dir, f));
  if (has("manifest.json")) { const m = readJson(join(dir, "manifest.json")); return { kind: "bundle", dir, m }; }
  if (has("flaky.json")) {
    // a downloaded CI artifact: flaky.json names the runner's paths; rebase them onto this directory
    let txt = readFileSync(join(dir, "flaky.json"), "utf8"); const j = JSON.parse(txt);
    const r0 = (j.packages || []).find((p) => p.results)?.results;
    if (r0 && !existsSync(r0)) { const orig = dirname(dirname(r0)); if (orig.length > 1) txt = txt.split(orig).join(dir); }
    return { doc: { command: "flaky", ...JSON.parse(txt) }, ctx: {} };
  }
  if (has("verify.json")) { const v = readJson(join(dir, "verify.json")); return { doc: { command: "verify-fix", ...v, exitCode: v.verdict === "fixed" ? 0 : v.verdict === "not-fixed" ? 1 : 2 }, ctx: { pos: [v.buggyInitrd, v.fixedInitrd], rest: v.args || [], opt: { from: v.from || undefined } } }; }
  if (has("report.json")) {
    const r = readJson(join(dir, "report.json")); const src = readJson(join(dir, "source.json")) || {};
    const run = r.run || {};
    return { doc: { command: "explain", ok: true, ...r }, ctx: { opt: { from: src.from || undefined }, pos: [src.initrd || run.initrd].filter(Boolean), rest: src.args || run.args || [], params: src.params || run.params } };
  }
  if (has("summary.json")) return { doc: { command: "hunt", ...readJson(join(dir, "summary.json")), exitCode: (readJson(join(dir, "summary.json")).matched ? 1 : 0) }, ctx: {} };
  if (has("replay.jsonl")) {
    const rs = readFileSync(join(dir, "replay.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); const r = rs[0]; const run = readJson(join(dir, "run.json")) || {};
    return { doc: { command: "replay", seed: r.seed, status: r.status, match: r.match, hash: r.hash, reps: rs.length, repsIdentical: rs.every((x) => x.hash === r.hash), tests: r.tests, sig: r.sig, exit: r.exit, outputFile: r.output, clock: r.clock, params: run.params, args: run.args, exitCode: r.status === "ok" ? 0 : 1 }, ctx: { pos: [run.initrd].filter(Boolean) } };
  }
  throw new Error(`${path}: not an exhumo result (expected flaky.json, summary.json, replay.jsonl, report.json, verify.json or a proof bundle manifest.json)`);
}

export async function cmdReport({ pos, opt: o }) {
  const ref = pos[0];
  if (!ref) throw new Error("report needs a result directory, a proof bundle directory or an exhumo:// reference");
  let path = ref, uri = null;
  if (ref.startsWith("exhumo://")) { uri = parseUri(ref); if (!uri) throw new Error(`not a valid exhumo:// reference: ${ref} (expected exhumo://gh/OWNER/REPO/runs/RUN_ID/ARTIFACT[?test=PKG/TEST])`); path = fetchBundle(uri, o); }
  const d = docFor(resolve(path), o);
  if (d.kind === "bundle") {
    const bad = checkBundle(d.dir, d.m);
    const doc = { command: "report", source: uri ? uri.uri : d.dir, bundleDir: d.dir, bundleId: d.m.bundleId || null, test: uri?.test || o.test || null, tampered: bad, manifest: d.m };
    return { code: bad.length ? 2 : 0, result: doc, text: agentReport("report", { ...doc, exitCode: bad.length ? 2 : 0 }) };
  }
  const doc = { ...d.doc }; const code = doc.exitCode ?? 0;
  return { code: 0, result: { ...doc, exitCode: code, _agentCtx: d.ctx }, text: agentReport(doc.command, { ...doc, exitCode: code }, d.ctx) };
}
