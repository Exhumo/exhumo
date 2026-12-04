// exhumo ui front-end: hash routes over the read-only JSON API of lib/ui-server.mjs.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const view = $("view");
  const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const enc = encodeURIComponent;
  const api = (path) => fetch(path, { credentials: "same-origin" }).then(async (r) => { if (!r.ok) throw new Error((await r.text()) || r.statusText); return r.headers.get("content-type")?.includes("json") ? r.json() : r.text(); });
  const ago = (t) => { if (!t) return ""; const s = (Date.now() - t) / 1000; return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }); };
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const cmd = (c) => `<div class="cmd"><code>${esc(c)}</code><button type="button" class="copy" data-copy="${esc(c)}">Copy</button></div>`;
  const rib = (r) => `<span class="rib" aria-hidden="true">${r.slice(0, 200).map(([, k]) => `<i class="${k}"></i>`).join("")}</span>`;
  const short = (p) => String(p || "").replace(/^\.\//, "").split("/").pop();
  const locBtn = (l, text) => l && l.file ? `<button type="button" class="loc" data-file="${esc(l.file)}" data-line="${esc(l.line)}">${esc(text || `${short(l.file)}:${l.line}`)}</button>` : l && l.path ? `<span class="loc">${esc(text || `${short(l.path)}:${l.line}`)}</span>` : "";
  const fnName = (f) => String(f || "").replace(/^.*\//, "");
  let INDEX = null;

  document.addEventListener("click", (e) => {
    const c = e.target.closest("button.copy");
    if (c) { const t = c.dataset.copy; const done = () => { c.textContent = "Copied"; c.dataset.done = "1"; setTimeout(() => { c.textContent = "Copy"; delete c.dataset.done; }, 1600); };
      if (navigator.clipboard) navigator.clipboard.writeText(t).then(done, () => selectIn(c)); else selectIn(c); return; }
    const l = e.target.closest("button.loc"); if (l) { peek(l.dataset.file, +l.dataset.line); return; }
  });
  const selectIn = (btn) => { const code = btn.parentElement.querySelector("code"); const r = document.createRange(); r.selectNodeContents(code); const s = getSelection(); s.removeAllRanges(); s.addRange(r); btn.textContent = "Press Ctrl+C"; };

  // ---- source peek: a few lines around a file:line of the project, read through the API
  async function srcBlock(file, line) {
    const s = await api(`/api/source?file=${enc(file)}&line=${line}`);
    return `<div class="src" role="region" aria-label="${esc(s.file)} around line ${s.line}">${s.lines.map((l, i) => `<div class="${s.from + i === s.line ? "at" : ""}"><span>${s.from + i}</span><span>${esc(l) || " "}</span></div>`).join("")}</div>`;
  }
  async function peek(file, line) {
    $("peek-t").textContent = `${file}:${line}`;
    try { $("peek-c").outerHTML = `<div id="peek-c">${await srcBlock(file, line)}</div>`; } catch (e) { $("peek-c").outerHTML = `<pre id="peek-c">${esc(e.message)}</pre>`; }
    $("peek").hidden = false; $("peek-x").focus();
  }
  $("peek-x").onclick = () => { $("peek").hidden = true; };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("peek").hidden = true; });

  // ---- home: every run in the project
  function home(ix) {
    // failing seeds of real hunts only: the runs of fix checks and certificates (their probes too) are not hunts
    const failing = ix.hunts.filter((h) => h.kind === "hunt").reduce((s, h) => s + h.matched, 0);
    const huntTitle = (h) => h.tests.length ? h.tests.join(", ") : h.label;
    const hunts = ix.hunts.filter((h) => h.kind === "hunt").map((h) => `<li><a class="row" href="#/run/${enc(h.id)}"><span><span class="t">${esc(huntTitle(h))}</span><span class="s">${esc(h.label)}${h.kind !== "hunt" ? ` (${esc(h.kind.replace("verify-", "fix check, "))} build)` : ""}</span></span>${rib(h.ribbon)}<span class="n">${h.matched ? `<span class="bad">${h.matched} of ${h.runs} fail</span>` : `${h.runs} pass`}<small>${esc(ago(h.created))}</small></span></a></li>`).join("");
    const ver = ix.verifies.map((v) => `<li><a class="row" href="#/verify/${enc(v.id)}"><span><span class="t">${v.verdict === "fixed" ? "Fixed" : v.verdict === "not-fixed" ? "Not fixed" : "Inconclusive"}: ${v.fixedFailing.length} of ${v.fixedRuns ?? "?"} runs fail on the fixed build</span><span class="s">${esc(v.fixedInitrd || v.id)}</span></span><span></span><span class="n ${v.verdict === "fixed" ? "good" : "bad"}">${esc(v.verdict)}<small>${esc(ago(v.created))}</small></span></a></li>`).join("");
    const exs = ix.explains.map((x) => `<li><a class="row" href="#/explain/${enc(x.id)}"><span><span class="t">Why seed ${esc(x.seed)} fails</span><span class="s">${esc((x.sig || "").split("|")[1] || x.sig)}</span></span><span class="mid">${x.dataRace ? `data race${x.victim?.who ? `: goroutines G${esc(x.victim.who)}${x.victim.otherWho && x.victim.otherWho !== x.victim.who ? ` and G${esc(x.victim.otherWho)}` : ""}` : ""}${x.victim?.path ? ` at ${esc(short(x.victim.path))}:${esc(x.victim.line)}` : ""}` : x.victim ? `${esc(x.victim.who)} interrupted in ${esc(fnName(x.victim.fn))} (${esc(short(x.victim.path))}:${esc(x.victim.line)})` : x.plain ? "fails without any preemption" : ""}</span><span class="n">${x.dataRace && !x.essential ? "race detector" : plural(x.essential, "jump")}<small>${esc(ago(x.created))}</small></span></a></li>`).join("");
    const recs = ix.recordings.map((r) => `<li><a class="row" href="#/rec/${enc(r.id)}"><span><span class="t">Seed ${esc(r.seed)}, recorded</span><span class="s">${esc(r.name)}</span></span><span class="mid">${plural(r.probes, "goroutine probe")}, hash ${esc(r.hash)}${r.sameAsHunt ? " (same as the hunt)" : r.sameAsHunt === false ? " (not the hunted run)" : ""}</span><span class="n ${r.status === "ok" ? "" : "bad"}">${esc(r.status)}<small>${esc(ago(r.created))}</small></span></a></li>`).join("");
    const caps = (ix.capsules || []).map((c) => `<li><div class="row"><span><span class="t">${esc(c.title || `Seed ${c.seed}`)}</span><span class="s">${esc(c.id)}${c.viewer ? ` · viewer: ${esc(c.viewer)} (serve its folder, e.g. python3 -m http.server)` : ""}</span></span><span class="mid">seed ${esc(c.seed)}, ${esc(c.clock)}${c.mode === "fork" ? ", fork" : ""}${c.runtime ? `, ${esc(c.runtime)}` : ""}, hash ${esc(c.hash)}${c.seeds ? `, +${c.seeds} seeds` : ""}${c.snapshots ? `, ${c.snapshots} snapshots` : ""}${c.browser ? ", replays in the browser" : ""}</span> <span class="n ${c.status === "ok" ? "" : "bad"}">${esc(c.status)}<small>${esc(ago(c.created))}</small></span></div></li>`).join("");
    const certs = (ix.certificates || []).map((c) => `<li><div class="row"><span><span class="t">${c.proven ? "PROVEN" : c.level === "passes" ? "NOT PROVEN (passes)" : "NOT CERTIFIED"}${c.test ? `: ${esc(c.test)}` : ""}</span><span class="s">${esc(c.id)}/certificate.json · check: exhumo check-cert ${esc(c.id)}/certificate.json</span></span> <span class="mid">buggy ${esc(c.buggy)} fail, fixed ${esc(c.fixed)} fail</span> <span class="n ${c.proven ? "good" : "bad"}">${esc(c.level)}<small>${esc(ago(c.created))}</small></span></div></li>`).join("");
    const bun = ix.bundles.map((b) => `<li><a class="row" href="#/bundle/${enc(b.id)}"><span><span class="t">${esc(b.tests.map((t) => t.test).join(", "))}</span><span class="s">${esc(b.id)}</span></span><span></span><span class="n">${b.tests.filter((t) => t.found).length} reproduced<small>${esc(ago(b.created))}</small></span></a></li>`).join("");
    const none = !ix.hunts.length && !ix.explains.length && !ix.verifies.length;
    view.innerHTML = `<h1>${none ? `Nothing hunted in ${esc(ix.name)} yet` : `${esc(ix.name)}: ${failing ? `${plural(failing, "failing seed")} to look at` : "no failing seed"}`}</h1>
      <p class="lede">${none ? "Hunt from this directory and the runs appear here. Each failing seed is a schedule you can replay, explain and check a fix against." : `${plural(ix.hunts.filter((h) => h.kind === "hunt").length, "hunt")}, ${plural(ix.explains.length, "explain report")}, ${plural(ix.verifies.length, "fix check")} and ${plural(ix.recordings.length, "recording")}${ix.certificates?.length ? ` and ${plural(ix.certificates.length, "certificate")}` : ""}, read from <code>.exhumo/</code> under <code>${esc(ix.root)}</code>.`}</p>
      ${none ? `<div class="empty"><p>Find flaky Go tests in this module:</p>${cmd("exhumo flaky --seeds 1..20 -- go test ./...")}</div>` : ""}
      ${hunts ? `<h2>Hunts</h2><ul class="rows">${hunts}</ul>` : ""}
      ${ver ? `<h2>Fix checks</h2><p class="lede">exhumo verify-fix; the runs it made for itself (its schedule probe included) are part of each fix check, not hunts.</p><ul class="rows">${ver}</ul>` : ""}
      ${certs ? `<h2>Certificates</h2><p class="lede">exhumo certify; the runs it made for itself are part of each certificate, not hunts.</p><ul class="rows">${certs}</ul>` : ""}
      ${exs ? `<h2>Explain reports</h2><ul class="rows">${exs}</ul>` : ""}
      ${recs ? `<h2>Recordings</h2><ul class="rows">${recs}</ul>` : ""}
      ${bun ? `<h2>Proof bundles</h2><ul class="rows">${bun}</ul>` : ""}
      ${caps ? `<h2>Capsules</h2><p class="lede">One run each (exhumo.capsule): <code>exhumo capsule verify &lt;file&gt;</code> re-executes it.</p><ul class="rows">${caps}</ul>` : ""}
      ${ix.replays.length ? `<h2>Replays</h2><ul class="rows">${ix.replays.map((h) => `<li><a class="row" href="#/run/${enc(h.id)}"><span><span class="t">Replay of seed ${esc(h.ribbon[0]?.[0])}</span><span class="s">${esc(h.label)}</span></span>${rib(h.ribbon)}<span class="n">${h.fail ? `<span class="bad">fails</span>` : "passes"}<small>${esc(ago(h.created))}</small></span></a></li>`).join("")}</ul>` : ""}`;
  }

  // ---- one hunt: the seed ribbon, the selected seed, every seed
  async function run(id, seedSel) {
    const h = await api(`/api/hunt?id=${enc(id)}`);
    const r0 = h.results.filter((r) => !r.rep);
    const fails = r0.filter((r) => r.status !== "ok");
    const sel = r0.find((r) => r.seed === +seedSel) || fails[0] || r0[0];
    const p = h.run.params || {};
    const title = h.kind === "replay" ? `Replay of seed ${sel?.seed}: ${sel?.status === "ok" ? "passes" : "fails"}` : fails.length ? `${h.tests.join(", ") || "The program"} ${fails.length === r0.length ? "fails on every seed" : `fails on ${fails.length} of ${plural(r0.length, "seed")}`}` : `No seed failed in ${plural(r0.length, "run")}`;
    const sameHash = new Set(r0.filter((r) => r.status === "ok").map((r) => r.hash)).size;
    view.innerHTML = `<div class="crumb"><a href="#/">Runs</a> / ${esc(h.label)}</div>
      <h1>${esc(title)}</h1>
      <p class="lede">${h.kind === "hunt" ? `Hunted ${esc(ago(h.created))} under <code>${esc(h.clock)}</code>, ${esc(p.mode)} mode, chaos ${esc(p.chaos)}, clock jumps of ${esc(p.jump)} ms. ` : ""}A seed fixes the schedule: replayed on the same image, it prints the same bytes and the same hash.</p>
      <ul class="ribbon${r0.length > 40 ? " dense" : ""}" aria-label="Seeds">${r0.map((r) => { const k = r.status === "ok" ? (r.match ? "m" : "p") : r.status === "TOUT" ? "t" : "f"; return `<li><button type="button" class="${k}" data-seed="${r.seed}" aria-pressed="${r === sel}" aria-label="seed ${r.seed}: ${esc(r.status)}">${r.seed}</button></li>`; }).join("")}</ul>
      <p class="ribcap"><span class="k f"></span>fails <span class="k"></span>passes. Seeds <code>${esc(h.seeds)}</code>; the passing runs printed ${plural(sameHash, "distinct output")}.</p>
      <section id="seedv"></section>
      <h2>Every seed</h2>
      <div class="scroll"><table><thead><tr><th class="r">Seed</th><th>Status</th><th>Hash</th><th>Failed tests</th><th class="r">Virtual ms</th><th class="r">Wall s</th><th></th></tr></thead><tbody>
      ${r0.map((r) => `<tr class="${r === sel ? "sel" : ""}"><td class="r">${r.seed}</td><td class="${r.status === "ok" ? "" : "bad"}">${esc(r.status)}</td><td><code>${esc(r.hash)}</code></td><td>${esc(r.tests.join(", ") || r.sig || "")}</td><td class="r">${esc(r.vms ?? "")}</td><td class="r">${esc(r.secs ?? "")}</td><td><button type="button" class="plain" data-seed="${r.seed}">Show</button></td></tr>`).join("")}
      </tbody></table></div>
      ${h.explains.length || h.recordings.length || h.verifies.length ? `<h2>From this hunt</h2><ul class="rows">${h.explains.map((x) => `<li><a class="row" href="#/explain/${enc(x.id)}"><span class="t">Why seed ${x.seed} fails</span><span></span><span class="n">explain report<small>${esc(ago(x.created))}</small></span></a></li>`).join("")}${h.recordings.map((x) => `<li><a class="row" href="#/rec/${enc(x.id)}"><span class="t">Seed ${x.seed}, recorded</span><span></span><span class="n">timeline<small>${esc(ago(x.created))}</small></span></a></li>`).join("")}${h.verifies.map((v) => `<li><a class="row" href="#/verify/${enc(v.id)}"><span class="t">Fix check: ${esc(v.verdict)}</span><span></span><span class="n">${v.fixedFailing.length} of ${v.fixedRuns} fail<small>${esc(ago(v.created))}</small></span></a></li>`).join("")}</ul>` : ""}`;
    for (const b of view.querySelectorAll("[data-seed]")) b.onclick = () => { location.hash = `#/run/${enc(id)}/${b.dataset.seed}`; };
    if (sel) seedPanel(h, sel);
  }
  async function seedPanel(h, r) {
    const ex = h.explains.find((x) => x.seed === r.seed), rec = h.recordings.find((x) => x.seed === r.seed), ver = h.verifies[0];
    const failed = r.status !== "ok";
    const steps = failed && h.kind === "hunt" ? `<h3>What to do with it</h3><ol class="steps">
      <li><b>Find out why it fails</b>${ex ? `<a href="#/explain/${enc(ex.id)}">Read the explain report</a>${ex.rootCause?.uncertain ? ": the location is uncertain (see the candidates)." : ex.dataRace && ex.victim ? `: the race detector reports a data race in <code>${esc(fnName(ex.victim.fn))}</code>.` : ex.victim ? `: ${esc(ex.victim.who)} is interrupted in <code>${esc(fnName(ex.victim.fn))}</code>.` : ""}` : `Shrinks the schedule to the preemptions that matter (a few minutes):${cmd(r.explain)}`}</li>
      <li><b>Watch it fail, goroutine by goroutine</b>${rec ? `<a href="#/rec/${enc(rec.id)}">Open the recorded timeline</a>.` : `Records the same run with goroutine probes (seconds):${cmd(r.record)}`}</li>
      <li><b>Check a fix against this seed</b>${ver ? `<a href="#/verify/${enc(ver.id)}">The last fix check</a> says <span class="${ver.verdict === "fixed" ? "good" : "bad"}">${esc(ver.verdict)}</span>.` : `After rebuilding with the fix:${cmd(h.verifyCmd)}`}</li></ol>` : "";
    $("seedv").innerHTML = `<div class="seed"><div>
      <h2>Seed ${r.seed} ${failed ? `<span class="bad">fails</span>` : "passes"}</h2>
      <dl class="kv"><dt>fingerprint</dt><dd><code>${esc(r.hash)}</code></dd>${r.tests.length ? `<dt>failed tests</dt><dd>${esc(r.tests.join(", "))}</dd>` : ""}${r.sig ? `<dt>signature</dt><dd><code>${esc(r.sig)}</code></dd>` : ""}<dt>exit status</dt><dd>${esc(r.exit ?? "none")}</dd><dt>run length</dt><dd>${esc(r.vms)} virtual ms, ${esc(r.secs)} s wall</dd></dl>
      <h3>Replay it, bit for bit</h3>${cmd(r.replay)}${steps}</div>
      <div class="term"><div class="h"><b>Guest output</b><span>seed ${r.seed}</span></div><pre id="outp"><span class="dim">${r.hasOutput ? "Loading…" : "The hunt saved no output for this seed (it keeps failing seeds only). Replay it to see the output."}</span></pre></div></div>`;
    if (r.hasOutput) try { const o = await api(`/api/output?id=${enc(h.id)}&seed=${r.seed}`); const L = o.replace(/\r/g, "").split("\n"); const tail = L.slice(-60).join("\n"); $("outp").innerHTML = (L.length > 60 ? `<span class="dim">… ${L.length - 60} earlier lines</span>\n` : "") + esc(tail).replace(/^(panic:.*|--- FAIL.*|\s+\S+_test\.go:\d+:.*|FAIL.*)$/gm, '<span class="hot">$1</span>').replace(/^(\[\s*\d.*)$/gm, '<span class="dim">$1</span>'); } catch (e) { $("outp").textContent = e.message; }
  }

  // ---- explain report
  async function explain(id) {
    const x = await api(`/api/explain?id=${enc(id)}`); const R = x.report;
    const best = x.essential.find((e) => e.race && x.raceRead != null && e.read === x.raceRead) || x.essential.find((e) => e.race && x.victim && e.race.victim.where === x.victim.where) || x.essential.find((e) => e.race);
    // where to look (the report's root cause: never the test's assertion or the harness), then the race itself
    const rc = x.rootCause;
    const rcHtml = rc ? `<div class="race"><p><b>Where to look:</b> ${rc.uncertain ? `location uncertain. Candidates: ${(rc.candidates || []).map((c) => `<code>${esc(fnName(c.fn))}</code> ${locBtn(c)}`).join(", ") || "none with source lines"}.` : rc.file || rc.path ? `<code>${esc(fnName(rc.fn))}</code> at ${locBtn(rc)}${rc.kind === "data-race" ? ", where the race detector reports the unsynchronized access" : rc.basis === "shared" ? ", the code the interrupted goroutine is running and other goroutines run while it is off the CPU" : ""}.` : ""}</p></div>` : "";
    const v = best?.race?.victim, test = (x.sig || "").split("|")[1] || x.sig;
    const how = v ? (v.how === "PREEMPTED" ? "is preempted" : "is switched out") : "";
    const inter = best?.race?.interlopers || [];
    const whoList = (w) => (w.length > 3 ? `${w.slice(0, 3).join(", ")} and ${w.length - 3} more` : w.join(" and "));
    view.innerHTML = `<div class="crumb"><a href="#/">Runs</a> / ${x.hunt ? `<a href="#/run/${enc(x.hunt)}/${x.seed}">${esc(x.hunt.split("/").pop())}</a> / ` : ""}explain</div>
      <h1>Why seed ${esc(x.seed)} fails</h1>
      <p class="lede"><code>${esc(test)}</code>. ${x.dataRace ? "The race detector reports a data race in this run" + (R.needsPreemption === false ? ", on every schedule (no particular interleaving is needed)." : ".") : R.needsPreemption === false ? "The run fails the same way with no clock jump at all: the failure does not depend on the schedule." : `The failing run had ${esc(R.jumpsBefore)} clock jumps. ${R.fixed ? `Keeping the first ${esc(R.fixed)} as context, ${esc(R.jumpsAfter)} of the rest are needed` : `${esc(R.jumpsAfter)} are enough to fail`}: remove any one and the run passes.`}</p>
      ${rcHtml}
      ${v ? `<div class="race"><p><b>${esc(v.who)}</b> ${how} in <code>${esc(fnName(v.fn))}</code> at ${locBtn(v)}${inter.length ? `, and before it runs again ${inter.map((i) => `${esc(whoList(i.who))} run${i.who.length === 1 ? "s" : ""} <code>${esc(fnName(i.fn))}</code> at ${locBtn(i)}`).join("; ")}` : ""}.</p>
        <p class="w">${esc(x.race?.n)} of ${esc(x.race?.of)} essential jumps lead to this same split. In the nearest passing run, ${esc(v.who)} is not interrupted there.</p><div id="vsrc"></div></div>` : ""}
      <div class="facts"><div><b>${esc(R.jumpsBefore)} → ${esc(R.jumpsAfter)}</b><span>clock jumps, before and after shrinking</span></div><div><b>${esc(R.runs)}</b><span>runs to shrink and compare</span></div><div><b>${esc(R.secs)} s</b><span>time it took</span></div>${x.hunt ? `<div><b class="m">${esc(x.hunt.split("/").pop())}</b><span>the hunt it explains</span></div>` : ""}</div>
      ${x.essential.length ? `<h2>The jumps that matter, in order</h2><ol class="jumps">${x.essential.map((e) => { const uf = e.frames.filter((f) => f.file); return `<li>At clock read <b>#${esc(e.read)}</b>, ${esc(e.comm)} thread ${esc(e.tid)}: ${esc(e.why)}.<br><span class="w">${uf.length ? `in ${uf.slice(0, 2).map((f) => `<code>${esc(fnName(f.fn))}</code> ${locBtn(f)}`).join(" called from ")}. ` : e.frames[0] ? `in <code>${esc(e.frames[0].fn)}</code>. ` : ""}Without this jump: ${e.passStatus === "ok" ? "passes" : esc((e.passSig || "").split("|")[1] || e.passStatus)}; the runs split at read #${esc(e.divergeAt)}.</span></li>`; }).join("")}</ol>` : ""}
      ${best ? `<h2>Side by side</h2><p>The interleaving right after jump #${esc(best.read)}, in the failing run and in the run without it.</p><div class="sbs">${[["Failing run", best.failSide], [best.passStatus === "ok" ? "Passing run" : "Other outcome", best.passSide]].map(([t, L]) => `<div class="term"><div class="h"><b>${t}</b></div><pre>${(L || []).map((s) => `${esc(("#" + s.read).padEnd(7))} ${esc(String(s.who).padEnd(5))} ${esc((s.kind === "run" ? "runs" : s.kind === "resume" ? "resumes" : s.kind).padEnd(13))} ${s.kind === "PREEMPTED" || s.kind === "switched-out" ? `<span class="hot">${esc(fnName(s.where.split(" ")[0]))}</span>` : esc(fnName(s.where.split(" ")[0]))} <span class="dim">${esc(short(s.where.split(" ")[1] || ""))}</span>`).join("\n")}</pre></div>`).join("")}</div>
        ${best.outDiff ? `<div class="term" id="odiff"><div class="h"><b>Output</b><span>after ${esc(best.outDiff.common)} identical lines</span></div><pre>${best.outDiff.fail.map((l) => `<span class="hot">- ${esc(l)}</span>`).join("\n")}\n${best.outDiff.pass.map((l) => `+ ${esc(l)}`).join("\n")}</pre></div>` : ""}` : ""}
      <details><summary>The full report, as <code>exhumo explain</code> printed it</summary><pre>${esc(x.text)}</pre></details>`;
    const src = rc && !rc.uncertain && rc.file ? rc : v;
    if (src?.file && $("vsrc")) try { $("vsrc").innerHTML = await srcBlock(src.file, src.line); } catch {}
    const od = $("odiff"); if (od) od.classList.add("od");
  }

  // ---- fix check (the proof)
  async function verify(id) {
    const V = await api(`/api/verify?id=${enc(id)}`); const v = V.v;
    const same = v.buggy?.failingSeeds || [], ff = v.fixed?.failing || [], sameFail = ff.filter((s) => same.includes(s)).length, fresh = (v.fixed?.runs || 0) - same.length, freshFail = ff.length - sameFail;
    const fixed = v.verdict === "fixed";
    const luck = v.pAllPassByChance == null ? "not computed" : v.pAllPassByChance < 1e-20 ? "< 1e-20" : Number(v.pAllPassByChance).toExponential(1);
    const ex = V.explain?.victim;
    view.innerHTML = `<div class="crumb"><a href="#/">Runs</a> / ${V.hunt ? `<a href="#/run/${enc(V.hunt)}">${esc(V.hunt.split("/").pop())}</a> / ` : ""}fix check</div>
      <h1>${fixed ? `The fix holds: ${ff.length} of ${v.fixed?.runs} runs fail` : v.verdict === "not-fixed" ? `Not fixed: ${ff.length} of ${v.fixed?.runs} runs still fail` : "Inconclusive: nothing to check"}</h1>
      <p class="lede">${v.verdict === "inconclusive" ? esc(v.reason) : `The fixed build ran the ${plural(same.length, "seed")} that failed before (${esc(same.join(", "))}) and ${plural(fresh, "fresh seed")}. A seed is a schedule of one image, so on the new build these are new schedules: the check is statistical.`}</p>
      <span class="verdict ${fixed ? "ok" : "bad"}">${fixed ? "fixed" : esc(v.verdict)}</span>
      <table class="proof"><tbody>
        <tr><td>same seeds</td><td>${sameFail} of ${same.length} fail on the fixed build</td></tr>
        <tr><td>fresh seeds</td><td>${freshFail} of ${fresh} fail</td></tr>
        <tr><td>passing by luck</td><td>${esc(luck)}: the chance that a bug with the old failure rate${v.buggy?.failRate != null ? ` (${Math.round(v.buggy.failRate * 100)}%)` : ""} passes all ${esc(v.fixed?.runs)} runs${fixed && v.pAllPassByChance > 0.05 ? `. <span class="bad">That is weak evidence:</span> run more fresh seeds (<code>--others 40</code>) before trusting the fix` : ""}</td></tr>
        <tr><td>failing before</td><td>${V.first ? `seed ${esc(V.first.seed)}, fingerprint <code>${esc(V.first.hash)}</code>` : "-"}</td></tr>
        <tr><td>root cause</td><td>${ex ? `${ex.uncertain ? "location uncertain: " : ""}${ex.how === "data-race" ? "data race (race detector)" : `${esc(ex.who)} ${ex.how === "PREEMPTED" ? "preempted" : "switched out"}`} in <code>${esc(fnName(ex.fn))}</code> at ${locBtn(ex)} (<a href="#/explain/${enc(V.explain.id)}">explain report</a>)` : "not explained yet"}</td></tr>
        <tr><td>schedule</td><td><code>${esc(v.clock)}</code>, chaos ${esc(v.params?.chaos)}, jump ${esc(v.params?.jump)} ms</td></tr>
        <tr><td>builds</td><td>buggy <code>${esc(v.buggyInitrd)}</code><br>fixed <code>${esc(v.fixedInitrd)}</code></td></tr>
        ${ff.length ? `<tr><td>still failing</td><td>${(v.fixed.failingDetail || []).map((d) => `seed ${esc(d.seed)}: ${esc(d.tests?.join(", ") || d.sig || d.status)}${cmd(d.replay)}`).join("")}</td></tr>` : ""}
      </tbody></table>
      ${V.first ? `<h2>The failure it fixes</h2>${cmd(V.first.replay)}` : ""}
      ${V.tail ? `<div class="term"><div class="h"><b>End of the failing output</b><span>seed ${esc(V.first?.seed)}, buggy build</span></div><pre>${esc(V.tail).replace(/^(panic:.*|--- FAIL.*|\s+\S+_test\.go:\d+:.*|FAIL.*)$/gm, '<span class="hot">$1</span>')}</pre></div>` : ""}
      <h2>Share it</h2><p>The proof page holds the verdict, seeds, fingerprint, schedule and the redacted end of the failing output: no environment, logs or local paths.</p>
      <p><a href="/proof?id=${enc(id)}" target="_blank" rel="noopener">Open the proof page</a> (save it from the browser to attach it to a pull request).</p>`;
  }

  // ---- recording: the time-travel view
  async function rec(id) {
    const D = await api(`/api/recording?id=${enc(id)}`);
    const st = D.final.status;
    const check = D.source?.expect ? (D.source.expect === D.final.hash ? `the same run as the hunt (hash <code>${esc(D.final.hash)}</code>)` : `<span class="bad">not the hunted run</span>: hash <code>${esc(D.final.hash)}</code>, the hunt had <code>${esc(D.source.expect)}</code>`) : `hash <code>${esc(D.final.hash)}</code>`;
    view.innerHTML = `<div class="crumb"><a href="#/">Runs</a> / ${D.source?.hunt ? `<a href="#/run/${enc(D.source.hunt)}/${D.seed}">${esc(D.source.hunt.split("/").pop())}</a> / ` : ""}recording</div>
      <h1>Seed ${esc(D.seed)}, goroutine by goroutine</h1>
      <p class="lede">${st === "ok" ? "This run passes" : `This run ${st === "TOUT" ? "times out" : "fails"} with <code>${esc((D.final.sig.split("|")[1]) || st)}</code>`}: ${check}. Each probe read every goroutine's stack from guest memory without running anything in the guest. Project frames are links.</p>
      <div class="facts"><div><b>${esc(D.probes.length)}</b><span>goroutine probes</span></div><div><b>${esc(D.final.Vend.toFixed(1))} ms</b><span>virtual run length</span></div><div><b>${esc(Math.max(...D.probes.map((p) => p.n), 0))}</b><span>most goroutines at once</span></div><div><b class="m">${esc(D.initrdSha)}</b><span>image sha256 prefix</span></div></div>
      <section id="tl"></section>
      ${(D.verify || []).length ? `<h2>Checks on this recording</h2><div class="scroll"><table><tbody>${D.verify.map((r) => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td></tr>`).join("")}</tbody></table></div>` : ""}`;
    $("tl").style.marginTop = "28px";
    window.ExhumoTimeline.mount($("tl"), D, { onFrame: (l) => peek(l[0], l[1]) });
  }

  async function bundle(id) {
    const b = await api(`/api/bundle?id=${enc(id)}`); const m = b.manifest;
    view.innerHTML = `<div class="crumb"><a href="#/">Runs</a> / proof bundle</div><h1>${esc(m.tests.map((t) => t.test).join(", "))}</h1>
      <p class="lede">A proof bundle made in CI (${esc(m.schema)}, ${esc(String(m.created).slice(0, 10))}). It ships the image, the seeds, the outputs and a public proof page.</p>
      ${m.tests.map((t) => `<h2><code>${esc(t.test)}</code> ${t.found ? `<span class="bad">reproduced</span>, seed ${esc(t.seed)}` : "not reproduced"}</h2>
        <dl class="kv"><dt>package</dt><dd><code>${esc(t.pkg)}</code></dd>${t.found ? `<dt>fingerprint</dt><dd><code>${esc(t.hash)}</code></dd><dt>failing seeds</dt><dd>${esc((t.failSeeds || []).join(", "))} of ${esc(t.seeds)}</dd>` : ""}${t.pointer?.victim ? `<dt>root cause</dt><dd>${esc(t.pointer.victim.who)} ${esc(String(t.pointer.victim.how).toLowerCase())} at <code>${esc(t.pointer.victim.where)}</code></dd>` : ""}</dl>
        ${t.replayOneLine ? cmd(t.replayOneLine) : ""}`).join("")}`;
  }

  async function route() {
    const parts = location.hash.replace(/^#\/?/, "").split("/");
    const [k] = parts; const rest = parts.slice(1).map(decodeURIComponent);
    $("peek").hidden = true;
    try {
      if (!INDEX || k === "") INDEX = await api("/api/index");
      $("proj").textContent = INDEX.name;
      if (k === "run") await run(rest[0], rest[1]);
      else if (k === "explain") await explain(rest[0]);
      else if (k === "verify") await verify(rest[0]);
      else if (k === "rec") await rec(rest[0]);
      else if (k === "bundle") await bundle(rest[0]);
      else home(INDEX);
      document.title = `exhumo: ${view.querySelector("h1")?.textContent || ""}`;
    } catch (e) { view.innerHTML = `<div class="crumb"><a href="#/">Runs</a></div><h1>Could not read this</h1><p class="lede">${esc(e.message)}</p>`; }
  }
  window.addEventListener("hashchange", () => { route().then(() => { if (!/^#\/run\/[^/]+\/\d+$/.test(location.hash)) window.scrollTo(0, 0); }); });
  route();
})();
