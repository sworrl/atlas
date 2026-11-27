// Package mag computes the Earth's main geomagnetic field using the
// NOAA/NCEI & BGS World Magnetic Model (WMM2025, epoch 2025.0–2030.0).
//
// It evaluates the degree- and order-12 spherical harmonic Gauss expansion in
// geocentric coordinates (transformed from WGS84 geodetic latitude, longitude,
// and altitude above the ellipsoid) and rotates the resulting magnetic flux
// density vector back into the local geodetic North–East–Down (NED) frame.
//
// Reference:
//   A. Chulliat et al. (2024), The US/UK World Magnetic Model for 2025–2030:
//   Technical Report, NOAA National Centers for Environmental Information,
//   doi:10.25923/c63r-9780.
package mag

import (
	"math"
	"time"
)

const (
	// Epoch is the reference epoch of the WMM2025 spherical harmonic coefficients.
	Epoch = 2025.0

	// geomagnetic reference sphere radius (m)
	reMeters = 6371200.0

	// WGS84 ellipsoid constants
	wgs84A  = 6378137.0
	wgs84F  = 1.0 / 298.257223563
	wgs84E2 = wgs84F * (2.0 - wgs84F)

	maxDeg = 12
)

// Field holds the geomagnetic field components and angles at a point on or
// above the WGS84 ellipsoid.
type Field struct {
	Epoch          float64 `json:"epoch"`
	DeclinationDeg float64 `json:"declination_deg"` // D: angle East of true North (deg)
	InclinationDeg float64 `json:"inclination_deg"` // I: dip angle downward from horizontal (deg)
	TotalFieldNT   float64 `json:"total_nt"`        // F: total intensity (nT)
	HorizontalNT   float64 `json:"horizontal_nt"`   // H: horizontal intensity (nT)
	NorthNT        float64 `json:"north_nt"`        // X: north component (nT)
	EastNT         float64 `json:"east_nt"`         // Y: east component (nT)
	VerticalNT     float64 `json:"vertical_nt"`     // Z: downward component (nT)
	GridVarDeg     float64 `json:"grid_var_deg"`    // GV: polar grid variation (deg)
	DdotDegPerYr   float64 `json:"ddot_deg_yr"`     // annual change in declination (deg/yr)
	IdotDegPerYr   float64 `json:"idot_deg_yr"`     // annual change in inclination (deg/yr)
	FdotNTPerYr    float64 `json:"fdot_nt_yr"`      // annual change in total intensity (nT/yr)
	Model          string  `json:"model"`
}

// DecimalYear converts a time.Time to a fractional Julian/Gregorian year
// suitable for WMM secular variation interpolation.
func DecimalYear(t time.Time) float64 {
	u := t.UTC()
	yr := u.Year()
	start := time.Date(yr, 1, 1, 0, 0, 0, 0, time.UTC)
	end := time.Date(yr+1, 1, 1, 0, 0, 0, 0, time.UTC)
	frac := float64(u.Sub(start)) / float64(end.Sub(start))
	return float64(yr) + frac
}

