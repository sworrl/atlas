package astro

import "math"

// Terminator and twilight regions.
//
// For an observer at geodetic latitude φ the Sun's (geocentric) altitude h
// at hour angle H is  sin h = sin φ sin δ + cos φ cos δ cos H.  Because the
// Sun is effectively at infinity, using geodetic latitude makes this exact
// on the ellipsoid (altitude is measured from the ellipsoid normal); solar
// parallax (8.8") is ignored. For a threshold h₀ the region with the Sun
// below h₀ on parallel φ is |H| > H₀ with
//     cos H₀ = (sin h₀ − sin φ sin δ) / (cos φ cos δ),
// i.e. a band of longitude centred on the anti-solar meridian; it exists
// only where |φ + δ| < 90° + h₀ (midnight altitude below h₀). The edges are
// computed analytically on every parallel (0.25° spacing), so the drawn
// line is exact to the rendering resolution.
//
// Thresholds: −0.833° (sunrise/sunset of the upper limb with standard
// refraction 34′ and semidiameter 16′), −6° civil, −12° nautical, −18°
// astronomical twilight.

// Band is one region of the night side.
type Band struct {
	Name      string         `json:"name"`
	Threshold float64        `json:"sun_below_deg"`
	Rings     [][][2]float64 `json:"rings"` // lon/lat rings (unwrapped; ≥2 copies to cover ±180)
}

// Bands are the standard thresholds.
var Bands = []struct {
	Name string
	H    float64
}{{"night (sun below horizon)", -0.833}, {"civil twilight ends", -6}, {"nautical twilight ends", -12}, {"astronomical night", -18}}

// Terminator computes the regions with the Sun below each threshold.
func Terminator(i Instant) []Band {
	s := SunGeocentric(i)
	antiLon := norm180(s.SubLon + 180)
	var out []Band
	for _, b := range Bands {
		ring := nightRing(s.Dec, antiLon, b.H)
		if ring == nil {
			continue
		}
		// Copies shifted by ±360 so the union covers [-180, 180].
		var rings [][][2]float64
		for _, sh := range []float64{-360, 0, 360} {
			minL, maxL := 1e9, -1e9
			cp := make([][2]float64, len(ring))
			for k, p := range ring {
				cp[k] = [2]float64{p[0] + sh, p[1]}
				minL, maxL = math.Min(minL, cp[k][0]), math.Max(maxL, cp[k][0])
			}
			if maxL > -180 && minL < 180 {
				rings = append(rings, cp)
			}
		}
		out = append(out, Band{Name: b.Name, Threshold: b.H, Rings: rings})
	}
	return out
}

func nightRing(dec, antiLon, h0 float64) [][2]float64 {
	sd, cd := math.Sincos(dec * deg)
	sh := math.Sin(h0 * deg)
	lo := math.Max(-90, -dec-(90+h0))
	hi := math.Min(90, -dec+(90+h0))
	if hi <= lo {
		return nil
	}
	var left, right [][2]float64
	add := func(phi float64) {
		sp, cp := math.Sincos(phi * deg)
		var w float64 // half-width of the night band in longitude, degrees
		if cp*cd < 1e-12 {
			// At a pole: night iff the Sun's altitude (= ±δ) is below h0.
			if sp*sd < sh {
				w = 180
			}
		} else {
			c := (sh - sp*sd) / (cp * cd)
			switch {
			case c <= -1:
				w = 180
			case c >= 1:
				w = 0
			default:
				w = 180 - math.Acos(c)/deg
			}
		}
		left = append(left, [2]float64{antiLon - w, phi})
		right = append(right, [2]float64{antiLon + w, phi})
	}
	const step = 0.25
	add(lo)
	for phi := math.Ceil(lo/step)*step + step; phi < hi; phi += step {
		add(phi)
	}
	add(hi)
	ring := make([][2]float64, 0, 2*len(left)+1)
	ring = append(ring, left...)
	for k := len(right) - 1; k >= 0; k-- {
		ring = append(ring, right[k])
	}
	ring = append(ring, ring[0])
	return ring
}

// SunAltitudeAt is the Sun's geometric altitude (deg) seen from a point,
// cheap version for maps: geocentric δ and H only.
func SunAltitudeAt(s SunGeo, lat, lon float64) float64 {
	H := (s.GAST + lon - s.RA) * deg
	sl, cl := math.Sincos(lat * deg)
	sd, cd := math.Sincos(s.Dec * deg)
	return math.Asin(sl*sd+cl*cd*math.Cos(H)) / deg
}
