// exhumo certify / exhumo check-cert: make and independently re-check a fix certificate (exhumo-cert/1, lib/cert.mjs).
//
//   exhumo certify <buggy> <fixed> [--seeds 1..30] [--fresh K | --max-fresh 200] [--oracle f] [schedule options] -- args
//   exhumo certify --repo <git dir> --buggy-commit A --fixed-commit B --pkg ./x [--race] -- args   (builds both commits)
//   exhumo certify --keygen <key.pem>                                   (ed25519 key pair for optional signatures)
//   exhumo check-cert <certificate.json> [--sample N | --all] [--images dir | --buggy-image f --fixed-image f | --rebuild --repo dir]
//                     [--capsules dir | --buggy-capsule f --fixed-capsule f | --from-capsules]
//
// certify runs the buggy image on a planned seed list, then the fixed image on the buggy-failing seeds plus fresh
// ones, and writes certificate.json, summary.md, comment.md and badge.svg. check-cert recomputes everything that
// needs no run (content hash, seed lists, counts, the claim), checks the image digests, then re-runs a random sample
// of seeds on both images and compares status and output hash of each. certify also writes the two capsules
// (capsules/buggy.capsule: the failing seeds; capsules/fixed.capsule), and check-cert can take the images from them. Nothing here changes any existing command.
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, readdirSync, mkdtempSync, rmSync, chmodSync } from "node:fs";
import { join, resolve, dirname, basename, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomInt } from "node:crypto";
import { spawnSync } from "node:child_process";
import { build, extractFromInitrd, raceToolchain, assertImageStarts } from "./build.mjs";
import { goVersionOfImage, selectGo } from "./gosdk.mjs";
import { runSeeds, parseSeeds, readResults, normClock, CMD } from "./hunt.mjs";
import { checkUnkernel } from "./unkernel-pin.mjs";
import * as K from "./cert.mjs";
import { gate, capSeeds, appendHistory, applyPolicy, policyUpsell } from "./cert-plan.mjs";
import { currentPlan, allows } from "./plan.mjs";
import { probeSchedules, probeLine, probeRecord, userChoseSchedule, probeOn } from "./cert-probe.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const log = (o) => (msg) => { if (!o.json && !o.quiet) process.stderr.write(msg + "\n"); };
const sha256f = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
const rel = (p) => { const r = relative(process.cwd(), p); return r && !r.startsWith("..") && !isAbsolute(r) ? r : p; };
const readOracle = (f) => (f ? readFileSync(f, "utf8").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.trim()) : null);
/** the schedule options of the CLI (same names as hunt / verify-fix) */
const schedOpts = (o) => ({ at: o.at, clock: o.clock === undefined ? undefined : normClock(o.clock), "park-every": o["park-every"], "zero-free": o["zero-free"], pp: o.pp, ...(o.smp !== undefined ? { smp: o.smp } : {}), ...(o.sick !== undefined ? { sick: o.sick } : {}), chaos: o.chaos, jump: o.jump, step: o.step, jitter: o.jitter, mem: o.mem, kenv: o.kenv, tmo: o.tmo ? +o.tmo * 1000 : undefined, jobs: o.jobs ?? o.j, chunk: o.chunk, nice: o.nice ? +o.nice : 0 });
const slim = (r) => ({ seed: r.seed, status: r.status, hash: r.hash, ...(r.match && r.status === "ok" ? { match: true } : r.match ? { match: true } : {}), ...(r.sig ? { sig: String(r.sig).slice(0, 160) } : {}) });
const testOf = (args) => { const i = args.findIndex((a) => a === "-test.run" || a === "-run"); const v = i >= 0 ? args[i + 1] : (args.find((a) => /^-?-test\.run=/.test(a)) || "").split("=")[1]; return v ? v.replace(/^\^|\$$/g, "") : null; };
const git = (dir, args) => { const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || "").trim()}`); return r.stdout.trim(); };
const repoName = (dir) => { try { const u = git(dir, ["remote", "get-url", "origin"]); return u.replace(/^git@([^:]+):/, "https://$1/").replace(/\.git$/, "").replace(/^https?:\/\/[^@/]*@/, "https://"); } catch { return basename(resolve(dir)); } };

// ---------------------------------------------------------------- reproducible images from a git commit
/** checks out <commit> of <repo> with `git archive` (the repository is not touched) and builds recipe.pkg */
/**
 * A certificate's build recipe is a stranger's data: every field that reaches git or go is checked first, so that a
 * recipe cannot become a flag (go test -toolexec=..., git archive --output=...), leave the checked-out tree, or name
 * a program to run as the Go toolchain. -> the recipe, or throws.
 */
export function checkRecipe(r) {
  const no = (m) => { throw new Error(`the certificate's build recipe is refused: ${m}`); };
  if (!r || typeof r !== "object") no("not an object");
  if (typeof r.commit !== "string" || !/^[0-9a-f]{7,64}$/.test(r.commit)) no("commit must be a hex commit id");
  const pkg = r.pkg ?? ".";
  if (typeof pkg !== "string" || !/^[A-Za-z0-9_.~@+\/-]{1,300}$/.test(pkg) || pkg.startsWith("-") || pkg.startsWith("/") || pkg.split("/").includes("..")) no(`pkg ${JSON.stringify(String(pkg).slice(0, 60))} is not a Go package path inside the repository`);
  if (r.subdir != null && (typeof r.subdir !== "string" || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(r.subdir) || r.subdir.split("/").includes(".."))) no("subdir must be a relative directory inside the repository");
  if (r.tags != null && (typeof r.tags !== "string" || !/^[A-Za-z0-9_.,]{0,300}$/.test(r.tags))) no("tags must be build tags (letters, digits, _ . ,)");
  if (r.go != null && (typeof r.go !== "string" || !/^(?:go)?\d+\.\d+(?:\.\d+)?(?:(?:rc|beta)\d+)?$/.test(r.go))) no("go must be a Go version (1.24.7), not a path");
  if (r.race != null && typeof r.race !== "boolean") no("race must be true or false");
  return r;
}

