// Package seed pre-fetches tiles for an area (bbox, radius, or a polyline
// corridor such as a planned route) into the bulk archives. Jobs persist in
// SQLite and resume after restarts; progress, rate and ETA are tracked live.
package seed

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sworrl/atlas/internal/tiles"
)

type Spec struct {
	Name     string       `json:"name"`
	Layers   []string     `json:"layers"`
	MinZoom  int          `json:"minzoom"`
	MaxZoom  int          `json:"maxzoom"`
	BBox     []float64    `json:"bbox,omitempty"`     // w,s,e,n
	Center   []float64    `json:"center,omitempty"`   // lon,lat
	RadiusKm float64      `json:"radius_km,omitempty"`
	Line     [][2]float64 `json:"polyline,omitempty"` // [[lon,lat],...]
	BufferM  float64      `json:"buffer_m,omitempty"`
	Priority int          `json:"priority,omitempty"`
	Workers  int          `json:"workers,omitempty"`
	Owner    string       `json:"owner,omitempty"`
	Frames   int          `json:"frames,omitempty"`    // time layers: seed the N most recent frames
	MaxTiles int64        `json:"max_tiles,omitempty"` // cap (centre-first ordering keeps the useful tiles)
	Force    bool         `json:"force,omitempty"`     // bypass the re-prefetch guard
}

type Job struct {
	ID       int64     `json:"id"`
	Spec     Spec      `json:"spec"`
	State    string    `json:"state"` // queued running done failed cancelled
	Total    int64     `json:"total"`
	Done     int64     `json:"done"`
	Fetched  int64     `json:"fetched"`
	Failed   int64     `json:"failed"`
	Created  time.Time `json:"created"`
	Started  time.Time `json:"started,omitempty"`
	Finished time.Time `json:"finished,omitempty"`
	Error    string    `json:"error,omitempty"`
	RateUPS  float64   `json:"rate_units_per_s"`
	ETA      string    `json:"eta,omitempty"`
	Percent  float64   `json:"percent"`
	cursor   int64

	done, fetched, failed atomic.Int64
	cancel                context.CancelFunc
	window                []sample
}

type sample struct {
	t time.Time
	n int64
}

type Manager struct {
	db       *sql.DB
	svc      *tiles.Service
	mu       sync.Mutex
	jobs     map[int64]*Job
	maxRun   int
	wake     chan struct{}
	stopping bool
	running  sync.WaitGroup
}

// Shutdown stops running jobs without marking them cancelled (they resume on
// the next start) and waits for workers to finish their in-flight tiles.
func (m *Manager) Shutdown(timeout time.Duration) {
	m.mu.Lock()
	m.stopping = true
	for _, j := range m.jobs {
		if j.State == "running" && j.cancel != nil {
			j.cancel()
		}
	}
	m.mu.Unlock()
	done := make(chan struct{})
	go func() { m.running.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(timeout):
	}
}

func NewManager(db *sql.DB, svc *tiles.Service, maxRunning int) (*Manager, error) {
	_, err := db.Exec(`CREATE TABLE IF NOT EXISTS seed_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, spec TEXT, state TEXT,
		total INTEGER, done INTEGER, fetched INTEGER, failed INTEGER, cursor INTEGER, created INTEGER, started INTEGER, finished INTEGER, error TEXT)`)
	if err != nil {
		return nil, err
	}
	m := &Manager{db: db, svc: svc, jobs: map[int64]*Job{}, maxRun: maxRunning, wake: make(chan struct{}, 1)}
	rows, err := db.Query(`SELECT id,spec,state,total,done,fetched,failed,cursor,created,started,finished,error FROM seed_jobs`)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		j := &Job{}
		var spec string
		var c, s, f int64
		rows.Scan(&j.ID, &spec, &j.State, &j.Total, &j.Done, &j.Fetched, &j.Failed, &j.cursor, &c, &s, &f, &j.Error)
		json.Unmarshal([]byte(spec), &j.Spec)
		j.Created = time.Unix(c, 0)
		if s > 0 {
			j.Started = time.Unix(s, 0)
		}
		if f > 0 {
			j.Finished = time.Unix(f, 0)
		}
		if j.State == "running" {
			j.State = "queued" // resume
		}
		j.done.Store(j.Done)
		j.fetched.Store(j.Fetched)
		j.failed.Store(j.Failed)
		m.jobs[j.ID] = j
	}
	rows.Close()
	go m.scheduler()
	return m, nil
}

