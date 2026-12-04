// Generates llms-full.txt: everything a coding agent needs about exhumo in one file (overview, the agent guide, the agent
// format spec, the CLI reference, the MCP tools, the JSON Schemas). Run after changing any of them:
//   node tools/gen-llms.mjs
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const rd = (f) => readFileSync(join(ROOT, f), "utf8");
const version = JSON.parse(rd("package.json")).version;
const readme = rd("README.md"), reference = rd("docs/reference.md"); // the short README, the full reference
const section = (md, title) => { const i = md.indexOf(`## ${title}`); if (i < 0) return ""; const j = md.indexOf("\n## ", i + 3); return md.slice(i, j < 0 ? undefined : j).trim(); };
const intro = readme.slice(readme.indexOf("\n") + 1, readme.indexOf("\n## ")).trim();
const help = spawnSync(process.execPath, [join(ROOT, "bin/exhumo.mjs"), "help", "all"], { encoding: "utf8" }).stdout.trim();
const schemas = readdirSync(join(ROOT, "schemas/v1")).filter((f) => f.endsWith(".schema.json")).sort()
  .map((f) => { const s = JSON.parse(rd(`schemas/v1/${f}`)); return `- schemas/v1/${f}: ${s.title}. ${s.description}`; });
const down = (md) => md.replace(/^(#+) /gm, "#$1 "); // nest the docs' headings under this file's sections
const out = [
  `# exhumo ${version}: full reference for coding agents and tools`, "",
  "> exhumo reproduces concurrency bugs deterministically: seeded schedules of a Linux binary in Linux-in-WebAssembly. Same seed + same binary = same run, bit for bit. hunt/flaky find a failing seed, replay reproduces it, explain names the race at a file:line, verify-fix checks a fix with P(luck). Every command has --format agent (fixed-section reports for agents) and --format json (JSON Schemas in schemas/v1).", "",
  "## Overview", "", intro, "",
  down(rd("docs/agents.md")), "",
  down(rd("docs/agent-format.md")), "",
  "## CLI reference (exhumo --help)", "", "```", help, "```", "",
  down(section(reference, "Agent integration (MCP)")), "",
  down(section(reference, "Output layout")), "",
  down(section(reference, "Limitations")), "",
  "## JSON Schemas", "", ...schemas, "",
  "## Agent instruction block (agents/exhumo-agents.md)", "", "```markdown", rd("agents/exhumo-agents.md").trim(), "```", "",
];
writeFileSync(join(ROOT, "llms-full.txt"), out.join("\n"));
console.log(`llms-full.txt: ${out.join("\n").length} chars`);
