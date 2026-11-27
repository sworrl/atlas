// Package geoid evaluates geoid undulation N (height of the geoid above
// the WGS84 ellipsoid) from GeographicLib's PGM grids of the NGA Earth
// Gravitational Models: EGM2008 (Pavlis et al. 2012, J. Geophys. Res. 117,
// B04406) on a 2.5' grid, and EGM96 (Lemoine et al. 1998, NASA/TP-1998-
// 206861) on a 5' grid. The grids are public domain (NGA); GeographicLib's
// PGM packing is a 16-bit integer with height = Offset + Scale·pixel
// (Offset -108 m, Scale 3 mm).
//
// Heights:   h (ellipsoidal, GPS)  =  H (orthometric, ≈ mean sea level)  +  N
//
// USGS 3DEP elevations are NAVD88 orthometric heights. NAVD88 is not
// exactly EGM2008: the NGS hybrid model GEOID18 relates NAVD88 to the
// ellipsoid (NAD83) and differs from EGM2008 by up to ~1 m across CONUS
// (NAVD88's ~0.5 m tilt and its datum offset). GEOID18 is not bundled;
// the conversion here is H_NAVD88 ≈ H_EGM2008 with that error stated.
//
// The grid is read with ReadAt per query (the OS page cache keeps hot
// cells), so the 75 MB EGM2008 file costs no heap.
package geoid

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
)

// Grid is one opened PGM geoid file.
type Grid struct {
	Name           string
	Description    string
	Offset, Scale  float64
	MaxBilinearErr float64
	MaxCubicErr    float64
	RMSCubicErr    float64
	w, h           int
	data           int64 // byte offset of pixel data
	f              *os.File
	mu             sync.Mutex
}

// Open reads a GeographicLib .pgm geoid file.
func Open(path, name string) (*Grid, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	g := &Grid{Name: name, f: f, Offset: math.NaN(), Scale: math.NaN()}
	br := bufio.NewReader(f)
	var pos int64
	readLine := func() (string, error) {
		s, err := br.ReadString('\n')
		pos += int64(len(s))
		return strings.TrimRight(s, "\r\n"), err
	}
	magic, err := readLine()
	if err != nil || magic != "P5" {
		f.Close()
		return nil, errors.New("geoid: not a binary PGM (P5)")
	}
	var fields []string
	for len(fields) < 3 {
		l, err := readLine()
		if err != nil {
			f.Close()
			return nil, fmt.Errorf("geoid: header: %w", err)
		}
		if strings.HasPrefix(l, "#") {
			kv := strings.SplitN(strings.TrimSpace(strings.TrimPrefix(l, "#")), " ", 2)
			if len(kv) == 2 {
				v, _ := strconv.ParseFloat(strings.TrimSpace(kv[1]), 64)
				switch kv[0] {
				case "Offset":
					g.Offset = v
				case "Scale":
					g.Scale = v
				case "MaxBilinearError":
					g.MaxBilinearErr = v
				case "MaxCubicError":
					g.MaxCubicErr = v
				case "RMSCubicError":
					g.RMSCubicErr = v
				case "Description":
					g.Description = strings.TrimSpace(kv[1])
				}
			}
			continue
		}
		fields = append(fields, strings.Fields(l)...)
	}
	g.w, _ = strconv.Atoi(fields[0])
	g.h, _ = strconv.Atoi(fields[1])
	if g.w < 2 || g.h < 2 || math.IsNaN(g.Offset) || math.IsNaN(g.Scale) || fields[2] != "65535" {
		f.Close()
		return nil, errors.New("geoid: bad PGM header")
	}
	g.data = pos
	if st, err := f.Stat(); err == nil && st.Size() < g.data+int64(2*g.w*g.h) {
		f.Close()
		return nil, errors.New("geoid: file truncated")
	}
	return g, nil
}

// Close releases the file.
func (g *Grid) Close() error { return g.f.Close() }

// Resolution is the grid spacing in arc-minutes.
func (g *Grid) Resolution() float64 { return 360 * 60 / float64(g.w) }

