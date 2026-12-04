// smp.mjs: deterministic multi-vCPU runs (opt-in: --smp N or --smp cpus=N,q=2000..20000,nsi=3,nsk=50,eps=0.00005).
//
// Without --smp a guest has one emulated CPU: goroutines interleave only where the kernel preempts them. With --smp the
// SMP build of the same kernel runs N vCPUs, all on one host thread (lib/smp/detsmp.mjs): a virtual-time scheduler
// always runs the vCPU with the lowest virtual time and switches at seeded quanta of Q user instructions, so two
// goroutines really run "at the same time" and interleave at instruction granularity, and the run stays a pure function
// of (image, args, seed, smp parameters). Clock name exhumo-smp-1; the seed and Q are the search dimensions.
// Runs without --smp never load this code (their hashes do not change).

export const SMP_CLOCK = "exhumo-smp-1";
export const SMP_DEFAULTS = { cpus: 2, qmin: 2000, qmax: 20000, nsi: 3, nsk: 50, eps: 0.00005 };
export const SMP_MAX_CPUS = 8;

/** "2" | "cpus=4,q=200..2000,nsi=3" | {cpus,...} | true -> { cpus, qmin, qmax, nsi, nsk, eps } (validated) or null */
export function parseSMP(spec) {
  if (spec === undefined || spec === null || spec === false || spec === "" || spec === "off" || spec === "false" || spec === 0 || spec === "0") return null;
  let o = {};
  if (typeof spec === "object") o = { ...spec };
  else if (spec === true || spec === "true" || spec === "on") o = {};
  else if (/^\d+$/.test(String(spec).trim())) o = { cpus: +spec };
  else {
    for (const part of String(spec).split(",").map((x) => x.trim()).filter(Boolean)) {
      let m = part.match(/^q=(\d+)(?:\.\.|-)(\d+)$/);
      if (m) { o.qmin = +m[1]; o.qmax = +m[2]; continue; }
      m = part.match(/^(cpus|qmin|qmax|nsi|nsk|eps)=([0-9.eE+-]+)$/);
      if (!m) throw new Error(`--smp wants N or cpus=<N>,q=<min>..<max>,nsi=<ns/insn>,nsk=<ns/kernel step>,eps=<ms/clock read> (e.g. --smp 2 or --smp cpus=4,q=200..2000), not "${part}"`);
      o[m[1]] = +m[2];
    }
  }
  const r = { cpus: +(o.cpus ?? SMP_DEFAULTS.cpus), qmin: +(o.qmin ?? SMP_DEFAULTS.qmin), qmax: +(o.qmax ?? SMP_DEFAULTS.qmax), nsi: +(o.nsi ?? SMP_DEFAULTS.nsi), nsk: +(o.nsk ?? SMP_DEFAULTS.nsk), eps: +(o.eps ?? SMP_DEFAULTS.eps) };
  if (!Number.isInteger(r.cpus) || r.cpus < 2 || r.cpus > SMP_MAX_CPUS) throw new Error(`--smp cpus must be an integer in 2..${SMP_MAX_CPUS}, not ${r.cpus}`);
  if (!Number.isInteger(r.qmin) || !Number.isInteger(r.qmax) || r.qmin < 1 || r.qmax < r.qmin) throw new Error(`--smp q must be <min>..<max> user instructions with 1 <= min <= max, not ${r.qmin}..${r.qmax}`);
  for (const k of ["nsi", "nsk", "eps"]) if (!(r[k] >= 0)) throw new Error(`--smp ${k} must be >= 0, not ${r[k]}`);
  return r;
}
export const smpFlag = (s) => {
  const d = SMP_DEFAULTS, f = [`cpus=${s.cpus}`];
  if (s.qmin !== d.qmin || s.qmax !== d.qmax) f.push(`q=${s.qmin}..${s.qmax}`);
  for (const k of ["nsi", "nsk", "eps"]) if (s[k] !== d[k]) f.push(`${k}=${s[k]}`);
  return f.length === 1 ? `--smp ${s.cpus}` : `--smp ${f.join(",")}`;
};
