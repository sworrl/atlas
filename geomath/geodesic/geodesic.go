// Package geodesic solves the direct and inverse geodesic problems on an
// ellipsoid of revolution and computes geodesic polygon areas.
//
// It is a Go port of the C library in GeographicLib by Charles F. F. Karney
// (geodesic.c, MIT licence, https://geographiclib.sourceforge.io), keeping
// the structure and names so it can be compared line by line. Algorithms:
// C. F. F. Karney, "Algorithms for geodesics", J. Geodesy 87, 43-55 (2013),
// doi:10.1007/s00190-012-0578-z. Series to order 6 in the third flattening;
// errors are about 15 nanometres on WGS84 (measured against GeodTest in
// geodesic_test.go).
//
// Rhumb lines (loxodromes) and the spherical great circle are provided for
// comparison in rhumb.go.
package geodesic

import (
	"math"

	"github.com/sworrl/atlas/geomath/wgs84"
)

const (
	order = 6
	nA1   = order
	nC1   = order
	nC1p  = order
	nA2   = order
	nC2   = order
	nA3   = order
	nC3   = order
	nC3x  = (nC3 * (nC3 - 1)) / 2
	nC4   = order
	nC4x  = (nC4 * (nC4 + 1)) / 2
	nC    = order + 1
	qd    = 90.0
	hd    = 180.0
	td    = 360.0
)

var (
	epsilon = math.Nextafter(1, 2) - 1
	realmin = 2.2250738585072014e-308
	tiny    = math.Sqrt(realmin)
	tol0    = epsilon
	tol1    = 200 * tol0
	tol2    = math.Sqrt(tol0)
	tolb    = tol0
	xthresh = 1000 * tol2
	degree  = math.Pi / hd
	maxit1  = 20
	maxit2  = maxit1 + 53 + 10
)

// Geodesic is an ellipsoid with precomputed series coefficients.
type Geodesic struct {
	A, F                  float64
	f1, e2, ep2, n, b, c2 float64
	etol2                 float64
	a3x                   [nA3]float64
	c3x                   [nC3x]float64
	c4x                   [nC4x]float64
}

// WGS84 is the geodesic engine for the WGS84 ellipsoid.
var WGS84 = New(wgs84.A, wgs84.F)

func sq(x float64) float64 { return x * x }

// New initialises an ellipsoid with equatorial radius a and flattening f.
func New(a, f float64) *Geodesic {
	g := &Geodesic{A: a, F: f}
	g.f1 = 1 - f
	g.e2 = f * (2 - f)
	g.ep2 = g.e2 / sq(g.f1)
	g.n = f / (2 - f)
	g.b = a * g.f1
	var t float64
	switch {
	case g.e2 == 0:
		t = 1
	case g.e2 > 0:
		t = math.Atanh(math.Sqrt(g.e2)) / math.Sqrt(math.Abs(g.e2))
	default:
		t = math.Atan(math.Sqrt(-g.e2)) / math.Sqrt(math.Abs(g.e2))
	}
	g.c2 = (sq(a) + sq(g.b)*t) / 2
	g.etol2 = 0.1 * tol2 / math.Sqrt(math.Max(0.001, math.Abs(f))*math.Min(1.0, 1-f/2)/2)
	g.a3coeff()
	g.c3coeff()
	g.c4coeff()
	return g
}

func sumx(u, v float64) (s, t float64) {
	s = u + v
	up := s - v
	vpp := s - up
	up -= u
	vpp -= v
	if s != 0 {
		t = 0 - (up + vpp)
	} else {
		t = s
	}
	return
}

func polyval(n int, p []float64, x float64) float64 {
	if n < 0 {
		return 0
	}
	y := p[0]
	for i := 1; i <= n; i++ {
		y = y*x + p[i]
	}
	return y
}

func norm2(s, c float64) (float64, float64) {
	r := math.Hypot(s, c)
	return s / r, c / r
}

func angNormalize(x float64) float64 {
	y := math.Remainder(x, td)
	if math.Abs(y) == hd {
		return math.Copysign(hd, x)
	}
	return y
}

func latFix(x float64) float64 {
	if math.Abs(x) > qd {
		return math.NaN()
	}
	return x
}

func angDiff(x, y float64) (d, e float64) {
	d, t := sumx(math.Remainder(-x, td), math.Remainder(y, td))
	d, t = sumx(math.Remainder(d, td), t)
	if d == 0 || math.Abs(d) == hd {
		if t == 0 {
			d = math.Copysign(d, y-x)
		} else {
			d = math.Copysign(d, -t)
		}
	}
	return d, t
}

func angRound(x float64) float64 {
	const z = 1.0 / 16.0
	y := math.Abs(x)
	w := z - y
	if w > 0 {
		y = z - w
	}
	return math.Copysign(y, x)
}

// remquo90 returns r = remainder(x, 90) and the low bits of the quotient.
func remquo90(x float64) (float64, int) {
	r := math.Remainder(x, qd)
	q := int(math.Round((x - r) / qd))
	return r, q
}

func sincosd(x float64) (float64, float64) {
	r, q := remquo90(x)
	return sincosq(r*degree, q, x)
}

func sincosde(x, t float64) (float64, float64) {
	r, q := remquo90(x)
	r = angRound(r + t)
	return sincosq(r*degree, q, x)
}

