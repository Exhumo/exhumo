#!/usr/bin/env bash
# Rebuilds assets/init-aarch64 from assets/init.c, freestanding, against the vendored Linux nolibc headers
# (assets/nolibc, from linux v6.12 tools/include/nolibc, "LGPL-2.1 OR MIT"; used here under MIT).
# No libc is linked. The result is byte-identical across machines with the same compiler:
#   aarch64-linux-gnu-gcc (Ubuntu 13.x) -> see assets/init-aarch64.sha256
# Needs: aarch64-linux-gnu-gcc and the aarch64 Linux UAPI headers (Debian/Ubuntu: gcc-aarch64-linux-gnu,
# linux-libc-dev-arm64-cross).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
CC=${CC:-aarch64-linux-gnu-gcc}
out=${1:-$here/init-aarch64}
# second output: the same init with -DEXHUMO_CWD (starts the program in the directory named by /etc/exhumo-cwd)
out2=${2:-$here/init-cwd-aarch64}
for v in plain cwd; do
if [ $v = plain ]; then o=$out; d=; else o=$out2; d=-DEXHUMO_CWD; fi
"$CC" -Os $d -static -nostdlib -nostdinc -fno-asynchronous-unwind-tables -fno-ident -fno-stack-protector \
  -ffile-prefix-map="$here"=. -isystem "$here/nolibc" -isystem /usr/aarch64-linux-gnu/include \
  -isystem "$("$CC" -print-file-name=include)" \
  -Wl,--build-id=none -Wl,-s -o "$o" "$here/init.c"
sha256sum "$o" | sed "s#  .*#  $(basename "$o")#"
done
# third output: /prog of Python/Node.js runtime images (assets/runner.c; lib/rt): reads its argv, environment and working
# directory from /etc/exhumo-{argv,env,cwd} and execs the interpreter
out3=${3:-$here/runner-aarch64}
"$CC" -Os -static -nostdlib -nostdinc -fno-asynchronous-unwind-tables -fno-ident -fno-stack-protector \
  -ffile-prefix-map="$here"=. -isystem "$here/nolibc" -isystem /usr/aarch64-linux-gnu/include \
  -isystem "$("$CC" -print-file-name=include)" \
  -Wl,--build-id=none -Wl,-s -o "$out3" "$here/runner.c"
sha256sum "$out3" | sed "s#  .*#  $(basename "$out3")#"
