// Load described in nats.go#1882: app with an embedded nats-server (v2.10.29) and nats.go v1.43.0;
// queue subscribers feed a channel; on graceful shutdown each subscription runs exactly the code
// from the issue (StatusChanged(SubscriptionClosed) -> sub.Drain() -> <-unsubCh -> close(msgCh)).
// mode 1 additionally drains the connection concurrently (typical app shutdown: nc.Drain()).
package main

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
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
	nsubs, loadMs, mode, rounds := atoi(1, 4), atoi(2, 50), atoi(3, 1), atoi(4, 3)
	fmt.Println("start", nsubs, loadMs, mode, rounds)
	ns, err := server.NewServer(&server.Options{Host: "127.0.0.1", Port: -1, NoSigs: true, NoLog: true})
	if err != nil {
		panic(err)
	}
	go ns.Start()
	if !ns.ReadyForConnections(5 * time.Second) {
		panic("server not ready")
	}
	for r := 0; r < rounds; r++ {
		nc, err := nats.Connect(ns.ClientURL())
		if err != nil {
			panic(err)
		}
		pub, _ := nats.Connect(ns.ClientURL())
		ctx, cancel := context.WithCancel(context.Background())
		type ent struct {
			sub   *nats.Subscription
			msgCh chan *nats.Msg
		}
		var ents []ent
		for i := 0; i < nsubs; i++ {
			msgCh := make(chan *nats.Msg, 16)
			subject := fmt.Sprintf("jobs.%d", i%2)
			sub, err := nc.QueueSubscribe(subject, "workers", func(msg *nats.Msg) {
				select {
				case msgCh <- msg:
				case <-ctx.Done():
					return
				}
			})
			if err != nil {
				panic(err)
			}
			ents = append(ents, ent{sub, msgCh})
			go func() { // consumer
				for m := range msgCh {
					_ = m
					time.Sleep(time.Millisecond)
				}
			}()
		}
		stopPub := make(chan struct{})
		go func() {
			for i := 0; ; i++ {
				select {
				case <-stopPub:
					return
				default:
				}
				pub.Publish(fmt.Sprintf("jobs.%d", i%2), []byte("x"))
				if i%20 == 0 {
					time.Sleep(time.Millisecond)
				}
			}
		}()
		time.Sleep(time.Duration(loadMs) * time.Millisecond)
		// graceful shutdown
		var wg sync.WaitGroup
		for _, e := range ents {
			wg.Add(1)
			go func(sub *nats.Subscription, msgCh chan *nats.Msg) {
				defer wg.Done()
				unsubCh := sub.StatusChanged(nats.SubscriptionClosed)
				if err := sub.Drain(); err != nil {
					fmt.Println("error draining subscription:", err)
				}
				<-unsubCh
				close(msgCh)
			}(e.sub, e.msgCh)
		}
		if mode == 1 {
			nc.Drain()
		}
		wg.Wait()
		close(stopPub)
		cancel()
		pub.Close()
		for !nc.IsClosed() && mode == 1 {
			time.Sleep(5 * time.Millisecond)
		}
		nc.Close()
		fmt.Printf("round %d clean\n", r)
	}
	ns.Shutdown()
	fmt.Println("DONE no panic")
}
