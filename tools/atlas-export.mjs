#!/usr/bin/env node
// tools/atlas-export.mjs <source atlas dir> <out dir>
// Writes the PUBLIC Crash Atlas that ships in the package (atlas/public): only families with visibility "public",
// only observations attributed to one of those families, local absolute paths reduced to file names.
// Anything else (embargoed, embargoed-security, private) stays in the team atlas (~/.exhumo/atlas-team) and is
// never copied: the export fails if a non-public record would leave the source.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";

const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error("usage: atlas-export.mjs <source atlas dir> <out dir>"); process.exit(2); }
const rd = (f) => existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

// "<home>/a/b/c.txt" (an absolute local path) -> "c.txt"; "<checkout>-v01/docs/refs.json" -> "docs/refs.json"
const ABS = /(?:\/(?:root|home|tmp|Users|private|var|opt|mnt)(?:\/[\w.@+%-]+)*\/)([\w.@+%-]+)/g;
export function clean(v) {
  if (typeof v === "string") return v.replace(ABS, "$1").replace(/^[\w.-]+-v\d+\/docs\//, "docs/");
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
  return v;
}

const fams = rd(join(src, "families.jsonl"));
// a family's sources: keep the documents, not the raw per-run tool summaries of the study (internal file names)
const RAW = /\/evidence\/runs\/[^/]+\/[^/]*summary\.json$/;
const pub = fams.filter((f) => f.visibility === "public").map(clean).map((f) => (Array.isArray(f.sources) ? { ...f, sources: f.sources.filter((x) => !RAW.test(x)) } : f));
const ids = new Set(pub.map((f) => f.id));
// siblings / spaces must not point at a family that is not exported
for (const f of pub) f.siblings = (f.siblings || []).filter((s) => ids.has(s.family));
const obs = rd(join(src, "obs.jsonl")).filter((o) => o.fam && ids.has(o.fam)).map(clean);
const spaces = new Set([...pub.map((f) => f.scenarioSpace), ...obs.map((o) => o.space)].filter(Boolean));

const body = JSON.stringify(pub) + JSON.stringify(obs);
if (/\/root\/|\/home\/|"visibility":"(embargoed|embargoed-security|private)"|"new:/.test(body)) { console.error("atlas-export: non-public content survived the export"); process.exit(1); }

mkdirSync(join(out, "spaces"), { recursive: true });
writeFileSync(join(out, "families.jsonl"), pub.map((f) => JSON.stringify(f)).join("\n") + "\n");
writeFileSync(join(out, "obs.jsonl"), obs.map((o) => JSON.stringify(o)).join("\n") + "\n");
const sd = join(src, "spaces");
for (const f of existsSync(sd) ? readdirSync(sd) : []) if (spaces.has(basename(f, ".json"))) writeFileSync(join(out, "spaces", f), JSON.stringify(clean(JSON.parse(readFileSync(join(sd, f), "utf8"))), null, 1) + "\n");
console.log(`public atlas: ${pub.length} families (of ${fams.length}), ${obs.length} attributed observations, ${spaces.size} scenario spaces -> ${out}`);
