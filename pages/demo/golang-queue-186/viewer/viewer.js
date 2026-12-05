// viewer.js: the clickable bug. Loads a capsule (exhumo.capsule/2: one exhumo.capsule file or capsule/capsule.json +
// blobs; exhumo.capsule/1: capsule.exh or capsule/capsule.json + image chunks), shows the reporter's recording at once
// (console, timeline, explanation), then, where the browser has WebAssembly JSPI and the capsule's clock replays here
// (exhumo-clock-1, explore/faithful with or without --pp, --smp), boots the pinned engine in a worker, replays the same
// seed and compares the output hash with the reporter's. Other capsules (exhumo-park-1, fork mode) show the recording
// and say why. --smp capsules need a cross-origin isolated page: the bundle's service worker (coi-sw.js) provides it
// where the host sets no COOP/COEP headers.
// Seeking: the console at any moment comes from the run's own timeline; "Re-run up to here" re-executes the same seed
// and cuts it at that clock read (exhumo-clock-1 snapshots would change the run, so none are used).
// ?capsule=<relative path> opens another capsule with the same viewer (the Atlas site: one viewer, many capsules).
import { engineOf, browserSupport } from "./replay-core.js";
const ROOT = new URL("../", import.meta.url);
const $ = (id) => document.getElementById(id);
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const T = {
  en: {
    tag: "Clickable bug report", lead: "This page runs the real program in your browser and shows it crash exactly as it did for the person who reported it. Nothing to install.",
    screen: "The program's screen", idle: "Getting a small computer ready in this tab.", play: "Play", pause: "Pause", replayAgain: "Play again", tocrash: "Go to the crash", rerun: "Re-run up to here", runHere: "Run it here",
    prep: "Preparing", prepS: "Downloading Linux for the browser and the program from the report.", s1: "Download the engine and the program", s2: "Start Linux in this tab", s3: "Run the program with the reporter's timing", s4: "Compare the result with the reporter's",
    running: "Running the program", runningS: "Same program, same timing recipe as the reporter.", verified: "Verified: same execution as the reporter", verifiedS: (ms) => `Your browser ran the program and it printed exactly what the reporter's machine printed, byte for byte, in ${ms}.`,
    differ: "Different from the reporter's run", differS: "The program ran, but its output differs from the report. This should not happen: please tell the reporter which browser you used.",
    recOnly: "Showing the reporter's recording", recNoJspi: "This browser cannot run the program itself (it needs Chrome or Edge 137 or later, on a computer or Android). Everything below is the reporter's recording: you can still scrub through it.", recMobile: "On a phone the page shows the reporter's recording first. Press Run it here to run the program on this phone (about MB MB to download).",
    failLoad: "The bug report could not be loaded", fpThis: "This run", fpRep: "Reporter", fpSeed: "Seed", why: "Why it crashed", run: "Run it yourself", copy: "Copy the command", copied: "Copied", copyNo: "Copy refused: select the text",
    agent: "Full report (agent format)", about: "About this capsule", foot: "Deterministic replay: the same timing recipe gives the same run, on any machine.", measured: "Measured here",
    m: { dl: "Download", boot: "Linux start", first: "Page opened to crash on screen", run: "Whole run", seek: "Last re-run to a moment", virt: "Time inside the program" },
    cut: (t, ms, same) => `Re-ran the program up to ${t}: it took ${ms}. ${same ? "The screen is identical to the recording up to that moment." : "The screen DIFFERS from the recording."}`,
    crash: "crash", fail: "failure", zoom: "The last moments before the crash, enlarged",
    st: { crash: "The crash", failT: "The failure", crashS: (w, f) => `${w ? `Goroutine ${w} ` : "The program "}stops at <code>${f}</code>.`, other: "At the same time", otherS: (w, f) => `${w ? `goroutine ${w}` : "another part of the program"} is in <code>${f}</code>. The two touch the same thing in an order that only happens sometimes.`,
      paused: "The goroutine that is interrupted", pausedS: (w, f, by) => `${w ? `Goroutine ${w}` : "A goroutine"} is paused in <code>${f}</code>${by ? `, called from <code>${by}</code>` : ""}, in the middle of its work.`, causePass: "Without this switch the run passes.", causesPass: "Remove any one of them and the run passes.",
      cause: (k, t) => `Moment ${k}: a thread switch at ${t}`, causes: (n, a, b) => `${n} thread switches between ${a} and ${b} decide it`, causesS: (x) => `Remove any one of them and the run ends ${x ? `differently: <code>${x}</code>` : "without this crash"}.`, causeS: (x) => `Without this switch the run ends ${x ? `differently: <code>${x}</code>` : "without this crash"}.`, see: "Show the moment", none: "No explanation in this capsule: the timeline and the console still show the whole run.",
      jumps: (a, b, r) => `Exhumo removed every thread switch it could: ${b} of the ${a} it started from are needed for this crash (${r} test runs).` },
    made: "Made with Exhumo.",
    about2: { title: "Report", seed: "Seed (timing recipe)", clock: "Clock", image: "Program image", size: "Capsule size", engine: "Engine", created: "Created", hash: "Expected fingerprint", runtime: "Runtime", snaps: "Embedded snapshots", format: "Format" },
    recClock: (why) => `This capsule cannot run in a browser yet: ${why}. Everything below is the reporter's recording: you can still scrub through it.`, recNoImage: "This capsule holds the program's fingerprint, not the program itself, so it cannot run here. Everything below is the reporter's recording.", recSmp: (why) => `This capsule runs several virtual CPUs, which needs a page with shared memory: ${why}. Everything below is the reporter's recording.`, coi: "Enabling shared memory for this page (one reload)…",
    sec: "s",
  },
  fr: {
    tag: "Rapport de bug cliquable", lead: "Cette page fait tourner le vrai programme dans votre navigateur et le montre planter exactement comme chez la personne qui a signalé le bug. Rien à installer.",
    screen: "L'écran du programme", idle: "Préparation d'un petit ordinateur dans cet onglet.", play: "Lecture", pause: "Pause", replayAgain: "Revoir", tocrash: "Aller au plantage", rerun: "Relancer jusqu'ici", runHere: "Le lancer ici",
    prep: "Préparation", prepS: "Téléchargement de Linux pour navigateur et du programme du rapport.", s1: "Télécharger le moteur et le programme", s2: "Démarrer Linux dans cet onglet", s3: "Faire tourner le programme avec le même minutage", s4: "Comparer le résultat avec celui du rapport",
    running: "Le programme tourne", runningS: "Même programme, même recette de minutage que chez la personne qui a signalé le bug.", verified: "Vérifié : exactement la même exécution que chez la personne qui a signalé le bug", verifiedS: (ms) => `Votre navigateur a fait tourner le programme, et il a affiché exactement la même chose, octet pour octet, en ${ms}.`,
    differ: "Différent du rapport", differS: "Le programme a tourné, mais son affichage diffère du rapport. Cela ne devrait pas arriver : signalez-le en précisant votre navigateur.",
    recOnly: "Voici l'enregistrement du rapport", recNoJspi: "Ce navigateur ne sait pas faire tourner le programme lui-même (il faut Chrome ou Edge 137 ou plus récent, sur ordinateur ou Android). Tout ce qui suit est l'enregistrement fait chez la personne qui a signalé le bug : vous pouvez le parcourir librement.", recMobile: "Sur téléphone, la page montre d'abord l'enregistrement. Touchez « Le lancer ici » pour faire tourner le programme sur ce téléphone (environ MB Mo à télécharger).",
    failLoad: "Impossible de charger le rapport", fpThis: "Ici", fpRep: "Rapport", fpSeed: "Seed", why: "Pourquoi ça plante", run: "Le refaire chez vous", copy: "Copier la commande", copied: "Copié", copyNo: "Copie refusée : sélectionnez le texte",
    agent: "Rapport complet (format pour agents)", about: "À propos de ce rapport", foot: "Rejeu déterministe : la même recette de minutage donne la même exécution, sur n'importe quelle machine.", measured: "Mesuré ici",
    m: { dl: "Téléchargement", boot: "Démarrage de Linux", first: "De l'ouverture de la page au plantage à l'écran", run: "Exécution complète", seek: "Dernière relance jusqu'à un instant", virt: "Temps dans le programme" },
    cut: (t, ms, same) => `Programme relancé jusqu'à ${t} en ${ms}. ${same ? "L'écran est identique à l'enregistrement jusqu'à cet instant." : "L'écran DIFFÈRE de l'enregistrement."}`,
    crash: "plantage", fail: "échec", zoom: "Les derniers instants avant le plantage, agrandis",
    st: { crash: "Le plantage", failT: "L'échec", crashS: (w, f) => `${w ? `La goroutine ${w} ` : "Le programme "}s'arrête dans <code>${f}</code>.`, other: "Au même moment", otherS: (w, f) => `${w ? `la goroutine ${w}` : "une autre partie du programme"} est dans <code>${f}</code>. Les deux touchent à la même chose, dans un ordre qui n'arrive que de temps en temps.`,
      paused: "La goroutine interrompue", pausedS: (w, f, by) => `${w ? `La goroutine ${w}` : "Une goroutine"} est mise en pause dans <code>${f}</code>${by ? `, appelée depuis <code>${by}</code>` : ""}, au milieu de son travail.`, causePass: "Sans ce changement, tout se passe bien.", causesPass: "Il suffit d'en retirer un seul pour que tout se passe bien.",
      cause: (k, t) => `Instant ${k} : un changement de tâche à ${t}`, causes: (n, a, b) => `${n} changements de tâche, entre ${a} et ${b}, décident de tout`, causesS: (x) => `Il suffit d'en retirer un seul pour que l'exécution se termine ${x ? `autrement : <code>${x}</code>` : "sans ce plantage"}.`, causeS: (x) => `Sans ce changement, l'exécution se termine ${x ? `autrement : <code>${x}</code>` : "sans ce plantage"}.`, see: "Voir l'instant", none: "Pas d'explication dans ce rapport : la frise et l'écran montrent quand même toute l'exécution.",
      jumps: (a, b, r) => `Exhumo a retiré tous les changements de tâche possibles : ${b} sur ${a} suffisent à provoquer ce plantage (${r} essais).` },
    made: "Fait avec Exhumo.",
    about2: { title: "Rapport", seed: "Seed (recette de minutage)", clock: "Horloge", image: "Image du programme", size: "Taille du rapport", engine: "Moteur", created: "Créé le", hash: "Empreinte attendue", runtime: "Environnement", snaps: "Instantanés intégrés", format: "Format" },
    recClock: (why) => `Ce rapport ne peut pas encore tourner dans un navigateur : ${why}. Tout ce qui suit est l'enregistrement fait chez la personne qui a signalé le bug : vous pouvez le parcourir librement.`, recNoImage: "Ce rapport ne contient que l'empreinte du programme, pas le programme lui-même : il ne peut pas tourner ici. Tout ce qui suit est l'enregistrement.", recSmp: (why) => `Ce rapport fait tourner plusieurs processeurs virtuels, ce qui demande une page avec mémoire partagée : ${why}. Tout ce qui suit est l'enregistrement.`, coi: "Activation de la mémoire partagée pour cette page (un rechargement)…",
    sec: "s",
  },
};
let S = T.en;
const jspi = typeof WebAssembly === "object" && typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function";
const phone = matchMedia("(max-width: 600px)").matches && (navigator.maxTouchPoints > 0);
const X = (window.EXHUMO = { state: "loading", metrics: {}, jspi, phone });
const fmtS = (ms) => `${(ms / 1000).toFixed(ms < 100000 ? 3 : 1)} ${S.sec}`;
const fmtDur = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} ${S.sec}`);
const fmtMB = (n) => (n / 1048576).toFixed(1);
const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
const unb64 = (t) => { t = t.trim(); if (Uint8Array.fromBase64) return Uint8Array.fromBase64(t); const s = atob(t), b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
const gunzip = async (b) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());

// ---------------------------------------------------------------- downloads with byte progress
const prog = { got: 0, need: 0 };
const showProg = () => { const p = prog.need ? Math.min(100, (prog.got / prog.need) * 100) : 0; $("bari").style.width = p.toFixed(1) + "%"; $("vs").textContent = prog.need ? `${S.prepS} ${fmtMB(Math.min(prog.got, prog.need))} / ${fmtMB(prog.need)} MB` : `${S.prepS} ${fmtMB(prog.got)} MB`; };
async function bytesOf(url, counted = true) {
  const r = await fetch(new URL(url, ROOT)); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const rd = r.body.getReader(), parts = []; let n = 0;
  for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; if (counted) { prog.got += value.length; showProg(); } }
  const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out;
}
const decode = (bytes, enc) => (enc === "b64" ? unb64(new TextDecoder().decode(bytes)) : bytes);

// ---------------------------------------------------------------- capsule
// ?capsule= and a split capsule's blob files: only files of this page's own directory, whatever the URL parser does
// with backslashes, tabs or encoded dots (a hostile capsule from another origin would run its text in this origin)
function sameDir(ref) {
  if (typeof ref !== "string" || /[\\\u0000-\u001f\u007f]|%2e|%5c|%2f/i.test(ref)) return false;
  try { const u = new URL(ref, ROOT); return u.origin === ROOT.origin && u.href.startsWith(ROOT.href) && !u.pathname.split("/").includes(".."); } catch { return false; }
}
const plainName = (f) => typeof f === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,159}$/.test(f) && !f.includes("..");
const httpUrl = (u) => (typeof u === "string" && /^https?:\/\/[^\s"'<>\\]+$/i.test(u) ? u : null);
const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
let CAPREF = "exhumo.capsule"; // the capsule file as the recipient has it: what "Run it yourself" names
async function loadCapsule(V, file) {
  // a dropped file's name goes into the printed command: one with a quote (PowerShell ends '...' there) is not used
  if (file) CAPREF = file.name && !/['\u2018-\u201b\u0000-\u001f]/.test(file.name) ? file.name : CAPREF;
  if (file) return parseBin(new Uint8Array(await file.arrayBuffer()));
  // ?capsule=: a path relative to this page (no other origin: the page checks what it loads, but loads only its own)
  const qp = new URLSearchParams(location.search).get("capsule");
  const ref = qp && sameDir(qp) ? qp : V.capsule || "capsule/capsule.json";
  CAPREF = /\.(exh|capsule)$/.test(ref) ? ref.split("/").pop() : ref;
  if (/\.(exh|capsule)$/.test(ref)) return parseBin(await bytesOf(ref, true));
  const r = await fetch(new URL(ref, ROOT)); if (!r.ok) throw new Error(`${ref}: HTTP ${r.status}`);
  const c = await r.json(); c._base = new URL(".", new URL(ref, ROOT)); return normalize(c);
}
function parseBin(b) {
  const magic = new TextDecoder().decode(b.subarray(0, 8));
  if (magic !== "EXHCAP01" && magic !== "EXHCAP02") throw new Error("not an Exhumo capsule (.capsule / .exh)");
  const n = new DataView(b.buffer, b.byteOffset).getUint32(8, true);
  const c = JSON.parse(new TextDecoder().decode(b.subarray(12, 12 + n))); c._payload = b.subarray(12 + n); return normalize(c);
}
/** exhumo.capsule/1 -> the /2 view: the image is one layer, its chunks are the blobs */
function normalize(c) {
  if (c.format === "exhumo.capsule/2") return c;
  const im = c.image || {}; c.blobs = {};
  const names = (im.chunks || []).map((ch, i) => { const k = `image.${String(i).padStart(3, "0")}`; c.blobs[k] = { size: ch.size, sha256: ch.sha256, offset: ch.offset, file: ch.file, enc: ch.enc }; return k; });
  c.image = { ...im, layers: [{ role: "image", size: im.size, sha256: im.sha256, embedded: !!im.embedded, chunks: names }] };
  return c;
}
async function blobOf(c, name) {
  const b = c.blobs[name]; if (!b) throw new Error(`the capsule has no ${name}`);
  if (c._payload) { if (!Number.isSafeInteger(b.offset) || !Number.isSafeInteger(b.size) || b.offset < 0 || b.size < 0 || b.offset + b.size > c._payload.length) throw new Error(`the capsule's ${name} lies outside the file`); return c._payload.subarray(b.offset, b.offset + b.size); }
  if (!plainName(b.file)) throw new Error(`the capsule's ${name} names a file outside its directory`);
  return decode(await bytesOf(new URL(b.file, c._base).href), b.enc);
}
async function imageOf(c) {
  const im = c.image; if (!im.embedded) throw new Error(im.layers?.some((L) => L.embedded) ? `this capsule carries its ${im.layers.find((L) => !L.embedded).role} layer by reference (made with --no-runtime): the browser cannot fetch it` : "this capsule holds only the image's hash");
  const parts = []; for (const L of im.layers) for (const k of L.chunks) parts.push(blobOf(c, k));
  const got = await Promise.all(parts);
  const out = new Uint8Array(im.size); let o = 0; for (const p of got) { out.set(p, o); o += p.length; }
  if ((await hex(out)) !== im.sha256) throw new Error("the program image did not arrive intact (SHA-256 differs)");
  return out;
}

