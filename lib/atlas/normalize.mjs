// Crash Atlas normalizer: raw crash text (Go panic / fatal error / goleak / race report, Python traceback,
// Node.js error stack, Java exception, or a plain symptom line) -> a version-independent signature.
//   normalize(text) -> { lang, kind, msg, msgClass, goroutines: [{state, frames:[key...]}], frames:[key...],
//                        modules:[...], tests:[...], versions:{module: version}, sigId }
// A frame key keeps only the function chain: "<pkg-last>.<Recv>.<func>" with addresses, arguments, line numbers,
// file paths, goroutine ids, closure numbers (.func2 -> .func), generic shapes ([...]), vendored prefixes,
// %2e escapes and /vN module suffixes removed. Runtime/stdlib/test-harness frames are dropped from the chain
// (they say how a goroutine waits, not which bug it is) but the wait state is kept.
import { createHash } from "node:crypto";

const sha = (s) => createHash("sha1").update(s).digest("hex").slice(0, 12);

// ---------- message classes ----------
export function normMsg(m) {
  if (!m) return "";
  return m
    .replace(/0x[0-9a-f]+/gi, "0x?")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/"[^"]*"/g, '"…"').replace(/'[^']*'/g, "'…'")
    .replace(/\bPT[0-9.]+S\b/g, "PT<d>S")
    .replace(/\b\d+(\.\d+)?(ns|µs|us|ms|s|m|h)\b/g, "<dur>")
    .replace(/\b\d+\b/g, "N")
    .replace(/\s+/g, " ").trim().slice(0, 200);
}

// ---------- Go ----------
// our own harness helpers (fresh/chaos: Dump/Fail print the stack of the oracle, not of the bug)
const HARNESS = /^chaos\.(Dump|Fail)$/;
const GO_STD = /^(runtime|internal|testing|reflect|sync|os|syscall|net|io|bufio|context|time|fmt|strings|bytes|errors|sort|math|log|crypto|encoding|unicode|path|strconv|container|regexp|go\.uber\.org\/goleak)(\/|\.|$)/;
const GO_PKG_MODULE = (pkg) => {
  const p = pkg.split("/");
  if (/^(github\.com|gitlab\.com|bitbucket\.org|gopkg\.in|go\.etcd\.io|k8s\.io|go\.opentelemetry\.io)$/.test(p[0])) return p.slice(0, 3).join("/");
  if (p[0] === "golang.org" && p[1] === "x") return p.slice(0, 3).join("/");
  if (p[0].includes(".")) return p.slice(0, 2).join("/").replace(/\/v\d+$/, "") === p[0] + "/" + (p[1] || "") ? p.slice(0, 2).join("/") : p[0];
  return p[0];
};

