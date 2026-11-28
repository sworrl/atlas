package stream

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

// Control messages the client writes (one JSON object per line) on the
// bidirectional stream it opens after the session is established:
//
//	{"op":"want","keys":["t/naip/18/1/2",...],"etags":{"key":"etag"}}  high priority, in order
//	{"op":"predict","keys":[...]}   low priority; REPLACES any not-yet-started predictions
//	{"op":"cancel","keys":[...]}    drop queued/in-flight keys (in-flight results are discarded)
//
// The server writes frames (see frame.go) on the same stream, in completion order.
type ctrl struct {
	Op    string            `json:"op"`
	Keys  []string          `json:"keys"`
	ETags map[string]string `json:"etags"`
}

type WTServer struct {
	Src     Source
	Auth    func(r *http.Request) bool
	Workers int // per session

	Sessions atomic.Int64
	Frames   atomic.Int64
}

type session struct {
	mu        sync.Mutex
	cond      *sync.Cond
	want      []string
	predict   []string
	etags     map[string]string
	queued    map[string]bool
	cancelled map[string]bool
	inflight  map[string]context.CancelFunc
	closed    bool
}

func (s *session) push(keys []string, pred bool, etags map[string]string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if pred {
		// replace unstarted predictions
		for _, k := range s.predict {
			delete(s.queued, k)
		}
		s.predict = s.predict[:0]
	}
	for _, k := range keys {
		if s.queued[k] || s.inflight[k] != nil {
			if !pred {
				delete(s.cancelled, k)
			}
			continue
		}
		s.queued[k] = true
		delete(s.cancelled, k)
		if pred {
			s.predict = append(s.predict, k)
		} else {
			s.want = append(s.want, k)
		}
		if et := etags[k]; et != "" {
			s.etags[k] = et
		}
	}
	s.cond.Broadcast()
}

func (s *session) cancel(keys []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, k := range keys {
		if s.queued[k] {
			delete(s.queued, k)
			s.cancelled[k] = true // skip when popped
		}
		if c := s.inflight[k]; c != nil {
			c()
			s.cancelled[k] = true
		}
	}
}

// next blocks until a key is available: wants first, then predictions.
func (s *session) next() (string, string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for {
		if s.closed {
			return "", "", false
		}
		for len(s.want) > 0 {
			k := s.want[0]
			s.want = s.want[1:]
			if s.queued[k] {
				delete(s.queued, k)
				return k, s.etags[k], true
			}
		}
		for len(s.predict) > 0 {
			k := s.predict[0]
			s.predict = s.predict[1:]
			if s.queued[k] {
				delete(s.queued, k)
				return k, s.etags[k], true
			}
		}
		s.cond.Wait()
	}
}

func (w *WTServer) serveSession(sess *webtransport.Session) {
	w.Sessions.Add(1)
	defer w.Sessions.Add(-1)
	ctx := sess.Context()
	str, err := sess.AcceptStream(ctx)
	if err != nil {
		return
	}
	s := &session{etags: map[string]string{}, queued: map[string]bool{}, cancelled: map[string]bool{}, inflight: map[string]context.CancelFunc{}}
	s.cond = sync.NewCond(&s.mu)
	out := make(chan *Frame, 256)
	defer func() {
		s.mu.Lock()
		s.closed = true
		for _, c := range s.inflight {
			c()
		}
		s.cond.Broadcast()
		s.mu.Unlock()
	}()

	// writer: coalesce frames into large writes
	go func() {
		bw := bufio.NewWriterSize(str, 256<<10)
		for {
			select {
			case f := <-out:
				if WriteFrame(bw, f) != nil {
					sess.CloseWithError(0, "write")
					return
				}
				w.Frames.Add(1)
				if len(out) == 0 || bw.Buffered() > 192<<10 {
					if bw.Flush() != nil {
						return
					}
				}
			case <-ctx.Done():
				return
			}
		}
	}()

	n := w.Workers
	if n <= 0 {
		n = 24
	}
	for i := 0; i < n; i++ {
		go func() {
			for {
				k, et, ok := s.next()
				if !ok {
					return
				}
				tctx, cancel := context.WithCancel(ctx)
				s.mu.Lock()
				s.inflight[k] = cancel
				s.mu.Unlock()
				f := Resolve(tctx, w.Src, k, et)
				cancel()
				s.mu.Lock()
				delete(s.inflight, k)
				skip := s.cancelled[k]
				delete(s.cancelled, k)
				delete(s.etags, k)
				s.mu.Unlock()
				if skip {
					continue
				}
				select {
				case out <- f:
				case <-ctx.Done():
					return
				}
			}
		}()
	}

	// reader: control messages
	dec := json.NewDecoder(bufio.NewReaderSize(str, 64<<10))
	for {
		var m ctrl
		if err := dec.Decode(&m); err != nil {
			return
		}
		if len(m.Keys) > 4096 {
			m.Keys = m.Keys[:4096]
		}
		switch m.Op {
		case "want":
			s.push(m.Keys, false, m.ETags)
		case "predict":
			s.push(m.Keys, true, m.ETags)
		case "cancel":
			s.cancel(m.Keys)
		}
	}
}

