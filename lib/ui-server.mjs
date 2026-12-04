// exhumo ui: a local, read-only web view of the project's .exhumo/ work dirs.
// - listens on 127.0.0.1 only, on a free port (or --port), behind a random token: the URL printed (and opened) carries
//   it once, the page then keeps it in an HttpOnly SameSite=Strict cookie; requests without it get 403
// - checks the Host header (no DNS rebinding), answers GET/HEAD only, sends a strict Content-Security-Policy
// - serves only its own assets (fonts vendored, no CDN, no external request) and data read from files under the root;
//   it never writes, and never runs anything but the browser opener (skip it with --no-open)
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve, sep, extname, dirname } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Workspace } from "./ui-data.mjs";
import { proofHtml } from "./ui-proof.mjs";

const ASSETS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "assets", "ui");
// the Dashboard page (/dashboard/): its own assets, falling back to the shared ones (fonts, logo, card.css)
const DASH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "assets", "dashboard");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8" };
const SOURCE_EXT = new Set([".go", ".c", ".h", ".cc", ".cpp", ".rs", ".s", ".mod"]);
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const CSP_PROOF = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Open a URL in the default browser (Windows, macOS, Linux/BSD). Returns false if no opener could be started. */
export function openBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", '""', url.replace(/&/g, "^&")]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { const ch = spawn(cmd, args, { stdio: "ignore", detached: true, windowsVerbatimArguments: process.platform === "win32" }); ch.on("error", () => {}); ch.unref(); return true; } catch { return false; }
}