func (m *Manager) Validate(s *Spec) error {
	if len(s.Layers) == 0 {
		return errors.New("layers required")
	}
	maxZ := 0
	for _, l := range s.Layers {
		ly := m.svc.Layers[l]
		if ly == nil || !ly.IsSeedable() {
			return fmt.Errorf("layer %q is not seedable (pipeline-built, alias, or cache policy forbids bulk fetch)", l)
		}
		if ly.Time != nil && s.Frames <= 0 {
			s.Frames = 1
		}
		if ly.MaxZoom > maxZ {
			maxZ = ly.MaxZoom
		}
	}
	// each layer is clamped to its own zoom range during iteration
	if s.MaxZoom > maxZ {
		s.MaxZoom = maxZ
	}
	if s.MinZoom < 0 || s.MaxZoom > 20 || s.MinZoom > s.MaxZoom {
		return errors.New("bad zoom range")
	}
	switch {
	case len(s.BBox) == 4:
	case len(s.Center) == 2 && s.RadiusKm > 0:
		if s.RadiusKm > 2000 {
			return errors.New("radius_km too large")
		}
	case len(s.Line) >= 2:
		if s.BufferM <= 0 {
			s.BufferM = 2000
		}
		if s.BufferM > 50000 {
			return errors.New("buffer_m too large (max 50 km)")
		}
	default:
		return errors.New("need bbox, center+radius_km, or polyline")
	}
	if s.Workers <= 0 || s.Workers > 64 {
		s.Workers = 16
	}
	if s.Name == "" {
		s.Name = "seed"
	}
	return nil
}

// Count returns the number of work units without doing any work.
func (m *Manager) Count(s Spec) int64 {
	var n int64
	m.iterate(s, 0, func(u unit) bool { n++; return true })
	return n
}

func (m *Manager) Submit(s Spec) (*Job, error) {
	if err := m.Validate(&s); err != nil {
		return nil, err
	}
	if !s.Force {
		if j := m.recentSimilar(s); j != nil {
			return m.snapshotLocked(j), nil
		}
	}
	total := m.Count(s)
	if s.MaxTiles > 0 && total > s.MaxTiles {
		total = s.MaxTiles
	}
	if total > 50_000_000 {
		return nil, fmt.Errorf("job too large (%d tiles); split it", total)
	}
	spec, _ := json.Marshal(s)
	now := time.Now()
	res, err := m.db.Exec(`INSERT INTO seed_jobs(spec,state,total,done,fetched,failed,cursor,created,started,finished,error) VALUES(?,?,?,0,0,0,0,?,0,0,'')`,
		string(spec), "queued", total, now.Unix())
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	j := &Job{ID: id, Spec: s, State: "queued", Total: total, Created: now}
	m.mu.Lock()
	m.jobs[id] = j
	m.mu.Unlock()
	m.kick()
	return j, nil
}

