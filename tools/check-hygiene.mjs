#!/usr/bin/env node
// check-hygiene.mjs: what must not be in anything we would publish (the repository snapshot, the npm package, a
// release tarball): mentions of how the code was written, the project's former name, local paths, personal emails,
// secrets and the licence signing key, and the names of embargoed (team atlas) bugs. Runs in `npm test` on the
// repository, and in tools/release.sh on the packed tarball.
//
//   node tools/check-hygiene.mjs [--json] [--tarball FILE.tgz]... [--dir DIR]... [--no-history]
//     no target: the repository (tracked and untracked, not ignored files) and its git history (report only: commit
//     messages, identities, and secrets in old blobs; changing history is a decision, not a test)
//   exit 1 on a finding in a target; history findings are printed, never fatal
//
// Rules (each finding names the rule, the file and the line):
//   ai        names of assistants and model vendors, "AI", "LLM(s)" in prose. Exempt, and counted in the report:
//             the llms.txt file names (a web convention), URLs (third-party names in links)
//   oldname   the former project name, except in CHANGELOG.md (the rename history) and the word for the bug class
//   path      /root/, /home/<name>, /Users/<name> (third-party quotes exempt by file, listed below)
//   email     any address but the project's noreply one and reserved example domains (vendored notices exempt)
//   secret    private key blocks, token formats, the bytes of the licence signing key ($EXHUMO_SIGNING_KEY, default
//             ~/.exhumo-signing/license-ed25519.pem; read locally, never printed)
//   embargo   the team atlas's non-public families ($EXHUMO_TEAM_ATLAS, default ~/.exhumo/atlas-team): ids, titles,
//             modules and repository names, plus $EXHUMO_EMBARGO_NAMES (a file, one name per line); skipped (and
//             said so) when neither exists. The names are read at check time: they are never written here.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { createHash, createPrivateKey } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { join, relative, sep, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { readTgz, readTar } from "../engine/tar.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SELF = "tools/check-hygiene.mjs";
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** vendor and assistant names (also used by test/agent.mjs for the instruction block) */
export const VENDORS = /\b(claude|anthropic|openai|chat-?gpt|gpt-\d[\w.]*|gemini|copilot|codex|windsurf|aider|opencode|cursor ai|mistral ai|deepseek|hunyuan)\b/i;
const AI_WORDS = /\b(?:AI|A\.I\.|LLMs?|LLM-\w+)\b/; // case-sensitive: "ai" and "llms" are also identifiers
const AI_PHRASES = /\b(?:artificial intelligence|large language models?|language models?|co-authored-by|generated (?:with|by) (?:an? )?(?:assistant|model|bot))\b/i;
const aiHit = (l) => VENDORS.test(l) || AI_WORDS.test(l) || AI_PHRASES.test(l);
// exemptions of the ai rule: [label, regex]; each match is removed from the line before the rule runs, and counted
export const AI_EXEMPT = [
  ["llms.txt file names (web convention)", /\bllms(?:-full)?(?:\*)?\.txt\b|\bgen-llms\.mjs\b|\bllms-full\b(?= regenerated)/g],
  ["URLs (third-party names in links)", /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`)<>\]]+/gi],
];
const OLDNAME = new RegExp("hei" + "sen(?!bugs?\\b)", "i"); // split so this file does not match itself
const PATH = /(?:^|[^\w.~-])(\/root\/|\/home\/(?!user\b|me\b|runner\b)[a-z_][\w-]*|\/Users\/(?!me\b)[A-Za-z][\w-]*)/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const OK_EMAIL = /^(160170365\+Cyberwael@users\.noreply\.github\.com|git@github\.com|git@gitlab\.com|git@git\.example\.com|[^@]+@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|example|test|invalid|localhost)|toolchain@v[\d.]+-go[\d.]+\.\w+)$/i;
const SECRETS = [
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{20,})\b/],
  ["GitLab token", /\bglpat-[\w-]{20,}\b/],
  ["Slack token", /\bxox[abpr]-[\w-]{10,}\b/],
  ["AWS key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["API key (sk-)", /\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
];
// documented fakes in tests (they exercise the redaction), by exact text
const FAKE_SECRETS = new Set(["ghp_0123456789abcdefghijABCDEFGHIJ", "gho_RECORDEDEXAMPLEnotarealtoken000000000"]);
// embargo names that are also plain technical words (a family's repository name like this one names no bug)
const GENERIC_TERMS = new Set(["websocket"]);
// upstream's vendored package: third-party code and notices (its emails, paths and words are upstream's, not ours)
// (also its web SDK and notices copied next to the kernel in a share viewer bundle: <bundle>/viewer/unkernel/)
const UPSTREAM = /^(?:package\/)?(?:node_modules\/unkernel\/|engine\/upstream\/[^!]+\.tgz!\/)|(?:^|\/)viewer\/unkernel\//;
// files exempt from a rule, with the reason (paths relative to the target)
const FILE_EXEMPT = {
  oldname: [[/^CHANGELOG\.md$/, "the rename history"]],
  path: [[/^test\/fixtures\/atlas-search\/issues-sample\.jsonl$/, "quotes of public GitHub issues (third-party stack traces)"],
    [/^test\/ui\.mjs$/, "synthetic home paths that the path-redaction test removes"], [UPSTREAM, "upstream unkernel package"]],
  email: [[/^assets\/nolibc\//, "nolibc's copyright headers (vendored, LGPL-2.1 OR MIT notices must stay)"],
    [UPSTREAM, "upstream unkernel package (its author's MIT/GPL notices)"]],
};
// a path is tried as given and as the innermost path of a nested archive ("x.tgz!/package/a/b" -> "a/b")
const forms = (rel) => { const inner = rel.split("!/").pop(); return [rel, rel.replace(/^package\//, ""), inner, inner.replace(/^package\//, "")]; };
const exemptFile = (rule, rel) => (FILE_EXEMPT[rule] || []).find(([re]) => forms(rel).some((f) => re.test(f)))?.[1] || null;

function signingKeyNeedles() {
  const f = process.env.EXHUMO_SIGNING_KEY || join(homedir(), ".exhumo-signing", "license-ed25519.pem");
  if (!existsSync(f)) return { file: null, needles: [] };
  try {
    const pem = readFileSync(f, "utf8"), body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    const der = createPrivateKey(pem).export({ type: "pkcs8", format: "der" });
    const seed = der.subarray(der.length - 32); // ed25519 PKCS#8: the 32-byte seed ends the structure
    return { file: f, needles: [body, seed.toString("base64"), seed.toString("hex"), Buffer.from(seed).toString("base64url")].filter((x) => x.length >= 32) };
  } catch { return { file: f, needles: [] }; }
}

function embargoNames() {
  const dirs = [process.env.EXHUMO_TEAM_ATLAS, join(homedir(), ".exhumo", "atlas-team")].filter(Boolean);
  const names = new Set(); const from = [];
  for (const d of dirs) {
    const f = join(d, "families.jsonl"); if (!existsSync(f)) continue; from.push(d);
    for (const l of readFileSync(f, "utf8").split("\n").filter(Boolean)) {
      let x; try { x = JSON.parse(l); } catch { continue; }
      if (x.visibility === "public") continue;
      names.add(x.id); names.add(String(x.id).replace(/^new:/, "")); names.add(x.title);
      const m = (x.library?.module || "").replace(/\/v\d+$/, "");
      if (m) { names.add(m); const p = m.split("/"); if (p.length >= 3) names.add(p.slice(1, 3).join("/")); const repo = p[p.length - 1]; names.add(repo); names.add(repo.split(".")[0]); }
      if (x.library?.fixRef) names.add(x.library.fixRef);
    }
  }
  const extra = process.env.EXHUMO_EMBARGO_NAMES;
  if (extra && existsSync(extra)) { from.push(extra); for (const l of readFileSync(extra, "utf8").split("\n")) if (l.trim() && !l.startsWith("#")) names.add(l.trim()); }
  const list = [...names].filter((x) => x && String(x).length >= 4).map((x) => String(x).toLowerCase()).filter((x) => !GENERIC_TERMS.has(x));
  return { from, res: list.map((x) => ({ re: new RegExp(`(^|[^a-z0-9_])${x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9_])`), n: x.length })) };
}

const isText = (b) => !b.subarray(0, 8192).includes(0);

/** entries of a target -> [{ rel, data }] (nested .tgz and .gz opened; binaries kept for the secret and embargo rules) */
function entries(target) {
  const out = [];
  const add = (rel, data, depth = 0) => {
    out.push({ rel, data });
    if (depth > 2) return;
    if (/\.(tgz|tar\.gz)$/.test(rel)) { try { for (const [r2, e] of readTgz(data)) add(`${rel}!/${r2}`, e.data, depth + 1); } catch {} }
    else if (/\.gz$/.test(rel)) { try { add(`${rel}!`, gunzipSync(data), depth + 1); } catch {} }
    else if (/\.tar$/.test(rel)) { try { for (const [r2, e] of readTar(data)) add(`${rel}!/${r2}`, e.data, depth + 1); } catch {} }
  };
  if (target.tarball) { for (const [rel, e] of readTgz(readFileSync(target.tarball))) add(rel, e.data); return out; }
  const dir = target.dir;
  const git = spawnSync("git", ["-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 1 << 28 });
  const files = git.status === 0 ? git.stdout.split("\0").filter(Boolean) : walk(dir);
  for (const f of files) { const p = join(dir, f); if (existsSync(p) && statSync(p).isFile()) add(f.split(sep).join("/"), readFileSync(p)); }
  return out;
}
function walk(d, base = d) { const r = []; for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) { if (e.name !== ".git" && e.name !== "node_modules") r.push(...walk(p, base)); } else if (e.isFile()) r.push(relative(base, p)); } return r; }

/** the pinned engine binary: upstream's, unmodified, its hash is every fingerprint's; its strings are reported, not judged */
function pinnedBinaries() { try { const m = JSON.parse(readFileSync(join(ROOT, "engine/fork.json"), "utf8")); return new Set([m.wasmSha256]); } catch { return new Set(); } }

export function scan(list, { label = "", keys = signingKeyNeedles(), embargo = embargoNames() } = {}) {
  const findings = [], exempt = {}, notes = [];
  const pinned = pinnedBinaries();
  const hit = (rule, rel, line, text) => findings.push({ rule, file: rel, line, text: String(text).slice(0, 160) });
  for (const { rel, data } of list) {
    const base = rel;
    if (forms(rel).some((f) => f === SELF)) continue;
    const text = data.toString(isText(data) ? "utf8" : "latin1");
    // secrets and embargo: every file, binary or not
    for (const [name, re] of SECRETS) { const m = text.match(new RegExp(re.source, "g")) || []; for (const x of m) if (!FAKE_SECRETS.has(x)) hit("secret", rel, null, `${name}: ${x.slice(0, 12)}...`); }
    for (const n of keys.needles) if (text.includes(n)) hit("secret", rel, null, "bytes of the licence signing key");
    if (embargo.res.length && !forms(rel).some((f) => UPSTREAM.test(f))) { const low = text.toLowerCase(); for (const { re } of embargo.res) if (re.test(low)) { hit("embargo", rel, null, "an embargoed family's name (not printed)"); break; } }
    if (!isText(data)) {
      if (pinned.has(sha256(data))) { const n = (text.match(new RegExp(VENDORS.source, "gi")) || []).length; if (n) notes.push(`${rel}: the pinned engine binary (upstream, unmodified) contains ${n} vendor-name strings in its guest tools; changing it changes every fingerprint`); }
      continue;
    }
    const lines = text.split("\n");
    lines.forEach((l0, i) => {
      let l = l0;
      for (const [label2, re] of AI_EXEMPT) { const m = l.match(re); if (m) { exempt[label2] = (exempt[label2] || 0) + m.length; l = l.replace(re, " "); } }
      if (aiHit(l)) hit("ai", rel, i + 1, l0.trim());
      if (OLDNAME.test(l0)) { const why = exemptFile("oldname", base); if (why) exempt[`oldname: ${why}`] = (exempt[`oldname: ${why}`] || 0) + 1; else hit("oldname", rel, i + 1, l0.trim()); }
      if (PATH.test(l0)) { const why = exemptFile("path", base); if (why) exempt[`path: ${why}`] = (exempt[`path: ${why}`] || 0) + 1; else hit("path", rel, i + 1, l0.trim()); }
      for (const e of l0.match(EMAIL) || []) { if (OK_EMAIL.test(e)) continue; const why = exemptFile("email", base); if (why) exempt[`email: ${why}`] = (exempt[`email: ${why}`] || 0) + 1; else hit("email", rel, i + 1, e); }
    });
  }
  if (!embargo.from.length) notes.push("embargo: SKIP (no team atlas at $EXHUMO_TEAM_ATLAS or ~/.exhumo/atlas-team, no $EXHUMO_EMBARGO_NAMES)");
  else notes.push(`embargo: ${embargo.res.length} names from ${embargo.from.length} source(s)`);
  if (!keys.file) notes.push("licence signing key: not on this machine, its bytes not searched");
  return { label, files: list.length, ok: !findings.length, findings, exempt, notes };
}

/** git history (report only): commit messages, identities, secrets and the signing key in every blob ever committed */
export function scanHistory(dir, { keys = signingKeyNeedles() } = {}) {
  const git = (args, input) => spawnSync("git", ["-C", dir, ...args], { input, maxBuffer: 1 << 30 });
  const findings = [];
  const log = git(["log", "--all", "--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%B%x01"]);
  if (log.status !== 0) return { findings, commits: 0 };
  const commits = log.stdout.toString("utf8").split("\x01").map((c) => c.trim()).filter(Boolean);
  for (const c of commits) {
    const [h, a, cm, msg] = c.split("\0");
    for (const id of [a, cm]) { const e = (id.match(/<([^>]*)>/) || [])[1]; if (e && !OK_EMAIL.test(e)) findings.push({ rule: "email", commit: h.slice(0, 7), text: id }); }
    msg.split("\n").forEach((l0) => {
      let l = l0; for (const [, re] of AI_EXEMPT) l = l.replace(re, " ");
      if (aiHit(l)) findings.push({ rule: "ai", commit: h.slice(0, 7), text: l0.trim().slice(0, 160) });
      if (OLDNAME.test(l0)) findings.push({ rule: "oldname", commit: h.slice(0, 7), text: l0.trim().slice(0, 160) });
      for (const [name, re] of SECRETS) if (re.test(l0)) findings.push({ rule: "secret", commit: h.slice(0, 7), text: name });
    });
  }
  // every blob: secrets and the signing key (text blobs up to 32 MB)
  const objs = git(["rev-list", "--objects", "--all"]).stdout.toString("utf8").split("\n").map((l) => l.split(" ")).filter((x) => x[0]);
  const info = git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], objs.map((o) => o[0]).join("\n") + "\n").stdout.toString("utf8").split("\n");
  let blobs = 0;
  objs.forEach((o, i) => {
    const [, type, size] = (info[i] || "").split(" ");
    if (type !== "blob" || +size > 32 << 20) return;
    const b = git(["cat-file", "blob", o[0]]).stdout; blobs++;
    const t = b.toString("latin1");
    for (const [name, re] of SECRETS) { const m = t.match(new RegExp(re.source, "g")) || []; for (const x of m) if (!FAKE_SECRETS.has(x)) findings.push({ rule: "secret", blob: o[0].slice(0, 12), file: o.slice(1).join(" "), text: name }); }
    for (const n of keys.needles) if (t.includes(n)) findings.push({ rule: "secret", blob: o[0].slice(0, 12), file: o.slice(1).join(" "), text: "bytes of the licence signing key" });
  });
  return { findings, commits: commits.length, blobs };
}

// ------------------------------------------------------------------------------------------------ CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const a = process.argv.slice(2);
  const take = (f) => { const r = []; let i; while ((i = a.indexOf(f)) >= 0) { r.push(a[i + 1]); a.splice(i, 2); } return r; };
  const json = a.includes("--json"), noHistory = a.includes("--no-history");
  const targets = [...take("--tarball").map((t) => ({ tarball: resolve(t), label: t })), ...take("--dir").map((d) => ({ dir: resolve(d), label: d }))];
  const repo = !targets.length;
  if (repo) targets.push({ dir: ROOT, label: "repository" });
  const keys = signingKeyNeedles(), embargo = embargoNames();
  const results = targets.map((t) => scan(entries(t), { label: t.label, keys, embargo }));
  const hist = repo && !noHistory ? scanHistory(ROOT, { keys }) : null;
  if (json) console.log(JSON.stringify({ results, history: hist }, null, 2));
  else {
    for (const r of results) {
      console.log(`${r.ok ? "PASS" : "FAIL"} hygiene ${r.label}: ${r.files} files, ${r.findings.length} findings`);
      for (const f of r.findings) console.log(`  FAIL ${f.rule} ${f.file}${f.line ? `:${f.line}` : ""}: ${f.text}`);
      for (const [k, n] of Object.entries(r.exempt)) console.log(`  exempt ${k}: ${n}`);
      for (const n of r.notes) console.log(`  note ${n}`);
    }
    if (hist) {
      console.log(`${hist.findings.length ? "REPORT" : "PASS"} hygiene git history: ${hist.commits} commits, ${hist.blobs} blobs, ${hist.findings.length} findings (report only: rewriting history is a decision)`);
      for (const f of hist.findings) console.log(`  report ${f.rule} ${f.commit ? `commit ${f.commit}` : `blob ${f.blob} ${f.file}`}: ${f.text}`);
    }
  }
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
