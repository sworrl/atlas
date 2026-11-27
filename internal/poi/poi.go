// Package poi stores project-owned overlay layers (points/lines/polygons as
// GeoJSON), serves them as GeoJSON or on-the-fly vector tiles, streams live
// changes over SSE, and runs pull adapters for projects that cannot push.
package poi

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/paulmach/orb"
	"github.com/paulmach/orb/encoding/mvt"
	"github.com/paulmach/orb/geojson"
	"github.com/paulmach/orb/maptile"
	"github.com/paulmach/orb/simplify"
)

type Layer struct {
	ID           string          `json:"id"`      // "<project>.<name>"
	Project      string          `json:"project"` // namespace / owning app
	Name         string          `json:"name"`
	Kind         string          `json:"kind"`  // static | live
	TTL          int             `json:"ttl_s"` // live layers: feature lifetime since last update
	Visibility   string          `json:"visibility"` // private | lan
	Icon         string          `json:"icon,omitempty"`  // sprite name, emoji, or inline SVG
	Style        json.RawMessage `json:"style,omitempty"` // {color, radius, width, fill_opacity, label}
	Legend       json.RawMessage `json:"legend,omitempty"`
	LinkTemplate string          `json:"link_template,omitempty"` // e.g. https://app/x/{id}
	Description  string          `json:"description,omitempty"`
	Source       string          `json:"source,omitempty"`
	Attribution  string          `json:"attribution,omitempty"`
	Updated      time.Time       `json:"updated"`
	Count        int             `json:"count"`
	Bounds       []float64       `json:"bounds,omitempty"`
}

var idRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,40}\.[a-z0-9][a-z0-9_.-]{0,80}$`)

type feat struct {
	f          *geojson.Feature
	id         string
	name       string
	search     string
	bound      orb.Bound
	validFrom  int64 // unix, 0 = open
	validUntil int64
	updated    int64
}

type layerData struct {
	meta  *Layer
	feats map[string]*feat
	ver   int64
}

type Event struct {
	Type     string             `json:"type"` // upsert | delete | clear | layer
	Layer    string             `json:"layer"`
	Project  string             `json:"project"`
	Features []*geojson.Feature `json:"features,omitempty"`
	IDs      []string           `json:"ids,omitempty"`
}

type Store struct {
	db     *sql.DB
	mu     sync.RWMutex
	layers map[string]*layerData
	subMu  sync.Mutex
	subs   map[chan Event]struct{}
	tcache *tileCache
}

func Open(db *sql.DB) (*Store, error) {
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS poi_layers(id TEXT PRIMARY KEY, meta TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS poi_features(layer TEXT, fid TEXT, feature TEXT, updated INTEGER, PRIMARY KEY(layer,fid)) WITHOUT ROWID`,
		`CREATE TABLE IF NOT EXISTS poi_adapters(id TEXT PRIMARY KEY, spec TEXT NOT NULL)`,
	} {
		if _, err := db.Exec(q); err != nil {
			return nil, err
		}
	}
	s := &Store{db: db, layers: map[string]*layerData{}, subs: map[chan Event]struct{}{}, tcache: newTileCache(4000)}
	rows, err := db.Query(`SELECT id, meta FROM poi_layers`)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id, m string
		rows.Scan(&id, &m)
		var l Layer
		if json.Unmarshal([]byte(m), &l) == nil {
			s.layers[id] = &layerData{meta: &l, feats: map[string]*feat{}}
		}
	}
	rows.Close()
	// Features load in the background so the server starts serving tiles and
	// the UI immediately (224k features take ~30 s); POI reads fill in as it goes.
	go func() {
		t0 := time.Now()
		frows, err := db.Query(`SELECT layer, feature FROM poi_features`)
		if err != nil {
			log.Printf("poi load: %v", err)
			return
		}
		n := 0
		batch := make([]*feat, 0, 2048)
		lids := make([]string, 0, 2048)
		flush := func() {
			s.mu.Lock()
			for i, ft := range batch {
				if ld := s.layers[lids[i]]; ld != nil {
					if _, newer := ld.feats[ft.id]; !newer {
						ld.feats[ft.id] = ft
					}
					ld.ver++
				}
			}
			s.mu.Unlock()
			batch, lids = batch[:0], lids[:0]
		}
		for frows.Next() {
			var lid, fs string
			frows.Scan(&lid, &fs)
			f, err := geojson.UnmarshalFeature([]byte(fs))
			if err != nil {
				continue
			}
			if ft := index(f); ft != nil {
				batch, lids = append(batch, ft), append(lids, lid)
				n++
				if len(batch) == cap(batch) {
					flush()
				}
			}
		}
		frows.Close()
		flush()
		s.tcache.dropAll()
		log.Printf("poi: loaded %d features in %s", n, time.Since(t0).Round(time.Millisecond))
	}()
	go s.janitor()
	return s, nil
}

