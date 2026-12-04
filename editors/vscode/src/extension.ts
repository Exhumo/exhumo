// Exhumo for VS Code: CodeLens on Go tests (replay a failing seed, hunt flaky), the explain report's root cause and
// essential preemption sites as diagnostics and inline hints, the recorded timeline in a webview, and Verify my fix.
// It reads .exhumo/ in every workspace folder; it runs the exhumo CLI (as a task, without a shell) only in a trusted
// workspace.
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { ExhumoData, Hunt } from "./data";
import { explainFindings, findGoTests, Finding, verifyLabel, SeedResult } from "./parsers";
import * as C from "./cli";
import { TimelinePanel } from "./timeline";

let data: ExhumoData;
let diags: vscode.DiagnosticCollection;
let status: vscode.StatusBarItem;
let lensEmitter: vscode.EventEmitter<void>;
const deco = {
  "root-cause": vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor("editorError.foreground"), margin: "0 0 0 2em", fontStyle: "italic" }, isWholeLine: true, backgroundColor: "rgba(193,18,31,0.08)", overviewRulerColor: "#C1121F", overviewRulerLane: vscode.OverviewRulerLane.Right }),
  interloper: vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor("editorInfo.foreground"), margin: "0 0 0 2em", fontStyle: "italic" }, overviewRulerColor: "#0B4F8A", overviewRulerLane: vscode.OverviewRulerLane.Right }),
  preemption: vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor("editorCodeLens.foreground"), margin: "0 0 0 2em", fontStyle: "italic" } }),
  resume: vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor("editorCodeLens.foreground"), margin: "0 0 0 2em", fontStyle: "italic" } }),
};
let findings: Finding[] = [];

export const settings = (): C.Settings => {
  const c = vscode.workspace.getConfiguration("exhumo");
  return { cliPath: c.get("cliPath", "exhumo"), nodePath: c.get("nodePath", "node"), clock: c.get("clock", "exhumo-clock-1"), seeds: c.get("seeds", "1..20"), verifyOthers: c.get("verifyOthers", 20) };
};
const roots = () => (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);

export function activate(ctx: vscode.ExtensionContext) {
  data = new ExhumoData(roots()).load();
  diags = vscode.languages.createDiagnosticCollection("exhumo");
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "exhumo.showVerify";
  lensEmitter = new vscode.EventEmitter<void>();
  ctx.subscriptions.push(diags, status, lensEmitter, ...Object.values(deco));

  const refresh = () => { data = new ExhumoData(roots()).load(); updateFindings(); updateStatus(); lensEmitter.fire(); TimelinePanel.refreshData(data); };
  let t: NodeJS.Timeout | undefined;
  const soon = () => { if (t) clearTimeout(t); t = setTimeout(refresh, 400); };
  const w = vscode.workspace.createFileSystemWatcher("**/.exhumo/**/*.{json,jsonl}");
  w.onDidCreate(soon); w.onDidChange(soon); w.onDidDelete(soon);
  ctx.subscriptions.push(w, vscode.workspace.onDidChangeWorkspaceFolders(soon), vscode.window.onDidChangeVisibleTextEditors(paintAll),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("exhumo")) lensEmitter.fire(); }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => lensEmitter.fire()));

  ctx.subscriptions.push(vscode.languages.registerCodeLensProvider({ language: "go", scheme: "file", pattern: "**/*_test.go" }, { onDidChangeCodeLenses: lensEmitter.event, provideCodeLenses: lenses }));

  const reg = (id: string, fn: (...a: any[]) => any) => ctx.subscriptions.push(vscode.commands.registerCommand(id, async (...a) => { try { await fn(...a); } catch (e: any) { vscode.window.showErrorMessage(`Exhumo: ${e?.message || e}`); } }));
  reg("exhumo.refresh", refresh);
  reg("exhumo.revealRootCause", revealRootCause);
  reg("exhumo.replayTest", (test?: string, uri?: vscode.Uri) => replayTest(test ?? testAtCursor()?.name, uri));
  reg("exhumo.huntTest", (test?: string, uri?: vscode.Uri) => huntTest(test ?? testAtCursor()?.name, uri ?? vscode.window.activeTextEditor?.document.uri));
  reg("exhumo.huntTestItem", (item?: vscode.TestItem) => {
    if (!item?.uri) throw new Error("this test item has no file");
    const name = (String(item.label).match(/Test\w*/) || String(item.id).match(/Test\w*/) || [])[0];
    if (!name) throw new Error(`cannot tell the Go test function of "${item.label}"`);
    const f = data.failingHunt(name);
    return f ? replayTest(name, item.uri) : huntTest(name, item.uri);
  });
  reg("exhumo.explainSeed", (test?: string) => cliOnFailing(test ?? testAtCursor()?.name, "explain"));
  reg("exhumo.recordSeed", (test?: string) => cliOnFailing(test ?? testAtCursor()?.name, "record"));
  reg("exhumo.verifyFix", (test?: string) => verifyFix(test ?? testAtCursor()?.name));
  reg("exhumo.openTimeline", (file?: string) => openTimeline(ctx, file));
  reg("exhumo.showVerify", () => { const v = data.verifies[0]; if (v) vscode.window.showTextDocument(vscode.Uri.file(path.join(v.dir, "verify.json"))); });
  updateFindings(); updateStatus();
}
export function deactivate() {}

