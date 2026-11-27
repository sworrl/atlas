// Package httpapi serves geomath over HTTP as JSON (and PNG for
// viewsheds). Mount it under a prefix with http.StripPrefix and wrap it in
// the host's authentication; it performs none itself.
//
// Every handler bounds its work (point counts, radii, time spans) so a
// single request stays well under a second on the LAN server, except
// viewsheds (≈ 1–3 s for 50 km at 512 px), which are limited to two at a
// time.
package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sworrl/atlas/geomath/astro"
	"github.com/sworrl/atlas/geomath/atmo"
	"github.com/sworrl/atlas/geomath/geodesic"
	"github.com/sworrl/atlas/geomath/geoid"
	"github.com/sworrl/atlas/geomath/mag"
	"github.com/sworrl/atlas/geomath/orbit"
	"github.com/sworrl/atlas/geomath/rf"
	"github.com/sworrl/atlas/geomath/wgs84"
)

// Elevation is the host's DEM: orthometric metres (NAVD88 for 3DEP).
type Elevation interface {
	Elevation(lat, lon float64) (metersNAVD88 float64, ok bool)
}

// Config wires data locations.
type Config struct {
	DataDir string    // /srv/atlas/bulk/sci (geoids/, stars/)
	Elev    Elevation // may be nil: terrain-dependent endpoints then return 503
	TLEDir  string    // cache for CelesTrak element sets
	// CelesTrakURL overrides the GP query base (default
	// https://celestrak.org/NORAD/elements/gp.php).
	CelesTrakURL string
	// HTTPClient for TLE fetches (default 20 s timeout).
	HTTPClient *http.Client
}

type api struct {
	cfg      Config
	egm2008  *geoid.Grid
	egm96    *geoid.Grid
	stars    []astro.Star
	starsErr error
	once     sync.Once
	ex       map[string]Explain
	tle      *tleCache
	vsSem    chan struct{}
}

// New builds the handler. Missing data files degrade the endpoints that
// need them (503 with a reason) rather than failing construction.
func New(cfg Config) http.Handler {
	a := &api{cfg: cfg, ex: explainIndex(), vsSem: make(chan struct{}, 2)}
	if g, err := geoid.Open(filepath.Join(cfg.DataDir, "geoids", "egm2008-2_5.pgm"), "EGM2008 2.5'"); err == nil {
		a.egm2008 = g
	}
	if g, err := geoid.Open(filepath.Join(cfg.DataDir, "geoids", "egm96-5.pgm"), "EGM96 5'"); err == nil {
		a.egm96 = g
	}
	a.tle = newTLECache(cfg)
	mux := http.NewServeMux()
	h := func(p string, f func(*http.Request) (any, error)) {
		mux.HandleFunc(p, func(w http.ResponseWriter, r *http.Request) {
			v, err := f(r)
			if err != nil {
				code := http.StatusBadRequest
				var he httpErr
				if errors.As(err, &he) {
					code = he.code
				}
				writeJSON(w, code, map[string]string{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusOK, v)
		})
	}
	h("/", a.index)
	h("/explain", func(*http.Request) (any, error) { return explains, nil })
	h("/explain/", a.explain)
	h("/sun", a.sun)
	h("/moon", a.moon)
	h("/sky", a.sky)
	h("/frame", a.frame)
	h("/frames", a.frames)
	h("/stars", a.starList)
	h("/eclipse", a.eclipse)
	h("/terminator", a.terminator)
	h("/geodesic/inverse", a.geoInverse)
	h("/geodesic/line", a.geoLine)
	h("/geodesic/area", a.geoArea)
	h("/geoid", a.geoidPoint)
	h("/geoid/grid", a.geoidGrid)
	h("/ellipsoid", a.ellipsoid)
	h("/magnetic", a.magnetic)
	h("/atmo/profile", a.atmoProfile)
	h("/refraction", a.refraction)
	h("/kfactor", a.kfactor)
	h("/rf/profile", a.rfProfile)
	mux.HandleFunc("/rf/viewshed", a.viewshed)
	h("/horizon", a.horizon)
	h("/sats/groups", a.satGroups)
	h("/sats/positions", a.satPositions)
	h("/sats/track", a.satTrack)
	h("/sats/passes", a.satPasses)
	return mux
}

type httpErr struct {
	code int
	msg  string
}

func (e httpErr) Error() string { return e.msg }

func unavailable(msg string) error { return httpErr{http.StatusServiceUnavailable, msg} }

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	_ = enc.Encode(sanitize(v))
}

// sanitize is a no-op hook; NaN/Inf are replaced by the json encoder's
// failure otherwise, so handlers clean their own values via fin().
func sanitize(v any) any { return v }

func fin(x float64) *float64 {
	if math.IsNaN(x) || math.IsInf(x, 0) {
		return nil
	}
	return &x
}

// ---- parameters ----

func fq(r *http.Request, k string, def float64) (float64, error) {
	s := r.URL.Query().Get(k)
	if s == "" {
		if math.IsNaN(def) {
			return 0, fmt.Errorf("missing %s", k)
		}
		return def, nil
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, fmt.Errorf("bad %s", k)
	}
	return v, nil
}

func must(r *http.Request, keys ...string) ([]float64, error) {
	out := make([]float64, len(keys))
	for i, k := range keys {
		v, err := fq(r, k, math.NaN())
		if err != nil {
			return nil, err
		}
		out[i] = v
	}
	return out, nil
}

func latlon(lat, lon float64) error {
	if lat < -90 || lat > 90 || lon < -540 || lon > 540 {
		return errors.New("lat/lon out of range")
	}
	return nil
}

func tq(r *http.Request) (time.Time, error) {
	s := r.URL.Query().Get("t")
	if s == "" || s == "now" {
		return time.Now().UTC(), nil
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), nil
	}
	if ms, err := strconv.ParseFloat(s, 64); err == nil {
		return time.UnixMilli(int64(ms)).UTC(), nil
	}
	return time.Time{}, errors.New("bad t (RFC3339 or Unix ms)")
}

