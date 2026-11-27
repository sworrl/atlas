package edge

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/protomaps/go-pmtiles/pmtiles"

	"github.com/sworrl/atlas/internal/stream"
)

// Sync runs forever: inside the configured local-hour window it (1) refreshes
// the regional PMTiles extract when upstream's archive changed (HTTP-range
// extract straight from /api/sync/file — resumable by re-running, only the
// region's bytes cross the network), (2) revalidates stored tiles of layers
// that /api/sync/changes reports as modified (batch with etags: unchanged
// tiles cost a few bytes each), (3) fills the region for configured layers
// until the disk cap is near. Outside the window it only sleeps.
func (e *Edge) Sync(ctx context.Context, force bool) {
	for {
		if e.cfg.Paused != nil && e.cfg.Paused() {
			e.syncState.Store("paused (pass window)")
		} else if force || e.inWindow(time.Now()) {
			e.forcing.Store(force)
			e.syncOnce(ctx)
			e.forcing.Store(false)
			force = false
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(e.cfg.SyncEvery):
		}
	}
}

func (e *Edge) inWindow(t time.Time) bool {
	a, b := e.cfg.SyncWindow[0], e.cfg.SyncWindow[1]
	if a == b {
		return true
	}
	h := t.Hour()
	if a < b {
		return h >= a && h < b
	}
	return h >= a || h < b
}

func (e *Edge) getJSON(ctx context.Context, path string, v any) error {
	req, _ := http.NewRequestWithContext(ctx, "GET", e.cfg.Upstream+path, nil)
	req.Header.Set("X-Atlas-Key", e.cfg.Key)
	resp, err := e.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("%s: %d", path, resp.StatusCode)
	}
	return json.NewDecoder(resp.Body).Decode(v)
}

func (e *Edge) syncOnce(ctx context.Context) {
	start := time.Now()
	e.syncState.Store("checking")
	since, _ := strconv.ParseInt(e.disk.Meta("last_sync"), 10, 64)
	var ch struct {
		Now     int64                `json:"now"`
		Changed []stream.SyncArchive `json:"changed"`
	}
	if err := e.getJSON(ctx, "/api/sync/changes?since="+strconv.FormatInt(since, 10), &ch); err != nil {
		log.Printf("edge sync: %v", err)
		e.syncState.Store("error: " + err.Error())
		return
	}
	for _, a := range ch.Changed {
		if a.Kind == "vector" && a.ID == e.cfg.PMTilesSet {
			if e.disk.Meta("pm_etag") != a.ETag || !fileExists(e.pmFile()) {
				e.syncState.Store("extracting " + a.File)
				if err := e.extract(ctx, a); err != nil {
					log.Printf("edge extract: %v", err)
				} else {
					e.disk.SetMeta("pm_etag", a.ETag)
				}
			}
		}
		if since > 0 && a.Kind == "raster" {
			e.syncState.Store("revalidating " + a.ID)
			e.revalidate(ctx, "t/"+a.ID+"/")
		}
	}
	e.syncState.Store("filling region")
	n := e.fill(ctx)
	e.disk.SetMeta("last_sync", strconv.FormatInt(ch.Now, 10))
	e.syncState.Store(fmt.Sprintf("idle (last sync %s, %d new tiles, %s)", time.Now().Format(time.RFC3339), n, time.Since(start).Round(time.Second)))
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

func (e *Edge) extract(ctx context.Context, a stream.SyncArchive) error {
	if len(e.cfg.Region) != 4 {
		return nil
	}
	dir := filepath.Dir(e.pmFile())
	os.MkdirAll(dir, 0o750)
	tmp := e.pmFile() + ".part"
	bbox := fmt.Sprintf("%g,%g,%g,%g", e.cfg.Region[0], e.cfg.Region[1], e.cfg.Region[2], e.cfg.Region[3])
	err := pmtiles.Extract(ctx, log.New(io.Discard, "", 0), e.cfg.Upstream+"/api/sync/file", a.File, 0, int8(e.cfg.PMTilesMaxZ), "", bbox, tmp, 2, 0.05, false)
	if err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, e.pmFile()); err != nil {
		return err
	}
	e.openPM()
	log.Printf("edge: regional %s extracted (%s)", a.File, bbox)
	return nil
}