func sincosq(r float64, q int, x float64) (sinx, cosx float64) {
	s, c := math.Sin(r), math.Cos(r)
	switch uint(q) & 3 {
	case 0:
		sinx, cosx = s, c
	case 1:
		sinx, cosx = c, -s
	case 2:
		sinx, cosx = -s, -c
	default:
		sinx, cosx = -c, s
	}
	cosx += 0
	if sinx == 0 {
		sinx = math.Copysign(sinx, x)
	}
	return
}

func atan2d(y, x float64) float64 {
	q := 0
	if math.Abs(y) > math.Abs(x) {
		x, y = y, x
		q = 2
	}
	if math.Signbit(x) {
		x = -x
		q++
	}
	ang := math.Atan2(y, x) / degree
	switch q {
	case 1:
		ang = math.Copysign(hd, y) - ang
	case 2:
		ang = qd - ang
	case 3:
		ang = -qd + ang
	}
	return ang
}

// sinCosSeries evaluates a Clenshaw sum; c[0] unused for sine series.
func sinCosSeries(sinp bool, sinx, cosx float64, c []float64, n int) float64 {
	k := n
	if sinp {
		k++
	}
	ar := 2 * (cosx - sinx) * (cosx + sinx)
	var y0, y1 float64
	if n&1 != 0 {
		k--
		y0 = c[k]
	}
	n /= 2
	for ; n > 0; n-- {
		k--
		y1 = ar*y0 - y1 + c[k]
		k--
		y0 = ar*y1 - y0 + c[k]
	}
	if sinp {
		return 2 * sinx * cosx * y0
	}
	return cosx * (y0 - y1)
}

// Result of an inverse or direct problem.
type Result struct {
	Lat1, Lon1, Azi1 float64 // degrees
	Lat2, Lon2, Azi2 float64 // degrees; Azi2 is the forward azimuth at point 2
	S12              float64 // metres
	A12              float64 // arc length on the auxiliary sphere, degrees
	M12              float64 // reduced length m12, metres
	MM12, MM21       float64 // geodesic scales
	Area12           float64 // area between the geodesic and the equator, m²
}

// Inverse solves for the shortest geodesic between two points.
func (g *Geodesic) Inverse(lat1, lon1, lat2, lon2 float64) Result {
	r := Result{Lat1: lat1, Lon1: lon1, Lat2: lat2, Lon2: lon2}
	salp1, calp1, salp2, calp2 := g.inverseInt(lat1, lon1, lat2, lon2, &r)
	r.Azi1 = atan2d(salp1, calp1)
	r.Azi2 = atan2d(salp2, calp2)
	return r
}