func (a *api) observer(r *http.Request) (astro.Observer, error) {
	v, err := must(r, "lat", "lon")
	if err != nil {
		return astro.Observer{}, err
	}
	if err := latlon(v[0], v[1]); err != nil {
		return astro.Observer{}, err
	}
	o := astro.Observer{Lat: v[0], Lon: v[1]}
	if h, err := fq(r, "h", math.NaN()); err == nil {
		o.Elev = h
	} else if a.cfg.Elev != nil {
		if g, ok := a.cfg.Elev.Elevation(v[0], v[1]); ok {
			o.Elev = g
		}
	}
	o.Pressure, _ = fq(r, "p", 0)
	if o.Pressure == 0 {
		o.Pressure = atmo.StdAtm(o.Elev).P / 100
	}
	o.Temp, _ = fq(r, "temp", 0)
	if r.URL.Query().Get("temp") == "" {
		o.Temp = atmo.StdAtm(o.Elev).T - 273.15
	}
	return o, nil
}

// ---- index / explain ----

func (a *api) index(r *http.Request) (any, error) {
	if r.URL.Path != "/" {
		return nil, httpErr{http.StatusNotFound, "no such endpoint"}
	}
	return map[string]any{
		"endpoints": []string{"sun", "moon", "sky", "frame", "frames", "stars", "eclipse", "terminator", "geodesic/inverse", "geodesic/line", "geodesic/area",
			"geoid", "geoid/grid", "ellipsoid", "magnetic", "atmo/profile", "refraction", "kfactor", "rf/profile", "rf/viewshed", "horizon",
			"sats/groups", "sats/positions", "sats/track", "sats/passes", "explain", "explain/{id}"},
		"data": map[string]bool{"egm2008": a.egm2008 != nil, "egm96": a.egm96 != nil, "dem": a.cfg.Elev != nil, "wmm2025": true},
	}, nil
}

func (a *api) explain(r *http.Request) (any, error) {
	id := strings.TrimPrefix(r.URL.Path, "/explain/")
	if e, ok := a.ex[id]; ok {
		return e, nil
	}
	return nil, httpErr{http.StatusNotFound, "unknown model " + id}
}

// ---- astronomy ----

func (a *api) sun(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	o, err := a.observer(r)
	if err != nil {
		return nil, err
	}
	i := astro.At(t, math.NaN())
	return map[string]any{"time": t, "delta_t_s": i.DeltaT, "observer": o, "sun": astro.Sun(i, o), "events": astro.Events(t, o), "explain": "sun"}, nil
}

func (a *api) moon(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	i := astro.At(t, math.NaN())
	var op *astro.Observer
	if r.URL.Query().Get("lat") != "" {
		o, err := a.observer(r)
		if err != nil {
			return nil, err
		}
		op = &o
	}
	return map[string]any{"time": t, "moon": astro.Moon(i, op), "explain": "moon"}, nil
}

func (a *api) loadStars() ([]astro.Star, error) {
	a.once.Do(func() {
		a.stars, a.starsErr = astro.LoadBSC5(filepath.Join(a.cfg.DataDir, "stars", "bsc5.dat.gz"))
		sort.Slice(a.stars, func(i, j int) bool { return a.stars[i].Vmag < a.stars[j].Vmag })
	})
	if a.starsErr != nil {
		return nil, unavailable("star catalogue: " + a.starsErr.Error())
	}
	return a.stars, nil
}

type skyObj struct {
	Name string   `json:"name,omitempty"`
	Kind string   `json:"kind"`
	Az   float64  `json:"az"`
	El   float64  `json:"el"`
	Mag  float64  `json:"mag"`
	RGB  [3]uint8 `json:"rgb,omitempty"`
}

func (a *api) sky(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	o, err := a.observer(r)
	if err != nil {
		return nil, err
	}
	maxMag, _ := fq(r, "maxmag", 5)
	stars, err := a.loadStars()
	if err != nil {
		return nil, err
	}
	i := astro.At(t, math.NaN())
	ap := astro.NewApparent(i)
	var out []skyObj
	for _, s := range stars {
		if s.Vmag > maxMag {
			break
		}
		ra, dec := ap.Place(s)
		az, el := ap.Horizontal(ra, dec, o)
		if el < -1 {
			continue
		}
		out = append(out, skyObj{Name: s.Name, Kind: "star", Az: round(az, 3), El: round(el, 3), Mag: s.Vmag, RGB: astro.BVtoRGB(s.BV)})
	}
	for _, p := range astro.Planets(i, &o) {
		out = append(out, skyObj{Name: p.Name, Kind: "planet", Az: round(p.Azimuth, 3), El: round(p.Elevation, 3), Mag: round(p.Mag, 2)})
	}
	sun := astro.Sun(i, o)
	moon := astro.Moon(i, &o)
	return map[string]any{"time": t, "objects": out, "sun": map[string]float64{"az": sun.Azimuth, "el": sun.Elevation},
		"moon": map[string]any{"az": moon.Azimuth, "el": moon.Elevation, "illuminated": moon.Illuminated, "phase": moon.PhaseName}, "explain": "stars"}, nil
}

