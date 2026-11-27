// Package route provides multi-option road routing (OSRM + Valhalla) and
// OSRM Table-based driving distance & driving time bubbles (isodistance and
// isochrone reach fields) with persistent SQLite caching.
package route

import (
	"bytes"
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	defaultOSRMBase     = "https://router.project-osrm.org"
	defaultValhallaURL  = "https://valhalla1.openstreetmap.de/route"
	earthRadiusMeters   = 6371008.8
	metersPerMile       = 1609.344
	fieldTableChunkSize = 90 // OSRM public table limit is 100 coords (1 origin + 99 destinations)
)

// DefaultBearings are the 24 compass rays (every 15 degrees) sampled around the origin.
var DefaultBearings = []float64{
	0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165,
	180, 195, 210, 225, 240, 255, 270, 285, 300, 315, 330, 345,
}

// DefaultRings are the 7 radial fractions of MaxMiles sampled along each bearing.
var DefaultRings = []float64{0.07, 0.16, 0.28, 0.42, 0.58, 0.78, 1.0}

// Service manages road routing and driving bubble calculations with SQLite caching.
type Service struct {
	db          *sql.DB
	client      *http.Client
	OSRMBase    string
	ValhallaURL string
}

// Open initializes the routing service and ensures cache tables exist in db.
func Open(db *sql.DB) (*Service, error) {
	if db != nil {
		if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS route_cache(cache_key TEXT PRIMARY KEY, payload TEXT, updated INTEGER)`); err != nil {
			return nil, err
		}
		if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS drive_field_cache(cache_key TEXT PRIMARY KEY, payload TEXT, updated INTEGER)`); err != nil {
			return nil, err
		}
	}
	return &Service{
		db:          db,
		client:      &http.Client{Timeout: 18 * time.Second},
		OSRMBase:    defaultOSRMBase,
		ValhallaURL: defaultValhallaURL,
	}, nil
}

// Point is a geographic coordinate.
type Point struct {
	Lat   float64 `json:"lat"`
	Lon   float64 `json:"lon"`
	Label string  `json:"label,omitempty"`
}

// FieldSample is one (bearing, ring) sample in the 24x7 OSRM road reach field.
// Because OSRM returns both road duration and road distance for every sample,
// a single field supports both Driving Distance Bubbles (miles/km) and Driving
// Time Bubbles (minutes/hours).
type FieldSample struct {
	Bearing float64    `json:"b"`
	Ring    float64    `json:"r"`
	AirMi   float64    `json:"air_mi"`
	AirM    float64    `json:"air_m"`
	Aim     [2]float64 `json:"aim"`             // [lat, lon]
	Snap    *[2]float64 `json:"snap,omitempty"` // [lat, lon] where OSRM snapped on road network
	Min     *float64   `json:"min"`             // Driving time in minutes (nil if unreachable / drifted)
	Mi      *float64   `json:"mi"`              // Driving distance in miles (nil if unreachable / drifted)
	DistM   *float64   `json:"dist_m"`          // Driving distance in meters (nil if unreachable / drifted)
	DriftMi *float64   `json:"drift_mi,omitempty"`
}

// DriveField is the sampled road reach field around an origin.
type DriveField struct {
	Origin   [2]float64    `json:"origin"` // [lat, lon]
	MaxHours float64       `json:"max_hours"`
	MaxMiles float64       `json:"max_miles"`
	MaxM     float64       `json:"max_m"`
	Bearings []float64     `json:"bearings"`
	Rings    []float64     `json:"rings"`
	Samples  []FieldSample `json:"samples"`
	Cached   bool          `json:"cached,omitempty"`
}

//ContourRing is a pre-built GeoJSON polygon contour for a specific road distance or time budget.
type ContourRing struct {
	Mode    string        `json:"mode"`  // "distance" (road meters) or "time" (road minutes)
	Value   float64       `json:"value"` // meters (if mode=="distance") or minutes (if mode=="time")
	Miles   float64       `json:"miles,omitempty"`
	Minutes float64       `json:"minutes,omitempty"`
	Coords  [][2]float64  `json:"coords"` // GeoJSON ring [[lon, lat], ...]
}

