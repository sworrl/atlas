package geoid

import (
	"math"
	"os"
	"testing"
)

// Reference undulations from GeographicLib's GeoidEval 2.5.2 (online
// service, 2026-10-25): EGM2008 evaluated on the 1' grid with cubic
// interpolation (≈ full-model accuracy), EGM96 on the 5' grid.
var refs = []struct{ lat, lon, egm2008, egm96 float64 }{
	{16.77583, -3.00944, 28.7881, 28.7068}, // Timbuktu (GeoidEval man-page example: EGM96 28.7068)
	{-33.86880, 151.20930, 22.3574, 22.4655},
	{27.98810, 86.92500, -28.4939, -28.7408}, // Everest
	{0, 0, 17.2260, 17.1630},
	{-75, 120, -38.3311, -35.8737},
	{64.1, -21.9, 66.4858, 66.4051},
	{-5, 105, 13.6710, 13.2249},
	{48.8566, 2.3522, 44.6134, 44.5265},
	{35.36, 138.73, 42.2707, 41.2849}, // Fuji
}

func dir() string {
	if d := os.Getenv("GEOID_DIR"); d != "" {
		return d
	}
	return "/srv/atlas/bulk/sci/geoids"
}

func TestAgainstGeoidEval(t *testing.T) {
	for _, m := range []struct {
		file, name string
		ref        func(int) float64
	}{
		{"egm2008-2_5.pgm", "EGM2008 2.5'", func(i int) float64 { return refs[i].egm2008 }},
		{"egm96-5.pgm", "EGM96 5'", func(i int) float64 { return refs[i].egm96 }},
	} {
		g, err := Open(dir()+"/"+m.file, m.name)
		if err != nil {
			t.Skip("geoid grid not present:", err)
		}
		var maxC, maxL float64
		for i, r := range refs {
			c, _ := g.Undulation(r.lat, r.lon, true)
			l, _ := g.Undulation(r.lat, r.lon, false)
			maxC = math.Max(maxC, math.Abs(c-m.ref(i)))
			maxL = math.Max(maxL, math.Abs(l-m.ref(i)))
		}
		t.Logf("VALIDATION geoid | %s vs GeographicLib GeoidEval, %d points | bicubic max err %.4f m, bilinear max err %.4f m (file's stated max cubic err %.3f m)", m.name, len(refs), maxC, maxL, g.MaxCubicErr)
		if maxC > 0.15 {
			t.Errorf("%s: max error %.3f m", m.name, maxC)
		}
		g.Close()
	}
}
