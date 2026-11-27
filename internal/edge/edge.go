package edge

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/protomaps/go-pmtiles/pmtiles"
	"golang.org/x/sync/singleflight"

	"github.com/sworrl/atlas/internal/stream"
)

type Config struct {
	Upstream   string   // https://atlas.example.com
	Key        string   // tiles:read key for upstream
	Dir        string   // local store
	CapBytes   int64    // disk cap
	RAMBytes   int64    // RAM cap
	Region     []float64 // w,s,e,n (sync area)
	RegionZMin int
	RegionZMax int
	Layers     []string // region-synced layers: "t/usgs-topo", "v/osm", ...
	PMTilesSet string   // vector set mirrored as a regional PMTiles file ("" = none)
	PMTilesMaxZ int
	SyncWindow [2]int        // local hours [start,end) for bulk sync
	SyncEvery  time.Duration // delta check interval
	// Paused, if set, is consulted before every sync step (e.g. SpectraNode
	// satellite passes: never load the host around a recording).
	Paused func() bool
}

type Edge struct {
	cfg    Config
	disk   *Disk
	ram    *RAM
	client *http.Client
	sf     singleflight.Group
	pm     atomic.Pointer[pmtiles.Server]
	proxy  *httputil.ReverseProxy

	Served, FromRAM, FromDisk, FromPM, FromUp, UpErr atomic.Int64
	syncState atomic.Value // string
	forcing   atomic.Bool
}

func New(cfg Config) (*Edge, error) {
	d, err := OpenDisk(cfg.Dir, cfg.CapBytes)
	if err != nil {
		return nil, err
	}
	tr := &http.Transport{ForceAttemptHTTP2: true, MaxIdleConnsPerHost: 64, IdleConnTimeout: 5 * time.Minute}
	e := &Edge{cfg: cfg, disk: d, ram: NewRAM(cfg.RAMBytes), client: &http.Client{Transport: tr, Timeout: 120 * time.Second}}
	u, err := url.Parse(cfg.Upstream)
	if err != nil {
		return nil, err
	}
	e.proxy = &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(u)
			r.Out.Host = u.Host
			if r.In.Header.Get("X-Atlas-Key") == "" && r.In.URL.Query().Get("key") == "" {
				r.Out.Header.Set("X-Atlas-Key", cfg.Key)
			}
		},
		Transport:     tr,
		FlushInterval: -1,
	}
	// pmtiles library (regional extract) uses http.DefaultClient: give it the key.
	http.DefaultClient.Transport = keyTransport{key: cfg.Key, base: tr}
	e.syncState.Store("idle")
	e.openPM()
	return e, nil
}

type keyTransport struct {
	key  string
	base http.RoundTripper
}

func (k keyTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("X-Atlas-Key", k.key)
	return k.base.RoundTrip(r)
}

func (e *Edge) pmFile() string { return filepath.Join(e.cfg.Dir, "pmtiles", e.cfg.PMTilesSet+".pmtiles") }

func (e *Edge) openPM() {
	if e.cfg.PMTilesSet == "" {
		return
	}
	if _, err := os.Stat(e.pmFile()); err != nil {
		return
	}
	s, err := pmtiles.NewServer("file://"+filepath.Dir(e.pmFile()), "", log.New(io.Discard, "", 0), 64, "https://edge.invalid")
	if err != nil {
		log.Printf("edge pmtiles: %v", err)
		return
	}
	s.Start()
	e.pm.Store(s)
}

func ctypeFor(k string) string {
	if strings.HasPrefix(k, "v/") {
		return "application/x-protobuf"
	}
	return ""
}