// ComputeField samples the road network around (lat, lon) using OSRM's /table/v1/driving/
// endpoint with both duration and distance annotations.
func (s *Service) ComputeField(ctx context.Context, lat, lon, maxMiles, maxHours float64) (*DriveField, error) {
	if maxHours <= 0 {
		maxHours = 5.0
	}
	if maxHours > 14.0 {
		maxHours = 14.0
	}
	if maxMiles <= 0 {
		maxMiles = math.Max(60.0, math.Min(650.0, maxHours*68.0))
	}
	if maxMiles > 750.0 {
		maxMiles = 750.0
	}

	cacheKey := fmt.Sprintf("v1:%.3f,%.3f:mi=%.0f", lat, lon, maxMiles)
	if s.db != nil {
		var payload string
		var updated int64
		if err := s.db.QueryRow(`SELECT payload, updated FROM drive_field_cache WHERE cache_key = ?`, cacheKey).Scan(&payload, &updated); err == nil {
			if time.Now().Unix()-updated < 14*86400 && payload != "" {
				var df DriveField
				if json.Unmarshal([]byte(payload), &df) == nil && len(df.Samples) > 0 {
					df.MaxHours = maxHours
					df.Cached = true
					return &df, nil
				}
			}
		}
	}

	type target struct {
		bearing float64
		ring    float64
		airMi   float64
		airM    float64
		lat     float64
		lon     float64
	}
	var targets []target
	for _, b := range DefaultBearings {
		for _, r := range DefaultRings {
			dMi := maxMiles * r
			dM := dMi * metersPerMile
			tLat, tLon := destPoint(lat, lon, b, dM)
			targets = append(targets, target{
				bearing: b,
				ring:    r,
				airMi:   round1(dMi),
				airM:    math.Round(dM),
				lat:     round5(tLat),
				lon:     round5(tLon),
			})
		}
	}

	n := len(targets)
	durations := make([]*float64, n)
	distances := make([]*float64, n)
	snapped := make([]*[2]float64, n)

	// Split targets into chunks of fieldTableChunkSize (84 points each for 168 total -> 2 chunks)
	// and query OSRM concurrently.
	type chunkSpec struct {
		start int
		end   int
	}
	var chunks []chunkSpec
	for i := 0; i < n; i += fieldTableChunkSize {
		end := i + fieldTableChunkSize
		if end > n {
			end = n
		}
		chunks = append(chunks, chunkSpec{start: i, end: end})
	}

	var wg sync.WaitGroup
	var firstErr error
	var errMu sync.Mutex

	for _, ch := range chunks {
		wg.Add(1)
		go func(c chunkSpec) {
			defer wg.Done()
			var coords strings.Builder
			fmt.Fprintf(&coords, "%.5f,%.5f", lon, lat)
			for idx := c.start; idx < c.end; idx++ {
				t := targets[idx]
				fmt.Fprintf(&coords, ";%.5f,%.5f", t.lon, t.lat)
			}
			u := fmt.Sprintf("%s/table/v1/driving/%s?sources=0&annotations=duration,distance",
				strings.TrimRight(s.OSRMBase, "/"), coords.String())
			req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
			if err != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				errMu.Unlock()
				return
			}
			req.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Routing)")
			resp, err := s.client.Do(req)
			if err != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				errMu.Unlock()
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != 200 {
				errMu.Lock()
				if firstErr == nil {
					firstErr = fmt.Errorf("OSRM table status %d", resp.StatusCode)
				}
				errMu.Unlock()
				return
			}
			var body struct {
				Code         string       `json:"code"`
				Durations    [][]*float64 `json:"durations"`
				Distances    [][]*float64 `json:"distances"`
				Destinations []struct {
					Location []float64 `json:"location"`
				} `json:"destinations"`
			}
			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil || body.Code != "Ok" {
				errMu.Lock()
				if firstErr == nil {
					if err != nil {
						firstErr = err
					} else {
						firstErr = fmt.Errorf("OSRM table code %s", body.Code)
					}
				}
				errMu.Unlock()
				return
			}
			var dRow []*float64
			if len(body.Durations) > 0 {
				dRow = body.Durations[0]
			}
			var mRow []*float64
			if len(body.Distances) > 0 {
				mRow = body.Distances[0]
			}
			// Index 0 in dRow/mRow/Destinations is the source itself; targets start at index 1.
			for j := 0; j < c.end-c.start; j++ {
				globalIdx := c.start + j
				if j+1 < len(dRow) && dRow[j+1] != nil {
					v := *dRow[j+1]
					durations[globalIdx] = &v
				}
				if j+1 < len(mRow) && mRow[j+1] != nil {
					v := *mRow[j+1]
					distances[globalIdx] = &v
				}
				if j+1 < len(body.Destinations) && len(body.Destinations[j+1].Location) >= 2 {
					loc := body.Destinations[j+1].Location
					pt := [2]float64{round4(loc[1]), round4(loc[0])} // [lat, lon]
					snapped[globalIdx] = &pt
				}
			}
		}(ch)
	}
	wg.Wait()

	// Check if at least some samples succeeded; if none succeeded and we had an error, return it.
	validCount := 0
	for _, d := range durations {
		if d != nil {
			validCount++
		}
	}
	if validCount == 0 && firstErr != nil {
		return nil, firstErr
	}

	samples := make([]FieldSample, 0, n)
	for i, t := range targets {
		dur := durations[i]
		dist := distances[i]
		snap := snapped[i]
		var driftMi *float64
		if snap != nil {
			dm := haversineMeters(t.lat, t.lon, snap[0], snap[1]) / metersPerMile
			dmRound := round1(dm)
			driftMi = &dmRound
			// If OSRM snapped a point onto a road >35% of the ring radius (or >8 mi) away
			// (e.g., aim landed in a lake, ocean, or roadless wilderness), mark it unreachable
			// so the contour interpolates cleanly rather than warping across the map.
			if dm > math.Max(8.0, t.airMi*0.35) {
				dur = nil
				dist = nil
			}
		}
		var minVal, miVal, distMVal *float64
		if dur != nil && *dur > 0 {
			mv := round1(*dur / 60.0)
			minVal = &mv
		}
		if dist != nil && *dist > 0 {
			miv := round1(*dist / metersPerMile)
			dmv := math.Round(*dist)
			miVal = &miv
			distMVal = &dmv
		}
		samples = append(samples, FieldSample{
			Bearing: t.bearing,
			Ring:    t.ring,
			AirMi:   t.airMi,
			AirM:    t.airM,
			Aim:     [2]float64{t.lat, t.lon},
			Snap:    snap,
			Min:     minVal,
			Mi:      miVal,
			DistM:   distMVal,
			DriftMi: driftMi,
		})
	}

	df := &DriveField{
		Origin:   [2]float64{round5(lat), round5(lon)},
		MaxHours: maxHours,
		MaxMiles: round1(maxMiles),
		MaxM:     math.Round(maxMiles * metersPerMile),
		Bearings: DefaultBearings,
		Rings:    DefaultRings,
		Samples:  samples,
	}

	if s.db != nil && validCount > 0 {
		if b, err := json.Marshal(df); err == nil {
			_, _ = s.db.Exec(`INSERT OR REPLACE INTO drive_field_cache(cache_key, payload, updated) VALUES(?, ?, ?)`,
				cacheKey, string(b), time.Now().Unix())
		}
	}

	return df, nil
}