// ------------------------------------------------------------------ CodeLens
function lenses(doc: vscode.TextDocument): vscode.CodeLens[] {
  if (!vscode.workspace.getConfiguration("exhumo").get("codeLens", true)) return [];
  const out: vscode.CodeLens[] = [];
  for (const t of findGoTests(doc.getText())) {
    const r = new vscode.Range(t.line, 0, t.line, 0);
    const f = data.failingHunt(t.name);
    if (f) {
      out.push(new vscode.CodeLens(r, { title: `▶ Replay with Exhumo (seed ${f.seed.seed}, ${f.seed.hash})`, command: "exhumo.replayTest", arguments: [t.name, doc.uri], tooltip: `Replays seed ${f.seed.seed} of ${path.basename(f.hunt.dir)} bit for bit; it must print fingerprint ${f.seed.hash}` }));
      const ex = data.explainFor(f.hunt, f.seed.seed), rec = data.recordingFor(f.hunt, f.seed.seed);
      out.push(ex ? new vscode.CodeLens(r, { title: "Why it fails", command: "exhumo.revealRootCause", arguments: [ex.dir] }) : new vscode.CodeLens(r, { title: "Explain", command: "exhumo.explainSeed", arguments: [t.name], tooltip: "exhumo explain: shrinks the schedule to the preemptions that matter (a few minutes)" }));
      out.push(rec ? new vscode.CodeLens(r, { title: "Timeline", command: "exhumo.openTimeline", arguments: [rec.file] }) : new vscode.CodeLens(r, { title: "Record", command: "exhumo.recordSeed", arguments: [t.name], tooltip: "exhumo record: the same run with goroutine probes, for the timeline" }));
      out.push(new vscode.CodeLens(r, { title: "Verify my fix", command: "exhumo.verifyFix", arguments: [t.name] }));
    }
    out.push(new vscode.CodeLens(r, { title: f ? "Hunt again" : "Hunt flaky", command: "exhumo.huntTest", arguments: [t.name, doc.uri], tooltip: `exhumo flaky --seeds ${settings().seeds} on ${t.name}` }));
  }
  return out;
}
async function revealRootCause(dir?: string) {
  const f = findings.find((x) => x.kind === "root-cause" && data.explains.some((e) => e.dir === dir && e.report.seed === x.seed)) || findings.find((x) => x.kind === "root-cause");
  if (f) { const ed = await vscode.window.showTextDocument(vscode.Uri.file(f.file), { selection: new vscode.Range(f.line - 1, 0, f.line - 1, 0) }); ed.revealRange(new vscode.Range(f.line - 1, 0, f.line - 1, 0), vscode.TextEditorRevealType.InCenter); }
  else vscode.window.showInformationMessage("Exhumo: the explain report points outside this workspace.");
}

