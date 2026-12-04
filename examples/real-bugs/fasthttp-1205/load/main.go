// Load described in fasthttp#1205 (v1.33.0, production "dsp" service): handlers derive a
// context from *fasthttp.RequestCtx (context.WithCancel/WithTimeout(ctx)), under concurrent
// request traffic. Reported panic: nil deref in RequestCtx.Done called from context.propagateCancel.
package main

import (
	"context"
	"fmt"
	"net"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/valyala/fasthttp"
)

func atoi(i, d int) int {
	if len(os.Args) > i {
		if v, err := strconv.Atoi(os.Args[i]); err == nil {
			return v
		}
	}
	return d
}

func main() {
	clients, reqs, closeConn := atoi(1, 8), atoi(2, 50), atoi(3, 1)
	fmt.Println("start", clients, reqs)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	h := func(ctx *fasthttp.RequestCtx) {
		c, cancel := context.WithTimeout(ctx, 100*time.Millisecond) // per-request deadline for a backend call
		defer cancel()
		select {
		case <-c.Done():
		default:
		}
		ctx.WriteString("ok")
	}
	srv := &fasthttp.Server{Handler: h}
	go srv.Serve(ln)
	addr := "http://" + ln.Addr().String() + "/bid"
	cl := &fasthttp.Client{}
	var wg sync.WaitGroup
	var mu sync.Mutex
	ok, bad := 0, 0
	for c := 0; c < clients; c++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < reqs; i++ {
				req, resp := fasthttp.AcquireRequest(), fasthttp.AcquireResponse()
				req.SetRequestURI(addr)
				if closeConn == 1 { // short-lived connections, as from many ad-exchange callers
					req.SetConnectionClose()
				}
				err := cl.Do(req, resp)
				st := resp.StatusCode()
				fasthttp.ReleaseRequest(req)
				fasthttp.ReleaseResponse(resp)
				mu.Lock()
				if err != nil || st != 200 {
					bad++
				} else {
					ok++
				}
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	time.Sleep(20 * time.Millisecond)
	fmt.Printf("ok=%d bad=%d\n", ok, bad)
	srv.Shutdown()
	fmt.Println("DONE no panic")
}
