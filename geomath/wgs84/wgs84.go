// Package wgs84 holds the World Geodetic System 1984 ellipsoid and the
// conversions between geodetic coordinates, Earth-centred Earth-fixed
// (ECEF) cartesian coordinates and local East-North-Up frames.
//
// Defining constants: NGA.STND.0036_1.0.0_WGS84 (2014), table 3.1.
// Geodetic from ECEF uses the closed-form method of Vermeille (2011),
// "An analytical method to transform geocentric into geodetic
// coordinates", J. Geodesy 85:105-117, accurate to well under 1 nm
// everywhere outside the Earth's core.
package wgs84

import "math"

const (
	A     = 6378137.0         // semi-major axis, m
	F     = 1 / 298.257223563 // flattening
	B     = A * (1 - F)       // semi-minor axis, m (6356752.314245)
	E2    = F * (2 - F)       // first eccentricity squared
	EP2   = E2 / (1 - E2)     // second eccentricity squared
	GM    = 3.986004418e14    // m³/s², including the atmosphere
	Omega = 7.292115e-5       // rad/s, nominal mean angular velocity
	R1    = (2*A + B) / 3     // IUGG mean radius, m
	deg   = math.Pi / 180
)

// Geodetic is latitude/longitude in degrees and height above the
// ellipsoid in metres.
type Geodetic struct {
	Lat float64 `json:"lat"`
	Lon float64 `json:"lon"`
	H   float64 `json:"h_ellipsoid_m"`
}

// ECEF is a cartesian position in metres.
type ECEF struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	Z float64 `json:"z"`
}

// N is the prime-vertical radius of curvature at geodetic latitude lat (deg).
func N(lat float64) float64 {
	s := math.Sin(lat * deg)
	return A / math.Sqrt(1-E2*s*s)
}

// M is the meridional radius of curvature at lat (deg).
func M(lat float64) float64 {
	s := math.Sin(lat * deg)
	w := 1 - E2*s*s
	return A * (1 - E2) / (w * math.Sqrt(w))
}

// GaussianRadius is √(M·N), the mean radius of curvature, used for the
// local "earth radius" in RF path geometry.
func GaussianRadius(lat float64) float64 { return math.Sqrt(M(lat) * N(lat)) }

// RadiusInAzimuth is the normal-section radius of curvature in azimuth
// az (deg, from north) — Euler's formula.
func RadiusInAzimuth(lat, az float64) float64 {
	c, s := math.Cos(az*deg), math.Sin(az*deg)
	return 1 / (c*c/M(lat) + s*s/N(lat))
}

// GeocentricRadius is the distance from the centre to the ellipsoid surface.
func GeocentricRadius(lat float64) float64 {
	c, s := math.Cos(lat*deg), math.Sin(lat*deg)
	a2c, b2s := A*A*c, B*B*s
	return math.Sqrt((a2c*a2c + b2s*b2s) / ((A*c)*(A*c) + (B*s)*(B*s)))
}

// ToECEF converts geodetic to ECEF.
func ToECEF(g Geodetic) ECEF {
	sl, cl := math.Sincos(g.Lat * deg)
	so, co := math.Sincos(g.Lon * deg)
	n := A / math.Sqrt(1-E2*sl*sl)
	return ECEF{(n + g.H) * cl * co, (n + g.H) * cl * so, (n*(1-E2) + g.H) * sl}
}

// FromECEF converts ECEF to geodetic (Vermeille 2011, exact closed form).
func FromECEF(p ECEF) Geodetic {
	e4 := E2 * E2
	pp := (p.X*p.X + p.Y*p.Y) / (A * A)
	q := (1 - E2) / (A * A) * p.Z * p.Z
	r := (pp + q - e4) / 6
	var lat, h float64
	if pp == 0 && q == 0 {
		return Geodetic{0, 0, -A * math.Sqrt(1-E2)} // centre; degenerate
	}
	s := e4 * pp * q / (4 * r * r * r)
	t := math.Cbrt(1 + s + math.Sqrt(s*(2+s)))
	u := r * (1 + t + 1/t)
	if r <= 0 && s < 0 {
		// Inside the evolute (near the centre): trigonometric branch.
		u = r * (1 + 2*math.Cos(2*math.Atan2(math.Sqrt(-s*(2+s)), 1+s)/3))
	}
	v := math.Sqrt(u*u + e4*q)
	w := E2 * (u + v - q) / (2 * v)
	k := math.Sqrt(u+v+w*w) - w
	d := k * math.Hypot(p.X, p.Y) / (k + E2)
	lat = 2 * math.Atan2(p.Z, d+math.Hypot(d, p.Z))
	h = (k + E2 - 1) / k * math.Hypot(d, p.Z)
	return Geodetic{lat / deg, math.Atan2(p.Y, p.X) / deg, h}
}

// ENU is a local East-North-Up vector in metres.
type ENU struct{ E, N, U float64 }

// ToENU expresses p relative to the origin o in o's local tangent frame.
func ToENU(o Geodetic, p ECEF) ENU {
	oc := ToECEF(o)
	dx, dy, dz := p.X-oc.X, p.Y-oc.Y, p.Z-oc.Z
	sl, cl := math.Sincos(o.Lat * deg)
	so, co := math.Sincos(o.Lon * deg)
	return ENU{
		-so*dx + co*dy,
		-sl*co*dx - sl*so*dy + cl*dz,
		cl*co*dx + cl*so*dy + sl*dz,
	}
}

// FromENU is the inverse of ToENU.
func FromENU(o Geodetic, v ENU) ECEF {
	oc := ToECEF(o)
	sl, cl := math.Sincos(o.Lat * deg)
	so, co := math.Sincos(o.Lon * deg)
	return ECEF{
		oc.X - so*v.E - sl*co*v.N + cl*co*v.U,
		oc.Y + co*v.E - sl*so*v.N + cl*so*v.U,
		oc.Z + cl*v.N + sl*v.U,
	}
}

// AzElRange converts an ENU vector to azimuth (deg from north, clockwise),
// elevation (deg) and slant range (m).
func AzElRange(v ENU) (az, el, rng float64) {
	rng = math.Sqrt(v.E*v.E + v.N*v.N + v.U*v.U)
	az = math.Mod(math.Atan2(v.E, v.N)/deg+360, 360)
	el = math.Asin(v.U/rng) / deg
	return
}

// GeocentricLat converts geodetic latitude (deg) to geocentric latitude
// (deg) on the ellipsoid surface; they differ by up to 0.1924° at 45°.
func GeocentricLat(lat float64) float64 {
	return math.Atan((1-E2)*math.Tan(lat*deg)) / deg
}

// NormalGravity is Somigliana's closed formula for gravity on the
// ellipsoid (m/s²), NGA WGS84 eq. 4-1, with the free-air height term
// (second-order, eq. 4-3).
func NormalGravity(lat, h float64) float64 {
	const ge, k = 9.7803253359, 0.00193185265241
	s := math.Sin(lat * deg)
	g0 := ge * (1 + k*s*s) / math.Sqrt(1-E2*s*s)
	m := Omega * Omega * A * A * B / GM
	return g0 * (1 - 2/A*(1+F+m-2*F*s*s)*h + 3/(A*A)*h*h)
}
