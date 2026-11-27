package orbit

import (
	"bufio"
	"math"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/sworrl/atlas/geomath/orbit/sgp4"
	"github.com/sworrl/atlas/geomath/wgs84"
)

// Vallado, Crawford, Hujsak & Kelso, "Revisiting Spacetrack Report #3"
// (AIAA 2006-6753): SGP4-VER.TLE and the reference ephemerides
// tcppver.out (TEME km, km/s), as distributed with python-sgp4.
func TestValladoVerification(t *testing.T) {
	tf, err := os.Open("testdata/SGP4-VER.TLE")
	if err != nil {
		t.Fatal(err)
	}
	defer tf.Close()
	sats := map[string]sgp4.Satellite{}
	sc := bufio.NewScanner(tf)
	var l1 string
	for sc.Scan() {
		l := sc.Text()
		if strings.HasPrefix(l, "1 ") {
			l1 = l
		} else if strings.HasPrefix(l, "2 ") && l1 != "" {
			s, err := sgp4.New(l1[:69], l[:69], sgp4.GravityWGS72)
			if err == nil {
				sats[strings.TrimSpace(l1[2:7])] = s
			}
			l1 = ""
		}
	}
	of, err := os.Open("testdata/tcppver.out")
	if err != nil {
		t.Fatal(err)
	}
	defer of.Close()
	sc = bufio.NewScanner(of)
	var cur *sgp4.Satellite
	var n, bad int
	var maxPos, maxVel float64
	worst := ""
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) == 2 && f[1] == "xx" {
			if s, ok := sats[f[0]]; ok {
				cur = &s
			} else {
				cur = nil
			}
			continue
		}
		if cur == nil || len(f) < 7 {
			continue
		}
		v := make([]float64, 7)
		for i := range v {
			v[i], _ = strconv.ParseFloat(f[i], 64)
		}
		p, vel, code := sgp4.PropagateMinutes(*cur, v[0])
		if code != 0 {
			bad++
			continue
		}
		dp := math.Sqrt(sq(p.X-v[1]) + sq(p.Y-v[2]) + sq(p.Z-v[3]))
		dv := math.Sqrt(sq(vel.X-v[4]) + sq(vel.Y-v[5]) + sq(vel.Z-v[6]))
		if dp > maxPos {
			maxPos, worst = dp, f[0]+" t="+f[0]
			worst = strings.Join(f[:1], "") + " @ " + strings.TrimSpace(f[0])
		}
		maxVel = math.Max(maxVel, dv)
		n++
	}
	t.Logf("VALIDATION orbit.sgp4 | Vallado AIAA 2006-6753 verification set (%d sats, %d epochs; %d flagged by the propagator) | max position err %.3g km, max velocity err %.3g km/s", len(sats), n, bad, maxPos, maxVel)
	if maxPos > 0.01 {
		t.Errorf("SGP4 position error %.3g km (%s)", maxPos, worst)
	}
}

func sq(x float64) float64 { return x * x }

const issTLE = `ISS (ZARYA)
1 25544U 98067A   26294.95113894  .00010428  00000-0  19720-3 0  9990
2 25544  51.6330  32.7943 0006789 293.2617  66.7657 15.48983994591404`

func TestPassesWithMask(t *testing.T) {
	ts, _ := ParseTLEs(strings.NewReader(issTLE))
	if len(ts) != 1 || ts[0].Name != "ISS (ZARYA)" {
		t.Fatalf("parse: %+v", ts)
	}
	s, err := New(ts[0])
	if err != nil {
		t.Fatal(err)
	}
	st, _ := s.At(ts[0].Epoch)
	if st.AltKm < 370 || st.AltKm > 440 {
		t.Errorf("ISS altitude %.1f", st.AltKm)
	}
	obs := wgs84.Geodetic{Lat: 40.0150, Lon: -105.2705, H: 1655}
	flat := s.Passes(obs, ts[0].Epoch, 24*time.Hour, FlatMask(0))
	masked := s.Passes(obs, ts[0].Epoch, 24*time.Hour, FlatMask(5))
	if len(flat) < 3 || len(masked) > len(flat) {
		t.Fatalf("passes: %d flat, %d masked", len(flat), len(masked))
	}
	for _, p := range masked {
		if p.TerrainCut <= 0 {
			t.Errorf("a 5° mask must shorten every pass: %+v", p)
		}
	}
	t.Logf("ISS over home, 24 h: %d passes above 0°, %d above a 5° mask", len(flat), len(masked))
}
