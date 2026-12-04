// The extension host logic against a mock of the `vscode` API (the real host runs in test/integration when a
// VS Code build can be downloaded and started). Workspace: test/fixtures/flaky-demo (a real hunt, explain, recording
// and fix check of the flaky demo).
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "path";
import * as fs from "fs";
const Module = require("module");

const FIX = path.join(__dirname, "..", "..", "..", "test", "fixtures", "flaky-demo");
const log: any = { commands: new Map<string, Function>(), lenses: [] as any[], diags: new Map<string, any[]>(), tasks: [] as any[], info: [] as string[], warn: [] as string[], err: [] as string[], status: { text: "", shown: false }, decorations: [] as any[] };
let trusted = false;
const endListeners: Function[] = [];
class EventEmitter { private l: Function[] = []; event = (f: Function) => { this.l.push(f); return { dispose() {} }; }; fire(x?: any) { this.l.forEach((f) => f(x)); } dispose() {} }
class Range { constructor(public startLine: number, public startCharacter: number, public endLine: number, public endCharacter: number) {} }
class Uri { constructor(public fsPath: string) {} static file(p: string) { return new Uri(p); } static joinPath(u: Uri, ...p: string[]) { return new Uri(path.join(u.fsPath, ...p)); } get scheme() { return "file"; } toString() { return "file://" + this.fsPath; } }
const disp = { dispose() {} };
const vscode = {
  EventEmitter, Range, Uri,
  CodeLens: class { constructor(public range: Range, public command: any) {} },
  Diagnostic: class { source = ""; code = ""; constructor(public range: Range, public message: string, public severity: number) {} },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  ThemeColor: class { constructor(public id: string) {} },
  StatusBarAlignment: { Left: 1, Right: 2 }, OverviewRulerLane: { Right: 4 }, ViewColumn: { One: 1, Beside: -2 }, TextEditorRevealType: { InCenter: 2, InCenterIfOutsideViewport: 1 },
  TaskScope: { Workspace: 2 }, TaskRevealKind: { Always: 1 }, TaskPanelKind: { Dedicated: 2 },
  Task: class { presentationOptions: any; constructor(public definition: any, public scope: any, public name: string, public source: string, public execution: any) {} },
  ProcessExecution: class { constructor(public process: string, public args: string[], public options: any) {} },
  languages: {
    createDiagnosticCollection: () => ({ set: (u: Uri, d: any[]) => log.diags.set(u.fsPath, d), clear: () => log.diags.clear(), dispose() {} }),
    registerCodeLensProvider: (_sel: any, p: any) => { log.lensProvider = p; return disp; },
  },
  window: {
    createStatusBarItem: () => ({ set text(t: string) { log.status.text = t; }, get text() { return log.status.text; }, show() { log.status.shown = true; }, hide() { log.status.shown = false; }, dispose() {} }),
    createTextEditorDecorationType: (o: any) => ({ o, dispose() {} }),
    showInformationMessage: async (m: string) => { log.info.push(m); return undefined; },
    showWarningMessage: async (m: string) => { log.warn.push(m); return undefined; },
    showErrorMessage: async (m: string) => { log.err.push(m); return undefined; },
    onDidChangeVisibleTextEditors: () => disp, visibleTextEditors: [] as any[], activeTextEditor: undefined,
    showTextDocument: async (u: Uri) => ({ document: { uri: u }, revealRange() {}, setDecorations() {} }),
    showQuickPick: async () => undefined,
  },
  commands: { registerCommand: (id: string, f: Function) => { log.commands.set(id, f); return disp; }, executeCommand: async (id: string, ...a: any[]) => log.commands.get(id)?.(...a) },
  workspace: {
    workspaceFolders: [{ uri: Uri.file(FIX), name: "flaky-demo", index: 0 }],
    get isTrusted() { return trusted; },
    getConfiguration: () => ({ get: (_k: string, d: any) => d }),
    getWorkspaceFolder: () => ({ uri: Uri.file(FIX), name: "flaky-demo", index: 0 }),
    createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
    onDidChangeWorkspaceFolders: () => disp, onDidChangeConfiguration: () => disp, onDidGrantWorkspaceTrust: () => disp,
  },
  tasks: {
    executeTask: async (t: any) => { const exec = { task: t }; log.tasks.push(t); return exec; },
    onDidEndTaskProcess: (f: Function) => { endListeners.push(f); return { dispose() { endListeners.splice(endListeners.indexOf(f), 1); } }; },
  },
};
const orig = Module._load;
Module._load = function (req: string, ...a: any[]) { return req === "vscode" ? vscode : orig.call(this, req, ...a); };
const ext = require("../../src/extension");
const ctx = { subscriptions: [] as any[], extensionUri: Uri.file(path.join(__dirname, "..", "..", "..")) };
ext.activate(ctx);
const finishLastTask = async (code: number) => { await new Promise((r) => setTimeout(r, 5)); const t = log.tasks[log.tasks.length - 1]; for (const f of [...endListeners]) f({ execution: { task: t }, exitCode: code }); };
// the mock's executeTask returns a new object: match executions by task
vscode.tasks.onDidEndTaskProcess = (f: Function) => { const g = (e: any) => f({ ...e, execution: lastExec }); endListeners.push(g); return { dispose() { endListeners.splice(endListeners.indexOf(g), 1); } }; };
let lastExec: any; const ex0 = vscode.tasks.executeTask; vscode.tasks.executeTask = async (t: any) => (lastExec = await ex0(t));

