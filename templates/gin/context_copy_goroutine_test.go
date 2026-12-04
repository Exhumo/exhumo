package h

// Exhumo focused harness (gin): handlers hand a copy of their *gin.Context (c.Copy()) to a goroutine that keeps
// using it after the handler returned, while short requests make the engine recycle contexts quickly.
// Families: use-after-release (pooled Context), map-no-lock (Keys), check-then-act.
// FILL (see INSTRUCTIONS.md): what the goroutine reads (Keys, Params, Request, query/form values) and the middleware.
import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

const (
	rounds    = 10
	clients   = 6
	requests  = 50
	spreadUS  = 2000             // the goroutine uses the copy 0..spreadUS microseconds after the handler returned
	hangAfter = 30 * time.Second // watchdog per round
)

func TestContextCopyGoroutine(t *testing.T) {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	var bg sync.WaitGroup
	var mu sync.Mutex
	n := 0
	r.GET("/u/:id", func(c *gin.Context) { // FILL: the issue's handler / middleware
		c.Set("id", c.Param("id"))
		cp := c.Copy()
		mu.Lock()
		n++
		d := offset(n)
		mu.Unlock()
		bg.Add(1)
		go func() {
			defer bg.Done()
			time.Sleep(d)
			id, _ := cp.Get("id")
			if id != cp.Param("id") || cp.Request.URL.Path != "/u/"+cp.Param("id") {
				fmt.Printf("STALE-COPY: key %v param %q path %q\n", id, cp.Param("id"), cp.Request.URL.Path)
				os.Exit(4)
			}
		}()
		c.String(200, "ok")
	})
	ts := httptest.NewServer(r)
	defer ts.Close()
	for round := 0; round < rounds; round++ {
		done := watch(fmt.Sprintf("round %d: requests with goroutines on copies", round))
		var wg sync.WaitGroup
		for cl := 0; cl < clients; cl++ {
			wg.Add(1)
			go func(cl int) {
				defer wg.Done()
				for i := 0; i < requests; i++ {
					resp, err := http.Get(fmt.Sprintf("%s/u/%d-%d-%d", ts.URL, round, cl, i))
					if err == nil {
						io.Copy(io.Discard, resp.Body)
						resp.Body.Close()
					}
				}
			}(cl)
		}
		wg.Wait()
		bg.Wait()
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
