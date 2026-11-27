package astro

import "math"

// Vec is a 3-vector.
type Vec [3]float64

// Mat is a 3×3 rotation matrix (row-major).
type Mat [3][3]float64

func (m Mat) Mul(v Vec) Vec {
	return Vec{
		m[0][0]*v[0] + m[0][1]*v[1] + m[0][2]*v[2],
		m[1][0]*v[0] + m[1][1]*v[1] + m[1][2]*v[2],
		m[2][0]*v[0] + m[2][1]*v[1] + m[2][2]*v[2],
	}
}

func (m Mat) MulM(n Mat) Mat {
	var r Mat
	for i := 0; i < 3; i++ {
		for j := 0; j < 3; j++ {
			r[i][j] = m[i][0]*n[0][j] + m[i][1]*n[1][j] + m[i][2]*n[2][j]
		}
	}
	return r
}

func (m Mat) T() Mat {
	var r Mat
	for i := 0; i < 3; i++ {
		for j := 0; j < 3; j++ {
			r[i][j] = m[j][i]
		}
	}
	return r
}

// R1, R2, R3 rotate the coordinate axes by angle a (radians) about x, y, z.
func R1(a float64) Mat {
	s, c := math.Sincos(a)
	return Mat{{1, 0, 0}, {0, c, s}, {0, -s, c}}
}
func R2(a float64) Mat {
	s, c := math.Sincos(a)
	return Mat{{c, 0, -s}, {0, 1, 0}, {s, 0, c}}
}
func R3(a float64) Mat {
	s, c := math.Sincos(a)
	return Mat{{c, s, 0}, {-s, c, 0}, {0, 0, 1}}
}

func (v Vec) Norm() float64       { return math.Sqrt(v[0]*v[0] + v[1]*v[1] + v[2]*v[2]) }
func (v Vec) Sub(u Vec) Vec       { return Vec{v[0] - u[0], v[1] - u[1], v[2] - u[2]} }
func (v Vec) Add(u Vec) Vec       { return Vec{v[0] + u[0], v[1] + u[1], v[2] + u[2]} }
func (v Vec) Scale(k float64) Vec { return Vec{v[0] * k, v[1] * k, v[2] * k} }
func (v Vec) Dot(u Vec) float64   { return v[0]*u[0] + v[1]*u[1] + v[2]*u[2] }

// Spherical returns (longitude-like angle, latitude-like angle) in degrees
// and the length.
func (v Vec) Spherical() (lon, lat, r float64) {
	r = v.Norm()
	lon = norm360(math.Atan2(v[1], v[0]) / deg)
	lat = math.Asin(v[2]/r) / deg
	return
}

// FromSpherical builds a vector from angles in degrees.
func FromSpherical(lon, lat, r float64) Vec {
	sl, cl := math.Sincos(lon * deg)
	sb, cb := math.Sincos(lat * deg)
	return Vec{r * cb * cl, r * cb * sl, r * sb}
}

// fundamental arguments of the IAU 1980 nutation (degrees), as in SPA.
func nutArgs(T float64) [5]float64 {
	return [5]float64{
		297.85036 + 445267.111480*T - 0.0019142*T*T + T*T*T/189474,
		357.52772 + 35999.050340*T - 0.0001603*T*T - T*T*T/300000,
		134.96298 + 477198.867398*T + 0.0086972*T*T + T*T*T/56250,
		93.27191 + 483202.017538*T - 0.0036825*T*T + T*T*T/327270,
		125.04452 - 1934.136261*T + 0.0020708*T*T + T*T*T/450000,
	}
}

// Nutation returns Δψ (nutation in longitude) and Δε (in obliquity), in
// degrees, from the 63-term IAU 1980 series (Seidelmann 1982) tabulated
// in SPA. Compared with IAU 2000A it lacks the free-core-nutation and
// planetary terms and the 2000 corrections, differences up to ~0.05".
func Nutation(T float64) (dpsi, deps float64) {
	x := nutArgs(T)
	var sp, se float64
	for i, y := range spaNutY {
		arg := (y[0]*x[0] + y[1]*x[1] + y[2]*x[2] + y[3]*x[3] + y[4]*x[4]) * deg
		c := spaNutABCD[i]
		sp += (c[0] + c[1]*T) * math.Sin(arg)
		se += (c[2] + c[3]*T) * math.Cos(arg)
	}
	return sp / 36000000, se / 36000000
}

