// Package capture defines the on-disk format written by the sidecar and read by the replay stub.
//
// File = gzip( magic "DCAP1\n" , record* ). Record = uvarint(len) + body, body =
//
//	kind byte  (K_IN inbound request to the service, K_HTTP / K_KV dependency call)
//	rid  str   (request id; "" if the call could not be attributed)
//	dep  str   (dependency name, e.g. "pricing", "kv")
//	seq  uvarint (order of this call among calls of the same (rid, dep), as seen by the sidecar)
//	conn uvarint (sidecar-side connection id: lets us reason about pools / pipelining)
//	t0   uvarint (ns since capture start, when the request reached the sidecar)
//	lat  uvarint (ns, request fully received -> response fully received from upstream)
//	req  bytes   (normalized request: "GET /price/i3" + body, KV command without the rid tag)
//	resp bytes   (raw response: "200\n<body>" for HTTP, the response line for KV)
//	hdr  bytes   OPTIONAL trailing field (security fork): "Name: value\n" lines of recorded headers.
//	             Written only when non-empty, so files without headers are byte-identical to DCAP1, and
//	             older readers ignore it (they stop after resp).
//
// str/bytes = uvarint(len) + data. Everything is little and boring on purpose.
package capture

import (
	"bufio"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"sync"
	"time"
)

const (
	KIn   byte = 'I'
	KHTTP byte = 'H'
	KKV   byte = 'K'
)

type Rec struct {
	Kind      byte
	RID, Dep  string
	Seq, Conn uint64
	T0, Lat   time.Duration
	Req, Resp []byte
	Hdr       []byte // optional recorded headers ("Name: value\n" lines); redacted like everything else
}

const magic = "DCAP1\n"

func (r *Rec) marshal(b []byte) []byte {
	b = append(b, r.Kind)
	b = binary.AppendUvarint(b, uint64(len(r.RID)))
	b = append(b, r.RID...)
	b = binary.AppendUvarint(b, uint64(len(r.Dep)))
	b = append(b, r.Dep...)
	b = binary.AppendUvarint(b, r.Seq)
	b = binary.AppendUvarint(b, r.Conn)
	b = binary.AppendUvarint(b, uint64(r.T0))
	b = binary.AppendUvarint(b, uint64(r.Lat))
	b = binary.AppendUvarint(b, uint64(len(r.Req)))
	b = append(b, r.Req...)
	b = binary.AppendUvarint(b, uint64(len(r.Resp)))
	b = append(b, r.Resp...)
	if len(r.Hdr) > 0 {
		b = binary.AppendUvarint(b, uint64(len(r.Hdr)))
		b = append(b, r.Hdr...)
	}
	return b
}

// Writer is safe for concurrent use; Add never blocks on disk (records go through a buffered channel).
type Writer struct {
	ch    chan *Rec
	done  chan struct{}
	start time.Time
	Bytes int64 // compressed bytes written (after Close)
	Raw   int64 // uncompressed record bytes
	N     int64
	Drop  int64
	mu    sync.Mutex
	// Redact, if set, is applied to every record on the writer goroutine, before marshalling: sensitive
	// data never reaches the disk and the hot path pays nothing (privacy-by-design capture).
	Redact func(*Rec)
}

func Create(path string) (*Writer, error) { return CreateRedacted(path, nil) }