func (g *Geodesic) inverseInt(lat1, lon1, lat2, lon2 float64, out *Result) (salp1, calp1, salp2, calp2 float64) {
	var s12x, m12x, M12, M21, S12, a12, sig12 float64
	var omg12, somg12, comg12 float64 = 0, 2, 0
	Ca := make([]float64, nC)

	lon12, lon12s := angDiff(lon1, lon2)
	lonsign := 1.0
	if math.Signbit(lon12) {
		lonsign = -1
	}
	lon12 *= lonsign
	lon12s *= lonsign
	lam12 := lon12 * degree
	slam12, clam12 := sincosde(lon12, lon12s)
	lon12s = (hd - lon12) - lon12s

	lat1 = angRound(latFix(lat1))
	lat2 = angRound(latFix(lat2))
	swapp := 1.0
	if math.Abs(lat1) < math.Abs(lat2) || lat2 != lat2 {
		swapp = -1
	}
	if swapp < 0 {
		lonsign *= -1
		lat1, lat2 = lat2, lat1
	}
	latsign := -1.0
	if math.Signbit(lat1) {
		latsign = 1
	}
	lat1 *= latsign
	lat2 *= latsign

	sbet1, cbet1 := sincosd(lat1)
	sbet1 *= g.f1
	sbet1, cbet1 = norm2(sbet1, cbet1)
	cbet1 = math.Max(tiny, cbet1)
	sbet2, cbet2 := sincosd(lat2)
	sbet2 *= g.f1
	sbet2, cbet2 = norm2(sbet2, cbet2)
	cbet2 = math.Max(tiny, cbet2)

	if cbet1 < -sbet1 {
		if cbet2 == cbet1 {
			sbet2 = math.Copysign(sbet1, sbet2)
		}
	} else if math.Abs(sbet2) == -sbet1 {
		cbet2 = cbet1
	}

	dn1 := math.Sqrt(1 + g.ep2*sq(sbet1))
	dn2 := math.Sqrt(1 + g.ep2*sq(sbet2))

	meridian := lat1 == -qd || slam12 == 0
	if meridian {
		calp1, salp1 = clam12, slam12
		calp2, salp2 = 1, 0
		ssig1, csig1 := sbet1, calp1*cbet1
		ssig2, csig2 := sbet2, calp2*cbet2
		sig12 = math.Atan2(math.Max(0, csig1*ssig2-ssig1*csig2)+0, csig1*csig2+ssig1*ssig2)
		var m0 float64
		s12x, m12x, m0, M12, M21 = g.lengths(g.n, sig12, ssig1, csig1, dn1, ssig2, csig2, dn2, cbet1, cbet2, Ca)
		_ = m0
		if sig12 < tol2 || m12x >= 0 {
			if sig12 < 3*tiny || (sig12 < tol0 && (s12x < 0 || m12x < 0)) {
				sig12, m12x, s12x = 0, 0, 0
			}
			m12x *= g.b
			s12x *= g.b
			a12 = sig12 / degree
		} else {
			meridian = false
		}
	}

	if !meridian && sbet1 == 0 && (g.F <= 0 || lon12s >= g.F*hd) {
		calp1, calp2, salp1, salp2 = 0, 0, 1, 1
		s12x = g.A * lam12
		sig12 = lam12 / g.f1
		omg12 = sig12
		m12x = g.b * math.Sin(sig12)
		M12 = math.Cos(sig12)
		M21 = M12
		a12 = lon12 / g.f1
	} else if !meridian {
		var dnm float64
		sig12, salp1, calp1, salp2, calp2, dnm = g.inverseStart(sbet1, cbet1, dn1, sbet2, cbet2, dn2, lam12, slam12, clam12, Ca)
		if sig12 >= 0 {
			s12x = sig12 * g.b * dnm
			m12x = sq(dnm) * g.b * math.Sin(sig12/dnm)
			M12 = math.Cos(sig12 / dnm)
			M21 = M12
			a12 = sig12 / degree
			omg12 = lam12 / (g.f1 * dnm)
		} else {
			var ssig1, csig1, ssig2, csig2, eps, domg12 float64
			salp1a, calp1a, salp1b, calp1b := tiny, 1.0, tiny, -1.0
			tripn, tripb := false, false
			for numit := 0; ; numit++ {
				var v, dv float64
				v, salp2, calp2, sig12, ssig1, csig1, ssig2, csig2, eps, domg12, dv =
					g.lambda12(sbet1, cbet1, dn1, sbet2, cbet2, dn2, salp1, calp1, slam12, clam12, numit < maxit1, Ca)
				lim := 1.0
				if tripn {
					lim = 8
				}
				if tripb || !(math.Abs(v) >= lim*tol0) || numit == maxit2 {
					break
				}
				if v > 0 && (numit > maxit1 || calp1/salp1 > calp1b/salp1b) {
					salp1b, calp1b = salp1, calp1
				} else if v < 0 && (numit > maxit1 || calp1/salp1 < calp1a/salp1a) {
					salp1a, calp1a = salp1, calp1
				}
				if numit < maxit1 && dv > 0 {
					dalp1 := -v / dv
					if math.Abs(dalp1) < math.Pi {
						sdalp1, cdalp1 := math.Sin(dalp1), math.Cos(dalp1)
						nsalp1 := salp1*cdalp1 + calp1*sdalp1
						if nsalp1 > 0 {
							calp1 = calp1*cdalp1 - salp1*sdalp1
							salp1 = nsalp1
							salp1, calp1 = norm2(salp1, calp1)
							tripn = math.Abs(v) <= 16*tol0
							continue
						}
					}
				}
				salp1 = (salp1a + salp1b) / 2
				calp1 = (calp1a + calp1b) / 2
				salp1, calp1 = norm2(salp1, calp1)
				tripn = false
				tripb = math.Abs(salp1a-salp1)+(calp1a-calp1) < tolb || math.Abs(salp1-salp1b)+(calp1-calp1b) < tolb
			}
			s12x, m12x, _, M12, M21 = g.lengths(eps, sig12, ssig1, csig1, dn1, ssig2, csig2, dn2, cbet1, cbet2, Ca)
			m12x *= g.b
			s12x *= g.b
			a12 = sig12 / degree
			sdomg12, cdomg12 := math.Sin(domg12), math.Cos(domg12)
			somg12 = slam12*cdomg12 - clam12*sdomg12
			comg12 = clam12*cdomg12 + slam12*sdomg12
		}
	}

	// Area.
	salp0 := salp1 * cbet1
	calp0 := math.Hypot(calp1, salp1*sbet1)
	if calp0 != 0 && salp0 != 0 {
		ssig1, csig1 := norm2(sbet1, calp1*cbet1)
		ssig2, csig2 := norm2(sbet2, calp2*cbet2)
		k2 := sq(calp0) * g.ep2
		eps := k2 / (2*(1+math.Sqrt(1+k2)) + k2)
		A4 := sq(g.A) * calp0 * salp0 * g.e2
		g.c4f(eps, Ca)
		B41 := sinCosSeries(false, ssig1, csig1, Ca, nC4)
		B42 := sinCosSeries(false, ssig2, csig2, Ca, nC4)
		S12 = A4 * (B42 - B41)
	}
	if !meridian && somg12 == 2 {
		somg12, comg12 = math.Sin(omg12), math.Cos(omg12)
	}
	var alp12 float64
	if !meridian && comg12 > -0.7071 && sbet2-sbet1 < 1.75 {
		domg12, dbet1, dbet2 := 1+comg12, 1+cbet1, 1+cbet2
		alp12 = 2 * math.Atan2(somg12*(sbet1*dbet2+sbet2*dbet1), domg12*(sbet1*sbet2+dbet1*dbet2))
	} else {
		salp12 := salp2*calp1 - calp2*salp1
		calp12 := calp2*calp1 + salp2*salp1
		if salp12 == 0 && calp12 < 0 {
			salp12 = tiny * calp1
			calp12 = -1
		}
		alp12 = math.Atan2(salp12, calp12)
	}
	S12 += g.c2 * alp12
	S12 *= swapp * lonsign * latsign
	S12 += 0

	if swapp < 0 {
		salp1, salp2 = salp2, salp1
		calp1, calp2 = calp2, calp1
		M12, M21 = M21, M12
	}
	salp1 *= swapp * lonsign
	calp1 *= swapp * latsign
	salp2 *= swapp * lonsign
	calp2 *= swapp * latsign

	out.S12 = 0 + s12x
	out.M12 = 0 + m12x
	out.MM12, out.MM21 = M12, M21
	out.Area12 = S12
	out.A12 = a12
	return
}

