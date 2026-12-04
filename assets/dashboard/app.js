// Exhumo dashboard. Reads one JSON document (exhumo.dashboard/1): from /api/dashboard when served by
// `exhumo dashboard`, or from window.EXHUMO_DASH when the page carries its own (the hosted mock). Every value from the
// data is escaped before it joins the HTML.
{
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const plural = (n, w, p = w + "s") => `${n} ${n === 1 ? w : p}`;
  const hours = (h) => h == null ? "none yet" : h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${h.toFixed(h < 10 ? 1 : 0)} h` : `${(h / 24).toFixed(1)} days`;
  const LABEL = { "fixed-and-proven": "Fixed and proven", explained: "Explained", reproduced: "Reproduced", pending: "Not reproduced yet" };
  const STEP = { pending: 0, reproduced: 1, explained: 2, "fixed-and-proven": 3 };
  const SRC = { "github-actions": "GitHub Actions", "gitlab-ci": "GitLab CI", jenkins: "Jenkins", circleci: "CircleCI", buildkite: "Buildkite", junit: "JUnit upload", "go-test-json": "go test upload", sentry: "Sentry", datadog: "Datadog", newrelic: "New Relic", otel: "OpenTelemetry", pagerduty: "PagerDuty", log: "Log upload" };
  const fmtDay = (iso) => new Date(iso + (iso.length === 10 ? "T12:00:00Z" : "")).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const fmtTime = (iso) => { const d = new Date(iso); return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`; };
  const view = document.getElementById("view");
  let D = null, feedFilter = "all";

  const lvl = (n, max) => (n <= 0 ? "" : n >= Math.max(3, max * 0.66) ? "l3" : n >= Math.max(2, max * 0.33) ? "l2" : "l1");
  const days = (arr, max, cls = "", label = "") => `<div class="days ${cls}" data-style="--n:${arr.length}" role="img" aria-label="${esc(label)}">${arr.map((n, i) => `<i class="${lvl(n, max)}" data-style="--d:${i}" title="${esc(fmtDay(D.flaky.days[i]))}: ${plural(n, "failure")}"></i>`).join("")}</div>`;

  function strata() {
    const reps = D.flaky.repos;
    if (!reps.length) return `<div class="empty">No failed CI tests in this window. Add the CI step (<code>exhumo connect gitlab-ci</code>, or your CI's name) and failures will land here, one square per day.</div>`;
    const max = Math.max(1, ...reps.flatMap((r) => r.daily));
    const rows = reps.map((r) => {
      const tot = r.daily.reduce((a, b) => a + b, 0);
      return `<div class="rn">${esc(r.repo)}<small>${plural(r.tests.length, "flaky test")}</small></div>${days(r.daily, max, "", `${r.repo}: ${tot} failures`)}<div class="n">${tot}</div>` +
        r.tests.slice(0, 3).map((t) => `<div class="t">${esc(t.id)}</div>${days(t.days, max, "thin", `${t.id}: ${t.total} failures`)}<div class="n">${t.total}</div>`).join("");
    }).join("");
    const d = D.flaky.days;
    return `<div class="strata">${rows}<div class="hide-s"></div><div class="axis"><span>${esc(fmtDay(d[0]))}</span><span>${esc(fmtDay(d[Math.floor(d.length / 2)]))}</span><span>${esc(fmtDay(d[d.length - 1]))}</span></div><div></div></div>
      <div class="key"><span><i></i>no failure</span><span><i data-style="background:color-mix(in srgb,var(--red) 35%,var(--bg))"></i>1</span><span><i data-style="background:color-mix(in srgb,var(--red) 65%,var(--bg))"></i>2</span><span><i data-style="background:var(--red)"></i>3 or more failures that day</span></div>`;
  }

  function families() {
    if (!D.families.length) return `<div class="empty">No crash yet. Connect an error tracker (<code>exhumo connect sentry</code>) or upload a log (<code>exhumo ingest service.log</code>).</div>`;
    return `<div data-style="overflow-x:auto"><table><thead><tr><th>Family and proof</th><th class="num">In window</th><th class="num hide-s">Last seen</th><th class="num">Time to proof</th></tr></thead><tbody>${D.families.map((f) => {
      const s = STEP[f.status] ?? 0; const open = f.status !== "fixed-and-proven";
      return `<tr><td class="fam"><b>${esc(f.title)}</b><code>${esc(f.known ? f.id : f.repos.concat(f.services).filter((x, i, a) => a.indexOf(x) === i)[0] || f.id)}</code> · <span class="st ${esc(f.status)}">${esc(LABEL[f.status])}</span>
        <div class="ladder${open ? " open" : ""}" role="img" aria-label="${esc(LABEL[f.status])}" title="reproduced, explained, fixed and proven">${[1, 2, 3].map((k) => `<i class="${s >= k || (k === 2 && s === 3 && f.known) ? "on" : ""}"></i>`).join("")}</div></td>
        <td class="num">${f.windowCount}</td><td class="num hide-s">${esc(fmtDay(f.lastSeen))}</td><td class="num">${esc(f.mttrHours == null ? "open" : hours(f.mttrHours))}</td></tr>`;
    }).join("")}</tbody></table></div>`;
  }

  function files() {
    if (!D.rootFiles.length) return `<p class="sub">Root-cause files appear once a crash is explained.</p>`;
    const max = Math.max(...D.rootFiles.map((f) => f.incidents), 1);
    return `<ul class="rows">${D.rootFiles.map((f) => `<li><code>${esc(f.file)}</code><span class="v">${f.incidents}</span><small>${f.from === "explain" ? "from explain" : "innermost frame of the stack"} · ${plural(f.families.length, "family", "families")}</small><span></span><span class="bar2${f.from === "explain" ? " b" : ""}"><i data-style="width:${(100 * f.incidents / max).toFixed(1)}%"></i></span></li>`).join("")}</ul>`;
  }

  function seeds() {
    const s = D.seedDaily; const max = Math.max(...s, 1); const k = D.kpis;
    return `<div class="spark" role="img" aria-label="seed-minutes per day">${s.map((v, i) => `<i data-style="height:${(100 * v / max).toFixed(1)}%" title="${esc(fmtDay(D.flaky.days[i]))}: ${v.toFixed(1)} seed-minutes"></i>`).join("")}</div>
      <div class="axis"><span>${esc(fmtDay(D.flaky.days[0]))}</span><span>peak ${max.toFixed(0)} a day</span><span>${esc(fmtDay(D.flaky.days[s.length - 1]))}</span></div>
      <p class="sub" data-style="margin-top:8px">${k.seedMinutes.toLocaleString()} seed-minutes${k.quota ? ` of ${k.quota.toLocaleString()} in the plan` : ""}. A seed-minute is 60 CPU-seconds of engine time; replaying a known family costs under one.</p>`;
  }

  function feed() {
    const items = D.feed.filter((x) => feedFilter === "all" || (feedFilter === "open" ? x.status !== "fixed-and-proven" : x.status === feedFilter));
    const btn = (v, l) => `<button type="button" data-f="${v}" aria-pressed="${feedFilter === v}">${l}</button>`;
    return `<div class="filters" role="group" aria-label="Filter incidents">${btn("all", "All")}${btn("open", "Open")}${btn("reproduced", "Reproduced")}${btn("fixed-and-proven", "Fixed and proven")}</div>
      ${items.length ? `<ol class="feed">${items.slice(0, 15).map((x) => `<li><time datetime="${esc(x.occurred)}">${esc(fmtTime(x.occurred))}</time>
        <div class="what"><b>${x.link ? `<a href="${esc(x.link)}" rel="noreferrer">${esc(x.title)}</a>` : esc(x.title)}</b><span>${esc(SRC[x.system] || x.system)}${x.where ? ` · ${esc(x.where)}` : ""}${x.job === "postmortem" ? " · postmortem notes" : ""}</span>${x.command ? `<code>${esc(x.command)}</code>` : ""}</div>
        <span class="st ${esc(x.status)}"><span class="dot"></span>${esc(LABEL[x.status] || x.status)}</span></li>`).join("")}</ol>` : `<div class="empty">Nothing matches this filter.</div>`}`;
  }

  function mttrSplit() {
    const med = (xs) => { if (!xs.length) return null; const a = [...xs].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
    const known = med(D.mttr.filter((m) => !m.family.startsWith("new:")).map((m) => m.hours)), fresh = med(D.mttr.filter((m) => m.family.startsWith("new:")).map((m) => m.hours));
    if (known != null && fresh != null) return `From first failure to a proven fix: ${hours(known)} for bugs the Crash Atlas already knew, ${hours(fresh)} for new ones.`;
    return `Median time from the first failure to a proven fix: ${hours(D.kpis.medianMttrHours)}.`;
  }

  // ---- from failure to proof, for someone who has never heard of a seed
  function funnelHtml() {
    if (!D.funnel) return "";
    const max = Math.max(1, D.funnel[0].n);
    return `<ol class="funnel">${D.funnel.map((x, i) => `<li class="${x.key}"><div class="fl"><b>${x.n}</b> ${esc(x.label)}</div>
      <div class="fb" role="img" aria-label="${esc(`${x.n} of ${D.funnel[0].n}`)}"><i data-style="width:${(100 * x.n / max).toFixed(1)}%"></i></div><small>${esc(x.plain)}</small></li>`).join("")}</ol>`;
  }
  function savedHtml() {
    const s = D.saved; if (!s) return "";
    if (!s.reproducedFamilies) return `<div><b>–</b><span>time saved: no estimate yet. It counts failures that came from CI, a tracker or production (exhumo ingest), not runs on this machine</span></div>`;
    return `<div><b>est. ${s.hours < 1 ? "<1" : Math.round(s.hours).toLocaleString()} h</b><span>saved, an estimate from ${plural(s.reproducedFamilies, "ingested bug")} reproduced and ${plural(s.repeats, "repeat failure")}: ${s.assumptions.repro_hours} h per bug, ${s.assumptions.rerun_minutes} min per repeat (set yours in <code>.exhumo/config.yml</code>)</span></div>`;
  }
  function weeklyHtml() {
    const w = D.weekly; if (!w || !w.length) return "";
    const max = Math.max(1, ...w.flatMap((x) => [x.found, x.proven]));
    return `<div class="weeks" role="img" aria-label="${esc(w.map((x) => `week of ${fmtDay(x.from)}: ${x.found} found, ${x.proven} fixed with proof`).join("; "))}">${w.map((x) => `<div class="wk"><div class="pair"><i class="f" data-style="height:${(100 * x.found / max).toFixed(1)}%"></i><i class="p" data-style="height:${(100 * x.proven / max).toFixed(1)}%"></i></div><span>${esc(fmtDay(x.from))}</span><small>${x.found} / ${x.proven}</small></div>`).join("")}</div>
      <div class="key"><span><i data-style="background:var(--red)"></i>new bugs found</span><span><i data-style="background:var(--blu)"></i>bugs fixed with proof</span></div>`;
  }
  function cardsHtml() {
    if (!D.cards) return "";
    if (!D.cards.length) return `<div class="empty">No reproduced result yet. Run <code>exhumo flaky -- go test ./...</code> in a Go module, or <code>exhumo ingest &lt;CI report or log&gt; --repro</code>: the first reproduction shows here as a card.</div>`;
    return `<div class="cards">${D.cards.map((c) => c.html).join("")}</div>`;   // cardHtml escapes every value server-side
  }
  function planHtml() {
    const g = D.plan?.hidden; if (!g) return "";
    return `<aside class="upsell" aria-label="More history"><h2>Older history</h2><p>${esc(`${D.plan.label} shows the last ${D.plan.shownDays} days. ${g.incidents} older incident${g.incidents === 1 ? "" : "s"} (${g.families} crash famil${g.families === 1 ? "y" : "ies"}, ${fmtDay(g.from)} to ${fmtDay(g.to)}) are kept on this machine, untouched.`)}</p>
      <p>${esc(`${g.needsLabel} keeps 90 days of trends for the whole team (${g.price}).`)} <code>exhumo plan</code> compares plans; with a licence: <code>exhumo plan --activate &lt;licence&gt;</code>.</p></aside>`;
  }
  const GLOSSARY = `<details class="gloss"><summary>What the words on this page mean</summary><dl>
    <dt>Seed</dt><dd>A number that fixes every timing decision of a run. The same seed replays the same run, byte for byte, on any machine.</dd>
    <dt>Fingerprint</dt><dd>A short hash of a run's full output. The same fingerprint every time is the proof that a replay is exact.</dd>
    <dt>Crash family</dt><dd>Failures that are the same bug, whatever the version, line number or service: what the Crash Atlas groups.</dd>
    <dt>Fixed with proof</dt><dd>The fixed build passed every seed that failed before, plus fresh ones, with the chance of passing by luck stated.</dd>
    <dt>Seed-minute</dt><dd>60 CPU-seconds of engine time. Replaying a known bug costs less than one.</dd></dl></details>`;

  // the quarantine lane (exhumo quarantine run): tests a flake tool quarantines, hunted a little every run
  function quarantineHtml() {
    const Q = D.quarantine; if (!Q || !Q.tests) return "";
    const rows = Q.caught.map((c) => `<tr><td><code>${esc(c.test)}</code><br><small>${esc(c.where || "")}</small></td><td>${esc(c.source)}</td><td>${esc(c.schedule)}</td><td>${c.after != null ? esc(c.after) : ""}</td><td>${esc(c.seed)} / <code>${esc(c.hash)}</code></td><td>${esc(c.status === "certified" ? "fixed with proof" : "caught")}</td></tr><tr><td colspan="6"><pre><code>${esc(c.replay)}</code></pre></td></tr>`).join("");
    return `<section id="quarantine"><h2>Caught from quarantine</h2><p class="sub">${plural(Q.tests, "quarantined test")}, ${Q.hunting} still hunted; ${Q.seeds.toLocaleString()} seeds tried so far (${Q.today} today), none twice.</p>${rows ? `<table class="qlane"><thead><tr><th>Test</th><th>From</th><th>Schedule</th><th>Seeds before</th><th>Seed / fingerprint</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="sub">Nothing caught yet: the budget adds up run after run.</p>`}</section>`;
  }

  function render() {
    const k = D.kpis;
    document.getElementById("team").textContent = `${D.team ? `${D.team} · ` : ""}last ${D.window.days} days${D.plan && !D.sample ? ` · ${D.plan.label} plan` : ""}`;
    if (D.sample) document.getElementById("ro").textContent = "Hosted team view, sample data";
    const title = k.families ? `${plural(k.families, "crash family", "crash families")} in ${D.window.days} days: ${k.fixedProven} fixed and proven, ${k.openFamilies} still open` : "No incidents yet";
    view.innerHTML = `${D.sample ? `<p class="sample">Sample data: a fictional team, generated to show the layout. No real incidents.</p>` : ""}
      <h1>${esc(title)}</h1>
      <p class="lede">${k.incidents ? `${k.reproducedPct}% of ${plural(k.incidents, "incident")} now replay deterministically from a seed. ${mttrSplit()}` : "Connect a CI system, an error tracker or upload a log: each failure becomes an incident here, with its proof status."}</p>
      <div class="figs">
        <div><b>${k.incidents}</b><span>${k.incidents === 1 ? "failure" : "failures"} (${plural(k.flakyTests, "flaky test")}${D.local ? `; ${D.local} found by runs on this machine` : ""})</span></div>
        <div><b>${k.reproducedPct}%</b><span>reproduced: ${k.reproduced} replay with the same fingerprint every time</span></div>
        <div><b>${esc(hours(k.medianMttrHours))}</b><span>median first failure to proven fix</span></div>${savedHtml()}
        <div><b>${Math.round(k.seedMinutes).toLocaleString()}</b><span>seed-minutes of engine time${k.quota && D.sample ? ` of ${k.quota.toLocaleString()}` : D.local ? " (local hunts are not metered)" : ""}</span>${k.quota && D.sample ? `<div class="meter"><i data-style="width:${Math.min(100, 100 * k.seedMinutes / k.quota).toFixed(1)}%"></i></div>` : ""}</div>
      </div>
      ${D.funnel ? `<section id="proof" class="two"><div><h2>From failure to proof</h2><p class="sub">Each bug climbs four steps. The bars count crash families, so one bug that failed 30 times counts once.</p>${funnelHtml()}</div>
        <div><h2>Week by week</h2><p class="sub">New bugs found against bugs fixed with proof.</p>${weeklyHtml()}</div></section>` : ""}
      ${D.cards ? `<section id="latest"><h2>Latest results</h2><p class="sub">The same card your pull-request comments, check runs and Slack messages carry.</p>${cardsHtml()}</section>` : ""}
      ${planHtml()}
      ${quarantineHtml()}
      <section id="flaky"><h2>Flaky tests by repository</h2><p class="sub">One square per day; the darker, the more failed CI runs of that test that day.</p>${strata()}</section>
      <section class="two"><div id="families"><h2>Crash families</h2><p class="sub">Grouped by the Crash Atlas: same bug, any version or line number. The bar is the proof ladder: reproduced, explained, fixed and proven.</p>${families()}</div>
        <div><div id="files"><h2>Where the root causes are</h2><p class="sub">Files the proofs point at, by incidents.</p>${files()}</div>
        <div id="seeds" data-style="margin-top:36px"><h2>Engine time</h2>${seeds()}</div></div></section>
      <section id="feed-sec"><h2>Incidents</h2><p class="sub">Newest first, with the command that replays each one.</p><div id="feed">${feed()}</div></section>
      ${GLOSSARY}
      <footer>Generated ${esc(fmtTime(D.generated))} from ${D.sample ? "sample records" : "<code>.exhumo/incidents</code>"}. Window ${esc(fmtDay(D.window.from))} to ${esc(fmtDay(D.window.to))}.</footer>`;
  }

  // inline styles are applied through the CSSOM: the page's CSP allows no style attributes in markup
  const styles = (el) => { for (const x of el.querySelectorAll("[data-style]")) { x.style.cssText = x.dataset.style; x.removeAttribute("data-style"); } };
  new MutationObserver(() => styles(view)).observe(view, { childList: true, subtree: true });

  view.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-f]"); if (!b) return;
    feedFilter = b.dataset.f; document.getElementById("feed").innerHTML = feed();
    document.querySelector(`button[data-f="${feedFilter}"]`)?.focus();
  });

  if (window.EXHUMO_DASH) { D = window.EXHUMO_DASH; render(); }
  else fetch("api/dashboard", { credentials: "same-origin" }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((d) => { D = d; render(); })
    .catch((e) => { view.innerHTML = `<div class="empty">Could not read the incidents (${esc(e.message)}). Start <code>exhumo ui</code> again and open the link it prints.</div>`; });
}
