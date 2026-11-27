package atmo

import (
	"math"
	"testing"
)

// U.S. Standard Atmosphere 1976, tabulated values (geometric altitude):
// T (K), P (Pa), ρ (kg/m³) — NOAA-S/T 76-1562 Table I.
var std76 = []struct{ z, T, P, rho float64 }{
	{0, 288.150, 101325, 1.2250},
	{1000, 281.651, 89874.6, 1.11164},
	{5000, 255.676, 54048.3, 0.736429},
	{10000, 223.252, 26499.9, 0.413510},
	{20000, 216.650, 5529.31, 0.0889097},
	{32000, 228.490, 889.06, 0.0135551},
	{50000, 270.650, 79.779, 0.00102687},
	{80000, 198.639, 1.0524, 1.8458e-5},
}

func TestStdAtm1976(t *testing.T) {
	var mT, mP, mR float64
	for _, r := range std76 {
		s := StdAtm(r.z)
		eT := math.Abs(s.T - r.T)
		eP := math.Abs(s.P-r.P) / r.P
		eR := math.Abs(s.Rho-r.rho) / r.rho
		mT, mP, mR = math.Max(mT, eT), math.Max(mP, eP), math.Max(mR, eR)
		if eT > 0.002 || eP > 1e-4 || eR > 2e-5 { // tables print 4–6 significant figures
			t.Errorf("z=%.0f: T %.3f P %.5g ρ %.6g; table %.3f %.6g %.6g", r.z, s.T, s.P, s.Rho, r.T, r.P, r.rho)
		}
	}
	t.Logf("VALIDATION atmo.std76 | US Standard Atmosphere 1976 table, 8 altitudes 0–80 km | max |ΔT| %.3g K, max rel ΔP %.2g, max rel Δρ %.2g", mT, mP, mR)
}

func TestRefraction(t *testing.T) {
	// Meeus ex. 16.a: apparent altitude 0.5° → R = 28.754′ (Bennett).
	r := Bennett(0.5, 1010, 10) * 60
	if math.Abs(r-28.754) > 0.01 {
		t.Errorf("Bennett(0.5°) = %.3f′", r)
	}
	// Round trip: Sæmundsson(true) should invert Bennett(apparent).
	var m float64
	for h0 := 0.0; h0 <= 90; h0 += 0.5 {
		h := h0 - Bennett(h0, 1010, 10)
		m = math.Max(m, math.Abs(h+Saemundsson(h, 1010, 10)-h0)*60)
	}
	t.Logf("VALIDATION atmo.refraction | Meeus ex. 16.a Bennett(0.5°) %.3f′ (book 28.754′); Bennett↔Sæmundsson inversion max mismatch %.3f′ over 0–90°", r, m)
	if m > 0.2 {
		t.Errorf("inversion mismatch %.3f′", m)
	}
}

func TestRadio(t *testing.T) {
	// Dry air at 0 °C, 1013.25 hPa: N = 77.6·P/T = 287.85.
	n, _ := Refractivity(1013.25, 0, 0)
	if math.Abs(n-287.85) > 0.05 {
		t.Errorf("dry N %.2f", n)
	}
	k := KFactor(GradientFromNs(301))
	t.Logf("VALIDATION atmo.radio | ITU-R P.453: dry N at 0 °C %.2f (77.6·P/T = 287.85); Ns 301 → dN/dh %.1f N/km → k %.4f (textbook 4/3)", n, GradientFromNs(301), k)
	if math.Abs(k-4.0/3) > 0.01 {
		t.Errorf("k for Ns 301 = %.4f", k)
	}
}

// Bucholtz (1995, Appl. Opt. 34, 2765) Table 2: Rayleigh volume
// scattering coefficient at 288.15 K, 1013.25 hPa, λ = 550 nm:
// 1.1495e-2 km⁻¹. The constants common in graphics (Bruneton 2008,
// Hillaire 2020: 5.802/13.558/33.1e-6 m⁻¹) are ~16–18 % higher; atlas uses
// the physically derived values.
func TestRayleigh(t *testing.T) {
	b := RayleighBeta(550)
	e := (b - 1.1495e-5) / 1.1495e-5
	t.Logf("VALIDATION atmo.rayleigh | first-principles β(550 nm) %.4e m⁻¹ vs Bucholtz 1995 1.1495e-5 | rel err %.2f%% (graphics constant 13.558e-6 is %+.0f%% high)", b, e*100, (13.558e-6/b-1)*100)
	if math.Abs(e) > 0.01 {
		t.Errorf("Rayleigh β(550) %.4e", b)
	}
}