// Evaluate computes the WMM2025 geomagnetic field at geodetic latitude latDeg
// (-90..90), longitude lonDeg (-180..180), ellipsoidal height altMeters, and
// decimalYear (e.g. 2026.5).
func Evaluate(latDeg, lonDeg, altMeters, decimalYear float64) Field {
	if decimalYear < 1900 || math.IsNaN(decimalYear) {
		decimalYear = Epoch
	}
	dt := decimalYear - Epoch

	// Clamp latitude slightly away from the exact geodetic poles to avoid 1/cos(phi') singularity.
	if latDeg > 89.9999 {
		latDeg = 89.9999
	} else if latDeg < -89.9999 {
		latDeg = -89.9999
	}

	phi := latDeg * math.Pi / 180.0
	lam := lonDeg * math.Pi / 180.0
	sinPhi := math.Sin(phi)
	cosPhi := math.Cos(phi)

	// Geodetic (phi, altMeters) -> geocentric spherical (phi', r)
	rc := wgs84A / math.Sqrt(1.0-wgs84E2*sinPhi*sinPhi)
	xp := (rc + altMeters) * cosPhi
	zp := (rc*(1.0-wgs84E2) + altMeters) * sinPhi
	r := math.Hypot(xp, zp)
	phiPrime := math.Asin(zp / r)
	sinPhiP := zp / r
	cosPhiP := xp / r

	// Cosine and sine of m * lambda
	var cosM, sinM [maxDeg + 1]float64
	cosM[0], sinM[0] = 1.0, 0.0
	cosLam, sinLam := math.Cos(lam), math.Sin(lam)
	for m := 1; m <= maxDeg; m++ {
		cosM[m] = cosM[m-1]*cosLam - sinM[m-1]*sinLam
		sinM[m] = sinM[m-1]*cosLam + cosM[m-1]*sinLam
	}

	// Schmidt semi-normalized associated Legendre functions P_n^m(sin phi')
	// and derivatives dP_n^m / d(phi') with respect to geocentric latitude phi'.
	var P, dP [maxDeg + 1][maxDeg + 1]float64
	P[0][0] = 1.0
	dP[0][0] = 0.0

	// First compute Gauss-normalized P_n^m and dP_n^m, then apply Schmidt factors,
	// or compute directly using Schmidt normalization recurrence:
	for n := 1; n <= maxDeg; n++ {
		// Sectorial (m == n)
		if n == 1 {
			P[1][1] = cosPhiP
			dP[1][1] = -sinPhiP
		} else {
			f := math.Sqrt(float64(2*n-1) / float64(2*n))
			P[n][n] = f * cosPhiP * P[n-1][n-1]
			dP[n][n] = f * (cosPhiP*dP[n-1][n-1] - sinPhiP*P[n-1][n-1])
		}
		// Zonal and tesseral (m < n)
		for m := 0; m < n; m++ {
			num := float64((2*n - 1))
			den := math.Sqrt(float64(n*n - m*m))
			a := num / den
			var pPrev2, dpPrev2 float64
			var b float64
			if n-1 > m {
				b = math.Sqrt(float64((n-1)*(n-1)-m*m)) / den
				pPrev2 = P[n-2][m]
				dpPrev2 = dP[n-2][m]
			}
			P[n][m] = a*sinPhiP*P[n-1][m] - b*pPrev2
			dP[n][m] = a*(cosPhiP*P[n-1][m]+sinPhiP*dP[n-1][m]) - b*dpPrev2
		}
	}

	// Summation in geocentric spherical coordinates (X', Y', Z')
	ratio := reMeters / r
	ratioPow := ratio * ratio // (a/r)^(n+2) for n=0 is (a/r)^2

	var xpNT, ypNT, zpNT float64
	var dxpNT, dypNT, dzpNT float64

	for n := 1; n <= maxDeg; n++ {
		ratioPow *= ratio // (a/r)^(n+2)
		for m := 0; m <= n; m++ {
			c := wmmCoeffs[coeffIndex(n, m)]
			g := c.g + dt*c.dg
			h := c.h + dt*c.dh

			pnm := P[n][m]
			dpnm := dP[n][m]
			cm, sm := cosM[m], sinM[m]

			ghCos := g*cm + h*sm
			ghSin := h*cm - g*sm
			dghCos := c.dg*cm + c.dh*sm
			dghSin := c.dh*cm - c.dg*sm

			xpNT -= ratioPow * ghCos * dpnm
			zpNT -= ratioPow * float64(n+1) * ghCos * pnm

			dxpNT -= ratioPow * dghCos * dpnm
			dzpNT -= ratioPow * float64(n+1) * dghCos * pnm

			if m > 0 {
				ypNT += ratioPow * float64(m) * ghSin * pnm / cosPhiP
				dypNT += ratioPow * float64(m) * dghSin * pnm / cosPhiP
			}
		}
	}

	// Rotate (X', Y', Z') from geocentric frame to geodetic local tangent plane (X, Y, Z)
	psi := phiPrime - phi
	cosPsi, sinPsi := math.Cos(psi), math.Sin(psi)

	X := xpNT*cosPsi - zpNT*sinPsi
	Y := ypNT
	Z := xpNT*sinPsi + zpNT*cosPsi

	dX := dxpNT*cosPsi - dzpNT*sinPsi
	dY := dypNT
	dZ := dxpNT*sinPsi + dzpNT*cosPsi

	H := math.Hypot(X, Y)
	F := math.Hypot(H, Z)
	D := math.Atan2(Y, X) * 180.0 / math.Pi
	I := math.Atan2(Z, H) * 180.0 / math.Pi

	var ddot, idot, fdot float64
	if H > 1e-6 {
		ddot = ((X*dY - Y*dX) / (H * H)) * (180.0 / math.Pi)
	}
	if F > 1e-6 {
		hdot := (X*dX + Y*dY) / math.Max(H, 1e-6)
		idot = ((H*dZ - Z*hdot) / (F * F)) * (180.0 / math.Pi)
		fdot = (X*dX + Y*dY + Z*dZ) / F
	}

	gv := D
	if latDeg >= 55.0 {
		gv = D - lonDeg
	} else if latDeg <= -55.0 {
		gv = D + lonDeg
	}
	for gv > 180 {
		gv -= 360
	}
	for gv < -180 {
		gv += 360
	}

	return Field{
		Epoch:          math.Round(decimalYear*100) / 100,
		DeclinationDeg: math.Round(D*1000) / 1000,
		InclinationDeg: math.Round(I*1000) / 1000,
		TotalFieldNT:   math.Round(F*10) / 10,
		HorizontalNT:   math.Round(H*10) / 10,
		NorthNT:        math.Round(X*10) / 10,
		EastNT:         math.Round(Y*10) / 10,
		VerticalNT:     math.Round(Z*10) / 10,
		GridVarDeg:     math.Round(gv*1000) / 1000,
		DdotDegPerYr:   math.Round(ddot*1000) / 1000,
		IdotDegPerYr:   math.Round(idot*1000) / 1000,
		FdotNTPerYr:    math.Round(fdot*10) / 10,
		Model:          "WMM2025",
	}
}

