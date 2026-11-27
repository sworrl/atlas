// Package edge is the read-only atlas mirror that consumer servers run locally
// (atlas-edge): RAM -> local disk (SQLite, size-capped LRU) -> regional PMTiles
// -> upstream atlas. It syncs a region ahead of time and revalidates deltas.
package edge

import (
	"container/list"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"
)

// Entry is one cached tile. Data==nil with Negative=true records "doesn't exist".
type Entry struct {
	Data     []byte
	CType    string
	Enc      string
	ETag     string
	CacheCtl string
	Fetched  time.Time
	Negative bool
}

type Disk struct {
	db    *sql.DB
	cap   int64
	size  atomic.Int64
	count atomic.Int64
	mu    sync.Mutex
	touch map[string]int64
}

func OpenDisk(dir string, capBytes int64) (*Disk, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "tiles.db")+"?_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS t(k TEXT PRIMARY KEY, data BLOB, ctype TEXT, enc TEXT, etag TEXT, cc TEXT, fetched INTEGER, atime INTEGER, size INTEGER, neg INTEGER) WITHOUT ROWID`,
		`CREATE INDEX IF NOT EXISTS t_atime ON t(atime)`,
		`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)`,
	} {
		if _, err := db.Exec(q); err != nil {
			return nil, err
		}
	}
	d := &Disk{db: db, cap: capBytes, touch: map[string]int64{}}
	var sz, n sql.NullInt64
	db.QueryRow(`SELECT sum(size), count(*) FROM t`).Scan(&sz, &n)
	d.size.Store(sz.Int64)
	d.count.Store(n.Int64)
	go d.loop()
	return d, nil
}

func (d *Disk) Get(k string) (*Entry, bool) {
	e := &Entry{}
	var f int64
	var neg int
	err := d.db.QueryRow(`SELECT data, ctype, enc, etag, cc, fetched, neg FROM t WHERE k=?`, k).Scan(&e.Data, &e.CType, &e.Enc, &e.ETag, &e.CacheCtl, &f, &neg)
	if err != nil {
		return nil, false
	}
	e.Fetched, e.Negative = time.Unix(f, 0), neg != 0
	d.mu.Lock()
	d.touch[k] = time.Now().Unix()
	d.mu.Unlock()
	return e, true
}

func (d *Disk) Has(k string) bool {
	var x int
	return d.db.QueryRow(`SELECT 1 FROM t WHERE k=?`, k).Scan(&x) == nil
}

func (d *Disk) Put(k string, e *Entry) error {
	var old sql.NullInt64
	d.db.QueryRow(`SELECT size FROM t WHERE k=?`, k).Scan(&old)
	neg := 0
	if e.Negative {
		neg = 1
	}
	_, err := d.db.Exec(`INSERT OR REPLACE INTO t(k,data,ctype,enc,etag,cc,fetched,atime,size,neg) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		k, e.Data, e.CType, e.Enc, e.ETag, e.CacheCtl, e.Fetched.Unix(), time.Now().Unix(), len(e.Data), neg)
	if err == nil {
		d.size.Add(int64(len(e.Data)) - old.Int64)
		if !old.Valid {
			d.count.Add(1)
		}
	}
	return err
}

// Touch marks a tile revalidated without rewriting it.
func (d *Disk) Touch(k string) {
	d.db.Exec(`UPDATE t SET fetched=? WHERE k=?`, time.Now().Unix(), k)
}

// Keys returns stored keys with a prefix (for revalidation), with etags.
func (d *Disk) Keys(prefix string, limit int) map[string]string {
	out := map[string]string{}
	rows, err := d.db.Query(`SELECT k, etag FROM t WHERE k >= ? AND k < ? AND neg=0 LIMIT ?`, prefix, prefix+"\xff", limit)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var k, e string
		rows.Scan(&k, &e)
		out[k] = e
	}
	return out
}

func (d *Disk) Meta(k string) string {
	var v string
	d.db.QueryRow(`SELECT v FROM meta WHERE k=?`, k).Scan(&v)
	return v
}

func (d *Disk) SetMeta(k, v string) { d.db.Exec(`INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)`, k, v) }

func (d *Disk) Full() bool { return d.size.Load() > d.cap*90/100 }

func (d *Disk) Stats() (int64, int64, int64) { return d.size.Load(), d.cap, d.count.Load() }

func (d *Disk) loop() {
	for range time.Tick(30 * time.Second) {
		d.mu.Lock()
		t := d.touch
		d.touch = map[string]int64{}
		d.mu.Unlock()
		if len(t) > 0 {
			tx, err := d.db.Begin()
			if err == nil {
				for k, ts := range t {
					tx.Exec(`UPDATE t SET atime=? WHERE k=?`, ts, k)
				}
				tx.Commit()
			}
		}
		for d.size.Load() > d.cap*95/100 {
			var freed, n sql.NullInt64
			d.db.QueryRow(`SELECT sum(size), count(*) FROM (SELECT size FROM t ORDER BY atime LIMIT 1000)`).Scan(&freed, &n)
			if n.Int64 == 0 {
				break
			}
			if _, err := d.db.Exec(`DELETE FROM t WHERE k IN (SELECT k FROM t ORDER BY atime LIMIT 1000)`); err != nil {
				break
			}
			d.size.Add(-freed.Int64)
			d.count.Add(-n.Int64)
		}
	}
}

// RAM is a byte-capped LRU.
type RAM struct {
	mu   sync.Mutex
	cap  int64
	size int64
	ll   *list.List
	m    map[string]*list.Element
	Hits atomic.Int64
}

type ramItem struct {
	k string
	e *Entry
	x time.Time // expiry (zero = none)
}

func NewRAM(capBytes int64) *RAM {
	return &RAM{cap: capBytes, ll: list.New(), m: map[string]*list.Element{}}
}

func (r *RAM) Get(k string) (*Entry, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	el, ok := r.m[k]
	if !ok {
		return nil, false
	}
	it := el.Value.(*ramItem)
	if !it.x.IsZero() && time.Now().After(it.x) {
		r.ll.Remove(el)
		delete(r.m, k)
		r.size -= int64(len(it.e.Data))
		return nil, false
	}
	r.ll.MoveToFront(el)
	r.Hits.Add(1)
	return it.e, true
}

func (r *RAM) Put(k string, e *Entry, ttl time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if el, ok := r.m[k]; ok {
		r.size -= int64(len(el.Value.(*ramItem).e.Data))
		r.ll.Remove(el)
	}
	var x time.Time
	if ttl > 0 {
		x = time.Now().Add(ttl)
	}
	r.m[k] = r.ll.PushFront(&ramItem{k, e, x})
	r.size += int64(len(e.Data))
	for r.size > r.cap && r.ll.Len() > 0 {
		el := r.ll.Back()
		it := el.Value.(*ramItem)
		r.ll.Remove(el)
		delete(r.m, it.k)
		r.size -= int64(len(it.e.Data))
	}
}

func (r *RAM) Stats() (int64, int64, int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.size, r.cap, r.ll.Len()
}

var errNotFound = errors.New("tile not found")
