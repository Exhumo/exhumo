#!/usr/bin/env python3
"""Run action/action.yml locally, step by step, the way the GitHub runner would (no Docker, no act).

  python3 test/action-local.py --workdir <go module> [--input name=value ...] [--event pr --pr 7]

Composite `run:` steps are executed with bash in the given working directory with GITHUB_OUTPUT, GITHUB_PATH,
GITHUB_STEP_SUMMARY, RUNNER_TEMP and github.action_path set like on a runner. `${{ }}` expressions are evaluated
by a small evaluator that covers what action.yml uses (contexts, ==, !=, &&, ||, !, format(), always(), hashFiles()).
`uses:` steps are emulated: setup-node checks the Node.js version on PATH, cache is skipped, upload-artifact copies
the listed paths into <RUNNER_TEMP>/artifact and fails if a required path is missing. `gh` is replaced by a stub
that records the PR comment. Exit code: 0 if every step succeeded, else the failing step's code.
"""
import argparse, glob, json, os, re, shutil, subprocess, sys, tempfile

import yaml

ap = argparse.ArgumentParser()
ap.add_argument("--action", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "action", "action.yml"))
ap.add_argument("--workdir", required=True)
ap.add_argument("--input", action="append", default=[])
ap.add_argument("--pr", default="")
ap.add_argument("--keep", action="store_true")
a = ap.parse_args()
a.workdir = os.path.abspath(a.workdir)

action_path = os.path.dirname(os.path.abspath(a.action))
spec = yaml.safe_load(open(a.action))
inputs = {k: str(v.get("default", "")) for k, v in spec.get("inputs", {}).items()}
for kv in a.input:
    k, v = kv.split("=", 1)
    if k not in inputs:
        sys.exit(f"unknown input {k} (known: {', '.join(inputs)})")
    inputs[k] = v

tmp = tempfile.mkdtemp(prefix="exhumo-action-")
runner_temp = os.path.join(tmp, "runner-temp"); os.makedirs(runner_temp)
files = {n: os.path.join(tmp, n) for n in ("GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY", "GITHUB_ENV")}
for f in files.values():
    open(f, "w").close()
stub = os.path.join(tmp, "stub-bin"); os.makedirs(stub)
with open(os.path.join(stub, "gh"), "w") as f:
    f.write('#!/bin/sh\necho "gh $*" >> "%s/gh-calls.log"\nfor x in "$@"; do [ "$prev" = "--body-file" ] && cp "$x" "%s/pr-comment.md"; prev=$x; done\nexit 0\n' % (tmp, tmp))
os.chmod(os.path.join(stub, "gh"), 0o755)

ctx = {
    "inputs": inputs,
    "steps": {},
    "runner": {"os": "Linux", "temp": runner_temp},
    "github": {"run_id": "1", "run_attempt": "1", "repository": "local/test", "token": "x", "action_path": action_path,
               "event": {"pull_request": {"number": a.pr} if a.pr else {}}},
}

def lookup(path):
    v = ctx
    for p in path.split("."):
        if isinstance(v, dict) and p in v:
            v = v[p]
        else:
            return ""
    return v

TOK = re.compile(r"\s*(?:('(?:[^']|'')*')|(\d+(?:\.\d+)?)|(&&|\|\||==|!=|!|\(|\)|,)|([A-Za-z_][\w.-]*))")

def evaluate(expr):
    toks = []; i = 0
    while i < len(expr):
        m = TOK.match(expr, i)
        if not m or m.end() == i:
            if expr[i:].strip() == "": break
            raise ValueError(f"cannot parse expression: {expr!r} at {expr[i:]!r}")
        i = m.end(); toks.append(m.groups())
    pos = 0
    def peek():
        return toks[pos] if pos < len(toks) else (None, None, None, None)
    def take():
        nonlocal pos; t = toks[pos]; pos += 1; return t
    def primary():
        s, n, op, ident = take()
        if s is not None: return s[1:-1].replace("''", "'")
        if n is not None: return float(n) if "." in n else int(n)
        if op == "!": return not truthy(primary())
        if op == "(":
            v = orx(); take(); return v
        if ident in ("true", "false"): return ident == "true"
        if peek()[2] == "(":
            take(); args = []
            while peek()[2] != ")":
                args.append(orx())
                if peek()[2] == ",": take()
            take()
            if ident == "format": return re.sub(r"\{(\d+)\}", lambda m: str(args[int(m.group(1))]), args[0])
            if ident in ("always", "success"): return True
            if ident == "hashFiles": return "local"
            raise ValueError(f"unknown function {ident}")
        return lookup(ident)
    def cmp():
        v = primary()
        while peek()[2] in ("==", "!="):
            op = take()[2]; w = primary()
            v = (str(v) == str(w)) if op == "==" else (str(v) != str(w))
        return v
    def andx():
        v = cmp()
        while peek()[2] == "&&":
            take(); w = cmp(); v = w if truthy(v) else v
        return v
    def orx():
        v = andx()
        while peek()[2] == "||":
            take(); w = andx(); v = v if truthy(v) else w
        return v
    return orx()

