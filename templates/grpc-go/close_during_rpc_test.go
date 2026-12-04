package h

// Exhumo focused harness (grpc-go): ClientConn.Close while RPCs are in flight. Family: close-during-use.
// FILL (see INSTRUCTIONS.md): the RPC the issue names (replace the health Check / Watch calls), the server and dial
// options the issue uses, and an assertion for the reported symptom if it is neither a panic nor a hang.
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
	rounds    = 30               // windows per run, a fresh ClientConn in each
	inflight  = 4                // RPC loops running when Close is called
	spreadUS  = 3000             // Close lands 0..spreadUS microseconds after the RPCs start
	useStream = true             // odd loops keep a server-streaming RPC (Watch) open across the Close
	hangAfter = 20 * time.Second // watchdog per round
)

func TestCloseDuringRPC(t *testing.T) {
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer() // FILL: server options from the issue
	healthpb.RegisterHealthServer(srv, health.NewServer())
	go srv.Serve(lis)
	defer srv.Stop()
	for r := 0; r < rounds; r++ {
		cc, err := grpc.Dial(lis.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials())) // FILL: dial options
		if err != nil {
			t.Fatal(err)
		}
		cl := healthpb.NewHealthClient(cc)
		var wg sync.WaitGroup
		start := make(chan struct{})
		for g := 0; g < inflight; g++ {
			wg.Add(1)
			go func(g int) {
				defer wg.Done()
				<-start
				for i := 0; i < 200; i++ {
					ctx, cancel := context.WithTimeout(context.Background(), time.Second)
					var err error
					if useStream && g%2 == 1 {
						var st healthpb.Health_WatchClient
						if st, err = cl.Watch(ctx, &healthpb.HealthCheckRequest{}); err == nil {
							_, err = st.Recv()
						}
					} else {
						_, err = cl.Check(ctx, &healthpb.HealthCheckRequest{}) // FILL: the issue's RPC
					}
					cancel()
					if err != nil {
						return // expected once Close ran (Canceled / Unavailable)
					}
				}
			}(g)
		}
		close(start)
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: ClientConn.Close with %d RPC loops in flight", r, inflight))
		cc.Close()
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