func round(x float64, d int) float64 {
	p := math.Pow(10, float64(d))
	return math.Round(x*p) / p
}

// frame returns everything a renderer needs to place the sky over the
// Earth at t: sidereal time, the J2000→true-of-date matrix, and unit
// vectors (ECEF) to the Sun and Moon plus planets.
func (a *api) frame(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	i := astro.At(t, math.NaN())
	s := astro.SunGeocentric(i)
	m := astro.Moon(i, nil)
	gast := astro.GAST(i)
	ecef := func(ra, dec float64) [3]float64 {
		v := astro.R3(gast * math.Pi / 180).Mul(astro.FromSpherical(ra, dec, 1))
		return [3]float64{v[0], v[1], v[2]}
	}
	pn := astro.PN(i.T())
	var pl []map[string]any
	for _, p := range astro.Planets(i, nil) {
		pl = append(pl, map[string]any{"name": p.Name, "ecef": ecef(p.RA, p.Dec), "mag": round(p.Mag, 2)})
	}
	return map[string]any{
		"time": t, "jd": i.JD, "jde": i.JDE, "delta_t_s": i.DeltaT,
		"era_deg": astro.ERA(i.JD), "gmst_deg": astro.GMST(i), "gast_deg": gast,
		"obliquity_deg": astro.MeanObliquity(i.T()),
		"pn":            pn, // J2000 → true equator & equinox of date (row-major)
		"sun":           map[string]any{"ecef": ecef(s.RA, s.Dec), "dist_au": s.R, "subsolar": [2]float64{s.SubLon, s.SubLat}, "semidiameter_deg": s.SemiDiam},
		"moon": map[string]any{"ecef": ecef(m.RA, m.Dec), "dist_km": m.DistKm, "sublunar": [2]float64{m.SubLon, m.SubLat},
			"illuminated": m.Illuminated, "phase": m.PhaseName, "bright_limb_deg": m.BrightLimb, "semidiameter_deg": m.SemiDiam},
		"planets": pl,
		"explain": []string{"earth-orientation", "sun", "moon", "planets", "stars"},
	}, nil
}

// frames samples the Sun/Moon/sidereal state between t0 and t1 (≤ 721
// samples) so a renderer can interpolate during time animation without
// re-deriving astronomy client-side. Vectors are ECEF unit vectors.
func (a *api) frames(r *http.Request) (any, error) {
	q := r.URL.Query()
	t0, err := time.Parse(time.RFC3339Nano, q.Get("t0"))
	if err != nil {
		return nil, errors.New("t0 must be RFC3339")
	}
	t1, err := time.Parse(time.RFC3339Nano, q.Get("t1"))
	if err != nil || !t1.After(t0) {
		return nil, errors.New("t1 must be RFC3339 after t0")
	}
	nf, _ := fq(r, "n", 120)
	n := int(math.Max(2, math.Min(721, nf)))
	type fr struct {
		T     int64      `json:"t"`
		GAST  float64    `json:"gast"`
		Sun   [3]float64 `json:"sun"`
		Moon  [3]float64 `json:"moon"`
		MoonD float64    `json:"moon_km"`
		Illum float64    `json:"illum"`
	}
	out := make([]fr, n)
	for k := 0; k < n; k++ {
		t := t0.Add(time.Duration(float64(t1.Sub(t0)) * float64(k) / float64(n-1)))
		i := astro.At(t, math.NaN())
		g := astro.GAST(i)
		rot := astro.R3(g * math.Pi / 180)
		s := astro.SunGeocentric(i)
		m := astro.Moon(i, nil)
		sv := rot.Mul(astro.FromSpherical(s.RA, s.Dec, 1))
		mv := rot.Mul(astro.FromSpherical(m.RA, m.Dec, 1))
		out[k] = fr{t.UnixMilli(), g, [3]float64{sv[0], sv[1], sv[2]}, [3]float64{mv[0], mv[1], mv[2]}, m.DistKm, m.Illuminated}
	}
	return map[string]any{"frames": out, "pn": astro.PN(astro.At(t0, math.NaN()).T())}, nil
}

// starList returns J2000 star positions (cacheable): [ra, dec, vmag, r, g, b].
func (a *api) starList(r *http.Request) (any, error) {
	maxMag, _ := fq(r, "maxmag", 6.5)
	stars, err := a.loadStars()
	if err != nil {
		return nil, err
	}
	out := make([][6]float64, 0, len(stars))
	for _, s := range stars {
		if s.Vmag > maxMag {
			break
		}
		c := astro.BVtoRGB(s.BV)
		// Proper motion to the current epoch is applied (it matters for a
		// few dozen stars at the arc-second level).
		yrs := astro.DecimalYear(time.Now()) - 2000
		ra := s.RA + s.PMRA*yrs/3600/math.Max(math.Cos(s.Dec*math.Pi/180), 1e-9)
		dec := s.Dec + s.PMDec*yrs/3600
		out = append(out, [6]float64{round(ra, 5), round(dec, 5), s.Vmag, float64(c[0]), float64(c[1]), float64(c[2])})
	}
	return map[string]any{"frame": "J2000 mean equator (rotate with pn and gast from /frame)", "count": len(out), "stars": out,
		"source": "Yale Bright Star Catalogue 5th rev. ed. (CDS V/50, public domain)"}, nil
}

func (a *api) eclipse(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	o, err := a.observer(r)
	if err != nil {
		return nil, err
	}
	return astro.EclipseAt(astro.At(t, math.NaN()), o), nil
}

