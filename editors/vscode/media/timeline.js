// Exhumo timeline: the time-travel view of one recorded run (shared by `exhumo ui` and the editor extension).
// Data: the recording format of `exhumo record` (and of the research time-travel recordings): probes of every
// goroutine (interned frames and stacks), the console output, optional snapshots and forked futures.
//   ExhumoTimeline.mount(element, data, { onFrame(loc, frame), onProbe(probe, locs), title })
// onFrame: a frame inside the project was activated (loc = [file, line, abs]). onProbe: a probe instant was clicked
// on the tape; locs = the first project frame of each goroutine group at that instant.
(function () {
  "use strict";
  const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const ms = (v) => (v >= 1000 ? (v / 1000).toFixed(3) + " s" : v.toFixed(1) + " ms");
  const nf = (v) => Math.round(v).toLocaleString("en-US");

  function prepare(d) {
    d.F = d.frames.map((s) => { const [fn, at] = s.split("\t"); return { fn, at }; });
    d.hideRe = new RegExp(d.hide || "^runtime\\.(gopark|mcall|park_m|schedule|goexit)");
    d.local = d.local || [];
    d.snaps = d.snaps || []; d.fine = d.fine || []; d.forks = d.forks || {};
    const pts = [];
    for (const s of d.snaps) if (d.forks[s.k]) pts.push({ key: String(s.k), V: s.V, label: `snapshot ${s.k}`, list: d.forks[s.k] });
    for (const f of d.fine) if (d.forks["f" + f.i]) pts.push({ key: "f" + f.i, V: f.V, label: `branch snapshot ${f.i}`, list: d.forks["f" + f.i], fine: true });
    pts.sort((a, b) => a.V - b.V);
    const sig = d.final.sig;
    for (const p of pts) { p.same = p.list.filter((r) => r[2] === sig).length; p.n = p.list.length; p.ok = p.list.filter((r) => r[1] === "ok").length; }
    const ch = pts.filter((p) => !p.fine);
    let pnr = null; for (let i = ch.length - 1; i >= 0; i--) { if (ch[i].same === ch[i].n) pnr = i; else break; }
    d.pts = pts; d.pnr = pnr === null ? null : ch[pnr]; d.pnrPrev = pnr > 0 ? ch[pnr - 1] : null;
    // when the failure was printed: the first probe (or line snapshot) whose console output holds the failure line
    const sl = (sig.split("|")[1] || "").replace(/0x#.*/, "");
    const atOut = (n) => sl && d.out.slice(0, n).includes(sl);
    const ls = d.snaps.filter((s) => s.why === "line" && atOut(s.outLen));
    const pp = d.probes.find((p) => atOut(p.outLen));
    d.crash = ls.length ? ls[0].tReq : pp ? pp.V : d.final.Vend;
    d.failed = d.final.status !== "ok";
    d.Vend = d.final.Vend;
    // the program's own window: from a little before the first goroutine probe to the end
    const p0 = d.probes.find((p) => p.n > 0) || d.probes[0];
    d.window = p0 ? [Math.max(0, p0.V - (d.Vend - p0.V) * 0.06), d.Vend] : [0, d.Vend];
    if (d.pnr) { const a = d.pnrPrev ? d.pnrPrev.V : d.pnr.V; d.window = [Math.max(0, a - (d.pnr.V - a) * 3), Math.min(d.Vend, d.pnr.V + (d.pnr.V - a) * 4 + 1)]; }
    return d;
  }

  function mount(root, data, opts = {}) {
    const D = prepare(data);
    let t = 0, dom = D.window.slice(), showRt = false, revealed = {}, drag = null;
    const hasForks = D.pts.length > 0;
    root.classList.add("tt");
    root.innerHTML = `
      <div class="tt-head"><p class="tt-cap"></p><div class="tt-ctl"></div></div>
      <div class="tt-fig" tabindex="0" aria-label="Run tape: drag or use the arrow keys to move in virtual time"><svg role="img" aria-label="Goroutines over virtual time"></svg></div>
      <input type="range" class="tt-scrub" min="0" max="1000" step="1" value="0" aria-label="Virtual time">
      <div class="tt-now" aria-live="polite"></div>
      <div class="tt-grid">
        <section class="tt-panel"><div class="tt-ph"><span><b class="tt-gtitle">Goroutines</b></span><span class="tt-phr">${opts.onProbe ? `<button type="button" class="tt-open">Open these in the editor</button>` : ""}<label class="tt-tog"><input type="checkbox" class="tt-rt"> runtime frames</label></span></div><div class="tt-gs"></div></section>
        <div class="tt-side">
          <section class="tt-panel tt-term"><div class="tt-ph"><span><b>Guest console</b> up to the cursor</span><span class="tt-csub"></span></div><pre class="tt-con"></pre></section>
          ${hasForks ? `<section class="tt-panel"><div class="tt-ph"><span><b>Futures forked from</b> <span class="tt-fsub"></span></span></div><div class="tt-fk"><p class="tt-fexp"></p><div class="tt-ctl"><button type="button" class="tt-go tt-fork">Fork with the next seed</button><button type="button" class="tt-forkall">Show all</button></div><div class="tt-chips"></div><div class="tt-verdict"></div></div></section>` : ""}
        </div>
      </div>`;
    const $ = (c) => root.querySelector(c);
    const svg = $(".tt-fig svg"), fig = $(".tt-fig");
    const probeAt = (v) => { let p = D.probes[0]; for (const q of D.probes) { if (q.V <= v + 1e-6) p = q; else break; } return p; };
    const pointAt = (v) => { let p = null; for (const q of D.pts) { if (q.V <= v + 1e-6) p = q; else break; } return p; };
    const groupKey = (g) => `${g[0]}|${g[1]}|${g[2]}`;
    const userFrame = (g) => { for (const f of D.stacks[g[2]]) if (D.local[f]) return f; return g[3] >= 0 && D.local[g[3]] ? g[3] : -1; };

    $(".tt-cap").innerHTML = `<b>The run tape.</b> Goroutines alive over virtual time, one tick per probe${D.snaps.length ? ", snapshot ticks" : ""}${hasForks ? ", and one square per forked future (carmine: the same failure, open prussian: a pass)" : ""}. Drag, click a probe, or use the arrow keys.`;
    // the instant to open on: the last probe before the failure where goroutines stand in project code
    const hasLocal = (g) => userFrame(g) >= 0 && D.stacks[g[2]].some((f) => D.local[f]);
    const focus = [...D.probes].reverse().find((p) => p.V <= D.crash + 1e-6 && p.groups.some(hasLocal));
    const J = [["Program window", () => { dom = D.window.slice(); setT(focus ? focus.V : D.failed ? D.crash : D.window[0]); }], ["Whole run", () => { dom = [0, D.Vend]; render(); }]];
    if (D.pnr) J.push(["Point of no return", () => { setT(D.pnr.V); }]);
    if (D.failed) J.push(["Failure printed", () => { if (D.crash < dom[0]) dom = [0, D.Vend]; setT(D.crash + 1e-3); }]);
    $(".tt-head .tt-ctl").innerHTML = J.map((j, i) => `<button type="button" data-j="${i}">${esc(j[0])}</button>`).join("");
    for (const b of root.querySelectorAll(".tt-head .tt-ctl button")) b.onclick = () => J[+b.dataset.j][1]();

    function drawTape() {
      const W = svg.clientWidth, H = svg.clientHeight; if (!W) return;
      const [a, b] = dom, L = W < 520 ? 58 : 74, R = 16, x = (v) => L + (v - a) / (b - a) * (W - L - R);
      const inDom = (v) => v >= a - 1e-9 && v <= b + 1e-9;
      const top = 14, aH = Math.round(H * (hasForks ? 0.36 : 0.56)), sY = top + aH + 12, fY = sY + 16, ax = H - 24, fH = ax - fY - 6;
      let o = "";
      const ps = D.probes.filter((p) => inDom(p.V)); const nmax = Math.max(1, ...D.probes.map((p) => p.n));
      if (ps.length) { let d = `M${x(ps[0].V).toFixed(1)},${top + aH}`; for (const p of ps) d += `L${x(p.V).toFixed(1)},${(top + aH - p.n / nmax * aH).toFixed(1)}`; d += `L${x(ps[ps.length - 1].V).toFixed(1)},${top + aH}Z`;
        o += `<path d="${d}" fill="var(--ink)" opacity=".14"/><path d="${d.replace(/Z$/, "")}" fill="none" stroke="var(--ink)" stroke-width="1.2" opacity=".7"/>`; }
      o += `<text x="8" y="${top + 12}">goroutines</text><text x="8" y="${top + 28}">(max ${nmax})</text>`;
      for (const p of ps) o += `<line x1="${x(p.V).toFixed(1)}" x2="${x(p.V).toFixed(1)}" y1="${sY}" y2="${sY + 7}" stroke="var(--mut)"/>`;
      for (const sn of D.snaps) if (inDom(sn.V)) o += `<line x1="${x(sn.V).toFixed(1)}" x2="${x(sn.V).toFixed(1)}" y1="${sY}" y2="${sY + 10}" stroke="var(--ink)" stroke-width="1.5"/>`;
      o += `<text x="8" y="${sY + 9}">probes</text>`;
      if (hasForks) {
        o += `<text x="8" y="${fY + 14}">futures</text>`;
        const vis = D.pts.filter((p) => inDom(p.V)); const gap = vis.length > 1 ? Math.min(...vis.slice(1).map((p, i) => x(p.V) - x(vis[i].V))) : 40;
        const per = Math.max(...vis.map((p) => p.n), 8); const sq = Math.max(2.5, Math.min(11, gap - 1.5, fH / per - 1)); const rows = Math.max(1, Math.floor((fH + 1) / (sq + 1)));
        for (const p of vis) { const cols = Math.ceil(p.n / rows), x0 = x(p.V) - (cols * (sq + 1) - 1) / 2; p.list.forEach((r, i) => { const same = r[2] === D.final.sig, ok = r[1] === "ok";
          o += `<rect x="${(x0 + Math.floor(i / rows) * (sq + 1)).toFixed(1)}" y="${(fY + fH - (i % rows + 1) * (sq + 1)).toFixed(1)}" width="${sq}" height="${sq}" fill="${same ? "var(--red)" : ok ? "var(--bg)" : "var(--mut)"}" stroke="${ok ? "var(--blu)" : "none"}" stroke-width="1.2"/>`; }); }
      }
      const tw = (s) => s.length * 6.8;
      if (D.pnr && inDom(D.pnr.V)) { const px = x(D.pnr.V); o += `<line x1="${px}" x2="${px}" y1="${top}" y2="${ax}" stroke="var(--blu)" stroke-width="2" stroke-dasharray="5 3"/><text x="${px + 6}" y="${top + 14}" class="blu">point of no return</text>`; }
      if (D.failed && inDom(D.crash)) { const cx = x(D.crash), lb = W < 520 ? "failure" : "failure printed", left = cx - 6 - tw(lb) > L;
        o += `<line x1="${cx}" x2="${cx}" y1="${top}" y2="${ax}" stroke="var(--red)" stroke-width="2"/><text x="${left ? cx - 6 : cx + 6}" y="${top + 34}" text-anchor="${left ? "end" : "start"}" class="red">${lb}</text>`; }
      const span = b - a, steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000]; const st = steps.find((v) => span / v <= (W < 520 ? 4 : 9)) || 20000;
      for (let v = Math.ceil(a / st) * st; v <= b + 1e-9; v += st) o += `<line x1="${x(v)}" x2="${x(v)}" y1="${ax}" y2="${ax + 4}" stroke="var(--mut)"/><text x="${x(v)}" y="${H - 5}" text-anchor="middle">${v >= 1000 ? (v / 1000).toFixed(st >= 1000 ? 0 : st >= 100 ? 1 : 2) + " s" : +v.toFixed(1) + " ms"}</text>`;
      o += `<line x1="${L}" x2="${W - R}" y1="${ax}" y2="${ax}" stroke="var(--mut)"/>`;
      if (inDom(t)) { const cx = x(t); o += `<line x1="${cx}" x2="${cx}" y1="0" y2="${ax}" stroke="var(--ink)" stroke-width="1.5"/><path d="M${cx - 6},0h12l-6,8z" fill="var(--ink)"/>`; }
      svg.innerHTML = o; svg.dataset.l = L; svg.dataset.r = R;
    }

    function render() {
      const p = probeAt(t), pt = pointAt(t);
      $(".tt-scrub").value = Math.round((t - dom[0]) / (dom[1] - dom[0]) * 1000);
      const cur = p && p.cur && p.cur.at >= 0 ? D.F[p.cur.at] : null;
      const live = p && p.V <= t + 1e-6;
      $(".tt-now").innerHTML = `<b>t = ${esc(ms(t))}</b>` + (live ? `<span>stacks read at ${esc(ms(p.V))}, the nearest probe at or before the cursor</span>` : "") + (live && cur ? `<span>on CPU: thread ${esc(p.cur.tid)} in <code>${esc(cur.fn)}</code></span>` : "");
      const i = D.probes.indexOf(p), prev = i > 0 ? new Map(D.probes[i - 1].groups.map((g) => [groupKey(g), g[4]])) : new Map();
      $(".tt-gtitle").textContent = live ? `${nf(p.n)} goroutine${p.n === 1 ? "" : "s"} at ${ms(p.V)}` : "Goroutines";
      const ob = $(".tt-open"); if (ob) ob.disabled = !live;
      $(".tt-gs").innerHTML = live ? [...p.groups].sort((a, b) => (b[6] - a[6]) || (hasLocal(b) - hasLocal(a))).map((g, gi) => {
        const [status, wait, stack, created, n, ids, oncpu] = g; const dlt = n - (prev.get(groupKey(g)) ?? 0);
        const fr = D.stacks[stack].map((f) => [f, D.F[f]]).filter(([, f]) => showRt || !D.hideRe.test(f.fn));
        const cr = created >= 0 ? D.F[created] : null;
        const at = (fi, f) => D.local[fi] ? `<button type="button" class="tt-at tt-link" data-f="${fi}" title="${esc(D.local[fi][0])}:${esc(D.local[fi][1])}">${esc(f.at.replace(/^\.\//, "").split("/").pop())}</button>` : `<span class="tt-at">${esc(f.at.replace(/^\.\//, ""))}</span>`;
        return `<article class="tt-g${oncpu ? " oncpu" : ""}"><header><span class="tt-n">${nf(n)} ×</span><span class="tt-st${oncpu ? " cpu" : ""}">${esc(oncpu ? "on CPU" : status)}${wait ? ": " + esc(wait) : ""}</span>` +
          (dlt && i > 0 ? `<span class="tt-d">${dlt > 0 ? "+" : "−"}${nf(Math.abs(dlt))} since the last probe</span>` : "") +
          `<span class="tt-ids">${ids.map((x) => "G" + esc(x)).join(" ")}${n > ids.length ? " …" : ""}</span></header><ol>` +
          fr.map(([fi, f]) => `<li class="${D.hideRe.test(f.fn) ? "rt" : D.local[fi] ? "key" : ""}"><span class="tt-fn">${esc(f.fn)}</span>${at(fi, f)}</li>`).join("") +
          (cr ? `<li class="cr"><span class="tt-fn">created by ${esc(cr.fn)}</span>${at(created, cr)}</li>` : "") + `</ol></article>`;
      }).join("") : `<div class="tt-load">No goroutine probe yet: the Go program's first clock read with its runtime up is at ${esc(ms(D.probes.find((q) => q.n)?.V || 0))}.</div>`;
      const upto = live ? p.outLen : 0, txt = D.out.slice(0, upto);
      const lastN = Math.max(0, txt.lastIndexOf("\n", txt.length - 2) + 1);
      $(".tt-con").innerHTML = txt.length ? esc(txt.slice(0, lastN)).replace(/^(panic:.*|--- FAIL.*|\s+\S+_test\.go:\d+:.*|FAIL)$/gm, '<span class="hot">$1</span>') + `<span class="new">${esc(txt.slice(lastN))}</span>` : `<span class="dim">(nothing printed yet)</span>`;
      $(".tt-csub").textContent = `${nf(txt.length)} of ${nf(D.out.length)} bytes`;
      if (hasForks) renderForks(pt);
      drawTape();
    }
    function renderForks(pt) {
      const fb = $(".tt-fork"), fa = $(".tt-forkall");
      if (!pt) { $(".tt-fsub").textContent = "no checkpoint yet"; $(".tt-fexp").textContent = "Move the cursor past a forked snapshot (a column of squares on the tape)."; $(".tt-chips").innerHTML = ""; $(".tt-verdict").textContent = ""; fb.disabled = fa.disabled = true; return; }
      $(".tt-fsub").textContent = `${pt.label} at ${ms(pt.V)}`;
      $(".tt-fexp").textContent = `Each fork restores the whole guest at ${ms(pt.V)}, reseeds the clock and runs to the end. ${pt.n} seeds were run when the recording was made; they are revealed here one by one.`;
      const nrev = revealed[pt.key] ?? 0;
      $(".tt-chips").innerHTML = pt.list.slice(0, nrev).map((r) => { const cls = r[2] === D.final.sig ? "same" : r[1] === "ok" ? "ok" : "other"; const v = cls === "same" ? "same failure" : cls === "ok" ? "passes" : (r[2].split("|")[1] || r[1]); return `<div class="tt-chip ${cls}"><span>seed ${esc(r[0])}</span><span class="v">${esc(v)}</span><code>${esc(r[3])}</code></div>`; }).join("");
      fb.disabled = fa.disabled = nrev >= pt.n;
      const same = pt.list.slice(0, nrev).filter((r) => r[2] === D.final.sig).length;
      $(".tt-verdict").innerHTML = !nrev ? "" : nrev < pt.n ? `${same} of ${nrev} futures so far fail the same way.` : same === pt.n ? `<span class="bad">All ${pt.n} futures fail the same way.</span>` : `<span class="good">${pt.n - same} of ${pt.n} futures escape:</span> not decided yet.`;
    }
    const setT = (v) => { t = Math.max(0, Math.min(D.Vend, v)); render(); };
    const toV = (ev) => { const r = svg.getBoundingClientRect(), L = +svg.dataset.l || 74, R = +svg.dataset.r || 16; return dom[0] + (ev.clientX - r.left - L) / (r.width - L - R) * (dom[1] - dom[0]); };
    const locsAt = (p) => { const seen = new Set(), out = []; for (const g of p.groups) { const f = userFrame(g); if (f < 0) continue; const l = D.local[f]; const k = l[0] + ":" + l[1]; if (seen.has(k)) continue; seen.add(k); out.push({ file: l[0], line: l[1], abs: l[2], fn: D.F[f].fn, label: `${g[4]} × ${g[6] ? "on CPU" : g[0]}${g[1] ? ": " + g[1] : ""} (${g[5].map((x) => "G" + x).join(" ")})` }); } return out; };
    const probeClick = () => { const p = probeAt(t); if (opts.onProbe && p && p.V <= t + 1e-6) opts.onProbe(p, locsAt(p)); };
    fig.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, moved: false }; fig.setPointerCapture(e.pointerId); setT(toV(e)); });
    fig.addEventListener("pointermove", (e) => { if (drag) { if (Math.abs(e.clientX - drag.x) > 3) drag.moved = true; setT(toV(e)); } });
    fig.addEventListener("pointerup", (e) => { if (drag && !drag.moved) { // a click: snap to the nearest probe
      const v = toV(e), near = D.probes.reduce((a, q) => (Math.abs(q.V - v) < Math.abs(a.V - v) ? q : a), D.probes[0]); if (near) setT(near.V); probeClick(); } drag = null; });
    $(".tt-scrub").addEventListener("input", (e) => setT(dom[0] + e.target.value / 1000 * (dom[1] - dom[0])));
    fig.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { probeClick(); return; }
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return; e.preventDefault();
      const list = (e.shiftKey && D.pts.length ? D.pts : D.probes).map((p) => p.V); const fwd = e.key === "ArrowRight";
      const nx = fwd ? list.find((v) => v > t + 1e-6) : [...list].reverse().find((v) => v < t - 1e-6);
      if (nx !== undefined) { if (nx < dom[0] || nx > dom[1]) dom = [0, D.Vend]; setT(nx); }
    });
    root.addEventListener("click", (e) => {
      const b = e.target.closest(".tt-link"); if (b && opts.onFrame) { const fi = +b.dataset.f; opts.onFrame(D.local[fi], D.F[fi], b); }
    });
    const ob = $(".tt-open"); if (ob) ob.onclick = probeClick;
    $(".tt-rt").onchange = (e) => { showRt = e.target.checked; render(); };
    if (hasForks) { $(".tt-fork").onclick = () => { const pt = pointAt(t); if (pt) { revealed[pt.key] = Math.min(pt.n, (revealed[pt.key] ?? 0) + 1); render(); } }; $(".tt-forkall").onclick = () => { const pt = pointAt(t); if (pt) { revealed[pt.key] = pt.n; render(); } }; }
    if (window.ResizeObserver) new ResizeObserver(() => drawTape()).observe(svg);
    J[0][1]();
    return { setT, data: D, probeAt: (v) => probeAt(v), locsAt };
  }
  window.ExhumoTimeline = { mount, prepare };
})();