export function buildFromGit(repoDir, recipe, { outDir, name, work, say = () => {} }) {
  checkRecipe(recipe);
  const tmp = mkdtempSync(join(work || tmpdir(), "exhumo-cert-src-"));
  try {
    const tar = spawnSync("git", ["-C", repoDir, "archive", "--format=tar", "--end-of-options", recipe.commit], { maxBuffer: 1 << 30 });
    if (tar.status !== 0) throw new Error(`git archive ${recipe.commit}: ${String(tar.stderr).trim()}`);
    const x = spawnSync("tar", ["-x", "-f", "-", "-C", tmp], { input: tar.stdout, maxBuffer: 1 << 30 });
    if (x.status !== 0) throw new Error(`tar -x: ${String(x.stderr).trim()}`);
    const dir = recipe.subdir ? join(tmp, recipe.subdir) : tmp;
    const race = recipe.race ? raceToolchain() : null;
    if (recipe.race && !race) throw new Error("the recipe builds with -race: no aarch64 C toolchain here (EXHUMO_RACE_CC)");
    // the recorded Go version: the default go when it is that version, else an installed SDK of that version
    let go = recipe.go || undefined;
    if (typeof go === "string") { try { const d = selectGo(undefined, dir, {}); if (d.version === go) go = d; } catch {} }
    const r = build(recipe.pkg, { test: recipe.test !== false, dir, outDir, name, goFlags: recipe.tags ? ["-tags", recipe.tags] : [], race, go, fixtures: recipe.noFixtures ? false : undefined, log: say });
    if (r.kind === "notests") throw new Error(`${recipe.pkg} has no test files at ${recipe.commit}`);
    return { initrd: r.initrd, goVersion: r.go?.version || null, race: race ? { cc: basename(race.cc), version: race.version } : null };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function imageInfo(initrd, build, outBase) {
  return { file: basename(initrd), path: relPath(outBase, initrd), sha256: sha256f(initrd), bytes: statSync(initrd).size, goVersion: goVersionOfImage(initrd, extractFromInitrd) || null, build: build || null };
}
// the image path is recorded only when it lies under the certificate's directory (images/...): no local paths leak
const relPath = (from, to) => { const r = relative(from, to); return r && !isAbsolute(r) && !r.startsWith("..") ? r.split("\\").join("/") : basename(to); };

// ---------------------------------------------------------------- exhumo certify
export async function cmdCertify({ pos, opt: o, rest }) {
  const say = log(o);
  if (o.keygen) {
    const f = resolve(String(o.keygen)); if (existsSync(f) && !o.force) throw new Error(`${f} exists (pass --force to overwrite)`);
    const k = K.keygen(); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, k.privatePem, { mode: 0o600 }); try { chmodSync(f, 0o600); } catch {}
    writeFileSync(`${f}.pub`, k.publicPem);
    return { code: 0, result: { ok: true, privateKey: f, publicKey: `${f}.pub` }, text: `ed25519 key pair: ${f} (private, keep it) and ${f}.pub (public: give it to whoever checks with --pubkey)` };
  }
  const G = gate(o); // the plan in force (lib/plan.mjs): budgets, confidence, private repositories; never an error
  const ho = schedOpts(o);
  const out = resolve(o.out || `.exhumo/cert-${Date.now()}`); mkdirSync(out, { recursive: true });
  const oracle = readOracle(o.oracle), match = o.match || null;
  const args = rest || [];
  let buggy, fixed, bRecipe = null, fRecipe = null, subject = { repo: o["repo-url"] || null, buggy: { commit: o["buggy-commit"] || null }, fixed: { commit: o["fixed-commit"] || null }, test: o.test || testOf(args), issue: o.issue || null, pr: o.pr || null, title: o.title || null };
  if (o.repo && o.pkg) {
    // both images from commits of a git repository: the recipe is recorded, so anyone can rebuild them (check-cert --rebuild)
    if (!o["buggy-commit"] || !o["fixed-commit"]) throw new Error("certify --repo needs --buggy-commit and --fixed-commit (and --pkg)");
    const repo = resolve(o.repo);
    const mk = (side) => { const commit = git(repo, ["rev-parse", "--verify", `${o[`${side}-commit`]}^{commit}`]);
      const recipe = { kind: "go", commit, pkg: o.pkg, ...(o.subdir ? { subdir: o.subdir } : {}), test: !o.main, tags: o.tags || null, race: !!o.race, ...(o["no-fixtures"] ? { noFixtures: true } : {}), go: o.go || null };
      say(`[build] ${side}: ${o.pkg} at ${commit.slice(0, 12)}`);
      const b = buildFromGit(repo, recipe, { outDir: join(out, "images"), name: `${side}-${commit.slice(0, 12)}`, work: o["work-dir"], say });
      recipe.go = b.goVersion; if (b.race) recipe.cc = b.race; if (process.env.EXHUMO_GOFLAGS) recipe.goflags = process.env.EXHUMO_GOFLAGS;
      recipe.node = `${process.versions.node.split(".")[0]}.x`; // the gzip of the image comes from the Node.js release line's zlib
      return { initrd: b.initrd, recipe, commit };
    };
    const b = mk("buggy"), f = mk("fixed");
    buggy = b.initrd; fixed = f.initrd; bRecipe = b.recipe; fRecipe = f.recipe;
    subject = { ...subject, repo: o["repo-url"] || repoName(repo), buggy: { commit: b.commit, ref: o["buggy-commit"] }, fixed: { commit: f.commit, ref: o["fixed-commit"] } };
  } else {
    if (!pos[0] || !pos[1]) throw new Error("certify <buggy> <fixed> [options] -- args, or certify --repo <git dir> --buggy-commit A --fixed-commit B --pkg ./x -- args");
    const img = (t, side) => {
      const r = build(t, { test: !o.main, outDir: join(out, "images"), dir: o.dir, name: o.name ? `${o.name}-${side}` : undefined, goFlags: o.tags ? ["-tags", o.tags] : [], race: o.race ? raceToolchain() : null, go: o.go, log: say });
      if (r.kind === "notests") throw new Error(`${t} has no test files`);
      assertImageStarts(r.initrd); // a /prog that cannot run: exit 5, no certificate of any kind
      return { initrd: r.initrd, recipe: r.kind === "go" ? { kind: "go", commit: null, pkg: r.pkg, test: !o.main, tags: o.tags || null, race: !!r.race, go: r.go?.version || null, node: `${process.versions.node.split(".")[0]}.x`, note: "built from a working tree: pass --repo/--buggy-commit/--fixed-commit for a rebuildable recipe" } : o[`${side}-build`] ? { kind: "note", note: String(o[`${side}-build`]) } : null };
    };
    const b = img(pos[0], "buggy"), f = img(pos[1], "fixed"); buggy = b.initrd; fixed = f.initrd; bRecipe = b.recipe; fRecipe = f.recipe;
  }
  if (sha256f(buggy) === sha256f(fixed)) throw new Error("the buggy and the fixed image are the same file: nothing to certify");

  // [1/2] buggy image: a planned seed list (or a finished hunt with --from)
  let bRes, bPlanned, params;
  if (o.from) {
    const dir = existsSync(join(o.from, "results.jsonl")) ? o.from : dirname(o.from);
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    if (run.initrdSha !== sha256f(buggy).slice(0, 12)) throw new Error(`--from ${dir} is a hunt of another image (${run.initrdSha}), not of ${basename(buggy)}`);
    bRes = readResults(join(dir, "results.jsonl")).filter((r) => !r.rep); bPlanned = K.compactSeeds(parseSeeds(run.seeds)); params = run.params;
    if (!o.json) say(`[1/2] buggy image: ${bRes.length} results from ${rel(dir)}`);
    Object.assign(ho, params, { tmo: params.tmo });
  } else {
    const seeds = capSeeds(parseSeeds(o.seeds || "1..30"), G, "buggy"); bPlanned = K.compactSeeds(seeds);
    say(`[1/2] buggy image ${basename(buggy)}: seeds ${bPlanned}`);
    const s = await runSeeds({ ...ho, initrd: buggy, args, seeds, oracle, match, outDir: join(out, "buggy") });
    if (!s.complete) return incomplete("buggy", s, out);
    bRes = readResults(s.results).filter((r) => !r.rep); params = s.params;
    if (ho.mem === undefined) ho.mem = s.params.mem; // the fixed image runs with the memory the buggy run settled on
  }
  const fails = (r) => ((oracle || match) ? !!r.match : r.status !== "ok");
  let failing = bRes.filter(fails).map((r) => r.seed).sort((a, b) => a - b);
  const conf = G.confidence, maxFresh = G.maxFresh;
  // a buggy rate too low to prove a fix within the plan's fresh-seed budget: before any fixed run, probe a few other
  // schedules on the buggy image (lib/cert-probe.mjs). A much higher rate under one of them makes it the schedule of
  // this certificate: the buggy planned seeds run again under it (fresh runs, the probe's seeds are not used).
  let probe = null;
  { const lo0 = K.cpLower(failing.length, bRes.length, conf), need0 = failing.length ? K.runsToBeat(lo0 / K.MIN_REDUCTION, conf) : null;
    const provable = failing.length && need0 != null && need0 <= failing.length + maxFresh;
    if (!provable && !o.from && o.fresh === undefined && probeOn(o) && !userChoseSchedule(o)) {
      const why = failing.length ? `the default schedule fails ${failing.length}/${bRes.length} buggy seeds: proving a fix needs >= ${need0} passing runs, more than the ${failing.length + maxFresh} this certificate can run (${G.planLabel} plan: up to ${maxFresh} fresh seeds)` : `the buggy image did not fail on any of ${bRes.length} seeds under the default schedule`;
      say(`[probe] ${why}: trying other schedules on the buggy image first (10 seeds each; --probe off to skip)`);
      const pr = await probeSchedules({ initrd: buggy, args, ho: { ...ho, mem: ho.mem ?? params.mem }, oracle, match, base: { k: failing.length, n: bRes.length }, outDir: join(out, "probe"), say });
      if (pr.chosen) {
        const seeds = parseSeeds(bPlanned);
        say(`[probe] using ${pr.chosen.flags} (${pr.chosen.failing}/${pr.chosen.runs} probe seeds fail): [1/2] buggy image again on seeds ${bPlanned} under it`);
        for (const k of ["at", "clock", "pp", "smp", "sick", "park-every", "zero-free", "chaos", "jump", "step", "jitter"]) delete ho[k];
        Object.assign(ho, pr.chosen.opts);
        const s = await runSeeds({ ...ho, mem: ho.mem ?? params.mem, initrd: buggy, args, seeds, oracle, match, outDir: join(out, "buggy-probed") });
        if (!s.complete) return incomplete("buggy", s, out);
        bRes = readResults(s.results).filter((r) => !r.rep); params = s.params;
        const before = failing.length;
        failing = bRes.filter(fails).map((r) => r.seed).sort((a, b) => a - b);
        probe = probeRecord(pr, why, { schedule: pr.chosen.flags, failing: failing.length, runs: bRes.length, defaultFailing: before });
      } else {
        probe = probeRecord(pr, why, null);
        say(`[probe] no schedule raised the buggy failure rate much (${probeLine(pr)}): keeping the default schedule`);
      }
    }
  }
  if (!failing.length) return { code: 2, result: { verdict: "inconclusive", level: null, reason: `the buggy image did not fail on any of ${bRes.length} seeds: nothing to certify (widen --seeds or change the schedule)`, buggy: { runs: bRes.length }, ...(probe ? { probe } : {}) }, text: `INCONCLUSIVE: the buggy image did not fail on any of ${bRes.length} seeds${probe?.chosen ? ` under ${probe.chosen}` : ""}; no certificate${probe ? `
schedules probed: ${probe.tried.map((t) => `${t.flags}: ${t.error ? "not run" : `${t.failing}/${t.runs}`}`).join(", ")}` : ""}` };
  // [2/2] fixed image: the buggy-failing seeds plus K fresh ones (K is fixed before any fixed run: no optional stopping)
  const lo = K.cpLower(failing.length, bRes.length, conf);
  const need = K.runsToBeat(lo / K.MIN_REDUCTION, conf) ?? 20;
  const fresh = o.fresh !== undefined ? +o.fresh : Math.min(maxFresh, Math.max(20, need - failing.length + 2));
  const top = Math.max(...parseSeeds(bPlanned), ...failing);
  const freshSeeds = Array.from({ length: fresh }, (_, i) => top + 1 + i);
  const fSeeds = [...new Set([...failing, ...freshSeeds])];
  const shortBy = need > failing.length + fresh; // known before any fixed run: say it now, not after the budget is spent
  say(`[2/2] fixed image ${basename(fixed)}: ${failing.length} buggy-failing seeds + ${fresh} fresh (${freshSeeds[0] ?? "-"}..${freshSeeds.at(-1) ?? "-"})${shortBy ? `; note: ${need} passing runs would be needed to prove a ${K.MIN_REDUCTION}x reduction from a buggy rate >= ${K.fmtRate(lo)}, so this certificate can at best say "passes", not "proven"` : ""}`);
  const fs = await runSeeds({ ...ho, mem: ho.mem ?? params.mem, initrd: fixed, args, seeds: fSeeds, oracle, match, outDir: join(out, "fixed") });
  if (!fs.complete) return incomplete("fixed", fs, out);
  const fRes = readResults(fs.results).filter((r) => !r.rep);
  // self-check before sealing: one buggy-failing seed and one fixed seed again, in a fresh engine process; a
  // certificate is never issued from runs that do not repeat bit for bit
  if (o["self-check"] !== "false") {
    const again = async (initrd, r, side) => { const s = await runSeeds({ ...ho, mem: fs.params.mem, autoMem: false, jobs: 1, initrd, args, seeds: [r.seed], oracle, match, outDir: join(out, `selfcheck-${side}`) }); const g = readResults(s.results)[0]; return { side, seed: r.seed, want: r.hash, got: g?.hash ?? null, ok: g?.hash === r.hash && g?.status === r.status }; };
    const fr = fRes.find((r) => !failing.includes(r.seed)) || fRes[0];
    const sc = [await again(buggy, bRes.find((r) => r.seed === failing[0]), "buggy"), await again(fixed, fr, "fixed")];
    const bad = sc.filter((x) => !x.ok);
    if (bad.length) return { code: 3, result: { verdict: "non-deterministic", level: null, selfCheck: sc, reason: `seed ${bad[0].seed} on the ${bad[0].side} image gave ${bad[0].got} on a second run, ${bad[0].want} on the first: no certificate` }, text: `REFUSED: the ${bad[0].side} image is not deterministic here (seed ${bad[0].seed}: ${bad[0].want} then ${bad[0].got}); no certificate. Check exhumo doctor (unkernel patch, pinned build).` };
    say(`[self-check] buggy seed ${sc[0].seed} ${sc[0].got}, fixed seed ${sc[1].seed} ${sc[1].got}: identical on a second run`);
  }
  const hdr = JSON.parse(readFileSync(join(out, "fixed", "run.json"), "utf8")).engine || {};
  const pin = checkUnkernel();
  const cert0 = {
    schema: K.CERT_SCHEMA, kind: "fix-certificate", created: new Date().toISOString(), tool: `exhumo certify ${VERSION}`,
    subject, args,
    images: { buggy: imageInfo(buggy, bRecipe, out), fixed: imageInfo(fixed, fRecipe, out) },
    engine: { exhumo: VERSION, unkernel: pin.version, unkernelWasm: pin.wasmSha256, pinned: pin.ok, model: hdr.model || null, jit: hdr.jit ?? null, jitDet: hdr.jitDet ?? null, patched: hdr.patched ?? null, node: process.version, platform: `${process.platform}-${process.arch}` },
    schedule: { params: fs.params, ...(probe ? { probe } : {}) },
    issued: { plan: G.plan, visibility: G.visibility, ...(G.gated ? { needs: G.gated.needs } : {}) },
    failure: { definition: oracle || match ? "oracle" : "any", oracle: oracle || null, match, fixedSide: "any non-ok status (FAIL, TOUT) or an oracle match fails the fixed image" },
    buggy: { planned: bPlanned, results: bRes.map(slim).sort((a, b) => a.seed - b.seed) },
    fixed: { planned: K.compactSeeds(fSeeds), fresh: freshSeeds.length ? K.compactSeeds(freshSeeds) : null, results: fRes.map(slim).sort((a, b) => a.seed - b.seed) },
  };
  const claim = K.computeClaim({ k: failing.length, n: bRes.length, kf: fRes.filter(K.failsFixed).length, nf: fRes.length, conf });
  cert0.claim = claim;
  cert0.limits = [
    "A seed is a schedule of one image: on the fixed image the same seed number is a new schedule, so the fix claim is statistical, not a replay of the old failure.",
    `The rate bound is about this search (these schedule parameters, seeds drawn from the engine's seed space), not about every scheduler, machine or input. Fresh seeds are a contiguous range fixed before the fixed image ran.`,
    "The output hash covers the guest's printed output; two runs with the same hash printed the same lines.",
    ...(subject.buggy?.commit ? [] : ["No commits are recorded: the images are identified by their SHA-256 only."]),
  ];
  // the capsules (exhumo.capsule/2, lib/capsule.mjs): the buggy image with its failing seeds, the fixed image with its
  // seeds. The certificate refers to them by file, SHA-256 and run id; check-cert re-runs from them alone (no images/
  // directory, no rebuild), and the buggy one is the bug's link (exhumo share capsules/buggy.capsule's run).
  if (o["no-capsules"] === undefined && o.capsules !== "false") {
    try { cert0.capsules = await certCapsules({ out, buggy, fixed, args, params: fs.params, bRes, fRes, failing, fails, subject, say }); }
    catch (e) { say(`[capsules] not written: ${e.message}`); cert0.capsules = null; }
  }
  let cert = K.seal(cert0);
  if (o["sign-key"]) cert = K.signCert(cert, readFileSync(resolve(String(o["sign-key"])), "utf8"));
  const certFile = join(out, "certificate.json");
  writeFileSync(certFile, JSON.stringify(cert, null, 1) + "\n");
  const check = `${CMD} check-cert ${q(rel(certFile))}`;
  const md = K.summaryMd(cert, { checkCmd: `${CMD} check-cert certificate.json` }); // run next to the certificate (images/ beside it)
  // a private (or unknown) repository on Free: the fix is verified and the certificate saved here; the shareable parts
  // (PR comment, badge) need Team (lib/plan.mjs certifyGate)
  writeFileSync(join(out, "summary.md"), G.gated ? `> ${G.gated.text}${G.gated.hint ? ` ${G.gated.hint}` : ""}\n\n${md}` : md);
  if (!G.gated) {
    writeFileSync(join(out, "badge.svg"), K.badgeSvg(cert));
    const { encodeCommentData } = await import("./comment-data.mjs");
    writeFileSync(join(out, "comment.md"), `<!-- exhumo-certificate -->\n${md}\n${encodeCommentData(K.certCommentData(cert))}\n`);
  }
  const hist = G.allowsHistory && o.history !== "false" ? appendHistory(cert, rel(certFile)) : null;
  const code = claim.level === "fixed" ? 0 : claim.level === "passes" ? 2 : 1;
  const res = { verdict: claim.level, level: claim.level, proven: claim.proven, id: cert.id, certificate: certFile, summary: join(out, "summary.md"), comment: G.gated ? null : join(out, "comment.md"), badge: G.gated ? null : join(out, "badge.svg"), claim, check,
    buggy: { runs: bRes.length, failing, image: cert.images.buggy.sha256 }, fixed: { runs: fRes.length, failing: fRes.filter(K.failsFixed).map((r) => r.seed), image: cert.images.fixed.sha256 }, params: fs.params, signed: cert.signature?.keyId || null, plan: G.plan, visibility: G.visibility, ...(G.gated ? { gated: G.gated } : {}), notices: G.notices, ...(hist ? { history: hist } : {}) };
  // why it is not proven, in numbers the user can act on: the runs needed against what this plan can run
  const budget = claim.level === "passes" && claim.runsNeeded ? { needed: claim.runsNeeded, ran: fRes.length, maxRuns: failing.length + maxFresh, maxFresh, plan: G.planLabel, teamMaxFresh: 5000, withinPlan: claim.runsNeeded <= failing.length + maxFresh } : null;
  if (budget) res.budget = budget;
  if (probe) res.probe = probe;
  const probeText = probe ? (probe.chosen ? `\nschedule: ${probe.chosen} (chosen by a probe: the default schedule failed ${probe.after.defaultFailing}/${probe.baseline.runs} buggy seeds; probed ${probe.tried.map((t) => `${t.flags}: ${t.error ? "not run" : `${t.failing}/${t.runs}`}`).join(", ")} on seeds ${probe.seeds}, which the claim does not use). The certificate records it; check-cert re-runs under it.`
    : `\nschedules probed on the buggy image (seeds ${probe.seeds}): ${probe.tried.map((t) => `${t.flags}: ${t.error ? "not run" : `${t.failing}/${t.runs}`}`).join(", ")}; none raised the failure rate enough, so the default schedule was kept.`) : "";
  const budgetText = budget ? (budget.withinPlan ? `\nto prove it: certify again with --fresh ${Math.max(budget.needed - failing.length + 1, fRes.length - failing.length + 1)} (>= ${budget.needed} passing runs on the fixed image).`
    : `\nto prove it: >= ${budget.needed} passing runs on the fixed image are needed; the ${budget.plan} plan runs up to ${budget.maxFresh} fresh seeds per certificate (${budget.maxRuns} runs with the buggy-failing seeds)${G.plan === "free" ? `; Team runs up to ${budget.teamMaxFresh}${budget.needed > failing.length + budget.teamMaxFresh ? ", not enough either" : ""}` : ""}. Raise the buggy failure rate instead: a schedule that fails more often (--smp 2, --clock explore --pp p=0.1,qmax=5000,jump=4), more buggy seeds (--seeds 1..${G.maxBuggySeeds}), or a test that runs the racy code more often.`) : "";
  const text = `${claim.level === "fixed" ? "PROVEN" : claim.level === "passes" ? "NOT PROVEN (passes)" : claim.level === "reduced" ? "NOT CERTIFIED (rate reduced only)" : "NOT CERTIFIED (not fixed)"}: ${claim.statement}${probeText}${budgetText}\ncertificate ${K.shortId(cert.id)}: ${rel(certFile)} (${G.gated ? "summary.md" : "summary.md, comment.md, badge.svg"} next to it)\ncheck: ${check}${G.gated ? `\n${G.gated.text}${G.gated.hint ? ` ${G.gated.hint}` : ""}` : ""}${G.notices.map((x) => `\nnote: ${x}`).join("")}`;
  return { code, result: res, text };
}
function incomplete(side, s, out) {
  const reason = `only ${s.completed}/${s.planned} planned runs completed on the ${side} image (${s.lost.length} lost: engine process killed, out of memory?): no certificate from missing runs`;
  return { code: 2, result: { verdict: "inconclusive", level: null, incomplete: true, reason, errors: s.errors, dir: out }, text: `INCONCLUSIVE: ${reason}. Retry with -j 1.` };
}

// ---------------------------------------------------------------- capsules of a certificate
async function certCapsules({ out, buggy, fixed, args, params, bRes, fRes, failing, fails, subject, say }) {
  const { captureCapsule } = await import("./share.mjs");
  const { encodeCapsule } = await import("./capsule.mjs");
  const { replayCommand } = await import("./hunt.mjs");
  const dir = join(out, "capsules"); mkdirSync(dir, { recursive: true });
  const one = async (side, image, rows, seeds) => {
    const r0 = rows.find((r) => r.seed === seeds[0]);
    const run = { title: `${subject.title || subject.test || basename(image)}: ${side} image${side === "buggy" ? ` fails seed ${r0.seed}` : ` seed ${r0.seed}`}`, url: subject.issue || subject.pr || null, image, imageSha256: sha256f(image),
      seed: r0.seed, args, params, expected: { hash: r0.hash, status: r0.status, sig: r0.sig ?? null }, source: { kind: "certificate", side },
      replay: replayCommand(basename(image), r0.seed, params, args, r0.hash), seeds: rows.filter((r) => seeds.includes(r.seed)).map((r) => ({ seed: r.seed, status: r.status, hash: r.hash, sig: r.sig, match: r.match })) };
    say(`[capsules] ${side}: seed ${r0.seed} (+${seeds.length - 1} more seeds) -> capsules/${side}.capsule`);
    const cap = await captureCapsule(null, {}, args, { run, explain: null });
    if (cap.mismatch) throw new Error(`the ${side} image's seed ${r0.seed} recorded ${cap.trace.hash}, the certificate run gave ${r0.hash}`);
    const file = join(dir, `${side}.capsule`); const bytes = encodeCapsule(cap.header, cap.blobs); writeFileSync(file, bytes);
    return { file: `capsules/${side}.capsule`, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, id: cap.header.id, seed: r0.seed, seeds: K.compactSeeds(seeds), image: run.imageSha256 };
  };
  return { format: "exhumo.capsule/2", buggy: await one("buggy", buggy, bRes, failing), fixed: await one("fixed", fixed, fRes, fRes.map((r) => r.seed).sort((a, b) => a - b)) };
}
/** the image of one side from the certificate's capsule (or --capsules dir): checked against the certificate */
async function fromCapsule(cert, side, certDir, o, work) {
  const ref = cert.capsules?.[side];
  const dirs = [o.capsules && o.capsules !== "true" ? resolve(String(o.capsules)) : null, certDir].filter(Boolean);
  const cands = [o[`${side}-capsule`] ? resolve(String(o[`${side}-capsule`])) : null, ...dirs.flatMap((d) => [ref?.file ? join(d, ref.file) : null, join(d, `${side}.capsule`), join(d, "capsules", `${side}.capsule`)])].filter(Boolean);
  const f = cands.find((p) => existsSync(p) && statSync(p).isFile()); if (!f) return null;
  const { openCapsule, runId, runParams } = await import("./capsule.mjs");
  const bytes = readFileSync(f);
  if (ref?.sha256 && createHash("sha256").update(bytes).digest("hex") !== ref.sha256 && !o[`${side}-capsule`]) return { mismatch: true, error: `${rel(f)}: not the capsule the certificate refers to (SHA-256 differs)` };
  const c = openCapsule(bytes); const v = c.view;
  if (v.image.sha256 !== cert.images[side].sha256) return { mismatch: true, error: `${rel(f)} holds another ${side} image (sha256 ${v.image.sha256.slice(0, 16)}, the certificate says ${cert.images[side].sha256.slice(0, 16)})` };
  if (ref?.id && runId(c.header) !== ref.id) return { mismatch: true, error: `${rel(f)}: its run id is not the certificate's` };
  if (JSON.stringify(runParams(v.run.params)) !== JSON.stringify(runParams(cert.schedule.params))) return { mismatch: true, error: `${rel(f)}: its schedule is not the certificate's` };
  const p = join(work, "capsules", `${side}.cpio.gz`); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, c.image());
  return { path: p, how: "capsule", capsule: f };
}

