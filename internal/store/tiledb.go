// Package store holds the tile storage tiers:
//   - Per-layer content-addressed, deduplicated MBTiles archives (TileDB) on bulk storage
//   - Size-capped SSD LRU cache (Hot)
//   - Sharded lock-free/low-contention RAM LRU cache (RAM)
package store

import (
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"
)

// OpenSQLite opens a WAL-mode SQLite database with 4 MB page cache and
// in-memory temp store for sub-millisecond B-tree lookups without bloating cgroup RSS.
func OpenSQLite(path string, maxOpen int) (*sql.DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	dsn := "file:" + path + "?_pragma=busy_timeout(15000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=cache_size(-4096)&_pragma=temp_store(MEMORY)&_pragma=wal_autocheckpoint(2000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(maxOpen)
	db.SetMaxIdleConns(maxOpen)
	return db, nil
}

// TileDB is an MBTiles-compatible archive enhanced with:
//  1. Content-Addressed Blob Deduplication (atlas_blobs): identical tiles (ocean,
//     forest canopy, uniform terrain, repeated weather/overlay tiles) are stored
//     ONCE in atlas_blobs and referenced in `tiles.tile_data` via a 9-byte pointer
//     (0x00 + 8-byte big-endian FNV-1a 64 hash). Existing inline MBTiles rows
//     remain 100% readable with zero migration delay.
//  2. In-memory Hot-Blob Cache: heavily referenced deduplicated blobs (e.g. ocean/blank
//     tiles) are cached in RAM inside TileDB so pointer resolution takes <1 µs.
//  3. Pre-compiled SQLite statements for sub-millisecond B-tree reads.
//  4. Negative tile index (atlas_missing) so empty/transparent overlay tiles take
//     only 12 bytes instead of a 2-4 KB PNG.
type TileDB struct {
	Path string
	// TrackTime records when each tile was fetched (TTL / chart-cycle layers).
	TrackTime bool
	db        *sql.DB
	wq        chan put
	wg        sync.WaitGroup
	once      sync.Once

	stmtGet     *sql.Stmt
	stmtBlob    *sql.Stmt
	stmtMissing *sql.Stmt

	blobMu    sync.RWMutex
	blobCache map[int64][]byte

	tilesCount      atomic.Int64
	missingCount    atomic.Int64
	uniqueBlobs     atomic.Int64
	uniqueBlobBytes atomic.Int64
	totalBlobRefs   atomic.Int64
	logicalBlobSum  atomic.Int64
	dedupSavedBytes atomic.Int64
	dedupHits       atomic.Int64
}

type put struct {
	z, x, y int
	data    []byte // nil => missing marker
}

// MissingRetry is how long a negative answer is trusted before re-asking upstream.
var MissingRetry = 30 * 24 * time.Hour

func hashBlob(b []byte) int64 {
	h := fnv.New64a()
	_, _ = h.Write(b)
	return int64(h.Sum64())
}

func encodeBlobPtr(h int64) []byte {
	var ptr [9]byte
	ptr[0] = 0x00 // Magic prefix: no valid JPEG/PNG/WebP/MVT starts with 0x00 and has len 9
	binary.BigEndian.PutUint64(ptr[1:9], uint64(h))
	return ptr[:]
}

func isBlobPtr(b []byte) (int64, bool) {
	if len(b) == 9 && b[0] == 0x00 {
		return int64(binary.BigEndian.Uint64(b[1:9])), true
	}
	return 0, false
}