// CertLoader serves the TLS cert from files, reloading when they change
// (the lego renewal hook rewrites them).
type CertLoader struct {
	Cert, Key string
	mu        sync.Mutex
	cur       *tls.Certificate
	mtime     time.Time
	checked   time.Time
}

func (c *CertLoader) Get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cur != nil && time.Since(c.checked) < time.Minute {
		return c.cur, nil
	}
	c.checked = time.Now()
	fi, err := os.Stat(c.Cert)
	if err == nil && c.cur != nil && fi.ModTime().Equal(c.mtime) {
		return c.cur, nil
	}
	cert, err := tls.LoadX509KeyPair(c.Cert, c.Key)
	if err != nil {
		if c.cur != nil {
			return c.cur, nil
		}
		return nil, err
	}
	c.cur = &cert
	if fi != nil {
		c.mtime = fi.ModTime()
	}
	return c.cur, nil
}

// ListenH3 serves `h` over HTTP/3 on addr (UDP) and upgrades /wt to a
// WebTransport tile session. It also answers plain HTTP/3 for every atlas
// route, so H3 clients can talk to atlasd directly on this port.
func ListenH3(ctx context.Context, addr string, certs *CertLoader, h http.Handler, wt *WTServer) error {
	if _, err := certs.Get(nil); err != nil {
		return err
	}
	tlsConf := http3.ConfigureTLSConfig(&tls.Config{
		GetCertificate: certs.Get,
		MinVersion:     tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{
			tls.X25519MLKEM768,
			tls.X25519,
			tls.CurveP256,
		},
	})
	h3 := &http3.Server{
		Addr:      addr,
		TLSConfig: tlsConf,
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			MaxIdleTimeout:                   2 * time.Minute,
			KeepAlivePeriod:                  20 * time.Second,
			MaxIncomingStreams:               4096,
			InitialStreamReceiveWindow:       4 << 20,
			MaxStreamReceiveWindow:           16 << 20,
			InitialConnectionReceiveWindow:   8 << 20,
			MaxConnectionReceiveWindow:       64 << 20,
			Allow0RTT:                        true,
		},
	}
	webtransport.ConfigureHTTP3Server(h3)
	srv := &webtransport.Server{H3: h3, CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/wt", func(rw http.ResponseWriter, r *http.Request) {
		if wt.Auth != nil && !wt.Auth(r) {
			rw.WriteHeader(401)
			return
		}
		sess, err := srv.Upgrade(rw, r)
		if err != nil {
			log.Printf("webtransport upgrade: %v", err)
			rw.WriteHeader(500)
			return
		}
		go wt.serveSession(sess)
	})
	mux.Handle("/", h)
	h3.Handler = mux
	go func() {
		<-ctx.Done()
		srv.Close()
	}()
	log.Printf("atlasd HTTP/3 + WebTransport on udp %s", addr)
	return srv.ListenAndServe()
}
