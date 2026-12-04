import * as vscode from "vscode";
import * as path from "path";
import * as assert from "assert";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => T | undefined | Promise<T | undefined>, what: string, ms = 20000): Promise<T> {
  const t0 = Date.now(); for (;;) { const v = await f(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await wait(250); }
}

export async function run(): Promise<void> {
  const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const test = vscode.Uri.file(path.join(ws, "registry", "registry_test.go"));
  const doc = await vscode.workspace.openTextDocument(test);
  await vscode.window.showTextDocument(doc);
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === "exhumo-vscode")!;
  await ext.activate();
  const lenses = await until(async () => { const l = await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", test, 20); return l && l.length ? l : undefined; }, "CodeLens");
  const titles = lenses.map((l) => l.command?.title);
  assert.ok(titles.includes("▶ Replay with Exhumo (seed 2, 6514aa287864)"), `lenses: ${titles.join(" | ")}`);
  assert.ok(titles.includes("Hunt flaky"));
  console.log(`  ok CodeLens: ${titles.join(" | ")}`);
  const reg = vscode.Uri.file(path.join(ws, "registry", "registry.go"));
  const d = await until(() => { const x = vscode.languages.getDiagnostics(reg).filter((q) => q.source === "exhumo"); return x.length ? x : undefined; }, "diagnostics");
  const root = d.find((q) => q.code === "root-cause")!;
  assert.equal(root.range.start.line, 34); assert.match(root.message, /G33 is switched out here/);
  console.log(`  ok diagnostics on registry.go: ${d.map((q) => `${q.code}@${q.range.start.line + 1}`).join(", ")}`);
  await vscode.commands.executeCommand("exhumo.openTimeline", path.join(ws, ".exhumo", "flaky", "example.com_flaky-demo_registry", "recording-2.json"));
  await until(() => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label.startsWith("Exhumo timeline")), "timeline tab");
  console.log("  ok timeline webview opened");
  await wait(Number(process.env.EXHUMO_SHOT_WAIT || 0)); // lets a screenshot of the window be taken
}
