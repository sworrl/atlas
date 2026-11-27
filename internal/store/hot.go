package store

import (
	"database/sql"
	"errors"
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// Hot is the SSD tier: an LRU cache keyed by "layer/z/x/y", capped by bytes.
// Access times are batched in memory and flushed periodically; eviction removes
// the least recently used entries until the cache is under 95% of the cap.
type Hot struct {
	db    *sql.DB
	cap   int64
	size  atomic.Int64
	count atomic.Int64
	hits  atomic.Int64
	miss  atomic.Int64

	mu     sync.Mutex
	touch  map[string]int64
	wq     chan hotPut
	closed chan struct{}
	wg     sync.WaitGroup
}

type hotPut struct {
	k string
	d []byte
}

func OpenHot(path string, capBytes int64) (*Hot, error) {
	db, err := OpenSQLite(path, 6)
	if err != nil {
		return nil, err
	}
	for _, s := range []string{
		`CREATE TABLE IF NOT EXISTS hot(k TEXT PRIMARY KEY, data BLOB, size INTEGER, atime INTEGER)`,
		`CREATE INDEX IF NOT EXISTS hot_atime ON hot(atime)`,
	} {
		if _, err := db.Exec(s); err != nil {
			return nil, err
		}
	}
	h := &Hot{db: db, cap: capBytes, touch: map[string]int64{}, wq: make(chan hotPut, 2048), closed: make(chan struct{})}
	var sz, n sql.NullInt64
	db.QueryRow(`SELECT sum(size), count(*) FROM hot`).Scan(&sz, &n)
	h.size.Store(sz.Int64)
	h.count.Store(n.Int64)
	h.wg.Add(1)
	go h.loop()
	return h, nil
}

func (h *Hot) Get(k string) ([]byte, bool) {
	if h == nil {
		return nil, false
	}
	var b []byte
	err := h.db.QueryRow(`SELECT data FROM hot WHERE k=?`, k).Scan(&b)
	if err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			log.Printf("hot get: %v", err)
		}
		h.miss.Add(1)
		return nil, false
	}
	h.hits.Add(1)
	h.mu.Lock()
	h.touch[k] = time.Now().Unix()
	h.mu.Unlock()
	return b, true
}

// Has reports presence without touching access time.
func (h *Hot) Has(k string) bool {
	if h == nil {
		return false
	}
	var n int
	return h.db.QueryRow(`SELECT 1 FROM hot WHERE k=?`, k).Scan(&n) == nil
}

// Put promotes a tile; dropped silently if the writer is backed up.
func (h *Hot) Put(k string, d []byte) {
	if h == nil || len(d) == 0 {
		return
	}
	select {
	case h.wq <- hotPut{k, d}:
	default:
	}
}

// Purge removes all keys with the given prefix (e.g. "terrain/").
func (h *Hot) Purge(prefix string) (int64, error) {
	res, err := h.db.Exec(`DELETE FROM hot WHERE k >= ? AND k < ?`, prefix, prefix+"\xff")
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	h.recount()
	return n, nil
}

func (h *Hot) recount() {
	var sz, n sql.NullInt64
	h.db.QueryRow(`SELECT sum(size), count(*) FROM hot`).Scan(&sz, &n)
	h.size.Store(sz.Int64)
	h.count.Store(n.Int64)
}

type HotStats struct {
	Bytes, Cap, Entries, Hits, Misses int64
}

func (h *Hot) Stats() HotStats {
	return HotStats{h.size.Load(), h.cap, h.count.Load(), h.hits.Load(), h.miss.Load()}
}

func (h *Hot) loop() {
	defer h.wg.Done()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	flushT := time.NewTicker(30 * time.Second)
	defer flushT.Stop()
	var batch []hotPut
	write := func() {
		if len(batch) == 0 {
			return
		}
		tx, err := h.db.Begin()
		if err != nil {
			batch = batch[:0]
			return
		}
		now := time.Now().Unix()
		for _, p := range batch {
			var old sql.NullInt64
			tx.QueryRow(`SELECT size FROM hot WHERE k=?`, p.k).Scan(&old)
			if _, err := tx.Exec(`INSERT OR REPLACE INTO hot(k,data,size,atime) VALUES(?,?,?,?)`, p.k, p.d, len(p.d), now); err == nil {
				h.size.Add(int64(len(p.d)) - old.Int64)
				if !old.Valid {
					h.count.Add(1)
				}
			}
		}
		tx.Commit()
		batch = batch[:0]
		if h.size.Load() > h.cap {
			h.evict()
		}
	}
	for {
		select {
		case p := <-h.wq:
			batch = append(batch, p)
			if len(batch) >= 256 {
				write()
			}
		case <-tick.C:
			write()
		case <-flushT.C:
			h.flushTouches()
		case <-h.closed:
			write()
			h.flushTouches()
			return
		}
	}
}

func (h *Hot) flushTouches() {
	h.mu.Lock()
	t := h.touch
	h.touch = map[string]int64{}
	h.mu.Unlock()
	if len(t) == 0 {
		return
	}
	tx, err := h.db.Begin()
	if err != nil {
		return
	}
	for k, ts := range t {
		tx.Exec(`UPDATE hot SET atime=? WHERE k=?`, ts, k)
	}
	tx.Commit()
}

func (h *Hot) evict() {
	h.flushTouches()
	target := h.cap * 95 / 100
	for h.size.Load() > target {
		var freed, n sql.NullInt64
		h.db.QueryRow(`SELECT sum(size), count(*) FROM (SELECT size FROM hot ORDER BY atime LIMIT 2000)`).Scan(&freed, &n)
		if n.Int64 == 0 {
			break
		}
		if _, err := h.db.Exec(`DELETE FROM hot WHERE k IN (SELECT k FROM hot ORDER BY atime LIMIT 2000)`); err != nil {
			log.Printf("hot evict: %v", err)
			break
		}
		h.size.Add(-freed.Int64)
		h.count.Add(-n.Int64)
	}
}

func (h *Hot) Close() {
	close(h.closed)
	h.wg.Wait()
	h.db.Close()
}