func (g *Geodesic) lengths(eps, sig12, ssig1, csig1, dn1, ssig2, csig2, dn2, cbet1, cbet2 float64, Ca []float64) (s12b, m12b, m0, M12, M21 float64) {
	Cb := make([]float64, nC)
	A1 := a1m1f(eps)
	c1f(eps, Ca)
	A2 := a2m1f(eps)
	c2f(eps, Cb)
	m0 = A1 - A2
	A2 = 1 + A2
	A1 = 1 + A1
	B1 := sinCosSeries(true, ssig2, csig2, Ca, nC1) - sinCosSeries(true, ssig1, csig1, Ca, nC1)
	s12b = A1 * (sig12 + B1)
	B2 := sinCosSeries(true, ssig2, csig2, Cb, nC2) - sinCosSeries(true, ssig1, csig1, Cb, nC2)
	J12 := m0*sig12 + (A1*B1 - A2*B2)
	m12b = dn2*(csig1*ssig2) - dn1*(ssig1*csig2) - csig1*csig2*J12
	csig12 := csig1*csig2 + ssig1*ssig2
	t := g.ep2 * (cbet1 - cbet2) * (cbet1 + cbet2) / (dn1 + dn2)
	M12 = csig12 + (t*ssig2-csig2*J12)*ssig1/dn1
	M21 = csig12 - (t*ssig1-csig1*J12)*ssig2/dn2
	return
}

func astroid(x, y float64) float64 {
	p, q := sq(x), sq(y)
	r := (p + q - 1) / 6
	if q == 0 && r <= 0 {
		return 0
	}
	S := p * q / 4
	r2 := sq(r)
	r3 := r * r2
	disc := S * (S + 2*r3)
	u := r
	if disc >= 0 {
		T3 := S + r3
		if T3 < 0 {
			T3 -= math.Sqrt(disc)
		} else {
			T3 += math.Sqrt(disc)
		}
		T := math.Cbrt(T3)
		if T != 0 {
			u += T + r2/T
		} else {
			u += T
		}
	} else {
		ang := math.Atan2(math.Sqrt(-disc), -(S + r3))
		u += 2 * r * math.Cos(ang/3)
	}
	v := math.Sqrt(sq(u) + q)
	var uv float64
	if u < 0 {
		uv = q / (v - u)
	} else {
		uv = u + v
	}
	w := (uv - q) / (2 * v)
	return uv / (math.Sqrt(uv+sq(w)) + w)
}

func (g *Geodesic) inverseStart(sbet1, cbet1, dn1, sbet2, cbet2, dn2, lam12, slam12, clam12 float64, Ca []float64) (sig12, salp1, calp1, salp2, calp2, dnm float64) {
	sig12 = -1
	sbet12 := sbet2*cbet1 - cbet2*sbet1
	cbet12 := cbet2*cbet1 + sbet2*sbet1
	sbet12a := sbet2*cbet1 + cbet2*sbet1
	shortline := cbet12 >= 0 && sbet12 < 0.5 && cbet2*lam12 < 0.5
	var somg12, comg12 float64
	if shortline {
		sbetm2 := sq(sbet1 + sbet2)
		sbetm2 /= sbetm2 + sq(cbet1+cbet2)
		dnm = math.Sqrt(1 + g.ep2*sbetm2)
		omg12 := lam12 / (g.f1 * dnm)
		somg12, comg12 = math.Sin(omg12), math.Cos(omg12)
	} else {
		somg12, comg12 = slam12, clam12
	}
	salp1 = cbet2 * somg12
	if comg12 >= 0 {
		calp1 = sbet12 + cbet2*sbet1*sq(somg12)/(1+comg12)
	} else {
		calp1 = sbet12a - cbet2*sbet1*sq(somg12)/(1-comg12)
	}
	ssig12 := math.Hypot(salp1, calp1)
	csig12 := sbet1*sbet2 + cbet1*cbet2*comg12

	if shortline && ssig12 < g.etol2 {
		salp2 = cbet1 * somg12
		var t float64
		if comg12 >= 0 {
			t = sq(somg12) / (1 + comg12)
		} else {
			t = 1 - comg12
		}
		calp2 = sbet12 - cbet1*sbet2*t
		salp2, calp2 = norm2(salp2, calp2)
		sig12 = math.Atan2(ssig12, csig12)
	} else if math.Abs(g.n) > 0.1 || csig12 >= 0 || ssig12 >= 6*math.Abs(g.n)*math.Pi*sq(cbet1) {
		// zeroth order spherical approximation is OK
	} else {
		var x, y, lamscale, betscale float64
		lam12x := math.Atan2(-slam12, -clam12)
		if g.F >= 0 {
			k2 := sq(sbet1) * g.ep2
			eps := k2 / (2*(1+math.Sqrt(1+k2)) + k2)
			lamscale = g.F * cbet1 * g.a3f(eps) * math.Pi
			betscale = lamscale * cbet1
			x = lam12x / lamscale
			y = sbet12a / betscale
		} else {
			cbet12a := cbet2*cbet1 - sbet2*sbet1
			bet12a := math.Atan2(sbet12a, cbet12a)
			_, m12b, m0, _, _ := g.lengths(g.n, math.Pi+bet12a, sbet1, -cbet1, dn1, sbet2, cbet2, dn2, cbet1, cbet2, Ca)
			x = -1 + m12b/(cbet1*cbet2*m0*math.Pi)
			if x < -0.01 {
				betscale = sbet12a / x
			} else {
				betscale = -g.F * sq(cbet1) * math.Pi
			}
			lamscale = betscale / cbet1
			y = lam12x / lamscale
		}
		if y > -tol1 && x > -1-xthresh {
			if g.F >= 0 {
				salp1 = math.Min(1, -x)
				calp1 = -math.Sqrt(1 - sq(salp1))
			} else {
				lo := -1.0
				if x > -tol1 {
					lo = 0
				}
				calp1 = math.Max(lo, x)
				salp1 = math.Sqrt(1 - sq(calp1))
			}
		} else {
			k := astroid(x, y)
			var omg12a float64
			if g.F >= 0 {
				omg12a = lamscale * (-x * k / (1 + k))
			} else {
				omg12a = lamscale * (-y * (1 + k) / k)
			}
			somg12, comg12 = math.Sin(omg12a), -math.Cos(omg12a)
			salp1 = cbet2 * somg12
			calp1 = sbet12a - cbet2*sbet1*sq(somg12)/(1-comg12)
		}
	}
	if !(salp1 <= 0) {
		salp1, calp1 = norm2(salp1, calp1)
	} else {
		salp1, calp1 = 1, 0
	}
	return
}