// ContourFromField traces a Chaikin-smoothed GeoJSON ring [[lon, lat], ...] from a DriveField
// for either mode="distance" (budget in road miles) or mode="time" (budget in road minutes).
func ContourFromField(df *DriveField, mode string, budget float64) [][2]float64 {
	if df == nil || len(df.Samples) == 0 || budget <= 0 {
		return nil
	}
	byBearing := make(map[int][]FieldSample, len(df.Bearings))
	for _, s := range df.Samples {
		bKey := int(math.Round(s.Bearing))
		byBearing[bKey] = append(byBearing[bKey], s)
	}
	oLat, oLon := df.Origin[0], df.Origin[1]
	var raw [][2]float64 // [lon, lat]

	for _, b := range df.Bearings {
		bKey := int(math.Round(b))
		ray := byBearing[bKey]
		sort.Slice(ray, func(i, j int) bool { return ray[i].Ring < ray[j].Ring })

		prevVal := 0.0
		prevAirMi := 0.0
		var hit *[2]float64

		for _, s := range ray {
			var val *float64
			if mode == "distance" {
				val = s.Mi
			} else {
				val = s.Min
			}
			if val == nil || *val <= 0 {
				continue
			}
			cur := *val
			if cur >= budget {
				span := math.Max(cur-prevVal, 0.01)
				t := math.Max(0.0, math.Min(1.0, (budget-prevVal)/span))
				airMi := prevAirMi + t*(s.AirMi-prevAirMi)
				pLat, pLon := destPoint(oLat, oLon, b, airMi*metersPerMile)
				pt := [2]float64{round5(pLon), round5(pLat)}
				hit = &pt
				break
			}
			prevVal = cur
			prevAirMi = s.AirMi
		}

		if hit == nil {
			if prevVal > 0 {
				scale := math.Min(1.35, budget/prevVal)
				airMi := prevAirMi * scale
				pLat, pLon := destPoint(oLat, oLon, b, airMi*metersPerMile)
				pt := [2]float64{round5(pLon), round5(pLat)}
				hit = &pt
			} else {
				// Unreachable bearing (e.g. ocean): fall back to a small conservative radius
				fallbackMi := budget * 0.25
				if mode != "distance" {
					fallbackMi = (budget / 60.0) * 18.0
				}
				pLat, pLon := destPoint(oLat, oLon, b, fallbackMi*metersPerMile)
				pt := [2]float64{round5(pLon), round5(pLat)}
				hit = &pt
			}
		}
		raw = append(raw, *hit)
	}

	if len(raw) < 3 {
		return nil
	}
	// Chaikin 2-pass corner-cutting smoothing on closed ring
	pts := raw
	for pass := 0; pass < 2; pass++ {
		next := make([][2]float64, 0, len(pts)*2)
		for i := 0; i < len(pts); i++ {
			a := pts[i]
			b := pts[(i+1)%len(pts)]
			next = append(next,
				[2]float64{round5(0.75*a[0] + 0.25*b[0]), round5(0.75*a[1] + 0.25*b[1])},
				[2]float64{round5(0.25*a[0] + 0.75*b[0]), round5(0.25*a[1] + 0.75*b[1])},
			)
		}
		pts = next
	}
	pts = append(pts, pts[0])
	return pts
}

// --- Multi-Option Routing (OSRM + Valhalla) ---

// Maneuver represents a single turn-by-turn navigation instruction.
type Maneuver struct {
	Instruction string     `json:"instruction"`
	Street      string     `json:"street,omitempty"`
	LengthM     float64    `json:"length_m"`
	LengthMi    float64    `json:"length_mi"`
	TimeS       float64    `json:"time_s"`
	Type        any        `json:"type,omitempty"`
	Modifier    string     `json:"modifier,omitempty"`
	Coord       [2]float64 `json:"coord"` // [lon, lat]
}

// RouteOption is one distinct candidate route between Origin and Destination.
type RouteOption struct {
	ID         string     `json:"id"`
	Index      int        `json:"idx"`
	Label      string     `json:"label"`
	Preference string     `json:"preference"`
	Via        string     `json:"via"`
	DistanceM  float64    `json:"distance_m"`
	Miles      float64    `json:"miles"`
	DurationS  float64    `json:"duration_s"`
	Hours      float64    `json:"hours"`
	HasToll    bool       `json:"has_toll"`
	HasHighway bool       `json:"has_highway"`
	HasFerry   bool       `json:"has_ferry"`
	Service    string     `json:"service"`
	Geometry   LineString `json:"geometry"`
	Maneuvers  []Maneuver `json:"maneuvers"`
}

// LineString is a GeoJSON LineString geometry.
type LineString struct {
	Type        string       `json:"type"`
	Coordinates [][2]float64 `json:"coordinates"` // [[lon, lat], ...]
}

// Restrictions specifies optional RV / truck physical limits for legal clearance
// and weight routing (Valhalla "truck" costing). Either metric (*_m / *_t) or
// imperial (*_ft / *_lbs) fields may be supplied.
type Restrictions struct {
	HeightM   float64 `json:"height_m,omitempty"`
	WidthM    float64 `json:"width_m,omitempty"`
	LengthM   float64 `json:"length_m,omitempty"`
	WeightT   float64 `json:"weight_t,omitempty"`
	AxleLoadT float64 `json:"axle_load_t,omitempty"`

	HeightFt  float64 `json:"height_ft,omitempty"`
	WidthFt   float64 `json:"width_ft,omitempty"`
	LengthFt  float64 `json:"length_ft,omitempty"`
	WeightLbs float64 `json:"weight_lbs,omitempty"`

	// Also accept short keys ("height", "width", "length", "weight") used by WanderMage/ORS
	Height float64 `json:"height,omitempty"`
	Width  float64 `json:"width,omitempty"`
	Length float64 `json:"length,omitempty"`
	Weight float64 `json:"weight,omitempty"`
}

func (r *Restrictions) normalizedMetric() (heightM, widthM, lengthM, weightT, axleT float64, active bool) {
	if r == nil {
		return 0, 0, 0, 0, 0, false
	}
	heightM = r.HeightM
	if heightM <= 0 {
		heightM = r.Height
	}
	if heightM <= 0 && r.HeightFt > 0 {
		heightM = r.HeightFt * 0.3048
	}
	widthM = r.WidthM
	if widthM <= 0 {
		widthM = r.Width
	}
	if widthM <= 0 && r.WidthFt > 0 {
		widthM = r.WidthFt * 0.3048
	}
	lengthM = r.LengthM
	if lengthM <= 0 {
		lengthM = r.Length
	}
	if lengthM <= 0 && r.LengthFt > 0 {
		lengthM = r.LengthFt * 0.3048
	}
	weightT = r.WeightT
	if weightT <= 0 {
		weightT = r.Weight
	}
	if weightT <= 0 && r.WeightLbs > 0 {
		weightT = r.WeightLbs * 0.00045359237
	}
	axleT = r.AxleLoadT
	if axleT <= 0 && weightT > 0 {
		axleT = math.Min(9.0, weightT*0.5)
	}
	active = heightM > 0 || widthM > 0 || lengthM > 0 || weightT > 0
	return
}

// RouteRequest specifies origin, destination, optional intermediate waypoints, preferences, and RV/truck restrictions.
type RouteRequest struct {
	Origin       Point         `json:"origin"`
	Destination  Point         `json:"destination"`
	Vias         []Point       `json:"vias,omitempty"`
	Preference   string        `json:"preference,omitempty"` // fastest, shortest, scenic, recommended, fuel_efficient, no_highways, no_tolls
	AvoidTolls   bool          `json:"avoid_tolls,omitempty"`
	AvoidHwys    bool          `json:"avoid_highways,omitempty"`
	AvoidFerries bool          `json:"avoid_ferries,omitempty"`
	Restrictions *Restrictions `json:"restrictions,omitempty"`
	RVFactor     float64       `json:"rv_factor,omitempty"`
}