// CreateRedacted is Create with a redaction hook run on the writer goroutine (see Writer.Redact).
func CreateRedacted(path string, redact func(*Rec)) (*Writer, error) {
	f, err := os.Create(path)
	if err != nil {
		return nil, err
	}
	w := &Writer{ch: make(chan *Rec, 65536), done: make(chan struct{}), start: time.Now(), Redact: redact}
	go func() {
		cw := &countW{w: f}
		gz, _ := gzip.NewWriterLevel(cw, gzip.BestSpeed)
		bw := bufio.NewWriterSize(gz, 1<<16)
		bw.WriteString(magic)
		var buf []byte
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		for {
			select {
			case r, ok := <-w.ch:
				if !ok {
					bw.Flush()
					gz.Close()
					f.Close()
					w.Bytes = cw.n
					close(w.done)
					return
				}
				if w.Redact != nil {
					w.Redact(r)
				}
				buf = r.marshal(buf[:0])
				var l [10]byte
				bw.Write(l[:binary.PutUvarint(l[:], uint64(len(buf)))])
				bw.Write(buf)
				w.Raw += int64(len(buf))
				w.N++
			case <-tick.C: // bound data loss on crash to ~1 s
				bw.Flush()
				gz.Flush()
			}
		}
	}()
	return w, nil
}

func (w *Writer) Since() time.Duration { return time.Since(w.start) }

// Add enqueues a record; if the queue is full the record is dropped (never slow down prod).
func (w *Writer) Add(r *Rec) {
	select {
	case w.ch <- r:
	default:
		w.mu.Lock()
		w.Drop++
		w.mu.Unlock()
	}
}

func (w *Writer) Close() { close(w.ch); <-w.done }

type countW struct {
	w io.Writer
	n int64
}

func (c *countW) Write(p []byte) (int, error) { n, err := c.w.Write(p); c.n += int64(n); return n, err }

// ReadFile reads a capture (gzip) or a raw slice (no gzip, same magic) into memory.
func ReadFile(path string) ([]*Rec, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	br := bufio.NewReader(f)
	var r io.Reader = br
	if h, _ := br.Peek(2); len(h) == 2 && h[0] == 0x1f && h[1] == 0x8b {
		gz, err := gzip.NewReader(br)
		if err != nil {
			return nil, err
		}
		r = gz
	}
	return Read(r)
}

func Read(r io.Reader) ([]*Rec, error) {
	br := bufio.NewReader(r)
	m := make([]byte, len(magic))
	if _, err := io.ReadFull(br, m); err != nil || string(m) != magic {
		return nil, errors.New("capture: bad magic")
	}
	var out []*Rec
	for {
		n, err := binary.ReadUvarint(br)
		if err == io.EOF {
			return out, nil
		}
		if err != nil {
			return out, err
		}
		b := make([]byte, n)
		if _, err := io.ReadFull(br, b); err != nil {
			return out, err // truncated tail (crash): keep what we have
		}
		rec, err := unmarshal(b)
		if err != nil {
			return out, err
		}
		out = append(out, rec)
	}
}

func unmarshal(b []byte) (*Rec, error) {
	r := &Rec{}
	bad := errors.New("capture: bad record")
	if len(b) < 1 {
		return nil, bad
	}
	r.Kind, b = b[0], b[1:]
	uv := func() uint64 {
		v, n := binary.Uvarint(b)
		if n <= 0 {
			b = nil
			return 0
		}
		b = b[n:]
		return v
	}
	bs := func() []byte {
		n := uv()
		if uint64(len(b)) < n {
			b = nil
			return nil
		}
		v := b[:n:n]
		b = b[n:]
		return v
	}
	r.RID = string(bs())
	r.Dep = string(bs())
	r.Seq, r.Conn = uv(), uv()
	r.T0, r.Lat = time.Duration(uv()), time.Duration(uv())
	r.Req, r.Resp = bs(), bs()
	if b != nil && len(b) > 0 {
		r.Hdr = bs()
	}
	if b == nil {
		return nil, bad
	}
	return r, nil
}

// WriteRaw writes records uncompressed (used for the incident slice shipped into the guest).
func WriteRaw(path string, recs []*Rec) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	bw := bufio.NewWriter(f)
	bw.WriteString(magic)
	var buf []byte
	for _, r := range recs {
		buf = r.marshal(buf[:0])
		var l [10]byte
		bw.Write(l[:binary.PutUvarint(l[:], uint64(len(buf)))])
		bw.Write(buf)
	}
	if err := bw.Flush(); err != nil {
		return err
	}
	return f.Close()
}
