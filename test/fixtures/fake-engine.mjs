// Stand-in for lib/engine.mjs in tests (EXHUMO_TEST_ENGINE): no guest, one JSON line per seed, like the engine.
//   FAKE_FAIL=3,7        seeds that fail (status FAIL, match true)
//   FAKE_KILL=5          before running seed 5, the process kills itself with SIGKILL (what the OOM killer does)
//   FAKE_KILL_ONCE=file  ...only the first time (the file marks that it happened): the retry then succeeds
//   FAKE_NOEXEC=text     images whose path contains text never start: /init's execve of /prog fails (errno 8, exit 127)
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const cfg = JSON.parse(process.argv[2]);
const list = (v) => new Set(String(v || "").split(",").filter(Boolean).map(Number));
const fail = list(process.env.FAKE_FAIL), kill = list(process.env.FAKE_KILL), once = process.env.FAKE_KILL_ONCE;
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
emit({ hdr: 1, mode: "boot", model: "exhumo-clock-1", unkernel: "fake", patched: true });
mkdirSync(cfg.outdir, { recursive: true });
for (const seed of cfg.seeds || []) {
  if (kill.has(seed) && !(once && existsSync(once))) { if (once) writeFileSync(once, "1"); process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); }
  if (process.env.FAKE_NOEXEC && String(cfg.initrd).includes(process.env.FAKE_NOEXEC)) {
    const output = join(cfg.outdir, `seed-${seed}.txt`); writeFileSync(output, "init: lo up\nexecve: errno=8\n\nKA_DONE status=32512\n");
    emit({ seed, clock: "exhumo-clock-1", status: "FAIL", match: true, hash: "447fdb3ffc41", exit: 32512, sig: null, tests: [], secs: 0.01, cpu: 0.01, vms: 1, last: "execve: errno=8", output });
    continue;
  }
  for (let rep = 0; rep < (cfg.reps || 1); rep++) {
    const bad = fail.has(seed), output = join(cfg.outdir, `seed-${seed}${rep ? `-r${rep}` : ""}.txt`);
    writeFileSync(output, bad ? "--- FAIL: TestX (0.00s)\nFAIL\n" : "PASS\n");
    emit({ seed, ...(rep ? { rep } : {}), clock: "exhumo-clock-1", status: bad ? "FAIL" : "ok", match: bad, hash: (bad ? "bad" : "ok0") + String(seed).padStart(9, "0"), exit: bad ? 1 : 0, sig: bad ? "FAIL|--- FAIL: TestX" : "ok", tests: bad ? ["TestX"] : [], secs: 0.01, cpu: 0.01, vms: 1, last: "", output });
    if (cfg.stopOnMatch && bad) process.exit(0);
  }
}
