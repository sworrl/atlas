// Package orbit predicts Earth-satellite positions and passes from
// two-line element sets with SGP4/SDP4.
//
// Propagator: orbit/sgp4, a vendored copy of github.com/joshuaferrara/
// go-satellite (BSD-2-Clause; a port of satellite.js, itself a port of
// Vallado's 2006 C++ "SGP4 revisited", AIAA 2006-6753), with the epoch
// fixed to full precision and process-exiting errors removed. Output is in
// TEME; it is rotated to Earth-fixed with GMST (IAU 1982), as Vallado
// prescribes for SGP4, ignoring polar motion (< 15 m). TLE accuracy itself
// is about 1 km at epoch, growing 1–3 km/day for LEO — far larger than any
// coordinate-frame detail here.
//
// TLE parsing, checksum, and the pass finder are from SpectraNode
// internal/orbit (tle.go, predict.go), adapted to the vendored propagator
// and given a terrain horizon mask.
package orbit

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/sworrl/atlas/geomath/astro"
	"github.com/sworrl/atlas/geomath/orbit/sgp4"
	"github.com/sworrl/atlas/geomath/wgs84"
)

// TLE is a validated element set.
type TLE struct {
	Name  string    `json:"name"`
	Line1 string    `json:"line1"`
	Line2 string    `json:"line2"`
	Epoch time.Time `json:"epoch"`
}

// NORAD catalogue number.
func (t TLE) NORAD() int {
	n, _ := strconv.Atoi(strings.TrimSpace(t.Line1[2:7]))
	return n
}

func checkLine(l string) error {
	if len(l) < 69 {
		return fmt.Errorf("length %d, want 69", len(l))
	}
	sum := 0
	for _, c := range l[:68] {
		switch {
		case c >= '0' && c <= '9':
			sum += int(c - '0')
		case c == '-':
			sum++
		}
	}
	if want := int(l[68] - '0'); sum%10 != want {
		return fmt.Errorf("checksum %d, want %d", sum%10, want)
	}
	return nil
}

func epoch(l1 string) (time.Time, error) {
	yy, err := strconv.Atoi(strings.TrimSpace(l1[18:20]))
	if err != nil {
		return time.Time{}, err
	}
	day, err := strconv.ParseFloat(strings.TrimSpace(l1[20:32]), 64)
	if err != nil {
		return time.Time{}, err
	}
	year := 2000 + yy
	if yy >= 57 {
		year = 1900 + yy
	}
	return time.Date(year, 1, 1, 0, 0, 0, 0, time.UTC).Add(time.Duration((day - 1) * 86400e9)), nil
}

// ParseTLEs returns every valid element set in r (2- or 3-line), skipping
// sets that fail their checksum.
func ParseTLEs(r io.Reader) ([]TLE, error) {
	var lines []string
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 4096), 1<<20)
	for sc.Scan() {
		if l := strings.TrimRight(sc.Text(), " \r\t"); l != "" {
			lines = append(lines, l)
		}
	}
	var out []TLE
	for i := 0; i+1 < len(lines); i++ {
		l1, l2 := lines[i], lines[i+1]
		if !strings.HasPrefix(l1, "1 ") || !strings.HasPrefix(l2, "2 ") {
			continue
		}
		if checkLine(l1) != nil || checkLine(l2) != nil {
			continue
		}
		t := TLE{Line1: l1[:69], Line2: l2[:69]}
		if i > 0 && !strings.HasPrefix(lines[i-1], "2 ") && !strings.HasPrefix(lines[i-1], "1 ") {
			t.Name = strings.TrimSpace(strings.TrimPrefix(lines[i-1], "0 "))
		}
		ep, err := epoch(l1)
		if err != nil {
			continue
		}
		t.Epoch = ep
		out = append(out, t)
		i++
	}
	return out, sc.Err()
}

// Sat is an initialised propagator.
type Sat struct {
	TLE TLE
	s   sgp4.Satellite
}

// New initialises SGP4 (WGS72 constants, as the elements were fitted).
func New(t TLE) (*Sat, error) {
	s, err := sgp4.New(t.Line1, t.Line2, sgp4.GravityWGS72)
	if err != nil {
		return nil, err
	}
	return &Sat{TLE: t, s: s}, nil
}

// TEME returns position (km) and velocity (km/s) in TEME at t.
func (s *Sat) TEME(t time.Time) (pos, vel [3]float64, err error) {
	jd := float64(t.UnixNano())/86400e9 + 2440587.5
	p, v, code := sgp4.PropagateMinutes(s.s, (jd-s.s.EpochJD())*1440)
	if code != 0 || math.IsNaN(p.X) {
		return pos, vel, fmt.Errorf("sgp4 error %d (decayed or stale elements?)", code)
	}
	return [3]float64{p.X, p.Y, p.Z}, [3]float64{v.X, v.Y, v.Z}, nil
}

