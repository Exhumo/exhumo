package h

// Exhumo focused harness (golang-lru v2): an LRU / expirable LRU whose eviction callback calls back into the cache
// (Len, Contains, Peek) while other goroutines Add, Get and Remove, and the expiry goroutine evicts. Families:
// callback-under-lock (re-entrant deadlock), maintenance-vs-op (expiry vs Get), check-then-act.
// FILL (see INSTRUCTIONS.md): the cache kind (lru.New, NewWithEvict, expirable.NewLRU, 2Q, ARC), its size and TTL,
// and what the issue's callback does.
import (
	"fmt"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/hashicorp/golang-lru/v2/expirable"
)

const (
	size      = 8
	ttl       = time.Millisecond // short: the expiry goroutine evicts during the traffic
	workers   = 4
	ops       = 3000
	spreadUS  = 200              // workers pause 0..spreadUS microseconds every 100 ops
	hangAfter = 20 * time.Second // watchdog for the whole run (a re-entrant deadlock shows as HANG)
)

func TestEvictCallbackReentry(t *testing.T) {
	var c *expirable.LRU[int, int]
	var mu sync.Mutex
	evicted := 0
	c = expirable.NewLRU[int, int](size, func(k, v int) { // FILL: the issue's callback
		mu.Lock()
		evicted++
		mu.Unlock()
		_ = c.Len()
	}, ttl)
	done := watch("cache traffic with a re-entrant eviction callback")
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < ops; i++ {
				k := (w*31 + i) % (3 * size)
				switch i % 4 { // FILL: the issue's operations
				case 0, 1:
					c.Add(k, i)
				case 2:
					if v, ok := c.Get(k); ok && v < 0 {
						fmt.Printf("WRONG-VALUE: key %d value %d\n", k, v)
						os.Exit(4)
					}
				default:
					c.Remove(k)
				}
				if i%100 == 0 {
					time.Sleep(offset(w*ops + i))
				}
			}
		}(w)
	}
	wg.Wait()
	c.Purge()
	done()
}

// ---- window helpers (same in every Exhumo template) ----

// offset spreads the moment of the racing call over [0, spreadUS) microseconds, differently in every round, so
// one run tries the window at many positions and the engine's schedules move it further.
func offset(r int) time.Duration { return time.Duration((r*7919+13)%spreadUS) * time.Microsecond }

// watch fails the run with "HANG: <what>" and every goroutine's stack when done is not called within hangAfter.
func watch(what string) (done func()) {
	ch := make(chan struct{})
	go func() {
		select {
		case <-ch:
		case <-time.After(hangAfter):
			buf := make([]byte, 1<<20)
			n := runtime.Stack(buf, true)
			fmt.Printf("HANG: %s did not return after %v\n%s\n", what, hangAfter, buf[:n])
			os.Exit(3)
		}
	}()
	return func() { close(ch) }
}
