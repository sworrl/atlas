package astro

import "math"

// Eclipse geometry at one instant.
//
// Solar (local): the topocentric separation s of Sun and Moon centres
// against their apparent radii r☉, r☾. If s < r☉ + r☾ the Sun is partly
// covered; the obscured fraction is the lens-shaped overlap area of two
// discs divided by π·r☉². Magnitude is (r☉ + r☾ − s)/(2·r☉).
//
// Lunar: the Moon's geocentric distance from the anti-solar point against
// the Earth's shadow radii at the Moon's distance, with Danjon's 1/85
// atmospheric enlargement (Meeus ch. 54):
//   ρ_u = 1.02·(0.99834·π☾ + π☉ − s☉),  ρ_p = 1.02·(0.99834·π☾ + π☉ + s☉)
// Accuracy is set by the Moon (~10") — enough to tell eclipse types and
// contact times to ~10–20 s; not a substitute for Besselian elements.

// Eclipse is the state at one instant.
type Eclipse struct {
	SolarSepDeg    float64 `json:"solar_separation_deg"`
	SolarMagnitude float64 `json:"solar_magnitude"`   // 0 if none
	SolarObscured  float64 `json:"solar_obscuration"` // fraction of the Sun's disc area
	SolarType      string  `json:"solar_type"`        // none | partial | annular | total
	LunarDistDeg   float64 `json:"lunar_shadow_dist_deg"`
	UmbraRadDeg    float64 `json:"umbra_radius_deg"`
	PenumbraRadDeg float64 `json:"penumbra_radius_deg"`
	LunarType      string  `json:"lunar_type"` // none | penumbral | partial | total
}

// EclipseAt evaluates both eclipse kinds; solar is for observer o.
func EclipseAt(i Instant, o Observer) Eclipse {
	var e Eclipse
	s := Sun(i, o)
	m := Moon(i, &o)
	rs := s.SemiDiam
	rm := math.Asin(1737.4/m.TopoDistKm) / deg
	// Topocentric Moon RA/Dec from az/el is circuitous; use horizontal
	// coordinates (geometric) for the separation.
	sep := angSep(s.Azimuth, s.Geometric, m.Azimuth, m.Geometric)
	e.SolarSepDeg = sep
	e.SolarType = "none"
	if sep < rs+rm && s.Geometric > -rs {
		e.SolarMagnitude = (rs + rm - sep) / (2 * rs)
		e.SolarObscured = discOverlap(rs, rm, sep) / (math.Pi * rs * rs)
		switch {
		case sep <= rm-rs:
			e.SolarType, e.SolarObscured = "total", 1
		case sep <= rs-rm:
			e.SolarType = "annular"
		default:
			e.SolarType = "partial"
		}
	}
	// Lunar.
	g := SunGeocentric(i)
	anti := FromSpherical(g.RA+180, -g.Dec, 1)
	mv := FromSpherical(m.RA, m.Dec, 1)
	e.LunarDistDeg = math.Acos(math.Max(-1, math.Min(1, anti.Dot(mv)))) / deg
	piS := 8.794 / 3600 / g.R
	e.UmbraRadDeg = 1.02 * (0.99834*m.Parallax + piS - g.SemiDiam)
	e.PenumbraRadDeg = 1.02 * (0.99834*m.Parallax + piS + g.SemiDiam)
	switch d := e.LunarDistDeg; {
	case d+m.SemiDiam <= e.UmbraRadDeg:
		e.LunarType = "total"
	case d-m.SemiDiam < e.UmbraRadDeg:
		e.LunarType = "partial"
	case d-m.SemiDiam < e.PenumbraRadDeg:
		e.LunarType = "penumbral"
	default:
		e.LunarType = "none"
	}
	return e
}

func angSep(az1, el1, az2, el2 float64) float64 {
	a := FromSpherical(-az1, el1, 1)
	b := FromSpherical(-az2, el2, 1)
	return math.Acos(math.Max(-1, math.Min(1, a.Dot(b)))) / deg
}

// discOverlap is the intersection area of discs of radius r1, r2 whose
// centres are d apart (same angular units).
func discOverlap(r1, r2, d float64) float64 {
	if d >= r1+r2 {
		return 0
	}
	if d <= math.Abs(r1-r2) {
		r := math.Min(r1, r2)
		return math.Pi * r * r
	}
	a1 := r1 * r1 * math.Acos((d*d+r1*r1-r2*r2)/(2*d*r1))
	a2 := r2 * r2 * math.Acos((d*d+r2*r2-r1*r1)/(2*d*r2))
	a3 := 0.5 * math.Sqrt((-d+r1+r2)*(d+r1-r2)*(d-r1+r2)*(d+r1+r2))
	return a1 + a2 - a3
}
