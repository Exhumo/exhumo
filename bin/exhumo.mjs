#!/usr/bin/env node
// exhumo: find, replay and verify concurrency bugs by searching deterministic schedules of a Linux binary
// running inside Linux-in-WebAssembly (unkernel). See README.md. The command line itself is lib/main.mjs.
//
// This file runs on any Node.js (ES2020 only): the engine needs Node.js 24, and when this one is older the gate
// (lib/node-gate.mjs) finds a Node.js 24 on the machine or, once and verified, downloads the official one, then the
// command re-executes under it.
import { spawnSync } from "node:child_process";
import { resolveNode } from "../lib/node-gate.mjs";

resolveNode({ quiet: process.argv.includes("--quiet") }).then((g) => {
  if (g.action === "run") return import("../lib/main.mjs");
  if (g.action === "fail") { process.stderr.write(g.message + "\n"); process.exit(g.code); }
  if (!process.argv.includes("--quiet")) process.stderr.write(g.note + "\n");
  const env = Object.assign({}, process.env, { __EXHUMO_REEXEC: "1", __EXHUMO_FROM_NODE: process.version, __EXHUMO_NODE_SOURCE: g.source });
  const r = spawnSync(g.node, process.execArgv.concat(process.argv.slice(1)), { stdio: "inherit", env });
  if (r.error) { process.stderr.write(`exhumo: could not start ${g.node}: ${r.error.message}\n`); process.exit(4); }
  if (r.signal) process.kill(process.pid, r.signal);
  process.exit(r.status === null ? 1 : r.status);
}, (e) => { process.stderr.write(`exhumo: ${e && e.stack ? e.stack : e}\n`); process.exit(4); });
