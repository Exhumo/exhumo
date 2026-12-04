// exhumo lab <tool> ...: EXPERIMENTAL research tools of the insn-clock path engine (lib/engine3/), run as they are.
// Their options are environment variables (documented at the top of each file); their output formats may change.
// Not exposed as MCP tools. Each tool runs in its own Node process with the same flags as the engine.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const LAB = {
  families: "crash-family report: cluster failing runs by panic message + function-name stack, replay each family's representative 3x, run the fixed build N x per family",
  adapt: "adaptive fork point: pick the latest snapshot point whose forked seeds keep the boot distribution (Fisher tests on fail rate and families)",
  sigsearch: "signature-directed search over clock-profile knobs and seeds, toward a reported stack",
  fixedsweep: "run the fixed build under every clock profile a search used (false-positive check)",
  run3: "run seeds of one image under one insn-clock profile, optionally forked",
};

export function labHelp() {
  return ["exhumo lab <tool> [args] -- <program args>   (EXPERIMENTAL: options are environment variables, see lib/engine3/<tool>.mjs)", "",
    ...Object.entries(LAB).map(([k, v]) => `  ${k.padEnd(11)} ${v}`), "",
    "  exhumo lab families <buggy initrd> <fixed initrd> <runs.jsonl[,more]> -- <args>   env REPLAYS=3 FIXN=20 MD=<file> JSONOUT=<file>",
    "  exhumo lab adapt <initrd> -- <args>                                                env PROFILE=explore REF=16 PROBE=16 N=40 OUT=adapt.jsonl",
    "  runs.jsonl for families comes from lab sigsearch / lab run3 (records with a fork path), not from exhumo hunt."].join("\n");
}

export function lab(argv) {
  const [tool, ...rest] = argv;
  if (!tool || tool === "help" || tool === "--help" || tool === "-h") { console.log(labHelp()); return 0; }
  if (!Object.hasOwn(LAB, tool)) { console.error(`exhumo lab: unknown tool ${tool}\n\n${labHelp()}`); return 64; }
  process.stderr.write(`exhumo lab ${tool}: experimental\n`);
  const script = fileURLToPath(new URL(`./engine3/${tool}.mjs`, import.meta.url));
  const r = spawnSync(process.execPath, [...process.execArgv, script, ...rest], { stdio: "inherit" });
  // a tool killed by a signal (the OOM killer: all its guests run in this one process) wrote no complete report
  if (r.signal) { process.stderr.write(`exhumo lab ${tool}: killed by ${r.signal}${r.signal === "SIGKILL" ? " (out of memory?)" : ""}: no complete report; any partial output is incomplete\n`); return 3; }
  return r.status ?? 3;
}
