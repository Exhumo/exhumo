#!/usr/bin/env bash
# build.sh <case-dir|all> [buggy|fixed|both] [out-dir]
# Builds a case's load program against the buggy or fixed release with `exhumo build` (reproducible: -trimpath,
# -buildvcs=false, -ldflags=-buildid=, sorted zero-mtime cpio) and writes <out-dir>/<image>-<variant>.cpio.gz
# (default out-dir: examples/real-bugs/images). With the same Go version and the go.sum files here, the images are
# byte-identical to the published ones (docs/refs.json lists their SHA-256) whatever the checkout path or machine.
# Needs Go (the published images used go1.24.7) and the Go module proxy or a warm module cache.
# EXHUMO overrides the exhumo command (default: exhumo on PATH, else this checkout's bin/exhumo.mjs).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
sel=${1:?case directory (e.g. grpc-go-6854) or all}; variants=${2:-both}; out=${3:-$here/images}
[ "$variants" = both ] && variants="buggy fixed"
if [ -z "${EXHUMO:-}" ]; then
  if command -v exhumo >/dev/null; then EXHUMO=exhumo; else EXHUMO="node $here/../../bin/exhumo.mjs"; fi
fi
mkdir -p "$out"; out=$(cd "$out" && pwd)
while IFS=$'\t' read -r dir img args; do
  [[ -z "$dir" || "$dir" == \#* ]] && continue
  [[ "$sel" != all && "$sel" != "$dir" ]] && continue
  for v in $variants; do
    src="$here/$dir"; [ -f "$src/go.mod.$v" ] || { echo "no $src/go.mod.$v" >&2; exit 2; }
    work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
    cp -r "$src/load" "$work/"; cp "$src/go.mod.$v" "$work/go.mod"; cp "$src/go.sum.$v" "$work/go.sum"
    (cd "$work" && $EXHUMO build ./load --name "$img-$v" -o "$work/out" --quiet >/dev/null)
    cp "$work/out/$img-$v.cpio.gz" "$out/"; rm -rf "$work"; trap - EXIT
    (cd "$out" && sha256sum "$img-$v.cpio.gz")
  done
done < "$here/cases.tsv"