type coeff struct {
	g, h, dg, dh float64
}

func coeffIndex(n, m int) int {
	return n*(n+1)/2 + m - 1
}

// WMM2025 spherical harmonic Gauss coefficients (epoch 2025.0, n = 1..12, m = 0..n).
// Units: g, h in nT; dg, dh in nT/yr.
var wmmCoeffs = [90]coeff{
	// n = 1
	{-29351.8, 0.0, 12.0, 0.0},
	{-1410.8, 4545.4, 9.7, -21.5},
	// n = 2
	{-2556.6, 0.0, -11.6, 0.0},
	{2951.1, -3133.6, -5.2, -27.7},
	{1649.3, -815.1, -8.0, -12.1},
	// n = 3
	{1361.0, 0.0, -1.3, 0.0},
	{-2404.1, -56.6, -4.2, 4.0},
	{1243.8, 237.5, 0.4, -0.3},
	{453.6, -549.5, -15.6, -4.1},
	// n = 4
	{895.0, 0.0, -1.6, 0.0},
	{799.5, 278.6, -2.4, -1.1},
	{55.7, -133.9, -6.0, 4.1},
	{-281.1, 212.0, 5.6, 1.6},
	{12.1, -375.6, -7.0, -4.4},
	// n = 5
	{-233.2, 0.0, 0.6, 0.0},
	{368.9, 45.4, 1.4, -0.5},
	{187.2, 220.2, 0.0, 2.2},
	{-138.7, -122.9, 0.6, 0.4},
	{-142.0, 43.0, 2.2, 1.7},
	{20.9, 106.1, 0.9, 1.9},
	// n = 6
	{64.4, 0.0, -0.2, 0.0},
	{63.8, -18.4, -0.4, 0.3},
	{76.9, 16.8, 0.9, -1.6},
	{-115.7, 48.8, 1.2, -0.4},
	{-40.9, -59.8, -0.9, 0.9},
	{14.9, 10.9, 0.3, 0.7},
	{-60.7, 72.7, 0.9, 0.9},
	// n = 7
	{79.5, 0.0, -0.1, 0.0},
	{-77.0, -48.9, -0.1, 0.6},
	{-8.8, -14.4, -0.1, 0.5},
	{59.3, -1.0, 0.5, -0.8},
	{15.8, 23.4, -0.1, -0.2},
	{2.5, 7.4, -0.8, -1.0},
	{-11.1, -25.1, -0.8, 0.6},
	{14.2, 2.3, 0.8, -0.2},
	// n = 8
	{23.2, 0.0, -0.1, 0.0},
	{10.8, 7.1, 0.2, -0.2},
	{-17.5, -12.6, 0.0, 0.5},
	{2.0, 11.4, 0.5, -0.4},
	{-21.7, -9.7, -0.1, 0.4},
	{16.9, 12.7, 0.3, -0.5},
	{15.0, 0.7, 0.2, -0.6},
	{-16.8, -5.2, 0.0, 0.3},
	{0.9, 3.9, 0.2, 0.2},
	// n = 9
	{4.6, 0.0, 0.0, 0.0},
	{7.8, -24.8, -0.1, -0.3},
	{3.0, 12.2, 0.1, 0.3},
	{-0.2, 8.3, 0.3, -0.3},
	{-2.5, -3.3, -0.3, 0.3},
	{-13.1, -5.2, 0.0, 0.2},
	{2.4, 7.2, 0.3, -0.1},
	{8.6, -0.6, -0.1, -0.2},
	{-8.7, 0.8, 0.1, 0.4},
	{-12.9, 10.0, -0.1, 0.1},
	// n = 10
	{-1.3, 0.0, 0.1, 0.0},
	{-6.4, 3.3, 0.0, 0.0},
	{0.2, 0.0, 0.1, -0.1},
	{2.0, 2.4, 0.1, -0.2},
	{-1.0, 5.3, 0.1, 0.1},
	{-0.6, -9.1, -0.3, -0.1},
	{-0.9, 0.4, 0.0, 0.1},
	{1.5, -4.2, -0.1, 0.0},
	{0.9, -3.8, -0.2, -0.1},
	{-2.7, 0.9, -0.1, 0.2},
	{-3.9, -9.1, 0.0, 0.0},
	// n = 11
	{2.9, 0.0, 0.0, 0.0},
	{-1.5, 0.0, 0.0, 0.0},
	{-2.5, 2.9, 0.0, 0.1},
	{2.4, -0.6, 0.0, 0.0},
	{-0.6, 0.2, 0.0, 0.1},
	{-0.1, 0.5, -0.1, 0.0},
	{-0.6, -0.3, 0.0, 0.0},
	{-0.1, -1.2, 0.0, 0.1},
	{1.1, -1.7, -0.1, 0.0},
	{-1.0, -2.9, -0.1, 0.0},
	{-0.2, -1.8, -0.1, 0.0},
	{2.6, -2.3, -0.1, 0.0},
	// n = 12
	{-2.0, 0.0, 0.0, 0.0},
	{-0.2, -1.3, 0.0, 0.0},
	{0.3, 0.7, 0.0, 0.0},
	{1.2, 1.0, 0.0, -0.1},
	{-1.3, -1.4, 0.0, 0.1},
	{0.6, 0.0, 0.0, 0.0},
	{0.6, 0.6, 0.0, 0.0},
	{0.5, -0.1, 0.0, 0.0},
	{0.0, 0.8, 0.0, 0.0},
	{-0.5, 0.1, 0.0, 0.0},
	{-0.2, -1.0, -0.1, 0.0},
	{-1.3, 0.1, 0.0, 0.0},
	{-0.7, 0.2, -0.1, -0.1},
}
