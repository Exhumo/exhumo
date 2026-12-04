#!/usr/bin/env bash
# Rebuild unkernel.wasm of unkernel 0.3.0-261129-61519ce from source and compare it with the npm release.
# Runs as root in a throwaway Ubuntu 24.04 (noble) environment: a container or a WSL distro.
# It reproduces the upstream release job (.github/workflows/release.yml at 61519ce): the same clang build
# (apt.llvm.org 22.1.8, the version the release's wasm 'producers' section names), Zig 0.16.0, the same
# checkout path as the GitHub runner, -Dcpu=baseline for kwemu, KW_RELEASE=1, KW_SMP=1.
#
#   OUT=/path/to/results bash build-unkernel-pinned.sh
#
# Needs network (apt.llvm.org, ubuntu archive, ziglang.org, nodejs.org, github.com, git.kernel.org,
# dl-cdn.alpinelinux.org, registry.npmjs.org), about 12 GB of disk and 4+ GB of RAM.
set -euo pipefail
OUT="${OUT:-/out}"
mkdir -p "$OUT"
exec > >(tee -a "$OUT/build.log") 2>&1
T0=$(date +%s)
stamp() { echo "== [$(( $(date +%s) - T0 ))s] $*"; }

UNKERNEL_COMMIT=61519ce4e5ce3a34fe06d72844a40dbe188673da
UNKERNEL_VERSION=0.3.0-261129-61519ce
PINNED_WASM_SHA256=041e9575851adc93bd7f3b99a7e5fb00cc94db88326bff521371262de22270e9
CLANG_DEB_VERSION='1:22.1.8~++20260714014902+ca7933e47d3a-1~exp1~20260714135019.80'
ZIG_VERSION=0.16.0
NODE_VERSION=v24.23.0
# The GitHub runner's checkout path: the same path removes one variable (debug info, __FILE__).
SRC=/home/runner/work/unkernel/unkernel

case "$(uname -m)" in
x86_64) ZIG_ARCH=x86_64; ZIG_SHA=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00
	NODE_ARCH=x64; NODE_SHA=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369 ;;
aarch64 | arm64) ZIG_ARCH=aarch64; ZIG_SHA=ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17
	NODE_ARCH=arm64; NODE_SHA=2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b ;;
*) echo "unsupported host $(uname -m)"; exit 2 ;;
esac

stamp "host: $(uname -a), $(nproc) CPUs, $(free -g | awk '/Mem:/{print $2}') GB RAM, $(df -h / | awk 'NR==2{print $4}') free"
export DEBIAN_FRONTEND=noninteractive
stamp "apt: host tools"
apt-get update -q
apt-get install -y -q --no-install-recommends ca-certificates curl gnupg git xz-utils python3 make gcc g++ \
	flex bison bc m4 cmake ninja-build e2fsprogs patch meson pkg-config perl cpio file libelf-dev libssl-dev
stamp "apt: clang 22 from apt.llvm.org, exact build $CLANG_DEB_VERSION"
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://apt.llvm.org/llvm-snapshot.gpg.key > /etc/apt/keyrings/apt.llvm.org.asc
echo "deb [signed-by=/etc/apt/keyrings/apt.llvm.org.asc] http://apt.llvm.org/noble/ llvm-toolchain-noble-22 main" \
	> /etc/apt/sources.list.d/llvm-22.list
apt-get update -q
if ! apt-get install -y -q --no-install-recommends "clang-22=$CLANG_DEB_VERSION" "lld-22=$CLANG_DEB_VERSION" \
	"llvm-22=$CLANG_DEB_VERSION" "libclang-cpp22=$CLANG_DEB_VERSION" "libllvm22=$CLANG_DEB_VERSION" \
	"libclang-common-22-dev=$CLANG_DEB_VERSION" "libclang1-22=$CLANG_DEB_VERSION" "llvm-22-runtime=$CLANG_DEB_VERSION" \
	"llvm-22-linker-tools=$CLANG_DEB_VERSION"; then
	echo "RESULT: the exact clang build is no longer on apt.llvm.org; installing the current clang-22 instead" \
		"(the wasm will then probably differ in bytes)"
	apt-get install -y -q --no-install-recommends clang-22 lld-22 llvm-22
