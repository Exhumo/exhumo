package x

import "sync"

type R struct {
	mu    sync.Mutex
	peers map[string]int
}

func (r *R) Add(k string) { r.peers[k] = len(r.peers) }

func (r *R) Remove(k string) { delete(r.peers, k) }
