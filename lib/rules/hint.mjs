// Suggestion layer for `exhumo hunt` / `exhumo flaky` (opt-in: EXHUMO_RULES=1, or EXHUMO_RULES=all to include
// unvalidated families). After the search, it reads the Go source of the target (the package dir, or the current
// module) and prints, on stderr, which schedules to try next for the best-matching mechanism family. It never
// changes the search, its result, its exit code or stdout.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { match } from "./scan.mjs";
import { byId } from "./families.mjs";
import { huntCommands } from "./cli.mjs";

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

export function suggestion(cmd, a, result, env = process.env) {
  const mode = String(env.EXHUMO_RULES || "");
  if (!mode || mode === "0") return null;
  const lang = String(a.opt?.lang || env.EXHUMO_LANG || "en").startsWith("fr") ? "fr" : "en";
  const target = a.pos?.[0];
  const dir = cmd === "hunt" && target && isDir(target) ? target : (a.opt?.dir && isDir(a.opt.dir) ? a.opt.dir : process.cwd());
  if (!existsSync(resolve(dir))) return null;
  const sigs = Object.keys(result?.bySignature || {}).join("\n");
  const r = match({ dir, deps: a.opt?.deps || "direct", symptom: [a.opt?.match, sigs].filter(Boolean).join("\n") });
  const fams = r.families.filter((f) => f.status === "validated" || (mode === "all" && f.status !== "dropped"));
  const fr = lang === "fr";
  if (!fams.length) {
    const any = r.families.filter((f) => f.status !== "dropped").length;
    return fr ? `\nexhumo rules : aucune famille validée ne correspond${any ? ` (${any} non validée(s) : EXHUMO_RULES=all pour les voir)` : ""}.`
      : `\nexhumo rules: no validated family matches${any ? ` (${any} unvalidated: EXHUMO_RULES=all to see them)` : ""}.`;
  }
  const f = fams[0], fam = byId(f.id), seeds = 60;
  const lines = [fr ? `\nexhumo rules : mécanisme probable « ${fam.title.fr} » [${f.id}]${f.status !== "validated" ? " (non validée)" : ""}, d'après ${f.hits[0]?.where || "le symptôme"}` : `\nexhumo rules: likely mechanism "${fam.title.en}" [${f.id}]${f.status !== "validated" ? " (unvalidated)" : ""}, from ${f.hits[0]?.where || "the symptom"}`];
  lines.push(fr ? `plannings à essayer (même budget de ${seeds} seeds) :` : `schedules to try (same budget of ${seeds} seeds):`);
  if (cmd === "flaky") for (const p of huntCommands(f.id, { seeds })) lines.push(`  exhumo flaky --seeds ${p.seeds} ${p.args.join(" ")} -- ${(a.rest || []).join(" ")}`.replace(/ {2,}/g, " ").replace(/^ /, "  "));
  else for (const p of huntCommands(f.id, { target: target || "<image>", seeds, match: a.opt?.match, args: a.rest })) lines.push(`  ${p.command}`);
  lines.push((fr ? "viser : " : "aim: ") + fam.aim[lang][0]);
  lines.push(fr ? "détails : exhumo rules match <dossier du paquet>" : "details: exhumo rules match <package dir>");
  return lines.join("\n");
}

export function hint(cmd, a, result) {
  try { const s = suggestion(cmd, a, result); if (s && !a.opt?.json && !a.opt?.quiet) process.stderr.write(s + "\n"); } catch { /* a suggestion never breaks a command */ }
}
