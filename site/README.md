# Crash Atlas search site

`exhumo atlas build-site -o <dir>` writes a fully static, client-side site: `index.html` (the search page: engine
and compact index inline; `Content-Security-Policy: connect-src 'none'`, so a pasted trace cannot leave the browser),
`atlas-index.json`, one page per public family in English (`families/`) and French (`fr/familles/`), list pages,
`sitemap.xml` and `robots.txt`. `--base-url` adds canonical and hreflang links.

Embargo: the index is built from `atlas/public` with `visibility === "public"` only; then every output file is scanned
for the identifying strings of the team atlas (`--check-leaks`, default `$EXHUMO_HOME/atlas-team`). Any hit fails the
build and removes the output (fail closed).

Files: `bundle.mjs` (engine -> one browser script), `app.js` (page UI), `page.css`, `examples.json` (excerpts of public
issues, home directories scrubbed), `metrics.json` (held-out numbers shown on the page).

## How the numbers were measured

Held-out set: 1,277 traces that people pasted into public GitHub issues (23 Go repositories; saved search results),
not derived from the family signatures. Label: an issue is a family only if it is that family's own issue (13);
everything else is "not a known family" (1,264, of which 55 near-misses: same library and same crash type as a family).
Thresholds were tuned on the derived atlas eval and on half of the negatives (split by hash); the other half was
scored once. Strict: precision 0.929 (13/14), recall 1.00 (13/13), no wrong family. After reviewing the one extra hit
(fasthttp #1504 is the double `perIPConn.Close` of fasthttp #1987) and one more duplicate (caddy #6643 = quic-go #4705,
a partial paste, answered "related"): precision 1.00 (14/14), recall 0.93 (14/15). The previous `atlas lookup` on the
same set: precision 0.59, recall 0.77. n is small on the positive side: the 95% interval of recall is 0.77-1.00.