export function createUiServer({ root = process.cwd(), token = randomBytes(18).toString("base64url"), sample = false, days = 28, env = process.env } = {}) {
  const ws = new Workspace(root);
  let port = 0;
  const tok = Buffer.from(token);
  const okToken = (t) => { if (!t) return false; const b = Buffer.from(String(t)); return b.length === tok.length && timingSafeEqual(b, tok); };
  const cookieOf = (req) => (String(req.headers.cookie || "").match(/(?:^|;\s*)exhumo_ui=([^;]+)/) || [])[1];
  const send = (res, code, body, type = "application/json; charset=utf-8", extra = {}) => {
    res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin", "Content-Security-Policy": CSP, ...extra });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const json = (res, x) => (x == null ? send(res, 404, { error: "not found" }) : send(res, 200, x));

  const server = createServer((req, res) => {
    try {
      const host = String(req.headers.host || "");
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 421, { error: "wrong host" });
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "read-only" }, undefined, { Allow: "GET, HEAD" });
      const u = new URL(req.url, `http://${host}`);
      if (u.pathname === "/" && u.searchParams.has("t")) {
        if (!okToken(u.searchParams.get("t"))) return send(res, 403, "Wrong or expired link: start `exhumo ui` again and open the URL it prints.", "text/plain; charset=utf-8");
        return send(res, 302, "", "text/plain", { Location: u.searchParams.get("next") === "dashboard" ? "/dashboard/" : "/", "Set-Cookie": `exhumo_ui=${token}; HttpOnly; SameSite=Strict; Path=/` });
      }
      if (!okToken(cookieOf(req)) && !okToken(req.headers["x-exhumo-token"])) return send(res, 403, "Open the link `exhumo ui` printed: it carries the access token.", "text/plain; charset=utf-8");
      const id = u.searchParams.get("id");
      if (u.pathname === "/dashboard") return send(res, 302, "", "text/plain", { Location: "/dashboard/" });
      if (u.pathname.startsWith("/dashboard/")) return dashboard(u, res);
      switch (u.pathname) {
        case "/": return send(res, 200, readFileSync(join(ASSETS, "index.html")), TYPES[".html"]);
        case "/api/index": return json(res, ws.scan());
        case "/api/hunt": return json(res, ws.hunt(id));
        case "/api/output": { const o = ws.output(id, u.searchParams.get("seed"), u.searchParams.get("rep") || 0); return o == null ? send(res, 404, { error: "no saved output for this seed (hunts save the output of failing seeds)" }) : send(res, 200, o, TYPES[".txt"]); }
        case "/api/explain": return json(res, ws.explain(id));
        case "/api/verify": return json(res, ws.verify(id));
        case "/api/recording": return json(res, ws.recording(id));
        case "/api/bundle": return json(res, ws.bundle(id));
        case "/api/capsule": return json(res, ws.capsule(id));
        case "/api/source": {
          const f = ws.abs(u.searchParams.get("file")); const line = +u.searchParams.get("line") || 1;
          if (!SOURCE_EXT.has(extname(f)) || !existsSync(f) || statSync(f).size > 2e6) return send(res, 404, { error: "not a source file of this project" });
          const L = readFileSync(f, "utf8").split(/\r?\n/); const a = Math.max(1, line - 6), b = Math.min(L.length, line + 6);
          return send(res, 200, { file: ws.rel(f), line, from: a, lines: L.slice(a - 1, b) });
        }
        case "/proof": { const v = ws.verify(id); return v ? send(res, 200, proofHtml(v), TYPES[".html"], { "Content-Security-Policy": CSP_PROOF }) : send(res, 404, { error: "not found" }); }
      }
      if (u.pathname.startsWith("/assets/")) {
        const f = resolve(ASSETS, "." + decodeURIComponent(u.pathname.slice("/assets".length)));
        if (!f.startsWith(ASSETS + sep) || !TYPES[extname(f)] || !existsSync(f)) return send(res, 404, { error: "not found" });
        return send(res, 200, readFileSync(f), TYPES[extname(f)], extname(f) === ".woff2" ? { "Cache-Control": "max-age=86400" } : {});
      }
      return send(res, 404, { error: "not found" });
    } catch (e) { return send(res, e.status || 500, { error: e.message }); }
  });
  // ---- the Dashboard page: incidents + local hunts, computed per request from the files (read-only)
  let D = null;
  const dashMods = async () => (D ??= {
    view: await import("./integrations/dashboard-view.mjs"), store: await import("./integrations/store.mjs"), sample: await import("./integrations/sample.mjs"),
    notify: await import("./integrations/notify.mjs"), plan: await import("./plan.mjs") });
  async function dashboardJson(q) {
    const M = await dashMods();
    const plan = M.plan.currentPlan({ env });
    const want = Math.max(1, Math.min(400, +q.get("days") || days));
    if (sample) return M.view.dashboardModel(M.sample.sampleRecords({ days: want }), { now: Date.parse("2026-12-02T16:00:00Z"), days: want, quota: 5000, sample: true, team: "acme (sample)", plan });
    let config = {}; try { config = M.notify.loadConfig(root); } catch {}
    return M.view.dashboardModel(new M.store.Store(root).all(), { ws, days: want, quota: plan.hostedSeedMinutes, config, plan });
  }
  function dashboard(u, res) {
    const rel = u.pathname.slice("/dashboard".length);
    if (rel === "/") return send(res, 200, readFileSync(join(DASH, "index.html")), TYPES[".html"]);
    if (rel === "/api/dashboard") { dashboardJson(u.searchParams).then((m) => send(res, 200, m), (e) => send(res, 500, { error: e.message })); return; }
    if (rel === "/api/incident") {
      const id = u.searchParams.get("id") || ""; if (!/^inc-[0-9a-f]{12}$/.test(id)) return send(res, 400, { error: "id" });
      dashMods().then((M) => { const r = new M.store.Store(root).get(id); return r ? send(res, 200, r) : send(res, 404, { error: "not found" }); }, (e) => send(res, 500, { error: e.message })); return;
    }
    for (const base of [DASH, ASSETS]) {
      const f = resolve(base, "." + decodeURIComponent(rel));
      if (f.startsWith(base + sep) && TYPES[extname(f)] && existsSync(f) && statSync(f).isFile()) return send(res, 200, readFileSync(f), TYPES[extname(f)], extname(f) === ".woff2" ? { "Cache-Control": "max-age=86400" } : {});
    }
    return send(res, 404, { error: "not found" });
  }

  return {
    server, token, ws,
    listen: (p = 0) => new Promise((ok, ko) => { server.once("error", ko); server.listen(+p || 0, "127.0.0.1", () => { port = server.address().port; ok({ port, url: `http://127.0.0.1:${port}/?t=${token}` }); }); }),
    close: () => new Promise((ok) => server.close(ok)),
  };
}

export async function cmdUi({ opt: o }) {
  const root = resolve(o.root || o.dir || ".");
  if (!existsSync(root)) throw new Error(`${root} does not exist`);
  const ui = createUiServer({ root, sample: !!o.sample, days: +o.days || 28 });
  const { url: base, port } = await ui.listen(o.port);
  // --page dashboard (exhumo dashboard): the link lands on the Dashboard; the token sets the cookie for both pages
  const url = o.page === "dashboard" ? `${base}&next=dashboard` : base;
  const n = ui.ws.workDirs().length;
  if (o.json) process.stdout.write(JSON.stringify({ ok: true, command: "ui", url, port, root, workDirs: n }) + "\n");
  else process.stderr.write(`exhumo ui: ${url}\n  ${o.sample ? "Dashboard with SAMPLE DATA (a fictional team)" : n ? `reading ${n} work dir${n > 1 ? "s" : ""} under ${root}` : `no .exhumo/ under ${root} yet: run a hunt there (exhumo flaky -- go test ./...)`}; read-only, local only. Runs: /  Dashboard: /dashboard/. Ctrl+C to stop.\n`);
  if (!o["no-open"] && !process.env.EXHUMO_UI_NO_OPEN) openBrowser(url);
  const stop = () => { ui.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  await new Promise(() => {}); // serve until stopped
}