// gmst82 is the IAU 1982 GMST (radians) used to rotate TEME to PEF.
func gmst82(jdUT1 float64) float64 {
	tut1 := (jdUT1 - 2451545.0) / 36525
	temp := -6.2e-6*tut1*tut1*tut1 + 0.093104*tut1*tut1 + (876600.0*3600+8640184.812866)*tut1 + 67310.54841
	temp = math.Mod(temp*math.Pi/180/240, 2*math.Pi)
	if temp < 0 {
		temp += 2 * math.Pi
	}
	return temp
}

// State is a satellite's position at one instant.
type State struct {
	Time   time.Time  `json:"time"`
	Lat    float64    `json:"lat"`
	Lon    float64    `json:"lon"`
	AltKm  float64    `json:"alt_km"`
	ECEF   [3]float64 `json:"ecef_km"`
	Sunlit bool       `json:"sunlit"`
}

// ECEF returns the Earth-fixed position (km) at t.
func (s *Sat) ECEF(t time.Time) ([3]float64, error) {
	p, _, err := s.TEME(t)
	if err != nil {
		return p, err
	}
	jd := float64(t.UnixNano())/86400e9 + 2440587.5
	g := gmst82(jd)
	c, sn := math.Cos(g), math.Sin(g)
	return [3]float64{c*p[0] + sn*p[1], -sn*p[0] + c*p[1], p[2]}, nil
}

// At returns the sub-satellite point and altitude above WGS84.
func (s *Sat) At(t time.Time) (State, error) {
	e, err := s.ECEF(t)
	if err != nil {
		return State{}, err
	}
	g := wgs84.FromECEF(wgs84.ECEF{X: e[0] * 1000, Y: e[1] * 1000, Z: e[2] * 1000})
	return State{Time: t.UTC(), Lat: g.Lat, Lon: g.Lon, AltKm: g.H / 1000, ECEF: e, Sunlit: sunlit(t, e)}, nil
}

// sunlit: outside Earth's cylindrical shadow (umbra/penumbra difference
// is a few seconds at LEO), Sun direction from the NREL SPA sub-solar point.
func sunlit(t time.Time, e [3]float64) bool {
	sg := astro.SunGeocentric(astro.At(t, math.NaN()))
	la, lo := sg.SubLat*math.Pi/180, sg.SubLon*math.Pi/180
	u := [3]float64{math.Cos(la) * math.Cos(lo), math.Cos(la) * math.Sin(lo), math.Sin(la)}
	d := e[0]*u[0] + e[1]*u[1] + e[2]*u[2]
	if d > 0 {
		return true
	}
	px, py, pz := e[0]-d*u[0], e[1]-d*u[1], e[2]-d*u[2]
	return math.Sqrt(px*px+py*py+pz*pz) > 6371.0
}

// Look is the satellite seen from an observer.
type Look struct {
	Time    time.Time `json:"time"`
	AzDeg   float64   `json:"az_deg"`
	ElDeg   float64   `json:"el_deg"`
	RangeKm float64   `json:"range_km"`
	SubLat  float64   `json:"sub_lat"`
	SubLon  float64   `json:"sub_lon"`
	AltKm   float64   `json:"alt_km"`
}

// LookFrom computes geometric az/el/range from an observer (geodetic deg,
// height m above the ellipsoid).
func (s *Sat) LookFrom(t time.Time, obs wgs84.Geodetic) (Look, error) {
	st, err := s.At(t)
	if err != nil {
		return Look{}, err
	}
	enu := wgs84.ToENU(obs, wgs84.ECEF{X: st.ECEF[0] * 1000, Y: st.ECEF[1] * 1000, Z: st.ECEF[2] * 1000})
	az, el, rng := wgs84.AzElRange(enu)
	return Look{Time: t.UTC(), AzDeg: az, ElDeg: el, RangeKm: rng / 1000, SubLat: st.Lat, SubLon: st.Lon, AltKm: st.AltKm}, nil
}

// Mask is a horizon mask: the minimum elevation (deg) at an azimuth.
type Mask func(azDeg float64) float64

// FlatMask is a constant elevation mask.
func FlatMask(el float64) Mask { return func(float64) float64 { return el } }