func index(f *geojson.Feature) *feat {
	if f == nil || f.Geometry == nil {
		return nil
	}
	id := fmt.Sprint(f.ID)
	if f.ID == nil || id == "" {
		return nil
	}
	ft := &feat{f: f, id: id, bound: f.Geometry.Bound()}
	ft.name, _ = f.Properties["name"].(string)
	var sb strings.Builder
	sb.WriteString(strings.ToLower(ft.name))
	if tags, ok := f.Properties["tags"].([]any); ok {
		for _, t := range tags {
			sb.WriteString(" " + strings.ToLower(fmt.Sprint(t)))
		}
	} else if t, ok := f.Properties["tags"].(string); ok {
		sb.WriteString(" " + strings.ToLower(t))
	}
	ft.search = sb.String()
	ft.validFrom = parseTime(f.Properties["valid_from"])
	ft.validUntil = parseTime(f.Properties["valid_until"])
	ft.updated = parseTime(f.Properties["updated"])
	return ft
}

func parseTime(v any) int64 {
	switch t := v.(type) {
	case string:
		if tt, err := time.Parse(time.RFC3339, t); err == nil {
			return tt.Unix()
		}
	case float64:
		if t > 1e12 {
			return int64(t / 1000)
		}
		return int64(t)
	}
	return 0
}

// --- layers ---

func (s *Store) UpsertLayer(l Layer) (*Layer, error) {
	if !idRe.MatchString(l.ID) {
		return nil, errors.New(`layer id must look like "<project>.<name>" (lowercase, digits, - _ .)`)
	}
	proj := strings.SplitN(l.ID, ".", 2)[0]
	if l.Project == "" {
		l.Project = proj
	}
	if l.Project != proj {
		return nil, errors.New("layer id prefix must equal project")
	}
	if l.Kind == "" {
		l.Kind = "static"
	}
	if l.Kind != "static" && l.Kind != "live" {
		return nil, errors.New("kind must be static or live")
	}
	if l.Visibility == "" {
		l.Visibility = "private"
	}
	if l.Visibility != "private" && l.Visibility != "lan" {
		return nil, errors.New("visibility must be private or lan")
	}
	if l.Kind == "live" && l.TTL <= 0 {
		l.TTL = 120
	}
	if l.Name == "" {
		l.Name = l.ID
	}
	l.Updated = time.Now().UTC()
	b, _ := json.Marshal(l)
	if _, err := s.db.Exec(`INSERT OR REPLACE INTO poi_layers(id, meta) VALUES(?,?)`, l.ID, string(b)); err != nil {
		return nil, err
	}
	s.mu.Lock()
	if ld := s.layers[l.ID]; ld != nil {
		ld.meta = &l
		ld.ver++
	} else {
		s.layers[l.ID] = &layerData{meta: &l, feats: map[string]*feat{}}
	}
	s.mu.Unlock()
	s.publish(Event{Type: "layer", Layer: l.ID, Project: l.Project})
	return &l, nil
}

func (s *Store) DeleteLayer(id string) error {
	s.mu.Lock()
	delete(s.layers, id)
	s.mu.Unlock()
	s.db.Exec(`DELETE FROM poi_features WHERE layer=?`, id)
	_, err := s.db.Exec(`DELETE FROM poi_layers WHERE id=?`, id)
	s.publish(Event{Type: "clear", Layer: id})
	return err
}

