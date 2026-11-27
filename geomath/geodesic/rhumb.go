package geodesic

import (
	"math"

	"github.com/sworrl/atlas/geomath/wgs84"
)

// Rhumb is a line of constant azimuth (loxodrome) on the WGS84 ellipsoid.
//
// Method: the azimuth follows from the isometric latitude
// ψ = atanh(sin φ) − e·atanh(e·sin φ) as tan α = Δλ/Δψ, and the length is
// the meridian arc between the end latitudes divided by cos α (Snyder,
// "Map Projections: A Working Manual", USGS PP 1395, 1987, §3 and §8).
// Meridian arc: Helmert's series in the third flattening n to n⁴
// (truncation error < 0.1 mm on WGS84). East–west rhumbs (cos α → 0) use
// the parallel's radius N·cos φ.
type Rhumb struct {
	Azi  float64 `json:"azi_deg"`
	Dist float64 `json:"dist_m"`
}

var nThird = wgs84.F / (2 - wgs84.F)

// MeridianArc is the distance (m) from the equator to geodetic latitude lat.
func MeridianArc(lat float64) float64 {
	n := nThird
	n2, n3, n4 := n*n, n*n*n, n*n*n*n
	A := wgs84.A / (1 + n) * (1 + n2/4 + n4/64)
	p := lat * degree
	return A * (p - (1.5*n-9.0/16*n3)*math.Sin(2*p) + (15.0/16*n2-15.0/32*n4)*math.Sin(4*p) -
		35.0/48*n3*math.Sin(6*p) + 315.0/512*n4*math.Sin(8*p))
}

// IsometricLat is ψ (radians) at geodetic latitude lat (deg).
func IsometricLat(lat float64) float64 {
	e := math.Sqrt(wgs84.E2)
	s := math.Sin(lat * degree)
	return math.Atanh(s) - e*math.Atanh(e*s)
}

// RhumbInverse gives the rhumb azimuth and length between two points.
func RhumbInverse(lat1, lon1, lat2, lon2 float64) Rhumb {
	dlon, _ := angDiff(lon1, lon2)
	dpsi := IsometricLat(lat2) - IsometricLat(lat1)
	dl := dlon * degree
	az := math.Atan2(dl, dpsi)
	var d float64
	if math.Abs(math.Cos(az)) > 1e-10 && math.Abs(lat2-lat1) > 1e-12 {
		d = (MeridianArc(lat2) - MeridianArc(lat1)) / math.Cos(az)
	} else {
		d = math.Abs(dl) * wgs84.N(lat1) * math.Cos(lat1*degree)
	}
	return Rhumb{Azi: math.Mod(az/degree+360, 360), Dist: math.Abs(d)}
}

// RhumbSample returns n+1 points along the rhumb line (equal Δψ steps;
// Δλ is linear in ψ along a loxodrome).
func RhumbSample(lat1, lon1, lat2, lon2 float64, n int) [][2]float64 {
	dlon, _ := angDiff(lon1, lon2)
	p1, p2 := IsometricLat(lat1), IsometricLat(lat2)
	pts := make([][2]float64, 0, n+1)
	for i := 0; i <= n; i++ {
		f := float64(i) / float64(n)
		psi := p1 + (p2-p1)*f
		lat := lat1 + (lat2-lat1)*f
		if math.Abs(p2-p1) > 1e-12 {
			lat = latFromIsometric(psi)
		}
		pts = append(pts, [2]float64{lon1 + dlon*f, lat})
	}
	return pts
}

func latFromIsometric(psi float64) float64 {
	e := math.Sqrt(wgs84.E2)
	// Fixed-point iteration on φ = gd(ψ + e·atanh(e sin φ)); converges in a
	// handful of steps for WGS84.
	phi := math.Atan(math.Sinh(psi))
	for i := 0; i < 10; i++ {
		phi = math.Atan(math.Sinh(psi + e*math.Atanh(e*math.Sin(phi))))
	}
	return phi / degree
}

// Sphere is the great-circle solution on a sphere of radius R1 (the IUGG
// mean radius 6371008.8 m), the approximation most web maps use.
type Sphere struct {
	Azi  float64 `json:"azi_deg"`
	Dist float64 `json:"dist_m"`
}

// SphereInverse uses the haversine formula (Sinnott 1984).
func SphereInverse(lat1, lon1, lat2, lon2 float64) Sphere {
	p1, p2 := lat1*degree, lat2*degree
	dl := (lon2 - lon1) * degree
	h := sq(math.Sin((p2-p1)/2)) + math.Cos(p1)*math.Cos(p2)*sq(math.Sin(dl/2))
	d := 2 * wgs84.R1 * math.Asin(math.Min(1, math.Sqrt(h)))
	az := math.Atan2(math.Sin(dl)*math.Cos(p2), math.Cos(p1)*math.Sin(p2)-math.Sin(p1)*math.Cos(p2)*math.Cos(dl))
	return Sphere{Azi: math.Mod(az/degree+360, 360), Dist: d}
}

// SphereSample returns n+1 points along the spherical great circle (slerp).
func SphereSample(lat1, lon1, lat2, lon2 float64, n int) [][2]float64 {
	p1, l1, p2, l2 := lat1*degree, lon1*degree, lat2*degree, lon2*degree
	a := [3]float64{math.Cos(p1) * math.Cos(l1), math.Cos(p1) * math.Sin(l1), math.Sin(p1)}
	b := [3]float64{math.Cos(p2) * math.Cos(l2), math.Cos(p2) * math.Sin(l2), math.Sin(p2)}
	om := math.Acos(math.Max(-1, math.Min(1, a[0]*b[0]+a[1]*b[1]+a[2]*b[2])))
	pts := make([][2]float64, 0, n+1)
	for i := 0; i <= n; i++ {
		f := float64(i) / float64(n)
		var v [3]float64
		if om < 1e-12 {
			v = a
		} else {
			s1, s2 := math.Sin((1-f)*om)/math.Sin(om), math.Sin(f*om)/math.Sin(om)
			for k := range v {
				v[k] = s1*a[k] + s2*b[k]
			}
		}
		pts = append(pts, [2]float64{math.Atan2(v[1], v[0]) / degree, math.Atan2(v[2], math.Hypot(v[0], v[1])) / degree})
	}
	return pts
}
