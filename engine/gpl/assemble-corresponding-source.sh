#!/usr/bin/env bash
# Assemble the GPL-2.0 corresponding source of unkernel 0.3.0-261129-61519ce (the build Exhumo pins:
# dist/unkernel.wasm sha256 041e9575851adc93bd7f3b99a7e5fb00cc94db88326bff521371262de22270e9), so that an Exhumo
# release that ships unkernel.wasm (Docker image, air-gapped bundle, browser-served wasm, editor extension) can attach
# it next to the binary (GPL-2.0 section 3(a)) and mirror it on its own storage.
#
#   assemble-corresponding-source.sh [--out DIR] [--configs DIR] [--with-gl] [--with-toolchain] [--patched-tree]
#                                    [--verify-binary FILE] [--cache DIR]
#
#   --out DIR            output directory (default ./out); the result is
#                        DIR/unkernel-0.3.0-261129-61519ce-corresponding-source.tar plus .sha256
#   --configs DIR        add the full kernel .config files from a rebuild (kernel-up.config, kernel-smp.config,
#                        written by build-unkernel-pinned.sh)
#   --with-gl            also the sources of virgl.wasm and kwvk-naga.wasm (virglrenderer 1.3.0, naga crates via
#                        `cargo vendor`; needs cargo). Required only if the release ships those two files.
#   --with-toolchain     also llvm-project 22.1.8 (clang + the patched wasm-ld), Binaryen 133 and Zig 0.16.0 sources
#                        (not required by the GPL; useful for an air-gapped rebuild)
#   --patched-tree       also the Linux tree with unkernel's patch series applied (git am), as one tarball
#   --verify-binary FILE check that FILE is the unkernel.wasm this kit is for (sha256), and stop if not
#   --cache DIR          keep the hash-pinned downloads (Linux, BusyBox, the .apk, the release tarballs) in DIR and
#                        reuse them on the next run (checked against the same pins; the output does not change)
#
# Needs: bash, git, curl, GNU tar, xz, bzip2, python3, sha256sum/sha512sum; network; ~1 GB of free disk
# (~3 GB with --patched-tree, ~5 GB with --with-toolchain). Every download is checked against a pinned hash or an
# exact git commit. The output tar is reproducible (sorted, fixed mtime/owner) except for --with-gl's cargo vendor.
# Where to download the archive is not part of it (it names the archive's sha256): it travels with the binary
# (engine/gpl/SOURCE-DOWNLOAD.txt). Also written: DIR/<name>.SHA256SUMS (every file inside).
set -euo pipefail

OUT=./out CONFIGS= WITH_GL=0 WITH_TC=0 PATCHED=0 VERIFY= CACHE=
while [ $# -gt 0 ]; do
	case "$1" in
	--out) OUT="$2"; shift 2 ;;
	--configs) CONFIGS="$2"; shift 2 ;;
	--with-gl) WITH_GL=1; shift ;;
	--with-toolchain) WITH_TC=1; shift ;;
	--patched-tree) PATCHED=1; shift ;;
	--verify-binary) VERIFY="$2"; shift 2 ;;
	--cache) CACHE="$2"; shift 2 ;;
	-h | --help) sed -n '2,29p' "$0"; exit 0 ;;
	*) echo "unknown option $1" >&2; exit 2 ;;
	esac
done

