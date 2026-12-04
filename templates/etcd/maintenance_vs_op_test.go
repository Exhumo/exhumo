package h

// Exhumo focused harness (etcd): an embedded single-member etcd under client traffic while maintenance runs
// (Compact, Defrag, Snapshot, and a low snapshot threshold so the server snapshots by itself). The op mix is
// weighted toward maintenance (maintShare), which is what makes the window frequent.
// Families: maintenance-vs-op, check-then-act. For multi-member issues (leader snapshot to a follower), run three
// members in one process (embed, peer URLs on loopback) and stop/restart one of them inside the round.
// FILL (see INSTRUCTIONS.md): the maintenance call(s) of the issue, the client operations, server config fields.
import (
	"context"
	"fmt"
	"io"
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
	clients    = 4
	ops        = 150              // per client
	maintShare = 7                // out of 10 ops of the maintenance goroutine: defrag/compact/snapshot
	snapCount  = 20               // embed.Config.SnapshotCount: the server snapshots every snapCount writes
	spreadUS   = 2000             // pauses 0..spreadUS microseconds between maintenance ops
	hangAfter  = 60 * time.Second // watchdog for the whole run
)

func TestMaintenanceVsOp(t *testing.T) {
	cfg := embed.NewConfig()
	cfg.Dir = t.TempDir()
	cu, _ := url.Parse("http://127.0.0.1:0")
	pu, _ := url.Parse("http://127.0.0.1:0")
	cfg.ListenClientUrls, cfg.AdvertiseClientUrls = []url.URL{*cu}, []url.URL{*cu}
	cfg.ListenPeerUrls, cfg.AdvertisePeerUrls = []url.URL{*pu}, []url.URL{*pu}
	cfg.InitialCluster = cfg.Name + "=" + pu.String()
	cfg.SnapshotCount = snapCount
	cfg.LogLevel = "error"
	// FILL: server config fields from the issue (quota, auto-compaction, ...)
	e, err := embed.StartEtcd(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	select {
	case <-e.Server.ReadyNotify():
	case <-time.After(30 * time.Second):
		t.Fatal("etcd not ready")
	}
	ep := e.Clients[0].Addr().String()
	cl, err := clientv3.New(clientv3.Config{Endpoints: []string{ep}, DialTimeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	done := watch("traffic + maintenance")
	ctx := context.Background()
	stop := make(chan struct{})
	var mw sync.WaitGroup
	mw.Add(1)
	go func() { // maintenance
		defer mw.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			if i%10 < maintShare {
				switch i % 3 { // FILL: the issue's maintenance operation(s)
				case 0:
					cl.Defragment(ctx, ep)
				case 1:
					if r, err := cl.Get(ctx, "k0"); err == nil && r.Header.Revision > 2 {
						cl.Compact(ctx, r.Header.Revision-1)
					}
				default:
					if rc, err := cl.Snapshot(ctx); err == nil {
						io.Copy(io.Discard, rc)
						rc.Close()
					}
				}
			} else {
				cl.Status(ctx, ep)
			}
			time.Sleep(offset(i))
		}
	}()
	var wg sync.WaitGroup
	for c := 0; c < clients; c++ {
		wg.Add(1)
		go func(c int) {
			defer wg.Done()
			for i := 0; i < ops; i++ { // FILL: the issue's client operations
				k := fmt.Sprintf("k%d", i%5)
				switch i % 4 {
				case 0, 1:
					cl.Put(ctx, k, fmt.Sprintf("v%d-%d", c, i))
				case 2:
					cl.Get(ctx, k)
				default:
					cl.Delete(ctx, k)
				}
			}
		}(c)
	}
	wg.Wait()
	close(stop)
	mw.Wait()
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
