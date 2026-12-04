package h

// Exhumo focused harness (etcd): watchers stream events while writers write and a compactor compacts right behind
// them; every watcher checks that revisions only go up and that a compaction is reported as such (no silent gap).
// Families: maintenance-vs-op, hang-on-shutdown (a watcher that never gets its events or its close).
// FILL (see INSTRUCTIONS.md): watch options (prefix, start revision, progress notify, fragment) and the check that
// shows the reported symptom.
import (
	"context"
	"fmt"
	"net/url"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	clientv3 "go.etcd.io/etcd/client/v3"
	"go.etcd.io/etcd/server/v3/embed"
)

const (
	watchers  = 4
	writes    = 300
	spreadUS  = 2000             // compaction pauses 0..spreadUS microseconds
	hangAfter = 60 * time.Second // watchdog for the whole run
)

func TestWatchDuringCompaction(t *testing.T) {
	cfg := embed.NewConfig()
	cfg.Dir = t.TempDir()
	cu, _ := url.Parse("http://127.0.0.1:0")
	pu, _ := url.Parse("http://127.0.0.1:0")
	cfg.ListenClientUrls, cfg.AdvertiseClientUrls = []url.URL{*cu}, []url.URL{*cu}
	cfg.ListenPeerUrls, cfg.AdvertisePeerUrls = []url.URL{*pu}, []url.URL{*pu}
	cfg.InitialCluster = cfg.Name + "=" + pu.String()
	cfg.LogLevel = "error"
	e, err := embed.StartEtcd(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	<-e.Server.ReadyNotify()
	cl, err := clientv3.New(clientv3.Config{Endpoints: []string{e.Clients[0].Addr().String()}, DialTimeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	done := watch("watchers during compaction")
	ctx, cancel := context.WithCancel(context.Background())
	var ww sync.WaitGroup
	for w := 0; w < watchers; w++ {
		ww.Add(1)
		go func(w int) {
			defer ww.Done()
			var last int64
			for resp := range cl.Watch(ctx, "k", clientv3.WithPrefix(), clientv3.WithRev(int64(1+w))) { // FILL: watch options
				if resp.CompactRevision != 0 {
					return // reported compaction: the watcher would re-watch from CompactRevision
				}
				for _, ev := range resp.Events {
					if ev.Kv.ModRevision <= last {
						fmt.Printf("WATCH-ORDER: watcher %d got revision %d after %d\n", w, ev.Kv.ModRevision, last)
						os.Exit(4)
					}
					last = ev.Kv.ModRevision
				}
			}
		}(w)
	}
	var cw sync.WaitGroup
	cw.Add(1)
	go func() { // compactor right behind the writer
		defer cw.Done()
		for i := 0; ctx.Err() == nil; i++ {
			if r, err := cl.Get(ctx, "k0"); err == nil && r.Header.Revision > 3 {
				cl.Compact(ctx, r.Header.Revision-2)
			}
			time.Sleep(offset(i))
		}
	}()
	for i := 0; i < writes; i++ {
		cl.Put(context.Background(), fmt.Sprintf("k%d", i%7), fmt.Sprint(i))
	}
	cancel()
	ww.Wait()
	cw.Wait()
	done()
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
