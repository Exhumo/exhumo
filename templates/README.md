# Focused-harness templates

One directory per library: `template.json` (patterns, mechanism family, test name, default match regex,
parameters) and one Go test file per pattern. Use them through `exhumo template <lib> <pattern> -o dir`
(docs/rules.md). Every file is a complete test (package `h`) with the same two helpers: `offset(r)` spreads the
racing call over the window, differently every round, and `watch(what)` turns a hang into a fast `HANG:` failure
with every goroutine's stack. Lines marked `FILL` are where the issue's operation, options and check go.

The templates pass natively on recent releases of their library; for an old commit, adapt the calls the compiler
rejects and keep the window. A template that fails on the fixed version is a harness bug, not a capture.
