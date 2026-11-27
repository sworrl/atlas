// Package tiles resolves tile requests through the tiers:
//
//	RAM (LRU) -> SSD hot cache -> bulk archive (MBTiles / PMTiles) -> upstream
//
// Upstream results are written through to bulk (per the layer's cache policy)
// and served tiles are promoted to SSD and RAM. A negative index keeps known
// empty tiles from touching disk, and neighbours of a served tile are warmed
// into RAM in the background.
package tiles

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
	"io"
	"log"
	"math"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/protomaps/go-pmtiles/pmtiles"
	"golang.org/x/sync/singleflight"
	"golang.org/x/time/rate"

	"github.com/sworrl/atlas/internal/store"
)

var (
	ErrNotFound = errors.New("tile not found")
	ErrPaused   = errors.New("upstream paused after repeated refusals")
)

// Layer kinds.
const (
	KindProxy  = "proxy"  // XYZ upstream template
	KindArcGIS = "arcgis" // ArcGIS ImageServer exportImage / MapServer export, fetched as metatiles
	KindStore  = "store"  // locally produced archive (pipeline output), optional fallback layer
	KindAlias  = "alias"  // zoom-range composite of other layers
)

// Cache policies.
const (
	CachePersistent = "persistent" // keep forever (default)
	CacheTTL        = "ttl"        // refetch after ttl_s (or chart cycle); serve stale if upstream fails
	CacheNone       = "none"       // pass-through, RAM only for ttl_s
)

type AliasRule struct {
	MaxZoom int    `json:"maxzoom"`
	Layer   string `json:"layer"`
}

// TimeSpec makes a layer time-dimensioned: {time} in the URL is replaced by a
// frame time. Frames are immutable once published, so they cache well.
type TimeSpec struct {
	Format string `json:"format"` // Go layout, e.g. "2006-01-02" or "200601021504"
	StepS  int    `json:"step_s"`
	LagS   int    `json:"lag_s"` // newest frame assumed available after this delay
	Keep   int    `json:"keep"`  // frames offered for animation / kept seeded
}

// ExportSpec tunes the ArcGIS export request.
type ExportSpec struct {
	Format      string `json:"format"`      // jpg (default) | png32
	Transparent bool   `json:"transparent"` // MapServer overlays
	Params      string `json:"params"`      // extra query, e.g. "layers=show:0,1"
	Meta        int    `json:"meta"`
}

