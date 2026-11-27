package tiles

import (
	"bytes"
	"container/list"
	"context"
	"fmt"
	"image"
	"image/png"
	"math"
	"sync"
)

// demTile is a decoded 256x256 terrarium tile (metres).
type demTile struct {
	h   []float32
	src string
}

type demCache struct {
	mu  sync.Mutex
	ll  *list.List
	m   map[uint64]*list.Element
	max int
}

type demEntry struct {
	k uint64
	t *demTile
}

// 1024 decoded tiles ≈ 256 MB: enough for a 50 km radial viewshed at z14.
var dcache = &demCache{ll: list.New(), m: map[uint64]*list.Element{}, max: 1024}

func demKey(z, x, y int) uint64 { return uint64(z)<<58 | uint64(x)<<29 | uint64(y) }

// ElevZoom is the zoom used for point sampling (3DEP 1/3" ≈ 10 m; z14 ≈ 7.3 m/px at 40°N).
var ElevZoom = 14

// Elevation returns the terrain height at lat/lon by bilinear interpolation of
// the terrarium tiles (3DEP where we built it, global fallback elsewhere).
func (s *Service) Elevation(ctx context.Context, lat, lon float64) (float64, string, bool) {
	z := ElevZoom
	for ; z >= 8; z -= 2 {
		h, src, ok := s.elevAt(ctx, lat, lon, z)
		if ok {
			return h, src, true
		}
	}
	return 0, "", false
}

// ElevationFast samples without upstream fetches beyond the terrain fallback chain (for bulk use).
func (s *Service) ElevationAt(lat, lon float64) (float64, bool) {
	h, _, ok := s.Elevation(context.Background(), lat, lon)
	return h, ok
}

func (s *Service) elevAt(ctx context.Context, lat, lon float64, z int) (float64, string, bool) {
	n := float64(int(1) << uint(z))
	fx := (lon + 180) / 360 * n * 256
	r := lat * math.Pi / 180
	fy := (1 - math.Asinh(math.Tan(r))/math.Pi) / 2 * n * 256
	px, py := fx-0.5, fy-0.5
	x0, y0 := math.Floor(px), math.Floor(py)
	tx, ty := px-x0, py-y0
	get := func(gx, gy int) (float64, string, bool) {
		tX, tY := gx>>8, gy>>8
		t, err := s.demTile(ctx, z, tX, tY)
		if err != nil || t == nil {
			return 0, "", false
		}
		return float64(t.h[(gy&255)*256+(gx&255)]), t.src, true
	}
	ix, iy := int(x0), int(y0)
	var a, b, c, d float64
	var src string
	if ix&255 != 255 && iy&255 != 255 {
		// all four corners in one tile (the common case): one lookup
		t, err := s.demTile(ctx, z, ix>>8, iy>>8)
		if err != nil || t == nil {
			return 0, "", false
		}
		px, py := ix&255, iy&255
		a, b = float64(t.h[py*256+px]), float64(t.h[py*256+px+1])
		c, d = float64(t.h[(py+1)*256+px]), float64(t.h[(py+1)*256+px+1])
		src = t.src
	} else {
		var ok1, ok2, ok3, ok4 bool
		a, src, ok1 = get(ix, iy)
		b, _, ok2 = get(ix+1, iy)
		c, _, ok3 = get(ix, iy+1)
		d, _, ok4 = get(ix+1, iy+1)
		if !(ok1 && ok2 && ok3 && ok4) {
			return 0, "", false
		}
	}
	h := a*(1-tx)*(1-ty) + b*tx*(1-ty) + c*(1-tx)*ty + d*tx*ty
	return h, src, true
}

func (s *Service) demTile(ctx context.Context, z, x, y int) (*demTile, error) {
	k := demKey(z, x, y)
	dcache.mu.Lock()
	if e, ok := dcache.m[k]; ok {
		dcache.ll.MoveToFront(e)
		dcache.mu.Unlock()
		if t := e.Value.(*demEntry).t; t != nil {
			return t, nil
		}
		return nil, ErrNotFound // cached miss
	}
	dcache.mu.Unlock()
	src := "terrain"
	hk := cacheKey("dem", "", z, x, y)
	var b []byte
	var err error
	if hb, ok := s.Hot.Get(hk); ok && len(hb) > 1 {
		src, b = string(hb[1:1+int(hb[0])]), hb[1+int(hb[0]):]
	} else if b, _, err = s.rasterNoHot(ctx, "terrain", z, x, y, &src); err == nil {
		// SSD copy tagged with its source layer, so cold viewsheds avoid the HDD
		s.Hot.Put(hk, append(append([]byte{byte(len(src))}, src...), b...))
	}
	if err != nil {
		dcache.mu.Lock()
		dcache.m[k] = dcache.ll.PushFront(&demEntry{k, nil})
		dcache.mu.Unlock()
		return nil, err
	}
	img, err := png.Decode(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	t := &demTile{h: make([]float32, 256*256), src: src}
	bnd := img.Bounds()
	if bnd.Dx() != 256 || bnd.Dy() != 256 {
		return nil, fmt.Errorf("unexpected dem tile size %v", bnd)
	}
	switch im := img.(type) {
	case *image.NRGBA:
		for i := 0; i < 256*256; i++ {
			p := im.Pix[i*4:]
			t.h[i] = float32(float64(p[0])*256 + float64(p[1]) + float64(p[2])/256 - 32768)
		}
	case *image.RGBA:
		for i := 0; i < 256*256; i++ {
			p := im.Pix[i*4:]
			t.h[i] = float32(float64(p[0])*256 + float64(p[1]) + float64(p[2])/256 - 32768)
		}
	default:
		for yy := 0; yy < 256; yy++ {
			for xx := 0; xx < 256; xx++ {
				r, g, bb, _ := img.At(bnd.Min.X+xx, bnd.Min.Y+yy).RGBA()
				t.h[yy*256+xx] = float32(float64(r>>8)*256 + float64(g>>8) + float64(bb>>8)/256 - 32768)
			}
		}
	}
	dcache.mu.Lock()
	dcache.m[k] = dcache.ll.PushFront(&demEntry{k, t})
	for dcache.ll.Len() > dcache.max {
		e := dcache.ll.Back()
		dcache.ll.Remove(e)
		delete(dcache.m, e.Value.(*demEntry).k)
	}
	dcache.mu.Unlock()
	return t, nil
}

// rasterNoHot resolves through bulk/upstream and fallbacks without touching the hot cache.
func (s *Service) rasterNoHot(ctx context.Context, id string, z, x, y int, src *string) ([]byte, string, error) {
	l := s.Layers[id]
	if l == nil {
		return nil, "", ErrNotFound
	}
	b, err := s.resolve(ctx, l, "", z, x, y, true)
	if err != nil {
		if l.Fallback != "" {
			*src = l.Fallback
			return s.rasterNoHot(ctx, l.Fallback, z, x, y, src)
		}
		return nil, "", err
	}
	*src = id
	return b, l.ContentType(), nil
}
