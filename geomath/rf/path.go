// Package rf predicts radio paths over real terrain on the WGS84
// ellipsoid: geodesic terrain profiles, effective-earth (k-factor)
// curvature using the ellipsoid's normal-section radius, first Fresnel
// zone clearance, ITU-R P.526 knife-edge diffraction (Deygout and
// Bullington constructions), the Longley–Rice ITM (itm.go), horizon masks
// and viewsheds.
//
// Origin: SpectraNode internal/rfpath (rfpath.go, sky.go, itm.go) and
// internal/reach (Bullington), same author. Changes for geomath: geodesic
// sampling on WGS84 instead of a 6371 km sphere; the earth radius is the
// normal-section radius of curvature along the path azimuth (Euler);
// k is a parameter (default 4/3) instead of a constant; the elevation
// interface has no context.
//
// Heights: the DEM supplies orthometric heights (NAVD88 for USGS 3DEP).
// Line-of-sight geometry uses orthometric heights over the curved earth;
// the geoid's change over a path (< 1 m per 100 km here) is below the DEM
// error and is ignored, as in ITU-R P.1812.
package rf

import (
	"errors"
	"math"

	"github.com/sworrl/atlas/geomath/geodesic"
	"github.com/sworrl/atlas/geomath/wgs84"
)

// C is the speed of light, m/s.
const C = 299792458.0

// Elevator returns ground height (m, orthometric) and whether the DEM has
// data there.
type Elevator interface {
	Elevation(lat, lon float64) (float64, bool)
}

// ErrNoData is returned when a profile crosses terrain the DEM lacks.
// Real data only: a gap is reported, never filled.
var ErrNoData = errors.New("rf: no elevation data along the path")

// Point is a geographic position, degrees.
type Point struct{ Lat, Lon float64 }

// Earth is the effective earth for ray geometry.
type Earth struct {
	K float64 // effective-radius factor (4/3 standard radio, ≈1.15 optical)
	R float64 // true radius of curvature along the path, metres
}

// StdEarth is k = 4/3 on the IUGG mean radius (for path-free formulas).
var StdEarth = Earth{K: 4.0 / 3, R: wgs84.R1}

func (e Earth) eff() float64 {
	k := e.K
	if k == 0 {
		k = 4.0 / 3
	}
	r := e.R
	if r == 0 {
		r = wgs84.R1
	}
	return k * r
}

// BulgeM is the apparent rise of the earth (m) d1, d2 km from the ends.
func (e Earth) BulgeM(d1Km, d2Km float64) float64 { return d1Km * d2Km * 1e6 / (2 * e.eff()) }

// DropM is how far the effective earth falls below a level line d km out.
func (e Earth) DropM(dKm float64) float64 { return dKm * dKm * 1e6 / (2 * e.eff()) }

// RadioHorizonKm is √(2·k·R·h) for an antenna h m above smooth ground.
func (e Earth) RadioHorizonKm(hM float64) float64 {
	if hM <= 0 {
		return 0
	}
	return math.Sqrt(2*e.eff()*hM) / 1000
}

// Profile is terrain sampled at equal steps along a geodesic from A
// (index 0) to B.
type Profile struct {
	DistKm []float64 `json:"dist_km"`
	ElevM  []float64 `json:"elev_m"`
	Lat    []float64 `json:"lat"`
	Lon    []float64 `json:"lon"`
	AzDeg  float64   `json:"azimuth_deg"` // forward azimuth at A
	RadM   float64   `json:"earth_radius_m"`
}

// PathProfile samples the ground every stepKm along the WGS84 geodesic
// (2 ≤ points ≤ maxPts). It fails with ErrNoData if any sample is missing.
func PathProfile(dem Elevator, a, b Point, stepKm float64, maxPts int) (Profile, error) {
	l, inv := geodesic.WGS84.InverseLine(a.Lat, a.Lon, b.Lat, b.Lon)
	total := inv.S12 / 1000
	if stepKm <= 0 {
		stepKm = 0.03
	}
	if maxPts < 3 {
		maxPts = 3
	}
	n := int(math.Ceil(total/stepKm)) + 1
	n = max(3, min(n, maxPts))
	mid := l.Position(inv.S12/2, false)
	p := Profile{DistKm: make([]float64, n), ElevM: make([]float64, n), Lat: make([]float64, n), Lon: make([]float64, n),
		AzDeg: inv.Azi1, RadM: wgs84.RadiusInAzimuth(mid.Lat2, mid.Azi2)}
	for i := 0; i < n; i++ {
		d := total * float64(i) / float64(n-1)
		q := l.Position(d*1000, false)
		e, ok := dem.Elevation(q.Lat2, q.Lon2)
		if !ok {
			return p, ErrNoData
		}
		p.DistKm[i], p.ElevM[i], p.Lat[i], p.Lon[i] = d, e, q.Lat2, q.Lon2
	}
	return p, nil
}