func (a *api) terminator(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	i := astro.At(t, math.NaN())
	s := astro.SunGeocentric(i)
	var feats []any
	for _, b := range astro.Terminator(i) {
		var polys [][][][2]float64
		for _, ring := range b.Rings {
			polys = append(polys, [][][2]float64{ring})
		}
		feats = append(feats, map[string]any{"type": "Feature", "properties": map[string]any{"name": b.Name, "sun_below_deg": b.Threshold},
			"geometry": map[string]any{"type": "MultiPolygon", "coordinates": polys}})
	}
	feats = append(feats, map[string]any{"type": "Feature", "properties": map[string]any{"name": "subsolar point"},
		"geometry": map[string]any{"type": "Point", "coordinates": [2]float64{s.SubLon, s.SubLat}}})
	return map[string]any{"type": "FeatureCollection", "features": feats, "time": t, "explain": "terminator"}, nil
}

// ---- geodesy ----

func (a *api) geoInverse(r *http.Request) (any, error) {
	v, err := must(r, "lat1", "lon1", "lat2", "lon2")
	if err != nil {
		return nil, err
	}
	if err := errors.Join(latlon(v[0], v[1]), latlon(v[2], v[3])); err != nil {
		return nil, err
	}
	g := geodesic.WGS84.Inverse(v[0], v[1], v[2], v[3])
	rh := geodesic.RhumbInverse(v[0], v[1], v[2], v[3])
	sp := geodesic.SphereInverse(v[0], v[1], v[2], v[3])
	return map[string]any{
		"geodesic": map[string]any{"dist_m": g.S12, "azi1_deg": g.Azi1, "azi2_deg": g.Azi2, "arc_deg": g.A12, "reduced_length_m": g.M12},
		"rhumb":    map[string]any{"dist_m": rh.Dist, "azi_deg": rh.Azi, "extra_vs_geodesic_m": rh.Dist - g.S12},
		"sphere":   map[string]any{"dist_m": sp.Dist, "azi1_deg": sp.Azi, "error_vs_geodesic_m": sp.Dist - g.S12, "radius_m": wgs84.R1},
		"explain":  "geodesic",
	}, nil
}

func (a *api) geoLine(r *http.Request) (any, error) {
	v, err := must(r, "lat1", "lon1", "lat2", "lon2")
	if err != nil {
		return nil, err
	}
	n, _ := fq(r, "n", 128)
	nn := int(math.Max(2, math.Min(2048, n)))
	gp, g := geodesic.WGS84.Sample(v[0], v[1], v[2], v[3], nn)
	rp := geodesic.RhumbSample(v[0], v[1], v[2], v[3], nn)
	sp := geodesic.SphereSample(v[0], v[1], v[2], v[3], nn)
	rh := geodesic.RhumbInverse(v[0], v[1], v[2], v[3])
	s := geodesic.SphereInverse(v[0], v[1], v[2], v[3])
	f := func(name string, pts [][2]float64, d float64) any {
		return map[string]any{"type": "Feature", "properties": map[string]any{"kind": name, "dist_m": d},
			"geometry": map[string]any{"type": "LineString", "coordinates": pts}}
	}
	return map[string]any{"type": "FeatureCollection", "features": []any{
		f("geodesic (WGS84, Karney)", gp, g.S12), f("rhumb line (constant bearing)", rp, rh.Dist), f("great circle on a sphere R=6371.0088 km", sp, s.Dist)},
		"explain": "geodesic"}, nil
}

