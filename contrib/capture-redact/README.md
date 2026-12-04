# capture-redact: privacy tooling for production captures (optional)

Bug archaeology often starts from production evidence: a capture of a service's dependency traffic and its error
log. Before that evidence leaves the customer's machine, secrets and personal data must go, **without breaking the
replay**. This Go module (standard library only, Apache-2.0) does that:

| path | what |
|---|---|
| `capture/` | the capture file format (DCAP1): async writer that drops instead of blocking, reader that tolerates a truncated tail, optional recorded headers, `CreateRedacted(path, hook)` to redact on the writer goroutine before anything reaches disk |
| `redact/` | the rule engine and the format-preserving pseudonymizer (HMAC-SHA256 keyed, injective, collisions re-drawn, a token never equals an original value) |
| `rules/default.json` | rules for headers (Authorization, Cookie, X-API-Key, X-Forwarded-For…), query/form/log parameters, JSON keys, KV key prefixes, URL path prefixes, and detectors (JWT, email, card + Luhn, IBAN + mod-97, API keys, AWS keys, IPv4) |
| `cmd/redact` | offline two-pass redaction of a capture slice and its error log; `-audit` fails closed if any original sensitive value survives; `-stream` runs the single pass the capture hook runs |
| `cmd/leakscan` | regex scan of a capture for known raw values |

Pseudonyms keep the shape of the input: digits stay digits, letters stay letters (case kept), punctuation and length
are kept; emails stay emails, card numbers stay Luhn-valid, IBANs keep valid check digits, JWT claims go through the
same token map (`sub:"u7"` and `user=u7` get the same token). The property that matters for replay is
**consistency**: the same input gets the same token everywhere within one incident, so a replay stub that matches
recorded requests on their content still finds them. In the prototype's experiment, 5 of 5 hard incidents still
reproduced after redaction (43 of 100 seeds vs 40 of 100 on the raw data); dropping fields or random per-occurrence
tokens reproduced 0 of 20.

## Use

```sh
exhumo redact -- -in slice.dcap -out slice.red.dcap -errlog err.log -errout err.red.log -audit
exhumo redact leakscan -- -cap slice.red.dcap 'u[0-9]+@example\.com'
# or directly
cd contrib/capture-redact && go run ./cmd/redact -rules rules/default.json -in ... -out ...
go test ./...
```

`exhumo redact` builds the tool once into `$EXHUMO_HOME/tools/` with the local Go toolchain and passes the default
rules unless you give `-rules`. The key is random per run and discarded unless `-keyfile` is given: then nobody can
map tokens back to the original values. Pseudonymized data is still personal data under GDPR (Art. 4(5)): this
reduces exposure, it does not anonymize.

## Known gaps

- No detectors yet for phone numbers, postal addresses, free-text names or IPv6.
- `json_key_contains` can over-match (e.g. "tokenizer" matches "token").
- A single streaming pass has no look-ahead: every place where an identifier can *first* appear needs a structural
  rule. The offline two-pass mode catches the rest through propagation.
- With a known key and a small value space, pseudonyms can be brute-forced. Keep the key on the customer side, or do
  not store it.
