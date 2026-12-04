// `exhumo ui` and `exhumo record`: the same argv conventions and exit handling as the other commands
// (bin/exhumo.mjs), kept in their own module so the command table stays as it is.
import { parse, BOOL } from "./args.mjs";

export async function main(cmd, argv) {
  for (const k of ["no-open", "all", "sample"]) BOOL.add(k);
  let a;
  const { strict } = await import("./args.mjs"); await strict();
  try { a = parse(argv, { cmd }); } catch (e) { console.error(e.message); process.exit(64); }
  if (cmd === "ui") {
    const { cmdUi } = await import("./ui-server.mjs");
    try { await cmdUi(a); } catch (e) { console.error(`exhumo ui: ${e.message}`); process.exit(3); }
    return; // the server keeps the process alive until Ctrl+C
  }
  try {
    const { cmdRecord } = await import("./record.mjs");
    const { code, result, text } = await cmdRecord(a);
    if (a.opt.json) process.stdout.write(JSON.stringify({ ok: code === 0, command: cmd, exitCode: code, ...result }, null, 1) + "\n");
    else if (text) process.stdout.write(text.replace(/\n?$/, "\n"));
    process.exit(code);
  } catch (e) {
    if (a.opt.json) process.stdout.write(JSON.stringify({ ok: false, command: cmd, exitCode: 3, error: e.message }) + "\n");
    else console.error(`exhumo ${cmd}: ${e.message}`);
    process.exit(3);
  }
}
