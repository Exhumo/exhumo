// Replays every gallery entry whose image is present and checks status and hash against docs/refs.json.
//   node test/gallery.mjs [images dir]      (default: gallery/ and examples/real-bugs/images/)
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const CLI = fileURLToPath(new URL("../bin/exhumo.mjs", import.meta.url));
const dir = process.argv[2];
const r = spawnSync(process.execPath, [CLI, "gallery", "verify", "--json", ...(dir ? ["--images", dir] : [])], { encoding: "utf8", maxBuffer: 64 << 20 });
const j = JSON.parse(r.stdout);
for (const e of j.entries) console.log(`${e.state === "ok" ? "PASS" : e.state.startsWith("skipped") ? "SKIP" : "FAIL"} ${e.case} ${e.which}: ${e.state}${e.hash ? ` hash ${e.hash} (expected ${e.expected})` : ""}`);
const ok = j.entries.filter((e) => e.state === "ok").length, bad = j.entries.filter((e) => e.state !== "ok" && !e.state.startsWith("skipped")).length;
console.log(`\ngallery: ${ok} verified, ${bad} failed, ${j.entries.length - ok - bad} skipped (image not present)`);
process.exit(bad || !ok ? 1 : 0);
