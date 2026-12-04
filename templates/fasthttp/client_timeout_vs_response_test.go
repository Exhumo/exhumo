package h

// Exhumo focused harness (fasthttp): client requests whose timeout expires about when the response arrives, many
// at once on a small connection pool; every response body is checked against its request, so a connection reused
// with a late response fails with WRONG-BODY. Families: retry-vs-cancel, timer-reset, use-after-release.
// FILL (see INSTRUCTIONS.md): client kind and fields (Client, HostClient, PipelineClient; MaxConns, timeouts,
// retries) and the request.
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
	rounds    = 10
	clients   = 6
	requests  = 60
	timeoutUS = 1000             // DoTimeout timeout
	spreadUS  = 2000             // the server answers after 0..spreadUS microseconds (around the timeout)
	maxConns  = 2                // HostClient.MaxConns
	hangAfter = 30 * time.Second // watchdog per round
)

func TestClientTimeoutVsResponse(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	k := 0
	s := &fasthttp.Server{Handler: func(ctx *fasthttp.RequestCtx) {
		mu.Lock()
		k++
		d := offset(k)
		mu.Unlock()
		time.Sleep(d)
		ctx.SetBody(ctx.Path())
	}}
	go s.Serve(ln)
	defer s.Shutdown()
	hc := &fasthttp.HostClient{Addr: ln.Addr().String(), MaxConns: maxConns, MaxIdemponentCallAttempts: 1} // FILL: client fields
	for r := 0; r < rounds; r++ {
		done := watch(fmt.Sprintf("round %d: requests with timeouts", r))
		var wg sync.WaitGroup
		for c := 0; c < clients; c++ {
			wg.Add(1)
			go func(c int) {
				defer wg.Done()
				for i := 0; i < requests; i++ {
					req, resp := fasthttp.AcquireRequest(), fasthttp.AcquireResponse()
					path := fmt.Sprintf("/r%d-%d-%d", r, c, i)
					req.SetRequestURI("http://" + ln.Addr().String() + path)
					err := hc.DoTimeout(req, resp, time.Duration(timeoutUS)*time.Microsecond)
					if err == nil && string(resp.Body()) != path {
						fmt.Printf("WRONG-BODY: %s got %q\n", path, resp.Body())
						os.Exit(4)
					}
					fasthttp.ReleaseRequest(req)
					fasthttp.ReleaseResponse(resp)
				}
			}(c)
		}
		wg.Wait()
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