func (s *Store) Layer(id string) *Layer {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if ld := s.layers[id]; ld != nil {
		return s.describe(ld)
	}
	return nil
}

func (s *Store) describe(ld *layerData) *Layer {
	c := *ld.meta
	c.Count = len(ld.feats)
	var b orb.Bound
	first := true
	for _, f := range ld.feats {
		if first {
			b, first = f.bound, false
		} else {
			b = b.Union(f.bound)
		}
	}
	if !first {
		c.Bounds = []float64{b.Min[0], b.Min[1], b.Max[0], b.Max[1]}
	}
	return &c
}

// Layers lists layers the predicate allows.
func (s *Store) Layers(can func(*Layer) bool) []*Layer {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := []*Layer{}
	for _, ld := range s.layers {
		if can(ld.meta) {
			out = append(out, s.describe(ld))
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a].ID < out[b].ID })
	return out
}

// --- features ---

// Upsert merges features into a layer. replace=true drops features not present.
func (s *Store) Upsert(layerID string, fc *geojson.FeatureCollection, replace bool) (int, error) {
	s.mu.Lock()
	ld := s.layers[layerID]
	if ld == nil {
		s.mu.Unlock()
		return 0, errors.New("no such layer")
	}
	now := time.Now().UTC()
	var add []*feat
	for i, f := range fc.Features {
		if f.ID == nil || fmt.Sprint(f.ID) == "" {
			if v, ok := f.Properties["id"]; ok {
				f.ID = fmt.Sprint(v)
			} else {
				f.ID = fmt.Sprintf("f%d-%d", now.UnixNano(), i)
			}
		} else {
			f.ID = fmt.Sprint(f.ID)
		}
		if f.Properties == nil {
			f.Properties = geojson.Properties{}
		}
		f.Properties["updated"] = now.Format(time.RFC3339)
		if ld.meta.Kind == "live" {
			if _, ok := f.Properties["valid_until"]; !ok {
				f.Properties["valid_until"] = now.Add(time.Duration(ld.meta.TTL) * time.Second).Format(time.RFC3339)
			}
		}
		if ft := index(f); ft != nil {
			add = append(add, ft)
		}
	}
	var removed []string
	if replace {
		keep := map[string]bool{}
		for _, a := range add {
			keep[a.id] = true
		}
		for id := range ld.feats {
			if !keep[id] {
				removed = append(removed, id)
				delete(ld.feats, id)
			}
		}
	}
	for _, a := range add {
		ld.feats[a.id] = a
	}
	ld.ver++
	s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	for _, id := range removed {
		tx.Exec(`DELETE FROM poi_features WHERE layer=? AND fid=?`, layerID, id)
	}
	for _, a := range add {
		b, _ := a.f.MarshalJSON()
		tx.Exec(`INSERT OR REPLACE INTO poi_features(layer,fid,feature,updated) VALUES(?,?,?,?)`, layerID, a.id, string(b), now.Unix())
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	s.tcache.dropLayer(layerID)
	fs := make([]*geojson.Feature, len(add))
	for i, a := range add {
		fs[i] = a.f
	}
	if len(fs) > 0 {
		s.publish(Event{Type: "upsert", Layer: layerID, Project: ld.meta.Project, Features: fs})
	}
	if len(removed) > 0 {
		s.publish(Event{Type: "delete", Layer: layerID, Project: ld.meta.Project, IDs: removed})
	}
	return len(add), nil
}

func (s *Store) DeleteFeatures(layerID string, ids []string) int {
	s.mu.Lock()
	ld := s.layers[layerID]
	n := 0
	if ld != nil {
		for _, id := range ids {
			if _, ok := ld.feats[id]; ok {
				delete(ld.feats, id)
				n++
			}
		}
		ld.ver++
	}
	s.mu.Unlock()
	for _, id := range ids {
		s.db.Exec(`DELETE FROM poi_features WHERE layer=? AND fid=?`, layerID, id)
	}
	s.tcache.dropLayer(layerID)
	if n > 0 {
		s.publish(Event{Type: "delete", Layer: layerID, IDs: ids})
	}
	return n
}

type Query struct {
	BBox  []float64
	T     int64 // unix; 0 = now for live layers, ignore for static
	Limit int
}

func (q Query) visible(f *feat, live bool) bool {
	t := q.T
	if t == 0 {
		if !live {
			goto box
		}
		t = time.Now().Unix()
	}
	if f.validFrom != 0 && t < f.validFrom {
		return false
	}
	if f.validUntil != 0 && t > f.validUntil {
		return false
	}
box:
	if len(q.BBox) == 4 {
		bb := orb.Bound{Min: orb.Point{q.BBox[0], q.BBox[1]}, Max: orb.Point{q.BBox[2], q.BBox[3]}}
		return bb.Intersects(f.bound)
	}
	return true
}

func (s *Store) Features(layerID string, q Query) *geojson.FeatureCollection {
	s.mu.RLock()
	defer s.mu.RUnlock()
	fc := geojson.NewFeatureCollection()
	ld := s.layers[layerID]
	if ld == nil {
		return fc
	}
	live := ld.meta.Kind == "live"
	for _, f := range ld.feats {
		if q.visible(f, live) {
			fc.Append(f.f)
			if q.Limit > 0 && len(fc.Features) >= q.Limit {
				break
			}
		}
	}
	return fc
}

// Feature returns a single feature by layer ID and feature ID.
func (s *Store) Feature(layerID, fid string) *geojson.Feature {
	s.mu.RLock()
	defer s.mu.RUnlock()
	ld := s.layers[layerID]
	if ld == nil {
		return nil
	}
	if ft, ok := ld.feats[fid]; ok && ft != nil {
		return ft.f
	}
	return nil
}

// NearbyHit describes a POI feature near a query coordinate.
type NearbyHit struct {
	Layer      string             `json:"layer"`
	LayerName  string             `json:"layer_name,omitempty"`
	Project    string             `json:"project"`
	ID         string             `json:"id"`
	Name       string             `json:"name"`
	Lon        float64            `json:"lon"`
	Lat        float64            `json:"lat"`
	DistanceM  float64            `json:"distance_m"`
	BearingDeg float64            `json:"bearing_deg"`
	Properties geojson.Properties `json:"properties,omitempty"`
}

func haversineM(lat1, lon1, lat2, lon2 float64) float64 {
	const R = 6371008.8
	p1 := lat1 * math.Pi / 180.0
	p2 := lat2 * math.Pi / 180.0
	dp := (lat2 - lat1) * math.Pi / 180.0
	dl := (lon2 - lon1) * math.Pi / 180.0
	a := math.Sin(dp/2)*math.Sin(dp/2) + math.Cos(p1)*math.Cos(p2)*math.Sin(dl/2)*math.Sin(dl/2)
	return 2 * R * math.Asin(math.Sqrt(math.Min(1.0, a)))
}

func bearingDeg(lat1, lon1, lat2, lon2 float64) float64 {
	p1 := lat1 * math.Pi / 180.0
	p2 := lat2 * math.Pi / 180.0
	dl := (lon2 - lon1) * math.Pi / 180.0
	y := math.Sin(dl) * math.Cos(p2)
	x := math.Cos(p1)*math.Sin(p2) - math.Sin(p1)*math.Cos(p2)*math.Cos(dl)
	b := math.Atan2(y, x) * 180.0 / math.Pi
	if b < 0 {
		b += 360.0
	}
	return b
}

// Nearby finds features across readable layers within radiusM metres of (lat, lon),
// sorted by ascending distance.
func (s *Store) Nearby(lat, lon, radiusM float64, wantLayers []string, can func(*Layer) bool, limit int) []NearbyHit {
	if radiusM <= 0 {
		radiusM = 25000
	}
	if radiusM > 200000 {
		radiusM = 200000
	}
	if limit <= 0 {
		limit = 40
	}
	want := map[string]bool{}
	for _, l := range wantLayers {
		l = strings.TrimSpace(l)
		if l != "" {
			want[l] = true
		}
	}
	dLat := (radiusM / 111320.0) * 1.15
	cosLat := math.Cos(lat * math.Pi / 180.0)
	if cosLat < 0.05 {
		cosLat = 0.05
	}
	dLon := (radiusM / (111320.0 * cosLat)) * 1.15
	bb := orb.Bound{
		Min: orb.Point{lon - dLon, lat - dLat},
		Max: orb.Point{lon + dLon, lat + dLat},
	}

	now := time.Now().Unix()
	s.mu.RLock()
	var hits []NearbyHit
	for lid, ld := range s.layers {
		if len(want) > 0 && !want[lid] {
			continue
		}
		if !can(ld.meta) {
			continue
		}
		live := ld.meta.Kind == "live"
		for _, f := range ld.feats {
			if live {
				if f.validFrom != 0 && now < f.validFrom {
					continue
				}
				if f.validUntil != 0 && now > f.validUntil {
					continue
				}
			}
			if !bb.Intersects(f.bound) {
				continue
			}
			c := f.bound.Center()
			d := haversineM(lat, lon, c[1], c[0])
			// If it's a polygon/bbox containing the query point, distance is 0 if inside bound
			if f.bound.Contains(orb.Point{lon, lat}) && f.bound.Min != f.bound.Max {
				d = 0
			}
			if d > radiusM {
				continue
			}
			hits = append(hits, NearbyHit{
				Layer:      lid,
				LayerName:  ld.meta.Name,
				Project:    ld.meta.Project,
				ID:         f.id,
				Name:       f.name,
				Lon:        c[0],
				Lat:        c[1],
				DistanceM:  math.Round(d),
				BearingDeg: math.Round(bearingDeg(lat, lon, c[1], c[0])*10) / 10,
				Properties: f.f.Properties,
			})
		}
	}
	s.mu.RUnlock()

	sort.Slice(hits, func(i, j int) bool {
		return hits[i].DistanceM < hits[j].DistanceM
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits
}

// CorridorHit describes a POI feature within bufferM of a route polyline.
type CorridorHit struct {
	Layer      string             `json:"layer"`
	LayerName  string             `json:"layer_name,omitempty"`
	Project    string             `json:"project"`
	ID         string             `json:"id"`
	Name       string             `json:"name"`
	Lon        float64            `json:"lon"`
	Lat        float64            `json:"lat"`
	AlongM     float64            `json:"along_m"`
	OffsetM    float64            `json:"offset_m"`
	Properties geojson.Properties `json:"properties,omitempty"`
}

// Corridor finds POI features within bufferM metres of a route polyline
// (coords is slice of [lon, lat]), returning hits sorted by distance along route.
func (s *Store) Corridor(coords [][2]float64, bufferM float64, wantLayers []string, can func(*Layer) bool, limit int) []CorridorHit {
	if len(coords) < 2 {
		return nil
	}
	if bufferM <= 0 {
		bufferM = 5000
	}
	if bufferM > 80000 {
		bufferM = 80000
	}
	if limit <= 0 {
		limit = 150
	}
	// Subsample dense polylines to at most ~450 vertices for fast segment projection.
	pts := coords
	if len(pts) > 450 {
		step := float64(len(pts)-1) / 449.0
		sub := make([][2]float64, 0, 450)
		for i := 0; i < 449; i++ {
			sub = append(sub, pts[int(float64(i)*step)])
		}
		sub = append(sub, pts[len(pts)-1])
		pts = sub
	}

	cumDist := make([]float64, len(pts))
	minLon, maxLon := pts[0][0], pts[0][0]
	minLat, maxLat := pts[0][1], pts[0][1]
	for i := 1; i < len(pts); i++ {
		d := haversineM(pts[i-1][1], pts[i-1][0], pts[i][1], pts[i][0])
		cumDist[i] = cumDist[i-1] + d
		if pts[i][0] < minLon {
			minLon = pts[i][0]
		}
		if pts[i][0] > maxLon {
			maxLon = pts[i][0]
		}
		if pts[i][1] < minLat {
			minLat = pts[i][1]
		}
		if pts[i][1] > maxLat {
			maxLat = pts[i][1]
		}
	}

	midLat := (minLat + maxLat) * 0.5
	cosLat := math.Cos(midLat * math.Pi / 180.0)
	if cosLat < 0.05 {
		cosLat = 0.05
	}
	padLat := (bufferM / 111320.0) * 1.2
	padLon := (bufferM / (111320.0 * cosLat)) * 1.2
	routeBB := orb.Bound{
		Min: orb.Point{minLon - padLon, minLat - padLat},
		Max: orb.Point{maxLon + padLon, maxLat + padLat},
	}

	want := map[string]bool{}
	for _, l := range wantLayers {
		l = strings.TrimSpace(l)
		if l != "" {
			want[l] = true
		}
	}

	now := time.Now().Unix()
	s.mu.RLock()
	var hits []CorridorHit
	for lid, ld := range s.layers {
		if len(want) > 0 && !want[lid] {
			continue
		}
		if !can(ld.meta) {
			continue
		}
		live := ld.meta.Kind == "live"
		for _, f := range ld.feats {
			if live {
				if f.validFrom != 0 && now < f.validFrom {
					continue
				}
				if f.validUntil != 0 && now > f.validUntil {
					continue
				}
			}
			if !routeBB.Intersects(f.bound) {
				continue
			}
			c := f.bound.Center()
			pLon, pLat := c[0], c[1]
			isArea := f.bound.Min != f.bound.Max

			bestOff := math.MaxFloat64
			bestAlong := 0.0
			for i := 0; i < len(pts)-1; i++ {
				ax, ay := pts[i][0], pts[i][1]
				bx, by := pts[i+1][0], pts[i+1][1]
				if isArea && f.bound.Contains(orb.Point{ax, ay}) {
					bestOff = 0
					bestAlong = cumDist[i]
					break
				}
				// Local equirectangular projection in metres relative to segment start A
				dx := (bx - ax) * 111320.0 * cosLat
				dy := (by - ay) * 111320.0
				px := (pLon - ax) * 111320.0 * cosLat
				py := (pLat - ay) * 111320.0
				segLen2 := dx*dx + dy*dy
				t := 0.0
				if segLen2 > 1e-6 {
					t = (px*dx + py*dy) / segLen2
					if t < 0 {
						t = 0
					} else if t > 1 {
						t = 1
					}
				}
				cx := px - t*dx
				cy := py - t*dy
				distM := math.Hypot(cx, cy)
				if distM < bestOff {
					bestOff = distM
					bestAlong = cumDist[i] + t*(cumDist[i+1]-cumDist[i])
				}
			}
			if bestOff <= bufferM {
				hits = append(hits, CorridorHit{
					Layer:      lid,
					LayerName:  ld.meta.Name,
					Project:    ld.meta.Project,
					ID:         f.id,
					Name:       f.name,
					Lon:        pLon,
					Lat:        pLat,
					AlongM:     math.Round(bestAlong),
					OffsetM:    math.Round(bestOff),
					Properties: f.f.Properties,
				})
			}
		}
	}
	s.mu.RUnlock()

	sort.Slice(hits, func(i, j int) bool {
		if math.Abs(hits[i].AlongM-hits[j].AlongM) > 50 {
			return hits[i].AlongM < hits[j].AlongM
		}
		return hits[i].OffsetM < hits[j].OffsetM
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits
}

// Tile renders a layer as a Mapbox Vector Tile (layer name = layer id).
func (s *Store) Tile(layerID string, z, x, y int, t int64) ([]byte, error) {
	s.mu.RLock()
	ld := s.layers[layerID]
	if ld == nil {
		s.mu.RUnlock()
		return nil, errors.New("no such layer")
	}
	key := fmt.Sprintf("%s/%d/%d/%d/%d/%d", layerID, ld.ver, z, x, y, t/60)
	if b, ok := s.tcache.get(key); ok {
		s.mu.RUnlock()
		return b, nil
	}
	tile := maptile.New(uint32(x), uint32(y), maptile.Zoom(z))
	tb := tile.Bound()
	// pad by 5% so symbols on edges are not cut
	pad := (tb.Max[0] - tb.Min[0]) * 0.05
	q := Query{BBox: []float64{tb.Min[0] - pad, tb.Min[1] - pad, tb.Max[0] + pad, tb.Max[1] + pad}, T: t}
	fc := geojson.NewFeatureCollection()
	live := ld.meta.Kind == "live"
	for _, f := range ld.feats {
		if q.visible(f, live) {
			c := geojson.NewFeature(orb.Clone(f.f.Geometry))
			c.ID = f.f.ID
			c.Properties = flatten(f.f.Properties)
			c.Properties["_id"] = f.id
			fc.Append(c)
		}
	}
	s.mu.RUnlock()
	layers := mvt.NewLayers(map[string]*geojson.FeatureCollection{"poi": fc})
	layers.ProjectToTile(tile)
	layers.Clip(mvt.MapboxGLDefaultExtentBound)
	if z < 14 {
		layers.Simplify(simplify.DouglasPeucker(1.0))
	}
	layers.RemoveEmpty(1.0, 1.0)
	b, err := mvt.Marshal(layers)
	if err != nil {
		return nil, err
	}
	s.tcache.put(key, layerID, b)
	return b, nil
}

// flatten keeps MVT-compatible scalar properties; objects become JSON strings.
func flatten(p geojson.Properties) geojson.Properties {
	out := geojson.Properties{}
	for k, v := range p {
		switch vv := v.(type) {
		case string, float64, bool, int, int64:
			out[k] = vv
		case nil:
		default:
			b, _ := json.Marshal(vv)
			out[k] = string(b)
		}
	}
	return out
}

// Search does a case-insensitive substring match on name/tags.
type Hit struct {
	Layer   string    `json:"layer"`
	Project string    `json:"project"`
	ID      string    `json:"id"`
	Name    string    `json:"name"`
	Lon     float64   `json:"lon"`
	Lat     float64   `json:"lat"`
	Bounds  []float64 `json:"bounds"`
}

func (s *Store) Search(q string, can func(*Layer) bool, limit int) []Hit {
	q = strings.ToLower(strings.TrimSpace(q))
	if q == "" {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []Hit
	for lid, ld := range s.layers {
		if !can(ld.meta) {
			continue
		}
		for _, f := range ld.feats {
			if strings.Contains(f.search, q) {
				c := f.bound.Center()
				out = append(out, Hit{Layer: lid, Project: ld.meta.Project, ID: f.id, Name: f.name, Lon: c[0], Lat: c[1],
					Bounds: []float64{f.bound.Min[0], f.bound.Min[1], f.bound.Max[0], f.bound.Max[1]}})
				if len(out) >= limit {
					return out
				}
			}
		}
	}
	return out
}

// --- live stream ---

func (s *Store) Subscribe() chan Event {
	ch := make(chan Event, 256)
	s.subMu.Lock()
	s.subs[ch] = struct{}{}
	s.subMu.Unlock()
	return ch
}

func (s *Store) Unsubscribe(ch chan Event) {
	s.subMu.Lock()
	delete(s.subs, ch)
	s.subMu.Unlock()
}

func (s *Store) publish(e Event) {
	s.subMu.Lock()
	defer s.subMu.Unlock()
	for ch := range s.subs {
		select {
		case ch <- e:
		default: // slow consumer: drop
		}
	}
}

// janitor removes expired features from live layers.
func (s *Store) janitor() {
	for range time.Tick(30 * time.Second) {
		now := time.Now().Unix()
		type rm struct {
			layer string
			ids   []string
		}
		var dels []rm
		s.mu.RLock()
		for lid, ld := range s.layers {
			if ld.meta.Kind != "live" {
				continue
			}
			var ids []string
			for id, f := range ld.feats {
				if f.validUntil != 0 && f.validUntil < now {
					ids = append(ids, id)
				}
			}
			if len(ids) > 0 {
				dels = append(dels, rm{lid, ids})
			}
		}
		s.mu.RUnlock()
		for _, d := range dels {
			s.DeleteFeatures(d.layer, d.ids)
		}
		if len(dels) > 0 {
			log.Printf("poi janitor: expired features in %d live layers", len(dels))
		}
	}
}
