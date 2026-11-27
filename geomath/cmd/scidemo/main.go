// Command scidemo serves geomath/httpapi and the science globe standalone,
// for development and testing without atlasd. It has no authentication:
// it binds to localhost only.
//
//	scidemo -addr 127.0.0.1:8099 -data /srv/atlas/bulk/sci -web ./web -upstream
//
// With -upstream it passes /tiles/terrain and /tiles/usgs-* through to the
// public sources (Tilezen terrarium on AWS open data, USGS National Map)
// and uses terrarium z12 tiles as the DEM — for development only; atlasd
// serves the real cached layers.
package main

import (
	"flag"
	"fmt"
	"image"
	"image/png"
	"io"
	"log"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/sworrl/atlas/geomath/httpapi"
)

type flatDEM struct{}

func (flatDEM) Elevation(lat, lon float64) (float64, bool) { return 0, true }

// terrariumDEM samples Tilezen terrarium tiles at zoom 12 (~30 m here).
type terrariumDEM struct {
	mu    sync.Mutex
	tiles map[[2]int]*image.NRGBA
	miss  map[[2]int]bool
	cl    *http.Client
}

const demZ = 12

func (d *terrariumDEM) tile(x, y int) *image.NRGBA {
	k := [2]int{x, y}
	d.mu.Lock()
	t, ok := d.tiles[k]
	m := d.miss[k]
	d.mu.Unlock()
	if ok || m {
		return t
	}
	resp, err := d.cl.Get(fmt.Sprintf("https://s3.amazonaws.com/elevation-tiles-prod/terrarium/%d/%d/%d.png", demZ, x, y))
	var img *image.NRGBA
	if err == nil {
		defer resp.Body.Close()
		if resp.StatusCode == 200 {
			if im, err := png.Decode(resp.Body); err == nil {
				b := im.Bounds()
				img = image.NewNRGBA(b)
				for yy := b.Min.Y; yy < b.Max.Y; yy++ {
					for xx := b.Min.X; xx < b.Max.X; xx++ {
						img.Set(xx, yy, im.At(xx, yy))
					}
				}
			}
		}
	}
	d.mu.Lock()
	if img != nil {
		d.tiles[k] = img
	} else {
		d.miss[k] = true
	}
	d.mu.Unlock()
	return img
}

func (d *terrariumDEM) Elevation(lat, lon float64) (float64, bool) {
	if lat > 85 || lat < -85 {
		return 0, false
	}
	n := float64(int(1) << demZ)
	fx := (lon + 180) / 360 * n
	fy := (1 - math.Log(math.Tan(math.Pi/4+lat*math.Pi/360))/math.Pi) / 2 * n
	x, y := int(fx), int(fy)
	t := d.tile(x, y)
	if t == nil {
		return 0, false
	}
	px, py := (fx-float64(x))*256-0.5, (fy-float64(y))*256-0.5
	px, py = math.Max(0, math.Min(255, px)), math.Max(0, math.Min(255, py))
	x0, y0 := int(px), int(py)
	x1, y1 := min(255, x0+1), min(255, y0+1)
	h := func(xx, yy int) float64 {
		c := t.NRGBAAt(xx, yy)
		return float64(c.R)*256 + float64(c.G) + float64(c.B)/256 - 32768
	}
	tx, ty := px-float64(x0), py-float64(y0)
	return (h(x0, y0)*(1-tx)+h(x1, y0)*tx)*(1-ty) + (h(x0, y1)*(1-tx)+h(x1, y1)*tx)*ty, true
}

func upstream(cl *http.Client) http.Handler {
	usgs := map[string]string{"usgs-imagery": "USGSImageryOnly", "usgs-imagery-topo": "USGSImageryTopo", "usgs-topo": "USGSTopo", "usgs-shaded-relief": "USGSShadedReliefOnly"}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.Split(strings.TrimPrefix(r.URL.Path, "/tiles/"), "/")
		if len(p) != 4 {
			http.NotFound(w, r)
			return
		}
		y := strings.SplitN(p[3], ".", 2)[0]
		var u string
		switch {
		case p[0] == "terrain":
			u = fmt.Sprintf("https://s3.amazonaws.com/elevation-tiles-prod/terrarium/%s/%s/%s.png", p[1], p[2], y)
		case usgs[p[0]] != "":
			u = fmt.Sprintf("https://basemap.nationalmap.gov/arcgis/rest/services/%s/MapServer/tile/%s/%s/%s", usgs[p[0]], p[1], y, p[2])
		default:
			http.NotFound(w, r)
			return
		}
		resp, err := cl.Get(u)
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", resp.Header.Get("Content-Type"))
		w.Header().Set("Cache-Control", "max-age=86400")
		_, _ = io.Copy(w, resp.Body)
	})
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8099", "listen address (keep it on localhost: no auth)")
	data := flag.String("data", "/srv/atlas/bulk/sci", "science data dir")
	web := flag.String("web", "web", "static web dir")
	flat := flag.Bool("flat", false, "flat sea-level DEM")
	up := flag.Bool("upstream", false, "dev: pass /tiles through to public sources and use terrarium z12 as DEM")
	flag.Parse()
	cl := &http.Client{Timeout: 20 * time.Second}
	cfg := httpapi.Config{DataDir: *data, TLEDir: *data + "/tle"}
	switch {
	case *flat:
		cfg.Elev = flatDEM{}
	case *up:
		cfg.Elev = &terrariumDEM{tiles: map[[2]int]*image.NRGBA{}, miss: map[[2]int]bool{}, cl: cl}
	}
	mux := http.NewServeMux()
	mux.Handle("/api/sci/", http.StripPrefix("/api/sci", httpapi.New(cfg)))
	mux.Handle("/science/", http.StripPrefix("/science/", http.FileServer(http.Dir(*web))))
	if *up {
		mux.Handle("/tiles/", upstream(cl))
	}
	log.Printf("scidemo on http://%s/science/", *addr)
	log.Fatal(http.ListenAndServe(*addr, mux))
}
