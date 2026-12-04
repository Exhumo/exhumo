package h

// Exhumo focused harness (nats.go): a subscription is Unsubscribed / Drained (and optionally the connection closed)
// while messages are being delivered to its handler. Family: close-during-use (also send-on-closed when the
// handler or the library sends on a channel the shutdown closes).
// FILL (see INSTRUCTIONS.md): the subscription kind of the issue (Subscribe, QueueSubscribe, ChanSubscribe,
// JetStream consumer), the stop call (stopMode), and what the handler does.
import (
	"fmt"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	natsserver "github.com/nats-io/nats-server/v2/test"
	"github.com/nats-io/nats.go"
)

const (
	rounds     = 30
	publishers = 2                // goroutines publishing as fast as they can on the subject
	subsPer    = 2                // subscriptions on the subject
	stopMode   = "unsub+close"    // "unsub" | "drain" | "unsub+close" (Unsubscribe and nc.Close at once) | "drain+close"
	spreadUS   = 3000             // the stop lands 0..spreadUS microseconds after delivery starts
	hangAfter  = 20 * time.Second // watchdog per round
)

func runServer(t *testing.T) *server.Server {
	opts := natsserver.DefaultTestOptions
	opts.Port = -1
	return natsserver.RunServer(&opts)
}

func TestUnsubscribeDuringDelivery(t *testing.T) {
	s := runServer(t)
	defer s.Shutdown()
	for r := 0; r < rounds; r++ {
		nc, err := nats.Connect(s.ClientURL()) // FILL: connection options from the issue
		if err != nil {
			t.Fatal(err)
		}
		subj := fmt.Sprintf("w.%d", r)
		var got int64
		var subs []*nats.Subscription
		for i := 0; i < subsPer; i++ {
			sub, err := nc.Subscribe(subj, func(m *nats.Msg) { atomic.AddInt64(&got, 1) }) // FILL: the issue's subscription
			if err != nil {
				t.Fatal(err)
			}
			subs = append(subs, sub)
		}
		stop := make(chan struct{})
		var wg sync.WaitGroup
		for p := 0; p < publishers; p++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
					}
					if nc.Publish(subj, []byte("x")) != nil {
						return
					}
				}
			}()
		}
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: %s during delivery", r, stopMode))
		var sw sync.WaitGroup
		for _, sub := range subs {
			sw.Add(1)
			go func(sub *nats.Subscription) {
				defer sw.Done()
				if stopMode == "drain" || stopMode == "drain+close" {
					sub.Drain()
				} else {
					sub.Unsubscribe()
				}
			}(sub)
		}
		if stopMode == "unsub+close" || stopMode == "drain+close" {
			nc.Close()
		}
		sw.Wait()
		close(stop)
		wg.Wait()
		nc.Close()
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
