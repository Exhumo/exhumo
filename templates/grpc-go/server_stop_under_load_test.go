package h

// Exhumo focused harness (grpc-go): the server is shut down while clients keep sending RPCs. Families:
// send-on-closed (stream workers, handler goroutines), double-close (GracefulStop and Stop together), hang-on-shutdown.
// FILL (see INSTRUCTIONS.md): the server options of the issue, the RPC, and the shutdown sequence (shutdownMode).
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
	rounds        = 20
	clients       = 4                // client connections
	loopsPerConn  = 2                // RPC loops per connection
	streamWorkers = 4                // grpc.NumStreamWorkers(n) on the server; 0 = not set
	spreadUS      = 20000            // the shutdown starts 0..spreadUS microseconds into the traffic
	shutdownMode  = "graceful+stop"  // "graceful" | "stop" | "graceful+stop" (both at once) | "graceful-then-stop"
	hangAfter     = 30 * time.Second // watchdog per shutdown
)

func TestServerStopUnderLoad(t *testing.T) {
	for r := 0; r < rounds; r++ {
		lis, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		var opts []grpc.ServerOption // FILL: server options from the issue
		if streamWorkers > 0 {
			opts = append(opts, grpc.NumStreamWorkers(streamWorkers))
		}
		srv := grpc.NewServer(opts...)
		healthpb.RegisterHealthServer(srv, health.NewServer())
		go srv.Serve(lis)
		ctx, cancel := context.WithCancel(context.Background())
		var wg sync.WaitGroup
		var ccs []*grpc.ClientConn
		for c := 0; c < clients; c++ {
			cc, err := grpc.Dial(lis.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
			if err != nil {
				t.Fatal(err)
			}
			ccs = append(ccs, cc)
			cl := healthpb.NewHealthClient(cc)
			for g := 0; g < loopsPerConn; g++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for ctx.Err() == nil {
						rctx, rc := context.WithTimeout(ctx, 200*time.Millisecond)
						if _, err := cl.Check(rctx, &healthpb.HealthCheckRequest{}); err != nil { // FILL: the issue's RPC
							time.Sleep(time.Millisecond)
						}
						rc()
					}
				}()
			}
		}
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: server shutdown (%s)", r, shutdownMode))
		switch shutdownMode {
		case "graceful":
			srv.GracefulStop()
		case "stop":
			srv.Stop()
		case "graceful-then-stop":
			go func() { time.Sleep(offset(r + 1)); srv.Stop() }()
			srv.GracefulStop()
		default: // both at once
			var sw sync.WaitGroup
			sw.Add(1)
			go func() { defer sw.Done(); srv.GracefulStop() }()
			srv.Stop()
			sw.Wait()
		}
		done()
		cancel()
		wg.Wait()
		for _, cc := range ccs {
			cc.Close()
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
