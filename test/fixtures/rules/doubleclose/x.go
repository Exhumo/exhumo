package x

type C struct {
	done   chan struct{}
	closed bool
}

func (c *C) Close() error {
	if !c.closed {
		c.closed = true
		close(c.done)
	}
	return nil
}

func (c *C) onLost() { close(c.done) }
