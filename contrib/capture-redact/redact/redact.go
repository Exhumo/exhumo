// Package redact is the privacy-by-design layer of the capture: it rewrites capture records (and error-log
// lines) so that secrets and personal data never reach the incident file, while keeping the replay working.
//
// Three actions:
//
//	drop    remove the value (header removed, query parameter removed, JSON value -> null)
//	mask    constant placeholder ("REDACTED"; digits -> zeros for JSON numbers). Not injective: every user
//	        becomes the same user, so replay logic that keys on the value may change.
//	pseudo  format-preserving pseudonym. Same input -> same token within one key (one incident / one capture
//	        file), distinct inputs -> distinct tokens (injective, collisions are re-drawn), and the token has
//	        the shape of the input: digits stay digits, letters stay letters (case kept), punctuation and
//	        length are kept; emails stay emails, card numbers stay Luhn-valid, IBANs keep a valid mod-97
//	        check, JWTs stay three base64url segments with their claims pseudonymized the same way.
//	        Because "u7" is "k3" everywhere (query string, KV key, JWT sub, log line), a replay stub that
//	        matches recorded requests on their content still finds them.
//
// Where it looks (structure-aware, then text patterns):
//   - headers (Rec.Hdr):     per-header action; Authorization keeps its scheme, Cookie keeps cookie names
//   - query / form params:   per-parameter action, by name
//   - JSON bodies:           per-key action (exact key, or key containing a fragment such as "token"),
//     rewritten in place so formatting and key order are byte-identical except for the values
//   - KV commands:           per key-prefix action ("session:" -> the rest of the key)
//   - everything else:       regex detectors (email, card+Luhn, IBAN+mod97, JWT, API keys) and
//     "propagation": once a value is known to be sensitive, every other occurrence of it (at word
//     boundaries) gets the same token, wherever it is.
//
// The key is random per run unless given; without the key the tokens cannot be linked back to the input.
// Pseudonymized data is still personal data under GDPR (Art. 4(5)): this reduces exposure, it does not anonymize.
package redact

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"exhumo/capture-redact/capture"
)

type Action string

const (
	Keep   Action = ""
	Drop   Action = "drop"
	Mask   Action = "mask"
	Pseudo Action = "pseudo"
)

type Pattern struct {
	Name   string `json:"name"`
	Regex  string `json:"regex"`
	Format string `json:"format"` // email | card | iban | jwt | chars
	Action Action `json:"action"`
	re     *regexp.Regexp
}

type KVRule struct {
	Prefix string `json:"prefix"`
	Action Action `json:"action"`
}

type Rules struct {
	Headers         map[string]Action `json:"headers"`           // lower-case header name
	Params          map[string]Action `json:"params"`            // query/form/log key=value names
	JSONKeys        map[string]Action `json:"json_keys"`         // exact key (lower-case)
	JSONKeyContains map[string]Action `json:"json_key_contains"` // key contains fragment (lower-case, _ and - removed)
	KV              []KVRule          `json:"kv"`
	Paths           []KVRule          `json:"paths"` // URL path prefix -> action for the next path segment ("/price/" -> i3)
	Patterns        []Pattern         `json:"patterns"`
	Propagate       bool              `json:"propagate"`
	PropagateMinLen int               `json:"propagate_min_len"`
}

func LoadRules(path string) (*Rules, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var r Rules
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, fmt.Errorf("%s: %v", path, err)
	}
	return &r, r.compile()
}

func (r *Rules) compile() error {
	for i := range r.Patterns {
		re, err := regexp.Compile(r.Patterns[i].Regex)
		if err != nil {
			return fmt.Errorf("pattern %s: %v", r.Patterns[i].Name, err)
		}
		r.Patterns[i].re = re
	}
	if r.PropagateMinLen == 0 {
		r.PropagateMinLen = 2
	}
	return nil
}

// Stats counts what was rewritten, per rule.
type Stats map[string]int

type Redactor struct {
	R *Rules
	// Mode overrides every rule's pseudo action, for experiments: "" (rules as written), "mask", "drop",
	// "random" (a fresh random token on every occurrence: format-preserving but NOT consistent).
	Mode    string
	P       *Pseudonymizer
	Stats   Stats
	complex []string // propagation: known sensitive values that contain punctuation
	nlit    int
	seen    map[string]bool // every original value that a rule rewrote (any action): propagation + leak audit
}

