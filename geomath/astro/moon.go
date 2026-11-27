package astro

import (
	"math"

	"github.com/sworrl/atlas/geomath/atmo"
)

// Lunar position after J. Meeus, "Astronomical Algorithms" (2nd ed.,
// 1998), chapter 47: the truncated ELP-2000/82 theory of Chapront-Touzé &
// Chapront, 60 terms in longitude/distance and 60 in latitude. Meeus
// states an accuracy of about 10" in longitude and 4" in latitude; the
// periodic-term tables are transcribed from github.com/soniakeys/meeus
// (moonposition, MIT licence, © 2013 Sonia Keys). Phase and illuminated
// fraction follow Meeus chapter 48.

type moonLR struct{ D, M, Mp, F, L, R float64 }
type moonB struct{ D, M, Mp, F, B float64 }

var moonTabLR = [...]moonLR{
	{0, 0, 1, 0, 6288774, -20905355}, {2, 0, -1, 0, 1274027, -3699111}, {2, 0, 0, 0, 658314, -2955968}, {0, 0, 2, 0, 213618, -569925},
	{0, 1, 0, 0, -185116, 48888}, {0, 0, 0, 2, -114332, -3149}, {2, 0, -2, 0, 58793, 246158}, {2, -1, -1, 0, 57066, -152138},
	{2, 0, 1, 0, 53322, -170733}, {2, -1, 0, 0, 45758, -204586}, {0, 1, -1, 0, -40923, -129620}, {1, 0, 0, 0, -34720, 108743},
	{0, 1, 1, 0, -30383, 104755}, {2, 0, 0, -2, 15327, 10321}, {0, 0, 1, 2, -12528, 0}, {0, 0, 1, -2, 10980, 79661},
	{4, 0, -1, 0, 10675, -34782}, {0, 0, 3, 0, 10034, -23210}, {4, 0, -2, 0, 8548, -21636}, {2, 1, -1, 0, -7888, 24208},
	{2, 1, 0, 0, -6766, 30824}, {1, 0, -1, 0, -5163, -8379}, {1, 1, 0, 0, 4987, -16675}, {2, -1, 1, 0, 4036, -12831},
	{2, 0, 2, 0, 3994, -10445}, {4, 0, 0, 0, 3861, -11650}, {2, 0, -3, 0, 3665, 14403}, {0, 1, -2, 0, -2689, -7003},
	{2, 0, -1, 2, -2602, 0}, {2, -1, -2, 0, 2390, 10056}, {1, 0, 1, 0, -2348, 6322}, {2, -2, 0, 0, 2236, -9884},
	{0, 1, 2, 0, -2120, 5751}, {0, 2, 0, 0, -2069, 0}, {2, -2, -1, 0, 2048, -4950}, {2, 0, 1, -2, -1773, 4130},
	{2, 0, 0, 2, -1595, 0}, {4, -1, -1, 0, 1215, -3958}, {0, 0, 2, 2, -1110, 0}, {3, 0, -1, 0, -892, 3258},
	{2, 1, 1, 0, -810, 2616}, {4, -1, -2, 0, 759, -1897}, {0, 2, -1, 0, -713, -2117}, {2, 2, -1, 0, -700, 2354},
	{2, 1, -2, 0, 691, 0}, {2, -1, 0, -2, 596, 0}, {4, 0, 1, 0, 549, -1423}, {0, 0, 4, 0, 537, -1117},
	{4, -1, 0, 0, 520, -1571}, {1, 0, -2, 0, -487, -1739}, {2, 1, 0, -2, -399, 0}, {0, 0, 2, -2, -381, -4421},
	{1, 1, 1, 0, 351, 0}, {3, 0, -2, 0, -340, 0}, {4, 0, -3, 0, 330, 0}, {2, -1, 2, 0, 327, 0},
	{0, 2, 1, 0, -323, 1165}, {1, 1, -1, 0, 299, 0}, {2, 0, 3, 0, 294, 0}, {2, 0, -1, -2, 0, 8752},
}