function testAtCursor(): { name: string } | undefined {
  const ed = vscode.window.activeTextEditor; if (!ed) return undefined;
  const ts = findGoTests(ed.document.getText()).filter((t) => t.line <= ed.selection.active.line);
  return ts[ts.length - 1];
}

// ------------------------------------------------------------------ running the CLI
function requireTrust(): void {
  if (!vscode.workspace.isTrusted) throw new Error("this workspace is not trusted: Exhumo shows results but does not run the CLI here (Manage Workspace Trust to change that).");
}
let taskSeq = 0;
/** run the CLI as a task (ProcessExecution: no shell); resolves with its exit code */
export async function runCli(label: string, args: string[], cwd: string): Promise<number> {
  requireTrust();
  const inv = C.cli(settings(), args);
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(cwd)) ?? vscode.TaskScope.Workspace;
  const task = new vscode.Task({ type: "exhumo", id: `exhumo-${++taskSeq}` }, folder, label, "exhumo", new vscode.ProcessExecution(inv.command, inv.args, { cwd }));
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
  const exec = await vscode.tasks.executeTask(task);
  return new Promise((resolve) => {
    const d = vscode.tasks.onDidEndTaskProcess((e) => { if (e.execution === exec) { d.dispose(); resolve(e.exitCode ?? -1); } });
  });
}
const huntCwd = (h: Hunt) => path.dirname(h.dir.slice(0, h.dir.lastIndexOf(`${path.sep}.exhumo`) + `${path.sep}.exhumo`.length));
const relTo = (base: string, p: string) => { const r = path.relative(base, p); return r && !r.startsWith("..") && !path.isAbsolute(r) ? r : p; };

async function replayTest(test?: string, uri?: vscode.Uri) {
  const f = data.failingHunt(test);
  if (!f) { const go = await vscode.window.showInformationMessage(`Exhumo has no failing seed for ${test ?? "this test"} yet.`, "Hunt flaky"); if (go) return huntTest(test, uri); return; }
  const cwd = huntCwd(f.hunt), s = f.seed;
  const code = await runCli(`replay seed ${s.seed}`, C.replayArgs(relTo(cwd, f.hunt.dir), s.seed, s.hash), cwd);
  // replay exit codes: 0 the run passed, 1 it failed, 2 the hash differs from --expect, 3 engine error
  const msg = code === 1 ? `Seed ${s.seed} fails again with fingerprint ${s.hash}, bit for bit.` : code === 0 ? `Seed ${s.seed} passed with the recorded fingerprint ${s.hash}.` : code === 2 ? `Seed ${s.seed} printed another fingerprint than ${s.hash}: different image, parameters or engine.` : `exhumo replay ended with code ${code} (see the terminal).`;
  (code === 2 || code > 2 ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)(`Exhumo: ${msg}`);
}

async function huntTest(test?: string, uri?: vscode.Uri) {
  if (!test || !uri) throw new Error("put the cursor in a Go test function (func TestXxx(t *testing.T))");
  const mod = data.moduleOfFile(uri.fsPath); if (!mod) throw new Error(`no go.mod above ${uri.fsPath} in this workspace`);
  const pkg = C.goPkgArg(mod.dir, path.dirname(uri.fsPath), path.sep);
  const code = await runCli(`hunt ${test}`, C.huntArgs(settings(), test, pkg), mod.dir);
  data = new ExhumoData(roots()).load(); updateFindings(); lensEmitter.fire();
  const f = data.failingHunt(test);
  if (f) vscode.window.showInformationMessage(`Exhumo: ${test} failed on seed ${f.seed.seed}${f.hunt.results.filter((r) => r.match).length > 1 ? ` (and ${f.hunt.results.filter((r) => r.match).length - 1} more)` : ""}, fingerprint ${f.seed.hash}.`, "Replay", "Explain", "Record").then((a) => a && vscode.commands.executeCommand(a === "Replay" ? "exhumo.replayTest" : a === "Explain" ? "exhumo.explainSeed" : "exhumo.recordSeed", test, uri));
  else if (code === 0) vscode.window.showInformationMessage(`Exhumo: ${test} passed on every seed of ${settings().seeds}. Widen exhumo.seeds to look further.`);
  else vscode.window.showWarningMessage(`Exhumo: the hunt ended with code ${code} (see the terminal).`);
}

