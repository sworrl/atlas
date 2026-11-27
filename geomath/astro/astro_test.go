package astro

import (
	"math"
	"testing"
	"time"
)

func near(t *testing.T, what string, got, want, tol float64) float64 {
	t.Helper()
	d := got - want
	if math.Abs(d) > tol {
		t.Errorf("%s = %.7f, want %.7f (tol %.2g)", what, got, want, tol)
	}
	return d
}

// NREL SPA test vector: Reda & Andreas (2008) table A5.1 — 2003-10-17
// 12:30:30 local (UTC−7), Golden CO 39.742476 N 105.1786 W 1830.14 m,
// 820 mbar, 11 °C, ΔT 67 s, ΔUT1 0.
func TestSPAVector(t *testing.T) {
	tm := time.Date(2003, 10, 17, 19, 30, 30, 0, time.UTC)
	i := At(tm, 67)
	near(t, "JD", i.JD, 2452930.312847, 1e-6)
	jme := i.T() / 10
	L, B, R := EarthHeliocentric(jme)
	near(t, "L", L, 24.0182616917, 1e-8)
	near(t, "B", B, -0.0001011219, 1e-9)
	near(t, "R", R, 0.9965422974, 1e-9)
	dpsi, deps := Nutation(i.T())
	near(t, "Δψ", dpsi, -0.00399840, 1e-8)
	near(t, "Δε", deps, 0.00166657, 1e-8)
	o := Observer{Lat: 39.742476, Lon: -105.1786, Elev: 1830.14, Pressure: 820, Temp: 11}
	s := Sun(i, o)
	near(t, "ε", s.Eps, 23.440465, 1e-6)
	near(t, "α", s.RA, 202.22741, 1e-5)
	near(t, "δ", s.Dec, -9.31434, 1e-5)
	dz := near(t, "zenith", s.Zenith, 50.11162, 1e-5)
	da := near(t, "azimuth", s.Azimuth, 194.34024, 1e-5)
	t.Logf("VALIDATION astro.sun | NREL SPA paper test vector (Golden CO 2003-10-17) | zenith err %.2g°, azimuth err %.2g° (SPA prints 5 decimals)", dz, da)
	// Paper: sunrise 06:12:43 and transit 11:46:04 local (UTC−7).
	ev := Events(time.Date(2003, 10, 17, 12, 0, 0, 0, time.UTC), o)
	if ev.Rise == nil {
		t.Fatal("no sunrise")
	}
	dr := ev.Rise.Sub(time.Date(2003, 10, 17, 13, 12, 43, 0, time.UTC))
	dt := ev.Transit.Sub(time.Date(2003, 10, 17, 18, 46, 4, 0, time.UTC))
	t.Logf("VALIDATION astro.sun | SPA paper sunrise / transit | rise err %v, transit err %v", dr, dt)
	if dr.Abs() > 3*time.Second || dt.Abs() > 3*time.Second {
		t.Errorf("rise %v transit %v", ev.Rise, ev.Transit)
	}
}

// IAU SOFA test vectors (t_sofa_c.c): iauGmst06(2400000.5, 53736.0,
// same TT) = 1.754174971870091203 rad; iauEra00(2400000.5, 54388.0) =
// 0.4022837240028158102 rad. Meeus ex. 12.a (IAU 1982 formula) is logged
// for comparison.
func TestSiderealTime(t *testing.T) {
	g := GMST(Instant{JD: 2453736.5, JDE: 2453736.5}) * deg
	e := ERA(2400000.5+54388.0) * deg
	near(t, "GMST06 rad", g, 1.754174971870091203, 1e-12)
	near(t, "ERA00 rad", e, 0.4022837240028158102, 1e-12)
	i := At(time.Date(1987, 4, 10, 0, 0, 0, 0, time.UTC), 55.5)
	m := (GMST(i) - (13+10.0/60+46.3668/3600)*15) / 15 * 3600e3
	t.Logf("VALIDATION astro.time | SOFA iauGmst06 / iauEra00 vectors | GMST err %.1e rad, ERA err %.1e rad; vs Meeus 12.a (IAU 1982 formula) %.2f ms", g-1.754174971870091203, e-0.4022837240028158102, m)
}

// Meeus example 47.a: 1992-04-12 0h TD.
func TestMoonMeeus47a(t *testing.T) {
	jde := 2448724.5
	T := (jde - j2000) / 36525
	l, b, d := MoonMean(T)
	dl := near(t, "λ", l, 133.162655, 1e-6)
	db := near(t, "β", b, -3.229126, 1e-6)
	dd := near(t, "Δ", d, 368409.7, 0.1)
	// Apparent equatorial (Meeus: α 134.688470°, δ 13.768368°).
	i := Instant{JD: jde - 59.0/86400, JDE: jde, DeltaT: 59}
	m := Moon(i, nil)
	da := near(t, "α", m.RA, 134.688470, 3e-5)
	ddec := near(t, "δ", m.Dec, 13.768368, 3e-5)
	near(t, "π", m.Parallax, 0.991990, 1e-5)
	// Meeus 48.a same date: k = 0.6786.
	dk := near(t, "k", m.Illuminated, 0.6786, 5e-4)
	t.Logf("VALIDATION astro.moon | Meeus ex. 47.a/48.a (1992-04-12) | λ err %.1e°, β err %.1e°, Δ err %.2f km, α err %.2f\", δ err %.2f\", illuminated-fraction err %.4f (Meeus uses VSOP87 Sun; agreement shows the transcription; model accuracy vs. ELP is ~10\")",
		dl, db, dd, da*3600, ddec*3600, dk)
}