// RouteResponse contains all distinct routes found between Origin and Destination.
type RouteResponse struct {
	Origin       Point         `json:"origin"`
	Destination  Point         `json:"destination"`
	Vias         []Point       `json:"vias,omitempty"`
	Preference   string        `json:"preference"`
	RVRestricted bool          `json:"rv_restricted,omitempty"`
	Routes       []RouteOption `json:"routes"`
	Cached       bool          `json:"cached,omitempty"`
}

type valhallaCostingOpts struct {
	useHighways float64
	useTolls    float64
	useFerries  float64
	useTrails   float64
	shortest    bool
}

var valhallaPrefs = map[string]valhallaCostingOpts{
	"fastest":        {useHighways: 1.0, useTolls: 1.0, useFerries: 0.5, useTrails: 0.0, shortest: false},
	"recommended":    {useHighways: 0.85, useTolls: 0.5, useFerries: 0.5, useTrails: 0.0, shortest: false},
	"scenic":         {useHighways: 0.15, useTolls: 0.2, useFerries: 0.7, useTrails: 0.0, shortest: false},
	"fuel_efficient": {useHighways: 0.6, useTolls: 0.5, useFerries: 0.5, useTrails: 0.0, shortest: true},
	"no_highways":    {useHighways: 0.0, useTolls: 0.5, useFerries: 0.5, useTrails: 0.0, shortest: false},
	"no_tolls":       {useHighways: 0.9, useTolls: 0.0, useFerries: 0.5, useTrails: 0.0, shortest: false},
	"shortest":       {useHighways: 0.5, useTolls: 0.5, useFerries: 0.5, useTrails: 0.0, shortest: true},
}

// ComputeRoutes queries OSRM (with alternatives=3) and Valhalla (with alternates and
// diverse route profiles such as Fastest, Scenic/Avoid-Highways, and Shortest) concurrently,
// then merges and deduplicates the results so the user always gets multiple genuinely
// distinct routes to compare.
func (s *Service) ComputeRoutes(ctx context.Context, req RouteRequest) (*RouteResponse, error) {
	pref := strings.ToLower(strings.TrimSpace(req.Preference))
	if pref == "" {
		pref = "fastest"
	}
	if _, ok := valhallaPrefs[pref]; !ok {
		pref = "fastest"
	}

	cacheKey := routeCacheKey(req, pref)
	if s.db != nil {
		var payload string
		var updated int64
		if err := s.db.QueryRow(`SELECT payload, updated FROM route_cache WHERE cache_key = ?`, cacheKey).Scan(&payload, &updated); err == nil {
			if time.Now().Unix()-updated < 7*86400 && payload != "" {
				var rr RouteResponse
				if json.Unmarshal([]byte(payload), &rr) == nil && len(rr.Routes) > 0 {
					rr.Cached = true
					return &rr, nil
				}
			}
		}
	}

	cctx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()

	type taggedBatch struct {
		priority int
		flavor   string
		routes   []RouteOption
	}

	var (
		mu      sync.Mutex
		batches []taggedBatch
		wg      sync.WaitGroup
	)
	addBatch := func(prio int, flavor string, list []RouteOption) {
		if len(list) == 0 {
			return
		}
		mu.Lock()
		batches = append(batches, taggedBatch{priority: prio, flavor: flavor, routes: list})
		mu.Unlock()
	}

	_, _, _, _, _, hasRestrictions := req.Restrictions.normalizedMetric()

	// 1. Primary OSRM request with alternatives=3 (skipped as primary when hard RV/truck
	// restrictions are active so low-clearance car routes don't outrank Valhalla truck routes).
	wg.Add(1)
	go func() {
		defer wg.Done()
		if rts, err := s.queryOSRM(cctx, req, pref); err == nil {
			prio := 1
			if hasRestrictions {
				prio = 5 // fallback behind Valhalla truck routes
			}
			addBatch(prio, pref, rts)
		}
	}()

	// 2. Primary Valhalla request with alternates=3 for the requested preference
	wg.Add(1)
	go func() {
		defer wg.Done()
		if rts, err := s.queryValhallaWithLongFallback(cctx, req, pref, 3); err == nil {
			prio := 2
			if hasRestrictions {
				prio = 1
			}
			addBatch(prio, pref, rts)
		}
	}()

	// 3. Secondary Valhalla flavor so that even when OSRM/Valhalla primary only find 1 highway corridor,
	// we also surface a Scenic / Backroads or Shortest route option automatically.
	altFlavor := "scenic"
	if pref == "scenic" || pref == "no_highways" {
		altFlavor = "fastest"
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		if rts, err := s.queryValhallaWithLongFallback(cctx, req, altFlavor, 1); err == nil {
			for i := range rts {
				if altFlavor == "scenic" {
					rts[i].Label = "Scenic / Backroads"
					rts[i].Preference = "scenic"
				} else {
					rts[i].Label = "Fastest Highway"
					rts[i].Preference = "fastest"
				}
			}
			addBatch(3, altFlavor, rts)
		}
	}()

	// 4. Shortest distance variant if not already requested
	if pref != "shortest" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if rts, err := s.queryValhallaWithLongFallback(cctx, req, "shortest", 1); err == nil {
				for i := range rts {
					rts[i].Label = "Shortest Distance"
					rts[i].Preference = "shortest"
				}
				addBatch(4, "shortest", rts)
			}
		}()
	}

	wg.Wait()

	sort.Slice(batches, func(i, j int) bool { return batches[i].priority < batches[j].priority })

	// Merge and deduplicate routes that take essentially the same corridor.
	var merged []RouteOption
	for _, b := range batches {
		for _, cand := range b.routes {
			if len(cand.Geometry.Coordinates) < 2 {
				continue
			}
			if isDuplicateRoute(merged, cand) {
				continue
			}
			merged = append(merged, cand)
			if len(merged) >= 5 {
				break
			}
		}
		if len(merged) >= 5 {
			break
		}
	}

	if len(merged) == 0 {
		return nil, fmt.Errorf("no driving routes could be found between those locations")
	}

	// Assign clean indices, IDs, and descriptive labels; apply optional RVFactor.
	letters := []string{"A", "B", "C", "D", "E"}
	rvFactor := req.RVFactor
	if rvFactor <= 0 {
		rvFactor = 1.0
	}
	for i := range merged {
		merged[i].Index = i
		letter := fmt.Sprintf("%d", i+1)
		if i < len(letters) {
			letter = letters[i]
		}
		merged[i].ID = "route-" + strings.ToLower(letter)
		if rvFactor != 1.0 {
			merged[i].DurationS = math.Round(merged[i].DurationS * rvFactor)
			merged[i].Hours = round2(merged[i].DurationS / 3600.0)
		}
		if i == 0 && (merged[i].Label == "" || strings.HasPrefix(merged[i].Label, "Alt ")) {
			switch pref {
			case "scenic":
				merged[i].Label = "Scenic / Backroads"
			case "no_highways":
				merged[i].Label = "No Highways"
			case "no_tolls":
				merged[i].Label = "Toll-Free"
			case "shortest":
				merged[i].Label = "Shortest"
			default:
				merged[i].Label = "Fastest"
			}
		} else if merged[i].Label == "" || (i > 0 && merged[i].Label == "Fastest") {
			if merged[i].Via != "" {
				merged[i].Label = "Via " + firstViaRoad(merged[i].Via)
			} else {
				merged[i].Label = "Route " + letter
			}
		}
	}

	resp := &RouteResponse{
		Origin:       req.Origin,
		Destination:  req.Destination,
		Vias:         req.Vias,
		Preference:   pref,
		RVRestricted: hasRestrictions,
		Routes:       merged,
	}

	if s.db != nil {
		if b, err := json.Marshal(resp); err == nil {
			_, _ = s.db.Exec(`INSERT OR REPLACE INTO route_cache(cache_key, payload, updated) VALUES(?, ?, ?)`,
				cacheKey, string(b), time.Now().Unix())
		}
	}

	return resp, nil
}

