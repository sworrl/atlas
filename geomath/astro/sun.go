package astro

import (
	"math"
	"time"
)

// Solar position by the NREL Solar Position Algorithm: I. Reda and A.
// Andreas, "Solar position algorithm for solar radiation applications",
// Solar Energy 76 (2004) 577-589, corrected NREL/TP-560-34302 (2008).
// Stated uncertainty ±0.0003° (1") in zenith and azimuth for years
// -2000..6000. Earth's heliocentric position uses the truncated VSOP87D
// series of the paper's Table A4.2; nutation is the 63-term IAU 1980
// series (Table A4.3). Atmospheric refraction is SPA's Bennett/
// Saemundsson form scaled for pressure and temperature.

// Observer is a place on the WGS84 ellipsoid with surface weather for
// refraction.
type Observer struct {
	Lat, Lon float64 // degrees, east positive
	Elev     float64 // metres (SPA uses height above the geoid)
	Pressure float64 // hPa (mbar); 0 → 1013.25
	Temp     float64 // °C
}

func (o Observer) p() float64 {
	if o.Pressure <= 0 {
		return 1013.25
	}
	return o.Pressure
}

func spaSum(tab [][3]float64, jme float64) float64 {
	var s float64
	for _, r := range tab {
		s += r[0] * math.Cos(r[1]+r[2]*jme)
	}
	return s
}

// EarthHeliocentric returns Earth's heliocentric ecliptic longitude and
// latitude (degrees, mean ecliptic and equinox of date) and radius (AU)
// from SPA's VSOP87 series. jme is Julian ephemeris millennia from J2000.
func EarthHeliocentric(jme float64) (L, B, R float64) {
	l := (spaSum(spaL0, jme) + jme*(spaSum(spaL1, jme)+jme*(spaSum(spaL2, jme)+jme*(spaSum(spaL3, jme)+jme*(spaSum(spaL4, jme)+jme*spaSum(spaL5, jme)))))) / 1e8
	b := (spaSum(spaB0, jme) + jme*spaSum(spaB1, jme)) / 1e8
	r := (spaSum(spaR0, jme) + jme*(spaSum(spaR1, jme)+jme*(spaSum(spaR2, jme)+jme*(spaSum(spaR3, jme)+jme*spaSum(spaR4, jme))))) / 1e8
	return norm360(l / deg), b / deg, r
}

// SunGeo is the geocentric apparent Sun at an instant.
type SunGeo struct {
	Lambda   float64 `json:"ecl_lon_deg"`   // apparent ecliptic longitude
	Beta     float64 `json:"ecl_lat_deg"`   // geocentric latitude
	R        float64 `json:"distance_au"`   // Earth–Sun distance
	RA       float64 `json:"ra_deg"`        // apparent right ascension
	Dec      float64 `json:"dec_deg"`       // apparent declination
	Eps      float64 `json:"obliquity_deg"` // true obliquity
	Dpsi     float64 `json:"nut_lon_deg"`
	GAST     float64 `json:"gast_deg"`     // apparent sidereal time at Greenwich (SPA ν)
	EoT      float64 `json:"eot_min"`      // equation of time, minutes
	SubLat   float64 `json:"subsolar_lat"` // sub-solar point
	SubLon   float64 `json:"subsolar_lon"`
	SemiDiam float64 `json:"semidiameter_deg"`
}

