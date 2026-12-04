#!/usr/bin/env python3
# Headless Chrome check of an `exhumo share` bundle (opt-in; needs python playwright and a Chromium with JSPI).
#   python3 test/share-browser.py <bundle dir> [--chrome PATH] [--shots PREFIX] [--seeks 0.5,0.9,0.999] [--expect HASH]
# Serves the bundle on 127.0.0.1, opens it at laptop width, waits for the in-browser replay, and checks that the
# browser's hash equals the capsule's (the Node hash `exhumo share` checked before writing it) and that the timeline
# is the same; measures time to first crash and the re-execution seek latency; then opens it without JSPI (the
# recording must still show) and at phone width (no sideways scroll). Prints one JSON document; exit 0 only if all hold.
import sys, json, time, threading, http.server, functools, socketserver, argparse, os, glob

ap = argparse.ArgumentParser()
ap.add_argument("bundle"); ap.add_argument("--chrome"); ap.add_argument("--shots"); ap.add_argument("--seeks", default="0.5,0.9,0.999"); ap.add_argument("--expect")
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
    for p in [os.environ.get("EXHUMO_CHROME"), *glob.glob("/opt/pw-browsers/chromium-*/chrome-linux64/chrome"), *glob.glob(os.path.expanduser("~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome"))]:
        if p and os.path.exists(p): return p
    return None

class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
H.extensions_map.update({".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json"})
srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), functools.partial(H, directory=A.bundle)); srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f"http://127.0.0.1:{srv.server_address[1]}/index.html"
END = "['verified','different','error','recording'].includes(window.EXHUMO && window.EXHUMO.state)"
out, ok = {}, True
with sync_playwright() as p:
    exe = chrome()
    b = p.chromium.launch(**({"executable_path": exe} if exe else {}), args=["--no-sandbox"])
    out["browser"] = b.version
    # 1. laptop: live replay, hash, timeline, seeks
    pg = b.new_context(viewport={"width": 1280, "height": 900}).new_page(); errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    t0 = time.time(); pg.goto(URL); wait_js(pg, END, timeout=300000)
    d = pg.evaluate("({state: EXHUMO.state, result: EXHUMO.result || null, metrics: EXHUMO.metrics, capsule: EXHUMO.capsule, error: EXHUMO.error || null})")
    d["wallSeconds"] = round(time.time() - t0, 2)
    want = A.expect or (d["capsule"] or {}).get("hash")
    d["hashEqual"] = bool(d["result"] and d["result"]["hash"] == want)
    ok &= d["state"] == "verified" and d["hashEqual"] and d["result"]["sameTimeline"]
    if A.shots: pg.screenshot(path=f"{A.shots}-laptop.png", full_page=True)
    seeks = []
    if d["state"] == "verified":
        for frac in [float(x) for x in A.seeks.split(",") if x]:
            pg.evaluate(f"(()=>{{const s=document.getElementById('scrub'); s.value={int(frac*1000)}; s.dispatchEvent(new Event('input')); EXHUMO.lastSeek=null;}})()")
            pg.click("#rerun"); wait_js(pg, "window.EXHUMO.lastSeek && !document.getElementById('rerun').disabled", timeout=300000)
            s = pg.evaluate("EXHUMO.lastSeek"); s["frac"] = frac; seeks.append(s); ok &= s["same"]
        d["scrubMs"] = round(pg.evaluate("(()=>{const s=document.getElementById('scrub');const t0=performance.now();for(let i=0;i<=200;i++){s.value=i*5;s.dispatchEvent(new Event('input'));}return (performance.now()-t0)/201})()"), 3)
    d["seeks"] = seeks; d["errors"] = errs; ok &= not errs
    out["laptop"] = d
    # 2. no JSPI (Firefox/Safari today): the reporter's recording, with a clear message
    c2 = b.new_context(viewport={"width": 1280, "height": 900}); c2.add_init_script("delete WebAssembly.Suspending; delete WebAssembly.promising;")
    p2 = c2.new_page(); e2 = []; p2.on("pageerror", lambda e: e2.append(str(e)))
    p2.goto(URL); wait_js(p2, END, timeout=60000)
    out["noJspi"] = p2.evaluate("({state: EXHUMO.state, message: document.getElementById('vt').textContent, scrubEnabled: !document.getElementById('scrub').disabled})"); out["noJspi"]["errors"] = e2
    ok &= out["noJspi"]["state"] == "recording" and out["noJspi"]["scrubEnabled"] and not e2
    if A.shots: p2.screenshot(path=f"{A.shots}-nojspi.png")
    # 3. phone width: viewing works, nothing wider than the screen
    c3 = b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, device_scale_factor=2)
    p3 = c3.new_page(); e3 = []; p3.on("pageerror", lambda e: e3.append(str(e)))
    p3.goto(URL); wait_js(p3, END, timeout=60000)
    out["phone"] = p3.evaluate("({state: EXHUMO.state, scrollWidth: document.documentElement.scrollWidth, width: innerWidth})"); out["phone"]["errors"] = e3
    ok &= out["phone"]["scrollWidth"] <= out["phone"]["width"] and not e3
    if A.shots: p3.screenshot(path=f"{A.shots}-phone.png", full_page=True)
    b.close()
out["ok"] = bool(ok)
print(json.dumps(out, indent=1))
sys.exit(0 if ok else 1)