var moonTabB = [...]moonB{
	{0, 0, 0, 1, 5128122}, {0, 0, 1, 1, 280602}, {0, 0, 1, -1, 277693}, {2, 0, 0, -1, 173237},
	{2, 0, -1, 1, 55413}, {2, 0, -1, -1, 46271}, {2, 0, 0, 1, 32573}, {0, 0, 2, 1, 17198},
	{2, 0, 1, -1, 9266}, {0, 0, 2, -1, 8822}, {2, -1, 0, -1, 8216}, {2, 0, -2, -1, 4324},
	{2, 0, 1, 1, 4200}, {2, 1, 0, -1, -3359}, {2, -1, -1, 1, 2463}, {2, -1, 0, 1, 2211},
	{2, -1, -1, -1, 2065}, {0, 1, -1, -1, -1870}, {4, 0, -1, -1, 1828}, {0, 1, 0, 1, -1794},
	{0, 0, 0, 3, -1749}, {0, 1, -1, 1, -1565}, {1, 0, 0, 1, -1491}, {0, 1, 1, 1, -1475},
	{0, 1, 1, -1, -1410}, {0, 1, 0, -1, -1344}, {1, 0, 0, -1, -1335}, {0, 0, 3, 1, 1107},
	{4, 0, 0, -1, 1021}, {4, 0, -1, 1, 833},
	{0, 0, 1, -3, 777}, {4, 0, -2, 1, 671}, {2, 0, 0, -3, 607}, {2, 0, 2, -1, 596},
	{2, -1, 1, -1, 491}, {2, 0, -2, 1, -451}, {0, 0, 3, -1, 439}, {2, 0, 2, 1, 422},
	{2, 0, -3, -1, 421}, {2, 1, -1, 1, -366}, {2, 1, 0, 1, -351}, {4, 0, 0, 1, 331},
	{2, -1, 1, 1, 315}, {2, -2, 0, -1, 302}, {0, 0, 1, 3, -283}, {2, 1, 1, -1, -229},
	{1, 1, 0, -1, 223}, {1, 1, 0, 1, 223}, {0, 1, -2, -1, -220}, {2, 1, -1, -1, -220},
	{1, 0, 1, 1, -185}, {2, -1, -2, -1, 181}, {0, 1, 2, 1, -177}, {4, 0, -2, -1, 176},
	{4, -1, -1, -1, 166}, {1, 0, 1, -1, -164}, {4, 0, 1, -1, 132}, {1, 0, -1, -1, -119},
	{4, -1, 0, -1, 115}, {2, -2, 0, 1, 107},
}

func horner(x float64, c ...float64) float64 {
	r := c[len(c)-1]
	for i := len(c) - 2; i >= 0; i-- {
		r = r*x + c[i]
	}
	return r
}

// MoonMean returns the Moon's geocentric ecliptic longitude and latitude
// (degrees, mean equinox of date, no nutation) and distance (km),
// Meeus 47.
func MoonMean(T float64) (lambda, beta, dist float64) {
	const p = deg
	Lp := horner(T, 218.3164477, 481267.88123421, -.0015786, 1.0/538841, -1.0/65194000) * p
	D := horner(T, 297.8501921, 445267.1114034, -.0018819, 1.0/545868, -1.0/113065000) * p
	M := horner(T, 357.5291092, 35999.0502909, -.0001535, 1.0/24490000) * p
	Mp := horner(T, 134.9633964, 477198.8675055, .0087414, 1.0/69699, -1.0/14712000) * p
	F := horner(T, 93.272095, 483202.0175233, -.0036539, -1.0/3526000, 1.0/863310000) * p
	A1 := (119.75 + 131.849*T) * p
	A2 := (53.09 + 479264.29*T) * p
	A3 := (313.45 + 481266.484*T) * p
	E := horner(T, 1, -.002516, -.0000074)
	ef := func(m float64) float64 {
		switch math.Abs(m) {
		case 1:
			return E
		case 2:
			return E * E
		}
		return 1
	}
	sl := 3958*math.Sin(A1) + 1962*math.Sin(Lp-F) + 318*math.Sin(A2)
	var sr float64
	sb := -2235*math.Sin(Lp) + 382*math.Sin(A3) + 175*math.Sin(A1-F) + 175*math.Sin(A1+F) + 127*math.Sin(Lp-Mp) - 115*math.Sin(Lp+Mp)
	for _, r := range moonTabLR {
		a := D*r.D + M*r.M + Mp*r.Mp + F*r.F
		k := ef(r.M)
		sl += r.L * math.Sin(a) * k
		sr += r.R * math.Cos(a) * k
	}
	for _, r := range moonTabB {
		sb += r.B * math.Sin(D*r.D+M*r.M+Mp*r.Mp+F*r.F) * ef(r.M)
	}
	return norm360(Lp/deg + sl*1e-6), sb * 1e-6, 385000.56 + sr*1e-3
}

