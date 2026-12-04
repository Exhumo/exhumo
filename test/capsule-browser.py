#!/usr/bin/env python3
# Headless Chrome check of exhumo.capsule/2 share bundles (opt-in; needs python playwright and a Chromium with JSPI).
#   python3 test/capsule-browser.py <bundle dir> [<bundle dir> ...] [--chrome PATH] [--headers coi|none|sw] [--seek 0.5]
#                                   [--expect-recording]
# For each bundle: serves it on 127.0.0.1, opens it, waits for the in-browser replay and checks that the browser's
# hash equals the capsule's (the hash the Node engine gave). --headers coi serves COOP/COEP (cross-origin isolated);
# sw serves none and lets the bundle's service worker (coi-sw.js) isolate the page; none serves none and blocks
# service workers (an --smp capsule must then show the recording with a clear message). --expect-recording: the bundle must open on the
# recording (state "recording") with its reason, and no error. Prints one JSON document; exit 0 only if all hold.
import sys, json, time, threading, http.server, functools, socketserver, argparse, os, glob

ap = argparse.ArgumentParser()
ap.add_argument("bundles", nargs="+"); ap.add_argument("--chrome"); ap.add_argument("--headers", default="coi", choices=["coi", "none", "sw"])
ap.add_argument("--seek", default="0.5"); ap.add_argument("--expect-recording", action="store_true"); ap.add_argument("--timeout", type=int, default=300)
A = ap.parse_args()
from playwright.sync_api import sync_playwright

def wait_js(page, expr, timeout=30000):
    # polls with page.evaluate (CDP, not subject to the page's CSP): Playwright's wait_for_function builds its
    # predicate with new Function, which the viewer's Content-Security-Policy (no 'unsafe-eval') refuses
    import time as _t
    end = _t.time() + timeout / 1000
    while True:
        if page.evaluate(f"!!({expr})"): return True
        if _t.time() > end: raise TimeoutError(f"timed out waiting for {expr}")
        page.wait_for_timeout(200)

def chrome():
    if A.chrome: return A.chrome
    for p in [os.environ.get("EXHUMO_CHROME"), "/usr/bin/google-chrome", *glob.glob("/opt/pw-browsers/chromium-*/chrome-linux64/chrome"), *glob.glob(os.path.expanduser("~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome"))]:
        if p and os.path.exists(p): return p
    return None

def server(d):
    class H(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
        def end_headers(self):
            if A.headers == "coi":
                self.send_header("Cross-Origin-Opener-Policy", "same-origin"); self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
            self.send_header("Cache-Control", "no-store")
            super().end_headers()
    H.extensions_map.update({".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".capsule": "application/octet-stream"})
    s = socketserver.ThreadingTCPServer(("127.0.0.1", 0), functools.partial(H, directory=d)); s.daemon_threads = True
    threading.Thread(target=s.serve_forever, daemon=True).start()
    return s

def size_of(d):
    t = 0
    for r, _, fs in os.walk(d):
        for f in fs: t += os.path.getsize(os.path.join(r, f))
    return t

END = "['verified','different','error','recording'].includes(window.EXHUMO && window.EXHUMO.state)"
out, ok = {"headers": A.headers, "bundles": []}, True
with sync_playwright() as p:
    exe = chrome()
    b = p.chromium.launch(**({"executable_path": exe} if exe else {}), args=["--no-sandbox"])
    out["browser"] = b.version
    for d in A.bundles:
        srv = server(d); url = f"http://127.0.0.1:{srv.server_address[1]}/index.html"
        cap = [f for f in ("exhumo.capsule", "capsule.exh", "capsule/capsule.json") if os.path.exists(os.path.join(d, f))]
        ctx = b.new_context(viewport={"width": 1280, "height": 900}, **({"service_workers": "block"} if A.headers == "none" else {})); pg = ctx.new_page(); errs = []; logs = []
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: logs.append(m.text) if m.type == "error" else None)
        t0 = time.time(); pg.goto(url)
        # the service worker path reloads the page once
        wait_js(pg, END, timeout=A.timeout * 1000)
        if A.headers == "sw" and pg.evaluate("window.EXHUMO.state") == "loading": wait_js(pg, END, timeout=A.timeout * 1000)
        r = pg.evaluate("({state: EXHUMO.state, result: EXHUMO.result || null, metrics: EXHUMO.metrics, capsule: EXHUMO.capsule, error: EXHUMO.error || null, why: EXHUMO.why || null, isolated: crossOriginIsolated, sw: !!navigator.serviceWorker && !!navigator.serviceWorker.controller})")
        r["wallSeconds"] = round(time.time() - t0, 2); r["bundle"] = d; r["capsuleFile"] = cap[0] if cap else None
        r["capsuleBytes"] = os.path.getsize(os.path.join(d, cap[0])) if cap and not cap[0].endswith(".json") else None; r["bundleBytes"] = size_of(d)
        want = (r["capsule"] or {}).get("hash")
        if A.expect_recording:
            good = r["state"] == "recording" and bool(r["why"]) and not errs
        else:
            r["hashEqual"] = bool(r["result"] and r["result"]["hash"] == want)
            good = r["state"] == "verified" and r["hashEqual"] and r["result"]["sameTimeline"] and not errs
            if good and A.seek:
                frac = float(A.seek)
                pg.evaluate(f"(()=>{{const s=document.getElementById('scrub'); s.value={int(frac*1000)}; s.dispatchEvent(new Event('input')); EXHUMO.lastSeek=null;}})()")
                pg.click("#rerun"); wait_js(pg, "window.EXHUMO.lastSeek && !document.getElementById('rerun').disabled", timeout=A.timeout * 1000)
                r["seek"] = pg.evaluate("EXHUMO.lastSeek"); good = good and r["seek"]["same"]
        r["errors"] = errs + logs[:5]; r["ok"] = bool(good); ok = ok and good
        out["bundles"].append(r); ctx.close(); srv.shutdown()
    b.close()
out["ok"] = bool(ok)
print(json.dumps(out, indent=1))
sys.exit(0 if ok else 1)
