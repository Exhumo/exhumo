// Package pp: a lost update between a load and a store a few instructions apart (no clock read in between).
package pp

import (
	"sync"
	"testing"
)

func TestLostUpdate(t *testing.T) {
	for round := 0; round < 20; round++ {
		var n int64
		var wg sync.WaitGroup
		for g := 0; g < 4; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < 20000; i++ {
					v := n
					n = v + 1
				}
			}()
		}
		wg.Wait()
		if n != 80000 {
			t.Fatalf("round %d: lost updates: %d", round, n)
		}
	}
}
