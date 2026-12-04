// Credentials for the outputs, kept OUT of the repository.
//
// .exhumo/config.yml only ever names environment variables (token_env: GITHUB_TOKEN). Their values come from:
//   1. the environment (CI secrets: the normal case in CI), else
//   2. this machine's credential file, $EXHUMO_HOME/credentials.json (default ~/.exhumo), mode 0600, written by
//      `exhumo connect <system>`. It refuses to live inside the repository being connected.
// Getting a token: OAuth 2.0 device authorization (RFC 8628) where the host supports it and an OAuth app's client id
// is configured (EXHUMO_GITHUB_CLIENT_ID, EXHUMO_GITLAB_CLIENT_ID), else a pasted token (stdin, never echoed, never
// an argument: it would land in the shell history).
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, statSync } from "node:fs";
import { join, dirname, resolve, relative, isAbsolute } from "node:path";
import { exhumoHome } from "../plan.mjs";

export const credentialsPath = (env = process.env) => join(exhumoHome(env), "credentials.json");

function inside(dir, root) { const r = relative(resolve(root), resolve(dir)); return !r || (!r.startsWith("..") && !isAbsolute(r)); }

export function loadCredentials({ env = process.env } = {}) {
  const f = credentialsPath(env);
  if (!existsSync(f)) return {};
  try { return JSON.parse(readFileSync(f, "utf8")).values || {}; } catch { return {}; }
}

/** Save NAME=value pairs. `root` is the repository: the file must not be inside it. */
export function saveCredentials(values, { env = process.env, root = process.cwd() } = {}) {
  const f = credentialsPath(env);
  if (inside(f, root)) throw new Error(`refusing to store credentials inside the repository (${f}): set EXHUMO_HOME to a directory outside it`);
  for (const [k, v] of Object.entries(values)) { if (!/^[A-Z][A-Z0-9_]*$/.test(k)) throw new Error(`bad credential name ${k}`); if (typeof v !== "string" || !v) throw new Error(`empty value for ${k}`); }
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  const all = { ...loadCredentials({ env }), ...values };
  writeFileSync(f, JSON.stringify({ schema: "exhumo.credentials/1", note: "secrets for exhumo notify on this machine; never commit this file", values: all }, null, 1) + "\n", { mode: 0o600 });
  chmodSync(f, 0o600);
  return { file: f, names: Object.keys(values) };
}

/** The environment notify sends with: credential file values, overridden by the real environment. */
export function sendEnv(env = process.env) { return { ...loadCredentials({ env }), ...env }; }

export function credentialStatus(names, { env = process.env } = {}) {
  const store = loadCredentials({ env });
  return Object.fromEntries(names.map((n) => [n, env[n] ? "environment" : store[n] ? "credential file" : "missing"]));
}

export function fileMode(env = process.env) { try { return (statSync(credentialsPath(env)).mode & 0o777).toString(8); } catch { return null; } }

// ------------------------------------------------------------------ OAuth device flow (RFC 8628)
export const DEVICE = {
  github: (base = "https://github.com") => ({ code: `${base}/login/device/code`, token: `${base}/login/oauth/access_token`, scope: "repo", clientEnv: "EXHUMO_GITHUB_CLIENT_ID" }),
  gitlab: (base = "https://gitlab.com") => ({ code: `${base}/oauth/authorize_device`, token: `${base}/oauth/token`, scope: "api", clientEnv: "EXHUMO_GITLAB_CLIENT_ID" }),
};

/**
 * Run the device flow. `show({user_code, verification_uri})` tells the user what to type where.
 * fetchImpl and sleep are injectable: the tests drive it against recorded responses, never a real host.
 */
export async function deviceFlow({ system, base, clientId, scope, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), show = () => {}, maxPolls = 120 }) {
  const ep = DEVICE[system](base);
  const form = (o) => ({ method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
  const r = await fetchImpl(ep.code, form({ client_id: clientId, scope: scope || ep.scope }));
  const d = await r.json();
  if (!r.ok || !d.device_code) throw new Error(`device authorization failed: ${d.error_description || d.error || `HTTP ${r.status}`}`);
  show({ user_code: d.user_code, verification_uri: d.verification_uri_complete || d.verification_uri, expires_in: d.expires_in });
  let interval = (d.interval || 5) * 1000;
  for (let i = 0; i < maxPolls; i++) {
    await sleep(interval);
    const t = await (await fetchImpl(ep.token, form({ client_id: clientId, device_code: d.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }))).json();
    if (t.access_token) return { token: t.access_token, scope: t.scope, type: t.token_type };
    if (t.error === "authorization_pending") continue;
    if (t.error === "slow_down") { interval += 5000; continue; }
    throw new Error(t.error === "access_denied" ? "authorization was declined" : t.error === "expired_token" ? "the code expired: run exhumo connect again" : `device flow: ${t.error_description || t.error}`);
  }
  throw new Error("gave up waiting for the authorization");
}

/** Read a secret: from a pipe as is, from a terminal without echo. */
export async function readSecret(prompt, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY) { const c = []; for await (const x of input) c.push(x); return Buffer.concat(c).toString("utf8").trim(); }
  output.write(prompt);
  input.setRawMode(true); input.resume();
  return await new Promise((ok, ko) => {
    let s = "";
    const on = (b) => {
      for (const ch of b.toString("utf8")) {
        if (ch === "\r" || ch === "\n") { input.setRawMode(false); input.pause(); input.off("data", on); output.write("\n"); return ok(s.trim()); }
        if (ch === "\u0003") { input.setRawMode(false); input.off("data", on); return ko(new Error("cancelled")); }
        if (ch === "\u007f") s = s.slice(0, -1); else s += ch;
      }
    };
    input.on("data", on);
  });
}
