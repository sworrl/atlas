package astro

import (
	"bufio"
	"compress/gzip"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
)

// Star catalogue: the Yale Bright Star Catalogue, 5th revised ed.
// (Hoffleit & Warren 1991, CDS V/50; public domain), 9110 objects to
// V ≈ 6.5. Positions are J2000/FK5 with proper motions; parallax and
// radial velocity are ignored for the apparent place (both < 1" for these
// stars over centuries except a handful of near neighbours).
//
// Apparent place = proper motion from J2000.0 → annual aberration (Earth
// velocity from the VSOP87 series) → IAU 2006 precession → IAU 1980
// nutation. Neglected: light deflection (< 0.01" away from the Sun),
// diurnal aberration (≤ 0.3"), frame bias (23 mas). Accuracy ≈ 1" for
// the catalogue positions themselves (FK5).

// Star is one catalogue entry.
type Star struct {
	HR    int     `json:"hr"`
	Name  string  `json:"name,omitempty"`
	RA    float64 `json:"ra"`  // J2000, degrees
	Dec   float64 `json:"dec"` // J2000, degrees
	PMRA  float64 `json:"-"`   // μα·cosδ, arcsec/yr
	PMDec float64 `json:"-"`   // arcsec/yr
	Vmag  float64 `json:"v"`
	BV    float64 `json:"bv"`
	Sp    string  `json:"sp,omitempty"`
}

// LoadBSC5 reads CDS V/50 "catalog" (optionally gzip-compressed).
func LoadBSC5(path string) ([]Star, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var r io.Reader = f
	if strings.HasSuffix(path, ".gz") {
		z, err := gzip.NewReader(f)
		if err != nil {
			return nil, err
		}
		r = z
	}
	sc := bufio.NewScanner(r)
	var out []Star
	num := func(l string, a, b int) (float64, bool) {
		if len(l) < b {
			return 0, false
		}
		s := strings.TrimSpace(l[a-1 : b])
		if s == "" {
			return 0, false
		}
		v, err := strconv.ParseFloat(strings.TrimPrefix(s, "+"), 64)
		return v, err == nil
	}
	for sc.Scan() {
		l := sc.Text()
		rah, ok := num(l, 76, 77)
		if !ok {
			continue // novae / non-stellar entries without J2000 position
		}
		ram, _ := num(l, 78, 79)
		ras, _ := num(l, 80, 83)
		ded, _ := num(l, 85, 86)
		dem, _ := num(l, 87, 88)
		des, _ := num(l, 89, 90)
		v, ok := num(l, 103, 107)
		if !ok {
			continue
		}
		hr, _ := num(l, 1, 4)
		bv, _ := num(l, 110, 114)
		pa, _ := num(l, 149, 154)
		pd, _ := num(l, 155, 160)
		dec := ded + dem/60 + des/3600
		if l[83] == '-' {
			dec = -dec
		}
		s := Star{HR: int(hr), RA: (rah + ram/60 + ras/3600) * 15, Dec: dec, PMRA: pa, PMDec: pd, Vmag: v, BV: bv}
		if len(l) >= 14 {
			s.Name = strings.Join(strings.Fields(l[4:14]), " ")
		}
		if len(l) >= 147 {
			s.Sp = strings.TrimSpace(l[127:147])
		}
		out = append(out, s)
	}
	return out, sc.Err()
}

// ApparentStars holds the per-instant transform so many stars are cheap.
type ApparentStars struct {
	years float64
	pn    Mat
	v     Vec // Earth's barycentric velocity / c, J2000 equatorial
	gast  float64
}

// NewApparent prepares the transformation for instant i.
func NewApparent(i Instant) *ApparentStars {
	T := i.T()
	// Earth heliocentric velocity from SPA's VSOP87 (mean ecliptic of
	// date ≈ J2000 to 1e-4 rad for the velocity direction; fine for a
	// 20" effect), central difference over ±0.05 d.
	pos := func(jde float64) Vec {
		L, B, R := EarthHeliocentric((jde - j2000) / 365250)
		return FromSpherical(L, B, R)
	}
	dv := pos(i.JDE + 0.05).Sub(pos(i.JDE - 0.05)).Scale(1 / 0.1) // AU/day
	const cAUperDay = 173.1446326846693
	v := EclipticToEquatorial(dv.Scale(1/cAUperDay), MeanObliquity(T))
	return &ApparentStars{years: (i.JDE - j2000) / 365.25, pn: PN(T), v: v, gast: GAST(i)}
}

// Place returns apparent RA/Dec of date (degrees).
func (a *ApparentStars) Place(s Star) (ra, dec float64) {
	cd := math.Cos(s.Dec * deg)
	r := s.RA + s.PMRA*a.years/3600/math.Max(cd, 1e-9)
	d := s.Dec + s.PMDec*a.years/3600
	u := FromSpherical(r, d, 1)
	u = u.Add(a.v)
	u = a.pn.Mul(u.Scale(1 / u.Norm()))
	ra, dec, _ = u.Spherical()
	return
}

// Horizontal gives az/el (refracted with standard conditions).
func (a *ApparentStars) Horizontal(ra, dec float64, o Observer) (az, el float64) {
	ha := norm180(a.gast + o.Lon - ra)
	az, el = Horizontal(ha, dec, o.Lat)
	return az, el + RefractionSaemundsson(el, o.p(), o.Temp)
}

// GAST of the prepared instant, degrees.
func (a *ApparentStars) GAST() float64 { return a.gast }

// BVtoRGB approximates a star's colour from B−V (Ballesteros 2012
// temperature formula → blackbody sRGB), for display only.
func BVtoRGB(bv float64) [3]uint8 {
	bv = math.Max(-0.4, math.Min(2.0, bv))
	t := 4600 * (1/(0.92*bv+1.7) + 1/(0.92*bv+0.62))
	// Tanner Helland's blackbody fit.
	k := t / 100
	var r, g, b float64
	if k <= 66 {
		r = 255
		g = 99.4708025861*math.Log(k) - 161.1195681661
	} else {
		r = 329.698727446 * math.Pow(k-60, -0.1332047592)
		g = 288.1221695283 * math.Pow(k-60, -0.0755148492)
	}
	switch {
	case k >= 66:
		b = 255
	case k <= 19:
		b = 0
	default:
		b = 138.5177312231*math.Log(k-10) - 305.0447927307
	}
	c := func(x float64) uint8 { return uint8(math.Max(0, math.Min(255, x))) }
	return [3]uint8{c(r), c(g), c(b)}
}
