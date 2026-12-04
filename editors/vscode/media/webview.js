// Webview side of the Exhumo timeline: mounts the shared component and forwards clicks to the extension.
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  window.addEventListener("message", (e) => {
    const m = e.data; if (!m || m.type !== "recording") return;
    const D = m.data, f = D.final, sig = (f.sig.split("|")[1]) || f.status;
    const test = (sig.match(/--- FAIL: (\S+)/) || [])[1];
    $("t").textContent = f.status === "ok" ? `Seed ${D.seed} passes` : test ? `Seed ${D.seed}: ${test} fails` : `Seed ${D.seed}: ${sig}`;
    const same = D.source && D.source.expect ? (D.source.expect === f.hash ? "the same run as the hunt" : `not the hunted run (hunt: ${D.source.expect})`) : "";
    $("s").innerHTML = `Fingerprint <code>${esc(f.hash)}</code>${same ? `, ${esc(same)}` : ""}. ${D.probes.length} goroutine probes over ${esc(f.Vend.toFixed(1))} virtual ms. Click a probe on the tape to open every goroutine's line in the editor; click a frame to open it. <span class="dim">${esc(m.file)}</span>`;
    window.ExhumoTimeline.mount($("tl"), D, {
      onFrame: (l) => vscode.postMessage({ type: "open", loc: { file: l[0], line: l[1], abs: l[2] } }),
      onProbe: (p, locs) => vscode.postMessage({ type: "probe", V: p.V, locs }),
    });
  });
  vscode.postMessage({ type: "ready" });
})();
