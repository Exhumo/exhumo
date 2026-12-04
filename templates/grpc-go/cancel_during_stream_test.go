package h

// Exhumo focused harness (grpc-go): a streaming RPC is cancelled (context cancel / CloseSend) while the server is
// sending on it. Family: close-during-use (also retry-vs-cancel when the client retries).
// FILL (see INSTRUCTIONS.md): the streaming RPC of the issue (the health Watch stream is a stand-in: the server
// sends a message every time the serving status changes, and a goroutine toggles it), and the call options.
import (
	"context"
	"fmt"
	"net"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

const (
	rounds    = 40
	streams   = 4                // streams open on the same connection when the cancel happens
	spreadUS  = 3000             // the cancel lands 0..spreadUS microseconds after the streams start
	hangAfter = 20 * time.Second // watchdog per round
)

func TestCancelDuringStream(t *testing.T) {
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer()
	hs := health.NewServer()
	healthpb.RegisterHealthServer(srv, hs)
	go srv.Serve(lis)
	defer srv.Stop()
	stop := make(chan struct{})
	go func() { // server-side sends: toggle the status as fast as possible
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			st := healthpb.HealthCheckResponse_SERVING
			if i%2 == 1 {
				st = healthpb.HealthCheckResponse_NOT_SERVING
			}
			hs.SetServingStatus("", st)
			runtime.Gosched()
		}
	}()
	defer close(stop)
	cc, err := grpc.Dial(lis.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer cc.Close()
	cl := healthpb.NewHealthClient(cc)
	for r := 0; r < rounds; r++ {
		ctx, cancel := context.WithCancel(context.Background())
		var wg sync.WaitGroup
		for s := 0; s < streams; s++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				st, err := cl.Watch(ctx, &healthpb.HealthCheckRequest{}) // FILL: the issue's streaming RPC
				if err != nil {
					return
				}
				for {
					if _, err := st.Recv(); err != nil {
						return // expected after the cancel
					}
				}
			}()
		}
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: streams did not end after cancel", r))
		cancel()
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
