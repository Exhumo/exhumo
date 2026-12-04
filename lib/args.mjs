// Tiny argv parser: positional args, --key value, --key=value, boolean flags; everything after "--" is passthrough.
export const BOOL = new Set(["json", "test", "first", "main", "quiet", "help", "no-hosts", "keep", "all-output", "recheck", "version", "exact", "anchored", "offline", "fixed", "public-only", "subsets", "no-early", "race", "agents", "mcp", "dry-run", "no-snapshots", "keep-snapshots", "no-fixtures", "boot", "console", "yes"]);

// parse(argv, { cmd }): with a command named in lib/cli-spec.mjs OPTIONS, an option it does not take is an error
// (with a "did you mean"), before its value is read.
let SPEC = null;
export function parse(argv, { cmd = null } = {}) {
  const dd = argv.indexOf("--");
  const head = dd < 0 ? argv : argv.slice(0, dd), rest = dd < 0 ? [] : argv.slice(dd + 1);
  const pos = [], opt = {}, multi = { file: [], env: [] };
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    if (a.startsWith("--")) {
      let [k, v] = a.slice(2).split(/=(.*)/s);
      if (cmd && SPEC) { const e = SPEC.unknownOption(cmd, k); if (e) throw new Error(e); }
      if (v === undefined) { if (BOOL.has(k)) v = true; else { v = head[++i]; if (v === undefined) throw new Error(`--${k} needs a value`); } }
      if (k in multi) multi[k].push(v); else opt[k] = v;
    } else if (a === "-j") opt.jobs = head[++i];
    else if (a === "-o") opt.out = head[++i];
    else if (a === "-h") opt.help = true;
    else pos.push(a);
  }
  // init --agents --file <name>: the instruction file to write (the last one given), not an initrd file
  if (cmd === "init") { if (multi.file.length) opt.file = multi.file[multi.file.length - 1]; multi.file = []; }
  // --file /guest/path=/host/path (repeatable): extra files in the initrd
  opt.files = Object.fromEntries(multi.file.map((f) => { const i = f.indexOf("="); if (i < 1) throw new Error(`--file wants /guest/path=/host/path, got ${f}`); return [f.slice(0, i), f.slice(i + 1)]; }));
  // --env KEY=VALUE (repeatable): environment of the program in a Python/Node.js runtime image (lib/rt)
  if (multi.env.length) opt.env = multi.env;
  return { pos, opt, rest };
}
/** load the option lists once (bin/exhumo.mjs calls this before parse(argv, { cmd })) */
export async function strict() { SPEC ||= await import("./cli-spec.mjs"); return SPEC; }
