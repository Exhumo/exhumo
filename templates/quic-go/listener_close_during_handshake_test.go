package h

// Exhumo focused harness (quic-go): the listener (and its Transport, when the issue uses one) is closed while
// clients are dialing, so handshakes, Accept and Close interleave; Close is called from two goroutines at once.
// Families: double-close, close-during-use, hang-on-shutdown. (HTTP/3: the same window is http3.Server.Close
// during ListenAndServe / Serve; replace the listener with the http3 server.)
// The quic-go API changes between releases: adapt the calls marked API.
// FILL (see INSTRUCTIONS.md): the listener kind of the issue (ListenAddr, ListenAddrEarly, Transport.Listen,
// http3.Server) and its config.
import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"math/big"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
)

const (
	rounds    = 20
	dialers   = 4
	spreadUS  = 5000             // the listener closes 0..spreadUS microseconds after the dialers start
	hangAfter = 20 * time.Second // watchdog per round
)

func TestListenerCloseDuringHandshake(t *testing.T) {
	stls, ctls := tlsConfs(t)
	for r := 0; r < rounds; r++ {
		ln, err := quic.ListenAddr("127.0.0.1:0", stls, &quic.Config{}) // FILL: listener kind and config (API)
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			for {
				c, err := ln.Accept(context.Background())
				if err != nil {
					return
				}
				go func() { time.Sleep(time.Millisecond); c.CloseWithError(0, "") }()
			}
		}()
		var wg sync.WaitGroup
		for d := 0; d < dialers; d++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for k := 0; k < 10; k++ {
					ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
					c, err := quic.DialAddr(ctx, ln.Addr().String(), ctls, &quic.Config{HandshakeIdleTimeout: 500 * time.Millisecond})
					cancel()
					if err != nil {
						return
					}
					c.CloseWithError(0, "")
				}
			}()
		}
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: listener Close during handshakes", r))
		var cw sync.WaitGroup
		cw.Add(1)
		go func() { defer cw.Done(); ln.Close() }()
		ln.Close()
		cw.Wait()
		wg.Wait()
		done()
	}
}

func tlsConfs(t *testing.T) (*tls.Config, *tls.Config) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{"localhost"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
	return &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"exhumo"}},
		&tls.Config{InsecureSkipVerify: true, NextProtos: []string{"exhumo"}}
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
