// Integration test in a real VS Code (downloaded by @vscode/test-electron into .vscode-test/, run under xvfb on
// Linux): the extension activates on the flaky-demo fixture, shows its CodeLens, diagnostics and status bar, opens the
// timeline webview, and refuses to run the CLI in an untrusted workspace.
import * as path from "path";
import { runTests } from "@vscode/test-electron";

async function main() {
  const root = path.resolve(__dirname, "..", "..", "..");
  const workspace = path.join(root, "test", "fixtures", "flaky-demo");
  await runTests({
    version: process.env.VSCODE_VERSION || "stable",
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, "suite"),
    launchArgs: [workspace, "--disable-extensions", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--user-data-dir", path.join(root, ".vscode-test", "user")],
  });
}
main().catch((e) => { console.error(e); process.exit(1); });
