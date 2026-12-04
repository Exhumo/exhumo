//go:build fixed

package registry

// Get returns the connection for addr, dialing it on first use. Fixed: one critical section from check to store.
func (r *Registry) Get(addr string) *Conn {
	r.mu.Lock()
	defer r.mu.Unlock()
	if c := r.conns[addr]; c != nil {
		return c
	}
	c := dial(addr)
	r.conns[addr] = c
	return c
}