func New(r *Rules, key []byte) *Redactor {
	if key == nil {
		key = make([]byte, 32)
		rand.Read(key)
	}
	return &Redactor{R: r, P: NewPseudonymizer(key), Stats: Stats{}, seen: map[string]bool{}}
}

func (x *Redactor) act(a Action) Action {
	if a == Pseudo && (x.Mode == "mask" || x.Mode == "drop") {
		return Action(x.Mode)
	}
	return a
}

// ---------------------------------------------------------------- tokens

// token returns the replacement of a sensitive string value for the given action and format.
func (x *Redactor) token(v, format string, a Action, rule string) (string, bool) {
	a = x.act(a)
	if a != Keep && v != "" {
		x.seen[v] = true
	}
	switch a {
	case Keep:
		return v, false
	case Drop:
		x.Stats[rule]++
		return "", true
	case Mask:
		x.Stats[rule]++
		return "REDACTED", true
	}
	x.Stats[rule]++
	if format == "" {
		format = x.sniff(v)
	}
	if format == "jwt" {
		return x.jwt(v, rule), true
	}
	if x.Mode == "random" {
		return x.P.Random(v, format), true
	}
	return x.P.Token(v, format), true
}

// jwt keeps the header, pseudonymizes every string claim through the same token map (so "sub":"u7" becomes
// the same token as user=u7 elsewhere; alg/typ/iss kept; numbers such as exp/iat kept: they carry timing),
// and replaces the signature with a class-preserving token. The result is three base64url segments again.
func (x *Redactor) jwt(v, rule string) string {
	parts := strings.Split(v, ".")
	pl, err := base64.RawURLEncoding.DecodeString(parts[1])
	var m map[string]any
	if err == nil && json.Unmarshal(pl, &m) == nil {
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if sv, ok := m[k].(string); ok && k != "alg" && k != "typ" && k != "iss" {
				m[k], _ = x.token(sv, "", Pseudo, rule+"/claim")
			}
		}
		b, _ := json.Marshal(m)
		parts[1] = base64.RawURLEncoding.EncodeToString(b)
	} else {
		parts[1] = x.P.Token(parts[1], "chars")
	}
	parts[2] = x.P.Token(parts[2], "chars")
	return strings.Join(parts, ".")
}

// sniff picks the format-preserving formatter for a whole value: a rule pattern that matches all of it,
// else the built-in detectors, else class-preserving characters.
func (x *Redactor) sniff(v string) string {
	for _, p := range x.R.Patterns {
		if m := p.re.FindStringIndex(v); m != nil && m[0] == 0 && m[1] == len(v) && p.Format != "" {
			if p.Format == "card" && !luhnOK(v) || p.Format == "iban" && !ibanOK(v) {
				continue
			}
			return p.Format
		}
	}
	return sniff(v)
}

func sniff(v string) string {
	switch {
	case reIPv4.FindString(v) == v && v != "":
		return "ipv4"
	case reJWT.MatchString(v) && reJWT.FindString(v) == v:
		return "jwt"
	case reEmail.FindString(v) == v && v != "":
		return "email"
	case reCard.FindString(v) == v && luhnOK(v):
		return "card"
	case reIBAN.FindString(v) == v && ibanOK(v):
		return "iban"
	}
	return "chars"
}