func firstViaRoad(via string) string {
	parts := strings.Split(via, " · ")
	if len(parts) > 0 && parts[0] != "" {
		return parts[0]
	}
	return via
}

func isDuplicateRoute(existing []RouteOption, cand RouteOption) bool {
	for _, ex := range existing {
		distDiff := math.Abs(ex.DistanceM-cand.DistanceM) / math.Max(1.0, ex.DistanceM)
		durDiff := math.Abs(ex.DurationS-cand.DurationS) / math.Max(1.0, ex.DurationS)
		// Same via summary and within 2.5% distance
		if ex.Via != "" && ex.Via == cand.Via && distDiff < 0.025 {
			return true
		}
		// Nearly identical distance (< 1.2%) and duration (< 1.5%) and midpoint proximity
		if distDiff < 0.012 && durDiff < 0.015 {
			m1 := midpoint(ex.Geometry.Coordinates)
			m2 := midpoint(cand.Geometry.Coordinates)
			if haversineMeters(m1[1], m1[0], m2[1], m2[0]) < math.Max(500.0, ex.DistanceM*0.02) {
				return true
			}
		}
	}
	return false
}

func midpoint(coords [][2]float64) [2]float64 {
	if len(coords) == 0 {
		return [2]float64{0, 0}
	}
	return coords[len(coords)/2]
}

func routeCacheKey(req RouteRequest, pref string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "v1:%.4f,%.4f->%.4f,%.4f|pref=%s|t=%v|h=%v|f=%v",
		req.Origin.Lat, req.Origin.Lon, req.Destination.Lat, req.Destination.Lon,
		pref, req.AvoidTolls, req.AvoidHwys, req.AvoidFerries)
	if h, w, l, wt, _, ok := req.Restrictions.normalizedMetric(); ok {
		fmt.Fprintf(&sb, "|r=%.2fx%.2fx%.2fx%.2f", h, w, l, wt)
	}
	if req.RVFactor > 0 && req.RVFactor != 1.0 {
		fmt.Fprintf(&sb, "|rv=%.2f", req.RVFactor)
	}
	for _, v := range req.Vias {
		fmt.Fprintf(&sb, "|via:%.4f,%.4f", v.Lat, v.Lon)
	}
	h := sha1.Sum([]byte(sb.String()))
	return "rt:" + hex.EncodeToString(h[:10])
}

