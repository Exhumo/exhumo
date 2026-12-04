// exhumo rules list | match <dir>   and   exhumo template [list | <lib> [<pattern>] -o dir]
// Opt-in commands; they read source and data only (no engine run, no network).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FAMILIES, SCHEDULES, familyStatus, byId } from "./families.mjs";
import { match, plan, fill } from "./scan.mjs";

export const TEMPLATES_DIR = fileURLToPath(new URL("../../templates/", import.meta.url));
const BOOL = new Set(["json", "all", "help", "force"]);

function parse(argv) {
  const dd = argv.indexOf("--"), head = dd < 0 ? argv : argv.slice(0, dd), rest = dd < 0 ? [] : argv.slice(dd + 1);
  const pos = [], opt = {};
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    if (a === "-o") opt.out = head[++i];
    else if (a === "-h") opt.help = true;
    else if (a.startsWith("--")) { let [k, v] = a.slice(2).split(/=(.*)/s); if (v === undefined) v = BOOL.has(k) ? true : head[++i]; if (v === undefined) throw new Error(`--${k} needs a value`); opt[k] = v; }
    else pos.push(a);
  }
  return { pos, opt, rest };
}

const L = (o) => (String(o.lang || process.env.EXHUMO_LANG || "en").startsWith("fr") ? "fr" : "en");
const q = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

