//go:build !fixed

package registry

// Get returns the connection for addr, dialing it on first use.
func (r *Registry) Get(addr string) *Conn {
	r.mu.Lock()
	c := r.conns[addr]
	r.mu.Unlock()
	if c != nil {
		return c
	}
	c = dial(addr) // BUG: the lock is not held between the check above and the store below
	r.mu.Lock()
	r.conns[addr] = c
	r.mu.Unlock()
	return c
}
