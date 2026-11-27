// Package auth implements per-client API keys: random 32-byte secrets shown
// once, stored only as SHA-256 hashes, each with scopes and a rate limit.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"math/big"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/time/rate"
)

// Scopes.
const (
	ScopeTiles = "tiles:read"  // tiles, styles, tilejson, science endpoints
	ScopeSeed  = "seed"        // submit/cancel seed jobs
	ScopeAdmin = "admin"       // everything
	ScopePOIR  = "poi:read"    // read LAN-visible POI layers
	// "poi:write:<project>" / "poi:read:<project>" / "poi:write:*"
)

type Key struct {
	ID       int64     `json:"id"`
	Name     string    `json:"name"`
	Prefix   string    `json:"prefix"`
	Scopes   []string  `json:"scopes"`
	RPS      float64   `json:"rps"`
	Created  time.Time `json:"created"`
	LastUsed time.Time `json:"last_used,omitempty"`
	Revoked  bool      `json:"revoked"`
	Note     string    `json:"note,omitempty"`
	hash     string
}

func (k *Key) Has(scope string) bool {
	if k == nil {
		return false
	}
	for _, s := range k.Scopes {
		if s == ScopeAdmin || s == scope {
			return true
		}
		if strings.HasSuffix(s, ":*") && strings.HasPrefix(scope, strings.TrimSuffix(s, "*")) {
			return true
		}
		// poi:write:<p> implies poi:read:<p> and poi:read
		if strings.HasPrefix(s, "poi:write:") && (scope == ScopePOIR || scope == "poi:read:"+strings.TrimPrefix(s, "poi:write:")) {
			return true
		}
	}
	return false
}

type Store struct {
	db       *sql.DB
	mu       sync.RWMutex
	byHash   map[string]*Key
	limiters map[int64]*rate.Limiter
	used     map[int64]time.Time
	loaded   time.Time

	// LANOpenRead lets unauthenticated clients from LANNets read (viewer,
	// tiles, styles, LAN-visible POIs, search, science) without a key.
	LANOpenRead bool
	LANNets     []*net.IPNet
	AnonRPS     float64 // per client IP, normal reads
	ComputeRPS  float64 // per client IP, compute endpoints (viewshed, profiles, passes)

	anonMu   sync.Mutex
	anonLim  map[string]*anonEntry
	Usage    Usage

	hmacSecret []byte
	passkeys   map[string]*Passkey
	ipGrants   map[string]*IPGrant
	chalMu     sync.Mutex
	challenges map[string]*challengeEntry
	pairCodes  map[string]*pairCodeEntry
}

type anonEntry struct {
	read, compute *rate.Limiter
	seen          time.Time
	n             int64
}

// Usage counts anonymous (trusted-LAN) and keyed requests separately.
type Usage struct {
	mu                                        sync.Mutex
	AnonRequests, AnonDenied, AnonLimited     int64
	KeyedRequests, KeyedDenied, Unauthorized  int64
}

func (u *Usage) Add(f func(u *Usage)) { u.mu.Lock(); f(u); u.mu.Unlock() }

// UsageSnapshot returns counters plus the busiest anonymous client IPs.
func (s *Store) UsageSnapshot() map[string]any {
	s.Usage.mu.Lock()
	out := map[string]any{"anonymous_requests": s.Usage.AnonRequests, "anonymous_denied_scope": s.Usage.AnonDenied,
		"anonymous_rate_limited": s.Usage.AnonLimited, "keyed_requests": s.Usage.KeyedRequests,
		"keyed_denied_scope": s.Usage.KeyedDenied, "unauthorized": s.Usage.Unauthorized}
	s.Usage.mu.Unlock()
	type ipn struct {
		IP   string `json:"ip"`
		N    int64  `json:"requests"`
		Last string `json:"last_seen"`
	}
	var ips []ipn
	s.anonMu.Lock()
	for ip, e := range s.anonLim {
		ips = append(ips, ipn{ip, e.n, e.seen.UTC().Format(time.RFC3339)})
	}
	s.anonMu.Unlock()
	sort.Slice(ips, func(a, b int) bool { return ips[a].N > ips[b].N })
	if len(ips) > 20 {
		ips = ips[:20]
	}
	out["anonymous_clients"] = ips
	return out
}

