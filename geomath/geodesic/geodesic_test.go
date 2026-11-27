package geodesic

import (
	"bufio"
	"compress/gzip"
	"math"
	"os"
	"strconv"
	"strings"
	"testing"
)

// GeodTest-short.dat (Karney, GeographicLib test data, 10000 geodesics,
// columns lat1 lon1 azi1 lat2 lon2 azi2 s12 a12 m12 S12), computed with
// high-precision arithmetic. doi:10.5281/zenodo.32156.
func TestGeodTest(t *testing.T) {
	f, err := os.Open("testdata/GeodTest-short.dat.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	z, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	sc := bufio.NewScanner(z)
	var n int
	var maxS, maxAz, maxDirPos, maxArea float64
	g := WGS84
	for sc.Scan() {
		fs := strings.Fields(sc.Text())
		v := make([]float64, len(fs))
		for i, s := range fs {
			v[i], _ = strconv.ParseFloat(s, 64)
		}
		lat1, lon1, azi1, lat2, lon2, azi2, s12, S12 := v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[9]
		inv := g.Inverse(lat1, lon1, lat2, lon2)
		maxS = math.Max(maxS, math.Abs(inv.S12-s12))
		// Azimuth errors are only meaningful away from antipodal/coincident cases.
		if s12 > 1 && s12 < 19e6 {
			da := math.Abs(math.Remainder(inv.Azi1-azi1, 360))
			maxAz = math.Max(maxAz, da*3600)
			_ = azi2
		}
		if e := math.Abs(d0(g, lat1, lon1, azi1, s12) - S12); e > maxArea {
			maxArea = e
		}
		d := g.Direct(lat1, lon1, azi1, s12)
		// Position error in metres (latitude and longitude scaled).
		dlat := (d.Lat2 - lat2) * 111e3
		dlon := math.Remainder(d.Lon2-lon2, 360) * 111e3 * math.Cos(lat2*math.Pi/180)
		maxDirPos = math.Max(maxDirPos, math.Hypot(dlat, dlon))
		n++
	}
	t.Logf("VALIDATION geodesic | GeodTest-short %d lines | inverse s12 max err %.3g m; azi1 max err %.3g arcsec; direct position max err %.3g m; S12 (direct) max err %.3g m²", n, maxS, maxAz, maxDirPos, maxArea)
	if n != 10000 {
		t.Errorf("read %d lines", n)
	}
	if maxS > 1e-6 || maxDirPos > 1e-6 {
		t.Errorf("geodesic errors too large: s12 %.3g m, direct %.3g m", maxS, maxDirPos)
	}
}

func TestPolygonArea(t *testing.T) {
	// GeographicLib documentation: Antarctica (approximate polygon)
	// is not shipped; use the exact case of a quarter of the northern
	// hemisphere bounded by the equator and two meridians 90° apart: area is
	// exactly (4π c²)/8.
	ring := [][2]float64{{0, 0}, {90, 0}, {0, 90}}
	a, p := WGS84.PolygonArea(ring)
	want := 4 * math.Pi * WGS84.AuthalicRadius2() / 8
	if math.Abs(a-want)/want > 1e-12 {
		t.Errorf("octant area %.6f, want %.6f", a, want)
	}
	t.Logf("VALIDATION geodesic | octant polygon area rel err %.2g; perimeter %.3f m", math.Abs(a-want)/want, p)
}

func TestRhumbAndSphere(t *testing.T) {
	// A rhumb line along a meridian equals the meridian arc; along the
	// equator it equals a·Δλ.
	r := RhumbInverse(0, 0, 0, 10)
	if math.Abs(r.Dist-6378137*10*math.Pi/180) > 1e-6 {
		t.Errorf("equatorial rhumb %.6f", r.Dist)
	}
	m := RhumbInverse(0, 0, 90, 0)
	// Quarter meridian of WGS84: 10001965.729 m.
	if math.Abs(m.Dist-10001965.729) > 0.001 {
		t.Errorf("quarter meridian %.4f m, want 10001965.729", m.Dist)
	}
	g := WGS84.Inverse(0, 0, 90, 0)
	t.Logf("VALIDATION rhumb | quarter meridian rhumb %.4f m vs geodesic %.4f m (known 10001965.729 m)", m.Dist, g.S12)
	// JFK→LHR style comparison for the explain text.
	geo := WGS84.Inverse(40.64, -73.78, 51.47, -0.46)
	rh := RhumbInverse(40.64, -73.78, 51.47, -0.46)
	sp := SphereInverse(40.64, -73.78, 51.47, -0.46)
	t.Logf("JFK-LHR: geodesic %.1f km, rhumb %.1f km, sphere %.1f km", geo.S12/1e3, rh.Dist/1e3, sp.Dist/1e3)
	if !(rh.Dist > geo.S12) {
		t.Error("rhumb must be longer than geodesic")
	}
}

func d0(g *Geodesic, lat1, lon1, azi1, s12 float64) float64 {
	return g.Direct(lat1, lon1, azi1, s12).Area12
}
