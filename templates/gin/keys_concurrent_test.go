package h

// Exhumo focused harness (gin): one request's *gin.Context is used from several goroutines at once (c.Set / c.Get /
// c.Keys / c.Error / c.Value), as a handler that fans out work does. Families: map-no-lock, lost-update.
// FILL (see INSTRUCTIONS.md): the Context methods the issue's code calls concurrently.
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
	fanout    = 4                // goroutines per request using the same Context
	requests  = 40               // per round
	spreadUS  = 200              // each goroutine starts 0..spreadUS microseconds late
	hangAfter = 30 * time.Second // watchdog per round
)

func TestKeysConcurrent(t *testing.T) {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.GET("/k", func(c *gin.Context) {
		var wg sync.WaitGroup
		for g := 0; g < fanout; g++ {
			wg.Add(1)
			go func(g int) {
				defer wg.Done()
				time.Sleep(offset(g * 31))
				for i := 0; i < 20; i++ { // FILL: the Context methods the issue uses
					c.Set(fmt.Sprintf("k%d", g), i)
					c.Get(fmt.Sprintf("k%d", (g+1)%fanout))
					_ = c.Value("k0")
				}
			}(g)
		}
		wg.Wait()
		for g := 0; g < fanout; g++ {
			if v, ok := c.Get(fmt.Sprintf("k%d", g)); !ok || v != 19 {
				fmt.Printf("LOST-UPDATE: key k%d = %v (ok %v), want 19\n", g, v, ok)
				os.Exit(4)
			}
		}
		c.String(200, "ok")
	})
	ts := httptest.NewServer(r)
	defer ts.Close()
	for round := 0; round < rounds; round++ {
		done := watch(fmt.Sprintf("round %d", round))
		for i := 0; i < requests; i++ {
			resp, err := http.Get(ts.URL + "/k")
			if err == nil {
				io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
			}
		}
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
