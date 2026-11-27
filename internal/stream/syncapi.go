package stream

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// Sync API for read-only edge mirrors (served by atlasd):
//
//	GET /api/sync/manifest            every archive: id, kind, file, bytes, mtime (unix), etag
//	GET /api/sync/changes?since=UNIX  only archives modified after `since` (plus server "now" to use next time)
//	GET /api/sync/file/{name}         a vector archive (PMTiles) with HTTP Range / If-Range / If-Match,
//	                                  so an edge can `pmtiles extract` a region straight from it
//
// Raster archives (MBTiles) are not shipped whole; an edge revalidates the
// tiles it holds through the batch endpoint with etags (status 3 = unchanged)
// for layers listed by /changes, and fetches new tiles on demand or by region.
type SyncArchive struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"` // raster | vector
	File  string `json:"file"`
	Bytes int64  `json:"bytes"`
	MTime int64  `json:"mtime"`
	ETag  string `json:"etag"`
}

type SyncAPI struct {
	DataDir string
	Raster  func() []string          // raster layer ids with archives
	Vectors func() map[string]string // vector id -> pmtiles file name
}

func (a *SyncAPI) list() []SyncArchive {
	var out []SyncArchive
	add := func(id, kind, rel string) {
		fi, err := os.Stat(filepath.Join(a.DataDir, rel))
		if err != nil {
			return
		}
		mt := fi.ModTime()
		// SQLite WAL holds recent writes; its mtime counts as a change too.
		if w, err := os.Stat(filepath.Join(a.DataDir, rel) + "-wal"); err == nil && w.ModTime().After(mt) {
			mt = w.ModTime()
		}
		out = append(out, SyncArchive{ID: id, Kind: kind, File: filepath.Base(rel), Bytes: fi.Size(), MTime: mt.Unix(),
			ETag: fmt.Sprintf(`"%x-%x"`, fi.Size(), fi.ModTime().UnixNano())})
	}
	for _, id := range a.Raster() {
		add(id, "raster", filepath.Join("raster", id+".mbtiles"))
	}
	for id, f := range a.Vectors() {
		add(id, "vector", filepath.Join("pmtiles", f))
	}
	return out
}

func writeJSONResp(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	jsonEncode(w, v)
}

func (a *SyncAPI) Manifest(w http.ResponseWriter, r *http.Request) {
	writeJSONResp(w, map[string]any{"now": time.Now().Unix(), "archives": a.list()})
}

func (a *SyncAPI) Changes(w http.ResponseWriter, r *http.Request) {
	since, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	var ch []SyncArchive
	for _, x := range a.list() {
		if x.MTime > since {
			ch = append(ch, x)
		}
	}
	writeJSONResp(w, map[string]any{"now": time.Now().Unix(), "since": since, "changed": ch})
}

func (a *SyncAPI) File(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	ok := false
	for _, f := range a.Vectors() {
		if f == name {
			ok = true
		}
	}
	if !ok || filepath.Base(name) != name {
		http.Error(w, "unknown archive", 404)
		return
	}
	p := filepath.Join(a.DataDir, "pmtiles", name)
	f, err := os.Open(p)
	if err != nil {
		http.Error(w, "unavailable", 404)
		return
	}
	defer f.Close()
	fi, _ := f.Stat()
	w.Header().Set("ETag", fmt.Sprintf(`"%x-%x"`, fi.Size(), fi.ModTime().UnixNano()))
	w.Header().Set("Content-Type", "application/vnd.pmtiles")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, name, fi.ModTime(), f) // Range, If-Range, If-Match handled here
}