var (
	reEmail = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+`)
	reJWT   = regexp.MustCompile(`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*`)
	reCard  = regexp.MustCompile(`\b(?:\d[ -]?){12,18}\d\b`)
	reIBAN  = regexp.MustCompile(`\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b`)
	reIPv4  = regexp.MustCompile(`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`)
)

// ---------------------------------------------------------------- text scanning (patterns + propagation)

type span struct {
	a, b   int
	format string
	act    Action
	rule   string
}

// Text rewrites free text: pattern detectors and propagation of known sensitive values.
func (x *Redactor) Text(s string) string {
	if s == "" {
		return s
	}
	var sp []span
	for _, p := range x.R.Patterns {
		for _, m := range p.re.FindAllStringIndex(s, -1) {
			v := s[m[0]:m[1]]
			if p.Format == "card" && !luhnOK(v) || p.Format == "iban" && !ibanOK(v) {
				continue
			}
			sp = append(sp, span{m[0], m[1], p.Format, p.Action, "pattern:" + p.Name})
		}
	}
	if x.R.Propagate && len(x.seen) > 0 {
		// word-shaped values: one O(n) scan over word tokens with a map lookup
		for i := 0; i < len(s); {
			if !isWord(s[i]) {
				i++
				continue
			}
			j := i
			for j < len(s) && isWord(s[j]) {
				j++
			}
			if j-i >= x.R.PropagateMinLen && x.seen[s[i:j]] {
				sp = append(sp, span{i, j, "", Pseudo, "propagated"})
			}
			i = j
		}
		// values with punctuation (emails, cards with spaces, ...): substring search at word boundaries
		for _, v := range x.complex {
			for i := 0; ; {
				k := strings.Index(s[i:], v)
				if k < 0 {
					break
				}
				a, b := i+k, i+k+len(v)
				if (a == 0 || !isWord(s[a-1])) && (b == len(s) || !isWord(s[b])) {
					sp = append(sp, span{a, b, "", Pseudo, "propagated"})
				}
				i = a + 1
			}
		}
	}
	if len(sp) == 0 {
		return s
	}
	sort.Slice(sp, func(i, j int) bool {
		if sp[i].a != sp[j].a {
			return sp[i].a < sp[j].a
		}
		return sp[i].b-sp[i].a > sp[j].b-sp[j].a
	})
	var out strings.Builder
	last := 0
	for _, z := range sp {
		if z.a < last {
			continue // overlapped by an earlier, longer match
		}
		out.WriteString(s[last:z.a])
		t, _ := x.token(s[z.a:z.b], z.format, z.act, z.rule)
		out.WriteString(t)
		last = z.b
	}
	out.WriteString(s[last:])
	return out.String()
}

func isWord(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// refreshLiterals updates the list of punctuated sensitive values used by propagation.
func (x *Redactor) refreshLiterals() {
	if !x.R.Propagate || len(x.seen) == x.nlit {
		return
	}
	x.nlit = len(x.seen)
	x.complex = x.complex[:0]
	for v := range x.seen {
		if len(v) < x.R.PropagateMinLen {
			continue
		}
		for i := 0; i < len(v); i++ {
			if !isWord(v[i]) {
				x.complex = append(x.complex, v)
				break
			}
		}
	}
	sort.Slice(x.complex, func(i, j int) bool { return len(x.complex[i]) > len(x.complex[j]) })
}

// ---------------------------------------------------------------- structured fields

// Query rewrites "a=1&b=2" (query strings, form bodies) by parameter name; unknown parameters get Text.
func (x *Redactor) Query(q string) string {
	if q == "" {
		return q
	}
	parts := strings.Split(q, "&")
	out := parts[:0]
	for _, p := range parts {
		k, v, has := strings.Cut(p, "=")
		dk, err := url.QueryUnescape(k)
		if err != nil {
			dk = k
		}
		dv, err := url.QueryUnescape(v)
		if err != nil {
			dv = v
		}
		if a, ok := x.R.Params[strings.ToLower(dk)]; ok && has {
			t, _ := x.token(dv, "", a, "param:"+strings.ToLower(dk))
			if x.act(a) == Drop {
				continue
			}
			out = append(out, k+"="+url.QueryEscape(t))
			continue
		}
		if nv := x.Text(dv); nv != dv {
			v = url.QueryEscape(nv)
		}
		out = append(out, k+map[bool]string{true: "=", false: ""}[has]+v)
	}
	return strings.Join(out, "&")
}

// URI = path?query. Path segments get Text (propagation finds /users/u7), the query gets Query.
func (x *Redactor) URI(u string) string {
	path, q, hasQ := strings.Cut(u, "?")
	segs := strings.Split(path, "/")
	for i, s := range segs {
		done := false
		pre := strings.Join(segs[:i], "/") + "/"
		for _, r := range x.R.Paths {
			if pre == r.Prefix && s != "" {
				segs[i], _ = x.token(s, "", r.Action, "path:"+r.Prefix)
				done = true
				break
			}
		}
		if !done {
			segs[i] = x.Text(s)
		}
	}
	path = strings.Join(segs, "/")
	if !hasQ {
		return path
	}
	return path + "?" + x.Query(q)
}

// Body: JSON (rewritten in place), form-urlencoded, or text.
func (x *Redactor) Body(b string) string {
	t := strings.TrimSpace(b)
	switch {
	case t == "":
		return b
	case t[0] == '{' || t[0] == '[':
		if out, ok := x.JSON(b); ok {
			return out
		}
	case !strings.ContainsAny(t, " \n{}<>") && strings.Contains(t, "="):
		return x.Query(b)
	}
	return x.Text(b)
}

func (x *Redactor) keyAction(k string) (Action, string, bool) {
	lk := strings.ToLower(k)
	if a, ok := x.R.JSONKeys[lk]; ok {
		return a, "json:" + lk, true
	}
	nk := strings.NewReplacer("_", "", "-", "").Replace(lk)
	for frag, a := range x.R.JSONKeyContains {
		if strings.Contains(nk, frag) {
			return a, "json~" + frag, true
		}
	}
	return Keep, "", false
}

// JSON rewrites string and number values in place (byte-identical formatting) based on their key;
// values under unknown keys get Text. Returns ok=false if the input is not JSON.
func (x *Redactor) JSON(s string) (string, bool) {
	if !json.Valid([]byte(s)) {
		return s, false
	}
	var out strings.Builder
	type ctx struct {
		obj     bool
		wantKey bool
		key     string
	}
	var st []ctx
	i := 0
	cur := func() *ctx {
		if len(st) == 0 {
			return nil
		}
		return &st[len(st)-1]
	}
	value := func(raw string, isStr bool) string {
		c := cur()
		key := ""
		if c != nil && c.obj {
			key = c.key
		}
		if a, rule, ok := x.keyAction(key); ok && key != "" {
			if isStr {
				v, err := strconv.Unquote(raw)
				if err != nil {
					return raw
				}
				if x.act(a) == Drop {
					x.Stats[rule]++
					return "null"
				}
				t, _ := x.token(v, "", a, rule)
				return quoteJSON(t)
			}
			if raw == "true" || raw == "false" || raw == "null" {
				return raw
			}
			if x.act(a) == Drop {
				x.Stats[rule]++
				return "null"
			}
			if x.act(a) == Mask {
				x.Stats[rule]++
				return strings.Map(func(r rune) rune {
					if r >= '0' && r <= '9' {
						return '0'
					}
					return r
				}, raw)
			}
			t, _ := x.token(raw, "chars", a, rule) // digits stay digits: still a JSON number of the same length
			return t
		}
		if isStr {
			v, err := strconv.Unquote(raw)
			if err != nil {
				return raw
			}
			if nv := x.Text(v); nv != v {
				return quoteJSON(nv)
			}
		}
		return raw
	}
	for i < len(s) {
		c := s[i]
		switch {
		case c == '{' || c == '[':
			st = append(st, ctx{obj: c == '{', wantKey: c == '{'})
			out.WriteByte(c)
			i++
		case c == '}' || c == ']':
			st = st[:len(st)-1]
			out.WriteByte(c)
			i++
		case c == ',':
			if k := cur(); k != nil && k.obj {
				k.wantKey = true
			}
			out.WriteByte(c)
			i++
		case c == ':':
			out.WriteByte(c)
			i++
		case c == '"':
			j := i + 1
			for j < len(s) && s[j] != '"' {
				if s[j] == '\\' {
					j++
				}
				j++
			}
			raw := s[i : j+1]
			if k := cur(); k != nil && k.obj && k.wantKey {
				k.key, _ = strconv.Unquote(raw)
				k.wantKey = false
				out.WriteString(raw)
			} else {
				out.WriteString(value(raw, true))
			}
			i = j + 1
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			out.WriteByte(c)
			i++
		default: // number / true / false / null
			j := i
			for j < len(s) && !strings.ContainsRune(",]} \t\r\n", rune(s[j])) {
				j++
			}
			out.WriteString(value(s[i:j], false))
			i = j
		}
	}
	return out.String(), true
}

func quoteJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// Headers rewrites "Name: value" lines.
func (x *Redactor) Headers(h string) string {
	if h == "" {
		return h
	}
	var out []string
	for _, l := range strings.Split(strings.TrimRight(h, "\n"), "\n") {
		name, v, ok := strings.Cut(l, ":")
		if !ok {
			out = append(out, x.Text(l))
			continue
		}
		v = strings.TrimSpace(v)
		ln := strings.ToLower(name)
		a, ruled := x.R.Headers[ln]
		if !ruled {
			out = append(out, name+": "+x.Text(v))
			continue
		}
		if x.act(a) == Drop {
			x.Stats["header:"+ln]++
			continue
		}
		switch ln {
		case "authorization", "proxy-authorization":
			scheme, cred, has := strings.Cut(v, " ")
			if has {
				t, _ := x.token(cred, "", a, "header:"+ln)
				v = scheme + " " + t
			} else {
				v, _ = x.token(v, "", a, "header:"+ln)
			}
		case "cookie", "set-cookie":
			cs := strings.Split(v, ";")
			for i, c := range cs {
				k, cv, has := strings.Cut(c, "=")
				if has && (ln == "cookie" || i == 0) {
					t, _ := x.token(cv, "", a, "header:"+ln)
					cs[i] = k + "=" + t
				}
			}
			v = strings.Join(cs, ";")
		default:
			v, _ = x.token(v, "", a, "header:"+ln)
		}
		out = append(out, name+": "+v)
	}
	return strings.Join(out, "\n") + "\n"
}

// KV rewrites a KV command line ("GET discount:u7", "SET session:abc value").
func (x *Redactor) KV(cmd string) string {
	f := strings.Split(cmd, " ")
	for i := range f {
		done := false
		if i >= 1 {
			for _, r := range x.R.KV {
				if strings.HasPrefix(f[i], r.Prefix) && len(f[i]) > len(r.Prefix) {
					t, _ := x.token(f[i][len(r.Prefix):], "", r.Action, "kv:"+r.Prefix)
					f[i] = r.Prefix + t
					done = true
					break
				}
			}
		}
		if !done {
			f[i] = x.Text(f[i])
		}
	}
	return strings.Join(f, " ")
}

// httpReq: "METHOD URI\nbody"; httpResp: "STATUS\nbody" (or "ERR ...").
func (x *Redactor) httpReq(s string) string {
	line, body, has := strings.Cut(s, "\n")
	m, uri, ok := strings.Cut(line, " ")
	if !ok {
		return x.Text(s)
	}
	line = m + " " + x.URI(uri)
	if !has {
		return line
	}
	return line + "\n" + x.Body(body)
}

func (x *Redactor) httpResp(s string) string {
	code, body, has := strings.Cut(s, "\n")
	if !has {
		return x.Text(s)
	}
	return code + "\n" + x.Body(body)
}

// Rec rewrites one capture record in place. Request ids, timings, kinds and sequence numbers are kept.
func (x *Redactor) Rec(r *capture.Rec) {
	x.refreshLiterals()
	if len(r.Hdr) > 0 {
		r.Hdr = []byte(x.Headers(string(r.Hdr)))
	}
	switch r.Kind {
	case capture.KKV:
		r.Req = []byte(x.KV(string(r.Req)))
		r.Resp = []byte(x.Text(string(r.Resp)))
	default:
		r.Req = []byte(x.httpReq(string(r.Req)))
		r.Resp = []byte(x.httpResp(string(r.Resp)))
	}
	x.refreshLiterals()
}

var reKV = regexp.MustCompile(`\b([A-Za-z_][\w.]*)=([^\s()&,;]+)`)

// LogLine rewrites one log line: key=value pairs by parameter rule, then Text.
func (x *Redactor) LogLine(l string) string {
	x.refreshLiterals()
	l = reKV.ReplaceAllStringFunc(l, func(m string) string {
		k, v, _ := strings.Cut(m, "=")
		if a, ok := x.R.Params[strings.ToLower(k)]; ok {
			t, _ := x.token(v, "", a, "log:"+strings.ToLower(k))
			return k + "=" + t
		}
		return m
	})
	return x.Text(l)
}

// Incident redacts a whole slice (and its error log lines) in two passes: the first pass learns every
// sensitive value found by structured rules, the second rewrites with propagation enabled, so a value first
// seen in a later record (e.g. the inbound request is recorded after its dependency calls) is still caught
// in earlier ones. Returns new records; the input is not modified.
func (x *Redactor) Incident(recs []*capture.Rec, logLines []string) ([]*capture.Rec, []string) {
	clone := func() []*capture.Rec {
		out := make([]*capture.Rec, len(recs))
		for i, r := range recs {
			c := *r
			c.Req, c.Resp, c.Hdr = append([]byte(nil), r.Req...), append([]byte(nil), r.Resp...), append([]byte(nil), r.Hdr...)
			if len(r.Hdr) == 0 {
				c.Hdr = nil
			}
			out[i] = &c
		}
		return out
	}
	for _, r := range clone() { // pass 1: learn
		x.Rec(r)
	}
	for _, l := range logLines {
		x.LogLine(l)
	}
	x.Stats = Stats{}
	// fresh token table for pass 2, with every original value reserved: a token must never equal an original
	// sensitive value (user u7 must not become "i12" when i12 is a real item id: ambiguous, and an audit leak)
	x.P = NewPseudonymizer(x.P.key)
	x.P.Reserved = func(t string) bool { return x.seen[t] }
	out := clone() // pass 2: rewrite
	for _, r := range out {
		x.Rec(r)
	}
	ls := make([]string, len(logLines))
	for i, l := range logLines {
		ls[i] = x.LogLine(l)
	}
	return out, ls
}

// Leaks lists every original sensitive value (as learned by the pseudonymizer) that still occurs, at word
// boundaries, in the given output text. An empty result is the audit pass condition.
func (x *Redactor) Leaks(out string) []string {
	var l []string
	for v := range x.seen {
		if len(v) < 2 {
			continue
		}
		for i := 0; ; {
			k := strings.Index(out[i:], v)
			if k < 0 {
				break
			}
			a, b := i+k, i+k+len(v)
			if (a == 0 || !isWord(out[a-1])) && (b == len(out) || !isWord(out[b])) {
				l = append(l, v)
				break
			}
			i = a + 1
		}
	}
	sort.Strings(l)
	return l
}

// ---------------------------------------------------------------- pseudonymizer

type Pseudonymizer struct {
	key        []byte
	fwd, rev   map[string]string
	Collisions int // redraws because a token was already taken (injectivity)
	Extended   int // values whose format space was exhausted: a character was appended
	rnd        uint64
	Reserved   func(string) bool // tokens that must not be produced (original values)
}

func NewPseudonymizer(key []byte) *Pseudonymizer {
	return &Pseudonymizer{key: key, fwd: map[string]string{}, rev: map[string]string{}}
}

func (p *Pseudonymizer) Map() map[string]string { return p.fwd }

// stream: deterministic bytes from HMAC-SHA256(key, format|value|attempt|block).
type stream struct {
	mac   []byte
	buf   []byte
	block uint32
	key   []byte
	msg   string
}

func (s *stream) next() uint32 {
	if len(s.buf) < 4 {
		h := hmac.New(sha256.New, s.key)
		var b [4]byte
		binary.LittleEndian.PutUint32(b[:], s.block)
		s.block++
		h.Write([]byte(s.msg))
		h.Write(b[:])
		s.buf = append(s.buf, h.Sum(nil)...)
	}
	v := binary.LittleEndian.Uint32(s.buf)
	s.buf = s.buf[4:]
	return v
}

func (p *Pseudonymizer) Token(v, format string) string {
	if t, ok := p.fwd[v]; ok {
		return t
	}
	for attempt := 0; ; attempt++ {
		s := &stream{key: p.key, msg: fmt.Sprintf("%s|%d|%s", format, attempt, v)}
		t := apply(v, format, s, attempt >= 64)
		if attempt >= 64 {
			p.Extended++
		}
		if _, taken := p.rev[t]; !taken && t != v && (p.Reserved == nil || !p.Reserved(t)) {
			p.fwd[v], p.rev[t] = t, v
			return t
		}
		p.Collisions++
	}
}

// Random: format-preserving but a fresh token on each call (the "inconsistent redaction" baseline).
func (p *Pseudonymizer) Random(v, format string) string {
	p.rnd++
	var k [8]byte
	rand.Read(k[:])
	s := &stream{key: append(append([]byte{}, p.key...), k[:]...), msg: format + "|" + v}
	return apply(v, format, s, false)
}

func apply(v, format string, s *stream, extend bool) string {
	var t string
	switch format {
	case "email":
		at := strings.LastIndex(v, "@")
		local, dom := v[:at], v[at+1:]
		labels := strings.Split(dom, ".")
		for i := 0; i < len(labels)-1; i++ {
			labels[i] = chars(labels[i], s)
		}
		t = chars(local, s) + "@" + strings.Join(labels, ".")
	case "card":
		t = chars(v, s)
		t = fixLuhn(t)
	case "iban":
		t = fixIBAN(v[:2] + "00" + chars(v[4:], s))
	case "ipv4": // each octet -> 0..255, keeps the dotted shape (and validity)
		o := strings.Split(v, ".")
		for i := range o {
			o[i] = strconv.Itoa(int(s.next() % 256))
		}
		t = strings.Join(o, ".")
	case "apikey": // keep the vendor prefix (sk_live_, AKIA): it says what kind of credential it was
		k := strings.LastIndex(v, "_") + 1
		if strings.HasPrefix(v, "AKIA") {
			k = 4
		}
		t = v[:k] + chars(v[k:], s)
	default:
		t = chars(v, s)
	}
	if extend {
		t += string(rune('a' + s.next()%26))
	}
	return t
}

// chars: digits -> digits, a-z -> a-z, A-Z -> A-Z, everything else kept.
func chars(v string, s *stream) string {
	b := []byte(v)
	for i, c := range b {
		switch {
		case c >= '0' && c <= '9':
			b[i] = '0' + byte(s.next()%10)
		case c >= 'a' && c <= 'z':
			b[i] = 'a' + byte(s.next()%26)
		case c >= 'A' && c <= 'Z':
			b[i] = 'A' + byte(s.next()%26)
		}
	}
	return string(b)
}

func digitsOf(v string) []int {
	var d []int
	for _, c := range v {
		if c >= '0' && c <= '9' {
			d = append(d, int(c-'0'))
		}
	}
	return d
}

func luhnOK(v string) bool {
	d := digitsOf(v)
	if len(d) < 13 || len(d) > 19 {
		return false
	}
	sum := 0
	for i := len(d) - 1; i >= 0; i-- {
		x := d[i]
		if (len(d)-1-i)%2 == 1 {
			x *= 2
			if x > 9 {
				x -= 9
			}
		}
		sum += x
	}
	return sum%10 == 0
}

func fixLuhn(v string) string {
	b := []byte(v)
	last := -1
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] >= '0' && b[i] <= '9' {
			last = i
			break
		}
	}
	for c := byte('0'); c <= '9'; c++ {
		b[last] = c
		if luhnOK(string(b)) {
			break
		}
	}
	return string(b)
}

func ibanNum(v string) int {
	v = strings.ReplaceAll(v, " ", "")
	r := v[4:] + v[:4]
	m := 0
	for _, c := range r {
		var n int
		switch {
		case c >= '0' && c <= '9':
			n = int(c - '0')
			m = (m*10 + n) % 97
		case c >= 'A' && c <= 'Z':
			n = int(c-'A') + 10
			m = (m*100 + n) % 97
		default:
			return -1
		}
	}
	return m
}

func ibanOK(v string) bool { return len(strings.ReplaceAll(v, " ", "")) >= 15 && ibanNum(v) == 1 }

// fixIBAN: v has "00" as check digits; compute the real ones (ISO 13616: 98 - mod97).
func fixIBAN(v string) string {
	m := ibanNum(v)
	return v[:2] + fmt.Sprintf("%02d", 98-m) + v[4:]
}

// Seen returns the set of original values the rules rewrote.
func (x *Redactor) Seen() map[string]bool { return x.seen }
