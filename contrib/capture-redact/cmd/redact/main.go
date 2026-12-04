// redact: rewrite an incident slice (or a whole capture) and its error log with the redaction rules.
//
//	redact -rules rules/default.json -in slice.dcap -out slice.red.dcap [-errlog err.log -errout err.red.log]
//	       [-key hex | -keyfile f] [-mode ""|mask|drop|random] [-audit] [-show N]
//
// Two passes over the slice (learn sensitive values, then rewrite with propagation). The key is random and
// discarded unless -keyfile is given: then nobody, including us, can map tokens back to the original values.
// -audit fails (exit 3) if any original sensitive value is still present anywhere in the output.
package main

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"log"
	"os"
	"sort"
	"strings"
	"time"

	"exhumo/capture-redact/capture"
	"exhumo/capture-redact/redact"
)

func main() {
	rulesPath := flag.String("rules", "rules/default.json", "")
	in := flag.String("in", "", "capture or slice")
	out := flag.String("out", "", "redacted slice (raw DCAP1)")
	errlog := flag.String("errlog", "", "error log to redact with the same key")
	errout := flag.String("errout", "", "")
	keyHex := flag.String("key", "", "pseudonymization key (hex); default random")
	keyfile := flag.String("keyfile", "", "write the random key here (keep it on the customer side), or read it if it exists")
	mode := flag.String("mode", "", "override pseudo actions: mask | drop | random (experiments)")
	audit := flag.Bool("audit", false, "fail if any original sensitive value survives")
	show := flag.Int("show", 0, "print the first N records before/after")
	stream := flag.Bool("stream", false, "single pass, record by record, exactly as the capture sidecar does (no look-ahead)")
	flag.Parse()
	rules, err := redact.LoadRules(*rulesPath)
	if err != nil {
		log.Fatal(err)
	}
	var key []byte
	switch {
	case *keyHex != "":
		key, err = hex.DecodeString(*keyHex)
	case *keyfile != "":
		if b, e := os.ReadFile(*keyfile); e == nil {
			key, err = hex.DecodeString(strings.TrimSpace(string(b)))
		} else {
			key = make([]byte, 32)
			rand.Read(key)
			err = os.WriteFile(*keyfile, []byte(hex.EncodeToString(key)+"\n"), 0o600)
		}
	}
	if err != nil {
		log.Fatal(err)
	}
	recs, err := capture.ReadFile(*in)
	if err != nil {
		log.Fatal(err)
	}
	var lines []string
	if *errlog != "" {
		f, err := os.Open(*errlog)
		if err != nil {
			log.Fatal(err)
		}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			lines = append(lines, sc.Text())
		}
	}
	x := redact.New(rules, key)
	x.Mode = *mode
	t0 := time.Now()
	var ro []*capture.Rec
	var lo []string
	if *stream {
		x.P.Reserved = func(t string) bool { return x.Seen()[t] } // never emit a token equal to an original seen so far
		for _, r := range recs {
			c := *r
			c.Req, c.Resp, c.Hdr = append([]byte(nil), r.Req...), append([]byte(nil), r.Resp...), append([]byte(nil), r.Hdr...)
			x.Rec(&c)
			ro = append(ro, &c)
		}
		for _, l := range lines {
			lo = append(lo, x.LogLine(l))
		}
		// leak = an original value still at the same offset of the same field (pseudo keeps lengths, so offsets align;
		// a later original that happens to equal an earlier token is not a leak and is not counted)
		n, ex := 0, ""
		for i, r := range recs {
			for k, f := range [][2][]byte{{r.Req, ro[i].Req}, {r.Resp, ro[i].Resp}, {r.Hdr, ro[i].Hdr}} {
				for v := range x.Seen() {
					for off := 0; ; {
						j := strings.Index(string(f[0][off:]), v)
						if j < 0 {
							break
						}
						a := off + j
						b := a + len(v)
						if (a == 0 || !isWord(f[0][a-1])) && (b == len(f[0]) || !isWord(f[0][b])) && b <= len(f[1]) && string(f[1][a:b]) == v {
							n++
							if ex == "" {
								ex = fmt.Sprintf("record %d field %d value %q in %q", i, k, v, f[1])
							}
						}
						off = a + 1
					}
				}
			}
		}
		fmt.Printf("stream: %d records, aligned leaks=%d %s\n", len(recs), n, ex)
	} else {
		ro, lo = x.Incident(recs, lines)
	}
	el := time.Since(t0)
	if err := capture.WriteRaw(*out, ro); err != nil {
		log.Fatal(err)
	}
	if *errout != "" {
		os.WriteFile(*errout, []byte(strings.Join(lo, "\n")+"\n"), 0o644)
	}
	var all strings.Builder
	for _, r := range ro {
		all.Write(r.Req)
		all.WriteByte('\n')
		all.Write(r.Resp)
		all.WriteByte('\n')
		all.Write(r.Hdr)
	}
	all.WriteString(strings.Join(lo, "\n"))
	var ks []string
	for k := range x.Stats {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	var st []string
	for _, k := range ks {
		st = append(st, fmt.Sprintf("%s=%d", k, x.Stats[k]))
	}
	leaks := x.Leaks(all.String())
	fmt.Printf("redact: %d records, %d log lines, mode=%q, %d distinct sensitive values, %d tokens (%d redraws, %d extended), %.1f us/record, leaks=%d\n  rewrites: %s\n",
		len(ro), len(lo), *mode, len(x.Seen()), len(x.P.Map()), x.P.Collisions, x.P.Extended, float64(el.Microseconds())/float64(2*len(recs)+1), len(leaks), strings.Join(st, " "))
	for i := 0; i < *show && i < len(ro); i++ {
		fmt.Printf("--- %c %s %s\n  raw: %q %q %q\n  red: %q %q %q\n", recs[i].Kind, recs[i].RID, recs[i].Dep, recs[i].Req, recs[i].Resp, recs[i].Hdr, ro[i].Req, ro[i].Resp, ro[i].Hdr)
	}
	if *audit && len(leaks) > 0 {
		fmt.Println("AUDIT FAIL: still present:", leaks)
		os.Exit(3)
	}
	if *audit {
		fmt.Println("AUDIT PASS: no original sensitive value left in the output")
	}
}

func isWord(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}