// ---------------------------------------------------------------- timeline model
let C = null, TR = null, END = 1, LIVE = null, t = 0, playing = null, Z = null;
const VofN = (n) => { const a = C.trace?.vAt, e = fin(C.trace.every) || 256; if (!a?.length || fin(n) === null) return null; const i = Math.min(a.length - 1, Math.floor(n / e)); const v0 = fin(a[i]), v1 = fin(a[i + 1]) ?? v0; if (v0 === null) return null; return fin(v0 + ((n - i * e) / e) * (v1 - v0)); };
const textAt = (chunks, tt) => { let s = ""; for (const c of chunks) { if (c[1] > tt) break; s += c[2]; } return s; };
const PAN = /^(panic: |fatal error: |WARNING: DATA RACE|Segmentation fault|thread '.*' panicked|\s*--- FAIL: |\s+\S+_test\.go:\d+: )/;
function paint(text) {
  const frames = (C.explain?.race?.crashStack || []).slice(0, 6);
  const L = text.replace(/\t/g, "  ").replace(/\r?\n?KA_DONE[^\n]*$/, "").split(/\r?\n/).filter((l, i, a) => l || i < a.length - 1).slice(-400);
  $("term").innerHTML = L.map((l) => { const c = PAN.test(l) ? "pan" : /^\[|KA_DONE/.test(l) ? "k" : frames.some((f) => l.startsWith(f)) ? "hit" : /^(ok|PASS|DONE)\b/.test(l) ? "ok" : ""; return c ? `<span class="${c}">${esc(l)}</span>` : esc(l); }).join("\n");
  $("term").scrollTop = $("term").scrollHeight;
}
function seek(tt, { fromInput = false } = {}) {
  t = Math.max(0, Math.min(END, tt));
  paint(textAt(TR, t));
  const p = (t / END) * 100; $("head").style.left = p + "%"; $("done").style.width = p + "%"; if (!fromInput) $("scrub").value = Math.round((t / END) * 1000);
  $("now").textContent = fmtS(t);
  if (Z) { const zp = Math.max(0, Math.min(1, (t - Z.a) / (Z.b - Z.a))) * 100; $("zhead").style.left = zp + "%"; if (!fromInput) $("zscrub").value = Math.round(zp * 10); }
}
function marks() {
  END = Math.max(C.expected.vms || 1, TR.length ? TR[TR.length - 1][1] : 1);
  $("axend").textContent = fmtS(END);
  const seen = new Set(), h = [];
  for (const [, V, text] of TR) { if (!/\S/.test(text)) continue; const k = Math.round((V / END) * 400); if (seen.has(k)) continue; seen.add(k); h.push(`<div class="tick" style="left:${((V / END) * 100).toFixed(2)}%"></div>`); }
  const causes = (C.explain?.preemptions || []).map((p) => ({ ...p, V: p.n != null ? VofN(p.n) : null })).filter((p) => p.V != null);
  for (const p of causes) h.push(`<div class="cause" style="left:${((p.V / END) * 100).toFixed(2)}%"></div>`);
  const lab = C.expected.sig ? S.crash : S.fail;
  if (C.crash) h.push(`<div class="crash" style="left:${((C.crash.V / END) * 100).toFixed(2)}%"></div><div class="clab" style="left:${((C.crash.V / END) * 100).toFixed(2)}%">${esc(lab)} ${fmtS(C.crash.V)}</div>`);
  $("marks").innerHTML = h.join("");
  // zoom: the window from the first cause (or the last output before the crash) to the crash, when it is narrow on the main track
  const cv = C.crash?.V; const first = causes.length ? Math.min(...causes.map((p) => p.V)) : null;
  if (cv && first != null && (cv - first) / END < 0.08) {
    const pad = Math.max(2, (cv - first) * 0.25); Z = { a: Math.max(0, first - pad), b: Math.min(END, cv + pad) };
    let zt = $("ztrack"); if (!zt) { const d = document.createElement("div"); d.className = "tl"; d.innerHTML = `<div class="small" style="color:#A9B0BD" id="zl"></div><div class="track" id="ztrack"><div class="rail"></div><div id="zmarks"></div><div class="head" id="zhead"></div><input type="range" id="zscrub" min="0" max="1000" step="1" value="0" aria-label="zoom"></div><div class="axis"><span id="za"></span><span id="zb"></span></div>`; $("player").insertBefore(d, $("player").querySelector(".ctl")); zt = $("ztrack");
      $("zscrub").addEventListener("input", (e) => { stopPlay(); seek(Z.a + (+e.target.value / 1000) * (Z.b - Z.a), { fromInput: true }); }); }
    $("zl").textContent = S.zoom; $("za").textContent = fmtS(Z.a); $("zb").textContent = fmtS(Z.b);
    const zx = (V) => (((V - Z.a) / (Z.b - Z.a)) * 100).toFixed(2);
    $("zmarks").innerHTML = TR.filter((c) => c[1] >= Z.a && c[1] <= Z.b && /\S/.test(c[2])).map((c) => `<div class="tick" style="left:${zx(c[1])}%"></div>`).join("") + causes.map((p) => `<div class="cause" style="left:${zx(p.V)}%"></div>`).join("") + `<div class="crash" style="left:${zx(cv)}%"></div><div class="clab" style="left:${zx(cv)}%">${esc(lab)}</div>`;
  }
  return causes;
}

// ---------------------------------------------------------------- page text
function render(c) {
  S = T[(new URLSearchParams(location.search).get("lang")) || c.lang || ((navigator.language || "").startsWith("fr") ? "fr" : "en")] || T.en;
  document.documentElement.lang = S === T.fr ? "fr" : "en";
  for (const [id, k] of [["tag", "tag"], ["lead", "lead"], ["screen", "screen"], ["idle", "idle"], ["play", "play"], ["tocrash", "tocrash"], ["rerun", "rerun"], ["vt", "prep"], ["vs", "prepS"], ["s1", "s1"], ["s2", "s2"], ["s3", "s3"], ["s4", "s4"], ["wt", "why"], ["rt", "run"], ["copy", "copy"], ["at", "agent"], ["ct", "about"], ["ft", "foot"]]) if ($(id)) $(id).textContent = S[k];
  $("numbers").querySelector("h2").textContent = S.measured;
  document.title = c.title ? `${c.title.slice(0, 60)} · Exhumo` : document.title;
  $("title").textContent = c.title || "";
  const p = c.run.params;
  $("meta").innerHTML = [httpUrl(c.url) ? `<a href="${esc(c.url)}" rel="noopener noreferrer">${esc(c.url.replace(/^https?:\/\//, ""))}</a>` : "", `${esc(S.fpSeed)} <b>${esc(c.run.seed)}</b>`, `<span class="mono">${esc(c.expected.failure || c.expected.sig || c.expected.status)}</span>`].filter(Boolean).map((x) => `<span>${x}</span>`).join("");
  // "Run it yourself": commands on the capsule itself (the recipient has it, not the reporter's image file); a gallery
  // case replays from its published image
  const cq = /^[\w@%+=:,./-]+$/.test(CAPREF) ? CAPREF : `'${CAPREF.replace(/'/g, `'\\''`)}'`;
  $("cmd").textContent = /^(?:npx )?exhumo gallery replay [A-Za-z0-9][A-Za-z0-9_.-]{0,99}(?: --fixed)?$/.test(c.replay || "") && !c.replay.includes("..") ? c.replay.replace(/^npx exhumo/, "exhumo")
    : [`exhumo capsule verify ${cq}   # re-executes the run, checks the hash`, ...(c.image?.embedded === false ? [] : [`exhumo capsule unpack ${cq}   # the image back, with its replay command`])].join("\n");
  // story
  const st = S.st, r = c.explain?.race, items = [];
  const crashT = c.expected.sig ? st.crash : st.failT;
  const loc = (x) => esc(`${x.fn || "?"}${x.file ? ` (${x.file}:${x.line})` : ""}`);
  if (r?.crash && r.kind === "preemption") {
    if (c.crash) items.push(`<li class="c"><b>${esc(crashT)}, ${fmtS(c.crash.V)}</b><code>${esc(c.expected.failure || c.expected.sig || "")}</code></li>`);
    items.push(`<li class="p"><b>${esc(st.paused)}</b>${st.pausedS(esc(r.crash.who || ""), loc(r.crash), r.callers?.[0] ? loc(r.callers[0]) : null)}</li>`);
  } else if (r?.crash) items.push(`<li class="c"><b>${esc(crashT)}${c.crash ? `, ${fmtS(c.crash.V)}` : ""}</b>${st.crashS(esc(r.crash.who || ""), loc(r.crash))}</li>`);
  else if (c.crash) items.push(`<li class="c"><b>${esc(crashT)}, ${fmtS(c.crash.V)}</b><code>${esc(c.expected.failure || c.expected.sig || "")}</code></li>`);
  if (r?.other) items.push(`<li><b>${esc(st.other)}</b>${st.otherS(esc(r.other.who || ""), loc(r.other))}</li>`);
  const pre = (c.explain?.preemptions || []).map((q) => ({ ...q, V: q.n != null ? VofN(q.n) : null })).filter((q) => q.V != null).sort((a, b) => a.V - b.V);
  // consecutive moments with the same consequence are one step of the story, each moment still one button
  const groups = []; for (const q of pre) { const g = groups[groups.length - 1]; if (g && g.without === q.without && g.passes === q.passes) g.items.push(q); else groups.push({ without: q.without, passes: q.passes, items: [q] }); }
  let k = 0;
  for (const g of groups) {
    const a = g.items[0].V, b = g.items[g.items.length - 1].V;
    const head = g.items.length === 1 ? st.cause(k + 1, fmtS(a)) : st.causes(g.items.length, fmtS(a), fmtS(b));
    const btns = g.items.map((q) => `<button data-v="${esc(+q.V)}" aria-label="${esc(st.see)} ${esc(fmtS(q.V))}">${esc(fmtS(q.V))}</button>`).join(" ");
    items.push(`<li class="p"><b>${esc(head)}</b>${g.items.length === 1 ? (g.passes ? st.causePass : st.causeS(g.without ? esc(g.without) : null)) : (g.passes ? st.causesPass : st.causesS(g.without ? esc(g.without) : null))}<span class="mm">${esc(st.see)}: ${btns}</span></li>`);
    k += g.items.length;
  }
  if (c.explain?.jumps?.before) items.push(`<li><span class="small">${esc(st.jumps(c.explain.jumps.before, c.explain.jumps.after, c.explain.jumps.runs))}</span></li>`);
  if (!c.explain) items.push(`<li><span class="small">${esc(st.none)}</span></li>`);
  $("story").innerHTML = items.join("");
  $("agentt").textContent = c.explain?.text || ""; $("agent").classList.toggle("hide", !c.explain);
  const a = S.about2, sz = (c.image.size || 0);
  $("ctab").querySelector("tbody").innerHTML = [[a.title, c.title], [a.seed, c.run.seed], [a.hash, c.expected.hash], [a.clock, `${p.smp ? `exhumo-smp-1, ${p.smp.cpus} vCPUs, q ${p.smp.qmin}..${p.smp.qmax}` : `${p.clock}, chaos ${p.chaos}, jump ${p.jump}${p.pp ? `, --pp p=${p.pp.p} qmax=${p.pp.qmax}` : ""}${p.park ? `, park every ${p.park.every}` : ""}${p.at ? `, fork at ${p.at}` : ""}`}, mem ${p.mem} MiB`], ...(c.image.runtime ? [[a.runtime, `${c.image.runtime.lang} ${c.image.runtime.version}`]] : []), ...(c.snapshots ? [[a.snaps, `${c.snapshots.points.length}`]] : []), [a.format, c.format || "exhumo.capsule/1"], [a.image, `sha256:${c.image.sha256}`], [a.size, `${fmtMB(sz)} MB`], [a.engine, c.engine ? `unkernel ${c.engine.version}${c.engine.smpKernel ? `, SMP kernel ${c.engine.smpKernel}` : ""}` : "?"], [a.created, (c.created || "").slice(0, 10)]].map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("");
  // nothing is hosted by Exhumo yet: the page says nothing about a link, a tier or a retention period
  $("tier").textContent = S.made;
}
function fingerprint(h) {
  $("fp").innerHTML = `<dt>${esc(S.fpThis)}</dt><dd>${esc(h || "…")}</dd><dt>${esc(S.fpRep)}</dt><dd>${esc(C.expected.hash)}</dd><dt>${esc(S.fpSeed)}</dt><dd>${esc(C.run.seed)}</dd>`;
}
function metric(k, v) { X.metrics[k] = v; const rows = Object.entries(X.metrics).filter(([key]) => S.m[key]).map(([key, ms]) => `<tr><td>${esc(S.m[key])}</td><td>${esc(key === "virt" ? fmtS(ms) : fmtDur(ms))}</td></tr>`); $("ntab").querySelector("tbody").innerHTML = rows.join(""); $("numbers").classList.toggle("hide", !rows.length); }
const step = (id, cls) => { $(id).className = cls; };
const verdict = (cls, h, s) => { $("vcard").className = "card v " + cls; $("vt").textContent = h; $("vs").textContent = s; };

// ---------------------------------------------------------------- the engine
let ENG = null; // { kernel bytes, image bytes, sdk url }
function worker() { return new Worker(new URL("worker.js", import.meta.url), { type: "module" }); }
function runOnce({ stopAt = null, onChunks = null } = {}) {
  return new Promise((resolve, reject) => {
    const w = worker(); const t0 = performance.now();
    w.onmessage = (e) => { const m = e.data;
      if (m.type === "ready") { if (m.smp) { if (m.smp.rewritten) ENG.smpRw = m.smp.rewritten; X.smp = { sha: m.smp.sha, ms: m.smp.ms, cached: !m.smp.rewritten }; } w.postMessage({ type: "run", stopAt }); }
      else if (m.type === "out") onChunks?.(m.chunks);
      else if (m.type === "result") { w.terminate(); resolve({ ...m.r, wall: performance.now() - t0 }); }
      else if (m.type === "error") { w.terminate(); reject(new Error(m.message)); } };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message || "worker error")); };
    w.postMessage({ type: "init", sdk: ENG.sdk, kernel: ENG.kernel.slice(0), initrd: ENG.image, capsule: { seed: C.run.seed, args: C.run.args, params: C.run.params }, smpKernel: C.engine?.smpKernel || null, smpRewritten: ENG.smpRw || null });
  });
}
let busy = false;
const lock = (on) => { busy = on; for (const id of ["play", "tocrash", "rerun", "scrub"]) $(id).disabled = on; if ($("zscrub")) $("zscrub").disabled = on; };
async function prepare(V) {
  step("s1", "now"); verdict("", S.prep, S.prepS);
  const k = V.kernel || { file: "viewer/unkernel/unkernel.wasm.gz", gzip: true };
  // what is still to come: the engine (the capsule, with its embedded image, is already counted in prog.got)
  prog.need = prog.got + (k.gzSize || 6e6) + (C.image.embedded ? 0 : C.image.size);
  const t0 = performance.now();
  const sdk = new URL(V.sdk || "viewer/unkernel/web.mjs", ROOT).href;
  const warm = Promise.all(["web.mjs", "_chunks/core.mjs", "_chunks/client.mjs"].map((u) => fetch(new URL(u, sdk)).then((r) => r.arrayBuffer()).catch(() => null)));
  const [kz, image] = await Promise.all([bytesOf(k.file).then((b) => decode(b, k.enc)), imageOf(C), warm]);
  const kernel = k.gzip ? await gunzip(kz) : kz;
  if (k.sha256 && (await hex(kernel)) !== k.sha256) throw new Error("the engine did not arrive intact (SHA-256 differs)");
  ENG = { kernel, image, sdk }; metric("dl", performance.now() - t0); step("s1", "done"); $("bar").classList.add("hide");
}
async function liveRun() {
  lock(true); stopPlay();
  step("s2", "now"); verdict("", S.running, S.runningS); fingerprint(null);
  const live = []; let firstCrash = null, booted = false;
  const sig = C.expected.sig;
  TR = live; seek(0);
  const r = await runOnce({ onChunks: (cs) => {
    if (!booted) { booted = true; step("s2", "done"); step("s3", "now"); }
    for (const c of cs) live.push(c);
    const tt = live[live.length - 1][1];
    if (firstCrash === null && C.crash && tt >= C.crash.V) { firstCrash = performance.now(); metric("first", firstCrash); }
    seek(tt);
  } });
  metric("boot", r.ms.boot); metric("run", r.ms.total); metric("virt", r.vms);
  step("s2", "done"); step("s3", "done"); step("s4", "now");
  const sameText = textAt(live, Infinity) === textAt(C.trace?.chunks || [], Infinity);
  const ok = r.hash === C.expected.hash && sameText;
  X.result = { hash: r.hash, expected: C.expected.hash, sameTimeline: sameText, reads: r.reads, expectedReads: C.expected.reads, status: r.status, ms: r.ms, engine: r.engine || "clock1", wall: r.wall, smp: X.smp || null, smpStats: r.smpStats || null };
  fingerprint(r.hash);
  step("s4", ok ? "done" : "fail");
  if (ok) verdict("ok", S.verified, S.verifiedS(fmtDur(r.wall))); else verdict("bad", S.differ, S.differS);
  LIVE = live; TR = live; X.state = ok ? "verified" : "different";
  seek(C.crash ? (C.crash.Vend ?? C.crash.V) : END); lock(false); $("play").textContent = S.replayAgain;
}
async function rerunTo(tt) {
  if (busy || !ENG) return; lock(true); stopPlay();
  // the clock read of that moment: the last output piece at or before tt, cut just after it
  let n = 1; for (const c of TR) { if (c[1] > tt) break; n = c[0] + 1; }
  const a = C.trace.vAt, e = C.trace.every || 256; if (a?.length) { let i = 0; while (i < a.length - 1 && a[i + 1] <= tt) i++; n = Math.max(n, i * e + 1); }
  const want = TR.filter((c) => c[0] < n).map((c) => c[2]).join("");
  const t0 = performance.now(); const got = [];
  try {
    const r = await runOnce({ stopAt: { reads: n }, onChunks: (cs) => { for (const c of cs) got.push(c); paint(got.map((c) => c[2]).join("")); } });
    const ms = performance.now() - t0; const text = got.filter((c) => c[0] < n).map((c) => c[2]).join("");
    const same = text === want; metric("seek", ms); X.lastSeek = { reads: n, V: r.vms, ms, same };
    $("vs").textContent = S.cut(fmtS(r.vms), fmtDur(ms), same);
    paint(text); $("now").textContent = fmtS(r.vms);
  } catch (e) { $("vs").textContent = String(e.message || e); }
  lock(false);
}

