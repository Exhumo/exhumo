// leakscan: count matches of known-raw-value regexes in a capture (Req, Resp, Hdr of every record).
//
//	leakscan -cap capture.dcap 'regex' ...
package main

import (
	"flag"
	"fmt"
	"log"
	"regexp"

	"exhumo/capture-redact/capture"
)

func main() {
	p := flag.String("cap", "", "")
	flag.Parse()
	recs, err := capture.ReadFile(*p)
	if err != nil {
		log.Fatal(err)
	}
	total := 0
	for _, a := range flag.Args() {
		re := regexp.MustCompile(a)
		n, ex := 0, ""
		for _, r := range recs {
			for _, f := range [][]byte{r.Req, r.Resp, r.Hdr} {
				if m := re.FindAll(f, -1); len(m) > 0 {
					n += len(m)
					if ex == "" {
						ex = fmt.Sprintf("%c %q", r.Kind, f)
					}
				}
			}
		}
		total += n
		fmt.Printf("%-40s %6d matches %s\n", a, n, ex)
	}
	fmt.Printf("records=%d total=%d\n", len(recs), total)
}
