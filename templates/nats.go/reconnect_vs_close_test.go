package h

// Exhumo focused harness (nats.go): the server goes away and comes back in a loop so the client keeps
// reconnecting, and the client is Closed while a reconnect is in progress. Family: retry-vs-cancel.
// FILL (see INSTRUCTIONS.md): the reconnect options and callbacks of the issue.
import (
	"fmt"
	"net"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	natsserver "github.com/nats-io/nats-server/v2/test"
	"github.com/nats-io/nats.go"
)

const (
	rounds    = 15
	spreadUS  = 20000            // Close lands 0..spreadUS microseconds after the first server restart
	downUS    = 2000             // how long the server stays down
	hangAfter = 20 * time.Second // watchdog per round
)

func TestReconnectVsClose(t *testing.T) {
	opts := natsserver.DefaultTestOptions
	opts.Port = -1
	s := natsserver.RunServer(&opts)
	port := s.Addr().(*net.TCPAddr).Port
	var smu sync.Mutex
	defer func() { smu.Lock(); s.Shutdown(); smu.Unlock() }()
	for r := 0; r < rounds; r++ {
		nc, err := nats.Connect(s.ClientURL(), nats.MaxReconnects(-1), nats.ReconnectWait(time.Millisecond),
			nats.ReconnectJitter(0, 0), nats.DisconnectErrHandler(func(*nats.Conn, error) {}),
			nats.ReconnectHandler(func(*nats.Conn) {})) // FILL: options and callbacks from the issue
		if err != nil {
			t.Fatal(err)
		}
		if _, err := nc.Subscribe("rc", func(*nats.Msg) {}); err != nil {
			t.Fatal(err)
		}
		stop := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { // server down/up loop
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				smu.Lock()
				s.Shutdown()
				time.Sleep(time.Duration(downUS) * time.Microsecond)
				o := natsserver.DefaultTestOptions
				o.Port = port
				s = natsserver.RunServer(&o)
				smu.Unlock()
				time.Sleep(time.Millisecond)
			}
		}()
		go func() { // traffic
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				if nc.Publish("rc", []byte("x")) == nats.ErrConnectionClosed {
					return
				}
			}
		}()
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: Close during reconnect", r))
		nc.Close()
		done()
		close(stop)
		wg.Wait()
	}
}

var _ = server.Options{}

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
