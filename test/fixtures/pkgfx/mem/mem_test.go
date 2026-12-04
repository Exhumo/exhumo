// Package mem needs more than the default 256 MiB of guest memory: exhumo sizes the guest automatically.
package mem

import "testing"

var sink []byte

func TestBig(t *testing.T) {
	sink = make([]byte, 300<<20)
	for i := 0; i < len(sink); i += 4096 {
		sink[i] = 1
	}
	t.Logf("allocated %d MiB", len(sink)>>20)
}
