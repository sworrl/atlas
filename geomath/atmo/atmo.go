// Package atmo models the neutral atmosphere: the U.S. Standard
// Atmosphere 1976 profile, optical refraction near the horizon, radio
// refractivity and the effective-earth-radius k-factor (ITU-R P.453),
// ducting classes, and the Rayleigh/ozone optical constants the science
// globe's sky shader uses.
package atmo

import (
	"math"
)

// ---------- U.S. Standard Atmosphere 1976 ----------
//
// NOAA/NASA/USAF, "U.S. Standard Atmosphere, 1976" (NOAA-S/T 76-1562).
// Seven layers of constant lapse rate in geopotential altitude H up to
// 84.852 km (geometric 86 km), hydrostatic equilibrium, ideal gas with
// molecular weight 28.9644. Geometric z → geopotential H = r0·z/(r0+z),
// r0 = 6356.766 km. This model is exact by definition; differences from
// the published tables come only from rounding in the tables.

const (
	g0    = 9.80665   // m/s²
	rStar = 8.31432e3 // J/(kmol·K) as used by the 1976 standard
	m0    = 28.9644   // kg/kmol
	r0    = 6356766.0 // m, effective earth radius for geopotential
	gamma = 1.4       // ratio of specific heats
)

var layers = []struct{ H, T, L, P float64 }{ // base geopotential m, K, K/m, Pa
	{0, 288.15, -0.0065, 101325.0},
	{11000, 216.65, 0, 22632.06},
	{20000, 216.65, 0.001, 5474.889},
	{32000, 228.65, 0.0028, 868.0187},
	{47000, 270.65, 0, 110.9063},
	{51000, 270.65, -0.0028, 66.93887},
	{71000, 214.65, -0.002, 3.956420},
	{84852, 186.946, 0, 0.3733836},
}

// State is the standard atmosphere at one altitude.
type State struct {
	Z        float64 `json:"geometric_m"`
	H        float64 `json:"geopotential_m"`
	T        float64 `json:"temperature_k"`
	P        float64 `json:"pressure_pa"`
	Rho      float64 `json:"density_kg_m3"`
	SoundMS  float64 `json:"speed_of_sound_ms"`
	NumDens  float64 `json:"number_density_m3"`
	G        float64 `json:"gravity_ms2"`
	N        float64 `json:"refractivity_n_units"` // dry-air radio refractivity
	ScaleH   float64 `json:"pressure_scale_height_m"`
	Layer    int     `json:"layer"`
	Extended bool    `json:"extended,omitempty"` // above 86 km: isothermal extrapolation (not part of the 1976 tables below 1000 km in this form)
}

// StdAtm returns the 1976 standard atmosphere at geometric altitude z (m),
// valid for −5 km ≤ z ≤ 86 km; above 86 km an isothermal extrapolation is
// returned with Extended set.
func StdAtm(z float64) State {
	H := r0 * z / (r0 + z)
	i := 0
	for i+1 < len(layers) && H >= layers[i+1].H {
		i++
	}
	b := layers[i]
	var T, P float64
	const gmr = g0 * m0 / rStar // K/m
	if b.L == 0 {
		T = b.T
		P = b.P * math.Exp(-gmr*(H-b.H)/b.T)
	} else {
		T = b.T + b.L*(H-b.H)
		P = b.P * math.Pow(b.T/T, gmr/b.L)
	}
	rho := P * m0 / (rStar * T)
	s := State{Z: z, H: H, T: T, P: P, Rho: rho, Layer: i,
		SoundMS:  math.Sqrt(gamma * rStar * T / m0),
		NumDens:  P / (1.380649e-23 * T),
		G:        g0 * sq(r0/(r0+z)),
		N:        77.6 * P / 100 / T,
		Extended: z > 86000,
	}
	s.ScaleH = rStar * T / (m0 * s.G)
	return s
}

func sq(x float64) float64 { return x * x }