func OpenTileDB(path string, meta map[string]string) (*TileDB, error) {
	db, err := OpenSQLite(path, 16)
	if err != nil {
		return nil, err
	}
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS tiles(zoom_level INTEGER NOT NULL, tile_column INTEGER NOT NULL, tile_row INTEGER NOT NULL, tile_data BLOB, PRIMARY KEY(zoom_level,tile_column,tile_row)) WITHOUT ROWID`,
		`CREATE TABLE IF NOT EXISTS atlas_blobs(hash INTEGER PRIMARY KEY, size INTEGER NOT NULL, refs INTEGER NOT NULL DEFAULT 1, data BLOB NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS metadata(name TEXT PRIMARY KEY, value TEXT)`,
		`CREATE TABLE IF NOT EXISTS atlas_missing(z INTEGER, x INTEGER, y INTEGER, ts INTEGER, PRIMARY KEY(z,x,y)) WITHOUT ROWID`,
		`CREATE TABLE IF NOT EXISTS atlas_fetched(z INTEGER, x INTEGER, y INTEGER, ts INTEGER, PRIMARY KEY(z,x,y)) WITHOUT ROWID`,
	}
	for _, s := range stmts {
		if _, err := db.Exec(s); err != nil {
			db.Close()
			return nil, fmt.Errorf("%s: %w", path, err)
		}
	}
	stmtGet, err := db.Prepare(`SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?`)
	if err != nil {
		db.Close()
		return nil, err
	}
	stmtBlob, err := db.Prepare(`SELECT data FROM atlas_blobs WHERE hash=?`)
	if err != nil {
		stmtGet.Close()
		db.Close()
		return nil, err
	}
	stmtMissing, err := db.Prepare(`SELECT ts FROM atlas_missing WHERE z=? AND x=? AND y=?`)
	if err != nil {
		stmtGet.Close()
		stmtBlob.Close()
		db.Close()
		return nil, err
	}

	// metadata is cosmetic (for external MBTiles tools); never block startup on
	// another writer (e.g. the terrain pipeline) holding the lock.
	go func() {
		for k, v := range meta {
			var cur string
			if db.QueryRow(`SELECT value FROM metadata WHERE name=?`, k).Scan(&cur) == nil && cur == v {
				continue
			}
			db.Exec(`INSERT OR REPLACE INTO metadata(name,value) VALUES(?,?)`, k, v)
		}
	}()
	t := &TileDB{
		Path:        path,
		db:          db,
		wq:          make(chan put, 8192),
		stmtGet:     stmtGet,
		stmtBlob:    stmtBlob,
		stmtMissing: stmtMissing,
		blobCache:   make(map[int64][]byte, 512),
	}
	// Populate initial counts asynchronously in the background so startup and
	// HTTP /api/storage/stats calls never block on multi-GB B-tree scans.
	//
	// This is opt-in (ATLAS_RECOUNT=1), because a full count over every archive
	// is a multi-minute I/O storm that starves tile reads. The public storage
	// modal uses live hot-cache counts and physical sizes while the archive
	// counts are being rebuilt by an explicit maintenance pass.
	if os.Getenv("ATLAS_RECOUNT") == "1" {
		go t.recountAsync()
	}
	t.wg.Add(1)
	go t.writer()
	return t, nil
}

var recountSem = make(chan struct{}, 1)

func (t *TileDB) recountAsync() {
	recountSem <- struct{}{}
	defer func() { <-recountSem }()
	var tc, mc, bc, bb, tr, lbs sql.NullInt64
	t.db.QueryRow(`SELECT count(*) FROM tiles`).Scan(&tc)
	t.tilesCount.Store(tc.Int64)
	t.db.QueryRow(`SELECT count(*) FROM atlas_missing`).Scan(&mc)
	t.missingCount.Store(mc.Int64)
	t.db.QueryRow(`SELECT count(*), sum(size), sum(refs), sum(size * refs) FROM atlas_blobs`).Scan(&bc, &bb, &tr, &lbs)
	t.uniqueBlobs.Store(bc.Int64)
	t.uniqueBlobBytes.Store(bb.Int64)
	t.totalBlobRefs.Store(tr.Int64)
	t.logicalBlobSum.Store(lbs.Int64)
}

func tms(z, y int) int { return (1 << uint(z)) - 1 - y }

// Get returns (data, found, knownMissing) in sub-millisecond order using
// pre-compiled statements and the in-memory hot-blob pointer cache.
func (t *TileDB) Get(z, x, y int) ([]byte, bool, bool, error) {
	var b []byte
	err := t.stmtGet.QueryRow(z, x, tms(z, y)).Scan(&b)
	if err == nil {
		if h, ok := isBlobPtr(b); ok {
			t.blobMu.RLock()
			cached, hit := t.blobCache[h]
			t.blobMu.RUnlock()
			if hit {
				return cached, true, false, nil
			}
			var blob []byte
			if err := t.stmtBlob.QueryRow(h).Scan(&blob); err == nil {
				t.cacheBlob(h, blob)
				return blob, true, false, nil
			}
			return nil, false, false, sql.ErrNoRows
		}
		return b, true, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, false, false, err
	}
	var ts int64
	err = t.stmtMissing.QueryRow(z, x, y).Scan(&ts)
	if err == nil && time.Since(time.Unix(ts, 0)) < MissingRetry {
		return nil, false, true, nil
	}
	return nil, false, false, nil
}

func (t *TileDB) cacheBlob(h int64, blob []byte) {
	if len(blob) == 0 || len(blob) > 65536 {
		return
	}
	t.blobMu.Lock()
	if len(t.blobCache) >= 512 {
		// Evict one arbitrary entry to keep map bounded
		for k := range t.blobCache {
			delete(t.blobCache, k)
			break
		}
	}
	t.blobCache[h] = blob
	t.blobMu.Unlock()
}

// FetchedAt returns when a tile was stored (zero if unknown / not tracked).
func (t *TileDB) FetchedAt(z, x, y int) time.Time {
	var ts int64
	if t.db.QueryRow(`SELECT ts FROM atlas_fetched WHERE z=? AND x=? AND y=?`, z, x, y).Scan(&ts) == nil {
		return time.Unix(ts, 0)
	}
	return time.Time{}
}

// Has reports whether the tile (or a fresh missing marker) is present without
// reading the full blob payload.
func (t *TileDB) Has(z, x, y int) bool {
	var one int
	if t.db.QueryRow(`SELECT 1 FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?`, z, x, tms(z, y)).Scan(&one) == nil {
		return true
	}
	var ts int64
	if t.stmtMissing.QueryRow(z, x, y).Scan(&ts) == nil && time.Since(time.Unix(ts, 0)) < MissingRetry {
		return true
	}
	return false
}

// Put queues an async content-addressed write. data==nil records a missing marker.
func (t *TileDB) Put(z, x, y int, data []byte) { t.wq <- put{z, x, y, data} }

func (t *TileDB) writer() {
	defer t.wg.Done()
	batch := make([]put, 0, 1024)
	tick := time.NewTicker(400 * time.Millisecond)
	defer tick.Stop()
	flush := func() {
		if len(batch) == 0 {
			return
		}
		tx, err := t.db.Begin()
		if err != nil {
			batch = batch[:0]
			return
		}
		stmtMiss, _ := tx.Prepare(`INSERT OR REPLACE INTO atlas_missing(z,x,y,ts) VALUES(?,?,?,?)`)
		stmtDelMiss, _ := tx.Prepare(`DELETE FROM atlas_missing WHERE z=? AND x=? AND y=?`)
		stmtBlobCheck, _ := tx.Prepare(`SELECT 1 FROM atlas_blobs WHERE hash=?`)
		stmtBlobIns, _ := tx.Prepare(`INSERT INTO atlas_blobs(hash,size,refs,data) VALUES(?,?,1,?)`)
		stmtBlobRef, _ := tx.Prepare(`UPDATE atlas_blobs SET refs=refs+1 WHERE hash=?`)
		stmtTileIns, _ := tx.Prepare(`INSERT OR REPLACE INTO tiles(zoom_level,tile_column,tile_row,tile_data) VALUES(?,?,?,?)`)
		var stmtFetched *sql.Stmt
		if t.TrackTime {
			stmtFetched, _ = tx.Prepare(`INSERT OR REPLACE INTO atlas_fetched(z,x,y,ts) VALUES(?,?,?,?)`)
		}
		now := time.Now().Unix()
		for _, p := range batch {
			if p.data == nil {
				if stmtMiss != nil {
					stmtMiss.Exec(p.z, p.x, p.y, now)
					t.missingCount.Add(1)
				}
			} else {
				h := hashBlob(p.data)
				ptr := encodeBlobPtr(h)
				sz := int64(len(p.data))
				var exists int
				if stmtBlobCheck != nil && stmtBlobCheck.QueryRow(h).Scan(&exists) == nil {
					if stmtBlobRef != nil {
						stmtBlobRef.Exec(h)
					}
					t.dedupHits.Add(1)
					t.dedupSavedBytes.Add(sz - 9)
					t.totalBlobRefs.Add(1)
					t.logicalBlobSum.Add(sz)
				} else if stmtBlobIns != nil {
					stmtBlobIns.Exec(h, sz, p.data)
					t.uniqueBlobs.Add(1)
					t.uniqueBlobBytes.Add(sz)
					t.totalBlobRefs.Add(1)
					t.logicalBlobSum.Add(sz)
				}
				if stmtTileIns != nil {
					stmtTileIns.Exec(p.z, p.x, tms(p.z, p.y), ptr)
					t.tilesCount.Add(1)
				}
				if stmtDelMiss != nil {
					stmtDelMiss.Exec(p.z, p.x, p.y)
				}
				if stmtFetched != nil {
					stmtFetched.Exec(p.z, p.x, p.y, now)
				}
			}
		}
		if stmtMiss != nil {
			stmtMiss.Close()
		}
		if stmtDelMiss != nil {
			stmtDelMiss.Close()
		}
		if stmtBlobCheck != nil {
			stmtBlobCheck.Close()
		}
		if stmtBlobIns != nil {
			stmtBlobIns.Close()
		}
		if stmtBlobRef != nil {
			stmtBlobRef.Close()
		}
		if stmtTileIns != nil {
			stmtTileIns.Close()
		}
		if stmtFetched != nil {
			stmtFetched.Close()
		}
		tx.Commit()
		batch = batch[:0]
	}
	for {
		select {
		case p, ok := <-t.wq:
			if !ok {
				flush()
				return
			}
			batch = append(batch, p)
			if len(batch) >= 1024 {
				flush()
			}
		case <-tick.C:
			flush()
		}
	}
}

// DetailedStats reports comprehensive storage & deduplication metrics for a layer archive.
type DetailedStats struct {
	TilesCount      int64   `json:"tiles_count"`
	UniqueBlobs     int64   `json:"unique_blobs"`
	DedupedTiles    int64   `json:"deduped_tiles"`
	MissingMarkers  int64   `json:"missing_markers"`
	DiskBytes       int64   `json:"disk_bytes"`
	UniqueBlobBytes int64   `json:"unique_blob_bytes"`
	LogicalBytes    int64   `json:"logical_bytes"`
	BytesSaved      int64   `json:"bytes_saved"`
	DedupRatioPct   float64 `json:"dedup_ratio_pct"`
	AvgTileBytes    int64   `json:"avg_tile_bytes"`
}

// Stats returns tile count and file size in O(1) using atomic counters.
func (t *TileDB) Stats() (count int64, bytes int64) {
	count = t.tilesCount.Load()
	if fi, err := os.Stat(t.Path); err == nil {
		bytes = fi.Size()
	}
	if fi, err := os.Stat(t.Path + "-wal"); err == nil {
		bytes += fi.Size()
	}
	return
}

// Detailed returns full deduplication, logical vs physical size, and negative-index metrics in O(1).
func (t *TileDB) Detailed() DetailedStats {
	var st DetailedStats
	st.TilesCount, st.DiskBytes = t.Stats()
	st.MissingMarkers = t.missingCount.Load()
	st.UniqueBlobs = t.uniqueBlobs.Load()
	st.UniqueBlobBytes = t.uniqueBlobBytes.Load()
	totalRefs := t.totalBlobRefs.Load()
	if totalRefs > st.UniqueBlobs {
		st.DedupedTiles = totalRefs - st.UniqueBlobs
	}
	logicalBlobSum := t.logicalBlobSum.Load()
	inlineCount := st.TilesCount - totalRefs
	if inlineCount < 0 {
		inlineCount = 0
	}
	inlineBytes := int64(0)
	if inlineCount > 0 && st.DiskBytes > st.UniqueBlobBytes {
		inlineBytes = st.DiskBytes - st.UniqueBlobBytes
	}
	st.LogicalBytes = logicalBlobSum + inlineBytes + (st.MissingMarkers * 2048)
	if st.LogicalBytes > st.DiskBytes && st.LogicalBytes > 0 {
		st.BytesSaved = st.LogicalBytes - st.DiskBytes
		st.DedupRatioPct = float64(int64(float64(st.BytesSaved)/float64(st.LogicalBytes)*1000)) / 10.0
	}
	if st.TilesCount > 0 {
		st.AvgTileBytes = st.DiskBytes / st.TilesCount
	}
	return st
}

// Compact migrates legacy inline rows in `tiles` into content-addressed `atlas_blobs`
// (optionally transforming each payload via `optimizeFn`) in 2,000-row batches without
// locking out readers, then checkpoints the WAL.
func (t *TileDB) Compact(optimizeFn func([]byte) ([]byte, bool)) (migrated int64, savedBytes int64, err error) {
	for {
		rows, qerr := t.db.Query(`SELECT zoom_level, tile_column, tile_row, tile_data FROM tiles WHERE length(tile_data) != 9 LIMIT 2000`)
		if qerr != nil {
			return migrated, savedBytes, qerr
		}
		type item struct {
			z, x, y int
			data    []byte
		}
		var batch []item
		for rows.Next() {
			var it item
			if rows.Scan(&it.z, &it.x, &it.y, &it.data) == nil && len(it.data) > 0 {
				batch = append(batch, it)
			}
		}
		rows.Close()
		if len(batch) == 0 {
			break
		}
		tx, berr := t.db.Begin()
		if berr != nil {
			return migrated, savedBytes, berr
		}
		for _, it := range batch {
			origLen := int64(len(it.data))
			data := it.data
			isMissing := false
			if optimizeFn != nil {
				data, isMissing = optimizeFn(data)
			}
			if isMissing || len(data) == 0 {
				tx.Exec(`DELETE FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?`, it.z, it.x, it.y)
				tx.Exec(`INSERT OR REPLACE INTO atlas_missing(z,x,y,ts) VALUES(?,?,?,?)`, it.z, it.x, tms(it.z, it.y), time.Now().Unix())
				savedBytes += origLen
				migrated++
				continue
			}
			h := hashBlob(data)
			ptr := encodeBlobPtr(h)
			var exists int
			if tx.QueryRow(`SELECT 1 FROM atlas_blobs WHERE hash=?`, h).Scan(&exists) == nil {
				tx.Exec(`UPDATE atlas_blobs SET refs=refs+1 WHERE hash=?`, h)
				savedBytes += origLen - 9
			} else {
				tx.Exec(`INSERT INTO atlas_blobs(hash,size,refs,data) VALUES(?,?,1,?)`, h, len(data), data)
				if int64(len(data)) < origLen {
					savedBytes += origLen - int64(len(data))
				}
			}
			tx.Exec(`UPDATE tiles SET tile_data=? WHERE zoom_level=? AND tile_column=? AND tile_row=?`, ptr, it.z, it.x, it.y)
			migrated++
		}
		if cerr := tx.Commit(); cerr != nil {
			return migrated, savedBytes, cerr
		}
	}
	_, _ = t.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	t.recountAsync()
	return migrated, savedBytes, nil
}

// ZoomCounts returns tiles per zoom.
func (t *TileDB) ZoomCounts() map[int]int64 {
	out := map[int]int64{}
	rows, err := t.db.Query(`SELECT zoom_level, count(*) FROM tiles GROUP BY zoom_level`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var z int
		var c int64
		rows.Scan(&z, &c)
		out[z] = c
	}
	return out
}

func (t *TileDB) Close() {
	t.once.Do(func() { close(t.wq) })
	t.wg.Wait()
	if t.stmtGet != nil {
		t.stmtGet.Close()
	}
	if t.stmtBlob != nil {
		t.stmtBlob.Close()
	}
	if t.stmtMissing != nil {
		t.stmtMissing.Close()
	}
	t.db.Close()
}
