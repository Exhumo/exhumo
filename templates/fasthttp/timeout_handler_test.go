package h

// Exhumo focused harness (fasthttp): a handler wrapped in TimeoutHandler runs about as long as the timeout, so the
// library answers the timeout while the handler goroutine still uses its RequestCtx. Families: use-after-release
// (the context recycled while the late handler still runs), timer-reset.
// FILL (see INSTRUCTIONS.md): the wrapper the issue uses (TimeoutHandler, TimeoutWithCodeHandler, ctx.TimeoutError)
// and what the handler touches.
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
	requests  = 50               // per client and round
	timeoutUS = 1000             // TimeoutHandler timeout
	spreadUS  = 2000             // the handler works 0..spreadUS microseconds (around the timeout)
	hangAfter = 30 * time.Second // watchdog per round
)

func TestTimeoutHandler(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var n int64
	var mu sync.Mutex
	h := func(ctx *fasthttp.RequestCtx) { // FILL: what the issue's handler does with ctx
		mu.Lock()
		n++
		d := offset(int(n))
		mu.Unlock()
		time.Sleep(d)
		ctx.SetBodyString(string(ctx.Path()))
		_ = ctx.UserValue("k")
	}
	s := &fasthttp.Server{Handler: fasthttp.TimeoutHandler(h, time.Duration(timeoutUS)*time.Microsecond, "timeout")}
	go s.Serve(ln)
	defer s.Shutdown()
	for r := 0; r < rounds; r++ {
		done := watch(fmt.Sprintf("round %d: requests through TimeoutHandler", r))
		var wg sync.WaitGroup
		for c := 0; c < clients; c++ {
			wg.Add(1)
			go func(c int) {
				defer wg.Done()
				for i := 0; i < requests; i++ {
					req, resp := fasthttp.AcquireRequest(), fasthttp.AcquireResponse()
					path := fmt.Sprintf("/p%d-%d", c, i)
					req.SetRequestURI("http://" + ln.Addr().String() + path)
					if err := fasthttp.DoTimeout(req, resp, 5*time.Second); err == nil && resp.StatusCode() == 200 && string(resp.Body()) != path {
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