type Layer struct {
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	Kind           string            `json:"kind"`
	Group          string            `json:"group"`
	URL            string            `json:"url,omitempty"`
	Format         string            `json:"format"`
	MinZoom        int               `json:"minzoom"`
	MaxZoom        int               `json:"maxzoom"`
	Overzoom       int               `json:"overzoom,omitempty"` // extra zooms rendered server-side from maxzoom
	Bounds         []float64         `json:"bounds,omitempty"`
	Attribution    string            `json:"attribution"`
	License        string            `json:"license"`
	Policy         string            `json:"policy,omitempty"` // human note on the cache policy choice
	Description    string            `json:"description"`
	Encoding       string            `json:"encoding,omitempty"`
	Meta           int               `json:"meta,omitempty"`
	Export         *ExportSpec       `json:"export,omitempty"`
	Fallback       string            `json:"fallback,omitempty"`
	Alias          []AliasRule       `json:"alias,omitempty"`
	Concurrency    int               `json:"concurrency,omitempty"`
	RPS            float64           `json:"rps,omitempty"`
	Jitter         bool              `json:"jitter,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	BlankIsMissing bool              `json:"blank_is_missing,omitempty"`
	Cache          string            `json:"cache,omitempty"`
	TTL            int               `json:"ttl_s,omitempty"`
	CycleDays      int               `json:"cycle_days,omitempty"`
	CycleRef       string            `json:"cycle_ref,omitempty"`
	Seedable       *bool             `json:"seedable,omitempty"`
	Time           *TimeSpec         `json:"time,omitempty"`
	Overlay        bool              `json:"overlay,omitempty"`
	Opacity        float64           `json:"opacity,omitempty"`
	Version        string            `json:"version,omitempty"`

	db        *store.TileDB
	sem       chan struct{}
	lim       *rate.Limiter
	forbidden atomic.Int32
	pausedTil atomic.Int64
	neg       sync.Map // key -> expiry unix (negative index)
}

func (l *Layer) ContentType() string { return ContentType(l.Format) }

func (l *Layer) CachePolicy() string {
	if l.Cache == "" {
		return CachePersistent
	}
	return l.Cache
}

// IsSeedable: upstream-backed layers whose policy allows bulk pre-fetching.
func (l *Layer) IsSeedable() bool {
	if l.Kind != KindProxy && l.Kind != KindArcGIS {
		return false
	}
	if l.Seedable != nil {
		return *l.Seedable
	}
	return l.CachePolicy() != CacheNone
}

// CycleStart returns the start of the current publication cycle (e.g. FAA 56-day).
func (l *Layer) CycleStart(now time.Time) time.Time {
	if l.CycleDays <= 0 || l.CycleRef == "" {
		return time.Time{}
	}
	ref, err := time.Parse("2006-01-02", l.CycleRef)
	if err != nil {
		return time.Time{}
	}
	period := time.Duration(l.CycleDays) * 24 * time.Hour
	n := math.Floor(float64(now.Sub(ref)) / float64(period))
	return ref.Add(time.Duration(n) * period)
}

// Frames lists the most recent frame times (newest first).
func (l *Layer) Frames(now time.Time, n int) []string {
	if l.Time == nil {
		return nil
	}
	if n <= 0 {
		n = l.Time.Keep
	}
	step := time.Duration(l.Time.StepS) * time.Second
	t := now.UTC().Add(-time.Duration(l.Time.LagS) * time.Second).Truncate(step)
	out := make([]string, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, t.Add(-time.Duration(i)*step).Format(l.Time.Format))
	}
	return out
}

func (l *Layer) validTime(t string) bool {
	if l.Time == nil {
		return t == ""
	}
	tt, err := time.Parse(l.Time.Format, t)
	return err == nil && !tt.After(time.Now().UTC().Add(time.Hour)) && tt.Year() > 1990
}

// Freshness summarises how current the layer is (for the catalog).
func (l *Layer) Freshness() map[string]any {
	f := map[string]any{"cache": l.CachePolicy(), "seedable": l.IsSeedable()}
	if l.TTL > 0 {
		f["ttl_s"] = l.TTL
	}
	if cs := l.CycleStart(time.Now()); !cs.IsZero() {
		f["cycle_start"] = cs.Format("2006-01-02")
		f["cycle_next"] = cs.Add(time.Duration(l.CycleDays) * 24 * time.Hour).Format("2006-01-02")
	}
	if l.Time != nil {
		fr := l.Frames(time.Now(), 1)
		f["latest_frame"] = fr[0]
		f["frame_step_s"] = l.Time.StepS
		f["frames_kept"] = l.Time.Keep
	}
	if l.pausedTil.Load() > time.Now().Unix() {
		f["paused_until"] = time.Unix(l.pausedTil.Load(), 0).UTC().Format(time.RFC3339)
	}
	return f
}

func ContentType(f string) string {
	switch f {
	case "jpg", "jpeg":
		return "image/jpeg"
	case "png":
		return "image/png"
	case "webp":
		return "image/webp"
	case "pbf", "mvt":
		return "application/x-protobuf"
	}
	return "application/octet-stream"
}

// VectorSet is a PMTiles archive served as /v/{id}/...
type VectorSet struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	File        string `json:"file"`
	Attribution string `json:"attribution"`
	License     string `json:"license"`
	Description string `json:"description"`
	encoding    atomic.Value
}

type Stats struct {
	RAM, Hot, Bulk, Upstream, UpstreamErr, NotFound, Negative, Prefetched atomic.Int64
	RAMMicros, HotMicros, BulkMicros, UpstreamMicros                      atomic.Int64
	IngestSavedBytes                                                      atomic.Int64
}

type Service struct {
	DataDir string
	Hot     *store.Hot
	RAM     *store.RAM
	Layers  map[string]*Layer
	Order   []string
	Vectors map[string]*VectorSet
	VOrder  []string
	Stats   Stats

	pm       *pmtiles.Server
	sf       singleflight.Group
	client   *http.Client
	prefetch chan pfReq
}

type pfReq struct {
	id      string
	z, x, y int
}

func New(dataDir string, hot *store.Hot, ram *store.RAM, layers []*Layer, vectors []*VectorSet) (*Service, error) {
	s := &Service{DataDir: dataDir, Hot: hot, RAM: ram, Layers: map[string]*Layer{}, Vectors: map[string]*VectorSet{},
		client: &http.Client{Timeout: 120 * time.Second}, prefetch: make(chan pfReq, 16384)}
	for _, l := range layers {
		if l.Concurrency <= 0 {
			l.Concurrency = 8
		}
		l.sem = make(chan struct{}, l.Concurrency)
		if l.RPS > 0 {
			l.lim = rate.NewLimiter(rate.Limit(l.RPS), int(math.Max(1, l.RPS)))
		}
		if l.Kind != KindAlias && l.Time == nil && l.CachePolicy() != CacheNone {
			db, err := store.OpenTileDB(filepath.Join(dataDir, "raster", l.ID+".mbtiles"), map[string]string{
				"name": l.Name, "format": l.Format, "attribution": l.Attribution, "type": "baselayer",
				"minzoom": strconv.Itoa(l.MinZoom), "maxzoom": strconv.Itoa(l.MaxZoom),
			})
			if err != nil {
				return nil, err
			}
			db.TrackTime = l.CachePolicy() == CacheTTL
			l.db = db
		}
		s.Layers[l.ID] = l
		s.Order = append(s.Order, l.ID)
	}
	for _, v := range vectors {
		s.Vectors[v.ID] = v
		s.VOrder = append(s.VOrder, v.ID)
	}
	pm, err := pmtiles.NewServer("file://"+filepath.Join(dataDir, "pmtiles"), "", log.New(io.Discard, "", 0), 512, "https://atlas.invalid")
	if err != nil {
		return nil, err
	}
	pm.Start()
	s.pm = pm
	for i := 0; i < 16; i++ {
		go s.prefetcher()
	}
	return s, nil
}

func (s *Service) Close() {
	for _, l := range s.Layers {
		if l.db != nil {
			l.db.Close()
		}
	}
}

func (s *Service) DB(id string) *store.TileDB {
	if l := s.Layers[id]; l != nil {
		return l.db
	}
	return nil
}

func valid(z, x, y int) bool {
	if z < 0 || z > 24 {
		return false
	}
	n := 1 << uint(z)
	return x >= 0 && y >= 0 && x < n && y < n
}

// Tile is a served tile with caching hints.
type Tile struct {
	Data        []byte
	ContentType string
	Encoding    string
	MaxAge      int  // seconds
	Immutable   bool // frame-addressed or versioned
	SWR         int  // stale-while-revalidate seconds
}

// Raster returns a raster tile for layer id (latest frame for time layers).
func (s *Service) Raster(ctx context.Context, id string, z, x, y int) ([]byte, string, error) {
	t, err := s.RasterTile(ctx, id, "", z, x, y)
	if err != nil {
		return nil, "", err
	}
	return t.Data, t.ContentType, nil
}

// RasterTile is Raster with frame time and cache hints.
func (s *Service) RasterTile(ctx context.Context, id, frame string, z, x, y int) (*Tile, error) {
	l := s.Layers[id]
	if l == nil {
		return nil, fmt.Errorf("unknown layer %q", id)
	}
	if !valid(z, x, y) {
		return nil, ErrNotFound
	}
	if l.Kind == KindAlias {
		for _, r := range l.Alias {
			if z <= r.MaxZoom {
				return s.RasterTile(ctx, r.Layer, frame, z, x, y)
			}
		}
		return nil, ErrNotFound
	}
	hint := Tile{ContentType: l.ContentType(), MaxAge: 7 * 86400}
	if l.Time != nil {
		if frame == "" {
			frame = l.Frames(time.Now(), 1)[0]
			hint.MaxAge, hint.SWR = 120, 600
		} else {
			if !l.validTime(frame) {
				return nil, fmt.Errorf("bad frame time %q (format %s)", frame, l.Time.Format)
			}
			hint.Immutable, hint.MaxAge = true, 31536000
		}
	} else if l.CachePolicy() != CachePersistent {
		ttl := l.TTL
		if ttl <= 0 {
			ttl = 3600
		}
		hint.MaxAge, hint.SWR = min(ttl, 86400), ttl
	}
	if z > l.MaxZoom && z <= l.MaxZoom+l.Overzoom {
		b, err := s.overzoom(ctx, l, frame, z, x, y)
		if err != nil {
			return nil, err
		}
		hint.Data = b
		return &hint, nil
	}
	key := cacheKey(id, frame, z, x, y)
	t0 := time.Now()
	if b, _, ok := s.RAM.Get(key); ok {
		s.Stats.RAM.Add(1)
		s.Stats.RAMMicros.Add(time.Since(t0).Microseconds())
		if frame == "" {
			s.warm(id, z, x, y)
		}
		hint.Data = b
		return &hint, nil
	}
	if exp, ok := l.neg.Load(key); ok && exp.(int64) > time.Now().Unix() {
		s.Stats.Negative.Add(1)
		return s.fallbackOr(ctx, l, frame, z, x, y, ErrNotFound)
	}
	if l.CachePolicy() != CacheNone && s.Hot != nil {
		tHot := time.Now()
		if b, ok := s.Hot.Get(key); ok && !s.stale(l, z, x, y, true) {
			s.Stats.Hot.Add(1)
			s.Stats.HotMicros.Add(time.Since(tHot).Microseconds())
			s.RAM.Put(key, b, "", ramTTL(l, frame))
			s.warm(id, z, x, y)
			hint.Data = b
			return &hint, nil
		}
	}
	b, err := s.resolve(ctx, l, frame, z, x, y, true)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			ttl := int64(600)
			if l.Kind == KindProxy || l.Kind == KindArcGIS {
				ttl = 3600
			}
			l.neg.Store(key, time.Now().Unix()+ttl)
		}
		return s.fallbackOr(ctx, l, frame, z, x, y, err)
	}
	if l.CachePolicy() != CacheNone {
		s.Hot.Put(key, b)
	}
	s.RAM.Put(key, b, "", ramTTL(l, frame))
	s.warm(id, z, x, y)
	hint.Data = b
	return &hint, nil
}

func (s *Service) fallbackOr(ctx context.Context, l *Layer, frame string, z, x, y int, err error) (*Tile, error) {
	if errors.Is(err, ErrNotFound) && l.Fallback != "" {
		return s.RasterTile(ctx, l.Fallback, "", z, x, y)
	}
	return nil, err
}

func cacheKey(id, frame string, z, x, y int) string {
	if frame != "" {
		return fmt.Sprintf("%s@%s/%d/%d/%d", id, frame, z, x, y)
	}
	return fmt.Sprintf("%s/%d/%d/%d", id, z, x, y)
}

func ramTTL(l *Layer, frame string) time.Duration {
	if l.Time != nil && frame == "" {
		return 2 * time.Minute
	}
	if l.CachePolicy() != CachePersistent {
		ttl := l.TTL
		if ttl <= 0 {
			ttl = 3600
		}
		return time.Duration(ttl) * time.Second
	}
	return 0
}

// stale reports whether a cached tile must be refetched (TTL / chart cycle).
func (s *Service) stale(l *Layer, z, x, y int, hot bool) bool {
	if l.CachePolicy() != CacheTTL || l.db == nil {
		return false
	}
	ft := l.db.FetchedAt(z, x, y)
	if ft.IsZero() {
		return !hot
	}
	if cs := l.CycleStart(time.Now()); !cs.IsZero() {
		return ft.Before(cs)
	}
	return l.TTL > 0 && time.Since(ft) > time.Duration(l.TTL)*time.Second
}

// resolve: bulk archive, then upstream (writing through per policy).
func (s *Service) resolve(ctx context.Context, l *Layer, frame string, z, x, y int, fetch bool) ([]byte, error) {
	if z < l.MinZoom || z > l.MaxZoom {
		return nil, ErrNotFound
	}
	var staleCopy []byte
	if l.db != nil && frame == "" {
		tBulk := time.Now()
		if b, found, missing, err := l.db.Get(z, x, y); err == nil {
			if found {
				if !s.stale(l, z, x, y, false) {
					s.Stats.Bulk.Add(1)
					s.Stats.BulkMicros.Add(time.Since(tBulk).Microseconds())
					return b, nil
				}
				staleCopy = b
			} else if missing {
				s.Stats.NotFound.Add(1)
				return nil, ErrNotFound
			}
		}
	}
	if l.Time != nil && frame != "" && s.Hot != nil {
		if b, ok := s.Hot.Get(cacheKey(l.ID, frame, z, x, y)); ok {
			return b, nil
		}
	}
	if !fetch || (l.Kind != KindProxy && l.Kind != KindArcGIS) {
		s.Stats.NotFound.Add(1)
		return nil, ErrNotFound
	}
	if !inBounds(l.Bounds, z, x, y) {
		return nil, ErrNotFound
	}
	var b []byte
	var err error
	switch l.Kind {
	case KindProxy:
		var v any
		v, err, _ = s.sf.Do(cacheKey(l.ID, frame, z, x, y), func() (any, error) {
			return s.fetchXYZ(ctx, l, frame, z, x, y)
		})
		if err == nil {
			b = v.([]byte)
		}
	case KindArcGIS:
		m := l.metaSpan(z)
		mx, my := x/m*m, y/m*m
		var v any
		v, err, _ = s.sf.Do(cacheKey(l.ID, frame, z, mx, my)+"/m", func() (any, error) {
			return s.fetchMeta(ctx, l, z, mx, my, m)
		})
		if err == nil {
			tiles := v.(map[[2]int][]byte)
			if tb, ok := tiles[[2]int{x, y}]; ok && tb != nil {
				b = tb
			} else {
				err = ErrNotFound
			}
		}
	}
	if err != nil && staleCopy != nil && !errors.Is(err, ErrNotFound) {
		return staleCopy, nil // serve stale when upstream is down
	}
	return b, err
}

func (l *Layer) metaSpan(z int) int {
	m := l.Meta
	if l.Export != nil && l.Export.Meta > 0 {
		m = l.Export.Meta
	}
	if m <= 0 {
		m = 8
	}
	if n := 1 << uint(z); m > n {
		m = n
	}
	return m
}

// Seed ensures one tile (or its metatile / frame) is cached.
// Returns fetched=true when upstream was contacted.
func (s *Service) Seed(ctx context.Context, id, frame string, z, x, y int) (bool, error) {
	l := s.Layers[id]
	if l == nil || !l.IsSeedable() {
		return false, fmt.Errorf("layer %q not seedable", id)
	}
	if l.pausedTil.Load() > time.Now().Unix() {
		return false, ErrPaused
	}
	if frame != "" {
		key := cacheKey(id, frame, z, x, y)
		if s.Hot.Has(key) {
			return false, nil
		}
		b, err := s.resolve(ctx, l, frame, z, x, y, true)
		if err == nil {
			s.Hot.Put(key, b)
		}
		if errors.Is(err, ErrNotFound) {
			return true, nil
		}
		return true, err
	}
	if l.db.Has(z, x, y) && !s.stale(l, z, x, y, false) {
		return false, nil
	}
	_, err := s.resolve(ctx, l, "", z, x, y, true)
	if errors.Is(err, ErrNotFound) {
		return true, nil
	}
	return true, err
}

func inBounds(b []float64, z, x, y int) bool {
	if len(b) != 4 {
		return true
	}
	w, sth, e, n := TileBounds(z, x, y)
	return !(e < b[0] || w > b[2] || n < b[1] || sth > b[3])
}

func (s *Service) acquire(ctx context.Context, l *Layer) (func(), error) {
	if l.pausedTil.Load() > time.Now().Unix() {
		return nil, ErrPaused
	}
	if l.lim != nil {
		if err := l.lim.Wait(ctx); err != nil {
			return nil, err
		}
	}
	if l.Jitter && l.RPS > 0 {
		time.Sleep(time.Duration(rand.Float64() * float64(time.Second) / l.RPS))
	}
	select {
	case l.sem <- struct{}{}:
		return func() { <-l.sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// arcgisToken: optional ArcGIS Location Platform key (env ATLAS_ARCGIS_API_KEY),
// appended to Esri URLs that carry a {token} placeholder.
func arcgisToken() string {
	if k := os.Getenv("ATLAS_ARCGIS_API_KEY"); k != "" {
		return "?token=" + k
	}
	return ""
}

const userAgent = "atlas-tilecache/0.2 (personal LAN map cache; polite low-rate fetcher)"

func (s *Service) get(ctx context.Context, l *Layer, u string) (int, []byte, string, error) {
	// Detach from the client request so an abandoned browser request does not
	// waste a completed upstream fetch; bound by our own timeout instead.
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 150*time.Second)
	defer cancel()
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		req, _ := http.NewRequestWithContext(cctx, "GET", u, nil)
		req.Header.Set("User-Agent", userAgent)
		for k, v := range l.Headers {
			req.Header.Set(k, v)
		}
		resp, err := s.client.Do(req)
		if err != nil {
			lastErr = err
			time.Sleep(time.Duration(attempt+1) * 2 * time.Second)
			continue
		}
		b, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
		resp.Body.Close()
		if err != nil {
			lastErr = err
			continue
		}
		switch {
		case resp.StatusCode == 429 || resp.StatusCode == 503:
			wait := 30 * time.Second
			if ra, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && ra > 0 {
				wait = time.Duration(ra) * time.Second
			}
			if wait > 5*time.Minute {
				wait = 5 * time.Minute
			}
			log.Printf("layer %s: upstream %d, backing off %s", l.ID, resp.StatusCode, wait)
			lastErr = fmt.Errorf("upstream %d", resp.StatusCode)
			time.Sleep(wait)
			continue
		case resp.StatusCode == 403:
			if l.forbidden.Add(1) >= 5 {
				l.pausedTil.Store(time.Now().Add(time.Hour).Unix())
				l.forbidden.Store(0)
				log.Printf("layer %s: repeated 403s, pausing upstream for 1h", l.ID)
			}
			return resp.StatusCode, b, resp.Header.Get("Content-Type"), nil
		case resp.StatusCode >= 500:
			lastErr = fmt.Errorf("upstream %d", resp.StatusCode)
			time.Sleep(time.Duration(attempt+1) * 5 * time.Second)
			continue
		}
		l.forbidden.Store(0)
		return resp.StatusCode, b, resp.Header.Get("Content-Type"), nil
	}
	return 0, nil, "", lastErr
}

func (s *Service) fetchXYZ(ctx context.Context, l *Layer, frame string, z, x, y int) ([]byte, error) {
	rel, err := s.acquire(ctx, l)
	if err != nil {
		return nil, err
	}
	defer rel()
	u := strings.NewReplacer("{z}", strconv.Itoa(z), "{x}", strconv.Itoa(x), "{y}", strconv.Itoa(y), "{time}", frame, "{token}", arcgisToken()).Replace(l.URL)
	tUp := time.Now()
	code, b, ct, err := s.get(ctx, l, u)
	s.Stats.Upstream.Add(1)
	s.Stats.UpstreamMicros.Add(time.Since(tUp).Microseconds())
	if err != nil {
		s.Stats.UpstreamErr.Add(1)
		return nil, err
	}
	if code == 404 || code == 204 || (code == 200 && len(b) == 0) {
		if l.db != nil && frame == "" {
			l.db.Put(z, x, y, nil)
		}
		return nil, ErrNotFound
	}
	if code != 200 {
		s.Stats.UpstreamErr.Add(1)
		return nil, fmt.Errorf("upstream status %d", code)
	}
	if !strings.HasPrefix(ct, "image/") && !strings.Contains(ct, "protobuf") && !strings.Contains(ct, "octet") {
		// ArcGIS returns HTML/JSON error pages with 200 sometimes.
		s.Stats.UpstreamErr.Add(1)
		return nil, fmt.Errorf("upstream returned %s", ct)
	}
	origLen := len(b)
	optB, isMissing := OptimizeTile(l, b)
	if isMissing {
		s.Stats.IngestSavedBytes.Add(int64(origLen))
		if l.db != nil && frame == "" {
			l.db.Put(z, x, y, nil)
		}
		return nil, ErrNotFound
	}
	if len(optB) < origLen {
		s.Stats.IngestSavedBytes.Add(int64(origLen - len(optB)))
		b = optB
	}
	if l.db != nil && frame == "" {
		l.db.Put(z, x, y, b)
	}
	return b, nil
}

// OptimizeTile shrinks tile payloads before disk storage:
//   - Overlay PNGs: detects 100% transparent tiles and converts them to 0-byte missing markers.
//   - Imagery JPEGs: canonicalizes near-uniform tiles (open ocean, lakes, solid cloud/desert)
//     so they deduplicate to a single 1.1 KB blob in atlas_blobs, and re-encodes bloated
//     >16 KB upstream JPEGs at Q80 (stripping EXIF/Adobe APPn headers).
//   - Elevation (terrarium) PNGs are kept 100% lossless.
func OptimizeTile(l *Layer, b []byte) ([]byte, bool) {
	if l == nil || len(b) == 0 || l.Encoding != "" {
		return b, false
	}
	switch l.Format {
	case "png":
		if !l.Overlay && !l.BlankIsMissing {
			return b, false
		}
		img, err := png.Decode(bytes.NewReader(b))
		if err != nil {
			return b, false
		}
		nrgba := toNRGBA(img)
		if l.Overlay && isTransparent(nrgba) {
			return nil, true
		}
		if l.BlankIsMissing && isBlank(nrgba) {
			return nil, true
		}
		return b, false
	case "jpg", "jpeg":
		// Always inspect small JPEGs (<6 KB) for uniform ocean/water canonicalization
		// or oversized JPEGs (>16 KB) for Q80 re-compression.
		if len(b) >= 6144 && len(b) <= 16384 && !l.BlankIsMissing {
			return b, false
		}
		img, err := jpeg.Decode(bytes.NewReader(b))
		if err != nil {
			return b, false
		}
		nrgba := toNRGBA(img)
		if l.BlankIsMissing && isBlank(nrgba) {
			return nil, true
		}
		if avg, ok := isUniformNRGBA(nrgba); ok {
			// Canonicalize uniform tile to exact flat color so all ocean/water tiles
			// produce the exact same FNV-1a hash in atlas_blobs!
			p := nrgba.Pix
			for i := 0; i < len(p); i += 4 {
				p[i], p[i+1], p[i+2], p[i+3] = avg[0], avg[1], avg[2], 255
			}
			var buf bytes.Buffer
			if jpeg.Encode(&buf, nrgba, &jpeg.Options{Quality: 70}) == nil && buf.Len() < len(b) {
				return buf.Bytes(), false
			}
		}
		if len(b) > 16384 {
			var buf bytes.Buffer
			if jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}) == nil && buf.Len() < len(b) {
				return buf.Bytes(), false
			}
		}
	}
	return b, false
}

func toNRGBA(src image.Image) *image.NRGBA {
	if n, ok := src.(*image.NRGBA); ok {
		return n
	}
	b := src.Bounds()
	dst := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
	return dst
}

func isUniformNRGBA(img *image.NRGBA) ([3]uint8, bool) {
	p := img.Pix
	if len(p) < 4 {
		return [3]uint8{}, false
	}
	var rMin, gMin, bMin uint8 = 255, 255, 255
	var rMax, gMax, bMax uint8 = 0, 0, 0
	var rSum, gSum, bSum, cnt uint64
	for i := 0; i < len(p); i += 4 * 13 {
		r, g, bl := p[i], p[i+1], p[i+2]
		if r < rMin {
			rMin = r
		}
		if r > rMax {
			rMax = r
		}
		if g < gMin {
			gMin = g
		}
		if g > gMax {
			gMax = g
		}
		if bl < bMin {
			bMin = bl
		}
		if bl > bMax {
			bMax = bl
		}
		if rMax-rMin > 4 || gMax-gMin > 4 || bMax-bMin > 4 {
			return [3]uint8{}, false
		}
		rSum += uint64(r)
		gSum += uint64(g)
		bSum += uint64(bl)
		cnt++
	}
	if cnt == 0 {
		return [3]uint8{}, false
	}
	return [3]uint8{uint8(rSum / cnt), uint8(gSum / cnt), uint8(bSum / cnt)}, true
}

// fetchMeta asks ArcGIS (ImageServer exportImage or MapServer export) for an
// m×m-tile mosaic in Web Mercator and slices it into 256 px tiles.
func (s *Service) fetchMeta(ctx context.Context, l *Layer, z, mx, my, m int) (map[[2]int][]byte, error) {
	out := map[[2]int][]byte{}
	all := true
	for dy := 0; dy < m && all; dy++ {
		for dx := 0; dx < m; dx++ {
			if b, found, missing, _ := l.db.Get(z, mx+dx, my+dy); found && !s.stale(l, z, mx+dx, my+dy, false) {
				out[[2]int{mx + dx, my + dy}] = b
			} else if !missing {
				all = false
				break
			}
		}
	}
	if all {
		return out, nil
	}
	rel, err := s.acquire(ctx, l)
	if err != nil {
		return nil, err
	}
	defer rel()
	const R = 20037508.342789244
	span := 2 * R / float64(int(1)<<uint(z))
	minx := -R + float64(mx)*span
	maxy := R - float64(my)*span
	maxx := minx + float64(m)*span
	miny := maxy - float64(m)*span
	px := 256 * m
	fmtq, png32 := "jpg&compressionQuality=92", false
	extra := ""
	if l.Export != nil {
		if l.Export.Format == "png32" || l.Export.Format == "png" {
			fmtq, png32 = "png32", true
		}
		if l.Export.Transparent {
			extra += "&transparent=true"
		}
		if l.Export.Params != "" {
			extra += "&" + l.Export.Params
		}
	}
	u := fmt.Sprintf("%s?bbox=%.4f,%.4f,%.4f,%.4f&bboxSR=3857&imageSR=3857&size=%d,%d&format=%s%s&f=image",
		l.URL, minx, miny, maxx, maxy, px, px, fmtq, extra)
	if strings.HasSuffix(l.URL, "exportImage") {
		u += "&interpolation=RSP_BilinearInterpolation"
	} else {
		u += "&dpi=96"
	}
	code, b, ct, err := s.get(ctx, l, u)
	s.Stats.Upstream.Add(1)
	if err != nil {
		s.Stats.UpstreamErr.Add(1)
		return nil, err
	}
	if code != 200 || !strings.HasPrefix(ct, "image/") {
		s.Stats.UpstreamErr.Add(1)
		return nil, fmt.Errorf("arcgis export status %d %s: %.200s", code, ct, b)
	}
	img, _, err := image.Decode(bytes.NewReader(b))
	if err != nil {
		return nil, fmt.Errorf("decode metatile: %w", err)
	}
	var outMu sync.Mutex
	var encWG sync.WaitGroup
	for dy := 0; dy < m; dy++ {
		for dx := 0; dx < m; dx++ {
			encWG.Add(1)
			go func(dx, dy int) {
				defer encWG.Done()
				tile := image.NewNRGBA(image.Rect(0, 0, 256, 256))
				draw.Draw(tile, tile.Bounds(), img, image.Pt(img.Bounds().Min.X+dx*256, img.Bounds().Min.Y+dy*256), draw.Src)
				x, y := mx+dx, my+dy
				if (png32 && isTransparent(tile)) || (!png32 && l.BlankIsMissing && isBlank(tile)) {
					l.db.Put(z, x, y, nil)
					outMu.Lock()
					out[[2]int{x, y}] = nil
					outMu.Unlock()
					return
				}
				var buf bytes.Buffer
				if png32 {
					enc := png.Encoder{CompressionLevel: png.BestSpeed}
					if err := enc.Encode(&buf, tile); err != nil {
						return
					}
				} else if err := jpeg.Encode(&buf, tile, &jpeg.Options{Quality: 85}); err != nil {
					return
				}
				tb := buf.Bytes()
				l.db.Put(z, x, y, tb)
				tKey := cacheKey(l.ID, "", z, x, y)
				if s.Hot != nil && l.CachePolicy() != CacheNone {
					s.Hot.Put(tKey, tb)
				}
				if s.RAM != nil {
					s.RAM.Put(tKey, tb, "", ramTTL(l, ""))
				}
				outMu.Lock()
				out[[2]int{x, y}] = tb
				outMu.Unlock()
			}(dx, dy)
		}
	}
	encWG.Wait()
	return out, nil
}

// isBlank: no-data areas come back near-uniform black or white.
func isBlank(img *image.NRGBA) bool {
	p := img.Pix
	var lo, hi uint8 = 255, 0
	for i := 0; i < len(p); i += 4 * 7 {
		v := uint8((uint16(p[i]) + uint16(p[i+1]) + uint16(p[i+2])) / 3)
		if v < lo {
			lo = v
		}
		if v > hi {
			hi = v
		}
	}
	return hi-lo < 4 && (hi < 6 || lo > 250)
}

func isTransparent(img *image.NRGBA) bool {
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] != 0 {
			return false
		}
	}
	return true
}

// overzoom renders z beyond maxzoom by scaling the ancestor tile (nearest
// neighbour for crispness on charts/imagery; MapLibre clients overzoom themselves).
func (s *Service) overzoom(ctx context.Context, l *Layer, frame string, z, x, y int) ([]byte, error) {
	key := cacheKey(l.ID, frame, z, x, y)
	if b, _, ok := s.RAM.Get(key); ok {
		return b, nil
	}
	dz := z - l.MaxZoom
	ax, ay := x>>uint(dz), y>>uint(dz)
	t, err := s.RasterTile(ctx, l.ID, frame, l.MaxZoom, ax, ay)
	if err != nil {
		return nil, err
	}
	src, _, err := image.Decode(bytes.NewReader(t.Data))
	if err != nil {
		return nil, err
	}
	n := 1 << uint(dz)
	sub := 256 / n
	ox, oy := (x-ax*n)*sub, (y-ay*n)*sub
	dst := image.NewNRGBA(image.Rect(0, 0, 256, 256))
	b0 := src.Bounds().Min
	for py := 0; py < 256; py++ {
		for pxl := 0; pxl < 256; pxl++ {
			dst.Set(pxl, py, src.At(b0.X+ox+pxl*sub/256, b0.Y+oy+py*sub/256))
		}
	}
	var buf bytes.Buffer
	if l.Format == "jpg" {
		err = jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 88})
	} else {
		err = png.Encode(&buf, dst)
	}
	if err != nil {
		return nil, err
	}
	s.RAM.Put(key, buf.Bytes(), "", ramTTL(l, frame))
	return buf.Bytes(), nil
}

// warm queues parents (z-1, z-2), 8 neighbours at z, 4 children at z+1, and 16
// grandchildren at z+2 for background RAM warming (archive/SSD only; never
// triggers upstream fetches).
func (s *Service) warm(id string, z, x, y int) {
	if s.RAM == nil {
		return
	}
	cands := make([][3]int, 0, 30)
	if z > 0 {
		cands = append(cands, [3]int{z - 1, x / 2, y / 2})
	}
	if z > 1 {
		cands = append(cands, [3]int{z - 2, x / 4, y / 4})
	}
	for dy := -1; dy <= 1; dy++ {
		for dx := -1; dx <= 1; dx++ {
			if dx != 0 || dy != 0 {
				cands = append(cands, [3]int{z, x + dx, y + dy})
			}
		}
	}
	// 4 children at z+1
	for dy := 0; dy < 2; dy++ {
		for dx := 0; dx < 2; dx++ {
			cands = append(cands, [3]int{z + 1, 2*x + dx, 2*y + dy})
		}
	}
	// 16 grandchildren at z+2
	for dy := 0; dy < 4; dy++ {
		for dx := 0; dx < 4; dx++ {
			cands = append(cands, [3]int{z + 2, 4*x + dx, 4*y + dy})
		}
	}
	for _, c := range cands {
		select {
		case s.prefetch <- pfReq{id, c[0], c[1], c[2]}:
		default:
			return
		}
	}
}

func (s *Service) prefetcher() {
	for r := range s.prefetch {
		if !valid(r.z, r.x, r.y) {
			continue
		}
		if strings.HasPrefix(r.id, "v:") {
			vid := strings.TrimPrefix(r.id, "v:")
			v := s.Vectors[vid]
			if v == nil || r.z > 15 {
				continue
			}
			key := fmt.Sprintf("v:%s/%d/%d/%d", vid, r.z, r.x, r.y)
			if s.RAM.Has(key) {
				continue
			}
			enc, _ := v.encoding.Load().(string)
			if enc != "" && s.Hot != nil {
				if b, ok := s.Hot.Get(key); ok {
					if enc == "-" {
						enc = ""
					}
					s.RAM.Put(key, b, enc, 0)
					s.Stats.Prefetched.Add(1)
					continue
				}
			}
			name := strings.TrimSuffix(v.File, ".pmtiles")
			code, hdr, b := s.pm.Get(context.Background(), fmt.Sprintf("/%s/%d/%d/%d.mvt", name, r.z, r.x, r.y))
			if code == 200 && len(b) > 0 {
				ce := hdr["Content-Encoding"]
				if ce == "" {
					v.encoding.Store("-")
				} else {
					v.encoding.Store(ce)
				}
				if s.Hot != nil {
					s.Hot.Put(key, b)
				}
				s.RAM.Put(key, b, ce, 0)
				s.Stats.Prefetched.Add(1)
			}
			continue
		}
		l := s.Layers[r.id]
		if l == nil || r.z < l.MinZoom || r.z > l.MaxZoom || l.Time != nil {
			continue
		}
		key := cacheKey(r.id, "", r.z, r.x, r.y)
		if s.RAM.Has(key) {
			continue
		}
		if b, ok := s.Hot.Get(key); ok {
			s.RAM.Put(key, b, "", ramTTL(l, ""))
			s.Stats.Prefetched.Add(1)
			continue
		}
		if l.db != nil {
			if b, found, _, _ := l.db.Get(r.z, r.x, r.y); found {
				s.RAM.Put(key, b, "", ramTTL(l, ""))
				if s.Hot != nil && l.CachePolicy() != CacheNone {
					s.Hot.Put(key, b)
				}
				s.Stats.Prefetched.Add(1)
			}
		}
	}
}

// Vector returns a PMTiles vector tile (bytes as stored, plus Content-Encoding).
func (s *Service) Vector(ctx context.Context, id string, z, x, y int) ([]byte, string, error) {
	v := s.Vectors[id]
	if v == nil {
		return nil, "", fmt.Errorf("unknown vector set %q", id)
	}
	if !valid(z, x, y) {
		return nil, "", ErrNotFound
	}
	key := fmt.Sprintf("v:%s/%d/%d/%d", id, z, x, y)
	if b, enc, ok := s.RAM.Get(key); ok {
		s.Stats.RAM.Add(1)
		s.warm("v:"+id, z, x, y)
		return b, enc, nil
	}
	enc, _ := v.encoding.Load().(string)
	if enc != "" && s.Hot != nil {
		if b, ok := s.Hot.Get(key); ok {
			s.Stats.Hot.Add(1)
			if enc == "-" {
				enc = ""
			}
			s.RAM.Put(key, b, enc, 0)
			s.warm("v:"+id, z, x, y)
			return b, enc, nil
		}
	}
	name := strings.TrimSuffix(v.File, ".pmtiles")
	code, hdr, b := s.pm.Get(ctx, fmt.Sprintf("/%s/%d/%d/%d.mvt", name, z, x, y))
	if code == 204 || code == 404 {
		s.Stats.NotFound.Add(1)
		return nil, "", ErrNotFound
	}
	if code != 200 {
		return nil, "", fmt.Errorf("pmtiles %d: %s", code, b)
	}
	s.Stats.Bulk.Add(1)
	ce := hdr["Content-Encoding"]
	if ce == "" {
		v.encoding.Store("-")
	} else {
		v.encoding.Store(ce)
	}
	s.Hot.Put(key, b)
	s.RAM.Put(key, b, ce, 0)
	s.warm("v:"+id, z, x, y)
	return b, ce, nil
}

// VectorMeta returns the PMTiles TileJSON (vector_layers etc).
func (s *Service) VectorMeta(ctx context.Context, id string) ([]byte, error) {
	v := s.Vectors[id]
	if v == nil {
		return nil, ErrNotFound
	}
	name := strings.TrimSuffix(v.File, ".pmtiles")
	code, _, b := s.pm.Get(ctx, "/"+name+".json")
	if code != 200 {
		return nil, fmt.Errorf("pmtiles tilejson %d", code)
	}
	return b, nil
}

func (s *Service) VectorAvailable(id string) bool {
	v := s.Vectors[id]
	if v == nil {
		return false
	}
	_, err := os.Stat(filepath.Join(s.DataDir, "pmtiles", v.File))
	return err == nil
}

// PurgeLayer drops RAM + negative-index entries for a layer (after a rebuild).
func (s *Service) PurgeLayer(id string) {
	s.RAM.DeletePrefix(id + "/")
	s.RAM.DeletePrefix(id + "@")
	if l := s.Layers[id]; l != nil {
		l.neg.Range(func(k, _ any) bool { l.neg.Delete(k); return true })
	}
}

// TileBounds returns lon/lat bounds (w,s,e,n) of an XYZ tile.
func TileBounds(z, x, y int) (w, s, e, n float64) {
	nn := float64(int(1) << uint(z))
	w = float64(x)/nn*360 - 180
	e = float64(x+1)/nn*360 - 180
	n = math.Atan(math.Sinh(math.Pi*(1-2*float64(y)/nn))) * 180 / math.Pi
	s = math.Atan(math.Sinh(math.Pi*(1-2*float64(y+1)/nn))) * 180 / math.Pi
	return
}

// LonLatToTile converts to tile indices at zoom z.
func LonLatToTile(lon, lat float64, z int) (int, int) {
	n := float64(int(1) << uint(z))
	lat = math.Max(-85.0511, math.Min(85.0511, lat))
	x := int(math.Floor((lon + 180) / 360 * n))
	r := lat * math.Pi / 180
	y := int(math.Floor((1 - math.Asinh(math.Tan(r))/math.Pi) / 2 * n))
	maxi := int(n) - 1
	return max(0, min(x, maxi)), max(0, min(y, maxi))
}