// MoonInfo is the Moon at an instant.
type MoonInfo struct {
	Lambda      float64 `json:"ecl_lon_deg"` // apparent (with nutation)
	Beta        float64 `json:"ecl_lat_deg"`
	DistKm      float64 `json:"distance_km"`
	RA          float64 `json:"ra_deg"` // geocentric apparent
	Dec         float64 `json:"dec_deg"`
	SubLat      float64 `json:"sublunar_lat"`
	SubLon      float64 `json:"sublunar_lon"`
	Parallax    float64 `json:"horizontal_parallax_deg"`
	SemiDiam    float64 `json:"semidiameter_deg"`
	PhaseAngle  float64 `json:"phase_angle_deg"` // Sun–Moon–Earth angle i
	Illuminated float64 `json:"illuminated_fraction"`
	Elongation  float64 `json:"elongation_deg"`
	Age         float64 `json:"phase_0_1"` // 0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter
	PhaseName   string  `json:"phase_name"`
	BrightLimb  float64 `json:"bright_limb_pa_deg"` // position angle of the bright limb
	Azimuth     float64 `json:"azimuth_deg,omitempty"`
	Elevation   float64 `json:"elevation_deg,omitempty"` // topocentric, refracted
	Geometric   float64 `json:"elevation_geometric_deg,omitempty"`
	TopoDistKm  float64 `json:"topo_distance_km,omitempty"`
}

// Moon returns the geocentric Moon, and topocentric az/el if o != nil.
func Moon(i Instant, o *Observer) MoonInfo {
	T := i.T()
	lam, bet, dist := MoonMean(T)
	dpsi, deps := Nutation(T)
	lam = norm360(lam + dpsi)
	eps := MeanObliquity(T) + deps
	v := EclipticToEquatorial(FromSpherical(lam, bet, dist), eps)
	ra, dec, _ := v.Spherical()
	gast := GAST(i)
	m := MoonInfo{Lambda: lam, Beta: bet, DistKm: dist, RA: ra, Dec: dec,
		SubLat: dec, SubLon: norm180(ra - gast),
		Parallax: math.Asin(6378.14/dist) / deg, SemiDiam: math.Asin(1737.4/dist) / deg}
	s := SunGeocentric(i)
	// Meeus 48.2/48.3, with the full vector form for i.
	sunV := EclipticToEquatorial(FromSpherical(s.Lambda, s.Beta, s.R*AU), eps)
	cpsi := v.Dot(sunV) / (v.Norm() * sunV.Norm())
	psi := math.Acos(math.Max(-1, math.Min(1, cpsi)))
	R := s.R * AU
	ii := math.Atan2(R*math.Sin(psi), dist-R*math.Cos(psi))
	m.PhaseAngle = ii / deg
	m.Elongation = psi / deg
	m.Illuminated = (1 + math.Cos(ii)) / 2
	m.Age = norm360(lam-s.Lambda) / 360
	switch a := m.Age; {
	case a < 0.0339 || a >= 0.9661:
		m.PhaseName = "new moon"
	case a < 0.2161:
		m.PhaseName = "waxing crescent"
	case a < 0.2839:
		m.PhaseName = "first quarter"
	case a < 0.4661:
		m.PhaseName = "waxing gibbous"
	case a < 0.5339:
		m.PhaseName = "full moon"
	case a < 0.7161:
		m.PhaseName = "waning gibbous"
	case a < 0.7839:
		m.PhaseName = "last quarter"
	default:
		m.PhaseName = "waning crescent"
	}
	// Meeus 48.5: position angle of the bright limb.
	a0, d0 := s.RA*deg, s.Dec*deg
	a, d := ra*deg, dec*deg
	m.BrightLimb = norm360(math.Atan2(math.Cos(d0)*math.Sin(a0-a), math.Sin(d0)*math.Cos(d)-math.Cos(d0)*math.Sin(d)*math.Cos(a0-a)) / deg)
	if o != nil {
		topo := TopocentricVec(i, v, *o, gast)
		tra, tdec, tr := topo.Spherical()
		ha := norm180(gast + o.Lon - tra)
		az, el := Horizontal(ha, tdec, o.Lat)
		m.Azimuth, m.Geometric, m.TopoDistKm = az, el, tr
		m.Elevation = el + RefractionSaemundsson(el, o.p(), o.Temp)
	}
	return m
}

// TopocentricVec shifts a geocentric true-equator-of-date vector (km) to
// the observer's position on the WGS84 ellipsoid (polar motion ignored,
// < 15 m).
func TopocentricVec(i Instant, v Vec, o Observer, gast float64) Vec {
	const a, f = 6378.137, 1 / 298.257223563
	e2 := f * (2 - f)
	sl, cl := math.Sincos(o.Lat * deg)
	n := a / math.Sqrt(1-e2*sl*sl)
	h := o.Elev / 1000
	ecef := Vec{(n + h) * cl * math.Cos(o.Lon*deg), (n + h) * cl * math.Sin(o.Lon*deg), (n*(1-e2) + h) * sl}
	obs := R3(-gast * deg).Mul(ecef)
	return v.Sub(obs)
}

// RefractionSaemundsson returns refraction (degrees) to add to a true
// altitude; see atmo.Saemundsson.
func RefractionSaemundsson(h, pHPa, tC float64) float64 { return atmo.Saemundsson(h, pHPa, tC) }