async function cliOnFailing(test: string | undefined, what: "explain" | "record") {
  const f = data.failingHunt(test); if (!f) throw new Error(`no failing seed${test ? ` for ${test}` : ""}: hunt first`);
  const cwd = huntCwd(f.hunt), dir = relTo(cwd, f.hunt.dir);
  const code = await runCli(`${what} seed ${f.seed.seed}`, what === "explain" ? C.explainArgs(dir, f.seed.seed) : C.recordArgs(dir, f.seed.seed), cwd);
  data = new ExhumoData(roots()).load(); updateFindings(); lensEmitter.fire();
  if (code !== 0) return void vscode.window.showWarningMessage(`Exhumo: ${what} ended with code ${code} (see the terminal).`);
  if (what === "explain") vscode.commands.executeCommand("exhumo.revealRootCause", data.explainFor(f.hunt, f.seed.seed)?.dir);
  else { const r = data.recordingFor(f.hunt, f.seed.seed); if (r) vscode.commands.executeCommand("exhumo.openTimeline", r.file); }
}

async function verifyFix(test?: string) {
  let f = data.failingHunt(test);
  if (!f && !test) {
    const picks = data.hunts.filter((h) => h.results.some((r) => r.match) && !/^verify-/.test(path.basename(path.dirname(h.dir))));
    if (!picks.length) throw new Error("no hunt with a failing seed in this workspace: hunt first");
    const p = await vscode.window.showQuickPick(picks.map((h) => ({ label: h.tests.join(", ") || h.run.label, description: path.basename(h.dir), h })), { placeHolder: "Which failure does your change fix?" });
    if (!p) return; f = data.failingHunt(p.h.tests[0]);
  }
  if (!f) throw new Error(`no failing seed for ${test}: hunt first`);
  const h = f.hunt, cwd = huntCwd(h), label: string = h.run.label;
  const mod = data.modules.find((m) => label === m.module || label.startsWith(m.module + "/"));
  if (!mod) throw new Error(`the hunt's package ${label} is not a module of this workspace`);
  const pkg = label === mod.module ? "." : "./" + label.slice(mod.module.length + 1);
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const fixedDir = path.join(mod.dir, ".exhumo", "vscode-fixed", ts), outDir = path.join(cwd, ".exhumo", `verify-vscode-${ts}`);
  status.text = "$(sync~spin) Exhumo: verifying the fix…"; status.show();
  const b = await runCli("build the fixed test binary", C.buildArgs(pkg, fixedDir), mod.dir);
  if (b !== 0) { updateStatus(); throw new Error(`exhumo build ended with code ${b} (see the terminal)`); }
  const fixed = fs.readdirSync(fixedDir).find((x) => x.endsWith(".cpio.gz")); if (!fixed) { updateStatus(); throw new Error(`no initrd in ${fixedDir}`); }
  const code = await runCli(`verify-fix ${h.tests.join(",")}`, C.verifyArgs(settings(), h.run.initrd, path.join(fixedDir, fixed), relTo(cwd, h.dir), outDir, h.run.args || []), cwd);
  data = new ExhumoData(roots()).load(); updateStatus(); lensEmitter.fire();
  const v = data.verifies.find((x) => path.resolve(x.dir) === path.resolve(outDir));
  if (!v) return void vscode.window.showWarningMessage(`Exhumo: verify-fix ended with code ${code} and wrote no verify.json (see the terminal).`);
  const same = v.v.buggyFailing.length, luck = v.v.pLuck == null ? "" : `; P(pass by luck) ${v.v.pLuck === 0 ? "< 1e-6" : v.v.pLuck.toExponential(1)}`;
  const msg = v.v.verdict === "fixed" ? `Fixed: none of the ${same} seeds that failed nor the ${v.v.fixedRuns - same} fresh ones fails${luck}.` : v.v.verdict === "not-fixed" ? `Not fixed: ${v.v.fixedFailing.length} of ${v.v.fixedRuns} runs still fail (seeds ${v.v.fixedFailing.join(", ")}).` : "Inconclusive: the buggy build did not fail on any seed.";
  (v.v.verdict === "fixed" ? vscode.window.showInformationMessage : vscode.window.showWarningMessage)(`Exhumo: ${msg}`);
}

