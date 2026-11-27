package rf

import (
	"math"

	"github.com/sworrl/atlas/geomath/geodesic"
	"github.com/sworrl/atlas/geomath/wgs84"
)

// Station-centred geometry (from SpectraNode internal/rfpath/sky.go):
// the skyline a satellite must clear, terrain radials, viewsheds.
//
// Heights are "apparent": the effective-earth drop d²/(2·k·R) is taken off
// a point d km out, so straight rays from the antenna compare by angle
// alone (the parabolic approximation, error < 0.1 % of the drop for
// d < 300 km). R is the WGS84 normal-section radius in each azimuth.

// ApparentElDeg is the elevation angle from an eye at eyeAMSL to a point
// hAMSL high, dKm away, over effective earth e.
func ApparentElDeg(dKm, hAMSL, eyeAMSL float64, e Earth) float64 {
	return math.Atan2(hAMSL-eyeAMSL-e.DropM(dKm), dKm*1000) * 180 / math.Pi
}

// Horizon is the terrain elevation angle seen from a point at a fixed
// azimuth resolution, with the distance to the masking ridge.
type Horizon struct {
	StepDeg  float64   `json:"step_deg"`
	ElDeg    []float64 `json:"el_deg"`
	DistKm   []float64 `json:"dist_km"`
	RidgeLat []float64 `json:"ridge_lat"`
	RidgeLon []float64 `json:"ridge_lon"`
	K        float64   `json:"k"`
	Partial  bool      `json:"partial"` // some radial ran out of DEM
}

// At interpolates the mask at a fractional azimuth.
func (h *Horizon) At(az float64) (elDeg, distKm float64) {
	n := len(h.ElDeg)
	if n == 0 {
		return -90, 0
	}
	x := math.Mod(math.Mod(az, 360)+360, 360) / h.StepDeg
	i := int(math.Floor(x)) % n
	j := (i + 1) % n
	f := x - math.Floor(x)
	el := h.ElDeg[i]*(1-f) + h.ElDeg[j]*f
	if f < 0.5 {
		return el, h.DistKm[i]
	}
	return el, h.DistKm[j]
}

// TerrainHorizon marches out to maxKm along each azimuth (stepDeg apart)
// with geometric distance growth 4 % per step from 100 m. k is the
// refraction factor (4/3 radio; ≈ 1.15 for visible light, refraction
// coefficient 0.13).
func TerrainHorizon(dem Elevator, at Point, eyeAMSL, maxKm, stepDeg, k float64) Horizon {
	if stepDeg <= 0 {
		stepDeg = 1
	}
	n := int(math.Round(360 / stepDeg))
	hz := Horizon{StepDeg: 360 / float64(n), ElDeg: make([]float64, n), DistKm: make([]float64, n),
		RidgeLat: make([]float64, n), RidgeLon: make([]float64, n), K: k}
	for a := 0; a < n; a++ {
		az := float64(a) * hz.StepDeg
		e := Earth{K: k, R: wgs84.RadiusInAzimuth(at.Lat, az)}
		l := geodesic.WGS84.Line(at.Lat, at.Lon, az)
		hz.ElDeg[a] = -90
		for d := 0.1; d <= maxKm; d *= 1.04 {
			q := l.Position(d*1000, false)
			g, ok := dem.Elevation(q.Lat2, q.Lon2)
			if !ok {
				hz.Partial = true
				break
			}
			if ang := ApparentElDeg(d, g, eyeAMSL, e); ang > hz.ElDeg[a] {
				hz.ElDeg[a], hz.DistKm[a], hz.RidgeLat[a], hz.RidgeLon[a] = ang, d, q.Lat2, q.Lon2
			}
		}
	}
	return hz
}

// SkyEdge is a satellite ray against the ridge forming the skyline.
type SkyEdge struct {
	RidgeElDeg  float64 `json:"ridge_el_deg"`
	RidgeKm     float64 `json:"ridge_km"`
	Clear       bool    `json:"clear"`
	ClearanceM  float64 `json:"clearance_m"` // ray height above the ridge top at the ridge
	ZoneM       float64 `json:"zone_m"`      // first Fresnel radius at the ridge, √(λ·d)
	Zones       float64 `json:"zones"`
	V           float64 `json:"v"`
	LossDB      float64 `json:"loss_db"`
	SixtyPctMet bool    `json:"sixty_pct_ok"`
}

