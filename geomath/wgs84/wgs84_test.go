package wgs84

import (
	"math"
	"math/rand"
	"testing"
)

func TestRoundTrip(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	var maxErr float64
	for i := 0; i < 100000; i++ {
		g := Geodetic{r.Float64()*180 - 90, r.Float64()*360 - 180, r.Float64()*2e7 - 1e4}
		b := FromECEF(ToECEF(g))
		e := ToECEF(g)
		f := ToECEF(b)
		maxErr = math.Max(maxErr, math.Sqrt((e.X-f.X)*(e.X-f.X)+(e.Y-f.Y)*(e.Y-f.Y)+(e.Z-f.Z)*(e.Z-f.Z)))
	}
	t.Logf("VALIDATION wgs84 | geodetic->ECEF->geodetic round trip, 1e5 random points h -10 km..20000 km | max position err %.3g m", maxErr)
	if maxErr > 1e-6 {
		t.Fatalf("round trip error %.3g m", maxErr)
	}
}

func TestKnown(t *testing.T) {
	// Pole and equator.
	p := ToECEF(Geodetic{90, 0, 0})
	if math.Abs(p.Z-B) > 1e-6 {
		t.Errorf("pole Z %.6f want %.6f", p.Z, B)
	}
	if g := NormalGravity(0, 0); math.Abs(g-9.7803253359) > 1e-9 {
		t.Errorf("equatorial gravity %.10f", g)
	}
	if g := NormalGravity(90, 0); math.Abs(g-9.8321849379) > 1e-9 {
		t.Errorf("polar gravity %.10f (NGA 9.8321849379)", g)
	}
	az, el, _ := AzElRange(ToENU(Geodetic{0, 0, 0}, ToECEF(Geodetic{0, 0, 1000})))
	if math.Abs(el-90) > 1e-9 {
		t.Errorf("zenith el %.6f az %.1f", el, az)
	}
}