function updateStatus() {
  const v = data.verifies[0];
  if (!v) { status.hide(); return; }
  status.text = verifyLabel(v.v);
  status.tooltip = `Last fix check (${v.v.created.slice(0, 16).replace("T", " ")}): ${v.v.fixedFailing.length} of ${v.v.fixedRuns} runs fail on the fixed build. Click to open verify.json.`;
  status.backgroundColor = v.v.verdict === "fixed" ? undefined : new vscode.ThemeColor("statusBarItem.errorBackground");
  status.show();
}

// ------------------------------------------------------------------ diagnostics + inline hints
function updateFindings() {
  findings = [];
  const seen = new Set<string>();
  for (const x of data.explains) { // newest first: one report per (hunt, seed)
    const key = `${data.huntOfExplain(x)?.dir}|${x.report.seed}`; if (seen.has(key)) continue; seen.add(key);
    findings.push(...explainFindings(x.report, (w) => data.locate(w)));
  }
  diags.clear();
  const byFile = new Map<string, vscode.Diagnostic[]>();
  for (const f of findings) {
    const d = new vscode.Diagnostic(new vscode.Range(f.line - 1, 0, f.line - 1, 1000), f.message,
      f.kind === "root-cause" ? vscode.DiagnosticSeverity.Warning : f.kind === "preemption" ? vscode.DiagnosticSeverity.Hint : vscode.DiagnosticSeverity.Information);
    d.source = "exhumo"; d.code = f.kind;
    (byFile.get(f.file) ?? byFile.set(f.file, []).get(f.file)!).push(d);
  }
  for (const [file, ds] of byFile) diags.set(vscode.Uri.file(file), ds);
  paintAll();
}
function paintAll() {
  for (const ed of vscode.window.visibleTextEditors) {
    const mine = findings.filter((f) => path.resolve(f.file) === path.resolve(ed.document.uri.fsPath));
    for (const [k, t] of Object.entries(deco)) {
      const lines = new Map<number, string[]>();
      for (const f of mine.filter((m) => m.kind === k)) (lines.get(f.line) ?? lines.set(f.line, []).get(f.line)!).push(f.hint);
      ed.setDecorations(t, [...lines].filter(([l]) => l - 1 < ed.document.lineCount).map(([l, hs]) => ({ range: new vscode.Range(l - 1, 0, l - 1, 0), renderOptions: { after: { contentText: hs.join("  ") } } })));
    }
  }
}

// ------------------------------------------------------------------ timeline
async function openTimeline(ctx: vscode.ExtensionContext, file?: string) {
  if (!file) {
    if (!data.recordings.length) { const a = await vscode.window.showInformationMessage("Exhumo: no recording yet. Record the failing seed of a test first (CodeLens Record, or Exhumo: Record the failing seed's timeline).", "Record"); if (a) vscode.commands.executeCommand("exhumo.recordSeed"); return; }
    const p = data.recordings.length === 1 ? { r: data.recordings[0] } : await vscode.window.showQuickPick(data.recordings.map((r) => ({ label: `seed ${r.seed}`, description: path.basename(r.dir), detail: `hash ${r.hash}`, r })));
    if (!p) return; file = p.r.file;
  }
  TimelinePanel.show(ctx, file, data);
}