// Profile samples StdAtm from 0 to topM.
func Profile(topM, stepM float64) []State {
	if stepM <= 0 {
		stepM = 1000
	}
	var out []State
	for z := 0.0; z <= topM+1e-9 && len(out) < 2000; z += stepM {
		out = append(out, StdAtm(z))
	}
	return out
}

// ---------- Optical refraction near the horizon ----------

// Bennett returns the refraction R (degrees) for an APPARENT (observed)
// altitude h0 (degrees): R = cot(h0 + 7.31/(h0 + 4.4)) arcminutes,
// G. G. Bennett, J. Navigation 35 (1982) 255 — accurate to 0.07′ for
// 0°–90° at 10 °C and 1010 hPa. Scaled by (P/1010)(283/(273+T)).
func Bennett(h0, pHPa, tC float64) float64 {
	if pHPa <= 0 {
		pHPa = 1010
	}
	if h0 < -2 {
		return 0
	}
	r := 1 / math.Tan((h0+7.31/(h0+4.4))*math.Pi/180) // arcmin
	return r / 60 * (pHPa / 1010) * (283 / (273 + tC))
}

// Saemundsson returns the refraction (degrees) to ADD to a TRUE altitude h
// (degrees): R = 1.02 cot(h + 10.3/(h + 5.11)) arcminutes, Sæmundsson,
// Sky & Telescope 72 (1986) 70; consistent with Bennett to ~0.1′.
func Saemundsson(h, pHPa, tC float64) float64 {
	if pHPa <= 0 {
		pHPa = 1010
	}
	if h < -2 {
		return 0
	}
	r := 1.02 / math.Tan((h+10.3/(h+5.11))*math.Pi/180)
	return r / 60 * (pHPa / 1010) * (283 / (273 + tC))
}

// ---------- Radio refractivity: ITU-R P.453-14 ----------

// SatVapourPressure is the saturation vapour pressure over water (hPa) at
// t °C and total pressure p hPa, ITU-R P.453-14 eq. (9)-(10) with the
// enhancement factor EF.
func SatVapourPressure(tC, pHPa float64) float64 {
	ef := 1 + 1e-4*(7.2+pHPa*(0.0320+5.9e-6*tC*tC))
	return ef * 6.1121 * math.Exp((18.678-tC/234.5)*tC/(tC+257.14))
}

// Refractivity returns N = (n − 1)·10⁶ from total pressure p (hPa),
// temperature t (°C) and relative humidity rh (%), ITU-R P.453-14 eq. (6):
// N = 77.6·Pd/T + 72·e/T + 3.75·10⁵·e/T², valid for radio frequencies up
// to 100 GHz (error < 0.5 %).
func Refractivity(pHPa, tC, rh float64) (N, e float64) {
	e = rh / 100 * SatVapourPressure(tC, pHPa)
	T := tC + 273.15
	pd := pHPa - e
	return 77.6*pd/T + 72*e/T + 3.75e5*e/(T*T), e
}

// GradientFromNs is the refractivity gradient in the lowest kilometre
// (N-units/km) from the surface value, the exponential reference
// atmosphere of ITU-R P.453 / Bean & Dutton (1966):
// ΔN = −7.32·exp(0.005577·Ns).
func GradientFromNs(ns float64) float64 { return -7.32 * math.Exp(0.005577*ns) }

// KFactor is the effective-earth-radius factor for a refractivity
// gradient dN/dh (N-units/km): k = 1/(1 + a·dN/dh·10⁻⁶) with a = 6371 km,
// i.e. k = 157/(157 + dN/dh). dN/dh = −40 gives the familiar k = 4/3.
func KFactor(dNdh float64) float64 { return 1 / (1 + 6371*dNdh*1e-6) }