// Meeus example 33.a: Venus 1992-12-20 0h TD, apparent α = 21h04m41.454s,
// δ = −18°53′16.84″ (full VSOP87). Standish elements are good to ~20″
// heliocentric for Venus, so expect tens of arcseconds geocentric.
func TestVenus(t *testing.T) {
	jde := 2448976.5
	i := Instant{JD: jde - 59.0/86400, JDE: jde, DeltaT: 59}
	var v PlanetPos
	for _, p := range Planets(i, nil) {
		if p.Name == "Venus" {
			v = p
		}
	}
	wa := (21 + 4.0/60 + 41.454/3600) * 15
	wd := -(18 + 53.0/60 + 16.84/3600)
	ea := (v.RA - wa) * math.Cos(wd*deg) * 3600
	ed := (v.Dec - wd) * 3600
	t.Logf("VALIDATION astro.planets | Meeus ex. 33.a Venus vs full VSOP87 | α·cosδ err %.1f\", δ err %.1f\" (JPL states 20\" heliocentric for Venus)", ea, ed)
	if math.Hypot(ea, ed) > 120 {
		t.Errorf("Venus off by %.0f\"", math.Hypot(ea, ed))
	}
	near(t, "Venus distance AU", v.DistAU, 0.910947, 2e-4)
}

// Meeus example 23.a: θ Persei 2028-11-13.19 TD, apparent
// α = 2h46m14.390s, δ = +49°21′07.45″.
func TestStarApparent(t *testing.T) {
	s := Star{RA: (2 + 44.0/60 + 11.986/3600) * 15, Dec: 49 + 13.0/60 + 42.48/3600,
		PMRA: 0.03425 * 15 * math.Cos((49+13.0/60+42.48/3600)*deg), PMDec: -0.0895}
	jde := 2462088.69
	i := Instant{JD: jde, JDE: jde}
	a := NewApparent(i)
	ra, dec := a.Place(s)
	wa := (2 + 46.0/60 + 14.390/3600) * 15
	wd := 49 + 21.0/60 + 7.45/3600
	ea := (ra - wa) * math.Cos(wd*deg) * 3600
	ed := (dec - wd) * 3600
	t.Logf("VALIDATION astro.stars | Meeus ex. 23.a θ Per apparent place 2028 | α·cosδ err %.2f\", δ err %.2f\" (Meeus uses IAU 1976 precession; IAU 2006 differs by ~0.1\")", ea, ed)
	if math.Hypot(ea, ed) > 1.5 {
		t.Errorf("θ Per off by %.2f\"", math.Hypot(ea, ed))
	}
}

func TestTerminator(t *testing.T) {
	i := At(time.Date(2026, 6, 21, 12, 0, 0, 0, time.UTC), math.NaN())
	bands := Terminator(i)
	if len(bands) != 4 {
		t.Fatalf("%d bands", len(bands))
	}
	s := SunGeocentric(i)
	// Every vertex of the −0.833° ring must have the Sun at −0.833°
	// (except the closure along the polar parallel).
	var maxErr float64
	for _, p := range bands[0].Rings[0] {
		if math.Abs(p[1]) > 89.9 {
			continue
		}
		h := SunAltitudeAt(s, p[1], p[0])
		if e := math.Abs(h + 0.833); math.Abs(p[1]) < 66 && e > maxErr {
			maxErr = e
		}
	}
	t.Logf("VALIDATION astro.terminator | sunset line vertices re-evaluated with the altitude formula | max |h−h0| %.2g°", maxErr)
	if maxErr > 1e-6 {
		t.Errorf("terminator vertex error %.3g°", maxErr)
	}
}

// Real eclipses: total solar 2024-04-08 at Cleveland OH (NASA: totality
// 19:13:50–19:17:46 UTC), total lunar 2025-03-14 (greatest 06:58:43 UTC,
// totality 06:26–07:31 UTC).
func TestEclipses(t *testing.T) {
	cle := Observer{Lat: 41.4993, Lon: -81.6944, Elev: 200}
	in := EclipseAt(At(time.Date(2024, 4, 8, 19, 15, 45, 0, time.UTC), math.NaN()), cle)
	before := EclipseAt(At(time.Date(2024, 4, 8, 19, 12, 30, 0, time.UTC), math.NaN()), cle)
	l := EclipseAt(At(time.Date(2025, 3, 14, 6, 58, 43, 0, time.UTC), math.NaN()), cle)
	l2 := EclipseAt(At(time.Date(2025, 3, 14, 5, 30, 0, 0, time.UTC), math.NaN()), cle)
	t.Logf("VALIDATION astro.eclipse | 2024-04-08 Cleveland mid-totality: %s (obscuration %.3f); 80 s before 2nd contact: %s %.3f | 2025-03-14 06:58:43: lunar %s; 05:30: %s",
		in.SolarType, in.SolarObscured, before.SolarType, before.SolarObscured, l.LunarType, l2.LunarType)
	if in.SolarType != "total" || before.SolarType != "partial" || l.LunarType != "total" || l2.LunarType != "partial" {
		t.Error("eclipse classification wrong")
	}
}
