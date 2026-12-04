package h

// Exhumo focused harness (gin): http.Server.Shutdown of a gin engine while requests (including streamed
// responses) are in flight. Families: close-during-use, hang-on-shutdown.
// FILL (see INSTRUCTIONS.md): the engine's middleware and the handler (streaming, SSE, file, proxy) of the issue.
import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

const (
	rounds    = 15
	clients   = 6
	spreadUS  = 20000            // Shutdown lands 0..spreadUS microseconds into the traffic
	hangAfter = 30 * time.Second // watchdog per round
)

func TestShutdownDuringRequests(t *testing.T) {
	gin.SetMode(gin.ReleaseMode)
	for r := 0; r < rounds; r++ {
		e := gin.New()
		e.GET("/s", func(c *gin.Context) { // FILL: the issue's handler
			i := 0
			c.Stream(func(w io.Writer) bool { fmt.Fprintf(w, "%d\n", i); i++; return i < 20 })
		})
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		srv := &http.Server{Handler: e}
		go srv.Serve(ln)
		stop := make(chan struct{})
		var wg sync.WaitGroup
		for c := 0; c < clients; c++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				hc := &http.Client{Timeout: time.Second}
				for {
					select {
					case <-stop:
						return
					default:
					}
					resp, err := hc.Get("http://" + ln.Addr().String() + "/s")
					if err != nil {
						time.Sleep(time.Millisecond)
						continue
					}
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
			}()
		}
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: Shutdown during requests", r))
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		srv.Shutdown(ctx)
		cancel()
		close(stop)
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
