package poi

import (
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/paulmach/orb/geojson"
)

// Transform converts an upstream response body into features for one layer.
// opts carries adapter-specific options (e.g. which sub-collection to read).
type Transform func(body []byte, opts map[string]string) (*geojson.FeatureCollection, error)

var (
	tmu        sync.RWMutex
	transforms = map[string]TransformInfo{}
)

type TransformInfo struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Privacy     string `json:"privacy"` // what is deliberately dropped
	fn          Transform
}

// RegisterTransform makes a named transform available to adapters.
func RegisterTransform(name, desc, privacy string, fn Transform) {
	tmu.Lock()
	transforms[name] = TransformInfo{Name: name, Description: desc, Privacy: privacy, fn: fn}
	tmu.Unlock()
}

func Transforms() []TransformInfo {
	tmu.RLock()
	defer tmu.RUnlock()
	out := []TransformInfo{}
	for _, t := range transforms {
		out = append(out, t)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Name < out[b].Name })
	return out
}

func init() {
	RegisterTransform("geojson", "Upstream already returns a GeoJSON FeatureCollection (or a single Feature). Options: name_field, url_field.", "none — upstream decides what it publishes",
		func(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
			fc, err := geojson.UnmarshalFeatureCollection(b)
			if err == nil && fc.Type == "FeatureCollection" {
				for _, f := range fc.Features {
					if f.Properties == nil {
						continue
					}
					if nf := opts["name_field"]; nf != "" && f.Properties["name"] == nil {
						if v, ok := f.Properties[nf]; ok {
							f.Properties["name"] = v
						}
					}
					if uf := opts["url_field"]; uf != "" && f.Properties["url"] == nil {
						if v, ok := f.Properties[uf]; ok {
							f.Properties["url"] = v
						}
					}
				}
				return fc, nil
			}
			f, err2 := geojson.UnmarshalFeature(b)
			if err2 != nil {
				return nil, fmt.Errorf("not GeoJSON: %v", err)
			}
			out := geojson.NewFeatureCollection()
			out.Append(f)
			return out, nil
		})
}

// Adapter: atlas pulls URL every Interval and replaces the layer's contents.
type Adapter struct {
	ID         string            `json:"id"`
	Layer      string            `json:"layer"`
	URL        string            `json:"url"`
	IntervalS  int               `json:"interval_s"`
	Transform  string            `json:"transform"`
	Options    map[string]string `json:"options,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"` // e.g. Authorization for the owning app; never returned by the API
	Insecure   bool              `json:"insecure_tls,omitempty"`
	Enabled    bool              `json:"enabled"`
	Replace    bool              `json:"replace"` // true: snapshot semantics (default)
	LastRun    time.Time         `json:"last_run,omitempty"`
	LastStatus string            `json:"last_status,omitempty"`
	LastCount  int               `json:"last_count"`
}

type Runner struct {
	s      *Store
	mu     sync.Mutex
	ads    map[string]*Adapter
	stops  map[string]context.CancelFunc
	client *http.Client
	insec  *http.Client
}

func NewRunner(s *Store, client, insecure *http.Client) (*Runner, error) {
	r := &Runner{s: s, ads: map[string]*Adapter{}, stops: map[string]context.CancelFunc{}, client: client, insec: insecure}
	rows, err := s.db.Query(`SELECT spec FROM poi_adapters`)
	if err != nil {
		return nil, err
	}
	var all []*Adapter
	for rows.Next() {
		var sp string
		rows.Scan(&sp)
		var a Adapter
		if json.Unmarshal([]byte(sp), &a) == nil {
			all = append(all, &a)
		}
	}
	rows.Close()
	for _, a := range all {
		r.start(a)
	}
	return r, nil
}

func (r *Runner) Put(a Adapter) error {
	if a.ID == "" || a.Layer == "" || a.URL == "" {
		return errors.New("id, layer, url required")
	}
	if a.Transform == "" {
		a.Transform = "geojson"
	}
	tmu.RLock()
	_, ok := transforms[a.Transform]
	tmu.RUnlock()
	if !ok {
		return fmt.Errorf("unknown transform %q", a.Transform)
	}
	if r.s.Layer(a.Layer) == nil {
		return errors.New("layer does not exist; create it first")
	}
	if a.IntervalS < 5 {
		a.IntervalS = 60
	}
	b, _ := json.Marshal(a)
	if _, err := r.s.db.Exec(`INSERT OR REPLACE INTO poi_adapters(id, spec) VALUES(?,?)`, a.ID, string(b)); err != nil {
		return err
	}
	r.start(&a)
	return nil
}

