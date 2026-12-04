# Bundled gallery images

The npm package carries the two grpc-go #6854 images here (`grpc6854-buggy.cpio.gz`, `grpc6854-fixed.cpio.gz`) so
that `exhumo gallery replay grpc-go-6854` works right after `npm install`, offline. They are not in git:
the release script of the source repository copies them in from a verified build (`examples/real-bugs/build.sh grpc-go-6854`) before
`npm pack`. Their SHA-256 are in `docs/refs.json` and `docs/SHA256SUMS`; `exhumo gallery` checks them before every
replay. They contain the example load program, grpc-go and its dependencies (licenses in `NOTICES-examples.txt`
next to them) and Exhumo's `/init`; no kernel.