// Pass is one visibility window above the mask.
type Pass struct {
	AOS        time.Time `json:"aos"`
	TCA        time.Time `json:"tca"`
	LOS        time.Time `json:"los"`
	MaxElDeg   float64   `json:"max_el_deg"`
	AOSAzDeg   float64   `json:"aos_az_deg"`
	LOSAzDeg   float64   `json:"los_az_deg"`
	GeomAOS    time.Time `json:"geometric_aos"` // above 0° (no terrain)
	GeomLOS    time.Time `json:"geometric_los"`
	TerrainCut float64   `json:"terrain_lost_s"` // seconds of the 0° pass hidden by terrain
}

// Passes finds windows where elevation exceeds the mask at the satellite's
// azimuth, from..from+window. Steps 20 s, bisects crossings to 1 s.
func (s *Sat) Passes(obs wgs84.Geodetic, from time.Time, window time.Duration, mask Mask) []Pass {
	if mask == nil {
		mask = FlatMask(0)
	}
	clear := func(t time.Time) (float64, float64, bool) {
		l, err := s.LookFrom(t, obs)
		if err != nil {
			return math.Inf(-1), 0, false
		}
		return l.ElDeg - mask(l.AzDeg), l.ElDeg, true
	}
	geom := func(t time.Time) float64 {
		l, err := s.LookFrom(t, obs)
		if err != nil {
			return math.Inf(-1)
		}
		return l.ElDeg
	}
	cross := func(a, b time.Time, f func(time.Time) float64, rising bool) time.Time {
		for b.Sub(a) > time.Second {
			m := a.Add(b.Sub(a) / 2)
			if (f(m) >= 0) == rising {
				b = m
			} else {
				a = m
			}
		}
		return b.Truncate(time.Second)
	}
	fm := func(t time.Time) float64 { m, _, _ := clear(t); return m }
	const step = 20 * time.Second
	end := from.Add(window)
	var out []Pass
	var cur *Pass
	prevG := geom(from)
	var gAOS time.Time
	if prevG >= 0 {
		gAOS = from
	}
	prev := fm(from)
	if prev >= 0 {
		cur = &Pass{AOS: from}
	}
	for t := from.Add(step); !t.After(end); t = t.Add(step) {
		g := geom(t)
		if g >= 0 && prevG < 0 {
			gAOS = cross(t.Add(-step), t, geom, true)
		}
		e := fm(t)
		switch {
		case cur == nil && e >= 0 && prev < 0:
			cur = &Pass{AOS: cross(t.Add(-step), t, fm, true)}
		case cur != nil && e < 0 && prev >= 0:
			cur.LOS = cross(t.Add(-step), t, fm, false)
		}
		if g < 0 && prevG >= 0 {
			gLOS := cross(t.Add(-step), t, geom, false)
			if cur != nil {
				if cur.LOS.IsZero() {
					cur.LOS = gLOS
				}
				cur.GeomAOS, cur.GeomLOS = gAOS, gLOS
				out = append(out, s.finish(*cur, obs))
				cur = nil
			}
		}
		prevG, prev = g, e
	}
	return out
}

func (s *Sat) finish(p Pass, obs wgs84.Geodetic) Pass {
	el := func(t time.Time) float64 {
		l, err := s.LookFrom(t, obs)
		if err != nil {
			return math.Inf(-1)
		}
		return l.ElDeg
	}
	a, b := p.AOS, p.LOS
	for b.Sub(a) > time.Second {
		d := time.Duration(float64(b.Sub(a)) * 0.381966)
		x1, x2 := a.Add(d), b.Add(-d)
		if el(x1) < el(x2) {
			a = x1
		} else {
			b = x2
		}
	}
	p.TCA = a.Truncate(time.Second)
	if l, err := s.LookFrom(p.TCA, obs); err == nil {
		p.MaxElDeg = math.Round(l.ElDeg*10) / 10
	}
	if l, err := s.LookFrom(p.AOS, obs); err == nil {
		p.AOSAzDeg = math.Round(l.AzDeg)
	}
	if l, err := s.LookFrom(p.LOS, obs); err == nil {
		p.LOSAzDeg = math.Round(l.AzDeg)
	}
	if !p.GeomAOS.IsZero() && !p.GeomLOS.IsZero() {
		p.TerrainCut = (p.GeomLOS.Sub(p.GeomAOS) - p.LOS.Sub(p.AOS)).Seconds()
	}
	return p
}

// Track returns sub-satellite points every step over [from, to].
func (s *Sat) Track(from, to time.Time, step time.Duration) []State {
	if step <= 0 {
		step = time.Minute
	}
	var out []State
	for t := from; !t.After(to) && len(out) < 5000; t = t.Add(step) {
		if st, err := s.At(t); err == nil {
			out = append(out, st)
		}
	}
	return out
}

// ErrNoTLE is returned when no element set is available.
var ErrNoTLE = errors.New("orbit: no TLE")
