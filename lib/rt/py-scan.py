# Run by exhumo with the project's Python (python -I py-scan.py): describes the installed distributions of that
# environment as JSON on stdout, so exhumo can rebuild the same environment inside the aarch64 guest.
import json, os, sys, sysconfig
from importlib import metadata

out = {"python": "%d.%d.%d" % sys.version_info[:3], "prefix": sys.prefix, "purelib": sysconfig.get_paths()["purelib"], "dists": []}
seen = set()
for d in metadata.distributions():
    name = (d.metadata["Name"] or "").strip()
    key = name.lower().replace("_", "-")
    if not name or key in seen:
        continue
    seen.add(key)
    base = str(d.locate_file(""))
    files, native = [], False
    for f in d.files or []:
        p = str(f)
        if p.endswith((".pyc",)) or "/__pycache__/" in "/" + p:
            continue
        if p.startswith("..") or os.path.isabs(p):
            continue  # scripts in bin/, data outside site-packages: not needed to import the package
        if p.endswith((".so", ".pyd", ".dylib")):
            native = True
        files.append(p)
    editable = None
    try:
        du = d.read_text("direct_url.json")
        if du:
            j = json.loads(du)
            if j.get("dir_info", {}).get("editable"):
                editable = j.get("url", "")
    except Exception:
        pass
    wheel = d.read_text("WHEEL") or ""
    out["dists"].append({"name": name, "version": d.version, "base": base, "files": files, "native": native,
                         "purelib": "Root-Is-Purelib: true" in wheel, "editable": editable,
                         "top": (d.read_text("top_level.txt") or "").split()})

# Distributions installed only because of this machine's platform or Python version (colorama on Windows, tomli
# before 3.11, ...): every requirement on them is false for the guest (Linux, aarch64, CPython <guest version>) while
# one is true here. They are listed in "hostOnly" and left out of the guest, so the image does not depend on the OS
# the project's environment was made on.
def _markers():
    try:
        from packaging.markers import Marker
        from packaging.requirements import Requirement
    except Exception:
        try:
            from pip._vendor.packaging.markers import Marker  # noqa: F401
            from pip._vendor.packaging.requirements import Requirement
        except Exception:
            return None
    return Requirement

guest = sys.argv[1] if len(sys.argv) > 1 else None
Req = _markers()
out["hostOnly"] = []
out["markers"] = bool(Req and guest)
if Req and guest:
    genv = {"os_name": "posix", "sys_platform": "linux", "platform_system": "Linux", "platform_machine": "aarch64",
            "platform_release": "", "platform_version": "", "implementation_name": "cpython",
            "platform_python_implementation": "CPython", "python_version": guest, "python_full_version": guest + ".0",
            "implementation_version": guest + ".0"}
    edges = {}
    for d in metadata.distributions():
        for r in d.requires or []:
            try:
                q = Req(r)
            except Exception:
                continue
            key = q.name.lower().replace("_", "-").replace(".", "-")
            extras = [""]
            if q.marker is not None and "extra" in str(q.marker):
                import re
                extras = re.findall(r"extra\s*==\s*['\"]([^'\"]+)['\"]", str(q.marker)) or [""]
            def ev(env):
                if q.marker is None:
                    return True
                return any(q.marker.evaluate(dict(env, extra=x)) for x in extras)
            try:
                h, g = ev({}), ev(genv)
            except Exception:
                h, g = True, True
            e = edges.setdefault(key, [False, False])
            e[0] |= h
            e[1] |= g
    for d in out["dists"]:
        k = d["name"].lower().replace("_", "-").replace(".", "-")
        if k in edges and edges[k][0] and not edges[k][1]:
            out["hostOnly"].append(d["name"])
print(json.dumps(out))