// batchFetch posts keys to upstream's batch endpoint and stores results.
func (e *Edge) batchFetch(ctx context.Context, keys []string, etags map[string]string) (int, error) {
	body, _ := json.Marshal(stream.BatchRequest{Tiles: keys, ETags: etags})
	req, _ := http.NewRequestWithContext(ctx, "POST", e.cfg.Upstream+"/api/tiles/batch", bytes.NewReader(body))
	req.Header.Set("X-Atlas-Key", e.cfg.Key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := e.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return 0, fmt.Errorf("batch %d", resp.StatusCode)
	}
	n := 0
	err = stream.ReadAll(resp.Body, func(f *stream.Frame) {
		switch f.Status {
		case stream.StatusOK:
			ct := "application/x-protobuf"
			if f.Key[0] == 't' {
				ct = sniff(f.Data)
			}
			e.disk.Put(f.Key, &Entry{Data: f.Data, CType: ct, ETag: f.ETag, CacheCtl: "public, max-age=86400", Fetched: time.Now()})
			n++
		case stream.StatusNotModified:
			e.disk.Touch(f.Key)
		case stream.StatusNotFound:
			e.disk.Put(f.Key, &Entry{Negative: true, Fetched: time.Now()})
		}
	})
	return n, err
}

func sniff(b []byte) string {
	ct := http.DetectContentType(b)
	if strings.HasPrefix(ct, "image/") {
		return ct
	}
	return "application/octet-stream"
}

func (e *Edge) revalidate(ctx context.Context, prefix string) {
	have := e.disk.Keys(prefix, 1_000_000)
	var keys []string
	et := map[string]string{}
	flush := func() {
		if len(keys) > 0 {
			e.batchFetch(ctx, keys, et)
			keys, et = nil, map[string]string{}
		}
	}
	for k, tag := range have {
		keys = append(keys, k)
		et[k] = tag
		if len(keys) >= 512 {
			flush()
		}
		if ctx.Err() != nil {
			return
		}
	}
	flush()
}

// fill fetches region tiles missing locally (stops near the disk cap or outside the window).
func (e *Edge) fill(ctx context.Context) int {
	if len(e.cfg.Region) != 4 {
		return 0
	}
	total := 0
	var batch []string
	flush := func() bool {
		if len(batch) == 0 {
			return true
		}
		n, err := e.batchFetch(ctx, batch, nil)
		total += n
		batch = batch[:0]
		if err != nil {
			log.Printf("edge fill: %v", err)
			time.Sleep(10 * time.Second)
		}
		if e.cfg.Paused != nil && e.cfg.Paused() {
			return false
		}
		return ctx.Err() == nil && !e.disk.Full() && (e.forcing.Load() || e.inWindow(time.Now()))
	}
	for _, lay := range e.cfg.Layers {
		if lay == "v/"+e.cfg.PMTilesSet && fileExists(e.pmFile()) {
			continue // served from the regional PMTiles
		}
		for z := e.cfg.RegionZMin; z <= e.cfg.RegionZMax; z++ {
			x0, y0 := tileXY(e.cfg.Region[0], e.cfg.Region[3], z)
			x1, y1 := tileXY(e.cfg.Region[2], e.cfg.Region[1], z)
			for y := y0; y <= y1; y++ {
				for x := x0; x <= x1; x++ {
					k := fmt.Sprintf("%s/%d/%d/%d", lay, z, x, y)
					if e.disk.Has(k) {
						continue
					}
					batch = append(batch, k)
					if len(batch) >= 512 && !flush() {
						return total
					}
				}
			}
		}
	}
	flush()
	return total
}

func tileXY(lon, lat float64, z int) (int, int) {
	n := float64(int(1) << uint(z))
	x := int((lon + 180) / 360 * n)
	y := int((1 - math.Asinh(math.Tan(lat*math.Pi/180))/math.Pi) / 2 * n)
	return x, y
}