// SunGeocentric runs the geocentric half of SPA (steps 3.1–3.8).
func SunGeocentric(i Instant) SunGeo {
	jc := (i.JD - j2000) / 36525
	jce := i.T()
	jme := jce / 10
	L, B, R := EarthHeliocentric(jme)
	theta := norm360(L + 180)
	beta := -B
	dpsi, deps := Nutation(jce)
	// SPA's mean obliquity (Laskar 1986) in arcsec, U = JME/10.
	U := jme / 10
	e0 := 84381.448 + U*(-4680.93+U*(-1.55+U*(1999.25+U*(-51.38+U*(-249.67+U*(-39.05+U*(7.12+U*(27.87+U*(5.79+U*2.45)))))))))
	eps := e0/3600 + deps
	dtau := -20.4898 / (3600 * R)
	lambda := theta + dpsi + dtau
	nu0 := norm360(280.46061837 + 360.98564736629*(i.JD-j2000) + 0.000387933*jc*jc - jc*jc*jc/38710000)
	nu := nu0 + dpsi*math.Cos(eps*deg)
	sl, cl := math.Sincos(lambda * deg)
	se, ce := math.Sincos(eps * deg)
	alpha := norm360(math.Atan2(sl*ce-math.Tan(beta*deg)*se, cl) / deg)
	delta := math.Asin(math.Sin(beta*deg)*ce+math.Cos(beta*deg)*se*sl) / deg
	M := 280.4664567 + jme*(360007.6982779+jme*(0.03032028+jme*(1.0/49931+jme*(-1.0/15300+jme*(-1.0/2000000)))))
	E := norm360(M-0.0057183-alpha+dpsi*math.Cos(eps*deg)) * 4
	if E > 20 {
		E -= 1440
	} else if E < -20 {
		E += 1440
	}
	return SunGeo{
		Lambda: norm360(lambda), Beta: beta, R: R, RA: alpha, Dec: delta, Eps: eps, Dpsi: dpsi,
		GAST: norm360(nu), EoT: E, SubLat: delta, SubLon: norm180(alpha - nu),
		SemiDiam: 959.63 / 3600 / R,
	}
}

// SunTopo is the Sun seen from an observer.
type SunTopo struct {
	SunGeo
	Zenith    float64 `json:"zenith_deg"`    // topocentric, refracted
	Elevation float64 `json:"elevation_deg"` // 90 − zenith (refracted)
	Geometric float64 `json:"elevation_geometric_deg"`
	Refract   float64 `json:"refraction_deg"`
	Azimuth   float64 `json:"azimuth_deg"`    // from north, eastward
	HourAngle float64 `json:"hour_angle_deg"` // topocentric local hour angle
	TopoRA    float64 `json:"topo_ra_deg"`
	TopoDec   float64 `json:"topo_dec_deg"`
}

// Sun computes the full SPA topocentric solution.
func Sun(i Instant, o Observer) SunTopo {
	g := SunGeocentric(i)
	H := norm360(g.GAST + o.Lon - g.RA)
	xi := 8.794 / (3600 * g.R)
	u := math.Atan(0.99664719 * math.Tan(o.Lat*deg))
	x := math.Cos(u) + o.Elev/6378140*math.Cos(o.Lat*deg)
	y := 0.99664719*math.Sin(u) + o.Elev/6378140*math.Sin(o.Lat*deg)
	sxi := math.Sin(xi * deg)
	sH, cH := math.Sincos(H * deg)
	cd := math.Cos(g.Dec * deg)
	dalpha := math.Atan2(-x*sxi*sH, cd-x*sxi*cH) / deg
	alphaP := g.RA + dalpha
	deltaP := math.Atan2((math.Sin(g.Dec*deg)-y*sxi)*math.Cos(dalpha*deg), cd-x*sxi*cH) / deg
	Hp := H - dalpha
	lat := o.Lat * deg
	e0 := math.Asin(math.Sin(lat)*math.Sin(deltaP*deg)+math.Cos(lat)*math.Cos(deltaP*deg)*math.Cos(Hp*deg)) / deg
	var de float64
	if e0 >= -1*(0.26667+0.5667) {
		de = (o.p() / 1010) * (283 / (273 + o.Temp)) * 1.02 / (60 * math.Tan((e0+10.3/(e0+5.11))*deg))
	}
	e := e0 + de
	gamma := norm360(math.Atan2(math.Sin(Hp*deg), math.Cos(Hp*deg)*math.Sin(lat)-math.Tan(deltaP*deg)*math.Cos(lat)) / deg)
	return SunTopo{SunGeo: g, Zenith: 90 - e, Elevation: e, Geometric: e0, Refract: de,
		Azimuth: norm360(gamma + 180), HourAngle: norm180(Hp), TopoRA: norm360(alphaP), TopoDec: deltaP}
}

