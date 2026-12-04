// exhumo atlas search | exhumo atlas build-site  (lib/commands.mjs cmdAtlas hands these two sub-commands over)
//
//   exhumo atlas search [<file>|-] [--text "..."] [--k N] [--lang en|fr] [--as text|markdown|github|slack]
//                       [--input auto|text|sentry|junit|go-test-json|datadog|newrelic] [--team]
//                       [--exit-zero]
//   exhumo atlas build-site [-o dir] [--base-url URL] [--check-leaks team-dir] [--capsules dir]
//
// Exit codes (search): 0 = known family, 1 = related or new (as `atlas lookup`); --exit-zero always exits 0 (CI step
// that only annotates). --format json|agent work as for every command.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { searchText, toDoc, toText, toMarkdown, toGithub, toSlack, inputText, planOf, recordHistory, teamDir } from "./atlas-search.mjs";

const AS = ["text", "markdown", "github", "slack"];
export async function cmdAtlasSearch({ pos, opt: o }, { plan: injected } = {}) {
  const sub = pos[0];
  if (sub === "build-site") {
    const { buildSite } = await import("../site/build.mjs");
    const r = await buildSite({ out: resolve(o.o || o.out || "atlas-site"), baseUrl: o["base-url"] || "", capsules: o.capsules ? resolve(String(o.capsules)) : null, teamDirs: [o["check-leaks"] || teamDir()].filter(Boolean), log: o.quiet ? () => {} : (s) => process.stderr.write(s + "\n") });
    return { code: r.ok ? 0 : 1, result: r, text: `${r.ok ? "built" : "FAILED"}: ${r.out} (${r.pages} family pages, index ${r.indexBytes} B, search page ${r.pageBytes} B; leak check: ${r.leaks.length ? r.leaks.join(", ") : "clean"})` };
  }
  const as = String(o.as || "text"); if (!AS.includes(as)) throw new Error(`--as must be one of ${AS.join(", ")}`);
  const lang = o.lang === "fr" ? "fr" : "en";
  const raw = o.text !== undefined ? String(o.text) : pos[1] && pos[1] !== "-" ? readFileSync(pos[1], "utf8") : readFileSync(0, "utf8");
  const plan = await planOf({ plan: injected });
  const inp = await inputText(raw, { format: o.input });
  const r = searchText(inp.text, { k: Math.min(20, +(o.k || 5)), team: !!o.team && plan.team });
  const doc = { ...toDoc(r, { lang }), input: inp.from, plan: plan.tier };
  const notice = o.team && !plan.team ? plan.upsell : null;
  if (notice) { doc.notice = notice; if (!o.quiet) process.stderr.write(`note: ${notice}\n`); }
  if (plan.team && o.history !== false && !o["no-history"]) { const h = recordHistory(r, { text: inp.text }); if (h.alert) doc.alert = { family: h.alert.private ? "private team family" : h.alert.family, file: ".exhumo/atlas-alerts.jsonl" }; }
  const code = o["exit-zero"] ? 0 : r.verdict === "known" ? 0 : 1;
  const text = as === "markdown" ? toMarkdown(r, { lang }) : as === "github" ? toGithub(r, { lang, file: o.file }) : as === "slack" ? JSON.stringify(toSlack(r, { lang })) : toText(r, { lang });
  return { code, result: doc, text, textToStdout: true };
}