func (g *Geodesic) lambda12(sbet1, cbet1, dn1, sbet2, cbet2, dn2, salp1, calp1, slam120, clam120 float64, diffp bool, Ca []float64) (lam12, salp2, calp2, sig12, ssig1, csig1, ssig2, csig2, eps, domg12, dlam12 float64) {
	if sbet1 == 0 && calp1 == 0 {
		calp1 = -tiny
	}
	salp0 := salp1 * cbet1
	calp0 := math.Hypot(calp1, salp1*sbet1)
	ssig1 = sbet1
	somg1 := salp0 * sbet1
	csig1 = calp1 * cbet1
	comg1 := csig1
	ssig1, csig1 = norm2(ssig1, csig1)
	if cbet2 != cbet1 {
		salp2 = salp0 / cbet2
	} else {
		salp2 = salp1
	}
	if cbet2 != cbet1 || math.Abs(sbet2) != -sbet1 {
		var t float64
		if cbet1 < -sbet1 {
			t = (cbet2 - cbet1) * (cbet1 + cbet2)
		} else {
			t = (sbet1 - sbet2) * (sbet1 + sbet2)
		}
		calp2 = math.Sqrt(sq(calp1*cbet1)+t) / cbet2
	} else {
		calp2 = math.Abs(calp1)
	}
	ssig2 = sbet2
	somg2 := salp0 * sbet2
	csig2 = calp2 * cbet2
	comg2 := csig2
	ssig2, csig2 = norm2(ssig2, csig2)
	sig12 = math.Atan2(math.Max(0, csig1*ssig2-ssig1*csig2)+0, csig1*csig2+ssig1*ssig2)
	somg12 := math.Max(0, comg1*somg2-somg1*comg2) + 0
	comg12 := comg1*comg2 + somg1*somg2
	eta := math.Atan2(somg12*clam120-comg12*slam120, comg12*clam120+somg12*slam120)
	k2 := sq(calp0) * g.ep2
	eps = k2 / (2*(1+math.Sqrt(1+k2)) + k2)
	g.c3f(eps, Ca)
	B312 := sinCosSeries(true, ssig2, csig2, Ca, nC3-1) - sinCosSeries(true, ssig1, csig1, Ca, nC3-1)
	domg12 = -g.F * g.a3f(eps) * salp0 * (sig12 + B312)
	lam12 = eta + domg12
	if diffp {
		if calp2 == 0 {
			dlam12 = -2 * g.f1 * dn1 / sbet1
		} else {
			_, dlam12, _, _, _ = g.lengths(eps, sig12, ssig1, csig1, dn1, ssig2, csig2, dn2, cbet1, cbet2, Ca)
			dlam12 *= g.f1 / (calp2 * cbet2)
		}
	}
	return
}

func (g *Geodesic) a3f(eps float64) float64 { return polyval(nA3-1, g.a3x[:], eps) }

func (g *Geodesic) c3f(eps float64, c []float64) {
	mult := 1.0
	o := 0
	for l := 1; l < nC3; l++ {
		m := nC3 - l - 1
		mult *= eps
		c[l] = mult * polyval(m, g.c3x[o:], eps)
		o += m + 1
	}
}

func (g *Geodesic) c4f(eps float64, c []float64) {
	mult := 1.0
	o := 0
	for l := 0; l < nC4; l++ {
		m := nC4 - l - 1
		c[l] = mult * polyval(m, g.c4x[o:], eps)
		o += m + 1
		mult *= eps
	}
}

func a1m1f(eps float64) float64 {
	coeff := []float64{1, 4, 64, 0, 256}
	m := nA1 / 2
	t := polyval(m, coeff, sq(eps)) / coeff[m+1]
	return (t + eps) / (1 - eps)
}