func (g *Grid) raw(ix, iy int) (float64, error) {
	if iy < 0 {
		iy = -iy
		ix += g.w / 2
	} else if iy >= g.h {
		iy = 2*(g.h-1) - iy
		ix += g.w / 2
	}
	ix = ((ix % g.w) + g.w) % g.w
	var b [2]byte
	if _, err := g.f.ReadAt(b[:], g.data+2*(int64(iy)*int64(g.w)+int64(ix))); err != nil && err != io.EOF {
		return 0, err
	}
	return g.Offset + g.Scale*float64(uint16(b[0])<<8|uint16(b[1])), nil
}

// Undulation returns N (metres) at lat, lon (degrees). cubic selects
// bicubic (Catmull-Rom, 4×4 stencil) instead of bilinear interpolation.
func (g *Grid) Undulation(lat, lon float64, cubic bool) (float64, error) {
	if lat < -90 || lat > 90 || math.IsNaN(lat) || math.IsNaN(lon) {
		return math.NaN(), errors.New("geoid: latitude out of range")
	}
	lon = math.Mod(math.Mod(lon, 360)+360, 360)
	fx := lon * float64(g.w) / 360
	fy := (90 - lat) * float64(g.h-1) / 180
	ix, iy := int(math.Floor(fx)), int(math.Floor(fy))
	if iy >= g.h-1 {
		iy = g.h - 2
	}
	dx, dy := fx-float64(ix), fy-float64(iy)
	if !cubic {
		v00, e1 := g.raw(ix, iy)
		v01, e2 := g.raw(ix+1, iy)
		v10, e3 := g.raw(ix, iy+1)
		v11, e4 := g.raw(ix+1, iy+1)
		if err := errors.Join(e1, e2, e3, e4); err != nil {
			return math.NaN(), err
		}
		return (1-dy)*((1-dx)*v00+dx*v01) + dy*((1-dx)*v10+dx*v11), nil
	}
	var rows [4]float64
	for j := -1; j <= 2; j++ {
		var p [4]float64
		for i := -1; i <= 2; i++ {
			v, err := g.raw(ix+i, iy+j)
			if err != nil {
				return math.NaN(), err
			}
			p[i+1] = v
		}
		rows[j+1] = catmull(p, dx)
	}
	return catmull(rows, dy), nil
}

func catmull(p [4]float64, t float64) float64 {
	return p[1] + 0.5*t*(p[2]-p[0]+t*(2*p[0]-5*p[1]+4*p[2]-p[3]+t*(3*(p[1]-p[2])+p[3]-p[0])))
}

// Heights relates the three kinds of height at a point.
type Heights struct {
	N           float64 `json:"geoid_undulation_m"` // geoid above ellipsoid
	Ellipsoidal float64 `json:"ellipsoidal_m"`      // h, what GNSS reports
	Orthometric float64 `json:"orthometric_m"`      // H ≈ height above mean sea level
	Model       string  `json:"model"`
}

// FromOrthometric converts an orthometric (MSL / NAVD88-approximate)
// height to ellipsoidal: h = H + N.
func (g *Grid) FromOrthometric(lat, lon, H float64) (Heights, error) {
	n, err := g.Undulation(lat, lon, true)
	return Heights{N: n, Ellipsoidal: H + n, Orthometric: H, Model: g.Name}, err
}

// FromEllipsoidal converts h to H = h − N.
func (g *Grid) FromEllipsoidal(lat, lon, h float64) (Heights, error) {
	n, err := g.Undulation(lat, lon, true)
	return Heights{N: n, Ellipsoidal: h, Orthometric: h - n, Model: g.Name}, err
}

// Raster samples the grid on a regular lon/lat lattice (for drawing the
// geoid surface). step is in degrees; output is row-major from north.
func (g *Grid) Raster(west, south, east, north, step float64) (w, h int, vals []float64, err error) {
	if step <= 0 {
		return 0, 0, nil, errors.New("geoid: step must be > 0")
	}
	w = int(math.Round((east-west)/step)) + 1
	h = int(math.Round((north-south)/step)) + 1
	if w*h > 1<<20 {
		return 0, 0, nil, errors.New("geoid: raster too large")
	}
	vals = make([]float64, 0, w*h)
	for j := 0; j < h; j++ {
		lat := north - float64(j)*step
		for i := 0; i < w; i++ {
			v, e := g.Undulation(lat, west+float64(i)*step, false)
			if e != nil {
				return 0, 0, nil, e
			}
			vals = append(vals, v)
		}
	}
	return
}