func (s *Service) queryOSRM(ctx context.Context, req RouteRequest, pref string) ([]RouteOption, error) {
	pts := make([]Point, 0, 2+len(req.Vias))
	pts = append(pts, req.Origin)
	pts = append(pts, req.Vias...)
	pts = append(pts, req.Destination)

	var coordParts []string
	for _, p := range pts {
		coordParts = append(coordParts, fmt.Sprintf("%.5f,%.5f", p.Lon, p.Lat))
	}
	u := fmt.Sprintf("%s/route/v1/driving/%s?alternatives=3&steps=true&overview=full&geometries=geojson",
		strings.TrimRight(s.OSRMBase, "/"), strings.Join(coordParts, ";"))
	var excludes []string
	if req.AvoidHwys || pref == "no_highways" {
		excludes = append(excludes, "motorway")
	}
	if req.AvoidTolls || pref == "no_tolls" {
		excludes = append(excludes, "toll")
	}
	if req.AvoidFerries {
		excludes = append(excludes, "ferry")
	}
	if len(excludes) > 0 {
		u += "&exclude=" + strings.Join(excludes, ",")
	}

	httpReq, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Routing)")
	resp, err := s.client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("OSRM status %d", resp.StatusCode)
	}

	var body struct {
		Code   string `json:"code"`
		Routes []struct {
			Distance float64 `json:"distance"`
			Duration float64 `json:"duration"`
			Geometry struct {
				Type        string      `json:"type"`
				Coordinates [][]float64 `json:"coordinates"`
			} `json:"geometry"`
			Legs []struct {
				Summary string `json:"summary"`
				Steps   []struct {
					Name        string  `json:"name"`
					Ref         string  `json:"ref"`
					Distance    float64 `json:"distance"`
					Duration    float64 `json:"duration"`
					DrivingSide string  `json:"driving_side"`
					Classes     []string `json:"classes"`
					Maneuver    struct {
						Type     string    `json:"type"`
						Modifier string    `json:"modifier"`
						Location []float64 `json:"location"`
					} `json:"maneuver"`
				} `json:"steps"`
			} `json:"legs"`
		} `json:"routes"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, err
	}
	if body.Code != "Ok" || len(body.Routes) == 0 {
		return nil, fmt.Errorf("OSRM returned no routes")
	}

	var out []RouteOption
	for idx, r := range body.Routes {
		coords := make([][2]float64, 0, len(r.Geometry.Coordinates))
		for _, c := range r.Geometry.Coordinates {
			if len(c) >= 2 {
				coords = append(coords, [2]float64{round5(c[0]), round5(c[1])})
			}
		}
		coords = thinCoords(coords, 1200)

		roadLen := make(map[string]float64)
		var maneuvers []Maneuver
		hasToll, hasHwy, hasFerry := false, false, false

		for _, leg := range r.Legs {
			for _, st := range leg.Steps {
				label := strings.TrimSpace(st.Ref)
				if label == "" {
					label = strings.TrimSpace(st.Name)
				} else if st.Name != "" && !strings.Contains(st.Name, st.Ref) {
					label = st.Ref + " (" + st.Name + ")"
				}
				if st.Ref != "" {
					roadLen[st.Ref] += st.Distance
				} else if st.Name != "" {
					roadLen[st.Name] += st.Distance
				}
				if strings.HasPrefix(strings.ToUpper(st.Ref), "I-") || strings.HasPrefix(strings.ToUpper(st.Ref), "I ") {
					hasHwy = true
				}
				for _, cls := range st.Classes {
					switch cls {
					case "toll":
						hasToll = true
					case "motorway":
						hasHwy = true
					case "ferry":
						hasFerry = true
					}
				}
				var mCoord [2]float64
				if len(st.Maneuver.Location) >= 2 {
					mCoord = [2]float64{round5(st.Maneuver.Location[0]), round5(st.Maneuver.Location[1])}
				}
				instr := formatOSRMManeuver(st.Maneuver.Type, st.Maneuver.Modifier, label)
				if st.Distance > 5 || st.Maneuver.Type == "arrive" || st.Maneuver.Type == "depart" {
					maneuvers = append(maneuvers, Maneuver{
						Instruction: instr,
						Street:      label,
						LengthM:     math.Round(st.Distance),
						LengthMi:    round2(st.Distance / metersPerMile),
						TimeS:       math.Round(st.Duration),
						Type:        st.Maneuver.Type,
						Modifier:    st.Maneuver.Modifier,
						Coord:       mCoord,
					})
				}
			}
		}

		via := topRoads(roadLen, 3)
		if via == "" && len(r.Legs) > 0 {
			var sums []string
			for _, l := range r.Legs {
				if l.Summary != "" {
					sums = append(sums, l.Summary)
				}
			}
			via = strings.Join(sums, " · ")
		}
		if via == "" {
			via = "Direct route"
		}

		lbl := "Fastest"
		if idx > 0 {
			if via != "Direct route" {
				lbl = "Via " + firstViaRoad(via)
			} else {
				lbl = fmt.Sprintf("Alternative %d", idx+1)
			}
		}

		out = append(out, RouteOption{
			Index:      idx,
			Label:      lbl,
			Preference: pref,
			Via:        via,
			DistanceM:  math.Round(r.Distance),
			Miles:      round1(r.Distance / metersPerMile),
			DurationS:  math.Round(r.Duration),
			Hours:      round2(r.Duration / 3600.0),
			HasToll:    hasToll,
			HasHighway: hasHwy,
			HasFerry:   hasFerry,
			Service:    "osrm",
			Geometry: LineString{
				Type:        "LineString",
				Coordinates: coords,
			},
			Maneuvers: maneuvers,
		})
	}
	return out, nil
}

func formatOSRMManeuver(mType, modifier, street string) string {
	mod := strings.ReplaceAll(modifier, "-", " ")
	target := ""
	if street != "" {
		target = " onto " + street
	}
	switch mType {
	case "depart":
		if street != "" {
			return "Head out on " + street
		}
		return "Depart origin"
	case "arrive":
		return "Arrive at destination"
	case "turn":
		if mod != "" {
			return "Turn " + mod + target
		}
		return "Turn" + target
	case "merge":
		return "Merge" + target
	case "on ramp", "off ramp":
		return "Take ramp" + target
	case "fork":
		if mod != "" {
			return "Keep " + mod + " at fork" + target
		}
		return "Take fork" + target
	case "roundabout", "rotary":
		return "Enter roundabout" + target
	case "continue", "new name":
		if street != "" {
			return "Continue on " + street
		}
		return "Continue straight"
	default:
		if mod != "" {
			return strings.Title(mType) + " " + mod + target
		}
		if street != "" {
			return "Continue on " + street
		}
		return "Continue"
	}
}

// queryValhallaWithLongFallback runs queryValhalla and, if the leg exceeds
// public Valhalla's distance cap (~400-500 km for truck/via routes), stitches
// ~360 km Valhalla segments along the OSRM coarse corridor so RV restrictions
// and preferences are preserved on cross-country legs.
func (s *Service) queryValhallaWithLongFallback(ctx context.Context, req RouteRequest, pref string, alternates int) ([]RouteOption, error) {
	rts, err := s.queryValhalla(ctx, req, pref, alternates)
	if err == nil && len(rts) > 0 {
		return rts, nil
	}
	dM := haversineMeters(req.Origin.Lat, req.Origin.Lon, req.Destination.Lat, req.Destination.Lon)
	if dM < 320_000 {
		return rts, err
	}
	return s.queryValhallaLong(ctx, req, pref)
}

func (s *Service) queryValhallaLong(ctx context.Context, req RouteRequest, pref string) ([]RouteOption, error) {
	// Get coarse road polyline from OSRM to place intermediate chunk boundaries on real highways
	rough, err := s.queryOSRM(ctx, req, "fastest")
	var chain []Point
	if err == nil && len(rough) > 0 && len(rough[0].Geometry.Coordinates) >= 2 {
		rc := rough[0].Geometry.Coordinates
		totalM := rough[0].DistanceM
		nChunks := int(math.Ceil(totalM / 360_000.0))
		if nChunks < 2 {
			nChunks = 2
		}
		chain = append(chain, req.Origin)
		for k := 1; k < nChunks; k++ {
			idx := (k * (len(rc) - 1)) / nChunks
			chain = append(chain, Point{Lat: rc[idx][1], Lon: rc[idx][0]})
		}
		chain = append(chain, req.Destination)
	} else {
		dM := haversineMeters(req.Origin.Lat, req.Origin.Lon, req.Destination.Lat, req.Destination.Lon)
		nChunks := int(math.Ceil(dM / 320_000.0))
		if nChunks < 2 {
			nChunks = 2
		}
		for k := 0; k <= nChunks; k++ {
			t := float64(k) / float64(nChunks)
			chain = append(chain, Point{
				Lat: req.Origin.Lat + (req.Destination.Lat-req.Origin.Lat)*t,
				Lon: req.Origin.Lon + (req.Destination.Lon-req.Origin.Lon)*t,
			})
		}
	}

	var coords [][2]float64
	var maneuvers []Maneuver
	roadLen := make(map[string]float64)
	totalDistM := 0.0
	totalDurS := 0.0
	hasToll, hasHwy, hasFerry := false, false, false
	serviceName := "valhalla"

	for i := 0; i < len(chain)-1; i++ {
		subReq := RouteRequest{
			Origin:       chain[i],
			Destination:  chain[i+1],
			Preference:   pref,
			AvoidTolls:   req.AvoidTolls,
			AvoidHwys:    req.AvoidHwys,
			AvoidFerries: req.AvoidFerries,
			Restrictions: req.Restrictions,
		}
		segRts, err := s.queryValhalla(ctx, subReq, pref, 1)
		if err != nil || len(segRts) == 0 {
			return nil, fmt.Errorf("valhalla stitched segment %d: %v", i, err)
		}
		seg := segRts[0]
		serviceName = seg.Service
		if len(coords) > 0 && len(seg.Geometry.Coordinates) > 0 {
			coords = append(coords, seg.Geometry.Coordinates[1:]...)
		} else {
			coords = append(coords, seg.Geometry.Coordinates...)
		}
		maneuvers = append(maneuvers, seg.Maneuvers...)
		for _, m := range seg.Maneuvers {
			if m.Street != "" {
				roadLen[m.Street] += m.LengthM
			}
		}
		totalDistM += seg.DistanceM
		totalDurS += seg.DurationS
		hasToll = hasToll || seg.HasToll
		hasHwy = hasHwy || seg.HasHighway
		hasFerry = hasFerry || seg.HasFerry
	}
	coords = thinCoords(coords, 1200)
	via := topRoads(roadLen, 3)
	if via == "" {
		via = "Stitched corridor"
	}
	return []RouteOption{{
		Index:      0,
		Label:      "Fastest",
		Preference: pref,
		Via:        via,
		DistanceM:  math.Round(totalDistM),
		Miles:      round1(totalDistM / metersPerMile),
		DurationS:  math.Round(totalDurS),
		Hours:      round2(totalDurS / 3600.0),
		HasToll:    hasToll,
		HasHighway: hasHwy,
		HasFerry:   hasFerry,
		Service:    serviceName,
		Geometry:   LineString{Type: "LineString", Coordinates: coords},
		Maneuvers:  maneuvers,
	}}, nil
}

func (s *Service) queryValhalla(ctx context.Context, req RouteRequest, pref string, alternates int) ([]RouteOption, error) {
	opts, ok := valhallaPrefs[pref]
	if !ok {
		opts = valhallaPrefs["fastest"]
	}
	if req.AvoidTolls {
		opts.useTolls = 0.0
	}
	if req.AvoidHwys {
		opts.useHighways = 0.0
	}
	if req.AvoidFerries {
		opts.useFerries = 0.0
	}

	locs := make([]map[string]any, 0, 2+len(req.Vias))
	locs = append(locs, map[string]any{"lat": req.Origin.Lat, "lon": req.Origin.Lon, "type": "break"})
	for _, v := range req.Vias {
		locs = append(locs, map[string]any{"lat": v.Lat, "lon": v.Lon, "type": "via", "radius": 2500})
	}
	locs = append(locs, map[string]any{"lat": req.Destination.Lat, "lon": req.Destination.Lon, "type": "break"})

	costing := "auto"
	serviceName := "valhalla"
	costingOpts := map[string]any{
		"use_highways": opts.useHighways,
		"use_tolls":    opts.useTolls,
		"use_ferry":    opts.useFerries,
		"use_trails":   opts.useTrails,
	}
	if opts.shortest {
		costingOpts["shortest"] = true
	}
	if h, w, l, wt, ax, hasR := req.Restrictions.normalizedMetric(); hasR {
		costing = "truck"
		serviceName = "valhalla_truck"
		if h > 0 {
			costingOpts["height"] = round2(h)
		}
		if w > 0 {
			costingOpts["width"] = round2(w)
		}
		if l > 0 {
			costingOpts["length"] = round2(l)
		}
		if wt > 0 {
			costingOpts["weight"] = round2(wt)
		}
		if ax > 0 {
			costingOpts["axle_load"] = round2(ax)
		}
		costingOpts["hazmat"] = false
	}

	payload := map[string]any{
		"locations":       locs,
		"costing":         costing,
		"costing_options": map[string]any{costing: costingOpts},
		"units":           "miles",
	}
	if len(req.Vias) == 0 && alternates > 1 {
		payload["alternates"] = alternates
	}

	b, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, "POST", s.ValhallaURL, bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Routing)")
	resp, err := s.client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("valhalla status %d", resp.StatusCode)
	}

	type valhallaTrip struct {
		Summary struct {
			Length     float64 `json:"length"` // miles (since units="miles")
			Time       float64 `json:"time"`   // seconds
			HasToll    bool    `json:"has_toll"`
			HasHighway bool    `json:"has_highway"`
			HasFerry   bool    `json:"has_ferry"`
		} `json:"summary"`
		Legs []struct {
			Shape     string `json:"shape"`
			Maneuvers []struct {
				Instruction      string   `json:"instruction"`
				StreetNames      []string `json:"street_names"`
				BeginStreetNames []string `json:"begin_street_names"`
				Length           float64  `json:"length"` // miles
				Time             float64  `json:"time"`   // seconds
				Type             int      `json:"type"`
				BeginShapeIndex  int      `json:"begin_shape_index"`
				Toll             bool     `json:"toll"`
				Highway          bool     `json:"highway"`
				Ferry            bool     `json:"ferry"`
			} `json:"maneuvers"`
		} `json:"legs"`
	}

	var body struct {
		Trip       valhallaTrip `json:"trip"`
		Alternates []struct {
			Trip valhallaTrip `json:"trip"`
		} `json:"alternates"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, err
	}

	trips := []valhallaTrip{body.Trip}
	for _, a := range body.Alternates {
		trips = append(trips, a.Trip)
	}

	var out []RouteOption
	for idx, tr := range trips {
		var coords [][2]float64
		var maneuvers []Maneuver
		roadLen := make(map[string]float64)
		hasToll := tr.Summary.HasToll
		hasHwy := tr.Summary.HasHighway
		hasFerry := tr.Summary.HasFerry

		for _, leg := range tr.Legs {
			pts := decodePolyline6(leg.Shape)
			if len(coords) > 0 && len(pts) > 0 {
				coords = append(coords, pts[1:]...)
			} else {
				coords = append(coords, pts...)
			}
			for _, m := range leg.Maneuvers {
				if m.Toll {
					hasToll = true
				}
				if m.Highway {
					hasHwy = true
				}
				if m.Ferry {
					hasFerry = true
				}
				names := m.StreetNames
				if len(names) == 0 {
					names = m.BeginStreetNames
				}
				street := ""
				if len(names) > 0 {
					street = names[0]
					roadLen[street] += m.Length * metersPerMile
				}
				var mCoord [2]float64
				if m.BeginShapeIndex >= 0 && m.BeginShapeIndex < len(pts) {
					mCoord = pts[m.BeginShapeIndex]
				} else if len(pts) > 0 {
					mCoord = pts[0]
				}
				maneuvers = append(maneuvers, Maneuver{
					Instruction: m.Instruction,
					Street:      street,
					LengthM:     math.Round(m.Length * metersPerMile),
					LengthMi:    round2(m.Length),
					TimeS:       math.Round(m.Time),
					Type:        m.Type,
					Coord:       mCoord,
				})
			}
		}
		if len(coords) < 2 {
			continue
		}
		coords = thinCoords(coords, 1200)
		via := topRoads(roadLen, 3)
		if via == "" {
			via = "Direct route"
		}
		distM := tr.Summary.Length * metersPerMile
		lbl := "Fastest"
		if idx > 0 {
			if via != "Direct route" {
				lbl = "Via " + firstViaRoad(via)
			} else {
				lbl = fmt.Sprintf("Alternative %d", idx+1)
			}
		}
		out = append(out, RouteOption{
			Index:      idx,
			Label:      lbl,
			Preference: pref,
			Via:        via,
			DistanceM:  math.Round(distM),
			Miles:      round1(tr.Summary.Length),
			DurationS:  math.Round(tr.Summary.Time),
			Hours:      round2(tr.Summary.Time / 3600.0),
			HasToll:    hasToll,
			HasHighway: hasHwy,
			HasFerry:   hasFerry,
			Service:    serviceName,
			Geometry: LineString{
				Type:        "LineString",
				Coordinates: coords,
			},
			Maneuvers: maneuvers,
		})
	}
	return out, nil
}