func seriesFill(n int, coeff []float64, eps float64, c []float64) {
	eps2 := sq(eps)
	d := eps
	o := 0
	for l := 1; l <= n; l++ {
		m := (n - l) / 2
		c[l] = d * polyval(m, coeff[o:], eps2) / coeff[o+m+1]
		o += m + 2
		d *= eps
	}
}

func c1f(eps float64, c []float64) {
	seriesFill(nC1, []float64{-1, 6, -16, 32, -9, 64, -128, 2048, 9, -16, 768, 3, -5, 512, -7, 1280, -7, 2048}, eps, c)
}

func c1pf(eps float64, c []float64) {
	seriesFill(nC1p, []float64{205, -432, 768, 1536, 4005, -4736, 3840, 12288, -225, 116, 384, -7173, 2695, 7680, 3467, 7680, 38081, 61440}, eps, c)
}

func a2m1f(eps float64) float64 {
	coeff := []float64{-11, -28, -192, 0, 256}
	m := nA2 / 2
	t := polyval(m, coeff, sq(eps)) / coeff[m+1]
	return (t - eps) / (1 + eps)
}

func c2f(eps float64, c []float64) {
	seriesFill(nC2, []float64{1, 2, 16, 32, 35, 64, 384, 2048, 15, 80, 768, 7, 35, 512, 63, 1280, 77, 2048}, eps, c)
}

func (g *Geodesic) a3coeff() {
	coeff := []float64{-3, 128, -2, -3, 64, -1, -3, -1, 16, 3, -1, -2, 8, 1, -1, 2, 1, 1}
	o, k := 0, 0
	for j := nA3 - 1; j >= 0; j-- {
		m := min(nA3-j-1, j)
		g.a3x[k] = polyval(m, coeff[o:], g.n) / coeff[o+m+1]
		k++
		o += m + 2
	}
}

func (g *Geodesic) c3coeff() {
	coeff := []float64{
		3, 128, 2, 5, 128, -1, 3, 3, 64, -1, 0, 1, 8, -1, 1, 4,
		5, 256, 1, 3, 128, -3, -2, 3, 64, 1, -3, 2, 32,
		7, 512, -10, 9, 384, 5, -9, 5, 192,
		7, 512, -14, 7, 512,
		21, 2560,
	}
	o, k := 0, 0
	for l := 1; l < nC3; l++ {
		for j := nC3 - 1; j >= l; j-- {
			m := min(nC3-j-1, j)
			g.c3x[k] = polyval(m, coeff[o:], g.n) / coeff[o+m+1]
			k++
			o += m + 2
		}
	}
}

func (g *Geodesic) c4coeff() {
	coeff := []float64{
		97, 15015, 1088, 156, 45045, -224, -4784, 1573, 45045,
		-10656, 14144, -4576, -858, 45045,
		64, 624, -4576, 6864, -3003, 15015,
		100, 208, 572, 3432, -12012, 30030, 45045,
		1, 9009, -2944, 468, 135135, 5792, 1040, -1287, 135135,
		5952, -11648, 9152, -2574, 135135,
		-64, -624, 4576, -6864, 3003, 135135,
		8, 10725, 1856, -936, 225225, -8448, 4992, -1144, 225225,
		-1440, 4160, -4576, 1716, 225225,
		-136, 63063, 1024, -208, 105105, 3584, -3328, 1144, 315315,
		-128, 135135, -2560, 832, 405405,
		128, 99099,
	}
	o, k := 0, 0
	for l := 0; l < nC4; l++ {
		for j := nC4 - 1; j >= l; j-- {
			m := nC4 - j - 1
			g.c4x[k] = polyval(m, coeff[o:], g.n) / coeff[o+m+1]
			k++
			o += m + 2
		}
	}
}

// Line is a geodesic starting at a point with a given azimuth.
type Line struct {
	g                                  *Geodesic
	lat1, lon1, azi1                   float64
	salp1, calp1, salp0, calp0, dn1    float64
	ssig1, csig1, somg1, comg1, k2     float64
	A1m1, B11, stau1, ctau1, A2m1, B21 float64
	A3c, B31, A4, B41                  float64
	C1a, C1pa, C2a, C3a, C4a           [nC]float64
}

// Line starts a geodesic at (lat1, lon1) heading azi1 (degrees).
func (g *Geodesic) Line(lat1, lon1, azi1 float64) *Line {
	azi1 = angNormalize(azi1)
	salp1, calp1 := sincosd(angRound(azi1))
	return g.lineInt(lat1, lon1, azi1, salp1, calp1)
}

// InverseLine is the geodesic from point 1 to point 2 (and its length).
func (g *Geodesic) InverseLine(lat1, lon1, lat2, lon2 float64) (*Line, Result) {
	var r Result
	r.Lat1, r.Lon1, r.Lat2, r.Lon2 = lat1, lon1, lat2, lon2
	salp1, calp1, salp2, calp2 := g.inverseInt(lat1, lon1, lat2, lon2, &r)
	r.Azi1 = atan2d(salp1, calp1)
	r.Azi2 = atan2d(salp2, calp2)
	return g.lineInt(lat1, lon1, r.Azi1, salp1, calp1), r
}

