package rf

import (
	"errors"
	"image"
	"image/color"
	"math"
	"sync"

	"github.com/sworrl/atlas/geomath/geodesic"
)

// Viewshed / coverage from one antenna.
//
// Method: radial sweep. N radials (default 0.5° apart) are walked out on
// WGS84 geodesics with the effective-earth drop; along each the running
// maximum apparent elevation of the ground is the mask. A target h m above
// the ground at distance d is in view if its apparent elevation beats the
// mask of all ground before it. Signal is estimated as
//   P_rx = EIRP − FSPL(d) − J(v)
// with v from the dominant (mask-forming) ridge — a single-edge estimate,
// the same physics as the Bullington construction, fast enough for a map.
// For a precise single path use Analyse/ITMPath. Pixels are resampled
// from the nearest radial (angular error ≤ half the radial spacing).

// ViewshedParams configures a coverage run.
type ViewshedParams struct {
	At        Point
	AntAGL    float64 // transmitter antenna above ground, m
	TargetAGL float64 // receiver height above ground, m
	FreqHz    float64
	EIRPdBm   float64 // 0 → visibility only
	RadiusKm  float64
	K         float64
	RadialDeg float64 // spacing, default 0.5
	SizePx    int     // output width = height, default 512
	MinDBm    float64 // colour scale floor (default −120)
}

// Viewshed is a raster in Web-Mercator rows (so a map image source with
// four corners is exact) covering the circle's bounding box.
type Viewshed struct {
	West, South, East, North float64
	Img                      *image.NRGBA
	VisiblePct               float64
	EyeAMSL                  float64
	// Per-pixel received power (dBm) or NaN; row-major from the north.
	PowerDBm []float32
	Partial  bool
}

func mercY(lat float64) float64  { return math.Log(math.Tan(math.Pi/4 + lat*math.Pi/360)) }
func invMercY(y float64) float64 { return (2*math.Atan(math.Exp(y)) - math.Pi/2) * 180 / math.Pi }

// ComputeViewshed runs the sweep. Work is bounded: radius ≤ 150 km,
// ≤ 1440 radials, ≤ 1024 px.
func ComputeViewshed(dem Elevator, p ViewshedParams) (*Viewshed, error) {
	if p.RadiusKm <= 0 || p.RadiusKm > 150 {
		return nil, errors.New("viewshed: radius must be 0–150 km")
	}
	if p.FreqHz <= 0 {
		p.FreqHz = 146e6
	}
	if p.K == 0 {
		p.K = 4.0 / 3
	}
	if p.RadialDeg <= 0 {
		p.RadialDeg = 0.5
	}
	nr := min(1440, int(math.Round(360/p.RadialDeg)))
	if p.SizePx <= 0 {
		p.SizePx = 512
	}
	p.SizePx = min(p.SizePx, 1024)
	if p.MinDBm == 0 {
		p.MinDBm = -120
	}
	g0, ok := dem.Elevation(p.At.Lat, p.At.Lon)
	if !ok {
		return nil, ErrNoData
	}
	eye := g0 + p.AntAGL
	radials := make([]Radial, nr)
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i := 0; i < nr; i++ {
		wg.Add(1)
		sem <- struct{}{}
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			radials[i] = TerrainRadial(dem, p.At, eye, float64(i)*360/float64(nr), p.RadiusKm, p.K)
		}(i)
	}
	wg.Wait()
	// Bounding box from the four cardinal geodesic points.
	g := geodesic.WGS84
	n := g.Direct(p.At.Lat, p.At.Lon, 0, p.RadiusKm*1000)
	s := g.Direct(p.At.Lat, p.At.Lon, 180, p.RadiusKm*1000)
	e := g.Direct(p.At.Lat, p.At.Lon, 90, p.RadiusKm*1000)
	w := g.Direct(p.At.Lat, p.At.Lon, 270, p.RadiusKm*1000)
	vs := &Viewshed{West: w.Lon2, East: e.Lon2, North: n.Lat2, South: s.Lat2, EyeAMSL: eye}
	// Widen east/west a little: the circle's widest point is not on the
	// parallel through the centre at high latitude.
	pad := (vs.East - vs.West) * 0.02
	vs.West, vs.East = vs.West-pad, vs.East+pad
	sz := p.SizePx
	vs.Img = image.NewNRGBA(image.Rect(0, 0, sz, sz))
	vs.PowerDBm = make([]float32, sz*sz)
	yN, yS := mercY(vs.North), mercY(vs.South)
	var inCircle, visible int
	for _, r := range radials {
		vs.Partial = vs.Partial || r.Partial
	}
	for py := 0; py < sz; py++ {
		lat := invMercY(yN + (yS-yN)*(float64(py)+0.5)/float64(sz))
		for px := 0; px < sz; px++ {
			lon := vs.West + (vs.East-vs.West)*(float64(px)+0.5)/float64(sz)
			idx := py*sz + px
			vs.PowerDBm[idx] = float32(math.NaN())
			inv := g.Inverse(p.At.Lat, p.At.Lon, lat, lon)
			dKm := inv.S12 / 1000
			if dKm > p.RadiusKm || dKm < 0.05 {
				continue
			}
			az := math.Mod(inv.Azi1+360, 360)
			ri := int(math.Round(az/360*float64(nr))) % nr
			ok, vis, _, _, loss := radials[ri].Target(dKm, p.TargetAGL, eye, p.FreqHz)
			if !ok {
				continue
			}
			inCircle++
			var c color.NRGBA
			if p.EIRPdBm != 0 {
				pw := p.EIRPdBm - FSPL(p.FreqHz, dKm) - loss
				vs.PowerDBm[idx] = float32(pw)
				if pw >= p.MinDBm {
					c = ramp((pw - p.MinDBm) / 60)
					if vis {
						visible++
					}
				}
			} else if vis {
				visible++
				c = color.NRGBA{40, 200, 90, 150}
				vs.PowerDBm[idx] = 0
			}
			vs.Img.SetNRGBA(px, py, c)
		}
	}
	if inCircle > 0 {
		vs.VisiblePct = 100 * float64(visible) / float64(inCircle)
	}
	return vs, nil
}

// ramp maps 0..1 to a perceptually ordered colour (viridis-like), alpha 170.
func ramp(t float64) color.NRGBA {
	t = math.Max(0, math.Min(1, t))
	stops := [][3]float64{{68, 1, 84}, {59, 82, 139}, {33, 145, 140}, {94, 201, 98}, {253, 231, 37}}
	x := t * float64(len(stops)-1)
	i := int(math.Floor(x))
	if i >= len(stops)-1 {
		i = len(stops) - 2
	}
	f := x - float64(i)
	m := func(a, b float64) uint8 { return uint8(a + (b-a)*f) }
	return color.NRGBA{m(stops[i][0], stops[i+1][0]), m(stops[i][1], stops[i+1][1]), m(stops[i][2], stops[i+1][2]), 170}
}