// get resolves a tile key through RAM -> regional PMTiles -> disk -> upstream.
func (e *Edge) get(ctx context.Context, k, frame string) (*Entry, error) {
	rk := k
	if frame != "" {
		rk = k + "@" + frame
	}
	if en, ok := e.ram.Get(rk); ok {
		e.FromRAM.Add(1)
		return en, nil
	}
	sk, _ := stream.ParseKey(k)
	if sk.Kind == 'v' && sk.Layer == e.cfg.PMTilesSet && frame == "" {
		if pm := e.pm.Load(); pm != nil {
			code, hdr, b := pm.Get(ctx, fmt.Sprintf("/%s/%d/%d/%d.mvt", e.cfg.PMTilesSet, sk.Z, sk.X, sk.Y))
			if code == 200 {
				en := &Entry{Data: b, CType: "application/x-protobuf", Enc: hdr["Content-Encoding"], CacheCtl: "public, max-age=86400"}
				e.ram.Put(rk, en, 0)
				e.FromPM.Add(1)
				return en, nil
			}
		}
	}
	if frame == "" {
		if en, ok := e.disk.Get(k); ok {
			fresh := !en.Negative || time.Since(en.Fetched) < 24*time.Hour
			if fresh {
				e.FromDisk.Add(1)
				if !en.Negative {
					e.ram.Put(rk, en, 0)
				}
				return en, nil
			}
		}
	}
	v, err, _ := e.sf.Do(rk, func() (any, error) { return e.fetch(ctx, k, frame) })
	if err != nil {
		e.UpErr.Add(1)
		return nil, err
	}
	e.FromUp.Add(1)
	return v.(*Entry), nil
}

func maxAge(cc string) int {
	for _, p := range strings.Split(cc, ",") {
		p = strings.TrimSpace(p)
		if v, ok := strings.CutPrefix(p, "max-age="); ok {
			n, _ := strconv.Atoi(v)
			return n
		}
	}
	return 0
}

func (e *Edge) upstreamURL(k, frame string) string {
	p := strings.SplitN(k, "/", 2)
	if p[0] == "v" {
		return e.cfg.Upstream + "/v/" + p[1] + ".pbf"
	}
	u := e.cfg.Upstream + "/tiles/" + p[1]
	if frame != "" {
		u += "?t=" + url.QueryEscape(frame)
	}
	return u
}

func (e *Edge) fetch(ctx context.Context, k, frame string) (*Entry, error) {
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 90*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(cctx, "GET", e.upstreamURL(k, frame), nil)
	req.Header.Set("X-Atlas-Key", e.cfg.Key)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := e.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, err
	}
	en := &Entry{Data: b, CType: resp.Header.Get("Content-Type"), Enc: resp.Header.Get("Content-Encoding"),
		CacheCtl: resp.Header.Get("Cache-Control"), ETag: stream.ETag(b), Fetched: time.Now()}
	switch {
	case resp.StatusCode == 200:
	case resp.StatusCode == 204 || resp.StatusCode == 404:
		en.Data, en.Negative = nil, true
		if frame == "" {
			e.disk.Put(k, en)
		}
		return en, nil
	default:
		return nil, fmt.Errorf("upstream %d", resp.StatusCode)
	}
	ma := maxAge(en.CacheCtl)
	if frame == "" && (strings.Contains(en.CacheCtl, "immutable") || ma >= 3600) {
		e.disk.Put(k, en)
		e.ram.Put(k, en, 0)
	} else if ma > 0 {
		key := k
		if frame != "" {
			key = k + "@" + frame
		}
		e.ram.Put(key, en, time.Duration(ma)*time.Second)
	}
	return en, nil
}

// --- stream.Source so the edge can serve batch/WebTransport-style clients too ---

func (e *Edge) Raster(ctx context.Context, id string, z, x, y int) ([]byte, string, error) {
	en, err := e.get(ctx, fmt.Sprintf("t/%s/%d/%d/%d", id, z, x, y), "")
	if err != nil {
		return nil, "", err
	}
	if en.Negative {
		return nil, "", errNotFound
	}
	return en.Data, en.CType, nil
}