// MeanObliquity is the IAU 2006 mean obliquity of the ecliptic, degrees.
func MeanObliquity(T float64) float64 {
	return (84381.406 + T*(-46.836769+T*(-0.0001831+T*(0.00200340+T*(-0.000000576+T*-0.0000000434))))) / 3600
}

// Precession returns the IAU 2006 precession matrix from the J2000 mean
// equator and equinox (GCRS, ignoring the 23 mas frame bias) to the mean
// equator and equinox of date: P = R3(−z_A)·R2(θ_A)·R3(−ζ_A), with the
// angles of Capitaine et al. (2003) eq. 40 (IERS Conventions 2010 §5.6.4).
func Precession(T float64) Mat {
	zeta := (2.650545 + T*(2306.083227+T*(0.2988499+T*(0.01801828+T*(-0.000005971+T*-0.0000003173))))) * arcsec
	z := (-2.650545 + T*(2306.077181+T*(1.0927348+T*(0.01826837+T*(-0.000028596+T*-0.0000002904))))) * arcsec
	theta := (T * (2004.191903 + T*(-0.4294934+T*(-0.04182264+T*(-0.000007089+T*-0.0000001274))))) * arcsec
	return R3(-z).MulM(R2(theta)).MulM(R3(-zeta))
}

// NutationMatrix rotates mean-of-date to true-of-date coordinates.
func NutationMatrix(T float64) Mat {
	eps := MeanObliquity(T) * deg
	dpsi, deps := Nutation(T)
	return R1(-(eps + deps*deg)).MulM(R3(-dpsi * deg)).MulM(R1(eps))
}

// PN is the combined J2000 → true equator and equinox of date matrix.
func PN(T float64) Mat { return NutationMatrix(T).MulM(Precession(T)) }

// ERA is the Earth Rotation Angle (IERS 2010 eq. 5.15), degrees.
func ERA(jdUT1 float64) float64 {
	du := jdUT1 - j2000
	f := math.Mod(jdUT1, 1)
	return norm360(360 * (0.7790572732640 + 0.00273781191135448*du + f))
}

// GMST is Greenwich mean sidereal time (IAU 2006, IERS 2010 eq. 5.32),
// degrees.
func GMST(i Instant) float64 {
	T := i.T()
	poly := 0.014506 + T*(4612.156534+T*(1.3915817+T*(-0.00000044+T*(-0.000029956+T*-0.0000000368))))
	return norm360(ERA(i.JD) + poly/3600)
}

// GAST is Greenwich apparent sidereal time: GMST + equation of the
// equinoxes Δψ·cos ε (the complementary terms, < 3 mas, are omitted).
func GAST(i Instant) float64 {
	T := i.T()
	dpsi, deps := Nutation(T)
	eps := MeanObliquity(T) + deps
	return norm360(GMST(i) + dpsi*math.Cos(eps*deg))
}

// EclipticToEquatorial rotates ecliptic coordinates (obliquity eps deg) to
// equatorial.
func EclipticToEquatorial(v Vec, eps float64) Vec { return R1(-eps * deg).Mul(v) }

// Horizontal converts an apparent topocentric hour angle / declination to
// azimuth (from north, clockwise) and elevation, degrees.
func Horizontal(haDeg, decDeg, latDeg float64) (az, el float64) {
	sh, ch := math.Sincos(haDeg * deg)
	sd, cd := math.Sincos(decDeg * deg)
	sl, cl := math.Sincos(latDeg * deg)
	el = math.Asin(sl*sd+cl*cd*ch) / deg
	az = norm360(math.Atan2(-sh*cd, cl*sd-sl*cd*ch) / deg)
	return
}
