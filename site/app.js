{
  // Exhumo Crash Atlas search page. Everything runs here: the index is inline, the engine is inline, and the page
  // makes no network request (the static site also sets a Content-Security-Policy with connect-src 'none').
  const A = window.ExhumoAtlas;
  const INDEX = JSON.parse(document.getElementById("atlas-index").textContent);
  const EXAMPLES = JSON.parse(document.getElementById("atlas-examples").textContent);
  const MODE = document.documentElement.dataset.mode || "site";
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const T = {
    en: { title: "Is this crash a known bug?", lead: "Paste a Go panic, a goroutine dump, a data race report or a failing test. The Crash Atlas tells you if Exhumo has already reproduced it, what causes it, which versions are affected, the fix, and the exact command to replay it.", privacy: "<b>Your trace never leaves this page.</b> The atlas and the matching engine are inside this file: nothing is uploaded, logged or stored. Paste production traces safely.", paste: "Your stack trace", ph: "panic: send on closed channel\n\ngoroutine 112 [running]:\n…", examples: "Real examples from public issues:", clear: "Clear", waiting: "Paste a trace to search", waitingSub: "Results appear as you paste. Go first; Python and Node.js tracebacks work too.", conf: "confidence", closest: "closest match", cands: "Other candidates", stack: "Your stack, as Exhumo reads it", stackKey: "blue: frames this family also has; red dot: where it crashed", copy: "Copy", copied: "Copied", failed: "Select and copy", page: "Family page", howT1: "Function names, not line numbers", howP1: "Addresses, arguments, line numbers, paths, goroutine ids, closure numbers and vendored prefixes are removed, so a trace from another version or build still matches.", howT2: "Precision first", howP2: "Two different runtime errors are never the same bug, a version after the fix is only “related”, and when nothing matches the answer is “new”, not a guess.", howT3: "Every family was reproduced", howP3: "A family is in the atlas because Exhumo replayed it deterministically (same seed, same hash) and, where shown, proved the fix. That evidence is what a text search cannot give you.", sFam: "public families", sP: "precision on real issue traces", sR: "recall on real issue traces", sMs: "per search, in your browser", foot: "Exhumo Crash Atlas. Examples are excerpts from public GitHub issues, linked from each button.", read: "read as", related: "Closest family", none: "No family is close." },
    fr: { title: "Ce plantage est\u2011il un bug connu ?", lead: "Collez une panique Go, un dump de goroutines, un rapport de data race ou un test en échec. L'atlas vous dit si Exhumo l'a déjà reproduit, d'où il vient, quelles versions sont touchées, le correctif et la commande exacte pour le rejouer.", privacy: "<b>Votre trace ne quitte jamais cette page.</b> L'atlas et le moteur de recherche sont dans ce fichier : rien n'est envoyé, journalisé ni conservé. Vous pouvez coller des traces de production.", paste: "Votre trace", ph: "panic: send on closed channel\n\ngoroutine 112 [running]:\n…", examples: "Exemples réels tirés de tickets publics :", clear: "Effacer", waiting: "Collez une trace pour chercher", waitingSub: "Le résultat s'affiche dès que vous collez. Go d'abord ; les traces Python et Node.js fonctionnent aussi.", conf: "confiance", closest: "plus proche", cands: "Autres candidats", stack: "Votre pile, telle qu'Exhumo la lit", stackKey: "bleu : fonctions que cette famille a aussi ; point rouge : là où ça a planté", copy: "Copier", copied: "Copié", failed: "Sélectionnez et copiez", page: "Page de la famille", howT1: "Des noms de fonctions, pas des numéros de ligne", howP1: "Adresses, arguments, numéros de ligne, chemins, identifiants de goroutine, numéros de closures et préfixes vendor sont retirés : une trace d'une autre version ou d'un autre build correspond quand même.", howT2: "La précision d'abord", howP2: "Deux erreurs différentes du runtime ne sont jamais le même bug, une version postérieure au correctif est seulement « proche », et sans correspondance la réponse est « nouveau », pas une supposition.", howT3: "Chaque famille a été reproduite", howP3: "Une famille est dans l'atlas parce qu'Exhumo l'a rejouée de façon déterministe (même graine, même empreinte) et, quand c'est indiqué, a prouvé le correctif. Cette preuve, une recherche textuelle ne peut pas vous la donner.", sFam: "familles publiques", sP: "précision sur de vraies traces de tickets", sR: "rappel sur de vraies traces de tickets", sMs: "par recherche, dans votre navigateur", foot: "Exhumo Crash Atlas. Les exemples sont des extraits de tickets GitHub publics, liés depuis chaque bouton.", read: "lu comme", related: "Famille la plus proche", none: "Aucune famille n'est proche." },
  };
  let lang = "en";
  try { const s = localStorage.getItem("exhumo-lang"); if (s === "fr" || s === "en") lang = s; else if ((navigator.language || "").startsWith("fr")) lang = "fr"; } catch {}

  const ta = $("#trace"), out = $("#result");
  function applyLang() {
    document.documentElement.lang = lang;
    for (const el of document.querySelectorAll("[data-t]")) el.innerHTML = T[lang][el.dataset.t];
    ta.placeholder = T[lang].ph;
    for (const b of document.querySelectorAll(".lang button")) b.setAttribute("aria-pressed", String(b.dataset.lang === lang));
    $("#exs").innerHTML = EXAMPLES.map((e, i) => `<button class="ex" type="button" data-i="${i}" title="${esc(e.url)}">${esc(e.label[lang])}</button>`).join("");
    run();
  }

  const famLink = (f) => (MODE === "site" && !f.vis ? `families/${esc(f.slug)}.html` : f.issue?.url ? esc(f.issue.url) : null);
  const aff = (f, u) => { const a = f.aff || {}; const p = []; if (a.firstBad) p.push(`${u.firstBad} <b>${esc(a.firstBad)}</b>`); if (a.lastBad || a.lastBadSeen) p.push(`${u.lastBad} <b>${esc(a.lastBad || a.lastBadSeen)}</b>`); if (a.firstFixed || a.firstFixedTested) p.push(`${u.firstFixed} <b>${esc(a.firstFixed || a.firstFixedTested)}</b>`); return p.join(" · ") || esc(u.unknown); };
  const cmdBox = (c) => `<div class="cmd"><pre>${esc(c)}</pre><button type="button" class="cp" data-c="${esc(c)}">${T[lang].copy}</button></div>`;

  function strata(r, f) {
    const fr = r.query.frames || []; if (!fr.length) return "";
    const fams = new Set((f?.sigs || []).flatMap((s) => (s.g || []).flatMap((g) => g.slice(1))));
    const fnk = (k) => k.split(".").slice(-2).join("."); const famFn = new Set([...fams].map(fnk));
    const rows = fr.slice(0, 8).map((k, i) => { const c = fams.has(k) ? "hit" : famFn.has(fnk(k)) ? "near" : ""; return `<div class="st ${c} ${i === 0 ? "top" : ""}" style="padding-right:${Math.min(40, i * 4)}%"><div class="bar" title="${esc(k)}">${esc(k)}</div><span class="find"></span></div>`; }).join("");
    return `<div><h3>${T[lang].stack}</h3><p class="hint">${T[lang].stackKey}</p><div class="strata">${rows}</div></div>`;
  }

  function render(r) {
    const u = A.UI[lang];
    if (!r) { out.className = "card k-empty"; out.innerHTML = `<div class="vhead"><span class="dot"><i></i></span><div class="verdict">${T[lang].waiting}</div><div class="vsub">${T[lang].waitingSub}</div></div>`; return; }
    const m = r.matches[0]; const f = m?.family; const k = r.verdict;
    const color = k === "known" ? "var(--blue)" : k === "related" ? "var(--amber)" : "var(--red)";
    let h = `<div class="vhead"><span class="dot"><i></i></span><div class="verdict">${esc(u[k])}</div><div class="vsub">${esc(k === "known" ? u.knownLead : k === "related" ? u.relatedLead : u.newLead)}</div><div class="conf"><b>${Math.round(r.confidence * 100)}%</b>${k === "new" ? T[lang].closest : T[lang].conf}</div></div><div class="meter" style="color:${color}"><span style="width:${Math.round(r.confidence * 100)}%"></span></div><div class="body">`;
    if (f && k !== "new") {
      const link = famLink(f); const rc = A.reproduceCommands(f); const pr = A.proofOf(f, lang);
      h += `<div class="fam">${k === "related" ? `<span class="hint">${T[lang].related}</span><br>` : ""}${link ? `<a href="${link}">${esc(f.t)}</a>` : esc(f.t)}</div>`;
      if (pr.length) h += `<ul class="badges">${pr.map((p) => `<li class="${p.k === "upstream" ? "up" : ""}">${esc(p.text)}</li>`).join("")}</ul>`;
      h += `<dl class="facts"><dt>${u.cause}</dt><dd>${esc(A.causeOf(f, lang))}</dd>`;
      if (f.lib) h += `<dt>${u.affected}</dt><dd><code>${esc(f.lib)}</code> ${aff(f, u)}${m.versionCheck ? `<br><span class="hint">${u.yourVersion}: <code>${esc(m.versionCheck.yours)}</code> (${esc(m.versionCheck.status)})</span>` : ""}</dd>`;
      if (f.fix) h += `<dt>${u.fix}</dt><dd>${esc([f.fix.ref, f.fix.commit && !String(f.fix.ref || "").includes(f.fix.commit) ? "commit " + f.fix.commit : ""].filter(Boolean).join(", "))}</dd>`;
      if (f.issue?.url) h += `<dt>${u.issue}</dt><dd><a href="${esc(f.issue.url)}">${esc(f.issue.ref || f.issue.url)}</a></dd>`;
      h += `</dl><div><h3>${u.reproduce}</h3></div>${rc.gallery ? cmdBox(rc.gallery) : ""}${rc.replay ? cmdBox(rc.replay) : ""}${cmdBox(rc.hunt)}`;
      if (m.why?.length) h += `<div><h3>${u.why}</h3><ul class="why">${m.why.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>`;
    } else {
      h += `<div><h3>${u.capture}</h3></div>${A.captureSteps({ tests: r.query.tests }).map(cmdBox).join("")}`;
      if (!m) h += `<p class="hint">${T[lang].none}</p>`;
    }
    h += strata(r, k === "new" ? null : f);
    const rest = r.matches.slice(k === "new" ? 0 : 1, 5);
    if (rest.length) h += `<div><h3>${T[lang].cands}</h3><div class="cands">${rest.map((c) => { const l = famLink(c.family); return `<div class="cand ${c.verdict !== "new" ? "on" : ""}">${l ? `<a href="${l}" title="${esc(c.family.t)}">${esc(c.id)}</a>` : `<span class="id">${esc(c.id)}</span>`}<div class="m"><span style="width:${Math.round(c.score * 100)}%"></span></div><span class="v">${c.score.toFixed(2)}</span></div>`; }).join("")}</div></div>`;
    h += `<p class="hint">${T[lang].read}: ${esc(r.query.lang)}${r.query.crashType ? " · " + esc(r.query.crashType) : ""}${r.query.notes?.length ? " · " + esc(r.query.notes.join(", ")) : ""} · ${r.ms} ms</p></div>`;
    out.className = `card k-${k}`; out.innerHTML = h;
  }

  let timer = null;
  function run() { const t = ta.value; if (!t.trim()) return render(null); render(A.search(INDEX, t, { k: 6 })); }
  ta.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(run, 120); });
  $("#clear").addEventListener("click", () => { ta.value = ""; run(); ta.focus(); });
  $("#exs").addEventListener("click", (e) => { const b = e.target.closest("button[data-i]"); if (!b) return; ta.value = EXAMPLES[+b.dataset.i].text; run(); if (window.matchMedia("(max-width: 860px)").matches) out.scrollIntoView({ behavior: "smooth", block: "start" }); });
  for (const b of document.querySelectorAll(".lang button")) b.addEventListener("click", () => { lang = b.dataset.lang; try { localStorage.setItem("exhumo-lang", lang); } catch {} applyLang(); });
  out.addEventListener("click", async (e) => { const b = e.target.closest("button.cp"); if (!b) return; try { await navigator.clipboard.writeText(b.dataset.c); b.textContent = T[lang].copied; } catch { b.textContent = T[lang].failed; } setTimeout(() => { b.textContent = T[lang].copy; }, 1600); });
  $("#sFam").textContent = INDEX.n;
  ta.value = EXAMPLES[0].text;
  applyLang();
}
