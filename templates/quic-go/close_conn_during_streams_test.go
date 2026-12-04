package h

// Exhumo focused harness (quic-go): a connection is closed (CloseWithError, or the peer goes away) while streams are
// being opened, written and read on it. Families: close-during-use (packet packing / stream frames after close),
// double-close (both ends closing at once), hang-on-shutdown.
// The quic-go API changes between releases (Connection interface up to v0.5x, *Conn later): adapt the few calls
// marked API if the version under test differs.
// FILL (see INSTRUCTIONS.md): the quic.Config of the issue (0-RTT, datagrams, keep-alive, idle timeout) and the
// stream traffic.
import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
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
	streams   = 4                // streams in flight when the close happens
	closeBoth = true             // the server closes its side too, at the same moment
	spreadUS  = 3000             // the close lands 0..spreadUS microseconds after the streams start
	hangAfter = 20 * time.Second // watchdog per round
)

func TestCloseConnDuringStreams(t *testing.T) {
	stls, ctls := tlsConfs(t)
	ln, err := quic.ListenAddr("127.0.0.1:0", stls, &quic.Config{}) // FILL: server quic.Config
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	srvConns := make(chan quic.Connection, rounds) // API
	go func() {
		for {
			c, err := ln.Accept(context.Background())
			if err != nil {
				return
			}
			srvConns <- c
			go func() { // echo every stream
				for {
					s, err := c.AcceptStream(context.Background())
					if err != nil {
						return
					}
					go func() { io.Copy(s, s); s.Close() }()
				}
			}()
		}
	}()
	for r := 0; r < rounds; r++ {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		conn, err := quic.DialAddr(ctx, ln.Addr().String(), ctls, &quic.Config{}) // FILL: client quic.Config
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		sc := <-srvConns
		var wg sync.WaitGroup
		for i := 0; i < streams; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for k := 0; k < 50; k++ {
					s, err := conn.OpenStreamSync(context.Background())
					if err != nil {
						return
					}
					if _, err := s.Write(make([]byte, 1500)); err != nil {
						return
					}
					s.Close()
					if _, err := io.ReadAll(s); err != nil {
						return
					}
				}
			}()
		}
		time.Sleep(offset(r))
		done := watch(fmt.Sprintf("round %d: close with streams in flight", r))
		if closeBoth {
			go sc.CloseWithError(0, "server bye")
		}
		conn.CloseWithError(0, "bye")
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