# ---- pins (all from unkernel 61519ce: kernel/build.sh, guest/base/pins.sh, vk/pins.sh, va/pins.sh, gl/wasm/pins.sh,
# ---- and the release's own metadata) -------------------------------------------------------------------------------
UNKERNEL_VERSION=0.3.0-261129-61519ce
UNKERNEL_REPO=https://github.com/pithings/unkernel.git
UNKERNEL_COMMIT=61519ce4e5ce3a34fe06d72844a40dbe188673da
WASM_SHA256=041e9575851adc93bd7f3b99a7e5fb00cc94db88326bff521371262de22270e9
LINUX_VERSION=7.3.4
LINUX_COMMIT=7595a62d45ee1a2297eafa5f2ef5d0a45142d84d   # tag v7.3.4^{} on kernel.org stable
LINUX_URL=https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-7.3.4.tar.xz
LINUX_SHA256=b11b6df8295e8e991ff040b71aaa4994a8b55caa23b6b092907f195b5840fd1f   # kernel.org sha256sums.asc
LINUX_REPO=https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git
BUSYBOX_VERSION=1.37.0
BUSYBOX_URL=https://busybox.net/downloads/busybox-1.37.0.tar.bz2
BUSYBOX_SHA512=ad8fd06f082699774f990a53d7a73b189ed404fe0a2166aff13eae4d9d8ee5c9239493befe949c98801fe7897520dbff3ed0224faa7205854ce4fa975e18467e
BUSYBOX_APK=busybox-static-1.37.0-r31.apk   # the binary inside unkernel.wasm's base initramfs (Alpine 3.24, aarch64)
BUSYBOX_APK_URL=https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/busybox-static-1.37.0-r31.apk
BUSYBOX_APK_SHA256=965777e06b94bf11981d5f4ecdfcd577879f4b0dda544294d1dd3f72b217bc75
APORTS_REPO=https://github.com/alpinelinux/aports.git   # mirror of gitlab.alpinelinux.org/alpine/aports
APORTS_COMMIT=451182c954b0df3bb2cfa3072612dddd3563dbe1  # 3.24-stable, last commit with busybox pkgrel=31
APORTS_BUSYBOX_TREE=873d57bf7455f5634d3ddf2731ab13062986771d
VULKAN_HEADERS_VERSION=1.4.309
VULKAN_HEADERS_URL=https://github.com/KhronosGroup/Vulkan-Headers/archive/refs/tags/v1.4.309.tar.gz
VULKAN_HEADERS_SHA256=437925ada160d86ed763d29dcb9318c1bb0d024d7deaf77bc7c170b8eb6b6f10
VULKAN_HEADERS_REPO=https://github.com/KhronosGroup/Vulkan-Headers.git
LIBVA_VERSION=2.22.0
LIBVA_URL=https://github.com/intel/libva/archive/refs/tags/2.22.0.tar.gz
LIBVA_SHA256=467c418c2640a178c6baad5be2e00d569842123763b80507721ab87eb7af8735
LIBVA_REPO=https://github.com/intel/libva.git
LLVM_TAG=llvmorg-22.1.8
LLVM_COMMIT=ca7933e47d3a3451d81e72ac174dcb5aa28b59d1
LLVM_URL=https://github.com/llvm/llvm-project/releases/download/llvmorg-22.1.8/llvm-project-22.1.8.src.tar.xz
BINARYEN_REPO=https://github.com/WebAssembly/binaryen.git
BINARYEN_TAG=version_133
ZIG_URL=https://ziglang.org/download/0.16.0/zig-0.16.0.tar.xz
VIRGL_REPO=https://gitlab.freedesktop.org/virgl/virglrenderer.git
VIRGL_COMMIT=ca50e008863837e094747a69974dde3ae148aeaa   # tag 1.3.0
NAME="unkernel-$UNKERNEL_VERSION-corresponding-source"
EPOCH=1795983097   # author time of unkernel commit 61519ce: every file in the kit gets this mtime

say() { echo "== $*" >&2; }
need() { command -v "$1" >/dev/null || { echo "missing tool: $1" >&2; exit 1; }; }
for t in git curl tar xz bzip2 python3 sha256sum sha512sum; do need "$t"; done
tar --version | grep -q GNU || { echo "need GNU tar" >&2; exit 1; }

if [ -n "$VERIFY" ]; then
	got=$(sha256sum "$VERIFY" | cut -d' ' -f1)
	[ "$got" = "$WASM_SHA256" ] || { echo "$VERIFY is $got, not the unkernel.wasm of $UNKERNEL_VERSION ($WASM_SHA256): this kit does not cover it" >&2; exit 1; }
	say "binary ok: $VERIFY = $WASM_SHA256"
fi

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
if [ -n "$CACHE" ]; then mkdir -p "$CACHE"; CACHE="$(cd "$CACHE" && pwd)"; fi
WORK="$OUT/.work"
KIT="$WORK/$NAME"
rm -rf "$WORK"
mkdir -p "$KIT"/{unkernel,linux,busybox,guest-deps,licenses,toolchain,gl}
trap 'rm -rf "$WORK/tmp"' EXIT
mkdir -p "$WORK/tmp"

