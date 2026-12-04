package h

// Exhumo focused harness (nats.go): the connection is Drained and Closed at the same time while publishers and
// async subscriptions are active. Families: send-on-closed, double-close, hang-on-shutdown.
// FILL (see INSTRUCTIONS.md): connection options and handlers from the issue. The handlers here only count: a
// handler that sends on a channel the app closes in a ClosedHandler panics on its own (an app bug, not the library's).
import (
	"fmt"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	natsserver "github.com/nats-io/nats-server/v2/test"
	"github.com/nats-io/nats.go"
)

const (
	rounds     = 30
	publishers = 2
	subs       = 3
	spreadUS   = 5000             // Drain + Close land 0..spreadUS microseconds into the traffic
	hangAfter  = 20 * time.Second // watchdog per round
)

func TestDrainCloseDuringPublish(t *testing.T) {
	opts := natsserver.DefaultTestOptions
	opts.Port = -1
	s := natsserver.RunServer(&opts)
	defer s.Shutdown()
	for r := 0; r < rounds; r++ {
		var closed sync.WaitGroup
		closed.Add(1)
		cOpts := []nats.Option{nats.ClosedHandler(func(*nats.Conn) { closed.Done() })} // FILL: connection options from the issue
		nc, err := nats.Connect(s.ClientURL(), cOpts...)
		if err != nil {
			t.Fatal(err)
		}
		subj := fmt.Sprintf("d.%d", r)
		var got int64
		for i := 0; i < subs; i++ {
			if _, err := nc.Subscribe(subj, func(m *nats.Msg) { atomic.AddInt64(&got, 1) }); err != nil {
				t.Fatal(err)
			}
		}
		var wg sync.WaitGroup
		for p := 0; p < publishers; p++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for nc.Publish(subj, []byte("x")) == nil {
				}
			}()
		}
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: Drain + Close", r))
		var sw sync.WaitGroup
		sw.Add(1)
		go func() { defer sw.Done(); nc.Drain() }()
		nc.Close()
		sw.Wait()
		wg.Wait()
		closed.Wait() // the ClosedHandler ran exactly once
		done()
	}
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