// AnonKey is the principal used for trusted-LAN requests without a key:
// read-only scopes, never admin/seed/POI-write.
var AnonKey = &Key{ID: -1, Name: "anonymous (trusted LAN)", Prefix: "-", Scopes: []string{ScopeTiles, ScopePOIR}}

// Anonymous decides whether a keyless request from ip may proceed, applying the
// per-IP limiters (compute=true for expensive endpoints). ok=false, limited=true
// means trusted but over its rate.
func (s *Store) Anonymous(ip net.IP, compute bool) (ok, limited bool) {
	if !s.LANOpenRead || ip == nil || !s.IsLAN(ip) {
		return false, false
	}
	k := ip.String()
	s.anonMu.Lock()
	if s.anonLim == nil {
		s.anonLim = map[string]*anonEntry{}
	}
	e := s.anonLim[k]
	if e == nil {
		rr, cr := s.AnonRPS, s.ComputeRPS
		if rr <= 0 {
			rr = 400
		}
		if cr <= 0 {
			cr = 1
		}
		e = &anonEntry{read: rate.NewLimiter(rate.Limit(rr), int(rr*2)+10), compute: rate.NewLimiter(rate.Limit(cr), int(cr*3)+1)}
		s.anonLim[k] = e
		if len(s.anonLim) > 4096 { // prune idle clients
			for ip, x := range s.anonLim {
				if time.Since(x.seen) > time.Hour {
					delete(s.anonLim, ip)
				}
			}
		}
	}
	e.seen = time.Now()
	e.n++
	s.anonMu.Unlock()
	lim := e.read
	if compute {
		lim = e.compute
	}
	if !lim.Allow() {
		return false, true
	}
	return true, false
}

func Open(db *sql.DB) (*Store, error) {
	_, err := db.Exec(`CREATE TABLE IF NOT EXISTS api_keys(
		id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, prefix TEXT NOT NULL,
		hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, rps REAL NOT NULL DEFAULT 200,
		created INTEGER NOT NULL, last_used INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '')`)
	if err != nil {
		return nil, err
	}
	s := &Store{
		db: db, limiters: map[int64]*rate.Limiter{}, used: map[int64]time.Time{},
		passkeys: map[string]*Passkey{}, ipGrants: map[string]*IPGrant{},
		challenges: map[string]*challengeEntry{}, pairCodes: map[string]*pairCodeEntry{},
	}
	if err := s.initPasskeys(); err != nil {
		return nil, err
	}
	if err := s.reload(); err != nil {
		return nil, err
	}
	go s.flushUsage()
	return s, nil
}

func (s *Store) reload() error {
	rows, err := s.db.Query(`SELECT id,name,prefix,hash,scopes,rps,created,last_used,revoked,note FROM api_keys`)
	if err != nil {
		return err
	}
	defer rows.Close()
	m := map[string]*Key{}
	for rows.Next() {
		var k Key
		var sc string
		var c, lu int64
		var rv int
		if err := rows.Scan(&k.ID, &k.Name, &k.Prefix, &k.hash, &sc, &k.RPS, &c, &lu, &rv, &k.Note); err != nil {
			return err
		}
		k.Scopes = strings.Fields(strings.ReplaceAll(sc, ",", " "))
		k.Created = time.Unix(c, 0)
		if lu > 0 {
			k.LastUsed = time.Unix(lu, 0)
		}
		k.Revoked = rv != 0
		kk := k
		m[k.hash] = &kk
	}
	s.mu.Lock()
	s.byHash = m
	s.mu.Unlock()
	return s.reloadPasskeys()
}

func hash(secret string) string {
	h := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(h[:])
}

const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

func randomSecret(n int) string {
	var b strings.Builder
	max := big.NewInt(int64(len(alphabet)))
	for i := 0; i < n; i++ {
		v, _ := rand.Int(rand.Reader, max)
		b.WriteByte(alphabet[v.Int64()])
	}
	return b.String()
}

