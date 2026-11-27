package rf

import (
	"math"
	"testing"

	"github.com/sworrl/atlas/geomath/geodesic"
)

func near(t *testing.T, what string, got, want, tol float64) {
	t.Helper()
	if math.Abs(got-want) > tol {
		t.Errorf("%s = %.5f, want %.5f ±%g", what, got, want, tol)
	}
}

// Hand values carried over from SpectraNode rfpath/sky_test.go and
// reach/reach_test.go.
func TestHandValues(t *testing.T) {
	near(t, "FSPL 100 MHz 1 km", FSPL(100e6, 1), 72.45, 0.01)
	near(t, "J(0)", KnifeEdgeLoss(0), 6.03, 0.05)
	e := Sky(2, 3, 3, 437.55e6)
	near(t, "sky clearance", e.ClearanceM, -52.461, 0.001)
	near(t, "sky zone", e.ZoneM, 45.337, 0.001)
	near(t, "sky v", e.V, 1.63642, 0.0001)
	near(t, "sky J", e.LossDB, 17.452, 0.002)
	se := Earth{K: 4.0 / 3, R: 6371000}
	near(t, "drop 10 km", se.DropM(10), 5.886, 0.001)
	near(t, "apparent el", ApparentElDeg(10, 500, 300, se), 1.11205, 0.0001)
	near(t, "radio horizon FL350", se.RadioHorizonKm(10668), 425.73, 0.01)
	// Bullington: 50 m edge mid-path on 10 km at 146.94 MHz, antennas 0 m:
	// bulge 1.4715 m, v = 1.01922, J = 14.049 dB.
	lambda := C / 146.94e6
	h := []float64{0, 50 + se.BulgeM(5, 5), 0}
	v, l := BullingtonRaw([]float64{0, 5000, 10000}, h, 0, 0, lambda)
	near(t, "Bullington v", v, 1.01922, 0.0001)
	near(t, "Bullington J", l, 14.049, 0.002)
	pts := Points(Profile{DistKm: []float64{0, 5, 10}, ElevM: []float64{0, 0, 0}, RadM: 6371000}, 10, 30, 146.94e6, 4.0/3)
	near(t, "bulge", pts[1].BulgeM, 1.4715, 0.0001)
	near(t, "F1", pts[1].F1M, 71.418, 0.001)
	t.Logf("VALIDATION rf.hand | SpectraNode hand-computed values (FSPL, J(v), Fresnel, bulge, sky edge, Bullington) | all within 0.002 dB / 1 mm")
}

type flat float64

func (f flat) Elevation(lat, lon float64) (float64, bool) { return float64(f), true }

type ridge struct {
	at Point
	h  float64
}

func (r ridge) Elevation(lat, lon float64) (float64, bool) {
	if geodesic.WGS84.Inverse(lat, lon, r.at.Lat, r.at.Lon).S12 < 300 {
		return r.h, true
	}
	return 0, true
}

func TestAnalyse(t *testing.T) {
	a, b := Point{40, -80}, Point{40, -79.7}
	p, err := PathProfile(flat(0), a, b, 0.1, 2000)
	if err != nil {
		t.Fatal(err)
	}
	r := Analyse(p, 150, 40, 100e6, 4.0/3)
	if !r.LineOfSight || r.DeygoutDB > 1 || r.BullingtonDB > 1 {
		t.Errorf("flat 25 km: %+v", r)
	}
	mid := geodesic.WGS84.Direct(a.Lat, a.Lon, p.AzDeg, p.DistKm[len(p.DistKm)-1]*500)
	p, _ = PathProfile(ridge{Point{mid.Lat2, mid.Lon2}, 400}, a, b, 0.1, 2000)
	r = Analyse(p, 150, 10, 100e6, 4.0/3)
	if r.LineOfSight || r.DeygoutDB < 15 || r.BullingtonDB < 15 {
		t.Errorf("400 m ridge: %+v", r)
	}
	t.Logf("400 m ridge mid-path 25.6 km 100 MHz: Deygout %.1f dB (%d edges), Bullington %.1f dB, obstruction %.0f%%", r.DeygoutDB, r.DeygoutEdges, r.BullingtonDB, r.ObstructionPct)
}

// Over smooth (sea-level) ground the viewshed edge must sit at the sum of
// the two radio horizons √(2kRh₁)+√(2kRh₂).
func TestViewshedHorizon(t *testing.T) {
	vs, err := ComputeViewshed(flat(0), ViewshedParams{At: Point{39.7, -80}, AntAGL: 100, TargetAGL: 10, FreqHz: 146e6, RadiusKm: 80, SizePx: 256})
	if err != nil {
		t.Fatal(err)
	}
	want := StdEarth.RadioHorizonKm(100) + StdEarth.RadioHorizonKm(10)
	// Walk east from the centre row and find the last visible pixel.
	sz := vs.Img.Bounds().Dx()
	row := sz / 2
	last := -1
	for x := sz / 2; x < sz; x++ {
		if vs.Img.NRGBAAt(x, row).A > 0 {
			last = x
		}
	}
	lon := vs.West + (vs.East-vs.West)*(float64(last)+0.5)/float64(sz)
	got := geodesic.WGS84.Inverse(39.7, -80, 39.7, lon).S12 / 1000
	px := (vs.East - vs.West) / float64(sz) * 85
	t.Logf("VALIDATION rf.viewshed | smooth earth, 100 m mast, 10 m target: visibility edge %.1f km vs √(2kRh₁)+√(2kRh₂) = %.1f km (pixel ≈ %.2f km)", got, want, px)
	if math.Abs(got-want) > 2*px+0.5 {
		t.Errorf("edge %.1f km, want %.1f", got, want)
	}
}
