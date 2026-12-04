// What replay, gallery replay and hunt print about a guest run: a short result block first (verdict, seed, hash, the
// first panic or failure line and where it is), then the guest console without the engine's own lines.
// Display only: the saved output file stays the raw console, and the output hash (lib/engine.mjs) is computed from
// the raw console exactly as before, whatever is shown here.

// lines the engine and its init print around every program: not the program's output
const ENGINE_LINE = [
  /^KA_DONE status=\d+\s*$/, // init: the program's wait status (the verdict is in the result block)
  /^\[\s*\d+\.\d+\]/, // kernel messages ([   11.397910] reboot: Power down, boot noise)
  /^init: lo up\s*$/, // init brought the loopback interface up
  /^@EXHUMO_READY\s*$/, // runtime images: the fork marker after start-up
];
export const isEngineLine = (l) => ENGINE_LINE.some((re) => re.test(l));

/** the console as displayed: CRs and engine lines removed, no trailing blank lines -> [lines] */
export function displayLines(raw) {
  const L = String(raw ?? "").replace(/\r/g, "").split("\n").filter((l) => !isEngineLine(l));
  while (L.length && !L[L.length - 1].trim()) L.pop();
  while (L.length && !L[0].trim()) L.shift();
  return L;
}

const SIG = /^(panic: .*|fatal error: .*|WARNING: DATA RACE.*|Segmentation fault.*|thread '.*' panicked.*|Traceback \(most recent call last\):.*|AddressSanitizer.*|ThreadSanitizer.*)$/;
const FILE_LINE = /^\s*(\S+?\.(?:go|c|cc|cpp|h|rs|py|js|mjs|cjs|ts)):(\d+)(?::\d+)?(?:\s|:|,|$)/;
const SKIP_FRAME = /^(runtime\.|testing\.|panic$|reflect\.|created by )/;
const frameName = (l) => l.trim().replace(/\([^()]*\)\s*$/, "").replace(/\s+in goroutine \d+$/, "");

/**
 * The first failure of a run: -> { line, at, func } or null. line: the panic / fatal error / race / crash line, else
 * the first failing test with its message; at: file:line of the first frame of the program (runtime and testing
 * frames skipped), func: its function.
 */
export function firstFailure(raw) {
  const L = String(raw ?? "").replace(/\r/g, "").split("\n");
  const i = L.findIndex((l) => SIG.test(l));
  if (i >= 0) {
    const line = L[i].slice(0, 200);
    const rust = /panicked at (\S+?:\d+)(?::\d+)?:?/.exec(L[i]);
    if (rust) return { line, at: rust[1], func: null };
    let first = null;
    for (let k = i + 1; k < Math.min(L.length, i + 400); k++) {
      const m = FILE_LINE.exec(L[k]);
      if (!m) continue;
      const fn = k > i + 1 ? frameName(L[k - 1]) : null;
      const fr = { line, at: `${m[1]}:${m[2]}`, func: fn && !FILE_LINE.test(L[k - 1]) ? fn : null };
      if (!first) first = fr;
      if (!fr.func || !SKIP_FRAME.test(fr.func)) return fr;
    }
    return first || { line, at: null, func: null };
  }
  // a failing Go test without a panic: --- FAIL: TestX, then its first "file.go:N: message" line
  const t = L.findIndex((l) => /^\s*--- FAIL: \S+/.test(l));
  if (t >= 0) {
    const name = /--- FAIL: (\S+)/.exec(L[t])[1];
    for (let k = t + 1; k < Math.min(L.length, t + 50); k++) {
      const m = /^\s+(\S+\.go):(\d+): (.*)$/.exec(L[k]);
      if (m) return { line: `--- FAIL: ${name}: ${m[3]}`.slice(0, 200), at: `${m[1]}:${m[2]}`, func: null };
      if (/^\s*--- (FAIL|PASS)|^(FAIL|ok|PASS)\b/.test(L[k])) break;
    }
    return { line: L[t].trim(), at: null, func: null };
  }
  return null;
}

/** "exit 2" / "killed by signal 9" from init's wait status (KA_DONE status=N), or null */
export function exitText(status) {
  if (status === null || status === undefined || !Number.isFinite(+status)) return null;
  const s = +status;
  return (s & 0x7f) === 0 ? `exit ${s >> 8}` : `killed by signal ${s & 0x7f}`;
}

/** the failure lines of a result block: ["  panic: ...", "    at file:line (func)"] */
export function failureLines(f, indent = "  ") {
  if (!f) return [];
  return [`${indent}${f.line}`, ...(f.at ? [`${indent}  at ${f.at}${f.func ? `  ${f.func}` : ""}`] : [])];
}

/**
 * The console part after the result block. all: --console; fail: the run failed. Shown in full with --console, or
 * when the run failed and the console is short; else its tail. Always names the raw file.
 * -> { head: "console: ..." (a line for the result block), body: text after the block ("" for none), shown, lines }
 */
export function consoleSection(raw, { all = false, fail = false, file = null, short = 40, tail = 10, flag = "--console" } = {}) {
  const L = displayLines(raw);
  const where = file ? `: ${file}` : "";
  if (!L.length) return { head: `  console: no program output${file ? ` (raw: ${file})` : ""}`, body: "", shown: "none", lines: 0 };
  if (all || (fail && L.length <= short) || L.length <= tail) {
    return { head: `  console: ${L.length} line${L.length === 1 ? "" : "s"} below, engine lines hidden (raw${where})`, body: `\n\n--- guest console ---\n${L.join("\n")}\n--- end of guest console ---`, shown: "all", lines: L.length };
  }
  const t = L.slice(-tail);
  return { head: `  console: ${L.length} lines, the last ${t.length} below (all of them: ${flag}; raw${where})`, body: `\n\n--- guest console, last ${t.length} of ${L.length} lines ---\n${t.join("\n")}\n--- end of guest console ---`, shown: "tail", lines: L.length };
}