// recentSimilar implements BeaconFix's re-prefetch guard: a job for the same
// layers/zooms whose centre is within half the radius, started in the last 30
// minutes (or still queued/running), is returned instead of starting another.
func (m *Manager) recentSimilar(s Spec) *Job {
	if len(s.Center) != 2 {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, j := range m.jobs {
		o := j.Spec
		if len(o.Center) != 2 || o.MinZoom != s.MinZoom || o.MaxZoom != s.MaxZoom || fmt.Sprint(o.Layers) != fmt.Sprint(s.Layers) {
			continue
		}
		active := j.State == "queued" || j.State == "running"
		if !active && time.Since(j.Created) > 30*time.Minute {
			continue
		}
		if haversine(o.Center[0], o.Center[1], s.Center[0], s.Center[1]) < s.RadiusKm*1000/2 && o.RadiusKm >= s.RadiusKm {
			return j
		}
	}
	return nil
}

func (m *Manager) snapshotLocked(j *Job) *Job {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.snapshot(j)
}

func (m *Manager) kick() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

func (m *Manager) Cancel(id int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	j := m.jobs[id]
	if j == nil {
		return errors.New("no such job")
	}
	if j.cancel != nil {
		j.cancel()
	}
	if j.State == "queued" || j.State == "running" {
		j.State = "cancelled"
		j.Finished = time.Now()
		m.persist(j)
	}
	return nil
}

func (m *Manager) Get(id int64) *Job {
	m.mu.Lock()
	defer m.mu.Unlock()
	if j := m.jobs[id]; j != nil {
		return m.snapshot(j)
	}
	return nil
}

func (m *Manager) List() []*Job {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []*Job{}
	for _, j := range m.jobs {
		out = append(out, m.snapshot(j))
	}
	sort.Slice(out, func(a, b int) bool { return out[a].ID > out[b].ID })
	return out
}

func (m *Manager) snapshot(j *Job) *Job {
	c := &Job{ID: j.ID, Spec: j.Spec, State: j.State, Total: j.Total, Created: j.Created, Started: j.Started, Finished: j.Finished, Error: j.Error}
	c.Done, c.Fetched, c.Failed = j.done.Load(), j.fetched.Load(), j.failed.Load()
	if c.Total > 0 {
		c.Percent = math.Round(1000*float64(c.Done)/float64(c.Total)) / 10
	}
	if len(j.window) >= 2 {
		a, b := j.window[0], j.window[len(j.window)-1]
		if dt := b.t.Sub(a.t).Seconds(); dt > 0 {
			c.RateUPS = math.Round(10*float64(b.n-a.n)/dt) / 10
		}
	}
	if c.State == "running" && c.RateUPS > 0 {
		c.ETA = (time.Duration(float64(c.Total-c.Done)/c.RateUPS) * time.Second).Round(time.Minute).String()
	}
	return c
}

func (m *Manager) persist(j *Job) {
	var s, f int64
	if !j.Started.IsZero() {
		s = j.Started.Unix()
	}
	if !j.Finished.IsZero() {
		f = j.Finished.Unix()
	}
	m.db.Exec(`UPDATE seed_jobs SET state=?,done=?,fetched=?,failed=?,cursor=?,started=?,finished=?,error=?,total=? WHERE id=?`,
		j.State, j.done.Load(), j.fetched.Load(), j.failed.Load(), j.cursor, s, f, j.Error, j.Total, j.ID)
}

func (m *Manager) scheduler() {
	tick := time.NewTicker(5 * time.Second)
	for {
		m.mu.Lock()
		running := 0
		var queued []*Job
		for _, j := range m.jobs {
			switch j.State {
			case "running":
				running++
				j.window = append(j.window, sample{time.Now(), j.done.Load()})
				if len(j.window) > 60 { // ~5 min window
					j.window = j.window[len(j.window)-60:]
				}
				m.persist(j)
			case "queued":
				queued = append(queued, j)
			}
		}
		sort.Slice(queued, func(a, b int) bool {
			if queued[a].Spec.Priority != queued[b].Spec.Priority {
				return queued[a].Spec.Priority > queued[b].Spec.Priority
			}
			return queued[a].ID < queued[b].ID
		})
		for _, j := range queued {
			if running >= m.maxRun || m.stopping {
				break
			}
			running++
			ctx, cancel := context.WithCancel(context.Background())
			j.cancel = cancel
			j.State = "running"
			if j.Started.IsZero() {
				j.Started = time.Now()
			}
			m.persist(j)
			m.running.Add(1)
			go m.run(ctx, j)
		}
		m.mu.Unlock()
		select {
		case <-tick.C:
		case <-m.wake:
		}
	}
}

func (m *Manager) run(ctx context.Context, j *Job) {
	defer m.running.Done()
	start := j.cursor
	j.done.Store(start) // units before the resume cursor are complete; the rest are recounted
	log.Printf("seed job %d %q: starting at unit %d of %d", j.ID, j.Spec.Name, start, j.Total)
	units := make(chan unit, 256)
	var wg sync.WaitGroup
	for i := 0; i < j.Spec.Workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for u := range units {
				fetched, err := m.svc.Seed(ctx, u.layer, u.frame, u.z, u.x, u.y)
				if err != nil && ctx.Err() == nil {
					j.failed.Add(1)
					if errors.Is(err, tiles.ErrPaused) {
						m.mu.Lock()
						j.Error = "upstream refused repeatedly (403); job stopped to stay polite"
						j.State = "failed"
						m.mu.Unlock()
						if j.cancel != nil {
							j.cancel()
						}
					}
				}
				if fetched {
					j.fetched.Add(1)
				}
				j.done.Add(1)
			}
		}()
	}
	var idx int64
	m.iterate(j.Spec, start, func(u unit) bool {
		select {
		case units <- u:
		case <-ctx.Done():
			return false
		}
		idx++
		m.mu.Lock()
		// conservative resume point: dispatched minus what may be in flight
		if c := start + idx - int64(cap(units)) - int64(j.Spec.Workers); c > j.cursor {
			j.cursor = c
		}
		m.mu.Unlock()
		return true
	})
	close(units)
	wg.Wait()
	m.mu.Lock()
	defer m.mu.Unlock()
	if j.State == "running" {
		if ctx.Err() != nil && m.stopping {
			j.State = "queued" // resume after restart
		} else if ctx.Err() != nil {
			j.State = "cancelled"
		} else {
			j.State = "done"
			j.cursor = j.Total
			j.done.Store(j.Total)
		}
		j.Finished = time.Now()
	}
	m.persist(j)
	log.Printf("seed job %d %q: %s (fetched %d, failed %d)", j.ID, j.Spec.Name, j.State, j.fetched.Load(), j.failed.Load())
}