// Earth returns the effective earth for this profile with factor k.
func (p Profile) Earth(k float64) Earth { return Earth{K: k, R: p.RadM} }

// FSPL is free-space path loss in dB: 20·log10(4πd/λ).
func FSPL(freqHz, distKm float64) float64 {
	return 20*math.Log10(distKm*1000) + 20*math.Log10(freqHz) - 147.55
}

// KnifeEdgeLoss is ITU-R P.526-15 eq. (31), J(v) = 6.9 + 20·log10(√((v−0.1)²+1) + v − 0.1)
// dB, valid for v > −0.78 (0 below).
func KnifeEdgeLoss(v float64) float64 {
	if v <= -0.78 {
		return 0
	}
	return 6.9 + 20*math.Log10(math.Sqrt((v-0.1)*(v-0.1)+1)+v-0.1)
}

// FresnelRadiusM is the n=1 Fresnel zone radius d1, d2 metres from the
// ends: √(λ·d1·d2/(d1+d2)).
func FresnelRadiusM(freqHz, d1, d2 float64) float64 {
	if d1 <= 0 || d2 <= 0 {
		return 0
	}
	return math.Sqrt(C / freqHz * d1 * d2 / (d1 + d2))
}

// Result describes one terrain path (transmitter at index 0).
type Result struct {
	DistKm         float64 `json:"dist_km"`
	FSPLdB         float64 `json:"fspl_db"`
	DeygoutDB      float64 `json:"deygout_db"`
	DeygoutEdges   int     `json:"deygout_edges"`
	BullingtonV    float64 `json:"bullington_v"`
	BullingtonDB   float64 `json:"bullington_db"`
	MinClearance   float64 `json:"min_fresnel_clearance"` // (LOS − obstacle)/F1; <0 blocked, <0.6 partly obstructed
	WorstAtKm      float64 `json:"worst_at_km"`
	ObstructionPct float64 `json:"obstruction_pct"` // share of the first-zone diameter intruded at the worst point
	TxAMSLm        float64 `json:"tx_amsl_m"`
	RxAMSLm        float64 `json:"rx_amsl_m"`
	LineOfSight    bool    `json:"line_of_sight"`
	SixtyPctClear  bool    `json:"sixty_pct_clear"`
	FresnelMidM    float64 `json:"fresnel_radius_mid_m"`
	K              float64 `json:"k"`
	EarthRadiusM   float64 `json:"earth_radius_m"`
}

// Analyse computes Fresnel clearance, Deygout and Bullington diffraction
// for heights txAMSL (at A) and rxAMSL (at B), frequency f, factor k.
func Analyse(p Profile, txAMSL, rxAMSL, freqHz, k float64) Result {
	n := len(p.DistKm)
	D := p.DistKm[n-1]
	lambda := C / freqHz
	e := p.Earth(k)
	r := Result{DistKm: D, FSPLdB: FSPL(freqHz, D), TxAMSLm: txAMSL, RxAMSLm: rxAMSL, MinClearance: math.Inf(1), K: e.K, EarthRadiusM: e.R}
	r.FresnelMidM = math.Sqrt(lambda * D * 1000 / 4)
	h := make([]float64, n)
	for i := range p.DistKm {
		h[i] = p.ElevM[i] + e.BulgeM(p.DistKm[i], D-p.DistKm[i])
	}
	for i := 1; i < n-1; i++ {
		d1, d2 := p.DistKm[i]*1000, (D-p.DistKm[i])*1000
		los := txAMSL + (rxAMSL-txAMSL)*d1/(D*1000)
		f1 := math.Sqrt(lambda * d1 * d2 / (d1 + d2))
		if c := (los - h[i]) / f1; c < r.MinClearance {
			r.MinClearance, r.WorstAtKm = c, p.DistKm[i]
		}
	}
	r.LineOfSight = r.MinClearance > 0
	r.SixtyPctClear = r.MinClearance >= 0.6
	// Obstacle top above (LOS − F1), as a share of the zone diameter 2·F1.
	r.ObstructionPct = math.Max(0, math.Min(100, (1-r.MinClearance)/2*100))
	r.DeygoutDB, r.DeygoutEdges = deygout(p.DistKm, h, 0, n-1, txAMSL, rxAMSL, lambda, 1, -0.78)
	r.BullingtonV, r.BullingtonDB = bullington(p.DistKm, h, txAMSL, rxAMSL, lambda)
	return r
}

const edgeGuardKm = 0.25

