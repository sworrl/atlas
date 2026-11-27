package astro

import "math"

// Planet positions from E. M. Standish's Keplerian elements and rates
// ("Keplerian Elements for Approximate Positions of the Major Planets",
// JPL Solar System Dynamics, Table 1, fit to DE405 over 1800–2050),
// referred to the J2000 mean ecliptic and equinox. JPL's stated
// heliocentric errors over 1800–2050 (λ, φ in arcsec; ρ in 1000 km):
// Mercury 15/1/1, Venus 20/1/4, EM-Bary 20/8/6, Mars 40/2/25,
// Jupiter 400/10/600, Saturn 600/25/1500, Uranus 50/2/1000,
// Neptune 10/1/200. Geocentric positions are light-time corrected
// (astrometric) then precessed and nutated to the true equator of date;
// annual aberration (≤ 20.5") is applied with the Earth's velocity from
// the same elements.

type kepler struct {
	name                   string
	a, e, I, L, wbar, node float64
	da, de, dI, dL, dw, dn float64
	mag0                   float64 // V(1,0), Mallama & Hilton 2018 simple form
}

var planetsTab = []kepler{
	{"Mercury", 0.38709927, 0.20563593, 7.00497902, 252.25032350, 77.45779628, 48.33076593, 0.00000037, 0.00001906, -0.00594749, 149472.67411175, 0.16047689, -0.12534081, -0.613},
	{"Venus", 0.72333566, 0.00677672, 3.39467605, 181.97909950, 131.60246718, 76.67984255, 0.00000390, -0.00004107, -0.00078890, 58517.81538729, 0.00268329, -0.27769418, -4.384},
	{"EMBary", 1.00000261, 0.01671123, -0.00001531, 100.46457166, 102.93768193, 0.0, 0.00000562, -0.00004392, -0.01294668, 35999.37244981, 0.32327364, 0.0, 0},
	{"Mars", 1.52371034, 0.09339410, 1.84969142, -4.55343205, -23.94362959, 49.55953891, 0.00001847, 0.00007882, -0.00813131, 19140.30268499, 0.44441088, -0.29257343, -1.601},
	{"Jupiter", 5.20288700, 0.04838624, 1.30439695, 34.39644051, 14.72847983, 100.47390909, -0.00011607, -0.00013253, -0.00183714, 3034.74612775, 0.21252668, 0.20469106, -9.395},
	{"Saturn", 9.53667594, 0.05386179, 2.48599187, 49.95424423, 92.59887831, 113.66242448, -0.00125060, -0.00050991, 0.00193609, 1222.49362201, -0.41897216, -0.28867794, -8.95},
	{"Uranus", 19.18916464, 0.04725744, 0.77263783, 313.23810451, 170.95427630, 74.01692503, -0.00196176, -0.00004397, -0.00242939, 428.48202785, 0.40805281, 0.04240589, -7.11},
	{"Neptune", 30.06992276, 0.00859048, 1.77004347, -55.12002969, 44.96476227, 131.78422574, 0.00026291, 0.00005105, 0.00035372, 218.45945325, -0.32241464, -0.00508664, -7.00},
}

// helioJ2000 returns the heliocentric J2000 ecliptic position (AU).
func (k kepler) helioJ2000(T float64) Vec {
	a := k.a + k.da*T
	e := k.e + k.de*T
	I := (k.I + k.dI*T) * deg
	L := k.L + k.dL*T
	wb := k.wbar + k.dw*T
	O := (k.node + k.dn*T) * deg
	w := wb*deg - O
	M := norm180(L-wb) * deg
	E := M + e*math.Sin(M)
	for n := 0; n < 30; n++ {
		dE := (M - (E - e*math.Sin(E))) / (1 - e*math.Cos(E))
		E += dE
		if math.Abs(dE) < 1e-14 {
			break
		}
	}
	xp := a * (math.Cos(E) - e)
	yp := a * math.Sqrt(1-e*e) * math.Sin(E)
	cw, sw := math.Cos(w), math.Sin(w)
	cO, sO := math.Cos(O), math.Sin(O)
	cI, sI := math.Cos(I), math.Sin(I)
	return Vec{
		(cw*cO-sw*sO*cI)*xp + (-sw*cO-cw*sO*cI)*yp,
		(cw*sO+sw*cO*cI)*xp + (-sw*sO+cw*cO*cI)*yp,
		(sw*sI)*xp + (cw*sI)*yp,
	}
}