// ---------------------------------------------------------------- playback of the run's timeline (1x virtual time)
function stopPlay() { if (playing) { cancelAnimationFrame(playing.raf); playing = null; $("play").textContent = S.play; } }
function play() {
  if (playing) return stopPlay();
  if (t >= END - 1) seek(0);
  const t0 = performance.now(), from = t;
  const tick = () => { const tt = from + (performance.now() - t0); seek(tt); if (tt >= END) { stopPlay(); $("play").textContent = S.replayAgain; return; } playing.raf = requestAnimationFrame(tick); };
  playing = { raf: requestAnimationFrame(tick) }; $("play").textContent = S.pause;
}

// ---------------------------------------------------------------- start
async function start(file = null) {
  let V = {};
  try { const r = await fetch(new URL("viewer.json", ROOT)); if (r.ok) V = await r.json(); } catch {}
  try { C = await loadCapsule(V, file); } catch (e) { $("title").textContent = T.en.failLoad; $("lead").textContent = String(e.message || e); X.state = "error"; X.error = String(e.message || e); return; }
  X.capsule = { title: C.title, hash: C.expected.hash };
  render(C);
  TR = C.trace?.chunks || []; marks(); seek(C.crash ? (C.crash.Vend ?? C.crash.V) : END);
  fingerprint(null); $("numbers").classList.add("hide");
  $("scrub").disabled = false; $("play").disabled = false; $("tocrash").disabled = !C.crash;
  $("scrub").addEventListener("input", (e) => { stopPlay(); seek((+e.target.value / 1000) * END, { fromInput: true }); });
  $("play").onclick = play;
  $("tocrash").onclick = () => { stopPlay(); seek(C.crash.Vend ?? C.crash.V); };
  $("rerun").onclick = () => rerunTo(t);
  $("story").addEventListener("click", (e) => { const b = e.target.closest("button[data-v]"); if (b) { stopPlay(); seek(+b.dataset.v); $("player").scrollIntoView({ behavior: "smooth", block: "start" }); } });
  $("copy").onclick = async () => { try { await navigator.clipboard.writeText($("cmd").textContent); $("copy").textContent = S.copied; } catch { $("copy").textContent = S.copyNo; } };
  const recording = (msg) => { verdict("", S.recOnly, msg); $("bar").classList.add("hide"); $("steps").classList.add("hide"); X.state = "recording"; X.why = msg; };
  const why = browserSupport(C.run.params);
  if (why) return recording(S.recClock(why));
  if (!jspi) return recording(S.recNoJspi);
  if (!C.image.embedded) return recording(S.recNoImage);
  if (engineOf(C.run.params) === "smp" && !crossOriginIsolated) {
    // shared memory needs COOP/COEP: the bundle's service worker adds them on hosts that do not (one reload)
    const sw = await coi();
    if (sw === "reload") { verdict("", S.recOnly, S.coi); X.state = "loading"; return; }
    return recording(S.recSmp(sw || "the page is not cross-origin isolated (serve it with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp)"));
  }
  const go = async () => {
    // live run ahead: keep the player still and its controls off until the engine has run it (no early playback)
    lock(true); seek(0);
    try { await prepare(V); await liveRun(); $("rerun").disabled = false; }
    catch (e) { verdict("bad", S.differ, String(e.message || e)); X.state = "error"; X.error = String(e.message || e); lock(false); }
  };
  if (phone && !/[?&]run=1/.test(location.search)) {
    verdict("", S.recOnly, S.recMobile.replace("MB", fmtMB((V.kernel?.gzSize || 6e6) + C.image.size)));
    $("bar").classList.add("hide"); $("steps").classList.add("hide"); X.state = "recording";
    $("rerun").textContent = S.runHere; $("rerun").disabled = false; $("rerun").onclick = () => { $("rerun").textContent = S.rerun; $("rerun").onclick = () => rerunTo(t); $("bar").classList.remove("hide"); $("steps").classList.remove("hide"); go(); };
    return;
  }
  go();
}
/** register coi-sw.js (COOP/COEP on every response of this directory) and reload once; -> "reload" | why not */
async function coi() {
  if (!("serviceWorker" in navigator) || !isSecureContext) return "this page is not served over https or from localhost, so it cannot be made cross-origin isolated here";
  if (sessionStorage.getItem("exhumo-coi")) return "the service worker that enables shared memory did not take effect (the host may send its own headers): serve the page with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp";
  try {
    await navigator.serviceWorker.register(new URL("coi-sw.js", ROOT), { scope: ROOT.pathname });
    const up = await Promise.race([navigator.serviceWorker.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 8000))]);
    if (!up) return "the service worker that enables shared memory did not start (service workers may be disabled here): serve the page with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp";
    sessionStorage.setItem("exhumo-coi", "1"); // one reload: the page then loads under the worker, isolated
    location.reload(); return "reload";
  } catch (e) { return `the service worker could not be installed (${e.message || e})`; }
}
// a capsule file dropped on the page replaces the one it was opened with
addEventListener("dragover", (e) => { e.preventDefault(); document.body.classList.add("drop"); });
addEventListener("dragleave", () => document.body.classList.remove("drop"));
addEventListener("drop", (e) => { e.preventDefault(); document.body.classList.remove("drop"); const f = e.dataTransfer?.files?.[0]; if (f) location.hash = "", start(f); });
start();