def truthy(v):
    return v not in ("", 0, False, None, "0") if not isinstance(v, str) else v != ""

def interp(s):
    return re.sub(r"\$\{\{(.*?)\}\}", lambda m: str(evaluate(m.group(1))), str(s))

def read_kv(path):
    out = {}
    for line in open(path):
        line = line.rstrip("\n")
        if "=" in line: k, v = line.split("=", 1); out[k] = v
    open(path, "w").close()
    return out

extra_path = []
failed = 0
for n, step in enumerate(spec["runs"]["steps"], 1):
    name = step.get("name") or step.get("uses") or f"step {n}"
    cond = step.get("if")
    if cond is not None and not truthy(evaluate(cond.replace("${{", "").replace("}}", "")) if isinstance(cond, str) else cond):
        print(f"--- [{n}] {name}: skipped (if: {cond})"); continue
    if "uses" in step:
        u = step["uses"]; w = {k: interp(v) for k, v in (step.get("with") or {}).items()}
        if u.startswith("actions/setup-node"):
            v = subprocess.run(["node", "--version"], capture_output=True, text=True, env={**os.environ, "PATH": os.pathsep.join(extra_path + [stub, os.environ["PATH"]])}).stdout.strip()
            ok = int(v.lstrip("v").split(".")[0]) >= int(w.get("node-version", "24"))
            print(f"--- [{n}] {name}: node on PATH is {v} (wanted {w.get('node-version')}) {'ok' if ok else 'TOO OLD'}")
            if not ok: failed = 1; break
        elif u.startswith("actions/cache"):
            print(f"--- [{n}] {name}: cache emulated (skipped)")
        elif u.startswith("actions/upload-artifact"):
            dest = os.path.join(runner_temp, "artifact"); os.makedirs(dest, exist_ok=True); got = 0
            for pat in w["path"].split("\n"):
                pat = pat.strip()
                if not pat: continue
                hits = glob.glob(pat)
                for h in hits:
                    t = os.path.join(dest, os.path.relpath(h, "/").replace(os.sep, "_"))
                    (shutil.copytree if os.path.isdir(h) else shutil.copy)(h, t); got += 1
                print(f"      artifact {pat}: {len(hits)} match(es)")
            print(f"--- [{n}] {name}: {got} path(s) copied to {dest}")
            if not got: failed = 1; break
        else:
            print(f"--- [{n}] {name}: no emulation for {u}"); failed = 1; break
        continue
    script = interp(step["run"])
    env = {**os.environ, **{k: interp(v) for k, v in (step.get("env") or {}).items()}, **files, "RUNNER_TEMP": runner_temp,
           "GITHUB_ACTION_PATH": action_path, "PATH": os.pathsep.join(extra_path + [stub, os.environ["PATH"]])}
    wd = interp(step["working-directory"]) if "working-directory" in step else a.workdir
    wd = os.path.normpath(wd if os.path.isabs(wd) else os.path.join(a.workdir, wd))
    print(f"--- [{n}] {name} (bash, in {wd})", flush=True)
    r = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", script], cwd=wd, env=env)
    outs = read_kv(files["GITHUB_OUTPUT"])
    if step.get("id"): ctx["steps"][step["id"]] = {"outputs": outs}
    for p in open(files["GITHUB_PATH"]).read().split("\n"):
        if p and p not in extra_path: extra_path.insert(0, p)
    open(files["GITHUB_PATH"], "w").close()
    if r.returncode:
        print(f"--- [{n}] {name}: exit {r.returncode}"); failed = r.returncode; break
    if outs: print(f"      outputs: {json.dumps(outs)}")

summary = open(files["GITHUB_STEP_SUMMARY"]).read()
print(f"\n=== job summary ({len(summary)} bytes) ===\n{summary}")
if os.path.exists(os.path.join(tmp, "pr-comment.md")):
    print(f"=== PR comment (gh stub) ===\n{open(os.path.join(tmp, 'pr-comment.md')).read()}")
print(json.dumps({"ok": not failed, "outputs": {k: v["outputs"] for k, v in ctx["steps"].items()}, "tmp": tmp}))
if not a.keep:
    shutil.rmtree(tmp, ignore_errors=True)
sys.exit(failed)