// Sky works out the knife edge for a satellite at elDeg with the ridge at
// ridgeElDeg, ridgeKm away (far end at infinity: zone radius √(λ·d),
// v = −h·√(2/(λ·d))).
func Sky(elDeg, ridgeElDeg, ridgeKm, freqHz float64) SkyEdge {
	e := SkyEdge{RidgeElDeg: ridgeElDeg, RidgeKm: ridgeKm, Clear: elDeg > ridgeElDeg}
	if ridgeKm <= 0 {
		e.Clear, e.Zones, e.V, e.SixtyPctMet = true, 1e9, -1e9, true // finite for JSON
		return e
	}
	lambda := C / freqHz
	d := ridgeKm * 1000
	e.ClearanceM = d * (math.Tan(elDeg*math.Pi/180) - math.Tan(ridgeElDeg*math.Pi/180))
	e.ZoneM = math.Sqrt(lambda * d)
	e.Zones = e.ClearanceM / e.ZoneM
	e.V = -e.ClearanceM * math.Sqrt(2/(lambda*d))
	e.LossDB = KnifeEdgeLoss(e.V)
	e.SixtyPctMet = e.Zones >= 0.6
	return e
}

// Radial is the terrain along one bearing: ground and running mask.
type Radial struct {
	BearingDeg float64
	DistKm     []float64
	GroundM    []float64
	MaskDeg    []float64 // highest apparent elevation of ground up to here
	MaskAt     []float64 // distance of that masking point
	EndKm      float64
	Partial    bool
	Earth      Earth
}

// RadialStep: 30 m to 3.75 km, then growing 0.8 %/step, at most 500 m.
func RadialStep(d float64) float64 { return math.Min(0.5, math.Max(0.03, d*0.008)) }

// TerrainRadial walks out along a bearing to maxKm on the geodesic.
func TerrainRadial(dem Elevator, at Point, eyeAMSL, bearing, maxKm, k float64) Radial {
	e := Earth{K: k, R: wgs84.RadiusInAzimuth(at.Lat, bearing)}
	r := Radial{BearingDeg: bearing, Earth: e}
	l := geodesic.WGS84.Line(at.Lat, at.Lon, bearing)
	mask, maskAt := math.Inf(-1), 0.0
	for d := 0.03; d <= maxKm; d += RadialStep(d) {
		q := l.Position(d*1000, false)
		g, ok := dem.Elevation(q.Lat2, q.Lon2)
		if !ok {
			r.Partial = true
			break
		}
		if a := ApparentElDeg(d, g, eyeAMSL, e); a > mask {
			mask, maskAt = a, d
		}
		r.DistKm = append(r.DistKm, d)
		r.GroundM = append(r.GroundM, g)
		r.MaskDeg = append(r.MaskDeg, mask)
		r.MaskAt = append(r.MaskAt, maskAt)
		r.EndKm = d
	}
	return r
}

// index of the last sample at or before d.
func (r Radial) idx(dKm float64) int {
	lo, hi := 0, len(r.DistKm)-1
	if hi < 0 || dKm < r.DistKm[0] {
		return -1
	}
	for lo < hi {
		m := (lo + hi + 1) / 2
		if r.DistKm[m] <= dKm {
			lo = m
		} else {
			hi = m - 1
		}
	}
	return lo
}

// Target evaluates a target hAGL above the ground dKm along the radial:
// visible?, its single-edge (dominant ridge) diffraction v and J(v).
func (r Radial) Target(dKm, hAGL, eyeAMSL, freqHz float64) (ok, visible bool, groundM, v, loss float64) {
	i := r.idx(dKm)
	if i < 0 || dKm > r.EndKm+RadialStep(dKm) {
		return false, false, 0, 0, 0
	}
	groundM = r.GroundM[i]
	tgt := groundM + hAGL
	elT := ApparentElDeg(dKm, tgt, eyeAMSL, r.Earth)
	// The mask must be from ground strictly before the target.
	mask, at := math.Inf(-1), 0.0
	if i > 0 {
		mask, at = r.MaskDeg[i-1], r.MaskAt[i-1]
	}
	visible = elT > mask
	if at <= 0 || at >= dKm {
		return true, visible, groundM, math.Inf(-1), 0
	}
	// Height of the ridge above the eye→target line, at the ridge.
	d1, d2 := at*1000, (dKm-at)*1000
	h := d1 * (math.Tan(mask*math.Pi/180) - math.Tan(elT*math.Pi/180))
	lambda := C / freqHz
	v = h * math.Sqrt(2*(d1+d2)/(lambda*d1*d2))
	return true, visible, groundM, v, KnifeEdgeLoss(v)
}
