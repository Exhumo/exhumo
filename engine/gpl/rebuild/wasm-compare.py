# Compare two wasm modules section by section (unkernel bundles): size and SHA-256 of every section,
# the 'producers' section, the kernel banner, and for the code section the number of differing function bodies.
#   python3 -I wasm-compare.py A.wasm B.wasm
import hashlib, re, sys

def leb(b, i):
    r = s = 0
    while True:
        x = b[i]; i += 1; r |= (x & 0x7f) << s; s += 7
        if x < 0x80: return r, i

def sections(path):
    b = open(path, "rb").read()
    assert b[:4] == b"\0asm", path
    out, i = [], 8
    while i < len(b):
        sid = b[i]; i += 1; n, i = leb(b, i); end = i + n
        name = str(sid)
        if sid == 0:
            nl, j = leb(b, i); name = "custom:" + b[i + (j - i):j + nl].decode();
        out.append((name, b[i:end]))
        i = end
    return b, out

def funcs(code):
    n, i = leb(code, 0); fs = []
    for _ in range(n):
        sz, i = leb(code, i); fs.append(code[i:i + sz]); i += sz
    return fs

def banner(b):
    m = re.search(rb"Linux version [ -~]{10,200}", b)
    return m.group(0).decode() if m else "?"

def producers(sec):
    return re.findall(rb"[ -~]{6,}", sec)

a, sa = sections(sys.argv[1]); b, sb = sections(sys.argv[2])
print(f"A {sys.argv[1]}: {len(a)} bytes sha256 {hashlib.sha256(a).hexdigest()}")
print(f"B {sys.argv[2]}: {len(b)} bytes sha256 {hashlib.sha256(b).hexdigest()}")
print(f"banner A: {banner(a)}\nbanner B: {banner(b)}")
da, db = dict(sa), dict(sb)
same = True
for name in list(dict.fromkeys([n for n, _ in sa] + [n for n, _ in sb])):
    x, y = da.get(name), db.get(name)
    ok = x == y
    same &= ok
    fmt = lambda s: "-" if s is None else f"{len(s)} {hashlib.sha256(s).hexdigest()[:16]}"
    print(f"{'same' if ok else 'DIFF'}  {name:34s} A {fmt(x):28s} B {fmt(y)}")
    if not ok and name == "10" and x and y:
        fa, fb = funcs(x), funcs(y)
        nd = sum(1 for p, q in zip(fa, fb) if p != q)
        print(f"      code: {len(fa)} vs {len(fb)} functions, {nd} bodies differ")
    if name == "custom:producers":
        print("      A:", producers(x or b""), "\n      B:", producers(y or b""))
print("ALL SECTIONS IDENTICAL" if same else "SECTIONS DIFFER")
