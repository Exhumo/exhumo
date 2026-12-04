// Package registry is a tiny connection registry with a classic check-then-act race: two goroutines that ask
// for the same key at the same time can both miss the map and both "dial". It is the demo module for
// `exhumo flaky`: TestGetDialsOnce fails only under some schedules, TestPut never fails.
// get_buggy.go has the race; get_fixed.go (build tag "fixed") holds the lock across check, dial and store.
package registry

import (
	"sync"
	"sync/atomic"
	"time"
)

type Conn struct{ Addr string }

type Registry struct {
	mu    sync.Mutex
	conns map[string]*Conn
	Dials atomic.Int32
}

func New() *Registry { return &Registry{conns: map[string]*Conn{}} }

func (r *Registry) Put(addr string, c *Conn) {
	r.mu.Lock()
	r.conns[addr] = c
	r.mu.Unlock()
}

var dials atomic.Int32

// dial simulates a handshake: a little CPU work that reads the clock, like real network code does.
func dial(addr string) *Conn {
	dials.Add(1)
	deadline := time.Now().Add(50 * time.Microsecond)
	for time.Now().Before(deadline) {
	}
	return &Conn{Addr: addr}
}