// Create issues a new key; the plaintext is returned once and never stored.
func (s *Store) Create(name string, scopes []string, rps float64, note string) (string, *Key, error) {
	if name == "" || len(scopes) == 0 {
		return "", nil, errors.New("name and scopes required")
	}
	if rps <= 0 {
		rps = 200
	}
	secret := "atk_" + randomSecret(40)
	res, err := s.db.Exec(`INSERT INTO api_keys(name,prefix,hash,scopes,rps,created,note) VALUES(?,?,?,?,?,?,?)`,
		name, secret[:10], hash(secret), strings.Join(scopes, " "), rps, time.Now().Unix(), note)
	if err != nil {
		return "", nil, err
	}
	id, _ := res.LastInsertId()
	s.reload()
	return secret, s.byID(id), nil
}

func (s *Store) byID(id int64) *Key {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, k := range s.byHash {
		if k.ID == id {
			return k
		}
	}
	return nil
}

func (s *Store) Revoke(id int64) error {
	if _, err := s.db.Exec(`UPDATE api_keys SET revoked=1 WHERE id=?`, id); err != nil {
		return err
	}
	return s.reload()
}

func (s *Store) Delete(id int64) error {
	if _, err := s.db.Exec(`DELETE FROM api_keys WHERE id=?`, id); err != nil {
		return err
	}
	return s.reload()
}

func (s *Store) List() []*Key {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Key, 0, len(s.byHash))
	for _, k := range s.byHash {
		out = append(out, k)
	}
	return out
}

// Secret extracts a presented key from header, bearer token, or query string
// (query param is for map libraries that cannot set headers).
func Secret(r *http.Request) string {
	if v := r.Header.Get("X-Atlas-Key"); v != "" {
		return v
	}
	if v := r.Header.Get("X-API-Key"); v != "" {
		return v
	}
	if v := r.Header.Get("Authorization"); strings.HasPrefix(v, "Bearer ") {
		return strings.TrimPrefix(v, "Bearer ")
	}
	if v := r.URL.Query().Get("key"); v != "" {
		return v
	}
	if c, err := r.Cookie("atlas_key"); err == nil {
		return c.Value
	}
	return ""
}

// Lookup resolves the key; returns nil if missing/invalid/revoked.
func (s *Store) Lookup(secret string) *Key {
	if !strings.HasPrefix(secret, "atk_") {
		return nil
	}
	h := hash(secret)
	s.mu.RLock()
	k := s.byHash[h]
	s.mu.RUnlock()
	if k == nil {
		// keys may be created by the CLI in another process: reload, throttled
		s.mu.Lock()
		stale := time.Since(s.loaded) > 5*time.Second
		if stale {
			s.loaded = time.Now()
		}
		s.mu.Unlock()
		if stale && s.reload() == nil {
			s.mu.RLock()
			k = s.byHash[h]
			s.mu.RUnlock()
		}
	}
	if k == nil || k.Revoked {
		return nil
	}
	return k
}

// Allow applies the per-key token bucket.
func (s *Store) Allow(k *Key) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	l := s.limiters[k.ID]
	if l == nil {
		l = rate.NewLimiter(rate.Limit(k.RPS), int(k.RPS*2)+10)
		s.limiters[k.ID] = l
	}
	s.used[k.ID] = time.Now()
	return l.Allow()
}

func (s *Store) flushUsage() {
	for range time.Tick(time.Minute) {
		s.mu.Lock()
		u := s.used
		s.used = map[int64]time.Time{}
		s.mu.Unlock()
		for id, t := range u {
			s.db.Exec(`UPDATE api_keys SET last_used=? WHERE id=?`, t.Unix(), id)
		}
		if len(u) > 0 {
			s.reload()
		}
	}
}

// ClientIP returns the real client address. Caddy (on loopback) sets X-Real-IP
// and X-Forwarded-For; those headers are trusted ONLY when the TCP peer is
// loopback. Requests arriving on atlasd's own HTTP/3 listener carry the UDP
// peer in RemoteAddr and any forwarded headers are ignored.
func ClientIP(r *http.Request) net.IP {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	ip := net.ParseIP(host)
	if ip != nil && ip.IsLoopback() {
		if xr := net.ParseIP(strings.TrimSpace(r.Header.Get("X-Real-IP"))); xr != nil {
			return xr
		}
		if xf := r.Header.Get("X-Forwarded-For"); xf != "" {
			parts := strings.Split(xf, ",")
			if p := net.ParseIP(strings.TrimSpace(parts[len(parts)-1])); p != nil {
				return p
			}
		}
	}
	return ip
}

func (s *Store) IsLAN(ip net.IP) bool {
	for _, n := range s.LANNets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}