// "github.com/x/y/vendor/google.golang.org/grpc/internal/transport.(*http2Server).operateHeaders(0x4000..., {...})"
export function goFrame(line) {
  let s = line.trim();
  const created = s.startsWith("created by ");
  if (created) s = s.slice(11).replace(/ in goroutine \d+$/, "");
  // strip the call-argument list (frame lines always end with one; "created by" lines never do)
  if (!created && s.endsWith(")")) {
    let d = 0, i = s.length - 1;
    for (; i >= 0; i--) { if (s[i] === ")") d++; else if (s[i] === "(") { d--; if (d === 0) break; } }
    if (i > 0) s = s.slice(0, i);
  }
  const vend = s.lastIndexOf("/vendor/"); if (vend >= 0) s = s.slice(vend + 8);
  // split package path from the symbol: package ends at the first '.' after the last '/'
  const slash = s.lastIndexOf("/", s.indexOf("(") >= 0 ? s.indexOf("(") : s.length);
  const dot = s.indexOf(".", slash + 1);
  if (dot < 0) return null;
  let pkg = s.slice(0, dot), sym = s.slice(dot + 1);
  // dotted last path element (nats.go, yaml.v3): the runtime prints it as nats%2ego; decoded text is ambiguous
  const dm = sym.match(/^(go|v\d+|js|io|net|org|com)\.(?=\(|[A-Za-z_])/);
  if (dm && !/%2e/i.test(s) && /\(|\./.test(sym.slice(dm[0].length))) { pkg += "." + dm[1]; sym = sym.slice(dm[0].length); }
  pkg = pkg.replace(/%2e/gi, ".");
  sym = sym.replace(/^(main\.)+(?=\()/, "");             // range-over-func inlined iterators: main.main.(*T).m
  pkg = pkg.replace(/\/v\d+(?=\/|$)/g, "");
  sym = sym.replace(/\[[^\]]*\]/g, "")                  // generics: Map[go.shape.int,...] -> Map
           .replace(/\.func\d+(\.\d+)*/g, ".func")      // closures renumber between versions
           .replace(/\.gowrap\d+/g, ".gowrap").replace(/\.deferwrap\d+/g, ".deferwrap")
           .replace(/^glob\.\.func/, "glob.func").replace(/\.\d+$/, "");
  sym = sym.replace(/^\(\*([\w]+)\)/, "$1").replace(/^\(([\w]+)\)/, "$1");   // (*T).m -> T.m
  const last = pkg.split("/").pop();
  return { key: `${last}.${sym}`, pkg, module: GO_PKG_MODULE(pkg), std: GO_STD.test(pkg) };
}

function goVersions(text) {
  const v = {};
  for (const m of text.matchAll(/\/pkg\/mod\/([^\s@]+)@(v[\w.+-]+?)\//g)) v[m[1].replace(/!([a-z])/g, (_, c) => c.toUpperCase())] = m[2];
  for (const m of text.matchAll(/\/go(1\.\d+(?:\.\d+)?)\/src\//g)) v.go = m[1];
  for (const m of text.matchAll(/toolchain@v0\.0\.1-go(1\.\d+\.\d+)/g)) v.go = m[1];
  return v;
}

function parseGo(text) {
  const lines = text.split(/\r?\n/);
  let msg = "", kind = "go";
  const pm = text.match(/^\s*(panic: .*|fatal error: .*)$/m);
  if (pm) msg = pm[1].replace(/ \[recovered\].*$/, "");
  if (/WARNING: DATA RACE/.test(text)) { kind = "go-race"; msg = msg || "data race"; }
  if (/found unexpected goroutines/.test(text)) { kind = "go-leak"; msg = msg || "goleak: found unexpected goroutines"; }
  if (/test timed out after/.test(text)) msg = msg || "panic: test timed out";
  const bm = text.match(/^\s*(BUG\b.*)$/m); if (!msg && bm) msg = bm[1];
  // goroutine blocks: "goroutine N [state]:" / goleak "Goroutine N in state X, with F on top of the stack:" / race "Read at ... by goroutine N:"
  const gs = []; let cur = null;
  const open = (state) => { cur = { state: state || "", raw: [] }; gs.push(cur); };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if ((m = l.match(/^\s*goroutine \d+ \[([^\]]*)\]:/))) { open(m[1].replace(/, \d+ minutes?/, "").replace(/, locked to thread/, "")); continue; }
    if ((m = l.match(/Goroutine \d+ in state ([^,]+), with/))) { open(m[1]); continue; }
    if ((m = l.match(/^\s*(Previous )?(read|write|Read|Write) at 0x[0-9a-f]+ by (goroutine \d+|main goroutine):/))) { open("race-" + m[2].toLowerCase()); continue; }
    if ((m = l.match(/^\s*(Goroutine \d+|main goroutine) \((running|finished)\) created at:/))) { open("race-created"); continue; }
    if (!cur) continue;
    const t = l.trim();
    if (!t || /^\//.test(t) || /^[A-Za-z]:\\/.test(t) || /^\S+\.go:\d+/.test(t)) continue;          // file:line lines
    if (/^(\[|=+$|---|PASS|FAIL|ok\s|exit status|KA_DONE|panic:|fatal error:|\[signal|SUMMARY|WARNING|==)/.test(t)) { if (/^(PASS|FAIL|---|==)/.test(t)) cur = null; continue; }
    if (/^[\w.\/%\-]+\.[\w.()*\[\]]+\(.*\)?$|^created by /.test(t) || /^[\w.\/%\-]+\.\(\*?\w+(\[.*\])?\)\.\w+/.test(t)) cur.raw.push(t);
  }
  const goroutines = [];
  const isTest = /=== RUN|testing\.\(\*M\)|testing\.tRunner/.test(text);
  for (const g of gs) {
    const fr = g.raw.map(goFrame).filter(Boolean);
    const app = fr.filter((f) => !f.std && !HARNESS.test(f.key));
    if (!app.length) continue;
    if (isTest && app.every((f) => f.key === "main.main")) continue;   // the generated _testmain.go goroutine
    goroutines.push({ state: normState(g.state), frames: dedupe(app.map((f) => f.key)).slice(0, 12), modules: [...new Set(app.map((f) => f.module))] });
  }
  return { lang: "go", kind, msg, goroutines, versions: goVersions(text) };
}
function normState(s) {
  s = (s || "").toLowerCase();
  if (/chan send/.test(s)) return "chan send";
  if (/chan receive/.test(s)) return s.includes("nil chan") ? "chan receive (nil chan)" : "chan receive";
  if (/select/.test(s)) return "select";
  if (/mutex|semacquire|rwmutex/.test(s)) return "lock";
  if (/waitgroup/.test(s)) return "waitgroup";
  if (/cond/.test(s)) return "cond";
  if (/io wait|netpoll/.test(s)) return "io";
  if (/sleep/.test(s)) return "sleep";
  if (/race-/.test(s)) return s;
  return s ? (s === "running" || s === "runnable" ? "running" : s.split(",")[0]) : "";
}
const dedupe = (a) => a.filter((x, i) => x !== a[i - 1]);

// ---------- Python ----------
function parsePy(text) {
  const frames = []; let msg = "";
  // chained exceptions: keep the last traceback (the exception that actually escaped)
  const tb = text.split(/^Traceback \(most recent call last\):$/m); if (tb.length > 2) text = tb[tb.length - 1];
  const re = /^\s*File "([^"]+)", line \d+, in (\S+)/gm; let m;
  while ((m = re.exec(text))) {
    const file = m[1].replace(/\\/g, "/"); let mod;
    const sp = file.match(/(?:site|dist)-packages\/(.+)\.py$/) || file.match(/\/lib\/[^/]+\/(.+)\.py$/);
    mod = sp ? sp[1].replace(/\//g, ".").replace(/\.__init__$/, "") : file.split("/").pop().replace(/\.py$/, "");
    const std = !sp ? false : /^(asyncio|threading|concurrent|socket|selectors|http|ssl|queue|contextlib|functools|unittest|multiprocessing)\b/.test(mod) && !/site-packages/.test(file);
    if (m[2] === "<module>") continue;
    const mp = mod.split(".");
    frames.push({ key: `${mp.length > 1 ? mp[0] + "." + mp[mp.length - 1] : mp[0]}.${m[2].replace(/<lambda>/, "lambda")}`, module: mp[0], std });
  }
  const em = [...text.matchAll(/^(?:[\w.]+\.)?(\w+(?:Error|Exception|Warning|Exit|Interrupt|Cancelled\w*))(?::\s*(.*))?$/gm)].pop();
  if (em) msg = `${em[1]}: ${em[2] || ""}`.trim();
  frames.reverse(); // Python prints outermost first; the atlas stores innermost first like Go
  const app = frames.filter((f) => !f.std);
  return { lang: "python", kind: "py-exc", msg, goroutines: app.length ? [{ state: "", frames: dedupe(app.map((f) => f.key)).slice(0, 12), modules: [...new Set(app.map((f) => f.module))] }] : [], versions: {} };
}

// ---------- Node.js ----------
function parseNode(text) {
  const frames = []; let msg = "";
  const fm = text.match(/^(?:Uncaught )?((?:\w+)?(?:Error|Exception)\b[^\n]*)$/m); if (fm) msg = fm[1];
  const re = /^\s*at (?:async )?(?:(.+?) \()?((?:node:)?[^()\s]+?):\d+:\d+\)?\s*$/gm; let m;
  while ((m = re.exec(text))) {
    const fn = (m[1] || "<anon>").replace(/^new /, "").replace(/ \[as \w+\]/, "").replace(/^Object\./, "");
    const file = m[2].replace(/\\/g, "/");
    if (/^node:|internal\//.test(file)) continue;
    const nm = file.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\/(.*)$/);
    const mod = nm ? nm[1] : file.split("/").pop().replace(/\.[cm]?js$/, "");
    const leaf = nm ? nm[2].split("/").pop().replace(/\.[cm]?js$/, "") : mod;
    frames.push({ key: fn === "<anon>" ? `${mod}.${leaf}.<anon>` : `${mod}.${fn}`, module: mod });
  }
  return { lang: "node", kind: "node-exc", msg, goroutines: frames.length ? [{ state: "", frames: dedupe(frames.map((f) => f.key)).slice(0, 12), modules: [...new Set(frames.map((f) => f.module))] }] : [], versions: {} };
}

// ---------- Java ----------
const JAVA_STD = /^(java|javax|jdk|sun|com\.sun|org\.junit|junit)\./;
function parseJava(text) {
  const all = []; let msg = "";
  const em = text.match(/^(?:Exception in thread "[^"]*" |Caused by: )?((?:[a-z]\w*\.)+[A-Z]\w*(?:Exception|Error)(?::.*)?)$/m);
  if (em) msg = em[1].replace(/^(?:[a-z]\w*\.)+/, "");
  const re = /^\s*at ((?:[\w$]+\.)+)([\w$<>]+)\((?:[^)]*)\)/gm; let m;
  while ((m = re.exec(text))) {
    let cls = m[1].slice(0, -1), meth = m[2];
    cls = cls.replace(/\$\$Lambda\$?[\w/]*/g, "$$Lambda").replace(/\$\d+/g, "$anon");
    meth = meth.replace(/^lambda\$(\w+)\$\d+$/, "lambda$$$1");
    const parts = cls.split(".");
    all.push({ key: `${parts.slice(-1)[0]}.${meth}`, module: parts.slice(0, Math.min(3, parts.length - 1)).join("."), std: JAVA_STD.test(cls + ".") });
  }
  const app = all.filter((f) => !f.std);
  return { lang: "java", kind: "java-exc", msg, goroutines: app.length ? [{ state: "", frames: dedupe(app.map((f) => f.key)).slice(0, 12), modules: [...new Set(app.map((f) => f.module))] }] : [], versions: {} };
}

// ---------- free text (issue body, test name, symptom line) ----------
function parseText(text) {
  // Go-ish identifiers mentioned in prose: "grpc.(*Server).serveStreams.func2", "(*Conn).removeSub", "checkDrained".
  // The text is a stranger's paste: both scans stay linear (the package prefix starts at a boundary, at most 9 dotted
  // components), so 200 KB of "a" or "a." cannot stall a lookup or the hooks receiver for minutes.
  const keys = [];
  for (const m of text.matchAll(/(?:(?<![\w\-\/])((?:[\w\-]+\/)*[\w\-]+\.))?\(\*?(\w+)\)\.(\w+(?:\.func\d+)?)/g)) {
    const pkg = m[1] ? m[1].slice(0, -1).split("/").pop() : null;
    keys.push({ key: `${pkg ? pkg + "." : "*."}${m[2]}.${m[3].replace(/\.func\d+/, ".func")}`, pkg });
  }
  // bare dotted function names in prose: serveStreams.func2, decreaseConnCount, http3.(*Server) handled above
  for (const m of text.matchAll(/\b([a-z]\w*(?:\.[A-Za-z]\w*){0,8}\.(?:func\d+|[A-Z]\w*|[a-z]+[A-Z]\w*))\b/g)) {
    if (/^(go|nats|v\d|github|golang|google|www|e)\b/.test(m[1]) || /\.(go|com|org|io|md|json|txt)$/.test(m[1])) continue;
    const k = "*." + m[1].replace(/\.func\d+/, ".func"); if (!keys.some((x) => x.key.endsWith(m[1].replace(/\.func\d+/, ".func")))) keys.push({ key: k });
  }
  const msgm = text.match(/(panic: [^\n'"`]+|fatal error: [^\n'"`]+|(send on closed channel|close of closed channel|nil pointer dereference|all goroutines are asleep - deadlock!|concurrent map (?:writes|read and map write)|index out of range|negative WaitGroup counter|sync: unlock of unlocked mutex|data race))/i);
  const tests = [...text.matchAll(/\b(Test[A-Z]\w+)/g)].map((m) => m[1]);
  const bare = [...text.matchAll(/\b([a-z]\w*[A-Z]\w*|[A-Z]\w*[a-z]\w*[A-Z]\w*)\b/g)].map((m) => m[1]);
  let msg = msgm ? (msgm[2] && !/^(panic|fatal)/i.test(msgm[1]) ? msgm[1] : msgm[1]) : "";
  const canon = text.match(/(send on closed channel|close of closed channel|close of nil channel|invalid memory address or nil pointer dereference|all goroutines are asleep - deadlock!|concurrent map (?:writes|read and map write|iteration and map write)|index out of range(?: \[\d+\] with length \d+)?|negative WaitGroup counter|sync: (?:unlock of unlocked mutex|negative WaitGroup counter)|found unexpected goroutines|test timed out)/i);
  if (canon) msg = (/deadlock|concurrent map|unexpected goroutines|timed out/.test(canon[1]) ? "" : /nil pointer|index out of range/.test(canon[1]) ? "panic: runtime error: " : "panic: ") + canon[1];
  if (/found unexpected goroutines/.test(msg)) msg = "goleak: found unexpected goroutines";
  if (/all goroutines are asleep/.test(msg)) msg = "fatal error: all goroutines are asleep - deadlock!";
  if (/nil pointer/.test(msg)) msg = "panic: runtime error: invalid memory address or nil pointer dereference";
  return { lang: "text", kind: "text", msg: msg.trim(), goroutines: keys.length ? [{ state: "", frames: keys.map((k) => k.key), modules: [] }] : [], versions: {}, tests, words: bare };
}

export function detect(text) {
  if (/^\s*goroutine \d+ \[|Goroutine \d+ in state|WARNING: DATA RACE|\.go:\d+ \+0x/m.test(text)) return "go";
  if (/Traceback \(most recent call last\)|^\s*File "[^"]+", line \d+, in /m.test(text)) return "python";
  if (/^\s*at (?:(?:[\w$]+\.)+[\w$<>]+)\((?:[\w$]+\.java:\d+|Native Method|Unknown Source)/m.test(text)) return "java";
  if (/^\s*at .*\.[cm]?js:\d+:\d+\)?\s*$/m.test(text)) return "node";
  return "text";
}

export function normalize(text, hint) {
  const lang = hint || detect(text);
  const r = lang === "go" ? parseGo(text) : lang === "python" ? parsePy(text) : lang === "java" ? parseJava(text) : lang === "node" ? parseNode(text) : parseText(text);
  if (lang !== "text") { const t = parseText(text); r.tests = t.tests; r.words = t.words; }
  if (!r.msg) { const ls = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean); const sl = ls.find((l) => /^(BUG|VIOLATION|ERROR|FAIL|Error|panic|HANG|fatal)\b/.test(l)) || (lang === "text" ? ls.find((l) => !/^(hash |init:|seed \d+:|---|=== RUN)/.test(l)) : null); if (sl) r.msg = sl; }
  r.msgClass = normMsg(r.msg.replace(/^BUG (round \d+:? )?/, "BUG ").replace(/^\[k=\d+ \w+\] .*?-> /, ""));
  // primary chain: the panicking goroutine for panics, else the longest app chain; leak/deadlock keep all
  const main = r.goroutines[0];
  r.frames = main ? main.frames : [];
  r.modules = [...new Set(r.goroutines.flatMap((g) => g.modules))];
  r.sigId = sha([r.lang, r.msgClass.replace(/\bN\b/g, ""), ...(r.goroutines.length > 1 ? r.goroutines.map((g) => g.state + ":" + g.frames.slice(0, 3).join(">")).sort() : r.frames.slice(0, 5))].join("|"));
  return r;
}
