// exhumo dashboard: the local monitoring view of .exhumo/incidents (same rules as `exhumo ui`):
// - 127.0.0.1 only, free port or --port, random token: the printed URL carries it once, then an HttpOnly
//   SameSite=Strict cookie; anything without it gets 403
// - Host header checked (no DNS rebinding), GET/HEAD only, strict CSP, own assets only (fonts vendored), no external
//   request; it never writes and runs nothing but the browser opener
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, resolve, sep, extname, dirname } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Store } from "./store.mjs";
import { buildDashboard } from "./dashboard-data.mjs";
import { sampleRecords } from "./sample.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// standalone: <repo>/assets/dashboard; in the package: <pkg>/assets/dashboard, sharing fonts and logo with assets/ui
export const ASSETS = [resolve(HERE, "..", "assets", "dashboard"), resolve(HERE, "..", "..", "assets", "dashboard")].find((d) => existsSync(join(d, "index.html"))) || resolve(HERE, "..", "assets", "dashboard");
const SHARED = resolve(ASSETS, "..", "ui");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// bar widths and day indices are set through the CSSOM by app.js, so no inline style is needed

export function createDashboardServer({ root = process.cwd(), token = randomBytes(18).toString("base64url"), sample = false, days = 28, quota = null } = {}) {
  const store = new Store(root);
  let port = 0;
  const tok = Buffer.from(token);
  const okToken = (t) => { if (!t) return false; const b = Buffer.from(String(t)); return b.length === tok.length && timingSafeEqual(b, tok); };
  const cookieOf = (req) => (String(req.headers.cookie || "").match(/(?:^|;\s*)exhumo_dash=([^;]+)/) || [])[1];
  const send = (res, code, body, type = "application/json; charset=utf-8", extra = {}) => {
    res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin", "Content-Security-Policy": CSP, ...extra });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const model = () => sample ? buildDashboard(sampleRecords({ days }), { now: Date.parse("2026-12-02T16:00:00Z"), days, quota: quota ?? 5000, sample: true, team: "acme (sample)" })
    : buildDashboard(store.all(), { days, quota });
  const server = createServer((req, res) => {
    try {
      const host = String(req.headers.host || "");
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 421, { error: "wrong host" });
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "read-only" }, undefined, { Allow: "GET, HEAD" });
      const u = new URL(req.url, `http://${host}`);
      if (u.pathname === "/" && u.searchParams.has("t")) {
        if (!okToken(u.searchParams.get("t"))) return send(res, 403, "Wrong or expired link: start `exhumo dashboard` again and open the URL it prints.", "text/plain; charset=utf-8");
        return send(res, 302, "", "text/plain", { Location: "/", "Set-Cookie": `exhumo_dash=${token}; HttpOnly; SameSite=Strict; Path=/` });
      }
      if (!okToken(cookieOf(req)) && !okToken(req.headers["x-exhumo-token"])) return send(res, 403, "Open the link `exhumo dashboard` printed: it carries the access token.", "text/plain; charset=utf-8");
      if (u.pathname === "/") return send(res, 200, readFileSync(join(ASSETS, "index.html")), TYPES[".html"]);
      if (u.pathname === "/api/dashboard") return send(res, 200, model());
      if (u.pathname === "/api/incident") { const id = u.searchParams.get("id") || ""; if (!/^inc-[0-9a-f]{12}$/.test(id)) return send(res, 400, { error: "id" }); const r = store.get(id); return r ? send(res, 200, r) : send(res, 404, { error: "not found" }); }
      const rel = "." + decodeURIComponent(u.pathname);
      let f = resolve(ASSETS, rel);
      if (!f.startsWith(ASSETS + sep) || !TYPES[extname(f)]) return send(res, 404, { error: "not found" });
      if (!existsSync(f)) { f = resolve(SHARED, rel); if (!f.startsWith(SHARED + sep) || !existsSync(f)) return send(res, 404, { error: "not found" }); }
      return send(res, 200, readFileSync(f), TYPES[extname(f)], extname(f) === ".woff2" ? { "Cache-Control": "max-age=86400" } : {});
    } catch (e) { return send(res, e.status || 500, { error: e.message }); }
  });
  return {
    server, token, store, model,
    listen: (p = 0) => new Promise((ok, ko) => { server.once("error", ko); server.listen(+p || 0, "127.0.0.1", () => { port = server.address().port; ok({ port, url: `http://127.0.0.1:${port}/?t=${token}` }); }); }),
    close: () => new Promise((ok) => server.close(ok)),
  };
}