type unit struct {
	layer   string
	frame   string
	z, x, y int
}

// iterate yields work units in a deterministic order, skipping the first `skip`.
// For metatile layers only one unit per metatile block is emitted.
func (m *Manager) iterate(s Spec, skip int64, yield func(unit) bool) {
	var n int64
	emit := func(u unit) bool {
		n++
		if s.MaxTiles > 0 && n > s.MaxTiles {
			return false
		}
		if n <= skip {
			return true
		}
		return yield(u)
	}
	// Iterate zoom-by-zoom (coarsest -> finest) and interleave across layers at each
	// zoom so all upstream servers work in parallel and every layer is populated
	// from the center outward simultaneously.
	for z := s.MinZoom; z <= s.MaxZoom; z++ {
		type layerPlan struct {
			lid    string
			frames []string
			ts     [][2]int
		}
		var plans []layerPlan
		maxLen := 0
		for _, lid := range s.Layers {
			l := m.svc.Layers[lid]
			if l == nil || z < l.MinZoom || z > l.MaxZoom {
				continue
			}
			step := 1
			if l.Kind == tiles.KindArcGIS {
				step = l.Meta
				if step <= 0 {
					step = 8
				}
				if nn := 1 << uint(z); step > nn {
					step = nn
				}
			}
			frames := []string{""}
			if l.Time != nil {
				frames = l.Frames(time.Now(), s.Frames)
			}
			ts := tilesFor(s, z, step)
			if len(ts) > maxLen {
				maxLen = len(ts)
			}
			plans = append(plans, layerPlan{lid: lid, frames: frames, ts: ts})
		}
		for i := 0; i < maxLen; i++ {
			for _, p := range plans {
				if i >= len(p.ts) {
					continue
				}
				t := p.ts[i]
				for _, fr := range p.frames {
					if !emit(unit{p.lid, fr, z, t[0], t[1]}) {
						return
					}
				}
			}
		}
	}
}

