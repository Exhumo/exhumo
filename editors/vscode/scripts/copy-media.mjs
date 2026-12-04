// Copies the shared time-travel component and fonts from the exhumo package (assets/ui) into media/.
// EXHUMO_ASSETS overrides the source (default: assets/ui of the exhumo repository this extension lives in
// (editors/vscode), else ../exhumo/assets/ui next to this extension, else node_modules/exhumo).
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url)), media = join(here, "..", "media");
const src = [process.env.EXHUMO_ASSETS, join(here, "..", "..", "..", "assets", "ui"), join(here, "..", "..", "exhumo", "assets", "ui"), join(here, "..", "node_modules", "exhumo", "assets", "ui")].find((d) => d && existsSync(join(d, "timeline.js")));
if (!src) { if (existsSync(join(media, "timeline.js"))) process.exit(0); console.error("copy-media: exhumo assets/ui not found (set EXHUMO_ASSETS)"); process.exit(1); }
mkdirSync(join(media, "fonts"), { recursive: true });
for (const f of ["timeline.js", "timeline.css"]) cpSync(join(src, f), join(media, f));
for (const f of ["literata.woff2", "geistmono.woff2", "OFL.txt"]) cpSync(join(src, "fonts", f), join(media, "fonts", f));
console.log(`copy-media: ${src} -> media/`);