func (g *Geodesic) lineInt(lat1, lon1, azi1, salp1, calp1 float64) *Line {
	l := &Line{g: g, lat1: latFix(lat1), lon1: lon1, azi1: azi1, salp1: salp1, calp1: calp1}
	sbet1, cbet1 := sincosd(angRound(l.lat1))
	sbet1 *= g.f1
	sbet1, cbet1 = norm2(sbet1, cbet1)
	cbet1 = math.Max(tiny, cbet1)
	l.dn1 = math.Sqrt(1 + g.ep2*sq(sbet1))
	l.salp0 = salp1 * cbet1
	l.calp0 = math.Hypot(calp1, salp1*sbet1)
	l.ssig1 = sbet1
	l.somg1 = l.salp0 * sbet1
	if sbet1 != 0 || calp1 != 0 {
		l.csig1 = cbet1 * calp1
	} else {
		l.csig1 = 1
	}
	l.comg1 = l.csig1
	l.ssig1, l.csig1 = norm2(l.ssig1, l.csig1)
	l.k2 = sq(l.calp0) * g.ep2
	eps := l.k2 / (2*(1+math.Sqrt(1+l.k2)) + l.k2)

	l.A1m1 = a1m1f(eps)
	c1f(eps, l.C1a[:])
	l.B11 = sinCosSeries(true, l.ssig1, l.csig1, l.C1a[:], nC1)
	s, c := math.Sin(l.B11), math.Cos(l.B11)
	l.stau1 = l.ssig1*c + l.csig1*s
	l.ctau1 = l.csig1*c - l.ssig1*s
	c1pf(eps, l.C1pa[:])
	l.A2m1 = a2m1f(eps)
	c2f(eps, l.C2a[:])
	l.B21 = sinCosSeries(true, l.ssig1, l.csig1, l.C2a[:], nC2)
	g.c3f(eps, l.C3a[:])
	l.A3c = -g.F * l.salp0 * g.a3f(eps)
	l.B31 = sinCosSeries(true, l.ssig1, l.csig1, l.C3a[:], nC3-1)
	g.c4f(eps, l.C4a[:])
	l.A4 = sq(g.A) * l.calp0 * l.salp0 * g.e2
	l.B41 = sinCosSeries(false, l.ssig1, l.csig1, l.C4a[:], nC4)
	return l
}

// Position walks s12 metres along the line. Longitude is unrolled (it can
// leave [-180, 180]) when unroll is true.
func (l *Line) Position(s12 float64, unroll bool) Result {
	return l.genPosition(false, s12, unroll)
}

// ArcPosition walks a12 degrees of auxiliary-sphere arc along the line.
func (l *Line) ArcPosition(a12 float64, unroll bool) Result {
	return l.genPosition(true, a12, unroll)
}

func (l *Line) genPosition(arcmode bool, s12a12 float64, unroll bool) Result {
	g := l.g
	var sig12, ssig12, csig12, B12, AB1 float64
	if arcmode {
		sig12 = s12a12 * degree
		ssig12, csig12 = sincosd(s12a12)
	} else {
		tau12 := s12a12 / (g.b * (1 + l.A1m1))
		s, c := math.Sin(tau12), math.Cos(tau12)
		B12 = -sinCosSeries(true, l.stau1*c+l.ctau1*s, l.ctau1*c-l.stau1*s, l.C1pa[:], nC1p)
		sig12 = tau12 - (B12 - l.B11)
		ssig12, csig12 = math.Sin(sig12), math.Cos(sig12)
		if math.Abs(g.F) > 0.01 {
			ssig2 := l.ssig1*csig12 + l.csig1*ssig12
			csig2 := l.csig1*csig12 - l.ssig1*ssig12
			B12 = sinCosSeries(true, ssig2, csig2, l.C1a[:], nC1)
			serr := (1+l.A1m1)*(sig12+(B12-l.B11)) - s12a12/g.b
			sig12 = sig12 - serr/math.Sqrt(1+l.k2*sq(ssig2))
			ssig12, csig12 = math.Sin(sig12), math.Cos(sig12)
		}
	}
	ssig2 := l.ssig1*csig12 + l.csig1*ssig12
	csig2 := l.csig1*csig12 - l.ssig1*ssig12
	dn2 := math.Sqrt(1 + l.k2*sq(ssig2))
	if arcmode || math.Abs(g.F) > 0.01 {
		B12 = sinCosSeries(true, ssig2, csig2, l.C1a[:], nC1)
	}
	AB1 = (1 + l.A1m1) * (B12 - l.B11)
	sbet2 := l.calp0 * ssig2
	cbet2 := math.Hypot(l.salp0, l.calp0*csig2)
	if cbet2 == 0 {
		cbet2, csig2 = tiny, tiny
	}
	salp2, calp2 := l.salp0, l.calp0*csig2
	var r Result
	r.Lat1, r.Lon1, r.Azi1 = l.lat1, l.lon1, l.azi1
	if arcmode {
		r.S12 = g.b * ((1+l.A1m1)*sig12 + AB1)
		r.A12 = s12a12
	} else {
		r.S12 = s12a12
		r.A12 = sig12 / degree
	}
	E := math.Copysign(1, l.salp0)
	somg2, comg2 := l.salp0*ssig2, csig2
	var omg12 float64
	if unroll {
		omg12 = E * (sig12 - (math.Atan2(ssig2, csig2) - math.Atan2(l.ssig1, l.csig1)) +
			(math.Atan2(E*somg2, comg2) - math.Atan2(E*l.somg1, l.comg1)))
	} else {
		omg12 = math.Atan2(somg2*l.comg1-comg2*l.somg1, comg2*l.comg1+somg2*l.somg1)
	}
	lam12 := omg12 + l.A3c*(sig12+(sinCosSeries(true, ssig2, csig2, l.C3a[:], nC3-1)-l.B31))
	lon12 := lam12 / degree
	if unroll {
		r.Lon2 = l.lon1 + lon12
	} else {
		r.Lon2 = angNormalize(angNormalize(l.lon1) + angNormalize(lon12))
	}
	r.Lat2 = atan2d(sbet2, g.f1*cbet2)
	r.Azi2 = atan2d(salp2, calp2)

	B22 := sinCosSeries(true, ssig2, csig2, l.C2a[:], nC2)
	AB2 := (1 + l.A2m1) * (B22 - l.B21)
	J12 := (l.A1m1-l.A2m1)*sig12 + (AB1 - AB2)
	r.M12 = g.b * ((dn2*(l.csig1*ssig2) - l.dn1*(l.ssig1*csig2)) - l.csig1*csig2*J12)
	t := l.k2 * (ssig2 - l.ssig1) * (ssig2 + l.ssig1) / (l.dn1 + dn2)
	r.MM12 = csig12 + (t*ssig2-csig2*J12)*l.ssig1/l.dn1
	r.MM21 = csig12 - (t*l.ssig1-l.csig1*J12)*ssig2/dn2

	B42 := sinCosSeries(false, ssig2, csig2, l.C4a[:], nC4)
	var salp12, calp12 float64
	if l.calp0 == 0 || l.salp0 == 0 {
		salp12 = salp2*l.calp1 - calp2*l.salp1
		calp12 = calp2*l.calp1 + salp2*l.salp1
	} else {
		if csig12 <= 0 {
			salp12 = l.calp0 * l.salp0 * (l.csig1*(1-csig12) + ssig12*l.ssig1)
		} else {
			salp12 = l.calp0 * l.salp0 * (ssig12 * (l.csig1*ssig12/(1+csig12) + l.ssig1))
		}
		calp12 = sq(l.salp0) + sq(l.calp0)*l.csig1*csig2
	}
	r.Area12 = g.c2*math.Atan2(salp12, calp12) + l.A4*(B42-l.B41)
	return r
}

