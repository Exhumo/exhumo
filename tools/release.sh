#!/usr/bin/env bash
# tools/release.sh [--release] <images dir> [out dir]
# Prepares the release artifacts WITHOUT publishing anything (rehearsal by default; --release = the real gate):
#   1. checks every image in <images dir> against docs/SHA256SUMS (the reproducible builds the gallery is about)
#   2. copies the grpc-go #6854 images into gallery/ (shipped in the npm package) with their license notices
#   3. writes <out dir>/NOTICES-examples.txt and adds the release assets to <out dir>/SHA256SUMS (appends: lines of
#      earlier releases are kept; a line for a file of the same name is replaced)
#   4. npm pack -> <out dir>/exhumo-<version>.tgz (its SHA-256 is appended to SHA256SUMS), then the GPL source check
#      of the tarball (tools/check-gpl-source.mjs) and the publication hygiene check (tools/check-hygiene.mjs)
#   --release: the GPL check runs in release mode (engine/gpl/SOURCE-DOWNLOAD.txt must name the corresponding-source
#      archive's sha256 and its https URL, the release asset; docs/licensing.md). Upload that archive to the release.
set -euo pipefail
release=; if [ "${1:-}" = "--release" ]; then release=--release; shift; fi
root=$(cd "$(dirname "$0")/.." && pwd); imgs=$(cd "${1:?images dir (examples/real-bugs/build.sh all)}" && pwd)
out=$(mkdir -p "${2:-$root/dist}" && cd "${2:-$root/dist}" && pwd)
(cd "$imgs" && sha256sum -c "$root/docs/SHA256SUMS")
cp "$imgs/grpc6854-buggy.cpio.gz" "$imgs/grpc6854-fixed.cpio.gz" "$root/gallery/"
python3 "$root/tools/gen-notices.py" "$root/gallery" "$root/gallery/grpc6854-buggy.cpio.gz" "$root/gallery/grpc6854-fixed.cpio.gz" > /dev/null
python3 "$root/tools/gen-notices.py" "$out" "$imgs"/*.cpio.gz > "$out/modules.md"
# the last line is the tarball's name (prepack's own checks print before it)
tgz=$(cd "$root" && npm pack --pack-destination "$out" --silent | tail -n 1)
# the package bundles the engine fork (unkernel.wasm, GPL-2.0): its source notices must ship, and for --release the
# source download notice must name the archive published next to the release (docs/licensing.md).
node "$root/tools/check-gpl-source.mjs" --channel npm $release "$out/$tgz"
node "$root/tools/check-hygiene.mjs" --tarball "$out/$tgz"
# merge: keep existing lines, add/replace the images' and the tarball's
touch "$out/SHA256SUMS"
new=$( (cat "$root/docs/SHA256SUMS"; cd "$out" && sha256sum "$tgz") )
names=$(printf '%s\n' "$new" | awk '{print $2}')
{ awk -v n="$names" 'BEGIN { split(n, a, "\n"); for (i in a) s[a[i]] = 1 } !($2 in s)' "$out/SHA256SUMS"; printf '%s\n' "$new"; } > "$out/SHA256SUMS.new"
mv "$out/SHA256SUMS.new" "$out/SHA256SUMS"
ls -la "$out"
