// The "Exhumo timeline" webview: the time-travel view of a recording (media/timeline.js, the same component as
// `exhumo ui`). Clicking a probe instant opens the project frame of each goroutine at that instant; clicking a frame
// opens that file:line. The page has no network access: strict CSP, scripts by nonce, assets from the extension only.
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { randomBytes } from "crypto";
import { ExhumoData } from "./data";

export interface Loc { file: string; line: number; abs?: string; label?: string; fn?: string; }

/** recording frames ("fn\tpath:line") -> [project-relative file, line, absolute path] or null */
export function localFrames(frames: string[], data: ExhumoData, root: string): ([string, number, string] | null)[] {
  return frames.map((s) => { const [fn, at] = s.split("\t"); const l = data.locate(`${fn} ${at}`); return l?.file ? [path.relative(root, l.file).split(path.sep).join("/"), l.line, l.file] : null; });
}

export class TimelinePanel {
  static current: TimelinePanel | undefined;
  private file = "";
  private constructor(private panel: vscode.WebviewPanel, private ctx: vscode.ExtensionContext) {
    panel.onDidDispose(() => { TimelinePanel.current = undefined; vscode.window.visibleTextEditors.forEach((e) => e.setDecorations(probeDecoration(), [])); });
    panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
  }
  static show(ctx: vscode.ExtensionContext, file: string, data: ExhumoData) {
    if (!TimelinePanel.current) {
      const media = vscode.Uri.joinPath(ctx.extensionUri, "media");
      const panel = vscode.window.createWebviewPanel("exhumo.timeline", "Exhumo timeline", vscode.ViewColumn.Beside, { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
      panel.iconPath = vscode.Uri.joinPath(media, "icon.png");
      TimelinePanel.current = new TimelinePanel(panel, ctx);
      panel.webview.html = html(panel.webview, media);
    }
    const p = TimelinePanel.current; p.file = file; p.panel.reveal(undefined, true); p.post(data);
  }
  static refreshData(data: ExhumoData) { const p = TimelinePanel.current; if (p && fs.existsSync(p.file)) p.post(data); }
  private ready = false; private pending: any = null;
  private post(data: ExhumoData) {
    const D = JSON.parse(fs.readFileSync(this.file, "utf8"));
    const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(this.file))?.uri.fsPath ?? path.dirname(this.file);
    D.local = localFrames(D.frames || [], data, root);
    this.panel.title = `Exhumo timeline: seed ${D.seed}`;
    const msg = { type: "recording", data: D, file: path.relative(root, this.file) };
    if (this.ready) this.panel.webview.postMessage(msg); else this.pending = msg;
  }
  private async onMessage(m: any) {
    if (m?.type === "ready") { this.ready = true; if (this.pending) { this.panel.webview.postMessage(this.pending); this.pending = null; } return; }
    if (m?.type === "open" && m.loc) await openLocs([m.loc], false);
    if (m?.type === "probe" && Array.isArray(m.locs)) await openLocs(m.locs, true);
  }
}

let probeDeco: vscode.TextEditorDecorationType | undefined;
const probeDecoration = () => (probeDeco ??= vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor("editorInfo.foreground"), margin: "0 0 0 2em" }, isWholeLine: true, backgroundColor: "rgba(11,79,138,0.10)" }));

/** open each goroutine's file:line (at most 6 editors), marking the line with what the goroutine does there */
export async function openLocs(locs: Loc[], mark: boolean) {
  const roots = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  const inWs = (p: string) => roots.some((r) => path.resolve(p).startsWith(path.resolve(r) + path.sep));
  const byFile = new Map<string, Loc[]>();
  for (const l of locs.slice(0, 12)) { if (!l.abs || !inWs(l.abs) || !fs.existsSync(l.abs)) continue; (byFile.get(l.abs) ?? byFile.set(l.abs, []).get(l.abs)!).push(l); }
  if (mark) vscode.window.visibleTextEditors.forEach((e) => e.setDecorations(probeDecoration(), []));
  let n = 0;
  for (const [abs, ls] of byFile) {
    if (n++ >= 6) break;
    const first = ls[0];
    const ed = await vscode.window.showTextDocument(vscode.Uri.file(abs), { viewColumn: vscode.ViewColumn.One, preserveFocus: true, preview: false, selection: new vscode.Range(first.line - 1, 0, first.line - 1, 0) });
    ed.revealRange(new vscode.Range(first.line - 1, 0, first.line - 1, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    if (mark) ed.setDecorations(probeDecoration(), ls.map((l) => ({ range: new vscode.Range(l.line - 1, 0, l.line - 1, 0), renderOptions: { after: { contentText: `◀ ${l.label || ""}` } } })));
  }
}

function html(w: vscode.Webview, media: vscode.Uri): string {
  const nonce = randomBytes(16).toString("base64");
  const u = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
  const csp = `default-src 'none'; img-src ${w.cspSource} data:; style-src ${w.cspSource}; font-src ${w.cspSource}; script-src 'nonce-${nonce}'`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${u("webview.css")}"><link rel="stylesheet" href="${u("timeline.css")}"><title>Exhumo timeline</title></head>
<body><header class="wv-h"><h1 id="t">Loading the recording…</h1><p id="s"></p></header><section id="tl"></section>
<script nonce="${nonce}" src="${u("timeline.js")}"></script><script nonce="${nonce}" src="${u("webview.js")}"></script></body></html>`;
}