// Direct solves the direct problem: start at (lat1, lon1), head azi1 for
// s12 metres.
func (g *Geodesic) Direct(lat1, lon1, azi1, s12 float64) Result {
	return g.Line(lat1, lon1, azi1).Position(s12, false)
}

// Sample returns n+1 points evenly spaced along the shortest geodesic.
func (g *Geodesic) Sample(lat1, lon1, lat2, lon2 float64, n int) ([][2]float64, Result) {
	l, r := g.InverseLine(lat1, lon1, lat2, lon2)
	pts := make([][2]float64, 0, n+1)
	for i := 0; i <= n; i++ {
		p := l.ArcPosition(r.A12*float64(i)/float64(n), true)
		pts = append(pts, [2]float64{p.Lon2, p.Lat2})
	}
	return pts, r
}

// Polygon area and perimeter (GeographicLib PolygonArea).

func transit(lon1, lon2 float64) int {
	lon12, _ := angDiff(lon1, lon2)
	lon1 = angNormalize(lon1)
	lon2 = angNormalize(lon2)
	switch {
	case lon12 > 0 && ((lon1 < 0 && lon2 >= 0) || (lon1 > 0 && lon2 == 0)):
		return 1
	case lon12 < 0 && lon1 >= 0 && lon2 < 0:
		return -1
	}
	return 0
}

type acc [2]float64

func (s *acc) add(y float64) {
	z, u := sumx(y, s[1])
	s[0], s[1] = sumx(z, s[0])
	if s[0] == 0 {
		s[0] = u
	} else {
		s[1] += u
	}
}

func (s *acc) rem(y float64) {
	s[0] = math.Remainder(s[0], y)
	s.add(0)
}

// PolygonArea returns the signed area (m², counter-clockwise positive) and
// perimeter (m) of a polygon whose vertices are joined by geodesics.
// Points are [lon, lat] in degrees; the ring need not be closed.
func (g *Geodesic) PolygonArea(ring [][2]float64) (area, perimeter float64) {
	n := len(ring)
	if n > 1 && ring[0] == ring[n-1] {
		n--
	}
	if n < 3 {
		return 0, 0
	}
	var P, A acc
	crossings := 0
	for i := 0; i < n; i++ {
		a, b := ring[i], ring[(i+1)%n]
		r := g.Inverse(a[1], a[0], b[1], b[0])
		P.add(r.S12)
		A.add(r.Area12)
		crossings += transit(a[0], b[0])
	}
	area0 := 4 * math.Pi * g.c2
	A.rem(area0)
	if crossings&1 != 0 {
		if A[0] < 0 {
			A.add(area0 / 2)
		} else {
			A.add(-area0 / 2)
		}
	}
	// A is clockwise-positive here; convert to counter-clockwise.
	area = -A[0]
	if area > area0/2 {
		area -= area0
	} else if area <= -area0/2 {
		area += area0
	}
	return 0 + area, P[0]
}

// AuthalicRadius2 is c², the square of the authalic radius.
func (g *Geodesic) AuthalicRadius2() float64 { return g.c2 }
