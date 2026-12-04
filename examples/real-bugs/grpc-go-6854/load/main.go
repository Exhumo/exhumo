// Load described in grpc-go#6854: a server under steady unary RPC traffic is shut down with
// GracefulStop (as a GKE pod is on rollout); panics "right after the GracefulStop".
// The stack's top frame (serveStreams.func2, the worker-channel send) implies NumStreamWorkers.
package main

import (
	"context"
	"fmt"
	"net"
	"os"
	"runtime"
	"strconv"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

func atoi(i int, d int) int {
	if len(os.Args) > i {
		if v, err := strconv.Atoi(os.Args[i]); err == nil {
			return v
		}
	}
	return d
}

func main() {
	rounds, clients, workers := atoi(1, 10), atoi(2, 8), atoi(3, 4)
	fmt.Println("start", rounds, clients, workers)
	for r := 0; r < rounds; r++ {
		lis, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			panic(err)
		}
		s := grpc.NewServer(grpc.NumStreamWorkers(uint32(workers)))
		healthpb.RegisterHealthServer(s, health.NewServer())
		go s.Serve(lis)
		ctx, cancel := context.WithCancel(context.Background())
		var wg sync.WaitGroup
		var mu sync.Mutex
		ok := 0
		for c := 0; c < clients; c++ {
			cc, err := grpc.Dial(lis.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
			if err != nil {
				panic(err)
			}
			defer cc.Close()
			cl := healthpb.NewHealthClient(cc)
			for g := 0; g < 2; g++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for ctx.Err() == nil {
						rctx, rc := context.WithTimeout(ctx, 200*time.Millisecond)
						if _, err := cl.Check(rctx, &healthpb.HealthCheckRequest{}); err != nil {
							time.Sleep(10 * time.Millisecond)
						} else {
							mu.Lock(); ok++; mu.Unlock()
						}
						rc()
					}
				}()
			}
		}
		t0 := time.Now()
		fmt.Printf("round %d load start\n", r)
		time.Sleep(time.Duration(atoi(4, 20)) * time.Millisecond)
		mu.Lock(); fmt.Printf("round %d gracefulstop after %v ok=%d\n", r, time.Since(t0), ok); mu.Unlock()
		done := make(chan struct{})
		go func() {
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				// common shutdown pattern: GracefulStop bounded by a deadline, then hard Stop
				fmt.Println("graceful deadline passed: calling Stop()")
				s.Stop()
			}
			select {
			case <-done:
			case <-time.After(150 * time.Second):
				buf := make([]byte, 1<<20)
				n := runtime.Stack(buf, true)
				fmt.Printf("WATCHDOG: GracefulStop hung\n%s\n", buf[:n])
				os.Exit(3)
			}
		}()
		s.GracefulStop()
		close(done)
		cancel()
		wg.Wait()
		fmt.Printf("round %d ok=%d\n", r, ok)
	}
	fmt.Println("DONE no panic")
}
