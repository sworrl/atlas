// Package astro computes positions of the Sun, Moon, planets and stars,
// Earth orientation (sidereal time, precession, nutation), the day/night
// terminator with twilight bands, and topocentric horizon coordinates.
//
// Models and their stated accuracy (see each file and Explain texts):
//
//   - Sun: NREL Solar Position Algorithm (Reda & Andreas 2004/2008),
//     ±0.0003° for -2000..6000, VSOP87 truncated Earth series.
//   - Moon: Meeus, "Astronomical Algorithms" 2nd ed. ch. 47 (truncated
//     ELP-2000/82, Chapront-Touzé & Chapront), ~10" in longitude, 4" in
//     latitude.
//   - Planets: JPL Keplerian elements (Standish, "Approximate Positions of
//     the Planets", table 1, 1800–2050): 10"–600" depending on planet.
//   - Precession: IAU 2006 (Capitaine, Wallace & Chapront 2003, P03);
//     nutation: IAU 1980 63-term series as used by SPA (agrees with IAU
//     2000A to ~0.05"); GMST from the Earth Rotation Angle (IERS 2010).
//   - Time: UT1 ≈ UTC (|UT1−UTC| < 0.9 s by definition of leap seconds,
//     = up to 0.004° of Earth rotation); ΔT = TT − UT1 from IERS
//     observed values 1900–2025 and an extrapolation after.
package astro

import (
	"math"
	"time"
)

const (
	deg    = math.Pi / 180
	arcsec = deg / 3600
	j2000  = 2451545.0
	// AU in km (IAU 2012 B2).
	AU = 149597870.700
)

// JD returns the Julian Date of t on the UTC scale (used as UT1).
func JD(t time.Time) float64 {
	return float64(t.UnixNano())/86400e9 + 2440587.5
}

// TimeFromJD converts a Julian Date (UTC) back to time.Time.
func TimeFromJD(jd float64) time.Time {
	ns := (jd - 2440587.5) * 86400e9
	return time.Unix(0, int64(ns)).UTC()
}

// observed ΔT (s) at the start of each year: IERS Bulletin / USNO
// historic ΔT tables. Between knots the value is interpolated linearly.
var deltaTKnots = []struct{ y, dt float64 }{
	{1900, -2.79}, {1910, 10.38}, {1920, 21.16}, {1930, 24.02}, {1940, 24.33},
	{1950, 29.15}, {1955, 31.07}, {1960, 33.15}, {1965, 35.73}, {1970, 40.18},
	{1975, 45.48}, {1980, 50.54}, {1985, 54.34}, {1990, 56.86}, {1995, 60.78},
	{2000, 63.83}, {2005, 64.69}, {2010, 66.07}, {2012, 66.60}, {2015, 67.64},
	{2017, 68.59}, {2019, 69.22}, {2020, 69.36}, {2021, 69.36}, {2022, 69.29},
	{2023, 69.20}, {2024, 69.18}, {2025, 69.12},
}

// DeltaT returns TT − UT1 in seconds for a decimal year. Inside 1900–2025
// it interpolates observed values (USNO/IERS yearly tables, transcribed
// at the knots below; stated uncertainty ±0.5 s before 1960, ±0.1 s
// after, which is 0.2" of lunar motion at most); after 2025 it holds the last
// value with a +0.1 s/yr drift (honest uncertainty ±1 s by 2030, growing);
// outside it falls back to the Espenak & Meeus (2006) polynomials used by
// NASA's eclipse canon.
func DeltaT(year float64) float64 {
	k := deltaTKnots
	switch {
	case year >= k[0].y && year <= k[len(k)-1].y:
		for i := 1; i < len(k); i++ {
			if year <= k[i].y {
				f := (year - k[i-1].y) / (k[i].y - k[i-1].y)
				return k[i-1].dt + f*(k[i].dt-k[i-1].dt)
			}
		}
	case year > k[len(k)-1].y && year < 2150:
		return k[len(k)-1].dt + 0.1*(year-k[len(k)-1].y)
	}
	return espenakMeeus(year)
}

func espenakMeeus(y float64) float64 {
	switch {
	case y < -500:
		u := (y - 1820) / 100
		return -20 + 32*u*u
	case y < 500:
		u := y / 100
		return 10583.6 - 1014.41*u + 33.78311*u*u - 5.952053*u*u*u - 0.1798452*u*u*u*u + 0.022174192*math.Pow(u, 5) + 0.0090316521*math.Pow(u, 6)
	case y < 1600:
		u := (y - 1000) / 100
		return 1574.2 - 556.01*u + 71.23472*u*u + 0.319781*u*u*u - 0.8503463*u*u*u*u - 0.005050998*math.Pow(u, 5) + 0.0083572073*math.Pow(u, 6)
	case y < 1700:
		t := y - 1600
		return 120 - 0.9808*t - 0.01532*t*t + t*t*t/7129
	case y < 1800:
		t := y - 1700
		return 8.83 + 0.1603*t - 0.0059285*t*t + 0.00013336*t*t*t - t*t*t*t/1174000
	case y < 1860:
		t := y - 1800
		return 13.72 - 0.332447*t + 0.0068612*t*t + 0.0041116*t*t*t - 0.00037436*t*t*t*t + 0.0000121272*math.Pow(t, 5) - 0.0000001699*math.Pow(t, 6) + 0.000000000875*math.Pow(t, 7)
	case y < 1900:
		t := y - 1860
		return 7.62 + 0.5737*t - 0.251754*t*t + 0.01680668*t*t*t - 0.0004473624*t*t*t*t + math.Pow(t, 5)/233174
	case y < 2150:
		u := (y - 1820) / 100
		return -20 + 32*u*u - 0.5628*(2150-y)
	default:
		u := (y - 1820) / 100
		return -20 + 32*u*u
	}
}

// DecimalYear of t.
func DecimalYear(t time.Time) float64 {
	t = t.UTC()
	y := time.Date(t.Year(), 1, 1, 0, 0, 0, 0, time.UTC)
	n := y.AddDate(1, 0, 0)
	return float64(t.Year()) + float64(t.Sub(y))/float64(n.Sub(y))
}

// Instant bundles the time scales for one moment.
type Instant struct {
	UTC    time.Time
	JD     float64 // UT1 ≈ UTC
	JDE    float64 // TT
	DeltaT float64 // s
}

// At builds an Instant, using DeltaT(year) unless dt is not NaN.
func At(t time.Time, dt float64) Instant {
	if math.IsNaN(dt) {
		dt = DeltaT(DecimalYear(t))
	}
	jd := JD(t)
	return Instant{UTC: t.UTC(), JD: jd, JDE: jd + dt/86400, DeltaT: dt}
}

// T is Julian centuries of TT since J2000.0.
func (i Instant) T() float64 { return (i.JDE - j2000) / 36525 }

func norm360(x float64) float64 {
	x = math.Mod(x, 360)
	if x < 0 {
		x += 360
	}
	return x
}

func norm180(x float64) float64 {
	x = norm360(x)
	if x > 180 {
		x -= 360
	}
	return x
}