// tilesFor returns the (block-aligned when step>1) tiles covering the area at zoom z.
func tilesFor(s Spec, z, step int) [][2]int {
	var out [][2]int
	add := func(x, y int) { out = append(out, [2]int{x, y}) }
	switch {
	case len(s.Line) >= 2:
		set := map[[2]int]bool{}
		tileM := 40075016.686 / float64(int(1)<<uint(z)) * float64(step)
		for i := 0; i+1 < len(s.Line); i++ {
			a, b := s.Line[i], s.Line[i+1]
			d := haversine(a[0], a[1], b[0], b[1])
			ns := int(d/(tileM*math.Cos(a[1]*math.Pi/180)/2)) + 1
			for k := 0; k <= ns; k++ {
				f := float64(k) / float64(ns)
				lon, lat := a[0]+(b[0]-a[0])*f, a[1]+(b[1]-a[1])*f
				dlat := s.BufferM / 111320
				dlon := s.BufferM / (111320 * math.Cos(lat*math.Pi/180))
				x0, y0 := tiles.LonLatToTile(lon-dlon, lat+dlat, z)
				x1, y1 := tiles.LonLatToTile(lon+dlon, lat-dlat, z)
				for y := y0 / step * step; y <= y1; y += step {
					for x := x0 / step * step; x <= x1; x += step {
						if set[[2]int{x, y}] {
							continue
						}
						if distToBlock(lon, lat, z, x, y, step) <= s.BufferM {
							set[[2]int{x, y}] = true
						}
					}
				}
			}
		}
		for k := range set {
			out = append(out, k)
		}
		sort.Slice(out, func(a, b int) bool {
			if out[a][1] != out[b][1] {
				return out[a][1] < out[b][1]
			}
			return out[a][0] < out[b][0]
		})
	default:
		var w, so, e, n float64
		if len(s.BBox) == 4 {
			w, so, e, n = s.BBox[0], s.BBox[1], s.BBox[2], s.BBox[3]
		} else {
			lon, lat := s.Center[0], s.Center[1]
			dlat := s.RadiusKm * 1000 / 111320
			dlon := s.RadiusKm * 1000 / (111320 * math.Cos(lat*math.Pi/180))
			w, so, e, n = lon-dlon, lat-dlat, lon+dlon, lat+dlat
		}
		x0, y0 := tiles.LonLatToTile(w, n, z)
		x1, y1 := tiles.LonLatToTile(e, so, z)
		for y := y0 / step * step; y <= y1; y += step {
			for x := x0 / step * step; x <= x1; x += step {
				if len(s.Center) == 2 && len(s.BBox) != 4 {
					if distToBlock(s.Center[0], s.Center[1], z, x, y, step) > s.RadiusKm*1000 {
						continue
					}
				}
				add(x, y)
			}
		}
		if len(s.Center) == 2 && len(s.BBox) != 4 {
			// centre first (BeaconFix prefetch order): useful tiles land even if the link drops
			cx, cy := tiles.LonLatToTile(s.Center[0], s.Center[1], z)
			sort.SliceStable(out, func(a, b int) bool {
				da := math.Hypot(float64(out[a][0]-cx), float64(out[a][1]-cy))
				db := math.Hypot(float64(out[b][0]-cx), float64(out[b][1]-cy))
				return da < db
			})
		}
	}
	return out
}

// distToBlock: metres from a point to the nearest point of a tile block.
func distToBlock(lon, lat float64, z, x, y, step int) float64 {
	w, _, _, n := tiles.TileBounds(z, x, y)
	_, s, e, _ := tiles.TileBounds(z, x+step-1, y+step-1)
	clon := math.Max(w, math.Min(e, lon))
	clat := math.Max(s, math.Min(n, lat))
	return haversine(lon, lat, clon, clat)
}

func haversine(lon1, lat1, lon2, lat2 float64) float64 {
	const R = 6371008.8
	p1, p2 := lat1*math.Pi/180, lat2*math.Pi/180
	dp, dl := p2-p1, (lon2-lon1)*math.Pi/180
	a := math.Sin(dp/2)*math.Sin(dp/2) + math.Cos(p1)*math.Cos(p2)*math.Sin(dl/2)*math.Sin(dl/2)
	return 2 * R * math.Asin(math.Min(1, math.Sqrt(a)))
}
