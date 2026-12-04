package h

// Exhumo focused harness (fasthttp): Server.Shutdown while clients keep sending requests (short connections or
// keep-alive). Families: close-during-use, double-close (connection bookkeeping closed by two paths, e.g. with
// MaxConnsPerIP), hang-on-shutdown.
// FILL (see INSTRUCTIONS.md): the Server fields of the issue (MaxConnsPerIP, timeouts, Concurrency, ...), the
// handler, and the client kind.
import (
	"fmt"
	"net"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/valyala/fasthttp"
)

const (
	rounds        = 20
	clients       = 6
	shortConns    = true             // Connection: close on every request (new connection per request)
	maxConnsPerIP = 0                // Server.MaxConnsPerIP; 0 = not set
	spreadUS      = 20000            // Shutdown lands 0..spreadUS microseconds into the traffic
	hangAfter     = 30 * time.Second // watchdog per round
)

func TestShutdownWhileServing(t *testing.T) {
	for r := 0; r < rounds; r++ {
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		s := &fasthttp.Server{ // FILL: server fields from the issue
			Handler:       func(ctx *fasthttp.RequestCtx) { ctx.SetBodyString("ok") },
			MaxConnsPerIP: maxConnsPerIP,
			ReadTimeout:   time.Second,
		}
		served := make(chan error, 1)
		go func() { served <- s.Serve(ln) }()
		stop := make(chan struct{})
		var wg sync.WaitGroup
		for c := 0; c < clients; c++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				hc := &fasthttp.HostClient{Addr: ln.Addr().String()}
				for {
					select {
					case <-stop:
						return
					default:
					}
					req, resp := fasthttp.AcquireRequest(), fasthttp.AcquireResponse()
					req.SetRequestURI("http://" + ln.Addr().String() + "/")
					if shortConns {
						req.SetConnectionClose()
					}
					err := hc.DoTimeout(req, resp, time.Second)
					fasthttp.ReleaseRequest(req)
					fasthttp.ReleaseResponse(resp)
					if err != nil {
						time.Sleep(time.Millisecond)
					}
				}
			}()
		}
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: Shutdown while serving", r))
		if err := s.Shutdown(); err != nil {
			t.Logf("shutdown: %v", err)
		}
		close(stop)
		wg.Wait()
		done()
		select { // Serve normally returns once Shutdown has closed the listener; not waiting forever is deliberate
		case <-served:
		case <-time.After(time.Second):
		}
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