// SunEvents are the day's rise/set/transit and twilight times.
type SunEvents struct {
	Transit          time.Time  `json:"transit"`
	Rise             *time.Time `json:"sunrise,omitempty"`
	Set              *time.Time `json:"sunset,omitempty"`
	CivilDawn        *time.Time `json:"civil_dawn,omitempty"`
	CivilDusk        *time.Time `json:"civil_dusk,omitempty"`
	NauticalDawn     *time.Time `json:"nautical_dawn,omitempty"`
	NauticalDusk     *time.Time `json:"nautical_dusk,omitempty"`
	AstronomicalDawn *time.Time `json:"astronomical_dawn,omitempty"`
	AstronomicalDusk *time.Time `json:"astronomical_dusk,omitempty"`
	DayLengthHours   float64    `json:"day_length_h"`
	PolarDayOrNight  string     `json:"polar,omitempty"`
}

// geometric elevation of the Sun centre without refraction.
func sunGeomEl(t time.Time, o Observer) float64 {
	return Sun(At(t, math.NaN()), o).Geometric
}

// Events finds the Sun's events in the 24 h after local solar midnight
// preceding t. Rise/set use the standard altitude −0.8333° (refraction
// 34' + semidiameter 16', the USNO / Meeus convention); twilights use the
// Sun centre at −6°, −12°, −18°. Times are found by bisection to 1 s.
func Events(t time.Time, o Observer) SunEvents {
	// Local solar midnight before t, approximately.
	off := time.Duration(o.Lon / 15 * float64(time.Hour))
	ls := t.UTC().Add(off)
	mid := time.Date(ls.Year(), ls.Month(), ls.Day(), 0, 0, 0, 0, time.UTC).Add(-off)
	f := func(tt time.Time) float64 { return sunGeomEl(tt, o) }
	var ev SunEvents
	// Transit: local hour angle crosses 0 (bisection on [mid+6h, mid+18h]).
	ha := func(tt time.Time) float64 { return Sun(At(tt, math.NaN()), o).HourAngle }
	a, b := mid.Add(6*time.Hour), mid.Add(18*time.Hour)
	for b.Sub(a) > time.Second {
		m := a.Add(b.Sub(a) / 2)
		if ha(m) < 0 {
			a = m
		} else {
			b = m
		}
	}
	ev.Transit = a.Truncate(time.Second)
	cross := func(h float64, rising bool) *time.Time {
		lo, hi := mid, ev.Transit
		if !rising {
			lo, hi = ev.Transit, mid.Add(24*time.Hour)
		}
		flo, fhi := f(lo)-h, f(hi)-h
		if flo*fhi > 0 {
			return nil
		}
		for hi.Sub(lo) > time.Second {
			m := lo.Add(hi.Sub(lo) / 2)
			fm := f(m) - h
			if (fm > 0) == (fhi > 0) {
				hi, fhi = m, fm
			} else {
				lo, flo = m, fm
			}
		}
		r := lo.Truncate(time.Second)
		return &r
	}
	ev.Rise, ev.Set = cross(-0.8333, true), cross(-0.8333, false)
	ev.CivilDawn, ev.CivilDusk = cross(-6, true), cross(-6, false)
	ev.NauticalDawn, ev.NauticalDusk = cross(-12, true), cross(-12, false)
	ev.AstronomicalDawn, ev.AstronomicalDusk = cross(-18, true), cross(-18, false)
	switch {
	case ev.Rise != nil && ev.Set != nil:
		ev.DayLengthHours = ev.Set.Sub(*ev.Rise).Hours()
	case f(ev.Transit) > -0.8333:
		ev.PolarDayOrNight, ev.DayLengthHours = "polar day", 24
	default:
		ev.PolarDayOrNight = "polar night"
	}
	return ev
}