func (r *Runner) Delete(id string) {
	r.mu.Lock()
	if c := r.stops[id]; c != nil {
		c()
	}
	delete(r.ads, id)
	delete(r.stops, id)
	r.mu.Unlock()
	r.s.db.Exec(`DELETE FROM poi_adapters WHERE id=?`, id)
}

// List returns adapters with secrets (headers) redacted.
func (r *Runner) List() []Adapter {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []Adapter{}
	for _, a := range r.ads {
		c := *a
		if len(c.Headers) > 0 {
			h := map[string]string{}
			for k := range c.Headers {
				h[k] = "(set)"
			}
			c.Headers = h
		}
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (r *Runner) Get(id string) *Adapter {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.ads[id]
}

func (r *Runner) start(a *Adapter) {
	r.mu.Lock()
	if c := r.stops[a.ID]; c != nil {
		c()
	}
	r.ads[a.ID] = a
	ctx, cancel := context.WithCancel(context.Background())
	r.stops[a.ID] = cancel
	r.mu.Unlock()
	if !a.Enabled {
		a.LastStatus = "disabled"
		return
	}
	go func() {
		t := time.NewTicker(time.Duration(a.IntervalS) * time.Second)
		defer t.Stop()
		for {
			r.runOnce(ctx, a)
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
}

func (r *Runner) runOnce(ctx context.Context, a *Adapter) {
	status, n := r.pull(ctx, a)
	r.mu.Lock()
	a.LastRun = time.Now().UTC()
	a.LastStatus = status
	a.LastCount = n
	r.mu.Unlock()
	if status != "ok" {
		log.Printf("adapter %s: %s", a.ID, status)
	}
}

func (r *Runner) pull(ctx context.Context, a *Adapter) (string, int) {
	cctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, "GET", a.URL, nil)
	if err != nil {
		return err.Error(), 0
	}
	req.Header.Set("User-Agent", "atlas-adapter/0.1")
	req.Header.Set("Accept", "application/json, application/geo+json")
	for k, v := range a.Headers {
		req.Header.Set(k, v)
	}
	c := r.client
	if a.Insecure {
		c = r.insec
	}
	resp, err := c.Do(req)
	if err != nil {
		return "fetch: " + err.Error(), 0
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 128<<20))
	if err != nil {
		return "read: " + err.Error(), 0
	}
	if resp.StatusCode != 200 {
		return fmt.Sprintf("upstream HTTP %d", resp.StatusCode), 0
	}
	tmu.RLock()
	ti := transforms[a.Transform]
	tmu.RUnlock()
	fc, err := ti.fn(b, a.Options)
	if err != nil {
		return "transform: " + err.Error(), 0
	}
	n, err := r.s.Upsert(a.Layer, fc, a.Replace)
	if err != nil {
		return "upsert: " + err.Error(), 0
	}
	return "ok", n
}

// --- small LRU for rendered POI tiles ---

type tileCache struct {
	mu  sync.Mutex
	max int
	ll  *list.List
	m   map[string]*list.Element
}

type tcEntry struct {
	key, layer string
	b          []byte
}

func newTileCache(max int) *tileCache {
	return &tileCache{max: max, ll: list.New(), m: map[string]*list.Element{}}
}

func (c *tileCache) get(k string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.m[k]; ok {
		c.ll.MoveToFront(e)
		return e.Value.(*tcEntry).b, true
	}
	return nil, false
}

func (c *tileCache) put(k, layer string, b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.m[k]; ok {
		return
	}
	c.m[k] = c.ll.PushFront(&tcEntry{k, layer, b})
	for c.ll.Len() > c.max {
		e := c.ll.Back()
		c.ll.Remove(e)
		delete(c.m, e.Value.(*tcEntry).key)
	}
}

func (c *tileCache) dropLayer(layer string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for e := c.ll.Front(); e != nil; {
		n := e.Next()
		if e.Value.(*tcEntry).layer == layer {
			c.ll.Remove(e)
			delete(c.m, e.Value.(*tcEntry).key)
		}
		e = n
	}
}

func (c *tileCache) dropAll() {
	c.mu.Lock()
	c.ll.Init()
	c.m = map[string]*list.Element{}
	c.mu.Unlock()
}
