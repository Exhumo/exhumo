// Test names, failure signatures and stack frames from Python and JavaScript guest output (pytest, unittest, plain
// tracebacks; node --test, jest, mocha, vitest, uncaught errors). The engine uses rtTests/rtSignature only when the
// Go patterns find nothing, so Go/C/Rust records are unchanged.

const uniq = (a) => [...new Set(a)];
const clean = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** failing test ids */
export function rtTests(out0) {
  const out = clean(out0);
  const t = [];
  // pytest short summary: "FAILED tests/test_x.py::test_y - AssertionError: ..." / "ERROR tests/...::test_z"
  for (const m of out.matchAll(/^(?:FAILED|ERROR) (\S+::\S+?)(?: - .*)?$/gm)) t.push(m[1]);
  // pytest without the summary (-rN, -q -q): "tests/test_x.py::test_y FAILED"
  if (!t.length) for (const m of out.matchAll(/^(\S+\.py::\S+) (?:FAILED|ERROR)\b/gm)) t.push(m[1]);
  // unittest: "FAIL: test_y (pkg.mod.Class.test_y)"
  for (const m of out.matchAll(/^(?:FAIL|ERROR): (\S+) \(([^)]+)\)/gm)) t.push(m[2].endsWith(m[1]) ? m[2] : `${m[2]}.${m[1]}`);
  // TAP (node --test --test-reporter=tap, tap, mocha -R tap): "not ok 3 - name"
  for (const m of out.matchAll(/^\s*not ok \d+ - (.+?)(?:\s+#\s.*)?$/gm)) t.push(m[1].trim());
  // node --test spec reporter: the "✖ failing tests:" section lists "✖ name (12.3ms)"
  const fi = out.indexOf("✖ failing tests:");
  if (fi >= 0) for (const m of out.slice(fi).matchAll(/^\s*✖ (.+?) \(\d[\d.]*m?s\)\s*$/gm)) t.push(m[1].trim());
  else for (const m of out.matchAll(/^\s*✖ (.+?) \(\d[\d.]*m?s\)\s*$/gm)) t.push(m[1].trim());
  // jest: "  ● Suite › test name"
  for (const m of out.matchAll(/^\s*● (.+? › .+|[^›\n]+?)$/gm)) if (!/^(Test suite failed to run|Console)$/.test(m[1].trim())) t.push(m[1].trim());
  // vitest: " FAIL  test/x.test.ts > suite > name"
  for (const m of out.matchAll(/^\s*(?:FAIL|×)\s+(\S+\.(?:[cm]?[jt]sx?)) > (.+?)(?:\s+\d+ms)?$/gm)) t.push(`${m[1]} > ${m[2].trim()}`);
  // mocha spec: "  1) suite\n       test name:" in the failure details
  for (const m of out.matchAll(/^\s+\d+\) (.+)\n\s+(.+):\n/gm)) t.push(`${m[1].trim()} ${m[2].trim()}`);
  return uniq(t).slice(0, 50);
}

/**
 * The part of the output about one failing test: pytest's failure block "____ Class.test_x ____" (up to the next
 * block or the summary), a unittest "FAIL: test_x (...)" block, a node --test / mocha / jest block naming the test;
 * the whole output when none is found. The short-summary line of that test is appended (its reason).
 */
export function rtSection(out0, test) {
  const out = clean(out0); if (!test) return out;
  const L = out.split(/\r?\n/);
  const py = test.includes("::") ? test.split("::").slice(1).join(".") : null;
  const isHead = (l) => /^_{3,} .+ _{3,}$/.test(l) || /^={5,} .+ ={5,}$/.test(l);
  let i = -1;
  if (py) i = L.findIndex((l) => /^_{3,} .+ _{3,}$/.test(l) && l.replace(/^_+ | _+$/g, "") === py);
  if (i < 0) i = L.findIndex((l) => /^(FAIL|ERROR): /.test(l) && l.includes(test.split(".").pop()));
  if (i < 0) i = L.findIndex((l) => l.includes(`✖ ${test}`) || l.includes(`● ${test}`) || l.includes(`not ok`) && l.includes(test));
  if (i < 0) return out;
  let j = i + 1; while (j < L.length && !isHead(L[j]) && !/^(FAIL|ERROR): /.test(L[j]) && !/^\s*✖ /.test(L[j]) && !/^\s*● /.test(L[j])) j++;
  const sum = L.find((l) => l.startsWith(`FAILED ${test} - `) || l.startsWith(`ERROR ${test} - `));
  return [...L.slice(i, j), ...(sum ? [sum] : [])].join("\n") + "\n";
}

/** a one-line failure signature: the exception (type: message) of the first failure */
export function rtSignature(out0) {
  const out = clean(out0);
  let m;
  if ((m = out.match(/^(Fatal Python error: .*)$/m))) return m[1].slice(0, 160);
  if ((m = out.match(/^(FATAL ERROR: .*|# Fatal error in .*)$/m))) return m[1].slice(0, 160);
  // pytest "E   SomeError: msg" (first E line that names an exception), else the short summary reason
  if ((m = out.match(/^E\s+((?:[\w.]+\.)?[A-Z]\w*(?:Error|Exception|Exit|Warning|Interrupt|Timeout|Failure)\b.*)$/m))) return m[1].trim().slice(0, 160);
  if ((m = out.match(/^(?:FAILED|ERROR) \S+ - (.+)$/m))) return m[1].trim().slice(0, 160);
  // a Python traceback: the line after the last frame
  if ((m = out.match(/Traceback \(most recent call last\):\n(?:[ \t]+.*\n)+([\w.]+(?:Error|Exception|Exit|Interrupt|Warning)?\b.*)/))) return m[1].trim().slice(0, 160);
  // JavaScript: "AssertionError [ERR_ASSERTION]: msg", "TypeError: msg", "Error: msg" (first such line)
  if ((m = out.match(/^\s*((?:Uncaught )?(?:[A-Z]\w*)?Error(?: \[\w+\])?: .+)$/m))) return m[1].trim().slice(0, 160);
  if ((m = out.match(/^\s*(expected .+ to .+)$/m))) return m[1].trim().slice(0, 160);
  return null;
}

/**
 * Stack frames of the first failure, innermost last (Python order): [{ file, line, func, code, lib }]
 * lib: true for frames in installed packages, the standard library or runtime internals (not the project's code).
 */
export function rtFrames(out0) {
  const out = clean(out0);
  const frames = [];
  const isLib = (f) => /(site-packages|dist-packages|\/usr\/local\/lib\/python\d|node_modules|^node:|internal\/)/.test(f);
  // pytest long format: "path/to/file.py:17: AssertionError" lines, one per frame, after the failure header
  const pi = out.search(/^_{3,} .+ _{3,}$/m);
  if (pi >= 0) {
    // entries end with "file.py:12: in func" (outer frames) or "file.py:17: SomeError" (the raising frame); the
    // function of the raising frame is the nearest "def" line of its source listing
    let def = null, code = null;
    for (const l of out.slice(pi).split(/\r?\n/)) {
      if (/^_{3,} .+ _{3,}$/.test(l) && frames.length) break; // the next failure
      const d = /^\s*(?:>\s*)?(?:async )?def (\w+)/.exec(l); if (d) def = d[1];
      const c = /^>\s+(\S.*)$/.exec(l); if (c) code = c[1];
      const m = /^(\S+\.py):(\d+):(?: (\S.*)|\s*)$/.exec(l);
      if (m) { const inF = /^in (\S+)/.exec(m[3] || ""); frames.push({ file: m[1], line: +m[2], func: inF ? inF[1] : def, code: code || (inF ? null : m[3] || null), lib: isLib(m[1]) }); def = null; code = null; }
    }
    if (frames.length) return frames;
  }
  // Python traceback (the last one in the output: the one that ended the run or failed the test)
  const tbs = [...out.matchAll(/Traceback \(most recent call last\):\n((?:[ \t]+.*\n)+)/g)];
  if (tbs.length) {
    const body = tbs[tbs.length - 1][1];
    for (const m of body.matchAll(/^\s+File "([^"]+)", line (\d+), in (\S+)\n(?:\s{4,}(\S.*)\n)?/gm)) frames.push({ file: m[1], line: +m[2], func: m[3], code: m[4]?.trim() || null, lib: isLib(m[1]) });
    if (frames.length) return frames;
  }
  // JavaScript: "    at fn (file:line:col)" / "    at file:line:col" -> innermost first in V8, reversed here
  const ji = out.search(/^\s*(?:Uncaught )?(?:[A-Z]\w*)?Error(?: \[\w+\])?: /m);
  if (ji >= 0) {
    const js = [];
    for (const m of out.slice(ji).matchAll(/^\s+at (?:(?:async )?(\S+?) \()?((?:file:\/\/)?[^\s()]+?):(\d+):\d+\)?$/gm)) { js.push({ file: m[2].replace(/^file:\/\//, ""), line: +m[3], func: m[1] || null, code: null, lib: isLib(m[2]) }); if (js.length >= 30) break; }
    return js.reverse();
  }
  return frames;
}

/** the frame to look at first: the innermost frame in the project's own code */
export function userFrame(frames) {
  for (let i = frames.length - 1; i >= 0; i--) if (!frames[i].lib) return frames[i];
  return frames[frames.length - 1] || null;
}