func topRoads(roadLen map[string]float64, k int) string {
	type kv struct {
		name string
		dist float64
	}
	var list []kv
	for n, d := range roadLen {
		n = strings.TrimSpace(n)
		if n != "" && d > 100 {
			list = append(list, kv{n, d})
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].dist > list[j].dist })
	if len(list) > k {
		list = list[:k]
	}
	var names []string
	for _, item := range list {
		names = append(names, item.name)
	}
	return strings.Join(names, " · ")
}

func decodePolyline6(encoded string) [][2]float64 {
	var coords [][2]float64
	index, length := 0, len(encoded)
	lat, lon := 0, 0
	for index < length {
		result, shift := 0, 0
		for {
			if index >= length {
				break
			}
			b := int(encoded[index]) - 63
			index++
			result |= (b & 0x1f) << shift
			shift += 5
			if b < 0x20 {
				break
			}
		}
		dlat := result >> 1
		if result&1 != 0 {
			dlat = ^dlat
		}
		lat += dlat

		result, shift = 0, 0
		for {
			if index >= length {
				break
			}
			b := int(encoded[index]) - 63
			index++
			result |= (b & 0x1f) << shift
			shift += 5
			if b < 0x20 {
				break
			}
		}
		dlon := result >> 1
		if result&1 != 0 {
			dlon = ^dlon
		}
		lon += dlon

		coords = append(coords, [2]float64{round5(float64(lon) / 1e6), round5(float64(lat) / 1e6)})
	}
	return coords
}