// deygout: ITU-R P.526 §4.5.2, main edge plus one level of secondary
// edges (SpectraNode's calibration: two levels over-stacked loss on long
// WV paths — 10–90 % spread 28.9 dB vs 21.9 dB against a 24-station FM
// survey).
func deygout(d, h []float64, i, j int, ha, hb, lambda float64, depth int, vmin float64) (float64, int) {
	if j-i < 2 {
		return 0, 0
	}
	best, bv := -1, math.Inf(-1)
	L := (d[j] - d[i]) * 1000
	for k := i + 1; k < j; k++ {
		if d[k] < edgeGuardKm || d[len(d)-1]-d[k] < edgeGuardKm {
			continue
		}
		d1, d2 := (d[k]-d[i])*1000, (d[j]-d[k])*1000
		los := ha + (hb-ha)*d1/L
		v := (h[k] - los) * math.Sqrt(2*L/(lambda*d1*d2))
		if v > bv {
			best, bv = k, v
		}
	}
	if best < 0 || bv <= vmin {
		return 0, 0
	}
	loss, edges := KnifeEdgeLoss(bv), 1
	if depth > 0 {
		l1, e1 := deygout(d, h, i, best, ha, h[best], lambda, depth-1, 0)
		l2, e2 := deygout(d, h, best, j, h[best], hb, lambda, depth-1, 0)
		loss, edges = loss+l1+l2, edges+e1+e2
	}
	return loss, edges
}

// bullington is the equivalent single knife edge of ITU-R P.526-15
// §4.5.1 (without the smooth-earth term), from SpectraNode internal/reach.
// h already includes the earth bulge. Returns (v, J(v)).
func bullington(dKm, h []float64, aAMSL, bAMSL, lambda float64) (float64, float64) {
	n := len(dKm)
	if n < 3 {
		return math.Inf(-1), 0
	}
	d := dKm[n-1] * 1000
	dist := func(i int) float64 { return dKm[i] * 1000 }
	sLos := (bAMSL - aAMSL) / d
	sA := math.Inf(-1)
	for i := 1; i < n-1; i++ {
		sA = math.Max(sA, (h[i]-aAMSL)/dist(i))
	}
	var v float64
	if sA < sLos {
		vMax := math.Inf(-1)
		for i := 1; i < n-1; i++ {
			di := dist(i)
			dj := d - di
			hh := h[i] - (aAMSL*dj+bAMSL*di)/d
			vMax = math.Max(vMax, hh*math.Sqrt(2*d/(lambda*di*dj)))
		}
		v = vMax
	} else {
		sB := math.Inf(-1)
		for i := 1; i < n-1; i++ {
			sB = math.Max(sB, (h[i]-bAMSL)/(d-dist(i)))
		}
		sum := math.Max(sA+sB, 1e-9)
		db := math.Min(math.Max((bAMSL-aAMSL+sB*d)/sum, 1), d-1)
		hh := aAMSL + sA*db - (aAMSL*(d-db)+bAMSL*db)/d
		v = hh * math.Sqrt(2*d/(lambda*db*(d-db)))
	}
	return v, KnifeEdgeLoss(v)
}

// BullingtonRaw exposes the construction for explicit distance/height
// arrays (metres; heights already including bulge).
func BullingtonRaw(distM, hM []float64, aAMSL, bAMSL, lambda float64) (float64, float64) {
	dk := make([]float64, len(distM))
	for i := range distM {
		dk[i] = distM[i] / 1000
	}
	return bullington(dk, hM, aAMSL, bAMSL, lambda)
}

// ProfilePoint is one drawable sample (also for the 3D Fresnel view).
type ProfilePoint struct {
	DistKm  float64 `json:"d"`
	Lat     float64 `json:"lat"`
	Lon     float64 `json:"lon"`
	GroundM float64 `json:"g"`   // DEM, m
	BulgeM  float64 `json:"b"`   // effective-earth bulge; drawn terrain = g + b
	LOSM    float64 `json:"los"` // straight antenna-to-antenna line, m (flat-earth frame)
	F1M     float64 `json:"f1"`  // first Fresnel radius
	// LOSAMSL is the ray's true height above the local ground datum at
	// this point once the bulge is removed: los − b (for drawing over a
	// true-curvature globe).
	LOSAMSL float64 `json:"los_amsl"`
}

// Points is the profile in drawable form.
func Points(p Profile, aAMSL, bAMSL, freqHz, k float64) []ProfilePoint {
	n := len(p.DistKm)
	if n == 0 {
		return nil
	}
	e := p.Earth(k)
	D := p.DistKm[n-1]
	out := make([]ProfilePoint, n)
	for i, d := range p.DistKm {
		los := aAMSL
		if D > 0 {
			los += (bAMSL - aAMSL) * d / D
		}
		b := e.BulgeM(d, D-d)
		pp := ProfilePoint{DistKm: d, GroundM: p.ElevM[i], BulgeM: b, LOSM: los, LOSAMSL: los - b,
			F1M: FresnelRadiusM(freqHz, d*1000, (D-d)*1000)}
		if len(p.Lat) == n {
			pp.Lat, pp.Lon = p.Lat[i], p.Lon[i]
		}
		out[i] = pp
	}
	return out
}