// ---------------------------------------------------------------- exhumo check-cert
/** the image of one side: explicit path, next to the certificate, recorded path, --images dir (by name, then digest), --rebuild */
function locate(cert, side, certDir, o, say, work) {
  const want = cert.images[side].sha256; const tried = [];
  const given = o[`${side}-image`];
  if (given) { const p = resolve(String(given)); if (!existsSync(p)) return { error: `--${side}-image ${given}: no such file`, tried };
    const h = sha256f(p); return h === want ? { path: p, how: "file" } : { mismatch: true, path: p, got: h, error: `the ${side} image given (${rel(p)}) has sha256 ${h.slice(0, 16)}, the certificate says ${want.slice(0, 16)}: it is another image`, tried }; }
  const cands = [join(certDir, cert.images[side].path || ""), join(certDir, cert.images[side].file), ...(o.images ? [join(o.images, cert.images[side].file)] : [])].filter(Boolean).map((p) => resolve(String(p)));
  for (const p of cands) { if (existsSync(p) && statSync(p).isFile()) { const h = sha256f(p); if (h === want) return { path: p, how: "file" }; tried.push(`${rel(p)} (sha256 ${h.slice(0, 12)})`); } }
  if (o.images && existsSync(o.images)) for (const f of readdirSync(o.images)) { const p = join(resolve(o.images), f); if (f.endsWith(".cpio.gz") && statSync(p).isFile() && sha256f(p) === want) return { path: p, how: "digest" }; }
  if (o.rebuild) {
    const rc = cert.images[side].build;
    if (!rc || rc.kind !== "go" || !rc.commit) return { error: `the certificate has no rebuildable recipe for the ${side} image (built from a working tree or a script)`, tried };
    if (!o.repo) return { error: "--rebuild needs --repo <local clone of the repository>", tried };
    say(`[rebuild] ${side}: ${rc.pkg} at ${rc.commit.slice(0, 12)} (${rc.go || "default Go"}${rc.race ? ", -race" : ""})`);
    const b = buildFromGit(resolve(o.repo), rc, { outDir: join(work, "images"), name: `${side}-${rc.commit.slice(0, 12)}`, work, say });
    const h = sha256f(b.initrd);
    if (h === want) return { path: b.initrd, how: "rebuilt", rebuilt: true };
    return { mismatch: true, path: b.initrd, got: h, error: `rebuilt ${side} image has sha256 ${h.slice(0, 16)}, the certificate says ${want.slice(0, 16)} (other Go version${rc.go ? ` than ${rc.go}` : ""}, other Node.js zlib than ${rc.node || "?"}, or a different source)`, tried };
  }
  return { error: `the ${side} image (sha256 ${want.slice(0, 16)}, ${cert.images[side].file}) was not found${tried.length ? `; wrong digest: ${tried.join(", ")}` : ""}: pass --${side}-image <file>, --images <dir>, or --rebuild --repo <clone>`, tried, wrong: tried.length > 0 };
}
/** a seeded or crypto-random sample of k items */
function sample(list, k, rnd) { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a.slice(0, Math.max(0, Math.min(k, a.length))); }
const prng = (seed) => { let s = (Number(seed) >>> 0) || 1; return (n) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n; }; };