// PlanetPos is one planet's apparent geocentric place.
type PlanetPos struct {
	Name      string  `json:"name"`
	RA        float64 `json:"ra_deg"`
	Dec       float64 `json:"dec_deg"`
	DistAU    float64 `json:"distance_au"`
	HelioAU   float64 `json:"heliocentric_au"`
	Mag       float64 `json:"mag"`
	Phase     float64 `json:"phase_angle_deg"`
	Azimuth   float64 `json:"azimuth_deg,omitempty"`
	Elevation float64 `json:"elevation_deg,omitempty"`
	JPLErrArc float64 `json:"model_err_arcsec"`
}

var jplLambdaErr = map[string]float64{"Mercury": 15, "Venus": 20, "Mars": 40, "Jupiter": 400, "Saturn": 600, "Uranus": 50, "Neptune": 10}

// Planets returns the seven other major planets. If o is not nil the
// topocentric horizontal coordinates (refracted) are filled in.
func Planets(i Instant, o *Observer) []PlanetPos {
	T := i.T()
	const lightDaysPerAU = 0.0057755183
	epsJ2000 := 84381.406 / 3600.0
	earth := planetsTab[2].helioJ2000(T)
	// Earth velocity for aberration (AU/day), central difference.
	dt := 0.01 / 36525
	ev := planetsTab[2].helioJ2000(T + dt).Sub(planetsTab[2].helioJ2000(T - dt)).Scale(1 / (0.02))
	pn := PN(T)
	gast := GAST(i)
	var out []PlanetPos
	for _, k := range planetsTab {
		if k.name == "EMBary" {
			continue
		}
		var geo, helio Vec
		tau := 0.0
		for it := 0; it < 3; it++ {
			helio = k.helioJ2000(T - tau/36525)
			geo = helio.Sub(earth)
			tau = geo.Norm() * lightDaysPerAU
		}
		// Annual aberration: u' = u + v/c (first order).
		const cAUperDay = 173.1446326846693
		u := geo.Scale(1 / geo.Norm())
		u = u.Add(ev.Scale(1 / cAUperDay))
		eq := EclipticToEquatorial(u.Scale(geo.Norm()), epsJ2000)
		eq = pn.Mul(eq)
		ra, dec, d := eq.Spherical()
		r := helio.Norm()
		// Phase angle and a simple magnitude law.
		cosi := (r*r + d*d - earth.Norm()*earth.Norm()) / (2 * r * d)
		ph := math.Acos(math.Max(-1, math.Min(1, cosi))) / deg
		p := PlanetPos{Name: k.name, RA: ra, Dec: dec, DistAU: d, HelioAU: r, Phase: ph,
			Mag: k.mag0 + 5*math.Log10(r*d) + planetPhaseTerm(k.name, ph), JPLErrArc: jplLambdaErr[k.name]}
		if o != nil {
			ha := norm180(gast + o.Lon - ra)
			az, el := Horizontal(ha, dec, o.Lat)
			p.Azimuth, p.Elevation = az, el+RefractionSaemundsson(el, o.p(), o.Temp)
		}
		out = append(out, p)
	}
	return out
}

// planetPhaseTerm: Mallama & Hilton (2018, Astron. Comput. 25, 10)
// leading phase coefficients; rings of Saturn ignored (±0.5 mag).
func planetPhaseTerm(name string, a float64) float64 {
	switch name {
	case "Mercury":
		return 6.3280e-02*a - 1.6336e-03*a*a + 3.3644e-05*a*a*a - 3.4265e-07*a*a*a*a + 1.6893e-09*math.Pow(a, 5) - 3.0334e-12*math.Pow(a, 6)
	case "Venus":
		if a < 163.7 {
			return -1.044e-03*a + 3.687e-04*a*a - 2.814e-06*a*a*a + 8.938e-09*a*a*a*a
		}
		return 240.44228 - 2.81914*a + 8.39034e-03*a*a
	case "Mars":
		return 2.267e-02*a - 1.302e-04*a*a
	case "Jupiter":
		return -3.7e-04*a + 6.16e-04*a*a
	case "Saturn":
		return -2.6e-04*a + 2.446e-04*a*a + 0.0
	case "Uranus":
		return 6.587e-03*a + 1.045e-04*a*a
	}
	return 0
}