fi
export PATH="/usr/lib/llvm-22/bin:$PATH"
clang --version | head -1 | tee "$OUT/clang-version.txt"

stamp "zig $ZIG_VERSION, node $NODE_VERSION"
mkdir -p /opt/dl
curl -fsSL -o /opt/dl/zig.tar.xz "https://ziglang.org/download/$ZIG_VERSION/zig-$ZIG_ARCH-linux-$ZIG_VERSION.tar.xz"
echo "$ZIG_SHA  /opt/dl/zig.tar.xz" | sha256sum -c
tar -xJf /opt/dl/zig.tar.xz -C /opt && ln -sfn "/opt/zig-$ZIG_ARCH-linux-$ZIG_VERSION" /opt/zig
curl -fsSL -o /opt/dl/node.tar.xz "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
echo "$NODE_SHA  /opt/dl/node.tar.xz" | sha256sum -c
tar -xJf /opt/dl/node.tar.xz -C /opt && ln -sfn "/opt/node-$NODE_VERSION-linux-$NODE_ARCH" /opt/node
rm -rf /opt/dl
export PATH="/opt/zig:/opt/node/bin:$PATH"
zig version; node --version

stamp "unkernel source at $UNKERNEL_COMMIT -> $SRC"
if [ ! -e "$SRC/.git" ]; then
	mkdir -p "$SRC"
	git -C "$SRC" init -q
	git -C "$SRC" remote add origin https://github.com/pithings/unkernel.git
	git -C "$SRC" fetch -q --depth 1 origin "$UNKERNEL_COMMIT"
	git -C "$SRC" -c advice.detachedHead=false checkout -q FETCH_HEAD
fi
[ "$(git -C "$SRC" rev-parse HEAD)" = "$UNKERNEL_COMMIT" ] || { echo "wrong unkernel commit"; exit 1; }
cd "$SRC"
export KW_RELEASE=1 JOBS="${JOBS:-$(nproc)}"

