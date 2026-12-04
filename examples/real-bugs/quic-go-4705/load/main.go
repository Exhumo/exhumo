// Load described in quic-go#4705: an http3.Server (v0.48.0) under heavy load, i.e. many
// client connections opening/closing while serving requests, and eventually closing the server.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
)

func atoi(i, d int) int {
	if len(os.Args) > i {
		if v, err := strconv.Atoi(os.Args[i]); err == nil {
			return v
		}
	}
	return d
}

func cert() (tls.Certificate, *x509.CertPool) {
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	t := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "localhost"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, DNSNames: []string{"localhost"},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, _ := x509.CreateCertificate(rand.Reader, t, t, &k.PublicKey, k)
	c, _ := x509.ParseCertificate(der)
	p := x509.NewCertPool()
	p.AddCert(c)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: k}, p
}

func main() {
	clients, reqs, waves := atoi(1, 4), atoi(2, 3), atoi(3, 3)
	fmt.Println("start", clients, reqs, waves)
	crt, pool := cert()
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "hello") })
	srv := &http3.Server{Handler: mux, TLSConfig: http3.ConfigureTLSConfig(&tls.Config{Certificates: []tls.Certificate{crt}})}
	go srv.Serve(udp)
	url := "https://" + udp.LocalAddr().String() + "/"
	var ok, bad atomic.Int64
	for w := 0; w < waves; w++ {
		var wg sync.WaitGroup
		for c := 0; c < clients; c++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				rt := &http3.RoundTripper{TLSClientConfig: &tls.Config{RootCAs: pool}, QUICConfig: &quic.Config{}}
				defer rt.Close()
				cl := &http.Client{Transport: rt, Timeout: 2 * time.Second}
				for i := 0; i < reqs; i++ {
					resp, err := cl.Get(url)
					if err != nil {
						bad.Add(1)
						continue
					}
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
					ok.Add(1)
				}
			}()
		}
		wg.Wait()
		fmt.Printf("wave %d ok=%d bad=%d\n", w, ok.Load(), bad.Load())
		time.Sleep(50 * time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	srv.Shutdown(ctx)
	srv.Close()
	fmt.Println("DONE no panic")
}