// Regime classifies propagation by dN/dh (ITU-R P.453 §5 / P.834):
// sub-refraction > 0, normal 0 … −79, super-refraction −79 … −157,
// ducting < −157 N/km (a ray launched horizontally bends faster than the
// earth curves and stays trapped).
func Regime(dNdh float64) string {
	switch {
	case dNdh > 0:
		return "sub-refraction (k < 1): radio horizon shorter than geometric"
	case dNdh > -79:
		return "normal refraction (standard ≈ −40 N/km, k ≈ 4/3)"
	case dNdh > -157:
		return "super-refraction (k > 2): unusually long paths"
	default:
		return "ducting (k < 0, M decreasing with height): trapped propagation, anomalous range"
	}
}

// ModifiedRefractivity is M = N + 157·h(km): ducts are layers where M
// decreases with height.
func ModifiedRefractivity(N, hKm float64) float64 { return N + 157*hKm }

// RadioHorizonKm is √(2·k·a·h) for an antenna h metres above smooth earth.
func RadioHorizonKm(hM, k float64) float64 {
	if hM <= 0 || k <= 0 {
		return 0
	}
	return math.Sqrt(2 * k * 6371 * hM / 1000)
}

// ---------- Optical constants for the sky model ----------

// AirIndex is the refractive index of standard dry air (15 °C, 101325 Pa,
// 450 ppm CO₂ neglected) at vacuum wavelength λ (nm), Peck & Reeder,
// J. Opt. Soc. Am. 62 (1972) 958.
func AirIndex(lambdaNm float64) float64 {
	s2 := sq(1000 / lambdaNm) // σ² in µm⁻²
	return 1 + (8060.51+2480990/(132.274-s2)+17455.7/(39.32957-s2))*1e-8
}

// RayleighBeta is the sea-level Rayleigh scattering coefficient (m⁻¹) at
// λ nm from first principles: β = 8π³(n²−1)²/(3·N·λ⁴)·F_K with N the
// number density at 15 °C/101325 Pa and King factor F_K = (6+3ρ)/(6−7ρ),
// depolarisation ρ = 0.0279 (Bucholtz 1995, Appl. Opt. 34, 2765).
func RayleighBeta(lambdaNm float64) float64 {
	n := AirIndex(lambdaNm)
	N := 101325 / (1.380649e-23 * 288.15)
	l := lambdaNm * 1e-9
	const rho = 0.0279
	fk := (6 + 3*rho) / (6 - 7*rho)
	return 8 * math.Pow(math.Pi, 3) * sq(n*n-1) / (3 * N * math.Pow(l, 4)) * fk
}

// Sky constants used by the shader (Hillaire 2020, "A Scalable and
// Production Ready Sky and Atmosphere Rendering Technique", EGSR; the same
// Earth defaults as Bruneton & Neyret 2008 / Bruneton 2017):
// Rayleigh scale height 8 km, Mie 1.2 km, Mie scattering 3.996e-6 m⁻¹ and
// absorption 0.444e-6 m⁻¹ at sea level with Cornette–Shanks g = 0.8;
// ozone absorption at the peak of a tent profile (25 km centre, 15 km
// half-width) of (0.650, 1.881, 0.085)e-6 m⁻¹ at 680/550/440 nm —
// Chappuis-band cross sections of Serdyuchenko et al. (2014) for a ~300 DU
// column. Rayleigh β is computed here from first principles
// (RayleighBeta), matching Bucholtz (1995) to 0.1 %; the graphics
// literature's (5.802, 13.558, 33.1)e-6 m⁻¹ is ~17 % high and is not used.
const (
	RayleighScaleHeight = 8000.0
	MieScaleHeight      = 1200.0
	MieScatterSea       = 3.996e-6
	MieAbsorbSea        = 0.444e-6
	MieG                = 0.8
	OzoneCentreM        = 25000.0
	OzoneHalfWidthM     = 15000.0
)

// OzoneAbsorption is the peak ozone absorption (m⁻¹) at 680, 550, 440 nm.
func OzoneAbsorption() [3]float64 { return [3]float64{0.650e-6, 1.881e-6, 0.085e-6} }
