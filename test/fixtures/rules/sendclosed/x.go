package x

type S struct{ jobs chan int }

func (s *S) Handle(v int) { s.jobs <- v }

// Stop closes the jobs channel. "close(s.jobs)" in a comment must not count.
func (s *S) Stop() { close(s.jobs) }
