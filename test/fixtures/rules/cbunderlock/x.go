package x

import "sync"

type L struct {
	mu      sync.Mutex
	items   map[int]int
	onEvict func(k, v int)
}

func (l *L) Remove(k int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	v := l.items[k]
	delete(l.items, k)
	l.onEvict(k, v)
}