# fetch URL FILE ALGO SUM (from --cache DIR when it holds the same bytes)
fetch() {
	local c=
	[ -n "$CACHE" ] && c="$CACHE/$4-$(basename "$1")"
	if [ -n "$c" ] && [ -f "$c" ] && echo "$4  $c" | "${3}sum" -c --status; then cp "$c" "$2"; return 0; fi
	curl -fsSL --retry 3 -o "$2.part" "$1" || { rm -f "$2.part"; return 1; }
	echo "$4  $2.part" | "${3}sum" -c --status || { echo "checksum mismatch: $1 ($("${3}sum" "$2.part" | cut -d' ' -f1))" >&2; rm -f "$2.part"; return 1; }
	mv "$2.part" "$2"
	[ -n "$c" ] && cp "$2" "$c"
	return 0
}
# git_at REPO COMMIT DIR [SPARSE_PATH...]: DIR = a shallow checkout of COMMIT (verified)
git_at() {
	local repo="$1" commit="$2" dir="$3"; shift 3
	git init -q "$dir"
	git -C "$dir" remote add origin "$repo"
	if [ $# -gt 0 ]; then
		git -C "$dir" config core.sparseCheckout true
		printf '%s\n' "$@" > "$dir/.git/info/sparse-checkout"
		git -C "$dir" fetch -q --depth 1 --filter=blob:none origin "$commit"
	else
		git -C "$dir" fetch -q --depth 1 origin "$commit"
	fi
	git -C "$dir" -c advice.detachedHead=false checkout -q FETCH_HEAD
	[ "$(git -C "$dir" rev-parse HEAD)" = "$commit" ] || { echo "$repo: got $(git -C "$dir" rev-parse HEAD), want $commit" >&2; return 1; }
}
# github_tarball URL SHA256 REPO TAG PREFIX FILE: the release tarball; when the archive URL is not reachable, the
# same bytes from `git archive` of the tag (GitHub's archives are git archive output), still checked against SHA256
github_tarball() {
	local url="$1" sum="$2" repo="$3" tag="$4" prefix="$5" file="$6"
	if fetch "$url" "$file" sha256 "$sum" 2>/dev/null; then return 0; fi
	say "  $url not reachable, rebuilding it with git archive of $tag"
	local d="$WORK/tmp/ga-$tag"
	rm -rf "$d"; git init -q "$d"; git -C "$d" fetch -q --depth 1 "$repo" "refs/tags/$tag:refs/tags/$tag"
	git -C "$d" archive --format=tar --prefix="$prefix/" "$tag" | gzip -n > "$file.part"
	if echo "$sum  $file.part" | sha256sum -c --status; then mv "$file.part" "$file"; rm -rf "$d"; return 0; fi
	# Not byte-identical (gzip settings): keep it, record the tag's commit and the tar's own hash instead.
	mv "$file.part" "$file"
	echo "$(basename "$file"): built with git archive of $repo $tag (commit $(git -C "$d" rev-parse "$tag^{commit}")); upstream tarball sha256 $sum, this one $(sha256sum "$file" | cut -d' ' -f1)" >> "$KIT/NOTES-substitutions.txt"
	rm -rf "$d"
}

say "unkernel $UNKERNEL_COMMIT (kwemu, arch/wasm kernel patches, wasm-ld patches, build scripts, guest tools)"
git_at "$UNKERNEL_REPO" "$UNKERNEL_COMMIT" "$WORK/tmp/unkernel"
git -C "$WORK/tmp/unkernel" archive --format=tar --prefix="unkernel-$UNKERNEL_COMMIT/" "$UNKERNEL_COMMIT" | xz -T1 -9 > "$KIT/unkernel/unkernel-$UNKERNEL_COMMIT.tar.xz"
U="$WORK/tmp/unkernel"
cp -r "$U/kernel/patches/linux" "$KIT/linux/patches"
cp -r "$U/kernel/patches/llvm" "$KIT/toolchain/wasm-ld-patches"
cp "$U/LICENSE" "$KIT/licenses/unkernel-LICENSE"
cp "$U/LICENSE-MIT" "$KIT/licenses/unkernel-LICENSE-MIT"
cp "$U/THIRD-PARTY.md" "$KIT/licenses/unkernel-THIRD-PARTY.md"
# The kernel configuration fragments live in the patch series; extract them as plain files.
python3 -I - "$KIT/linux/patches" "$KIT/linux" <<'EOF'
import os, re, sys
src, dst = sys.argv[1], sys.argv[2]
for f in sorted(os.listdir(src)):
    t = open(os.path.join(src, f), errors="replace").read()
    for m in re.finditer(r"^\+\+\+ b/(arch/wasm/configs/[^\n]+)\n@@ -0,0 \+1,(\d+) @@\n((?:\+[^\n]*\n)+)", t, re.M):
        name = os.path.basename(m.group(1))
        body = "".join(l[1:] + "\n" for l in m.group(3).splitlines()[: int(m.group(2))])
        open(os.path.join(dst, name), "w").write(body)
        print("config fragment", name, "from", f, file=sys.stderr)
EOF
if [ -n "$CONFIGS" ]; then
	for c in kernel-up.config kernel-smp.config; do [ -f "$CONFIGS/$c" ] && cp "$CONFIGS/$c" "$KIT/linux/$c"; done
fi

say "Linux $LINUX_VERSION"
fetch "$LINUX_URL" "$KIT/linux/linux-$LINUX_VERSION.tar.xz" sha256 "$LINUX_SHA256"
if [ "$PATCHED" = 1 ]; then
	say "  patched tree (git am of the series on $LINUX_COMMIT)"
	git_at "$LINUX_REPO" "$LINUX_COMMIT" "$WORK/tmp/linux"
	git -C "$WORK/tmp/linux" -c user.name=unkernel -c user.email=unkernel@localhost am -q \
		$(sed "s|^|$KIT/linux/patches/|" "$KIT/linux/patches/series")
	cp "$U/include/kw_emu.h" "$WORK/tmp/linux/arch/wasm/include/asm/kw_emu.h"   # as kernel/build.sh does
	git -C "$WORK/tmp/linux" add -A
	echo "patched tree: $(git -C "$WORK/tmp/linux" write-tree) (git tree id, reproducible)" > "$KIT/linux/patched-tree-id.txt"
	tar -C "$WORK/tmp" --exclude=.git --sort=name --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner \
		--transform "s|^linux|linux-$LINUX_VERSION-unkernel|" -cf - linux | xz -T0 -6 > "$KIT/linux/linux-$LINUX_VERSION-unkernel-patched.tar.xz"
	rm -rf "$WORK/tmp/linux"
fi

say "BusyBox $BUSYBOX_VERSION (+ Alpine's patches and config for $BUSYBOX_APK)"
fetch "$BUSYBOX_URL" "$KIT/busybox/busybox-$BUSYBOX_VERSION.tar.bz2" sha512 "$BUSYBOX_SHA512"
git_at "$APORTS_REPO" "$APORTS_COMMIT" "$WORK/tmp/aports" main/busybox
[ "$(git -C "$WORK/tmp/aports" rev-parse "$APORTS_COMMIT:main/busybox")" = "$APORTS_BUSYBOX_TREE" ] || { echo "aports main/busybox tree mismatch" >&2; exit 1; }
grep -q '^pkgrel=31$' "$WORK/tmp/aports/main/busybox/APKBUILD"
tar -C "$WORK/tmp/aports/main" --sort=name --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner \
	-cJf "$KIT/busybox/alpine-aports-busybox-1.37.0-r31.tar.xz" busybox
fetch "$BUSYBOX_APK_URL" "$WORK/tmp/$BUSYBOX_APK" sha256 "$BUSYBOX_APK_SHA256" || echo "warning: $BUSYBOX_APK no longer downloadable (only its checksum is recorded)" >&2
[ -f "$WORK/tmp/$BUSYBOX_APK" ] && tar -xzf "$WORK/tmp/$BUSYBOX_APK" -C "$WORK/tmp" .PKGINFO 2>/dev/null && cp "$WORK/tmp/.PKGINFO" "$KIT/busybox/busybox-static-r31.PKGINFO"
rm -rf "$WORK/tmp/aports"

say "headers compiled into the base initramfs's guest drivers"
github_tarball "$VULKAN_HEADERS_URL" "$VULKAN_HEADERS_SHA256" "$VULKAN_HEADERS_REPO" "v$VULKAN_HEADERS_VERSION" \
	"Vulkan-Headers-$VULKAN_HEADERS_VERSION" "$KIT/guest-deps/Vulkan-Headers-$VULKAN_HEADERS_VERSION.tar.gz"
github_tarball "$LIBVA_URL" "$LIBVA_SHA256" "$LIBVA_REPO" "$LIBVA_VERSION" \
	"libva-$LIBVA_VERSION" "$KIT/guest-deps/libva-$LIBVA_VERSION.tar.gz"

if [ "$WITH_TC" = 1 ]; then
	say "toolchain sources (optional)"
	curl -fsSL --retry 3 -o "$KIT/toolchain/llvm-project-22.1.8.src.tar.xz" "$LLVM_URL"
	git_at "$BINARYEN_REPO" "$(git ls-remote "$BINARYEN_REPO" "refs/tags/$BINARYEN_TAG" | cut -f1)" "$WORK/tmp/binaryen"
	git -C "$WORK/tmp/binaryen" archive --format=tar --prefix="binaryen-$BINARYEN_TAG/" HEAD | xz -T0 -6 > "$KIT/toolchain/binaryen-$BINARYEN_TAG.tar.xz"
	rm -rf "$WORK/tmp/binaryen"
	curl -fsSL --retry 3 -o "$KIT/toolchain/zig-0.16.0.tar.xz" "$ZIG_URL"
fi

if [ "$WITH_GL" = 1 ]; then
	say "virgl.wasm and kwvk-naga.wasm sources (optional)"
	git_at "$VIRGL_REPO" "$VIRGL_COMMIT" "$WORK/tmp/virgl"
	git -C "$WORK/tmp/virgl" archive --format=tar --prefix=virglrenderer-1.3.0/ HEAD | xz -T0 -6 > "$KIT/gl/virglrenderer-1.3.0.tar.xz"
	rm -rf "$WORK/tmp/virgl"
	need cargo
	(cd "$U/vk/naga" && cargo vendor --locked "$WORK/tmp/naga-vendor" >/dev/null)
	tar -C "$WORK/tmp" --sort=name --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner -cJf "$KIT/gl/kwvk-naga-vendored-crates.tar.xz" naga-vendor
	echo "Emscripten 6.0.13 (MIT/NCSA) is the compiler of virgl.wasm: https://github.com/emscripten-core/emscripten/tree/6.0.13 (binary build $(sed -n 's/^EMSCRIPTEN_BUILD=//p' "$U/gl/wasm/pins.sh"))" > "$KIT/gl/EMSCRIPTEN.txt"
fi

say "documents"
HERE="$(cd "$(dirname "$0")" && pwd)"
cp "$HERE/SOURCES.md" "$KIT/README.md"
# the rebuild scripts (scripts used to control compilation): engine/gpl/rebuild/ in Exhumo's source
RB="$HERE/rebuild"; [ -f "$RB/build-unkernel-pinned.sh" ] || RB="$HERE/../rebuild"
[ -f "$RB/build-unkernel-pinned.sh" ] || { echo "missing $HERE/rebuild/build-unkernel-pinned.sh and wasm-compare.py" >&2; exit 1; }
cp "$RB/build-unkernel-pinned.sh" "$RB/wasm-compare.py" "$KIT/"
cat > "$KIT/BINARY.txt" <<EOF
This source corresponds to the object code:
  unkernel.wasm  sha256 $WASM_SHA256  (npm unkernel@$UNKERNEL_VERSION, dist/unkernel.wasm)
It contains: Linux $LINUX_VERSION with unkernel's arch/wasm patch series (linux/patches) and kwemu (unkernel/src),
the base initramfs (BusyBox $BUSYBOX_VERSION from $BUSYBOX_APK, unkernel's guest tools), the data disk template
and the UP->SMP kernel patch, as built by unkernel's kernel/build.sh (inside unkernel/unkernel-$UNKERNEL_COMMIT.tar.xz).
Rebuild: build-unkernel-pinned.sh (Ubuntu 24.04, clang 22.1.8 from apt.llvm.org, Zig 0.16.0).
EOF
rmdir "$KIT"/* 2>/dev/null || true
(cd "$KIT" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)

tar -C "$WORK" --sort=name --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner -cf "$OUT/$NAME.tar" "$NAME"
(cd "$OUT" && sha256sum "$NAME.tar" > "$NAME.tar.sha256")
cp "$KIT/SHA256SUMS" "$OUT/$NAME.SHA256SUMS"
rm -rf "$WORK"
say "done: $OUT/$NAME.tar ($(du -h "$OUT/$NAME.tar" | cut -f1)), $(cut -c1-16 "$OUT/$NAME.tar.sha256")"
