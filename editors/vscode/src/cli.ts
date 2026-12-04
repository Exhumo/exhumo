// Command lines for the exhumo CLI (pure: unit-tested). Every invocation is a program + argument list run without a
// shell (a VS Code ProcessExecution), so paths with spaces or quotes need no quoting on any platform.
export interface Settings { cliPath: string; nodePath: string; clock: string; seeds: string; verifyOthers: number; }
export interface Invocation { command: string; args: string[]; }

export function cli(s: Settings, args: string[]): Invocation {
  const p = (s.cliPath || "exhumo").trim();
  if (/\.(mjs|js)$/i.test(p)) return { command: s.nodePath || "node", args: [p, ...args] };
  return { command: p, args };
}

const SEEDS = /^\d+(\.\.\d+)?(,\d+(\.\.\d+)?)*$/;
export function validSeeds(spec: string): string { if (!SEEDS.test(spec)) throw new Error(`exhumo.seeds must look like 1..20 or 1,5,9 (got "${spec}")`); return spec; }

/** go test package argument for a directory inside a module: "./pkg/sub" ("." for the module root) */
export function goPkgArg(moduleDir: string, fileDir: string, sep = "/"): string {
  const norm = (x: string) => x.split(sep).join("/").replace(/\/+$/, "");
  const a = norm(moduleDir), b = norm(fileDir);
  if (b === a) return ".";
  if (!b.startsWith(a + "/")) throw new Error(`${fileDir} is not inside the module at ${moduleDir}`);
  return "./" + b.slice(a.length + 1);
}

export const outName = (test: string) => test.replace(/[^\w.-]+/g, "_");

/** Hunt flaky: exhumo flaky on one test of one package, into its own work dir */
export function huntArgs(s: Settings, test: string, pkg: string): string[] {
  return ["flaky", "--seeds", validSeeds(s.seeds), "--clock", s.clock, "-o", `.exhumo/vscode/${outName(test)}`, "--", "go", "test", "-run", `^${test}$`, pkg];
}
export const replayArgs = (huntDir: string, seed: number, hash: string) => ["replay", "--from", huntDir, "--seed", String(seed), "--expect", hash];
export const explainArgs = (huntDir: string, seed: number) => ["explain", "--from", huntDir, "--seed", String(seed)];
export const recordArgs = (huntDir: string, seed: number) => ["record", "--from", huntDir, "--seed", String(seed)];
/** build the fixed package (Go test binary + initrd) into outDir */
export const buildArgs = (pkg: string, outDir: string, tags?: string) => ["build", pkg, "--test", "-o", outDir, ...(tags ? ["--tags", tags] : [])];
/** verify-fix against the recorded failing seeds of a hunt, with the hunt's exact program arguments */
export function verifyArgs(s: Settings, buggyInitrd: string, fixedInitrd: string, huntDir: string, outDir: string, progArgs: string[]): string[] {
  return ["verify-fix", buggyInitrd, fixedInitrd, "--from", `${huntDir}/results.jsonl`, "--others", String(Math.max(0, Math.floor(s.verifyOthers))), "-o", outDir, "--", ...progArgs];
}
