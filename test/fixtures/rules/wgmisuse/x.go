package x

import "sync"

type P struct{ wg sync.WaitGroup }

func (p *P) Go(f func()) {
	go func() {
		p.wg.Add(1)
		defer p.wg.Done()
		f()
	}()
}

func (p *P) Close() { p.wg.Wait() }
