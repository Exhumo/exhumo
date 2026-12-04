package registry

import (
	"sync"
	"testing"
)

func TestGetDialsOnce(t *testing.T) {
	for round := 0; round < 50; round++ {
		dials.Store(0)
		r := New()
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < 2; i++ {
			wg.Add(1)
			go func() { defer wg.Done(); <-start; r.Get("db:5432") }()
		}
		close(start)
		wg.Wait()
		if n := dials.Load(); n != 1 {
			t.Fatalf("round %d: dialed %d times, want 1", round, n)
		}
	}
}

func TestPut(t *testing.T) {
	r := New()
	r.Put("a", &Conn{Addr: "a"})
	if r.Get("a").Addr != "a" {
		t.Fatal("Put/Get mismatch")
	}
}
