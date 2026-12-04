package racefix

import (
	"sync"
	"testing"
)

// TestCounter has a data race: two goroutines update n without synchronization. The race detector reports it
// whatever the interleaving; the test itself passes, so only `-race` makes it fail.
func TestCounter(t *testing.T) {
	n := 0
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				n++
			}
		}()
	}
	wg.Wait()
	if n == 0 {
		t.Fatal("no increment")
	}
}