func thinCoords(coords [][2]float64, maxPts int) [][2]float64 {
	if len(coords) <= maxPts || maxPts < 10 {
		return coords
	}
	step := float64(len(coords)-1) / float64(maxPts-1)
	out := make([][2]float64, 0, maxPts)
	for i := 0; i < maxPts-1; i++ {
		out = append(out, coords[int(math.Round(float64(i)*step))])
	}
	out = append(out, coords[len(coords)-1])
	return out
}

// destPoint returns (lat, lon) at distance distM meters along bearingDeg from (lat, lon).
func destPoint(lat, lon, bearingDeg, distM float64) (float64, float64) {
	ang := distM / earthRadiusMeters
	br := bearingDeg * math.Pi / 180.0
	la1 := lat * math.Pi / 180.0
	lo1 := lon * math.Pi / 180.0
	la2 := math.Asin(math.Sin(la1)*math.Cos(ang) + math.Cos(la1)*math.Sin(ang)*math.Cos(br))
	lo2 := lo1 + math.Atan2(math.Sin(br)*math.Sin(ang)*math.Cos(la1), math.Cos(ang)-math.Sin(la1)*math.Sin(la2))
	return la2 * 180.0 / math.Pi, lo2 * 180.0 / math.Pi
}

func haversineMeters(lat1, lon1, lat2, lon2 float64) float64 {
	dLat := (lat2 - lat1) * math.Pi / 180.0
	dLon := (lon2 - lon1) * math.Pi / 180.0
	la1 := lat1 * math.Pi / 180.0
	la2 := lat2 * math.Pi / 180.0
	h := math.Sin(dLat/2)*math.Sin(dLat/2) + math.Cos(la1)*math.Cos(la2)*math.Sin(dLon/2)*math.Sin(dLon/2)
	return 2 * earthRadiusMeters * math.Asin(math.Min(1.0, math.Sqrt(h)))
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }
func round2(v float64) float64 { return math.Round(v*100) / 100 }
func round4(v float64) float64 { return math.Round(v*10000) / 10000 }
func round5(v float64) float64 { return math.Round(v*100000) / 100000 }