stamp "kernel/build.sh toolchain (patched wasm-ld, LLVM 22.1.8)"
# The kernel banner embeds wasm-ld's version, which names the git commit of the patched LLVM tree. build.sh makes
# that commit with `git am`, so its hash depends on the committer time of the upstream runner's (cached) toolchain
# build: 7e959b5dadcf... in the release. FORCE_LLD_REV=1 (default) configures LLVM with that revision forced, the
# only input of the release that is not in the source; FORCE_LLD_REV=0 builds exactly as build.sh does.
LLD_REV=7e959b5dadcfdde3162f33655eb8ee05d0817873
if [ "${FORCE_LLD_REV:-1}" = 1 ] && [ ! -f vendor/build/lld22/build.ninja ]; then
	(
		set -euo pipefail
		. kernel/tools/env.sh
		LLVM_TAG=llvmorg-22.1.8 LLVM_COMMIT=ca7933e47d3a3451d81e72ac174dcb5aa28b59d1
		src="$vendor/src/llvm22" out="$vendor/build/lld22"
		mkdir -p "$vendor/src"
		git -c advice.detachedHead=false clone --depth 1 --branch "$LLVM_TAG" --filter=blob:none --sparse \
			https://github.com/llvm/llvm-project.git "$src.tmp"
		git -C "$src.tmp" sparse-checkout set llvm lld cmake third-party libunwind/include
		[ "$(git -C "$src.tmp" rev-parse HEAD)" = "$LLVM_COMMIT" ]
		mv "$src.tmp" "$src"
		git -C "$src" -c user.name=unkernel -c user.email=unkernel@localhost am "$root"/kernel/patches/llvm/*.patch
		echo "patched LLVM tree: $(git -C "$src" rev-parse HEAD) (release: $LLD_REV), tree $(git -C "$src" rev-parse 'HEAD^{tree}')"
		cmake -G Ninja -S "$src/llvm" -B "$out" -DCMAKE_BUILD_TYPE=Release \
			-DLLVM_ENABLE_PROJECTS=lld -DLLVM_TARGETS_TO_BUILD=WebAssembly \
			-DLLVM_ENABLE_ASSERTIONS=ON -DCMAKE_C_COMPILER="$(real_bin clang)" -DCMAKE_CXX_COMPILER="$(real_bin clang++)" \
			-DLLVM_USE_LINKER=lld -DLLVM_INCLUDE_TESTS=OFF -DLLVM_INCLUDE_BENCHMARKS=OFF \
			-DLLVM_INCLUDE_EXAMPLES=OFF -DLLVM_ENABLE_ZSTD=OFF -DLLVM_ENABLE_LIBXML2=OFF \
			-DLLVM_FORCE_VC_REVISION="$LLD_REV" -DLLVM_FORCE_VC_REPOSITORY=https://github.com/llvm/llvm-project.git
	)
fi
kernel/build.sh toolchain
vendor/toolchain/bin/wasm-ld --version | tee "$OUT/wasm-ld-version.txt"

stamp "kwemu (zig build, -Dcpu=baseline as in the release job)"
zig build -Dkwemu-jit=true -Dcpu=baseline
zig build -Dkwemu-jit=true -Dkwemu-atomics=true -Dcpu=baseline --prefix vendor/build/kwemu-smp

stamp "kernels (UP, SMP)"
export KWEMU="$SRC/zig-out/lib/libkwemu.a" KWEMU_SMP="$SRC/vendor/build/kwemu-smp/lib/libkwemu.a"
kernel/build.sh kernel
kernel/build.sh smp

stamp "data disk template and base bundle (KW_SMP=1)"
KW_SMP=1 kernel/build.sh datadisk
KW_SMP=1 kernel/build.sh base

stamp "the pinned release from npm"
mkdir -p /opt/pinned
curl -fsSL -o /opt/pinned/unkernel.tgz "https://registry.npmjs.org/unkernel/-/unkernel-$UNKERNEL_VERSION.tgz"
tar -xzf /opt/pinned/unkernel.tgz -C /opt/pinned package/dist/unkernel.wasm
PINNED=/opt/pinned/package/dist/unkernel.wasm
echo "$PINNED_WASM_SHA256  $PINNED" | sha256sum -c

stamp "results"
B=vendor/build/bundle/unkernel.wasm
cp "$B" "$OUT/unkernel-rebuilt.wasm"
cp vendor/build/kernel/.config "$OUT/kernel-up.config"
cp vendor/build/kernel-smp/.config "$OUT/kernel-smp.config"
git -C vendor/src/linux-wasm-kernel log --format='%H %s' -1 > "$OUT/kernel-tree-head.txt"
git -C vendor/src/linux-wasm-kernel rev-parse 'HEAD^{tree}' >> "$OUT/kernel-tree-head.txt"
{
	echo "rebuilt  $(sha256sum "$B" | cut -d' ' -f1)  $(stat -c %s "$B") bytes"
	echo "pinned   $(sha256sum "$PINNED" | cut -d' ' -f1)  $(stat -c %s "$PINNED") bytes"
	sha256sum vendor/build/kernel/vmlinux vendor/build/kernel/vmlinux32.wasm vendor/build/kernel-smp/vmlinux32.wasm \
		vendor/build/initramfs/base.cpio vendor/build/disk/kwdata.kwsparse.gz zig-out/lib/libkwemu.a vendor/toolchain/bin/wasm-ld
} | tee "$OUT/sha256.txt"
python3 -I "$(dirname "$(readlink -f "$0")")/wasm-compare.py" "$PINNED" "$B" | tee "$OUT/compare.txt"
if cmp -s "$PINNED" "$B"; then
	echo "RESULT: BYTE-IDENTICAL to the npm release ($PINNED_WASM_SHA256)" | tee "$OUT/RESULT.txt"
else
	echo "RESULT: DIFFERENT from the npm release (see compare.txt)" | tee "$OUT/RESULT.txt"
fi
stamp "done"