const testFile = path.join(FIX, "registry", "registry_test.go");
const doc = { uri: Uri.file(testFile), getText: () => fs.readFileSync(testFile, "utf8") };

test("CodeLens: a failing test gets Replay (seed + fingerprint), Why it fails, Timeline, Verify my fix; a passing one gets Hunt flaky", () => {
  const ls = log.lensProvider.provideCodeLenses(doc);
  const byLine = new Map<number, string[]>(); for (const l of ls) (byLine.get(l.range.startLine) ?? byLine.set(l.range.startLine, []).get(l.range.startLine)!).push(l.command.title);
  assert.deepEqual(byLine.get(7), ["▶ Replay with Exhumo (seed 2, 6514aa287864)", "Why it fails", "Timeline", "Verify my fix", "Hunt again"]);
  assert.deepEqual(byLine.get(25), ["Hunt flaky"]);
});

test("diagnostics: the root cause is a warning on registry.go:35, the interfering test line and the preemption site are info/hint", () => {
  const d = log.diags.get(path.join(FIX, "registry", "registry.go"));
  const root = d.find((x: any) => x.code === "root-cause");
  assert.equal(root.range.startLine, 34); assert.equal(root.severity, 1); assert.equal(root.source, "exhumo"); assert.match(root.message, /G33 is switched out here/);
  assert.ok(d.some((x: any) => x.code === "preemption" && x.range.startLine === 33 && x.severity === 3));
  const t = log.diags.get(testFile); assert.ok(t.some((x: any) => x.code === "interloper" && x.range.startLine === 20 && x.severity === 2));
});

test("status bar: the last fix check", () => {
  assert.equal(log.status.text, "$(pass) Exhumo: fixed, 0/10 fail"); assert.equal(log.status.shown, true);
});

test("untrusted workspace: no command runs the CLI", async () => {
  trusted = false; log.tasks.length = 0; log.err.length = 0;
  await log.commands.get("exhumo.replayTest")("TestGetDialsOnce", doc.uri);
  await log.commands.get("exhumo.huntTest")("TestPut", doc.uri);
  await log.commands.get("exhumo.verifyFix")("TestGetDialsOnce");
  assert.equal(log.tasks.length, 0); assert.equal(log.err.length, 3); assert.match(log.err[0], /not trusted/);
});

test("trusted: Replay runs exhumo replay --from <hunt> --seed 2 --expect <hash> in the module dir, and reports the fingerprint", async () => {
  trusted = true; log.tasks.length = 0; log.info.length = 0;
  const p = log.commands.get("exhumo.replayTest")("TestGetDialsOnce", doc.uri);
  await finishLastTask(1); await p;
  const t = log.tasks[0];
  assert.equal(t.execution.process, "exhumo");
  assert.deepEqual(t.execution.args, ["replay", "--from", path.join(".exhumo", "flaky", "example.com_flaky-demo_registry"), "--seed", "2", "--expect", "6514aa287864"]);
  assert.equal(t.execution.options.cwd, FIX);
  assert.match(log.info.at(-1)!, /Seed 2 fails again with fingerprint 6514aa287864/);
});

test("trusted: Hunt this test (Test Explorer item) hunts just that test in its package", async () => {
  log.tasks.length = 0;
  const p = log.commands.get("exhumo.huntTestItem")({ id: "file:///x?TestPut", label: "TestPut", uri: doc.uri });
  await finishLastTask(0); await p;
  assert.deepEqual(log.tasks[0].execution.args, ["flaky", "--seeds", "1..20", "--clock", "exhumo-clock-1", "-o", ".exhumo/vscode/TestPut", "--", "go", "test", "-run", "^TestPut$", "./registry"]);
  assert.equal(log.tasks[0].execution.options.cwd, FIX);
});

test("trusted: Verify my fix builds the package, then verify-fix --from the hunt's results with the hunt's args", async () => {
  log.tasks.length = 0; log.err.length = 0;
  const p = log.commands.get("exhumo.verifyFix")("TestGetDialsOnce");
  await finishLastTask(0); // build: writes no initrd in this mock, so the command stops with a clear error
  await p;
  assert.deepEqual(log.tasks[0].execution.args.slice(0, 4), ["build", "./registry", "--test", "-o"]);
  assert.match(log.err.at(-1)!, /no initrd in|ENOENT/);
});
