// Memory regression test for runs the HOST stops (timeout): one engine process, 6 seeds of a 512 MiB guest that
// never finishes, each cut by a 2.5 s host-side timeout. After every seed (and a full GC) no kernel may still be alive
// and host memory must stay flat. Leak fix v1 missed this case: a guest stack that parked after the reap pinned one
// dead kernel (live 1, ~520 MiB external) until the next seed.
//   nice -n 10 node test/rss.mjs [initrd]      (default: builds examples/flaky-demo; needs Go)
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const CLI = fileURLToPath(new URL("../bin/exhumo.mjs", import.meta.url));
const ENGINE = fileURLToPath(new URL("../lib/engine.mjs", import.meta.url));
let initrd = process.argv[2];
if (!initrd) {
  const W = fileURLToPath(new URL("./work/rss", import.meta.url)); mkdirSync(W, { recursive: true });
  const b = spawnSync(process.execPath, [CLI, "build", "./registry", "--test", "--dir", fileURLToPath(new URL("../examples/flaky-demo", import.meta.url)), "-o", join(W, "build"), "--json"], { encoding: "utf8" });
  if (b.status) { console.log(b.stdout, b.stderr); process.exit(3); }
  initrd = JSON.parse(b.stdout).initrd;
}
let failures = 0;
const check = (c, msg) => { console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };

// -test.count 1000000: the test loops far past the host timeout, with goroutines parked in futex/epoll/sleep
const N = 6, MEM = 512, TMO = 2500;
const cfg = { initrd, args: ["-test.count", "1000000", "-test.timeout", "100000s"], seeds: Array.from({ length: N }, (_, i) => i + 1), chaos: 0.05, jump: 4, mem: MEM, tmo: TMO, memlog: true, save: "none" };
const ch = spawn(process.execPath, ["--expose-gc", ENGINE, JSON.stringify(cfg)], { stdio: ["ignore", "pipe", "inherit"] });
let buf = ""; const recs = []; let hdr = null;
ch.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const r = JSON.parse(l); if (r.hdr) hdr = r; else if (r.seed !== undefined) recs.push(r); } catch {} } });
await new Promise((r) => ch.on("close", r));

check(hdr?.patched && hdr?.reapV2, "unkernel carries leak fix v2 (reap + drop of stacks parked after the reap)");
check(recs.length === N && recs.every((r) => r.status === "TOUT"), `all ${N} seeds stopped by the host-side timeout (${recs.map((r) => r.status).join(" ")})`);
check(recs.every((r) => r.gc), "memory measured after a full GC");
check(recs.length === N && recs.every((r) => r.live === 0), `no kernel alive after a timed-out seed (live: ${recs.map((r) => r.live).join(" ")}; v1 kept 1)`);
check(recs.length === N && recs.every((r) => r.ext < 64), `external memory stays small with a ${MEM} MiB guest (MiB: ${recs.map((r) => r.ext).join(" ")}; v1 ~520)`);
const grow = recs.length === N ? recs[N - 1].rss - recs[1].rss : NaN;
check(grow < 80, `RSS flat across timed-out seeds: ${recs.map((r) => r.rss).join(", ")} MiB (growth seeds 2->${N}: ${grow.toFixed?.(1)} MiB)`);
console.log(`\nrss: ${failures ? `${failures} FAILURE(S)` : "ALL PASS"}`);
process.exit(failures ? 1 : 0);