export async function cmdCheckCert({ pos, opt: o }) {
  const say = log(o);
  const file = pos[0]; if (!file) throw new Error("check-cert <certificate.json> [--sample N | --all] [--images dir | --buggy-image f --fixed-image f | --rebuild --repo dir] [--pubkey key.pub]");
  let cert; try { cert = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new Error(`${file}: not a JSON certificate (${e.message})`); }
  const certDir = dirname(resolve(file));
  const problems = [], notes = [];
  // 1. no runs: content hash, seed lists, counts, the claim (recomputed from the counts), the signature
  const st = K.checkStructure(cert); problems.push(...st.problems);
  const sig = K.verifySignature(cert, o.pubkey ? readFileSync(resolve(String(o.pubkey)), "utf8") : o["key-id"] || null);
  if (sig.present && !sig.ok) problems.push(`signature: ${sig.why}`); else if (sig.pinned === false) problems.push(`signature: ${sig.why}`);
  const base = { id: cert.id, level: cert.claim?.level, claim: st.claim, signature: sig };
  if (cert.schema !== K.CERT_SCHEMA) return { code: 1, result: { verdict: "invalid", problems, ...base }, text: `INVALID: ${problems.join("; ")}` };
  // 2. same engine universe: a seed is a function of (unkernel build, image, args, parameters)
  const pin = checkUnkernel();
  const env = { unkernel: pin.version, unkernelWasm: pin.wasmSha256, exhumo: VERSION, node: process.version, platform: `${process.platform}-${process.arch}` };
  if (pin.wasmSha256 !== cert.engine?.unkernelWasm || !pin.jitDet) {
    const why = pin.wasmSha256 !== cert.engine?.unkernelWasm ? `this exhumo runs unkernel.wasm ${pin.wasmSha256.slice(0, 16)}, the certificate was made with ${String(cert.engine?.unkernelWasm).slice(0, 16)} (unkernel ${cert.engine?.unkernel})` : "unkernel's guest JIT is not patched for determinism here (node lib/patch-unkernel.mjs)";
    return { code: problems.length ? 1 : 2, result: { verdict: problems.length ? "failed" : "cannot-check", problems, reason: why, env, ...base }, text: `${problems.length ? `FAILED: ${problems.join("; ")}\n` : ""}CANNOT RE-RUN HERE: ${why}. Install exhumo with the certificate's unkernel build to re-execute it.` };
  }
  if (cert.engine.exhumo !== VERSION) notes.push(`made with exhumo ${cert.engine.exhumo}, checked with ${VERSION}`);
  // 3. images: digests must match (found, given, or rebuilt from the recorded commits)
  const work = mkdtempSync(join(o["work-dir"] ? resolve(o["work-dir"]) : tmpdir(), "exhumo-check-"));
  try {
    const img = {}; let unavailable = null;
    for (const side of ["buggy", "fixed"]) {
      // the images: a file next to the certificate or given, else the certificate's capsule, else --rebuild
      let r = o["from-capsules"] ? { error: "--from-capsules: no capsule" } : locate(cert, side, certDir, { ...o, rebuild: false }, say, work);
      if (!(r.path && !r.mismatch) && !r.mismatch) { const c = await fromCapsule(cert, side, certDir, o, work); if (c) r = c; }
      if (!(r.path && !r.mismatch) && !r.mismatch && o.rebuild && !o["from-capsules"]) r = locate(cert, side, certDir, o, say, work);
      if (r.path && !r.mismatch) { img[side] = r; continue; }
      if (r.mismatch) problems.push(`image: ${r.error}`); else unavailable = (unavailable ? `${unavailable}; ` : "") + r.error;
    }
    if (problems.length || unavailable) {
      const code = problems.length ? 1 : 2;
      return { code, result: { verdict: problems.length ? "failed" : "cannot-check", problems, reason: unavailable, env, ...base }, text: `${problems.length ? `FAILED: ${problems.join("; ")}` : `CANNOT RE-RUN: ${unavailable}`}` };
    }
    // 4. re-execute a random sample (or --all): every sampled seed must give the recorded status and output hash
    const failsB = (r) => (cert.failure?.definition === "oracle" ? !!r.match : r.status !== "ok");
    const bF = cert.buggy.results.filter(failsB), bP = cert.buggy.results.filter((r) => !failsB(r)), fx = cert.fixed.results;
    const rnd = o["sample-seed"] !== undefined ? prng(o["sample-seed"]) : (n) => randomInt(n);
    let pickB, pickF;
    if (o.all) { pickB = cert.buggy.results; pickF = fx; }
    else {
      // default: 12 runs, about a third on the buggy image (failing seeds first), the rest on the fixed image
      const N = Math.max(2, +(o.sample ?? 12));
      const nbF = Math.min(bF.length, Math.max(1, Math.round(N * 0.3))), nbP = bP.length ? Math.min(bP.length, Math.max(0, Math.round(N * 0.1))) : 0;
      pickB = [...sample(bF, nbF, rnd), ...sample(bP, nbP, rnd)]; pickF = sample(fx, Math.max(1, N - pickB.length), rnd);
    }
    const p = cert.schedule.params; const oracle = cert.failure?.oracle || null, match = cert.failure?.match || null;
    // the schedule is a stranger's data too: known parameters with their types and ranges (lib/capsule-guard.mjs)
    { const { checkParams } = await import("./capsule-guard.mjs"); try { checkParams(p, "schedule.params"); } catch (e) { throw new Error(`the certificate's schedule is refused: ${e.message}`); } }
    // the certificate's regex runs on this host: no catastrophic-backtracking shapes (as the MCP server's match)
    if (match != null) { const { regex } = await import("./mcp-guard.mjs"); try { regex(match); } catch (e) { throw new Error(`the certificate's failure regex is refused: ${e.message}`); } }
    const ho = { ...p, ...(p.smp ? { smp: p.smp } : {}), jobs: o.jobs ?? o.j, nice: o.nice ? +o.nice : 0, autoMem: false, oracle, match };
    const rows = [];
    for (const [side, picks] of [["buggy", pickB], ["fixed", pickF]]) {
      if (!picks.length) continue;
      say(`[check] ${side}: re-running ${picks.length} of ${cert[side].results.length} seeds (${picks.map((r) => r.seed).sort((a, b) => a - b).join(",")})`);
      const s = await runSeeds({ ...ho, initrd: img[side].path, args: cert.args || [], seeds: picks.map((r) => r.seed), outDir: join(work, side) });
      const got = new Map(readResults(s.results).filter((r) => !r.rep).map((r) => [r.seed, r]));
      for (const want of picks) {
        const g = got.get(want.seed);
        const ok = !!g && g.status === want.status && g.hash === want.hash && !!g.match === !!want.match;
        rows.push({ side, seed: want.seed, want: { status: want.status, hash: want.hash, match: !!want.match }, got: g ? { status: g.status, hash: g.hash, match: !!g.match } : null, ok });
        if (!ok) problems.push(`${side} seed ${want.seed}: the certificate says ${want.status} ${want.hash}${want.match ? " (oracle match)" : ""}, the re-run gives ${g ? `${g.status} ${g.hash}${g.match ? " (oracle match)" : ""}` : "no result"}`);
      }
    }
    const checked = rows.length, total = cert.buggy.results.length + cert.fixed.results.length;
    // how likely a sample of this size catches one false fixed-side entry (a failing run recorded as a pass)
    const catchOne = fx.length ? pickF.length / fx.length : null;
    const verdict = problems.length ? "failed" : "verified";
    const res = { verdict, ok: !problems.length, problems, notes, rows, checked, total, all: !!o.all, catchOneFalseFixedEntry: catchOne != null ? +catchOne.toFixed(4) : null,
      images: { buggy: { sha256: cert.images.buggy.sha256, how: img.buggy.how }, fixed: { sha256: cert.images.fixed.sha256, how: img.fixed.how } }, env, ...base };
    const c = st.claim;
    const text = [
      problems.length ? `FAILED: certificate ${K.shortId(cert.id)} does not hold` : `VERIFIED: certificate ${K.shortId(cert.id)} (${c.level}${c.level === "fixed" ? ", proven" : ", NOT a proven fix"})`,
      ...problems.map((x) => `  - ${x}`),
      `claim: ${c.statement}`,
      `re-ran ${checked} of ${total} seeds${o.all ? " (all)" : " (random sample)"}: ${rows.filter((r) => r.ok).length} identical (status + output hash); images ${img.buggy.how === "rebuilt" || img.fixed.how === "rebuilt" ? "rebuilt from the recorded commits, " : ""}${img.buggy.how === "capsule" || img.fixed.how === "capsule" ? `from the capsules (${["buggy", "fixed"].filter((x) => img[x].how === "capsule").join(", ")}), ` : ""}match their SHA-256`,
      `structure: content hash, seed lists, counts and the Clopper-Pearson claim recomputed: ${st.problems.length ? "MISMATCH" : "ok"}; signature: ${sig.present ? (sig.ok ? `valid (${sig.keyId})${sig.pinned ? ", required signer" : "; the key travels in the certificate, so anyone can sign: --pubkey or --key-id requires a signer"}` : "INVALID") : "none (not needed: the proof is the re-execution)"}`,
      ...(o.all ? [] : catchOne != null ? [`a single false pass among the ${fx.length} fixed-side entries is caught by this sample with probability ${(catchOne * 100).toFixed(0)}% (run again, or --all, to raise it)`] : []),
      ...notes.map((x) => `note: ${x}`),
    ].join("\n");
    if (o.policy) {
      const plan = currentPlan();
      if (!allows(plan, "policy.org")) { const u = policyUpsell(plan); res.policy = { ok: null, evaluated: false, upsell: u }; return { code: res.verdict === "verified" ? 2 : 1, result: res, text: `${text}\npolicy: not evaluated. ${u.text}` }; }
      const pol = applyPolicy(cert, res, JSON.parse(readFileSync(resolve(String(o.policy)), "utf8"))); res.policy = pol;
      return { code: pol.ok ? 0 : 1, result: res, text: `${text}\npolicy ${basename(String(o.policy))}: ${pol.ok ? "PASS" : `FAIL: ${pol.problems.join("; ")}`}` };
    }
    return { code: problems.length ? 1 : 0, result: res, text };
  } finally { if (!o.keep) rmSync(work, { recursive: true, force: true }); }
}
