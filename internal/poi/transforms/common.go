// Package transforms registers pull-adapter transforms that turn other
// projects' existing JSON APIs into atlas POI features. Each transform keeps
// only public/de-identified fields; see the privacy note passed to
// poi.RegisterTransform for what is deliberately dropped.
package transforms

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/paulmach/orb"
	"github.com/paulmach/orb/geojson"
)

func pointFeature(id string, lon, lat float64, props map[string]any) *geojson.Feature {
	f := geojson.NewFeature(orb.Point{lon, lat})
	f.ID = id
	f.Properties = geojson.Properties(props)
	return f
}

func validLatLon(lat, lon float64) bool {
	return !math.IsNaN(lat) && !math.IsNaN(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && !(lat == 0 && lon == 0)
}

// csvSet parses an option like "a,b , c" into a set; empty -> nil.
func csvSet(s string) map[string]bool {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	m := map[string]bool{}
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			m[p] = true
		}
	}
	return m
}

func optFloat(opts map[string]string, k string, def float64) float64 {
	if v, ok := opts[k]; ok {
		if f, err := strconv.ParseFloat(v, 64); err == nil {
			return f
		}
	}
	return def
}

func optBool(opts map[string]string, k string) bool {
	v := strings.ToLower(strings.TrimSpace(opts[k]))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

// roundCoord snaps to a grid of cellM metres (0 = no rounding).
func roundCoord(lat, lon, cellM float64) (float64, float64) {
	if cellM <= 0 {
		return lat, lon
	}
	dLat := cellM / 111320
	slat := math.Round(lat/dLat) * dLat
	// size longitude cells from the snapped latitude so every point in a cell shares one grid
	dLon := cellM / (111320 * math.Max(0.01, math.Cos(slat*math.Pi/180)))
	return slat, math.Round(lon/dLon) * dLon
}

func round(v float64, places int) float64 {
	p := math.Pow(10, float64(places))
	return math.Round(v*p) / p
}

func truncate(s string, n int) string {
	s = strings.TrimSpace(s)
	if len([]rune(s)) <= n {
		return s
	}
	return string([]rune(s)[:n]) + "…"
}

func rfc3339(t time.Time) string { return t.UTC().Format(time.RFC3339) }

// splitAntimeridian breaks a lon/lat track where it jumps across ±180.
func splitAntimeridian(pts []orb.Point) []orb.LineString {
	var out []orb.LineString
	cur := orb.LineString{}
	for i, p := range pts {
		if i > 0 && math.Abs(p[0]-pts[i-1][0]) > 180 {
			if len(cur) >= 2 {
				out = append(out, cur)
			}
			cur = orb.LineString{}
		}
		cur = append(cur, p)
	}
	if len(cur) >= 2 {
		out = append(out, cur)
	}
	return out
}

func decode(b []byte, v any) error {
	if err := json.Unmarshal(b, v); err != nil {
		return fmt.Errorf("decode: %w", err)
	}
	return nil
}

func fc(fs []*geojson.Feature) *geojson.FeatureCollection {
	c := geojson.NewFeatureCollection()
	c.Features = append(c.Features, fs...)
	return c
}