func (e *Edge) Vector(ctx context.Context, id string, z, x, y int) ([]byte, string, error) {
	en, err := e.get(ctx, fmt.Sprintf("v/%s/%d/%d/%d", id, z, x, y), "")
	if err != nil {
		return nil, "", err
	}
	if en.Negative {
		return nil, "", errNotFound
	}
	return en.Data, en.Enc, nil
}

// --- HTTP ---

func (e *Edge) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /tiles/{layer}/{z}/{x}/{y}", func(w http.ResponseWriter, r *http.Request) {
		e.serveTile(w, r, "t/"+r.PathValue("layer"))
	})
	mux.HandleFunc("GET /terrain/{z}/{x}/{y}", func(w http.ResponseWriter, r *http.Request) { e.serveTile(w, r, "t/terrain") })
	mux.HandleFunc("GET /v/{set}/{z}/{x}/{y}", func(w http.ResponseWriter, r *http.Request) { e.serveTile(w, r, "v/"+r.PathValue("set")) })
	mux.HandleFunc("POST /api/tiles/batch", stream.BatchHandler(e, 32))
	mux.HandleFunc("GET /edge/status", e.status)
	mux.Handle("/", e.proxy) // styles, fonts, sprites, catalog, POI, everything else
	return mux
}

func (e *Edge) serveTile(w http.ResponseWriter, r *http.Request, prefix string) {
	e.Served.Add(1)
	y := strings.SplitN(r.PathValue("y"), ".", 2)[0]
	k := fmt.Sprintf("%s/%s/%s/%s", prefix, r.PathValue("z"), r.PathValue("x"), y)
	if _, err := stream.ParseKey(k); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	en, err := e.get(r.Context(), k, r.URL.Query().Get("t"))
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if err != nil {
		http.Error(w, "upstream: "+err.Error(), 502)
		return
	}
	if en.Negative {
		w.Header().Set("Cache-Control", "public, max-age=3600")
		if prefix[0] == 'v' {
			w.WriteHeader(204)
		} else {
			w.WriteHeader(404)
		}
		return
	}
	data, enc, err := stream.ForClient(en.Data, en.Enc, r.Header.Get("Accept-Encoding"))
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	if en.ETag != "" {
		w.Header().Set("ETag", `"`+en.ETag+`"`)
		if r.Header.Get("If-None-Match") == `"`+en.ETag+`"` {
			w.WriteHeader(304)
			return
		}
	}
	ct := en.CType
	if ct == "" {
		ct = ctypeFor(k)
	}
	if ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	if enc != "" {
		w.Header().Set("Content-Encoding", enc)
	}
	if en.CacheCtl != "" {
		w.Header().Set("Cache-Control", en.CacheCtl)
	}
	w.Header().Set("X-Edge", "hit")
	w.Write(data)
}

func (e *Edge) status(w http.ResponseWriter, r *http.Request) {
	ds, dc, dn := e.disk.Stats()
	rs, rc, rn := e.ram.Stats()
	pmBytes := int64(0)
	if fi, err := os.Stat(e.pmFile()); err == nil {
		pmBytes = fi.Size()
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{
		"upstream": e.cfg.Upstream, "disk": map[string]int64{"bytes": ds, "cap": dc, "tiles": dn},
		"ram": map[string]any{"bytes": rs, "cap": rc, "tiles": rn}, "pmtiles": map[string]any{"set": e.cfg.PMTilesSet, "bytes": pmBytes},
		"served": e.Served.Load(), "from_ram": e.FromRAM.Load(), "from_disk": e.FromDisk.Load(), "from_pmtiles": e.FromPM.Load(),
		"from_upstream": e.FromUp.Load(), "upstream_errors": e.UpErr.Load(), "sync": e.syncState.Load(),
		"last_sync": e.disk.Meta("last_sync"), "region": e.cfg.Region,
	})
}

var _ = bytes.NewReader
