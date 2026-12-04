// The result card: one model of "what Exhumo found and proved", rendered the same way everywhere a result shows up:
// PR / MR comments and check runs (markdown), Slack and Teams (their block formats), the local dashboard and the
// share viewer (cardHtml + assets/ui/card.css). The wording comes from summarize() in format.mjs, written once.
//
//   cardModel(report) -> { schema: "exhumo.card/1", id, status, label, tone, ladder[4], headline, facts[[k, v]], replay,
//                          next, links[{label, url}], fingerprint }
//   ladderText(model)  -> "● Found  ● Reproduced  ○ Explained  ○ Fixed with proof"   (markdown, Slack, Teams, text)
//   cardHtml(model)    -> a self-contained <article class="xcard"> (every value escaped; no script, no inline style)
import { summarize } from "./format.mjs";

export const LADDER_STEPS = [
  { key: "found", label: "Found", plain: "a failure was received" },
  { key: "reproduced", label: "Reproduced", plain: "a seed replays it, identical every time" },
  { key: "explained", label: "Explained", plain: "the preempted goroutine and line are located" },
  { key: "fixed-and-proven", label: "Fixed with proof", plain: "the fix passes every failing seed and fresh ones" },
];
const RANK = { pending: 0, reproduced: 1, explained: 2, "fixed-and-proven": 3 };

export function cardModel(report) {
  const s = summarize(report);
  const r = RANK[s.status] ?? 0;
  // a known family's upstream fix comes with the atlas' own explanation: the ladder shows every step it has
  const explained = r >= 2 || !!s.proof?.explained;
  const ladder = LADDER_STEPS.map((x, i) => ({ ...x, done: i === 0 || (i === 1 && r >= 1) || (i === 2 && explained) || (i === 3 && r >= 3) }));
  const tone = s.status === "fixed-and-proven" ? "pass" : s.status === "pending" ? "pending" : "fail";
  return { schema: "exhumo.card/1", id: report.incident?.id || null, status: s.status, label: s.st.label, tone, ladder, headline: s.headline,
    facts: s.facts.map(([k, v]) => [String(k), String(v)]), replay: s.replay || null, next: s.next || "", links: s.links,
    fingerprint: s.proof?.reproduced?.hash || null };
}

export const ladderText = (m) => m.ladder.map((x) => `${x.done ? "●" : "○"} ${x.label}`).join("  ");

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const safeUrl = (u) => (/^https:\/\//.test(u || "") ? u : null);

/** HTML of one card. `opts.heading` sets the heading level (default h3). */
export function cardHtml(m, { heading = "h3" } = {}) {
  const h = /^h[2-4]$/.test(heading) ? heading : "h3";
  return `<article class="xcard ${esc(m.tone)}" data-status="${esc(m.status)}">
<p class="xcard-st"><span class="dot"></span>${esc(m.label)}</p>
<${h} class="xcard-h">${esc(m.headline)}</${h}>
<ol class="xcard-ladder" aria-label="Proof: ${esc(m.ladder.filter((x) => x.done).map((x) => x.label).join(", "))}">${m.ladder.map((x) => `<li class="${x.done ? "on" : ""}" title="${esc(x.plain)}">${esc(x.label)}</li>`).join("")}</ol>
<dl class="xcard-facts">${m.facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
${m.replay ? `<p class="xcard-rl">Replay it: same seed, same output, every time</p><pre class="xcard-cmd"><code>${esc(m.replay)}</code></pre>` : ""}
${m.next ? `<p class="xcard-next">${esc(m.next).replace(/`([^`]+)`/g, "<code>$1</code>")}</p>` : ""}
${m.links.length ? `<p class="xcard-links">${m.links.map((l) => safeUrl(l.url) ? `<a href="${esc(l.url)}" rel="noreferrer">${esc(l.label)}</a>` : "").filter(Boolean).join(" · ")}</p>` : ""}
</article>`;
}