func (a *api) geoArea(r *http.Request) (any, error) {
	var ring [][2]float64
	if r.Method == http.MethodPost {
		var g struct {
			Type        string          `json:"type"`
			Coordinates json.RawMessage `json:"coordinates"`
			Geometry    *struct {
				Coordinates json.RawMessage `json:"coordinates"`
			} `json:"geometry"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&g); err != nil {
			return nil, err
		}
		raw := g.Coordinates
		if g.Geometry != nil {
			raw = g.Geometry.Coordinates
		}
		var rings [][][2]float64
		if err := json.Unmarshal(raw, &rings); err != nil || len(rings) == 0 {
			return nil, errors.New("POST a GeoJSON Polygon")
		}
		ring = rings[0]
	} else {
		for _, p := range strings.FieldsFunc(r.URL.Query().Get("coords"), func(c rune) bool { return c == '|' || c == ' ' }) {
			var lo, la float64
			if _, err := fmt.Sscanf(p, "%f,%f", &lo, &la); err == nil {
				ring = append(ring, [2]float64{lo, la})
			}
		}
	}
	if len(ring) < 3 || len(ring) > 100000 {
		return nil, errors.New("need 3–100000 vertices (coords=lon,lat|lon,lat|…)")
	}
	area, per := geodesic.WGS84.PolygonArea(ring)
	// Spherical comparison (Chamberlain & Duquette 2007 / L'Huilier-free
	// line-integral formula on R1).
	var sa float64
	n := len(ring)
	for k := 0; k < n; k++ {
		p1, p2 := ring[k], ring[(k+1)%n]
		sa += (p2[0] - p1[0]) * math.Pi / 180 * (2 + math.Sin(p1[1]*math.Pi/180) + math.Sin(p2[1]*math.Pi/180))
	}
	sa = sa * wgs84.R1 * wgs84.R1 / 2
	return map[string]any{"area_m2": math.Abs(area), "signed_area_m2": area, "perimeter_m": per, "sphere_area_m2": math.Abs(sa),
		"sphere_error_pct": (math.Abs(sa) - math.Abs(area)) / math.Abs(area) * 100, "explain": "geodesic"}, nil
}

func (a *api) geoidPoint(r *http.Request) (any, error) {
	v, err := must(r, "lat", "lon")
	if err != nil {
		return nil, err
	}
	if err := latlon(v[0], v[1]); err != nil {
		return nil, err
	}
	if a.egm2008 == nil {
		return nil, unavailable("EGM2008 grid not installed")
	}
	out := map[string]any{"explain": "geoid"}
	n08, _ := a.egm2008.Undulation(v[0], v[1], true)
	out["egm2008_n_m"] = n08
	if a.egm96 != nil {
		n96, _ := a.egm96.Undulation(v[0], v[1], true)
		out["egm96_n_m"] = n96
		out["egm2008_minus_egm96_m"] = n08 - n96
	}
	var H float64
	src := ""
	if h, err := fq(r, "h", math.NaN()); err == nil {
		out["ellipsoidal_m"] = h
		out["orthometric_m"] = h - n08
		return out, nil
	} else if Hq, err := fq(r, "H", math.NaN()); err == nil {
		H, src = Hq, "given"
	} else if a.cfg.Elev != nil {
		if g, ok := a.cfg.Elev.Elevation(v[0], v[1]); ok {
			H, src = g, "USGS 3DEP DEM (NAVD88)"
		}
	}
	if src != "" {
		out["orthometric_m"] = H
		out["orthometric_source"] = src
		out["ellipsoidal_m"] = H + n08
		out["note"] = "NAVD88 ≈ EGM2008 orthometric to within ~1 m over CONUS (GEOID18 not applied)"
	}
	return out, nil
}

func (a *api) geoidGrid(r *http.Request) (any, error) {
	if a.egm2008 == nil {
		return nil, unavailable("EGM2008 grid not installed")
	}
	w, _ := fq(r, "west", -180)
	s, _ := fq(r, "south", -90)
	e, _ := fq(r, "east", 180)
	n, _ := fq(r, "north", 90)
	step, _ := fq(r, "step", 2)
	if step < 0.05 {
		step = 0.05
	}
	cols, rows, vals, err := a.egm2008.Raster(w, s, e, n, step)
	if err != nil {
		return nil, err
	}
	for k := range vals {
		vals[k] = round(vals[k], 2)
	}
	return map[string]any{"west": w, "north": n, "step": step, "cols": cols, "rows": rows, "values_m": vals, "model": "EGM2008", "explain": "geoid"}, nil
}

func (a *api) ellipsoid(r *http.Request) (any, error) {
	lat, _ := fq(r, "lat", 45)
	az, _ := fq(r, "az", 0)
	return map[string]any{"a_m": wgs84.A, "b_m": wgs84.B, "f": wgs84.F, "inv_f": 1 / wgs84.F, "e2": wgs84.E2,
		"N_m": wgs84.N(lat), "M_m": wgs84.M(lat), "R_azimuth_m": wgs84.RadiusInAzimuth(lat, az), "geocentric_radius_m": wgs84.GeocentricRadius(lat),
		"geocentric_lat_deg": wgs84.GeocentricLat(lat), "normal_gravity_ms2": wgs84.NormalGravity(lat, 0), "explain": "wgs84"}, nil
}

func (a *api) magnetic(r *http.Request) (any, error) {
	v, err := must(r, "lat", "lon")
	if err != nil {
		return nil, err
	}
	if err := latlon(v[0], v[1]); err != nil {
		return nil, err
	}
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	alt := 0.0
	if h, err := fq(r, "h", math.NaN()); err == nil {
		alt = h
	} else if a.cfg.Elev != nil {
		if g, ok := a.cfg.Elev.Elevation(v[0], v[1]); ok {
			alt = g
		}
	}
	decYr := mag.DecimalYear(t)
	if yr, err := fq(r, "epoch", math.NaN()); err == nil {
		decYr = yr
	}
	fld := mag.Evaluate(v[0], v[1], alt, decYr)
	return map[string]any{
		"lat":             v[0],
		"lon":             v[1],
		"alt_m":           alt,
		"epoch":           fld.Epoch,
		"declination_deg": fld.DeclinationDeg,
		"inclination_deg": fld.InclinationDeg,
		"total_nt":        fld.TotalFieldNT,
		"horizontal_nt":   fld.HorizontalNT,
		"north_nt":        fld.NorthNT,
		"east_nt":         fld.EastNT,
		"vertical_nt":     fld.VerticalNT,
		"grid_var_deg":    fld.GridVarDeg,
		"ddot_deg_yr":     fld.DdotDegPerYr,
		"idot_deg_yr":     fld.IdotDegPerYr,
		"fdot_nt_yr":      fld.FdotNTPerYr,
		"model":           fld.Model,
		"explain":         "magnetic",
	}, nil
}

// ---- atmosphere ----

func (a *api) atmoProfile(r *http.Request) (any, error) {
	top, _ := fq(r, "top", 86000)
	step, _ := fq(r, "step", 1000)
	top = math.Min(top, 86000)
	step = math.Max(step, 50)
	return map[string]any{"model": "U.S. Standard Atmosphere 1976", "profile": atmo.Profile(top, step), "explain": "stdatm",
		"sky": map[string]any{"rayleigh_beta_m": [3]float64{atmo.RayleighBeta(680), atmo.RayleighBeta(550), atmo.RayleighBeta(440)},
			"rayleigh_scale_m": atmo.RayleighScaleHeight, "mie_scatter_m": atmo.MieScatterSea, "mie_absorb_m": atmo.MieAbsorbSea,
			"mie_scale_m": atmo.MieScaleHeight, "mie_g": atmo.MieG, "ozone_absorb_m": atmo.OzoneAbsorption(), "ozone_centre_m": atmo.OzoneCentreM,
			"ozone_half_width_m": atmo.OzoneHalfWidthM, "wavelengths_nm": [3]float64{680, 550, 440}}}, nil
}

func (a *api) refraction(r *http.Request) (any, error) {
	el, err := fq(r, "el", math.NaN())
	if err != nil {
		return nil, err
	}
	p, _ := fq(r, "p", 1010)
	t, _ := fq(r, "temp", 10)
	b := atmo.Bennett(el, p, t)
	s := atmo.Saemundsson(el, p, t)
	return map[string]any{"bennett_apparent_to_true_arcmin": b * 60, "saemundsson_true_to_apparent_arcmin": s * 60,
		"true_altitude_if_observed_deg": el - b, "apparent_altitude_if_true_deg": el + s, "explain": "refraction"}, nil
}

func (a *api) kfactor(r *http.Request) (any, error) {
	p, _ := fq(r, "p", 1013.25)
	t, _ := fq(r, "temp", 15)
	rh, _ := fq(r, "rh", 60)
	h, _ := fq(r, "h", 10)
	n, e := atmo.Refractivity(p, t, rh)
	grad, _ := fq(r, "dndh", math.NaN())
	if r.URL.Query().Get("dndh") == "" {
		grad = atmo.GradientFromNs(n)
	}
	k := atmo.KFactor(grad)
	out := map[string]any{"N": n, "vapour_pressure_hpa": e, "dN_dh_per_km": grad, "k": fin(k), "regime": atmo.Regime(grad),
		"effective_radius_km": fin(k * wgs84.R1 / 1000), "explain": "radio-refraction"}
	if k > 0 {
		out["radio_horizon_km"] = atmo.RadioHorizonKm(h, k)
		out["optical_horizon_km_k1"] = atmo.RadioHorizonKm(h, 1)
	}
	return out, nil
}

// ---- RF ----

func (a *api) needDEM() error {
	if a.cfg.Elev == nil {
		return unavailable("no DEM configured")
	}
	return nil
}

func (a *api) rfProfile(r *http.Request) (any, error) {
	if err := a.needDEM(); err != nil {
		return nil, err
	}
	v, err := must(r, "lat1", "lon1", "lat2", "lon2")
	if err != nil {
		return nil, err
	}
	h1, _ := fq(r, "h1", 10)
	h2, _ := fq(r, "h2", 10)
	f, _ := fq(r, "f", 146e6)
	if f < 1e6 {
		f *= 1e6 // accept MHz
	}
	k, _ := fq(r, "k", 4.0/3)
	step, _ := fq(r, "step", 0.03)
	A, B := rf.Point{Lat: v[0], Lon: v[1]}, rf.Point{Lat: v[2], Lon: v[3]}
	if geodesic.WGS84.Inverse(v[0], v[1], v[2], v[3]).S12 > 400e3 {
		return nil, errors.New("path longer than 400 km")
	}
	p, err := rf.PathProfile(a.cfg.Elev, A, B, step, 3000)
	if err != nil {
		return nil, unavailable(err.Error())
	}
	n := len(p.ElevM)
	aAMSL, bAMSL := p.ElevM[0]+h1, p.ElevM[n-1]+h2
	res := rf.Analyse(p, aAMSL, bAMSL, f, k)
	out := map[string]any{"result": res, "points": rf.Points(p, aAMSL, bAMSL, f, k), "azimuth_deg": p.AzDeg,
		"explain": []string{"fresnel", "diffraction", "itm", "radio-refraction"}}
	models := map[string]any{"free_space_db": res.FSPLdB, "deygout_db": res.FSPLdB + res.DeygoutDB, "bullington_db": res.FSPLdB + res.BullingtonDB}
	par := rf.DefaultITM()
	par.N0 = 301
	if ns, err := fq(r, "ns", 0); err == nil && ns >= 250 && ns <= 400 {
		par.N0 = ns
	}
	if f >= 20e6 && f <= 20e9 {
		if it, err := rf.ITMPath(p, aAMSL, bAMSL, f, par); err == nil {
			models["itm_db"] = it.LossDB
			models["itm_mode"] = it.Mode
			out["itm"] = it
		} else {
			models["itm_error"] = err.Error()
		}
	}
	out["basic_loss"] = models
	if eirp, err := fq(r, "eirp", math.NaN()); err == nil {
		rx := map[string]float64{}
		for k, v := range models {
			if x, ok := v.(float64); ok {
				rx[strings.TrimSuffix(k, "_db")+"_dbm"] = eirp - x
			}
		}
		out["received_dbm"] = rx
	}
	return out, nil
}

func (a *api) viewshed(w http.ResponseWriter, r *http.Request) {
	fail := func(code int, msg string) { writeJSON(w, code, map[string]string{"error": msg}) }
	if a.cfg.Elev == nil {
		fail(503, "no DEM configured")
		return
	}
	v, err := must(r, "lat", "lon")
	if err != nil {
		fail(400, err.Error())
		return
	}
	p := rf.ViewshedParams{At: rf.Point{Lat: v[0], Lon: v[1]}}
	p.AntAGL, _ = fq(r, "h", 10)
	p.TargetAGL, _ = fq(r, "target", 2)
	p.FreqHz, _ = fq(r, "f", 146e6)
	if p.FreqHz < 1e6 {
		p.FreqHz *= 1e6
	}
	p.EIRPdBm, _ = fq(r, "eirp", 0)
	p.RadiusKm, _ = fq(r, "radius", 30)
	p.K, _ = fq(r, "k", 4.0/3)
	p.RadialDeg, _ = fq(r, "radial", 0.5)
	sz, _ := fq(r, "size", 512)
	p.SizePx = int(sz)
	p.MinDBm, _ = fq(r, "min", -120)
	select {
	case a.vsSem <- struct{}{}:
		defer func() { <-a.vsSem }()
	case <-time.After(10 * time.Second):
		fail(503, "viewshed busy")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	type res struct {
		vs  *rf.Viewshed
		err error
	}
	ch := make(chan res, 1)
	go func() { vs, err := rf.ComputeViewshed(a.cfg.Elev, p); ch <- res{vs, err} }()
	var out res
	select {
	case out = <-ch:
	case <-ctx.Done():
		fail(504, "viewshed timed out")
		return
	}
	if out.err != nil {
		fail(400, out.err.Error())
		return
	}
	vs := out.vs
	meta := map[string]any{"bounds": [4]float64{vs.West, vs.South, vs.East, vs.North},
		"coordinates": [4][2]float64{{vs.West, vs.North}, {vs.East, vs.North}, {vs.East, vs.South}, {vs.West, vs.South}},
		"visible_pct": vs.VisiblePct, "eye_amsl_m": vs.EyeAMSL, "partial_dem": vs.Partial, "explain": "viewshed"}
	if r.URL.Query().Get("format") == "json" {
		writeJSON(w, 200, meta)
		return
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, vs.Img); err != nil {
		fail(500, err.Error())
		return
	}
	mj, _ := json.Marshal(meta)
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("X-Viewshed", string(mj))
	w.Header().Set("Access-Control-Expose-Headers", "X-Viewshed")
	_, _ = w.Write(buf.Bytes())
}

func (a *api) horizon(r *http.Request) (any, error) {
	if err := a.needDEM(); err != nil {
		return nil, err
	}
	v, err := must(r, "lat", "lon")
	if err != nil {
		return nil, err
	}
	g, ok := a.cfg.Elev.Elevation(v[0], v[1])
	if !ok {
		return nil, unavailable("no DEM at the observer")
	}
	h, _ := fq(r, "h", 2)
	maxKm, _ := fq(r, "max", 60)
	step, _ := fq(r, "step", 1)
	k, _ := fq(r, "k", 4.0/3)
	maxKm = math.Min(maxKm, 150)
	step = math.Max(step, 0.25)
	hz := rf.TerrainHorizon(a.cfg.Elev, rf.Point{Lat: v[0], Lon: v[1]}, g+h, maxKm, step, k)
	return map[string]any{"ground_m": g, "eye_amsl_m": g + h, "horizon": hz, "explain": "horizon"}, nil
}

// ---- satellites ----

func (a *api) satGroups(*http.Request) (any, error) {
	return map[string]any{"groups": tleGroups, "source": "CelesTrak GP (T. S. Kelso)", "refresh": "at most every 6 h; cached copy used offline"}, nil
}

func (a *api) sats(r *http.Request) ([]orbit.TLE, error) {
	q := r.URL.Query()
	group := q.Get("group")
	if group == "" {
		group = "stations"
	}
	ts, err := a.tle.get(r.Context(), group)
	if err != nil {
		return nil, unavailable(err.Error())
	}
	if ids := q.Get("norad"); ids != "" {
		want := map[int]bool{}
		for _, s := range strings.Split(ids, ",") {
			if n, err := strconv.Atoi(strings.TrimSpace(s)); err == nil {
				want[n] = true
			}
		}
		var out []orbit.TLE
		for _, t := range ts {
			if want[t.NORAD()] {
				out = append(out, t)
			}
		}
		ts = out
	}
	return ts, nil
}

func (a *api) satPositions(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	ts, err := a.sats(r)
	if err != nil {
		return nil, err
	}
	if len(ts) > 12000 {
		ts = ts[:12000]
	}
	type pos struct {
		ID     int     `json:"norad"`
		Name   string  `json:"name"`
		Lat    float64 `json:"lat"`
		Lon    float64 `json:"lon"`
		AltKm  float64 `json:"alt_km"`
		Sunlit bool    `json:"sunlit"`
		AgeD   float64 `json:"tle_age_days"`
	}
	out := make([]pos, 0, len(ts))
	for _, tl := range ts {
		s, err := orbit.New(tl)
		if err != nil {
			continue
		}
		st, err := s.At(t)
		if err != nil {
			continue
		}
		out = append(out, pos{tl.NORAD(), tl.Name, round(st.Lat, 4), round(st.Lon, 4), round(st.AltKm, 2), st.Sunlit, round(t.Sub(tl.Epoch).Hours()/24, 2)})
	}
	return map[string]any{"time": t, "satellites": out, "explain": "sgp4"}, nil
}

func (a *api) satTrack(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	ts, err := a.sats(r)
	if err != nil {
		return nil, err
	}
	if len(ts) == 0 || r.URL.Query().Get("norad") == "" {
		return nil, errors.New("norad= required")
	}
	if len(ts) > 20 {
		ts = ts[:20]
	}
	mins, _ := fq(r, "minutes", 100)
	stepS, _ := fq(r, "step", 30)
	mins = math.Min(mins, 1440)
	stepS = math.Max(stepS, 5)
	var out []any
	for _, tl := range ts {
		s, err := orbit.New(tl)
		if err != nil {
			continue
		}
		tr := s.Track(t.Add(-time.Duration(mins/2*float64(time.Minute))), t.Add(time.Duration(mins/2*float64(time.Minute))), time.Duration(stepS*float64(time.Second)))
		out = append(out, map[string]any{"norad": tl.NORAD(), "name": tl.Name, "epoch": tl.Epoch, "track": tr})
	}
	return map[string]any{"time": t, "tracks": out, "explain": "sgp4"}, nil
}

func (a *api) satPasses(r *http.Request) (any, error) {
	t, err := tq(r)
	if err != nil {
		return nil, err
	}
	o, err := a.observer(r)
	if err != nil {
		return nil, err
	}
	ts, err := a.sats(r)
	if err != nil {
		return nil, err
	}
	if len(ts) > 30 {
		return nil, errors.New("narrow the request to ≤ 30 satellites (norad=…)")
	}
	hours, _ := fq(r, "hours", 24)
	hours = math.Min(hours, 72)
	minEl, _ := fq(r, "minel", 0)
	freq, _ := fq(r, "f", 437e6)
	if freq < 1e6 {
		freq *= 1e6
	}
	// Observer height above the ellipsoid: orthometric + geoid.
	N := 0.0
	if a.egm2008 != nil {
		N, _ = a.egm2008.Undulation(o.Lat, o.Lon, true)
	}
	obs := wgs84.Geodetic{Lat: o.Lat, Lon: o.Lon, H: o.Elev + 2 + N}
	mask := orbit.FlatMask(minEl)
	var hz *rf.Horizon
	if r.URL.Query().Get("terrain") != "0" && a.cfg.Elev != nil {
		if g, ok := a.cfg.Elev.Elevation(o.Lat, o.Lon); ok {
			h := rf.TerrainHorizon(a.cfg.Elev, rf.Point{Lat: o.Lat, Lon: o.Lon}, g+2, 60, 1, 4.0/3)
			hz = &h
			mask = func(az float64) float64 { el, _ := hz.At(az); return math.Max(el, minEl) }
		}
	}
	var out []any
	for _, tl := range ts {
		s, err := orbit.New(tl)
		if err != nil {
			continue
		}
		for _, p := range s.Passes(obs, t, time.Duration(hours*float64(time.Hour)), mask) {
			var arc [][2]float64
			dur := p.LOS.Sub(p.AOS)
			steps := 16
			if dur > 0 {
				dt := dur / time.Duration(steps)
				if dt < time.Second {
					dt = time.Second
				}
				for ts := p.AOS; !ts.After(p.LOS) && len(arc) < 24; ts = ts.Add(dt) {
					if l, err := s.LookFrom(ts, obs); err == nil {
						arc = append(arc, [2]float64{round(l.AzDeg, 1), round(l.ElDeg, 1)})
					}
				}
			}
			item := map[string]any{"norad": tl.NORAD(), "name": tl.Name, "pass": p, "arc": arc}
			if hz != nil {
				if l, err := s.LookFrom(p.TCA, obs); err == nil {
					rel, rkm := hz.At(l.AzDeg)
					item["ridge_edge_at_tca"] = rf.Sky(l.ElDeg, rel, rkm, freq)
				}
			}
			out = append(out, item)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].(map[string]any)["pass"].(orbit.Pass).AOS.Before(out[j].(map[string]any)["pass"].(orbit.Pass).AOS)
	})
	resp := map[string]any{"observer": obs, "terrain_mask": hz != nil, "passes": out, "explain": []string{"sgp4", "horizon", "diffraction"}}
	if hz != nil {
		resp["horizon"] = hz
	}
	return resp, nil
}

// ---- TLE cache ----

var tleGroups = []string{"stations", "visual", "amateur", "weather", "noaa", "goes", "resource", "gps-ops", "galileo", "glo-ops", "beidou", "geo", "science", "cubesat", "starlink", "oneweb", "active"}

type tleCache struct {
	cfg Config
	mu  sync.Mutex
	mem map[string]tleEntry
}

type tleEntry struct {
	at  time.Time
	tle []orbit.TLE
}

func newTLECache(cfg Config) *tleCache { return &tleCache{cfg: cfg, mem: map[string]tleEntry{}} }

func validGroup(g string) bool {
	for _, x := range tleGroups {
		if x == g {
			return true
		}
	}
	return false
}

func (c *tleCache) get(ctx context.Context, group string) ([]orbit.TLE, error) {
	if !validGroup(group) {
		return nil, fmt.Errorf("unknown group %q", group)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.mem[group]; ok && time.Since(e.at) < 6*time.Hour {
		return e.tle, nil
	}
	path := filepath.Join(c.cfg.TLEDir, group+".tle")
	st, statErr := os.Stat(path)
	fresh := statErr == nil && time.Since(st.ModTime()) < 6*time.Hour
	if !fresh && c.cfg.TLEDir != "" {
		if err := c.fetch(ctx, group, path); err != nil && statErr != nil {
			return nil, fmt.Errorf("TLE fetch failed and no cache: %v", err)
		}
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	ts, err := orbit.ParseTLEs(f)
	if err != nil {
		return nil, err
	}
	at := time.Now()
	if s, err := os.Stat(path); err == nil {
		at = s.ModTime()
	}
	c.mem[group] = tleEntry{at: at, tle: ts}
	return ts, nil
}

func (c *tleCache) fetch(ctx context.Context, group, path string) error {
	base := c.cfg.CelesTrakURL
	if base == "" {
		base = "https://celestrak.org/NORAD/elements/gp.php"
	}
	cl := c.cfg.HTTPClient
	if cl == nil {
		cl = &http.Client{Timeout: 20 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"?GROUP="+group+"&FORMAT=tle", nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "atlas-geomath/1 (LAN map server)")
	resp, err := cl.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("celestrak: %s", resp.Status)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return err
	}
	if ts, err := orbit.ParseTLEs(bytes.NewReader(b)); err != nil || len(ts) == 0 {
		return fmt.Errorf("celestrak: no element sets in response")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
