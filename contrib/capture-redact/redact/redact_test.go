package redact

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"exhumo/capture-redact/capture"
)

func rules(t *testing.T) *Rules {
	r, err := LoadRules("../rules/default.json")
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func key() []byte { return []byte("0123456789abcdef0123456789abcdef") }

func TestConsistentAcrossFieldsAndKinds(t *testing.T) {
	x := New(rules(t), key())
	in := []*capture.Rec{
		{Kind: capture.KKV, RID: "r-1", Dep: "kv", Req: []byte("GET discount:u7"), Resp: []byte("+12")},
		{Kind: capture.KHTTP, RID: "r-1", Dep: "pricing", Req: []byte("GET /price/i3\n"), Resp: []byte("200\n1749\n")},
		{Kind: capture.KIn, RID: "r-1", Req: []byte("GET /checkout?user=u7&item=i3\n"), Resp: []byte("200\n{\"rid\":\"r-1\"}")},
	}
	out, logs := x.Incident(in, []string{"ERROR rid=r-1 checkout: negative total -5 (price=1 disc=2 user=u7 item=i3)"})
	u := x.P.Map()["u7"]
	i := x.P.Map()["i3"]
	if u == "" || i == "" || len(u) != 2 || len(i) != 2 {
		t.Fatalf("tokens %q %q", u, i)
	}
	if string(out[0].Req) != "GET discount:"+u {
		t.Errorf("kv: %s", out[0].Req)
	}
	if string(out[1].Req) != "GET /price/"+i+"\n" {
		t.Errorf("path: %s", out[1].Req)
	}
	if string(out[2].Req) != "GET /checkout?user="+u+"&item="+i+"\n" {
		t.Errorf("inbound: %s", out[2].Req)
	}
	if !strings.Contains(logs[0], "user="+u+" item="+i+")") || strings.Contains(logs[0], "u7") {
		t.Errorf("log: %s", logs[0])
	}
	if string(in[0].Req) != "GET discount:u7" {
		t.Error("input was modified")
	}
	var all strings.Builder
	for _, r := range out {
		all.Write(r.Req)
		all.Write(r.Resp)
	}
	all.WriteString(strings.Join(logs, "\n"))
	if l := x.Leaks(all.String()); len(l) > 0 {
		t.Errorf("leaks: %v", l)
	}
}

func TestInjectiveSmallSpace(t *testing.T) {
	x := New(rules(t), key())
	seen := map[string]string{}
	for n := 0; n < 100; n++ {
		v := fmt.Sprintf("u%d", n)
		tok := x.Text("") + x.Query("user=" + v)[5:]
		if o, dup := seen[tok]; dup {
			t.Fatalf("collision %s and %s -> %s", o, v, tok)
		}
		if len(tok) != len(v) || tok == v {
			t.Fatalf("%s -> %s", v, tok)
		}
		seen[tok] = v
	}
	// deterministic for a key, different for another key
	y := New(rules(t), key())
	z := New(rules(t), []byte("another key another key another!"))
	if y.Query("user=u42") != x.Query("user=u42") || z.Query("user=u42") == x.Query("user=u42") {
		t.Error("key determinism")
	}
	t.Logf("100 ids in a 260-token space: %d redraws", x.P.Collisions)
}

func TestFormats(t *testing.T) {
	x := New(rules(t), key())
	s := x.Text("mail jane.doe@corp-mail.example, card 4111 1111 1111 1111, iban FR76 3000 6000 0112 3456 7890 189, key sk_live_abcdef0123456789")
	t.Log(s)
	for _, raw := range []string{"jane.doe", "corp-mail", "4111 1111", "FR76 3000", "sk_live_abcdef0123456789"} {
		if strings.Contains(s, raw) {
			t.Errorf("leaked %q", raw)
		}
	}
	em := reEmail.FindString(s)
	if !strings.HasSuffix(em, ".example") || len(em) != len("jane.doe@corp-mail.example") {
		t.Errorf("email %q", em)
	}
	cards := reCard.FindAllString(s, -1)
	if len(cards) < 1 || !luhnOK(cards[0]) || len(cards[0]) != 19 {
		t.Errorf("card %q", cards)
	}
	ib := reIBAN.FindString(s)
	if !ibanOK(ib) || !strings.HasPrefix(ib, "FR") {
		t.Errorf("iban %q", ib)
	}
	if !strings.Contains(s, "sk_live_") {
		t.Errorf("api key prefix lost: %s", s)
	}
	// a 16-digit number that fails Luhn is not a card: kept
	if x.Text("order 1234567812345678") != "order 1234567812345678" {
		t.Error("non-Luhn number rewritten")
	}
}

func TestJWTAndHeaders(t *testing.T) {
	x := New(rules(t), key())
	enc := func(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }
	jwt := enc(`{"alg":"HS256","typ":"JWT"}`) + "." + enc(`{"sub":"u7","email":"jane@corp.example","iat":1796000000}`) + ".c2lnbmF0dXJlLWJ5dGVz"
	h := x.Headers("Authorization: Bearer " + jwt + "\nCookie: sid=0a1b2c3d4e5f; theme=dark\nX-Csrf-Token: abc\nAccept: */*\n")
	t.Log(h)
	if strings.Contains(h, "X-Csrf-Token") || !strings.Contains(h, "Accept: */*") || !strings.Contains(h, "Authorization: Bearer eyJ") {
		t.Errorf("headers: %s", h)
	}
	tok := strings.Fields(strings.Split(h, "\n")[0])[2]
	p := strings.Split(tok, ".")
	if len(p) != 3 || p[0] != strings.Split(jwt, ".")[0] {
		t.Fatalf("jwt shape %s", tok)
	}
	b, _ := base64.RawURLEncoding.DecodeString(p[1])
	var m map[string]any
	json.Unmarshal(b, &m)
	if m["sub"] != x.P.Map()["u7"] || m["iat"].(float64) != 1796000000 || m["email"] == "jane@corp.example" {
		t.Errorf("claims %v (u7 -> %s)", m, x.P.Map()["u7"])
	}
	if !strings.Contains(h, "sid=") || strings.Contains(h, "0a1b2c3d4e5f") || !strings.Contains(h, "theme=") {
		t.Errorf("cookie: %s", h)
	}
}

func TestJSONInPlace(t *testing.T) {
	x := New(rules(t), key())
	in := "{\n  \"user\": \"u7\",\n  \"password\": \"hunter2\",\n  \"cvv\": \"123\",\n  \"card\": 4111111111111111,\n  \"note\": \"call jane@corp.example\",\n  \"qty\": 3, \"refreshToken\": \"abc.def\"\n}"
	out, ok := x.JSON(in)
	t.Log(out)
	if !ok || !json.Valid([]byte(out)) {
		t.Fatalf("invalid json: %s", out)
	}
	if strings.Count(out, "\n") != strings.Count(in, "\n") || !strings.Contains(out, `"qty": 3`) {
		t.Error("formatting changed")
	}
	if !strings.Contains(out, `"password": "REDACTED"`) || !strings.Contains(out, `"cvv": null`) || strings.Contains(out, "hunter2") || strings.Contains(out, "jane@") || strings.Contains(out, "abc.def") {
		t.Errorf("values: %s", out)
	}
}

func TestModes(t *testing.T) {
	for _, mode := range []string{"mask", "drop", "random"} {
		x := New(rules(t), key())
		x.Mode = mode
		a, b := x.Query("user=u7&item=i3"), x.Query("user=u7&item=i3")
		t.Logf("%s: %s | %s | kv %s", mode, a, b, x.KV("GET discount:u7"))
		if strings.Contains(a+b, "user=u7") { // not just "u7": a random pseudonym of i3 can be u7
			t.Errorf("%s leaked", mode)
		}
		if mode == "random" && a == b {
			t.Error("random mode is consistent")
		}
	}
}

func BenchmarkRec(b *testing.B) {
	r, _ := LoadRules("../rules/default.json")
	x := New(r, key())
	for i := 0; i < b.N; i++ {
		rec := &capture.Rec{Kind: capture.KIn, RID: "r-1", Req: []byte(fmt.Sprintf("GET /checkout?user=u%d&item=i3&email=a%d@corp.example\n", i%100, i%100)), Resp: []byte("200\n{\"rid\":\"r-1\",\"total\":12}"),
			Hdr: []byte("Authorization: Bearer sk_live_abcdef0123456789\nCookie: sid=0a1b2c3d\n")}
		x.Rec(rec)
	}
}