export function huntCommands(famId, o = {}) {
  const target = o.target || "<image>", seeds = +(o.seeds || 60);
  return plan(famId, seeds).map((p) => ({ ...p, command: ["exhumo", "hunt", target, "--seeds", p.seeds, ...p.args, ...(o.match ? ["--match", o.match] : []), ...(o.args?.length ? ["--", ...o.args] : [])].map((x, i) => (i === 2 && /^[\w./*<>-]+$/.test(x) ? x : q(x))).join(" ") }));
}

/** the JSON document of `exhumo rules match` */
export function matchDoc(o) {
  const r = match({ dir: o.dir, deps: o.deps, symptom: o.symptom || o.match, trace: o.trace });
  const all = o.all ? r.families : r.families.filter((f) => f.status !== "dropped");
  const top = all.slice(0, +(o.top || 3));
  const lang = o.lang || "en";
  return {
    dir: r.dir, module: r.module, deps: r.deps, files: r.files, harness: r.harness,
    families: top.map((f) => { const fam = byId(f.id); return { ...f, title: fam.title[lang], summary: fam.summary[lang], aim: fam.aim[lang], concurrent: fam.concurrent[lang], explanation: fill(fam.explain[lang], f.hits[0]), plan: huntCommands(f.id, o), hits: f.hits.map((h) => ({ ...h, why: h.why[lang] })) }; }),
    others: all.slice(top.length).map((f) => ({ id: f.id, score: f.score, status: f.status })),
  };
}

function textMatch(d, lang) {
  const fr = lang === "fr", out = [];
  out.push(fr ? `exhumo rules match ${d.dir}${d.module ? ` (module ${d.module})` : ""}: ${d.files.total} fichiers Go lus (${d.files.own} du dossier)` : `exhumo rules match ${d.dir}${d.module ? ` (module ${d.module})` : ""}: ${d.files.total} Go files read (${d.files.own} in the dir)`);
  const miss = d.deps.filter((x) => !x.scanned);
  if (miss.length) out.push(fr ? `  dépendances absentes du cache de modules (non lues ; go mod download pour les lire) : ${miss.map((x) => x.path).join(", ")}` : `  dependencies not in the module cache (not read; go mod download to read them): ${miss.map((x) => x.path).join(", ")}`);
  if (!d.families.length) { out.push(fr ? "aucune famille de mécanisme ne correspond." : "no mechanism family matches."); }
  d.families.forEach((f, i) => {
    out.push("", `${i + 1}. ${f.title} [${f.id}] score ${f.score}${f.status !== "validated" ? (fr ? ` (${f.status === "dropped" ? "écartée" : "non validée"})` : ` (${f.status})`) : ""}`);
    out.push(`   ${f.summary}`);
    for (const h of f.hits.slice(0, 4)) out.push(`   - ${h.where} ${h.fn}: ${h.why}${h.detail ? ` (${h.detail})` : ""}${h.inTrace ? (fr ? " [dans la trace]" : " [in the trace]") : ""}`);
    out.push(fr ? "   plan (même budget de seeds, plannings déterministes) :" : "   plan (same seed budget, deterministic schedules):");
    for (const p of f.plan) out.push(`     ${p.command}`);
    out.push(fr ? "   où viser :" : "   where to aim:"); for (const a of f.aim) out.push(`     - ${a}`);
    out.push((fr ? "   en parallèle : " : "   run concurrently: ") + f.concurrent.join(" | "));
  });
  if (d.harness?.advice?.length) { out.push("", fr ? "harnais (tests du dossier) :" : "harness (tests in the dir):"); for (const a of d.harness.advice) out.push(`  - ${a[lang]}`); }
  if (d.others.length) out.push("", (fr ? "autres : " : "others: ") + d.others.map((f) => `${f.id} ${f.score}`).join(", "));
  if (d.families.length && d.families.every((f) => f.status !== "validated")) out.push("", fr ? "Ces règles ne sont pas encore validées sur des bugs mis de côté : ce sont des suggestions de planning, pas un verdict (docs/rules.md)." : "These rules are not validated on held-out bugs yet: they are schedule suggestions, not a verdict (docs/rules.md).");
  return out.join("\n");
}

// --- templates ---
export function listTemplates() {
  if (!existsSync(TEMPLATES_DIR)) return [];
  return readdirSync(TEMPLATES_DIR, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(TEMPLATES_DIR, e.name, "template.json")))
    .map((e) => JSON.parse(readFileSync(join(TEMPLATES_DIR, e.name, "template.json"), "utf8"))).sort((a, b) => (a.lib < b.lib ? -1 : 1));
}

export function writeTemplate(lib, pattern, out, o = {}) {
  const t = listTemplates().find((x) => x.lib === lib || (x.aliases || []).includes(lib));
  if (!t) throw new Error(`no template for ${lib} (exhumo template list)`);
  const p = pattern ? t.patterns.find((x) => x.id === pattern) : t.patterns[0];
  if (!p) throw new Error(`${t.lib} has no pattern ${pattern}; patterns: ${t.patterns.map((x) => x.id).join(", ")}`);
  const dst = resolve(out || `exhumo-${t.lib}-${p.id}`);
  mkdirSync(dst, { recursive: true });
  const test = join(dst, "h_test.go");
  if (existsSync(test) && !o.force) throw new Error(`${test} exists (--force to overwrite)`);
  writeFileSync(test, readFileSync(join(TEMPLATES_DIR, t.lib, p.file), "utf8"));
  const ver = o.version || "FILL-ME";
  if (!existsSync(join(dst, "go.mod")) || o.force) {
    const req = [`\t${o.module || t.module} ${ver}`, ...(t.companions || []).map((c) => `\t${c.path} ${c.version === "SAME-AS-SERVER" ? ver : c.version}`)];
    writeFileSync(join(dst, "go.mod"), `module exhumoharness\n\ngo 1.24\n\nrequire (\n${req.join("\n")}\n)\n`);
  }
  const fam = byId(p.family);
  const md = [`# ${t.title}: ${p.title}`, "", p.about, "", `Mechanism family: ${fam.title.en} (\`${fam.id}\`): ${fam.summary.en}.`, "",
    "## Fill in", "", ...p.fill.map((x) => `- ${x}`), "", "## Parameters (constants at the top of h_test.go)", "",
    ...Object.entries(p.params).map(([k, v]) => `- \`${k}\`: ${v}`), "", "## Run", "",
    "```sh", `# pin the version under test (a release, or a commit: go get ${o.module || t.module}@<commit>)`, `go mod tidy`,
    `exhumo build . --test --no-fixtures -o img`, ...huntCommands(p.family, { target: "img/*.cpio.gz", seeds: o.seeds || 60, match: p.match, args: [`-test.run=^${p.test}$`, "-test.timeout=120s"] }).map((c) => c.command), "```", "",
    "A failing seed replays bit for bit: `exhumo replay img/*.cpio.gz --seed S --from <hunt dir> --reps 3`. Build the same", "harness against the fixed version and run the same seeds to check the fix (`exhumo verify-fix`).", "", (t.notes || []).join("\n"), ""].join("\n");
  writeFileSync(join(dst, "INSTRUCTIONS.md"), md);
  return { lib: t.lib, pattern: p.id, family: p.family, dir: dst, files: ["h_test.go", "go.mod", "INSTRUCTIONS.md"], test: p.test, plan: huntCommands(p.family, { target: "img/*.cpio.gz", seeds: o.seeds || 60, match: p.match }) };
}

export async function main(cmd, argv) {
  let a; try { a = parse(argv); } catch (e) { console.error(e.message); return 64; }
  const lang = L(a.opt), json = !!a.opt.json;
  const say = (doc, text) => { process.stdout.write(json ? JSON.stringify({ schema: `exhumo.${cmd}/1`, ...doc }, null, 1) + "\n" : text.replace(/\n?$/, "\n")); };
  if (cmd === "rules") {
    const sub = a.pos[0] || "list";
    if (sub === "list") {
      const fams = FAMILIES.filter((f) => a.opt.all || familyStatus(f.id) !== "dropped").map((f) => ({ id: f.id, title: f.title[lang], status: familyStatus(f.id), summary: f.summary[lang], plan: plan(f.id, +(a.opt.seeds || 60)).map((p) => `${p.schedule} ${p.n}`).join(", ") }));
      say({ families: fams }, fams.map((f) => `${f.id.padEnd(20)} ${f.status.padEnd(11)} ${f.title}: ${f.summary}\n${" ".repeat(33)}plan/60: ${f.plan}`).join("\n"));
      return 0;
    }
    if (sub === "match") {
      if (!a.pos[1]) { console.error("usage: exhumo rules match <go package or module dir> [--match REGEX | --symptom TEXT] [--trace failure.txt] [--deps direct|all|none|<prefix,..>] [--seeds 60] [--target image] [--json] [--lang fr] [-- test args]"); return 64; }
      if (!existsSync(a.pos[1])) { console.error(`exhumo rules match: ${a.pos[1]} not found`); return 64; }
      const trace = a.opt.trace ? readFileSync(a.opt.trace, "utf8") : null;
      const d = matchDoc({ dir: a.pos[1], deps: a.opt.deps, symptom: a.opt.symptom, match: a.opt.match, trace, seeds: a.opt.seeds, target: a.opt.target, args: a.rest, top: a.opt.top, all: a.opt.all, lang });
      say(d, textMatch(d, lang));
      return d.families.length ? 0 : 1;
    }
    console.error("usage: exhumo rules list [--all] | exhumo rules match <dir> ..."); return 64;
  }
  if (cmd === "template") {
    if (!a.pos[0] || a.pos[0] === "list") {
      const ts = listTemplates();
      say({ templates: ts.map((t) => ({ lib: t.lib, module: t.module, status: t.status || "unvalidated", patterns: t.patterns.map((p) => ({ id: p.id, family: p.family, title: p.title })) })) },
        ts.map((t) => `${t.lib.padEnd(10)} ${t.module} (${t.status || "unvalidated"})\n${t.patterns.map((p) => `  ${p.id.padEnd(28)} ${p.family.padEnd(18)} ${p.title}`).join("\n")}`).join("\n") + "\n\nexhumo template <lib> <pattern> -o dir [--version v1.2.3] [--seeds 60]");
      return 0;
    }
    try {
      const r = writeTemplate(a.pos[0], a.pos[1], a.opt.out, { version: a.opt.version, module: a.opt.module, force: a.opt.force, seeds: a.opt.seeds });
      say(r, `wrote ${r.dir}: ${r.files.join(", ")} (${r.lib} / ${r.pattern}, family ${r.family})\nnext: fill in the marked lines of h_test.go (INSTRUCTIONS.md), go mod tidy, then:\n${r.plan.map((p) => "  " + p.command).join("\n")}`);
      return 0;
    } catch (e) { console.error(`exhumo template: ${e.message}`); return 64; }
  }
  return 64;
}
