package h

// Exhumo focused harness (ttlcache v3): Range / RangeBackwards / Items while other goroutines Set, Delete and
// DeleteAll, with the expiry janitor running (Start) and an eviction callback. Families: check-then-act (the lock
// released around the callback), callback-under-lock, maintenance-vs-op (expiry vs a reader).
// FILL (see INSTRUCTIONS.md): the iteration and mutation calls of the issue, TTL and capacity options.
import (
	"context"
	"fmt"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/jellydator/ttlcache/v3"
)

const (
	ttl       = 2 * time.Millisecond // short: the janitor expires items during the iteration
	readers   = 2
	writers   = 2
	ops       = 2000
	spreadUS  = 200              // pause 0..spreadUS microseconds every 100 ops
	hangAfter = 20 * time.Second // watchdog for the whole run
)

func TestRangeDuringDelete(t *testing.T) {
	c := ttlcache.New[int, int](ttlcache.WithTTL[int, int](ttl), ttlcache.WithCapacity[int, int](64))              // FILL: options
	c.OnEviction(func(_ context.Context, _ ttlcache.EvictionReason, it *ttlcache.Item[int, int]) { _ = it.Key() }) // API: older releases have no context argument
	go c.Start()
	defer c.Stop()
	done := watch("iteration while items are deleted and expire")
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < ops; i++ { // FILL: the issue's mutations
				c.Set(i%5, i, ttlcache.DefaultTTL)
				c.Delete((i + w) % 5)
				if i%97 == 0 {
					c.DeleteAll()
				}
				if i%100 == 0 {
					time.Sleep(offset(w*ops + i))
				}
			}
		}(w)
	}
	for r := 0; r < readers; r++ {
		wg.Add(1)
		go func(r int) {
			defer wg.Done()
			for i := 0; i < ops; i++ { // FILL: the issue's iteration
				if r%2 == 0 {
					c.Range(func(it *ttlcache.Item[int, int]) bool { return it.Value() >= 0 })
				} else {
					c.RangeBackwards(func(it *ttlcache.Item[int, int]) bool { return it.Value() >= 0 })
				}
			}
		}(r)
	}
	wg.Wait()
	done()
	fmt.Fprint(os.Stderr, "")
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
