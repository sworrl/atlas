package server

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/paulmach/orb"
	"github.com/paulmach/orb/geojson"

	"github.com/sworrl/atlas/internal/auth"
	"github.com/sworrl/atlas/internal/gaz"
	"github.com/sworrl/atlas/internal/poi"
	"github.com/sworrl/atlas/internal/route"
	"github.com/sworrl/atlas/internal/seed"
	"github.com/sworrl/atlas/internal/store"
	"github.com/sworrl/atlas/internal/tiles"
	"github.com/sworrl/atlas/internal/users"
	"github.com/sworrl/atlas/internal/worksheets"
	"golang.org/x/time/rate"
)

type Server struct {
	Cfg     *Config
	Tiles   *tiles.Service
	Hot     *store.Hot
	Auth    *auth.Store
	Seed    *seed.Manager
	POI     *poi.Store
	Runner  *poi.Runner
	Gaz     *gaz.Gaz
	Route      *route.Service
	Worksheets *worksheets.Store
	Users      *users.Store
	Science http.Handler // mounted at /api/sci/ when available

	authLimMu sync.Mutex
	authLim   map[string]*rate.Limiter
	// Extra route registrations from optional modules (stream, edge, ...).
	Extra   []func(mux *http.ServeMux, need func(scope string, h http.HandlerFunc) http.HandlerFunc)
	started time.Time

	statsMu    sync.Mutex
	layerStats map[string]any
	statsAt    time.Time
	statsBusy  bool

	pubStatsMu   sync.Mutex
	pubStatsData map[string]any
	pubStatsAt   time.Time
	pubStatsBusy bool

	wxMu    sync.Mutex
	wxCache map[string]wxEntry
}

type wxEntry struct {
	at   time.Time
	data any
}

// refreshStats counts archive tiles in the background (slow on big archives).
func (s *Server) refreshStats() {
	st := map[string]any{}
	for id := range s.Tiles.Layers {
		if db := s.Tiles.DB(id); db != nil {
			n, b := db.Stats()
			st[id] = map[string]any{"tiles": n, "bytes": b, "by_zoom": db.ZoomCounts()}
		}
	}
	s.statsMu.Lock()
	s.layerStats, s.statsAt, s.statsBusy = st, time.Now(), false
	s.statsMu.Unlock()
}

type ctxKey struct{}
type ctxGrant struct{}
type ctxMethod struct{}

func keyFrom(r *http.Request) *auth.Key {
	k, _ := r.Context().Value(ctxKey{}).(*auth.Key)
	return k
}

func grantFrom(r *http.Request) *auth.IPGrant {
	g, _ := r.Context().Value(ctxGrant{}).(*auth.IPGrant)
	return g
}

func methodFrom(r *http.Request) string {
	m, _ := r.Context().Value(ctxMethod{}).(string)
	return m
}

// New wires everything from config.
func New(cfg *Config) (*Server, error) {
	s := &Server{Cfg: cfg, started: time.Now()}
	var err error
	s.Hot, err = store.OpenHot(cfg.HotPath, int64(cfg.HotCapGB*1e9))
	if err != nil {
		return nil, fmt.Errorf("hot cache: %w", err)
	}
	s.Tiles, err = tiles.New(cfg.DataDir, s.Hot, store.NewRAM(int64(cfg.RAMCacheGB*1e9)), cfg.Layers, cfg.Vectors)
	if err != nil {
		return nil, err
	}
	sdb, err := store.OpenSQLite(cfg.StateDB, 4)
	if err != nil {
		return nil, err
	}
	if s.Auth, err = auth.Open(sdb); err != nil {
		return nil, err
	}
	s.Auth.LANOpenRead = cfg.LANOpenRead
	s.Auth.AnonRPS, s.Auth.ComputeRPS = cfg.AnonRPS, cfg.ComputeRPS
	for _, c := range cfg.TrustedLAN {
		if _, n, err := net.ParseCIDR(c); err == nil {
			s.Auth.LANNets = append(s.Auth.LANNets, n)
		}
	}
	if s.Seed, err = seed.NewManager(sdb, s.Tiles, cfg.MaxSeedJobs); err != nil {
		return nil, err
	}
	if s.POI, err = poi.Open(sdb); err != nil {
		return nil, err
	}
	insecure := &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
	if s.Runner, err = poi.NewRunner(s.POI, &http.Client{Timeout: 60 * time.Second}, insecure); err != nil {
		return nil, err
	}
	if cfg.GazDB != "" {
		gdb, err := store.OpenSQLite(cfg.GazDB, 4)
		if err == nil {
			s.Gaz, _ = gaz.Open(gdb)
		}
	}
	s.Route, _ = route.Open(sdb)
	wsStore, err := worksheets.Open(sdb, cfg.WorksheetSeedsDir)
	if err != nil {
		return nil, fmt.Errorf("worksheets: %w", err)
	}
	if err := wsStore.EnsureSeeds(); err != nil {
		return nil, fmt.Errorf("worksheets seed: %w", err)
	}
	s.Worksheets = wsStore
	masterKeyPath := cfg.PQMasterKeyPath
	if masterKeyPath == "" && cfg.StateDB != "" && cfg.StateDB != ":memory:" {
		masterKeyPath = filepath.Join(filepath.Dir(cfg.StateDB), "pq_vault.key")
	}
	if s.Users, err = users.Open(sdb, masterKeyPath); err != nil {
		return nil, fmt.Errorf("users: %w", err)
	}
	go s.autoSeedCurrentPosition()
	return s, nil
}

// autoSeedCurrentPosition checks the live RV / BeaconFix position in
// spectranode.position (or spectranode.station) shortly after startup and
// queues a local high-res seed pyramid (z10-z17) around that location if not
// already cached, so zooming in on the local LAN is always instant.
func (s *Server) autoSeedCurrentPosition() {
	time.Sleep(8 * time.Second)
	if s.POI == nil || s.Seed == nil {
		return
	}
	var lon, lat float64
	var foundPos bool
	for _, lid := range []string{"spectranode.position", "spectranode.station"} {
		fc := s.POI.Features(lid, poi.Query{Limit: 1})
		if fc != nil && len(fc.Features) > 0 {
			c := fc.Features[0].Geometry.Bound().Center()
			if c[0] != 0 || c[1] != 0 {
				lon, lat = c[0], c[1]
				foundPos = true
				break
			}
		}
	}
	if !foundPos {
		return
	}
	// Check if z15 tile at current position is already in bulk archive
	tx, ty := tiles.LonLatToTile(lon, lat, 15)
	if db := s.Tiles.DB("esri-clarity"); db != nil && db.Has(15, tx, ty) {
		return
	}
	log.Printf("auto-seed: queueing local z10-z17 tile pyramid around live position (%.4f, %.4f)", lat, lon)
	_, _ = s.Seed.Submit(seed.Spec{
		Name:     "auto-local-pyramid",
		Layers:   []string{"esri-clarity", "usgs-imagery", "usgs-topo", "terrain-global"},
		MinZoom:  10,
		MaxZoom:  17,
		Center:   []float64{lon, lat},
		RadiusKm: 25,
		Priority: 2,
		Workers:  8,
		Owner:    "auto-seed",
	})
}

// --- middleware ---

func cors(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Headers", "X-Atlas-Key, X-API-Key, Authorization, Content-Type, If-None-Match, X-Atlas-No-IP-Grant")
	h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
	h.Set("Access-Control-Max-Age", "86400")
}

// need returns middleware requiring scope (or a function computing it).
func (s *Server) need(scope string, h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		k, grant, method := s.Auth.LookupRequest(r)
		if k == nil {
			// Anonymous read from the trusted LAN: read-only scopes only.
			if anonScope(scope) {
				ok, limited := s.Auth.Anonymous(auth.ClientIP(r), isCompute(r.URL.Path))
				if ok {
					s.Auth.Usage.Add(func(u *auth.Usage) { u.AnonRequests++ })
					ctx := context.WithValue(r.Context(), ctxKey{}, auth.AnonKey)
					ctx = context.WithValue(ctx, ctxMethod{}, "anonymous-lan")
					h(w, r.WithContext(ctx))
					return
				}
				if limited {
					s.Auth.Usage.Add(func(u *auth.Usage) { u.AnonLimited++ })
					w.Header().Set("Retry-After", "1")
					httpErr(w, 429, "rate limit exceeded (anonymous LAN client)")
					return
				}
			} else if s.Auth.IsLAN(auth.ClientIP(r)) {
				s.Auth.Usage.Add(func(u *auth.Usage) { u.AnonDenied++ })
			}
			s.Auth.Usage.Add(func(u *auth.Usage) { u.Unauthorized++ })
			httpErr(w, 401, "API key required (X-Atlas-Key header, Authorization: Bearer, or ?key=)")
			return
		}
		s.Auth.Usage.Add(func(u *auth.Usage) { u.KeyedRequests++ })
		if !s.Auth.Allow(k) {
			w.Header().Set("Retry-After", "1")
			httpErr(w, 429, "rate limit exceeded")
			return
		}
		if scope != "" && !k.Has(scope) {
			s.Auth.Usage.Add(func(u *auth.Usage) { u.KeyedDenied++ })
			httpErr(w, 403, "key lacks scope "+scope)
			return
		}
		ctx := context.WithValue(r.Context(), ctxKey{}, k)
		ctx = context.WithValue(ctx, ctxGrant{}, grant)
		ctx = context.WithValue(ctx, ctxMethod{}, method)
		h(w, r.WithContext(ctx))
	}
}

// anonScope: scopes a keyless trusted-LAN client may use. "" is used by POI
// handlers that do their own per-layer read/write checks (anonymous gets
// poi:read only, so writes are refused there).
func anonScope(scope string) bool {
	return scope == auth.ScopeTiles || scope == auth.ScopePOIR || scope == ""
}

// isCompute marks endpoints that do real work per request (tighter anonymous limit).
func isCompute(p string) bool {
	for _, pre := range []string{"/api/sci/rf/", "/api/sci/horizon", "/api/sci/sats/passes", "/api/sci/geoid/grid", "/api/route"} {
		if strings.HasPrefix(p, pre) {
			return true
		}
	}
	return false
}

func httpErr(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	enc.Encode(v)
}

func parseZXY(r *http.Request) (z, x, y int, ext string, err error) {
	z, e1 := strconv.Atoi(r.PathValue("z"))
	x, e2 := strconv.Atoi(r.PathValue("x"))
	ys := r.PathValue("y")
	if i := strings.IndexByte(ys, '.'); i > 0 {
		ext = ys[i+1:]
		ys = ys[:i]
	}
	y, e3 := strconv.Atoi(ys)
	if e1 != nil || e2 != nil || e3 != nil {
		err = errors.New("bad tile coordinates")
	}
	return
}

// Handler builds the route table.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	T := auth.ScopeTiles

	// public
	mux.HandleFunc("GET /api/health", s.health)
	mux.Handle("GET /fonts/", http.StripPrefix("/fonts/", static(filepath.Join(s.Cfg.WebDir, "fonts"), 30*24*time.Hour)))
	mux.Handle("GET /sprites/", http.StripPrefix("/sprites/", static(filepath.Join(s.Cfg.WebDir, "sprites"), 7*24*time.Hour)))
	if s.Cfg.ScienceDir != "" {
		mux.Handle("GET /science/", http.StripPrefix("/science/", static(s.Cfg.ScienceDir, time.Hour)))
	}
	mux.Handle("GET /", static(s.Cfg.WebDir, 10*time.Minute))

	// tiles
	mux.HandleFunc("GET /tiles/{layer}/{z}/{x}/{y}", s.need(T, s.rasterTile))
	mux.HandleFunc("GET /tiles/{layerjson}", s.need(T, s.rasterTileJSON))
	mux.HandleFunc("GET /terrain/{z}/{x}/{y}", s.need(T, func(w http.ResponseWriter, r *http.Request) {
		r.SetPathValue("layer", "terrain")
		s.rasterTile(w, r)
	}))
	mux.HandleFunc("GET /terrain.json", s.need(T, func(w http.ResponseWriter, r *http.Request) {
		r.SetPathValue("layerjson", "terrain.json")
		s.rasterTileJSON(w, r)
	}))
	mux.HandleFunc("GET /v/{set}/{z}/{x}/{y}", s.need(T, s.vectorTile))
	mux.HandleFunc("GET /v/{setjson}", s.need(T, s.vectorTileJSON))
	mux.HandleFunc("GET /styles/{name}", s.need(T, s.style))
	mux.HandleFunc("GET /api/layers", s.need(T, s.catalog))
	mux.HandleFunc("GET /api/frames/{layer}", s.need(T, s.frames))
	mux.HandleFunc("GET /api/elevation", s.need(T, s.elevation))
	mux.HandleFunc("POST /api/elevation", s.need(T, s.elevation))
	mux.HandleFunc("GET /api/search", s.need(T, s.search))
	mux.HandleFunc("GET /api/reverse", s.need(T, s.reverse))
	mux.HandleFunc("GET /api/peaks", s.need(T, s.peaks))
	mux.HandleFunc("GET /api/airports/nearby", s.need(T, s.airportsNearby))
	mux.HandleFunc("GET /api/forecast", s.need(T, s.forecast))
	mux.HandleFunc("GET /api/route", s.need(T, s.routeGet))
	mux.HandleFunc("POST /api/route", s.need(T, s.routePost))
	mux.HandleFunc("GET /api/route/field", s.need(T, s.routeField))
	mux.HandleFunc("POST /api/route/field", s.need(T, s.routeField))
	mux.HandleFunc("POST /api/route/matrix", s.need(T, s.routeMatrix))

	// collaborative LAN worksheets (/w/{id}, config-driven shortcuts, /api/worksheets/...)
	for shortPath, targetID := range s.Cfg.WorksheetShortcuts {
		cleanShort := strings.TrimLeft(strings.TrimSpace(shortPath), "/")
		if cleanShort != "" && targetID != "" && cleanShort != "w" && cleanShort != "api" {
			mux.HandleFunc("GET /"+cleanShort, s.worksheetShortcutRedirect(targetID))
		}
	}
	mux.HandleFunc("GET /w/{id}", s.worksheetRedirect)
	mux.HandleFunc("GET /api/worksheets", s.needLANOrKey(s.worksheetsList))
	mux.HandleFunc("POST /api/worksheets", s.needLANOrKey(s.worksheetsCreate))
	mux.HandleFunc("GET /api/worksheets/{id}", s.needLANOrKey(s.worksheetsGet))
	mux.HandleFunc("PUT /api/worksheets/{id}", s.needLANOrKey(s.worksheetsPut))
	mux.HandleFunc("PATCH /api/worksheets/{id}/entries/{itemId}", s.needLANOrKey(s.worksheetsPatchEntry))
	mux.HandleFunc("PATCH /api/worksheets/{id}/anchors/{anchorId}", s.needLANOrKey(s.worksheetsPatchAnchor))
	mux.HandleFunc("POST /api/worksheets/{id}/items", s.needLANOrKey(s.worksheetsAddItem))
	mux.HandleFunc("PATCH /api/worksheets/{id}/items/{itemId}", s.needLANOrKey(s.worksheetsUpdateItem))
	mux.HandleFunc("DELETE /api/worksheets/{id}/items/{itemId}", s.needLANOrKey(s.worksheetsDeleteItem))
	mux.HandleFunc("POST /api/worksheets/{id}/restricted", s.needLANOrKey(s.worksheetsAddRestricted))
	mux.HandleFunc("POST /api/worksheets/{id}/reset", s.needLANOrKey(s.worksheetsReset))
	mux.HandleFunc("GET /api/worksheets/{id}/stream", s.needLANOrKey(s.worksheetsStream))
	mux.HandleFunc("GET /api/storage/stats", s.need(T, s.storageStats))
	mux.HandleFunc("GET /api/storage/public", s.storagePublic)
	mux.HandleFunc("GET /api/suite", s.need("", s.suiteStatus))
	mux.HandleFunc("POST /api/suite/beaconfix", s.need("", s.suiteBeaconFix))
	mux.HandleFunc("GET /api/whoami", s.need("", s.whoami))

	// passkey & cryptographic IP binding
	mux.HandleFunc("GET /api/auth/passkey/status", s.passkeyStatus)
	mux.HandleFunc("POST /api/auth/passkey/register/begin", s.passkeyRegisterBegin)
	mux.HandleFunc("POST /api/auth/passkey/register/finish", s.passkeyRegisterFinish)
	mux.HandleFunc("POST /api/auth/passkey/login/begin", s.passkeyLoginBegin)
	mux.HandleFunc("POST /api/auth/passkey/login/finish", s.passkeyLoginFinish)
	mux.HandleFunc("POST /api/auth/passkey/bind-ip", s.passkeyBindIP)
	mux.HandleFunc("DELETE /api/auth/passkey/bind-ip", s.passkeyUnbindIP)
	mux.HandleFunc("POST /api/auth/passkey/pair-code", s.passkeyPairCode)
	mux.HandleFunc("POST /api/auth/passkey/pair-redeem", s.passkeyPairRedeem)
	mux.HandleFunc("DELETE /api/auth/passkey/{id}", s.need(auth.ScopeAdmin, s.passkeyDelete))
	mux.HandleFunc("OPTIONS /api/auth/passkey/", func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		w.WriteHeader(204)
	})

	// registered user accounts & post-quantum encrypted vaults (guests stay local-only)
	mux.HandleFunc("GET /api/account/me", s.accountMe)
	mux.HandleFunc("POST /api/account/register", s.accountRegister)
	mux.HandleFunc("POST /api/account/login", s.accountLogin)
	mux.HandleFunc("POST /api/account/logout", s.accountLogout)
	mux.HandleFunc("POST /api/account/password", s.needUser(s.accountChangePassword))
	mux.HandleFunc("POST /api/account/recover", s.accountRecover)
	mux.HandleFunc("POST /api/account/rotate-kem", s.needUser(s.accountRotateKEM))
	mux.HandleFunc("DELETE /api/account/sessions/{sid}", s.needUser(s.accountRevokeSession))
	mux.HandleFunc("DELETE /api/account", s.needUser(s.accountDelete))
	mux.HandleFunc("GET /api/account/vault", s.needUser(s.accountVaultGet))
	mux.HandleFunc("PUT /api/account/vault", s.needUser(s.accountVaultPut))
	mux.HandleFunc("DELETE /api/account/vault", s.needUser(s.accountVaultDelete))
	mux.HandleFunc("OPTIONS /api/account/", func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		w.WriteHeader(204)
	})

	// seeding
	mux.HandleFunc("GET /api/seed", s.need(T, func(w http.ResponseWriter, r *http.Request) { writeJSON(w, s.Seed.List()) }))
	mux.HandleFunc("GET /api/seed/{id}", s.need(T, s.seedGet))
	mux.HandleFunc("POST /api/seed", s.need(auth.ScopeSeed, s.seedPost))
	mux.HandleFunc("POST /api/seed/estimate", s.need(auth.ScopeSeed, s.seedEstimate))
	mux.HandleFunc("DELETE /api/seed/{id}", s.need(auth.ScopeSeed, s.seedCancel))

	// POI
	mux.HandleFunc("GET /api/poi/layers", s.need(auth.ScopePOIR, s.poiLayers))
	mux.HandleFunc("GET /api/poi/nearby", s.need(auth.ScopePOIR, s.poiNearby))
	mux.HandleFunc("POST /api/poi/corridor", s.need(auth.ScopePOIR, s.poiCorridor))
	mux.HandleFunc("GET /api/poi/layers/{id}", s.need("", s.poiLayerGet))
	mux.HandleFunc("PUT /api/poi/layers/{id}", s.need("", s.poiLayerPut))
	mux.HandleFunc("DELETE /api/poi/layers/{id}", s.need("", s.poiLayerDelete))
	mux.HandleFunc("GET /api/poi/layers/{id}/features", s.need("", s.poiFeaturesGet))
	mux.HandleFunc("GET /api/poi/layers/{id}/features/{fid}", s.need("", s.poiFeatureGet))
	mux.HandleFunc("PUT /api/poi/layers/{id}/features", s.need("", s.poiFeaturesPut))
	mux.HandleFunc("POST /api/poi/layers/{id}/features", s.need("", s.poiFeaturesPut))
	mux.HandleFunc("DELETE /api/poi/layers/{id}/features/{fid}", s.need("", s.poiFeatureDelete))
	mux.HandleFunc("GET /poi/tiles/{id}/{z}/{x}/{y}", s.need("", s.poiTile))
	mux.HandleFunc("GET /api/poi/stream", s.need(auth.ScopePOIR, s.poiStream))
	mux.HandleFunc("GET /api/poi/adapters", s.need(auth.ScopePOIR, s.adaptersList))
	mux.HandleFunc("GET /api/poi/transforms", s.need(auth.ScopePOIR, func(w http.ResponseWriter, r *http.Request) { writeJSON(w, poi.Transforms()) }))
	mux.HandleFunc("PUT /api/poi/adapters/{id}", s.need("", s.adapterPut))
	mux.HandleFunc("DELETE /api/poi/adapters/{id}", s.need("", s.adapterDelete))

	// admin
	mux.HandleFunc("GET /api/admin/keys", s.need(auth.ScopeAdmin, s.keysList))
	mux.HandleFunc("POST /api/admin/keys", s.need(auth.ScopeAdmin, s.keysCreate))
	mux.HandleFunc("POST /api/admin/keys/{id}/revoke", s.need(auth.ScopeAdmin, s.keysRevoke))
	mux.HandleFunc("DELETE /api/admin/keys/{id}", s.need(auth.ScopeAdmin, s.keysDelete))
	mux.HandleFunc("POST /api/admin/hot/purge", s.need(auth.ScopeAdmin, s.hotPurge))
	mux.HandleFunc("POST /api/admin/storage/compact", s.need(auth.ScopeAdmin, s.storageCompact))
	mux.HandleFunc("GET /api/admin/stats", s.need(auth.ScopeAdmin, s.adminStats))
	mux.HandleFunc("GET /metrics", s.need(auth.ScopeAdmin, s.metrics))

	for _, f := range s.Extra {
		f(mux, s.need)
	}
	if s.Science != nil {
		mux.Handle("GET /api/sci/", s.need(T, http.StripPrefix("/api/sci", s.Science).ServeHTTP))
	}
	return logRequests(mux)
}

func logRequests(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeHTTP(w, r)
	})
}

func static(dir string, maxAge time.Duration) http.Handler {
	fs := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		w.Header().Set("Cache-Control", fmt.Sprintf("public, max-age=%d", int(maxAge.Seconds())))
		fs.ServeHTTP(w, r)
	})
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	cors(w)
	hs := s.Hot.Stats()
	out := map[string]any{
		"status": "ok", "uptime_s": int(time.Since(s.started).Seconds()),
		"hot_cache": map[string]any{"bytes": hs.Bytes, "cap": hs.Cap, "entries": hs.Entries},
		"vectors":   map[string]bool{},
	}
	for _, id := range s.Tiles.VOrder {
		out["vectors"].(map[string]bool)[id] = s.Tiles.VectorAvailable(id)
	}
	writeJSON(w, out)
}

func (s *Server) whoami(w http.ResponseWriter, r *http.Request) {
	k := keyFrom(r)
	ip := auth.ClientIP(r)
	ipStr := ""
	if ip != nil {
		ipStr = ip.String()
	}
	grant := grantFrom(r)
	if grant == nil && r.Header.Get("X-Atlas-No-IP-Grant") == "" {
		_, grant = s.Auth.LookupIPGrant(ip)
	}
	out := map[string]any{
		"name":         k.Name,
		"prefix":       k.Prefix,
		"scopes":       k.Scopes,
		"rps":          k.RPS,
		"client_ip":    ipStr,
		"is_lan":       s.Auth.IsLAN(ip),
		"auth_method":  methodFrom(r),
		"has_passkeys": s.Auth.HasPasskeys(),
	}
	if grant != nil {
		out["ip_grant"] = grant
	}
	writeJSON(w, out)
}

func rpIDFromRequest(r *http.Request, publicURL string) string {
	if orig := r.Header.Get("Origin"); orig != "" {
		if u, err := url.Parse(orig); err == nil && u.Hostname() != "" {
			return u.Hostname()
		}
	}
	if r.Host != "" {
		h, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			h = r.Host
		}
		if h != "" && !strings.HasPrefix(h, "127.") {
			return h
		}
	}
	if u, err := url.Parse(publicURL); err == nil && u.Hostname() != "" {
		return u.Hostname()
	}
	return "localhost"
}

func setAuthCookies(w http.ResponseWriter, keySecret, ipProof string) {
	if keySecret != "" {
		http.SetCookie(w, &http.Cookie{
			Name:     "atlas_key",
			Value:    keySecret,
			Path:     "/",
			MaxAge:   365 * 86400,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})
	}
	if ipProof != "" {
		http.SetCookie(w, &http.Cookie{
			Name:     "atlas_ip_proof",
			Value:    ipProof,
			Path:     "/",
			MaxAge:   30 * 86400,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
	}
}

func (s *Server) passkeyStatus(w http.ResponseWriter, r *http.Request) {
	cors(w)
	ip := auth.ClientIP(r)
	ipStr := ""
	if ip != nil {
		ipStr = ip.String()
	}
	k, grant, method := s.Auth.LookupRequest(r)
	if grant == nil && r.Header.Get("X-Atlas-No-IP-Grant") == "" {
		_, grant = s.Auth.LookupIPGrant(ip)
	}
	isLAN := s.Auth.IsLAN(ip)
	out := map[string]any{
		"client_ip":    ipStr,
		"is_lan":       isLAN,
		"has_passkeys": s.Auth.HasPasskeys(),
		"auth_method":  method,
		"can_register": isLAN || (k != nil && k.Has(auth.ScopeAdmin)),
	}
	if grant != nil {
		out["ip_grant"] = grant
	}
	if (k != nil && k.Has(auth.ScopeAdmin)) || isLAN {
		out["passkeys"] = s.Auth.ListPasskeys()
	}
	writeJSON(w, out)
}

func (s *Server) passkeyRegisterBegin(w http.ResponseWriter, r *http.Request) {
	cors(w)
	var req struct {
		Name     string `json:"name"`
		PairCode string `json:"pair_code"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req)
	ip := auth.ClientIP(r)
	k, _, _ := s.Auth.LookupRequest(r)
	allowed := s.Auth.IsLAN(ip) || (k != nil && k.Has(auth.ScopeAdmin)) || s.Auth.CheckPairCode(req.PairCode)
	if !allowed {
		httpErr(w, 403, "Passkey registration requires trusted LAN, an existing admin key, or a 6-digit pairing code")
		return
	}
	rpID := rpIDFromRequest(r, s.Cfg.PublicURL)
	writeJSON(w, s.Auth.BeginRegistration(rpID, req.Name))
}

func (s *Server) passkeyRegisterFinish(w http.ResponseWriter, r *http.Request) {
	cors(w)
	var req auth.RegisterFinishReq
	if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	ip := auth.ClientIP(r)
	ipStr := ""
	if ip != nil {
		ipStr = ip.String()
	}
	k, _, _ := s.Auth.LookupRequest(r)
	allowed := s.Auth.IsLAN(ip) || (k != nil && k.Has(auth.ScopeAdmin)) || s.Auth.ConsumePairCode(req.PairCode)
	if !allowed {
		httpErr(w, 403, "Passkey registration not authorized")
		return
	}
	rpID := rpIDFromRequest(r, s.Cfg.PublicURL)
	res, err := s.Auth.FinishRegistration(rpID, ipStr, r.UserAgent(), req)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	setAuthCookies(w, res.Key, res.IPProof)
	writeJSON(w, res)
}

func (s *Server) passkeyLoginBegin(w http.ResponseWriter, r *http.Request) {
	cors(w)
	rpID := rpIDFromRequest(r, s.Cfg.PublicURL)
	opts, err := s.Auth.BeginLogin(rpID)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	writeJSON(w, opts)
}

func (s *Server) passkeyLoginFinish(w http.ResponseWriter, r *http.Request) {
	cors(w)
	var req auth.LoginFinishReq
	if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	ip := auth.ClientIP(r)
	ipStr := ""
	if ip != nil {
		ipStr = ip.String()
	}
	rpID := rpIDFromRequest(r, s.Cfg.PublicURL)
	res, err := s.Auth.FinishLogin(rpID, ipStr, r.UserAgent(), req)
	if err != nil {
		httpErr(w, 401, err.Error())
		return
	}
	setAuthCookies(w, res.Key, res.IPProof)
	writeJSON(w, res)
}

func (s *Server) passkeyBindIP(w http.ResponseWriter, r *http.Request) {
	cors(w)
	k, grant, _ := s.Auth.LookupRequest(r)
	if k == nil || k.ID <= 0 {
		httpErr(w, 401, "Sign in with a Passkey or API key first to bind your IP")
		return
	}
	ip := auth.ClientIP(r)
	if ip == nil {
		httpErr(w, 400, "Could not determine client IP")
		return
	}
	credID := ""
	if grant != nil {
		credID = grant.CredID
	}
	if credID == "" {
		if pk := s.Auth.PasskeyByKeyID(k.ID); pk != nil {
			credID = pk.CredID
		}
	}
	if credID == "" {
		pks := s.Auth.ListPasskeys()
		if len(pks) > 0 {
			credID = pks[0].CredID
		}
	}
	if credID == "" {
		httpErr(w, 400, "No passkey linked yet — link a passkey first")
		return
	}
	newGrant, proof, err := s.Auth.BindIP(ip.String(), credID, k.ID, "rebind", r.UserAgent())
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	setAuthCookies(w, "", proof)
	writeJSON(w, map[string]any{"ip_grant": newGrant})
}

func (s *Server) passkeyUnbindIP(w http.ResponseWriter, r *http.Request) {
	cors(w)
	ip := auth.ClientIP(r)
	targetIP := r.URL.Query().Get("ip")
	k, _, _ := s.Auth.LookupRequest(r)
	if targetIP == "" && ip != nil {
		targetIP = ip.String()
	}
	if targetIP != "" && ip != nil && targetIP != ip.String() && (k == nil || !k.Has(auth.ScopeAdmin)) {
		httpErr(w, 403, "admin scope required to unbind another IP")
		return
	}
	if err := s.Auth.UnbindIP(targetIP); err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	if ip != nil && targetIP == ip.String() {
		http.SetCookie(w, &http.Cookie{
			Name: "atlas_ip_proof", Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: true,
		})
	}
	writeJSON(w, map[string]string{"status": "unbound", "ip": targetIP})
}

func (s *Server) passkeyPairCode(w http.ResponseWriter, r *http.Request) {
	cors(w)
	ip := auth.ClientIP(r)
	k, _, _ := s.Auth.LookupRequest(r)
	if !s.Auth.IsLAN(ip) && (k == nil || k.ID <= 0) {
		httpErr(w, 401, "Sign in or connect from the home network to generate a pairing code")
		return
	}
	by := "lan"
	if k != nil {
		by = k.Name
	}
	code, exp := s.Auth.CreatePairCode(by)
	writeJSON(w, map[string]any{"code": code, "expires": exp})
}

func (s *Server) passkeyPairRedeem(w http.ResponseWriter, r *http.Request) {
	cors(w)
	var req struct {
		Code string `json:"code"`
		Name string `json:"name"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	ip := auth.ClientIP(r)
	ipStr := ""
	if ip != nil {
		ipStr = ip.String()
	}
	res, err := s.Auth.RedeemPairDevice(req.Code, req.Name, ipStr, r.UserAgent())
	if err != nil {
		httpErr(w, 401, err.Error())
		return
	}
	setAuthCookies(w, res.Key, res.IPProof)
	writeJSON(w, res)
}

func (s *Server) passkeyDelete(w http.ResponseWriter, r *http.Request) {
	if err := s.Auth.DeletePasskey(r.PathValue("id")); err != nil {
		httpErr(w, 404, err.Error())
		return
	}
	writeJSON(w, map[string]string{"status": "deleted"})
}

// --- tiles ---

func etagOf(b []byte) string {
	h := fnv.New64a()
	h.Write(b)
	return fmt.Sprintf("\"%x-%d\"", h.Sum64(), len(b))
}

// sendTile writes a tile with ETag/304 and cache headers. Versioned URLs (?v=)
// and frame-addressed tiles are immutable; live tiles get stale-while-revalidate.
func sendTile(w http.ResponseWriter, r *http.Request, b []byte, ct, enc string, maxAge, swr int, immutable bool) {
	et := etagOf(b)
	h := w.Header()
	h.Set("ETag", et)
	switch {
	case immutable || r.URL.Query().Get("v") != "":
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	case swr > 0:
		h.Set("Cache-Control", fmt.Sprintf("public, max-age=%d, stale-while-revalidate=%d", maxAge, swr))
	default:
		h.Set("Cache-Control", fmt.Sprintf("public, max-age=%d", maxAge))
	}
	if inm := r.Header.Get("If-None-Match"); inm != "" && strings.Contains(inm, et) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", ct)
	if enc != "" {
		h.Set("Content-Encoding", enc)
	}
	h.Set("Content-Length", strconv.Itoa(len(b)))
	w.Write(b)
}

func (s *Server) rasterTile(w http.ResponseWriter, r *http.Request) {
	z, x, y, _, err := parseZXY(r)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	t, err := s.Tiles.RasterTile(r.Context(), r.PathValue("layer"), r.URL.Query().Get("t"), z, x, y)
	if err != nil {
		if errors.Is(err, tiles.ErrNotFound) {
			w.Header().Set("Cache-Control", "public, max-age=3600")
			w.WriteHeader(404)
			return
		}
		if strings.HasPrefix(err.Error(), "unknown layer") {
			httpErr(w, 404, err.Error())
			return
		}
		if strings.HasPrefix(err.Error(), "bad frame") {
			httpErr(w, 400, err.Error())
			return
		}
		httpErr(w, 502, err.Error())
		return
	}
	sendTile(w, r, t.Data, t.ContentType, "", t.MaxAge, t.SWR, t.Immutable)
}

func (s *Server) frames(w http.ResponseWriter, r *http.Request) {
	l := s.Tiles.Layers[r.PathValue("layer")]
	if l == nil || l.Time == nil {
		httpErr(w, 404, "not a time-dimensioned layer")
		return
	}
	n, _ := strconv.Atoi(r.URL.Query().Get("n"))
	writeJSON(w, map[string]any{"layer": l.ID, "step_s": l.Time.StepS, "format": l.Time.Format,
		"frames": l.Frames(time.Now(), n), "tiles": fmt.Sprintf("/tiles/%s/{z}/{x}/{y}.%s?t={frame}", l.ID, l.Format)})
}

func (s *Server) vectorTile(w http.ResponseWriter, r *http.Request) {
	z, x, y, _, err := parseZXY(r)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	b, enc, err := s.Tiles.Vector(r.Context(), r.PathValue("set"), z, x, y)
	if err != nil {
		if errors.Is(err, tiles.ErrNotFound) {
			w.WriteHeader(204)
			return
		}
		httpErr(w, 404, err.Error())
		return
	}
	sendTile(w, r, b, "application/x-protobuf", enc, 7*86400, 0, false)
}

func (s *Server) base(r *http.Request) string {
	// A trusted proxy (e.g. SpectraNode's console, which holds the key
	// server-side) tells us the public base it serves atlas under.
	if b := r.Header.Get("X-Atlas-Base"); b != "" && keyFrom(r) != nil {
		return strings.TrimRight(b, "/")
	}
	if r.Host != "" && !strings.HasPrefix(r.Host, "127.") && !strings.HasPrefix(r.Host, "localhost") {
		return "https://" + r.Host
	}
	return strings.TrimRight(s.Cfg.PublicURL, "/")
}

// keyQuery returns "?key=..." when the caller used a query/cookie key so
// generated URLs keep working for libraries that cannot set headers.
// The key is only echoed when the client itself put it in the query string or
// cookie (it already holds it). Header-authenticated callers (proxies) never get
// their key embedded, so it cannot leak to browsers behind them.
func keyQuery(r *http.Request) string {
	if r.Header.Get("X-Atlas-Base") != "" {
		return ""
	}
	k := r.URL.Query().Get("key")
	if k == "" {
		if c, err := r.Cookie("atlas_key"); err == nil {
			k = c.Value
		}
	}
	if k != "" {
		return "?key=" + url.QueryEscape(k)
	}
	return ""
}

func (s *Server) rasterTileJSON(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("layerjson")
	if !strings.HasSuffix(name, ".json") {
		httpErr(w, 404, "not found")
		return
	}
	id := strings.TrimSuffix(name, ".json")
	l := s.Tiles.Layers[id]
	if l == nil {
		httpErr(w, 404, "unknown layer")
		return
	}
	tj := map[string]any{
		"tilejson": "3.0.0", "name": l.Name, "description": l.Description, "attribution": l.Attribution,
		"scheme": "xyz", "minzoom": l.MinZoom, "maxzoom": l.MaxZoom, "tileSize": 256, "format": l.Format,
		"tiles": []string{fmt.Sprintf("%s/tiles/%s/{z}/{x}/{y}.%s%s", s.base(r), id, l.Format, keyQuery(r))},
	}
	if l.Encoding != "" {
		tj["encoding"] = l.Encoding
	}
	if len(l.Bounds) == 4 {
		tj["bounds"] = l.Bounds
	}
	writeJSON(w, tj)
}

func (s *Server) vectorTileJSON(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("setjson")
	id := strings.TrimSuffix(name, ".json")
	v := s.Tiles.Vectors[id]
	if v == nil || !strings.HasSuffix(name, ".json") {
		httpErr(w, 404, "unknown vector set")
		return
	}
	b, err := s.Tiles.VectorMeta(r.Context(), id)
	if err != nil {
		httpErr(w, 503, "vector set not available yet: "+err.Error())
		return
	}
	var tj map[string]any
	json.Unmarshal(b, &tj)
	tj["tiles"] = []string{fmt.Sprintf("%s/v/%s/{z}/{x}/{y}.pbf%s", s.base(r), id, keyQuery(r))}
	tj["attribution"] = v.Attribution
	tj["name"] = v.Name
	writeJSON(w, tj)
}

// style serves web/styles/<name>.json with {{BASE}} and {{KQ}} substituted.
func (s *Server) style(w http.ResponseWriter, r *http.Request) {
	name := filepath.Base(r.PathValue("name"))
	if !strings.HasSuffix(name, ".json") {
		name += ".json"
	}
	b, err := os.ReadFile(filepath.Join(s.Cfg.WebDir, "styles", name))
	if err != nil {
		httpErr(w, 404, "unknown style")
		return
	}
	kq := keyQuery(r)
	out := strings.NewReplacer("{{BASE}}", s.base(r), "{{KQ}}", kq, "{{KQA}}", strings.Replace(kq, "?", "&", 1)).Replace(string(b))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-cache")
	io.WriteString(w, out)
}

func (s *Server) catalog(w http.ResponseWriter, r *http.Request) {
	s.statsMu.Lock()
	if (time.Since(s.statsAt) > 10*time.Minute || s.layerStats == nil) && !s.statsBusy {
		s.statsBusy = true
		go s.refreshStats()
	}
	stats := s.layerStats
	s.statsMu.Unlock()
	type lay struct {
		*tiles.Layer
		Tiles     string         `json:"tiles"`
		Stats     any            `json:"archive"`
		Freshness map[string]any `json:"freshness"`
	}
	var out []lay
	for _, id := range s.Tiles.Order {
		l := s.Tiles.Layers[id]
		u := fmt.Sprintf("/tiles/%s/{z}/{x}/{y}.%s", id, l.Format)
		if l.Time != nil {
			u += "?t={frame}"
		}
		out = append(out, lay{l, u, stats[id], l.Freshness()})
	}
	var vs []map[string]any
	for _, id := range s.Tiles.VOrder {
		v := s.Tiles.Vectors[id]
		size := int64(0)
		if fi, err := os.Stat(filepath.Join(s.Cfg.DataDir, "pmtiles", v.File)); err == nil {
			size = fi.Size()
		}
		vs = append(vs, map[string]any{"id": id, "name": v.Name, "attribution": v.Attribution, "license": v.License,
			"description": v.Description, "available": s.Tiles.VectorAvailable(id), "bytes": size,
			"tiles": fmt.Sprintf("/v/%s/{z}/{x}/{y}.pbf", id), "tilejson": "/v/" + id + ".json"})
	}
	writeJSON(w, map[string]any{"raster": out, "vector": vs, "themes": s.Cfg.Themes})
}

func (s *Server) elevation(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		var req struct {
			Points [][2]float64 `json:"points"` // [[lat, lon], ...]
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 2<<20)).Decode(&req); err != nil {
			httpErr(w, 400, "bad json: "+err.Error())
			return
		}
		if len(req.Points) > 4000 {
			req.Points = req.Points[:4000]
		}
		elevM := make([]*float64, len(req.Points))
		elevFt := make([]*float64, len(req.Points))
		var wg sync.WaitGroup
		sem := make(chan struct{}, 32)
		for i, pt := range req.Points {
			i, pt := i, pt
			wg.Add(1)
			go func() {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				if h, _, ok := s.Tiles.Elevation(r.Context(), pt[0], pt[1]); ok && !math.IsNaN(h) && !math.IsInf(h, 0) {
					mv := math.Round(h*10) / 10
					fv := math.Round(h*3.28084*10) / 10
					elevM[i] = &mv
					elevFt[i] = &fv
				}
			}()
		}
		wg.Wait()
		writeJSON(w, map[string]any{
			"elevations_m":  elevM,
			"elevations_ft": elevFt,
			"datum":         "NAVD88 (3DEP) / EGM96-ish (fallback) orthometric heights",
		})
		return
	}
	q := r.URL.Query()
	lat, e1 := strconv.ParseFloat(q.Get("lat"), 64)
	lon, e2 := strconv.ParseFloat(q.Get("lon"), 64)
	if e1 != nil || e2 != nil {
		httpErr(w, 400, "lat, lon required")
		return
	}
	h, src, ok := s.Tiles.Elevation(r.Context(), lat, lon)
	writeJSON(w, map[string]any{"lat": lat, "lon": lon, "elevation_m": h, "ok": ok, "source": src,
		"datum": "NAVD88 (3DEP) / EGM96-ish (fallback) orthometric heights"})
}

func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	lon, e1 := strconv.ParseFloat(r.URL.Query().Get("lon"), 64)
	lat, e2 := strconv.ParseFloat(r.URL.Query().Get("lat"), 64)
	hasBias := e1 == nil && e2 == nil
	out := map[string]any{"query": q}
	if s.Gaz != nil {
		p, err := s.Gaz.Search(q, lon, lat, hasBias, 20)
		if err != nil {
			out["places_error"] = err.Error()
		}
		out["places"] = p
		if addrs, err := s.Gaz.SearchAddresses(r.Context(), q, lon, lat, hasBias, 10); err == nil {
			out["addresses"] = addrs
		}
	}
	k := keyFrom(r)
	out["poi"] = s.POI.Search(q, func(l *poi.Layer) bool { return canRead(k, l) }, 30)
	writeJSON(w, out)
}

func (s *Server) reverse(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	lat, e1 := strconv.ParseFloat(q.Get("lat"), 64)
	lon, e2 := strconv.ParseFloat(q.Get("lon"), 64)
	if e1 != nil || e2 != nil {
		httpErr(w, 400, "lat, lon required")
		return
	}
	if s.Gaz == nil {
		writeJSON(w, map[string]any{"lat": lat, "lon": lon})
		return
	}
	res, err := s.Gaz.Reverse(r.Context(), lat, lon)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, res)
}

func (s *Server) peaks(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	lat, e1 := strconv.ParseFloat(q.Get("lat"), 64)
	lon, e2 := strconv.ParseFloat(q.Get("lon"), 64)
	if e1 != nil || e2 != nil {
		httpErr(w, 400, "lat, lon required")
		return
	}
	radKm, _ := strconv.ParseFloat(q.Get("r"), 64)
	if radKm <= 0 {
		radKm = 60
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 {
		limit = 60
	}
	if s.Gaz == nil {
		writeJSON(w, map[string]any{"peaks": []any{}})
		return
	}
	pks, err := s.Gaz.PeaksNear(lat, lon, radKm, limit)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	obsElev, _, obsOk := s.Tiles.Elevation(r.Context(), lat, lon)
	const kRe = 6371000.0 * (4.0 / 3.0)
	for i := range pks {
		if h, _, ok := s.Tiles.Elevation(r.Context(), pks[i].Lat, pks[i].Lon); ok {
			pks[i].ElevationM = math.Round(h*10) / 10
			if obsOk && pks[i].DistanceM > 10 {
				d := pks[i].DistanceM
				drop := (d * d) / (2.0 * kRe)
				el := math.Atan2(h-(obsElev+2.0)-drop, d) * 180.0 / math.Pi
				pks[i].ElAngleDeg = math.Round(el*100) / 100
			}
		}
	}
	writeJSON(w, map[string]any{"observer_elev_m": obsElev, "peaks": pks})
}

func (s *Server) airportsNearby(w http.ResponseWriter, r *http.Request) {
	cors(w)
	q := r.URL.Query()
	lat, e1 := strconv.ParseFloat(q.Get("lat"), 64)
	lon, e2 := strconv.ParseFloat(q.Get("lon"), 64)
	if e1 != nil || e2 != nil {
		httpErr(w, 400, "lat, lon required")
		return
	}
	radKm, _ := strconv.ParseFloat(q.Get("r"), 64)
	if radKm <= 0 {
		radKm = 180
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 {
		limit = 20
	}
	if s.Gaz == nil {
		writeJSON(w, map[string]any{"airports": []any{}})
		return
	}
	aps, err := s.Gaz.AirportsNear(lat, lon, radKm, limit)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"airports": aps})
}

func (s *Server) forecast(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	lat, e1 := strconv.ParseFloat(q.Get("lat"), 64)
	lon, e2 := strconv.ParseFloat(q.Get("lon"), 64)
	if e1 != nil || e2 != nil {
		httpErr(w, 400, "lat, lon required")
		return
	}
	key := fmt.Sprintf("%.2f,%.2f", lat, lon)
	s.wxMu.Lock()
	if s.wxCache == nil {
		s.wxCache = map[string]wxEntry{}
	}
	if e, ok := s.wxCache[key]; ok && time.Since(e.at) < 25*time.Minute {
		s.wxMu.Unlock()
		writeJSON(w, e.data)
		return
	}
	s.wxMu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	cl := &http.Client{Timeout: 4500 * time.Millisecond}

	// 1. Try NOAA / National Weather Service api.weather.gov (US & territories)
	type period struct {
		Name       string `json:"name"`
		StartTime  string `json:"startTime"`
		IsDaytime  bool   `json:"isDaytime"`
		Temp       int    `json:"temperature"`
		TempUnit   string `json:"temperatureUnit"`
		WindSpeed  string `json:"windSpeed"`
		WindDir    string `json:"windDirection"`
		Short      string `json:"shortForecast"`
		Detailed   string `json:"detailedForecast"`
		PrecipProb int    `json:"precip_prob,omitempty"`
	}
	var out map[string]any
	ptReq, err := http.NewRequestWithContext(ctx, "GET", fmt.Sprintf("https://api.weather.gov/points/%.4f,%.4f", lat, lon), nil)
	if err == nil {
		ptReq.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Server)")
		ptReq.Header.Set("Accept", "application/geo+json")
		if resp, err := cl.Do(ptReq); err == nil {
			var ptData struct {
				Properties struct {
					Forecast string `json:"forecast"`
					CWA      string `json:"cwa"`
					Relative struct {
						Properties struct {
							City  string `json:"city"`
							State string `json:"state"`
						} `json:"properties"`
					} `json:"relativeLocation"`
				} `json:"properties"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&ptData)
			resp.Body.Close()
			if ptData.Properties.Forecast != "" {
				fReq, _ := http.NewRequestWithContext(ctx, "GET", ptData.Properties.Forecast, nil)
				fReq.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Server)")
				fReq.Header.Set("Accept", "application/geo+json")
				if fResp, err := cl.Do(fReq); err == nil {
					var fData struct {
						Properties struct {
							Updated string `json:"updated"`
							Periods []struct {
								Name            string `json:"name"`
								StartTime       string `json:"startTime"`
								IsDaytime       bool   `json:"isDaytime"`
								Temperature     int    `json:"temperature"`
								TemperatureUnit string `json:"temperatureUnit"`
								WindSpeed       string `json:"windSpeed"`
								WindDirection   string `json:"windDirection"`
								ShortForecast   string `json:"shortForecast"`
								Detailed        string `json:"detailedForecast"`
								ProbOfPrecip    struct {
									Value *float64 `json:"value"`
								} `json:"probabilityOfPrecipitation"`
							} `json:"periods"`
						} `json:"properties"`
					}
					_ = json.NewDecoder(fResp.Body).Decode(&fData)
					fResp.Body.Close()
					if len(fData.Properties.Periods) > 0 {
						var periods []period
						for i, p := range fData.Properties.Periods {
							if i >= 8 {
								break
							}
							pp := 0
							if p.ProbOfPrecip.Value != nil {
								pp = int(math.Round(*p.ProbOfPrecip.Value))
							}
							periods = append(periods, period{
								Name:       p.Name,
								StartTime:  p.StartTime,
								IsDaytime:  p.IsDaytime,
								Temp:       p.Temperature,
								TempUnit:   p.TemperatureUnit,
								WindSpeed:  p.WindSpeed,
								WindDir:    p.WindDirection,
								Short:      p.ShortForecast,
								Detailed:   p.Detailed,
								PrecipProb: pp,
							})
						}
						loc := strings.TrimSpace(ptData.Properties.Relative.Properties.City + ", " + ptData.Properties.Relative.Properties.State)
						out = map[string]any{
							"lat":      lat,
							"lon":      lon,
							"source":   "NOAA / NWS (" + ptData.Properties.CWA + ")",
							"location": strings.Trim(loc, ", "),
							"updated":  fData.Properties.Updated,
							"periods":  periods,
						}
					}
				}
			}
		}
	}

	// 2. Fallback to Open-Meteo if outside NWS coverage or if NWS timed out
	if out == nil {
		omURL := fmt.Sprintf("https://api.open-meteo.com/v1/forecast?latitude=%.4f&longitude=%.4f&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto&forecast_days=5", lat, lon)
		if omReq, err := http.NewRequestWithContext(ctx, "GET", omURL, nil); err == nil {
			if resp, err := cl.Do(omReq); err == nil {
				var om struct {
					Current struct {
						Temp      float64 `json:"temperature_2m"`
						Humidity  float64 `json:"relative_humidity_2m"`
						WindSpeed float64 `json:"wind_speed_10m"`
						WindDir   float64 `json:"wind_direction_10m"`
						Code      int     `json:"weather_code"`
					} `json:"current"`
					Daily struct {
						Time       []string  `json:"time"`
						Code       []int     `json:"weather_code"`
						TempMax    []float64 `json:"temperature_2m_max"`
						TempMin    []float64 `json:"temperature_2m_min"`
						PrecipProb []int     `json:"precipitation_probability_max"`
					} `json:"daily"`
				}
				_ = json.NewDecoder(resp.Body).Decode(&om)
				resp.Body.Close()
				if len(om.Daily.Time) > 0 {
					var periods []period
					periods = append(periods, period{
						Name:      "Current",
						IsDaytime: true,
						Temp:      int(math.Round(om.Current.Temp)),
						TempUnit:  "F",
						WindSpeed: fmt.Sprintf("%.0f mph", om.Current.WindSpeed),
						WindDir:   fmt.Sprintf("%.0f°", om.Current.WindDir),
						Short:     wmoCodeText(om.Current.Code),
						Detailed:  fmt.Sprintf("%s, %.0f°F, relative humidity %.0f%%, wind %.0f mph.", wmoCodeText(om.Current.Code), om.Current.Temp, om.Current.Humidity, om.Current.WindSpeed),
					})
					for i := 0; i < len(om.Daily.Time) && i < 5; i++ {
						pp := 0
						if i < len(om.Daily.PrecipProb) {
							pp = om.Daily.PrecipProb[i]
						}
						wtxt := wmoCodeText(om.Daily.Code[i])
						periods = append(periods, period{
							Name:       om.Daily.Time[i],
							StartTime:  om.Daily.Time[i],
							IsDaytime:  true,
							Temp:       int(math.Round(om.Daily.TempMax[i])),
							TempUnit:   "F",
							Short:      fmt.Sprintf("%s (Low %.0f°F)", wtxt, om.Daily.TempMin[i]),
							Detailed:   fmt.Sprintf("%s. High %.0f°F, Low %.0f°F. Chance of precipitation %d%%.", wtxt, om.Daily.TempMax[i], om.Daily.TempMin[i], pp),
							PrecipProb: pp,
						})
					}
					out = map[string]any{
						"lat":     lat,
						"lon":     lon,
						"source":  "Open-Meteo",
						"updated": time.Now().UTC().Format(time.RFC3339),
						"periods": periods,
					}
				}
			}
		}
	}

	if out == nil {
		httpErr(w, 503, "weather forecast unavailable")
		return
	}
	s.wxMu.Lock()
	s.wxCache[key] = wxEntry{at: time.Now(), data: out}
	s.wxMu.Unlock()
	writeJSON(w, out)
}

func wmoCodeText(c int) string {
	switch c {
	case 0:
		return "Clear sky"
	case 1, 2:
		return "Partly cloudy"
	case 3:
		return "Overcast"
	case 45, 48:
		return "Fog"
	case 51, 53, 55:
		return "Drizzle"
	case 61, 63, 65:
		return "Rain"
	case 66, 67:
		return "Freezing rain"
	case 71, 73, 75, 77:
		return "Snow"
	case 80, 81, 82:
		return "Rain showers"
	case 85, 86:
		return "Snow showers"
	case 95, 96, 99:
		return "Thunderstorm"
	default:
		return "Variable clouds"
	}
}

func parseLatLonPair(s string) (float64, float64, bool) {
	parts := strings.Split(strings.TrimSpace(s), ",")
	if len(parts) != 2 {
		return 0, 0, false
	}
	lat, e1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	lon, e2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if e1 != nil || e2 != nil {
		return 0, 0, false
	}
	return lat, lon, true
}

func (s *Server) ensureRoute() *route.Service {
	if s.Route != nil {
		return s.Route
	}
	rt, _ := route.Open(nil)
	return rt
}

func (s *Server) routeGet(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var req route.RouteRequest
	if lat, lon, ok := parseLatLonPair(q.Get("from")); ok {
		req.Origin = route.Point{Lat: lat, Lon: lon, Label: q.Get("from_label")}
	} else {
		lat1, e1 := strconv.ParseFloat(q.Get("from_lat"), 64)
		lon1, e2 := strconv.ParseFloat(q.Get("from_lon"), 64)
		if e1 != nil || e2 != nil {
			httpErr(w, 400, "from=lat,lon required")
			return
		}
		req.Origin = route.Point{Lat: lat1, Lon: lon1, Label: q.Get("from_label")}
	}

	if lat, lon, ok := parseLatLonPair(q.Get("to")); ok {
		req.Destination = route.Point{Lat: lat, Lon: lon, Label: q.Get("to_label")}
	} else {
		lat2, e1 := strconv.ParseFloat(q.Get("to_lat"), 64)
		lon2, e2 := strconv.ParseFloat(q.Get("to_lon"), 64)
		if e1 != nil || e2 != nil {
			httpErr(w, 400, "to=lat,lon required")
			return
		}
		req.Destination = route.Point{Lat: lat2, Lon: lon2, Label: q.Get("to_label")}
	}

	if vias := q.Get("vias"); vias != "" {
		for _, tok := range strings.Split(vias, ";") {
			if vLat, vLon, ok := parseLatLonPair(tok); ok {
				req.Vias = append(req.Vias, route.Point{Lat: vLat, Lon: vLon})
			}
		}
	}
	req.Preference = q.Get("pref")
	if req.Preference == "" {
		req.Preference = q.Get("preference")
	}
	req.AvoidTolls = q.Get("avoid_tolls") == "1" || q.Get("avoid_tolls") == "true"
	req.AvoidHwys = q.Get("avoid_highways") == "1" || q.Get("avoid_highways") == "true"
	req.AvoidFerries = q.Get("avoid_ferries") == "1" || q.Get("avoid_ferries") == "true"

	res, err := s.ensureRoute().ComputeRoutes(r.Context(), req)
	if err != nil {
		httpErr(w, 502, err.Error())
		return
	}
	writeJSON(w, res)
}

func (s *Server) routePost(w http.ResponseWriter, r *http.Request) {
	var req route.RouteRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if (req.Origin.Lat == 0 && req.Origin.Lon == 0) || (req.Destination.Lat == 0 && req.Destination.Lon == 0) {
		httpErr(w, 400, "origin and destination coordinates required")
		return
	}
	res, err := s.ensureRoute().ComputeRoutes(r.Context(), req)
	if err != nil {
		httpErr(w, 502, err.Error())
		return
	}
	writeJSON(w, res)
}

func (s *Server) routeField(w http.ResponseWriter, r *http.Request) {
	var lat, lon, maxMi, maxHrs, rvFactor float64
	if r.Method == http.MethodPost {
		var body struct {
			Lat      float64 `json:"lat"`
			Lon      float64 `json:"lon"`
			MaxMiles float64 `json:"max_miles"`
			MaxHours float64 `json:"max_hours"`
			RVFactor float64 `json:"rv_factor"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
			httpErr(w, 400, err.Error())
			return
		}
		lat, lon, maxMi, maxHrs, rvFactor = body.Lat, body.Lon, body.MaxMiles, body.MaxHours, body.RVFactor
	} else {
		q := r.URL.Query()
		var e1, e2 error
		lat, e1 = strconv.ParseFloat(q.Get("lat"), 64)
		lon, e2 = strconv.ParseFloat(q.Get("lon"), 64)
		if e1 != nil || e2 != nil {
			httpErr(w, 400, "lat, lon required")
			return
		}
		maxMi, _ = strconv.ParseFloat(q.Get("max_miles"), 64)
		if maxMi == 0 {
			maxMi, _ = strconv.ParseFloat(q.Get("max_mi"), 64)
		}
		maxHrs, _ = strconv.ParseFloat(q.Get("max_hours"), 64)
		rvFactor, _ = strconv.ParseFloat(q.Get("rv_factor"), 64)
	}
	df, err := s.ensureRoute().ComputeField(r.Context(), lat, lon, maxMi, maxHrs)
	if err != nil {
		httpErr(w, 502, err.Error())
		return
	}
	if rvFactor > 0 && rvFactor != 1.0 && df != nil {
		scaled := *df
		samples := make([]route.FieldSample, len(df.Samples))
		copy(samples, df.Samples)
		for i := range samples {
			if samples[i].Min != nil {
				mv := math.Round((*samples[i].Min)*rvFactor*10) / 10
				samples[i].Min = &mv
			}
		}
		scaled.Samples = samples
		writeJSON(w, &scaled)
		return
	}
	writeJSON(w, df)
}

// --- seed ---

func (s *Server) seedPost(w http.ResponseWriter, r *http.Request) {
	var sp seed.Spec
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&sp); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	sp.Owner = keyFrom(r).Name
	j, err := s.Seed.Submit(sp)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	w.WriteHeader(201)
	writeJSON(w, j)
}

func (s *Server) seedEstimate(w http.ResponseWriter, r *http.Request) {
	var sp seed.Spec
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&sp); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if err := s.Seed.Validate(&sp); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	units := s.Seed.Count(sp)
	tilesN := units
	for _, l := range sp.Layers {
		if ly := s.Tiles.Layers[l]; ly != nil && ly.Kind == tiles.KindArcGIS {
			m := ly.Meta
			if ly.Export != nil && ly.Export.Meta > 0 {
				m = ly.Export.Meta
			}
			if m <= 0 {
				m = 8
			}
			tilesN = units * int64(m*m) // upper bound
		}
	}
	writeJSON(w, map[string]any{"units": units, "tiles_upper_bound": tilesN, "approx_bytes": tilesN * 20000,
		"note": "approx_bytes assumes ~20 KB per raster tile"})
}

func (s *Server) seedGet(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	j := s.Seed.Get(id)
	if j == nil {
		httpErr(w, 404, "no such job")
		return
	}
	writeJSON(w, j)
}

func (s *Server) seedCancel(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err := s.Seed.Cancel(id); err != nil {
		httpErr(w, 404, err.Error())
		return
	}
	writeJSON(w, map[string]string{"status": "cancelled"})
}

// --- POI ---

func canRead(k *auth.Key, l *poi.Layer) bool {
	if k == nil {
		return false
	}
	if k.Has("poi:read:"+l.Project) || k.Has("poi:write:"+l.Project) {
		return true
	}
	return l.Visibility == "lan" && k.Has(auth.ScopePOIR)
}

func canWrite(k *auth.Key, project string) bool {
	return k != nil && k.Has("poi:write:"+project)
}

func projectOf(id string) string { return strings.SplitN(id, ".", 2)[0] }

func (s *Server) poiLayers(w http.ResponseWriter, r *http.Request) {
	k := keyFrom(r)
	ls := s.POI.Layers(func(l *poi.Layer) bool { return canRead(k, l) })
	for _, l := range ls {
		_ = l
	}
	writeJSON(w, map[string]any{"layers": ls, "tile_url": "/poi/tiles/{layer}/{z}/{x}/{y}.pbf", "source_layer": "poi"})
}

func (s *Server) poiLayerGet(w http.ResponseWriter, r *http.Request) {
	l := s.POI.Layer(r.PathValue("id"))
	if l == nil || !canRead(keyFrom(r), l) {
		httpErr(w, 404, "no such layer")
		return
	}
	writeJSON(w, l)
}

func (s *Server) poiLayerPut(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !canWrite(keyFrom(r), projectOf(id)) {
		httpErr(w, 403, "needs poi:write:"+projectOf(id))
		return
	}
	var l poi.Layer
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&l); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	l.ID = id
	out, err := s.POI.UpsertLayer(l)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	writeJSON(w, out)
}

func (s *Server) poiLayerDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !canWrite(keyFrom(r), projectOf(id)) {
		httpErr(w, 403, "needs poi:write:"+projectOf(id))
		return
	}
	s.POI.DeleteLayer(id)
	writeJSON(w, map[string]string{"status": "deleted"})
}

func parseQuery(r *http.Request) poi.Query {
	q := poi.Query{}
	if b := r.URL.Query().Get("bbox"); b != "" {
		for _, p := range strings.Split(b, ",") {
			f, _ := strconv.ParseFloat(p, 64)
			q.BBox = append(q.BBox, f)
		}
	}
	if t := r.URL.Query().Get("t"); t != "" {
		if tt, err := time.Parse(time.RFC3339, t); err == nil {
			q.T = tt.Unix()
		} else if n, err := strconv.ParseInt(t, 10, 64); err == nil {
			q.T = n
		}
	}
	q.Limit, _ = strconv.Atoi(r.URL.Query().Get("limit"))
	return q
}

func (s *Server) poiFeaturesGet(w http.ResponseWriter, r *http.Request) {
	l := s.POI.Layer(r.PathValue("id"))
	if l == nil || !canRead(keyFrom(r), l) {
		httpErr(w, 404, "no such layer")
		return
	}
	w.Header().Set("Content-Type", "application/geo+json")
	b, _ := s.POI.Features(l.ID, parseQuery(r)).MarshalJSON()
	w.Write(b)
}

func (s *Server) poiFeatureGet(w http.ResponseWriter, r *http.Request) {
	l := s.POI.Layer(r.PathValue("id"))
	if l == nil || !canRead(keyFrom(r), l) {
		httpErr(w, 404, "no such layer")
		return
	}
	f := s.POI.Feature(l.ID, r.PathValue("fid"))
	if f == nil {
		httpErr(w, 404, "no such feature")
		return
	}
	w.Header().Set("Content-Type", "application/geo+json")
	b, _ := f.MarshalJSON()
	w.Write(b)
}

func (s *Server) poiNearby(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	lat, e1 := strconv.ParseFloat(q.Get("lat"), 64)
	lon, e2 := strconv.ParseFloat(q.Get("lon"), 64)
	if e1 != nil || e2 != nil {
		httpErr(w, 400, "lat, lon required")
		return
	}
	radM, _ := strconv.ParseFloat(q.Get("r"), 64)
	if radM <= 0 {
		radM = 20000
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 {
		limit = 40
	}
	var want []string
	if ls := q.Get("layers"); ls != "" {
		want = strings.Split(ls, ",")
	}
	k := keyFrom(r)
	hits := s.POI.Nearby(lat, lon, radM, want, func(l *poi.Layer) bool { return canRead(k, l) }, limit)
	writeJSON(w, map[string]any{"lat": lat, "lon": lon, "radius_m": radM, "features": hits})
}

func (s *Server) poiCorridor(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Coordinates [][2]float64 `json:"coordinates"`
		BufferM     float64      `json:"buffer_m"`
		Layers      []string     `json:"layers"`
		Limit       int          `json:"limit"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if len(req.Coordinates) < 2 {
		httpErr(w, 400, "at least 2 coordinates required")
		return
	}
	k := keyFrom(r)
	hits := s.POI.Corridor(req.Coordinates, req.BufferM, req.Layers, func(l *poi.Layer) bool { return canRead(k, l) }, req.Limit)
	writeJSON(w, map[string]any{"buffer_m": req.BufferM, "features": hits})
}

func (s *Server) poiFeaturesPut(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !canWrite(keyFrom(r), projectOf(id)) {
		httpErr(w, 403, "needs poi:write:"+projectOf(id))
		return
	}
	if s.POI.Layer(id) == nil {
		httpErr(w, 404, "create the layer first (PUT /api/poi/layers/{id})")
		return
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, 256<<20))
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	fc, err := geojson.UnmarshalFeatureCollection(b)
	if err != nil || fc.Type != "FeatureCollection" {
		f, err2 := geojson.UnmarshalFeature(b)
		if err2 != nil {
			httpErr(w, 400, "body must be a GeoJSON FeatureCollection or Feature")
			return
		}
		fc = geojson.NewFeatureCollection()
		fc.Append(f)
	}
	replace := r.Method == http.MethodPut && r.URL.Query().Get("replace") == "1"
	n, err := s.POI.Upsert(id, fc, replace)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	writeJSON(w, map[string]any{"upserted": n})
}

func (s *Server) poiFeatureDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !canWrite(keyFrom(r), projectOf(id)) {
		httpErr(w, 403, "needs poi:write:"+projectOf(id))
		return
	}
	n := s.POI.DeleteFeatures(id, []string{r.PathValue("fid")})
	writeJSON(w, map[string]any{"deleted": n})
}

func (s *Server) poiTile(w http.ResponseWriter, r *http.Request) {
	l := s.POI.Layer(r.PathValue("id"))
	if l == nil || !canRead(keyFrom(r), l) {
		httpErr(w, 404, "no such layer")
		return
	}
	z, x, y, _, err := parseZXY(r)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	b, err := s.POI.Tile(l.ID, z, x, y, parseQuery(r).T)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/x-protobuf")
	if l.Kind == "live" {
		w.Header().Set("Cache-Control", "no-cache")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=30")
	}
	w.Write(b)
}

// poiStream: Server-Sent Events of feature changes for readable layers.
func (s *Server) poiStream(w http.ResponseWriter, r *http.Request) {
	k := keyFrom(r)
	want := map[string]bool{}
	if ls := r.URL.Query().Get("layers"); ls != "" {
		for _, l := range strings.Split(ls, ",") {
			want[l] = true
		}
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		httpErr(w, 500, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	ch := s.POI.Subscribe()
	defer s.POI.Unsubscribe(ch)
	fmt.Fprintf(w, ": atlas poi stream\n\n")
	fl.Flush()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ping.C:
			fmt.Fprintf(w, ": ping\n\n")
			fl.Flush()
		case e := <-ch:
			if len(want) > 0 && !want[e.Layer] {
				continue
			}
			l := s.POI.Layer(e.Layer)
			if l == nil && e.Type != "clear" {
				continue
			}
			if l != nil && !canRead(k, l) {
				continue
			}
			b, _ := json.Marshal(e)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", e.Type, b)
			fl.Flush()
		}
	}
}

func (s *Server) adaptersList(w http.ResponseWriter, r *http.Request) {
	k := keyFrom(r)
	var out []poi.Adapter
	for _, a := range s.Runner.List() {
		if l := s.POI.Layer(a.Layer); l != nil && canRead(k, l) {
			out = append(out, a)
		}
	}
	writeJSON(w, out)
}

func (s *Server) adapterPut(w http.ResponseWriter, r *http.Request) {
	var a poi.Adapter
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&a); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	a.ID = r.PathValue("id")
	if !canWrite(keyFrom(r), projectOf(a.Layer)) {
		httpErr(w, 403, "needs poi:write:"+projectOf(a.Layer))
		return
	}
	if old := s.Runner.Get(a.ID); old != nil && len(a.Headers) == 0 {
		a.Headers = old.Headers // keep secrets on edit
	}
	if err := s.Runner.Put(a); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	writeJSON(w, map[string]string{"status": "ok"})
}

func (s *Server) adapterDelete(w http.ResponseWriter, r *http.Request) {
	a := s.Runner.Get(r.PathValue("id"))
	if a == nil {
		httpErr(w, 404, "no such adapter")
		return
	}
	if !canWrite(keyFrom(r), projectOf(a.Layer)) {
		httpErr(w, 403, "needs poi:write:"+projectOf(a.Layer))
		return
	}
	s.Runner.Delete(a.ID)
	writeJSON(w, map[string]string{"status": "deleted"})
}

// --- admin ---

func (s *Server) keysList(w http.ResponseWriter, r *http.Request) {
	ks := s.Auth.List()
	sort.Slice(ks, func(a, b int) bool { return ks[a].ID < ks[b].ID })
	writeJSON(w, ks)
}

func (s *Server) keysCreate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name   string   `json:"name"`
		Scopes []string `json:"scopes"`
		RPS    float64  `json:"rps"`
		Note   string   `json:"note"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	secret, k, err := s.Auth.Create(req.Name, req.Scopes, req.RPS, req.Note)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	writeJSON(w, map[string]any{"key": secret, "info": k, "note": "store this key now; it is not retrievable later"})
}

func (s *Server) keysRevoke(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if k := keyFrom(r); k != nil && k.ID == id {
		httpErr(w, 400, "refusing to revoke the key you are using")
		return
	}
	if err := s.Auth.Revoke(id); err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]string{"status": "revoked"})
}

func (s *Server) keysDelete(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if k := keyFrom(r); k != nil && k.ID == id {
		httpErr(w, 400, "refusing to delete the key you are using")
		return
	}
	s.Auth.Delete(id)
	writeJSON(w, map[string]string{"status": "deleted"})
}

func (s *Server) hotPurge(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Prefix string `json:"prefix"`
	}
	json.NewDecoder(r.Body).Decode(&req)
	n, err := s.Hot.Purge(req.Prefix)
	s.Tiles.RAM.DeletePrefix(req.Prefix)
	if id := strings.TrimSuffix(req.Prefix, "/"); s.Tiles.Layers[id] != nil {
		s.Tiles.PurgeLayer(id)
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"purged": n})
}

func (s *Server) adminStats(w http.ResponseWriter, r *http.Request) {
	st := &s.Tiles.Stats
	var gazN int64
	if s.Gaz != nil {
		gazN = s.Gaz.Count()
	}
	writeJSON(w, map[string]any{
		"hot": s.Hot.Stats(), "ram": s.Tiles.RAM.Stats(), "served_ram": st.RAM.Load(), "negative_hits": st.Negative.Load(),
		"prefetched": st.Prefetched.Load(), "served_hot": st.Hot.Load(), "served_bulk": st.Bulk.Load(),
		"upstream": st.Upstream.Load(), "upstream_errors": st.UpstreamErr.Load(), "not_found": st.NotFound.Load(),
		"seed_jobs": s.Seed.List(), "gazetteer_places": gazN, "uptime_s": int(time.Since(s.started).Seconds()),
		"adapters": s.Runner.List(), "access": s.Auth.UsageSnapshot(),
	})
}

func avgMicros(totalUs, count int64) float64 {
	if count <= 0 {
		return 0
	}
	return math.Round(float64(totalUs)/float64(count)*10) / 10
}

// storageStats returns per-layer content-addressed deduplication stats, logical vs
// physical disk usage, and sub-millisecond retrieval latency across RAM/SSD/Bulk tiers.
func (s *Server) storageStats(w http.ResponseWriter, r *http.Request) {
	cors(w)
	st := &s.Tiles.Stats
	ramN, hotN, bulkN, upN := st.RAM.Load(), st.Hot.Load(), st.Bulk.Load(), st.Upstream.Load()
	ramUs := avgMicros(st.RAMMicros.Load(), ramN)
	hotUs := avgMicros(st.HotMicros.Load(), hotN)
	bulkUs := avgMicros(st.BulkMicros.Load(), bulkN)
	upUs := avgMicros(st.UpstreamMicros.Load(), upN)

	layerStats := map[string]any{}
	var totTiles, totUniqueBlobs, totDeduped, totMissing, totDisk, totLogical, totSaved int64
	for _, id := range s.Tiles.Order {
		db := s.Tiles.DB(id)
		if db == nil {
			continue
		}
		d := db.Detailed()
		if d.TilesCount == 0 && d.MissingMarkers == 0 && d.DiskBytes < 65536 {
			continue
		}
		layerStats[id] = d
		totTiles += d.TilesCount
		totUniqueBlobs += d.UniqueBlobs
		totDeduped += d.DedupedTiles
		totMissing += d.MissingMarkers
		totDisk += d.DiskBytes
		totLogical += d.LogicalBytes
		totSaved += d.BytesSaved
	}
	ingestSaved := st.IngestSavedBytes.Load()
	totSaved += ingestSaved
	totLogical += ingestSaved
	dedupPct := 0.0
	if totLogical > 0 && totSaved > 0 {
		dedupPct = math.Round(float64(totSaved)/float64(totLogical)*1000) / 10
	}

	pmStats := map[string]any{}
	for id, v := range s.Tiles.Vectors {
		p := filepath.Join(s.Cfg.DataDir, "pmtiles", v.File)
		if fi, err := os.Stat(p); err == nil {
			pmStats[id] = map[string]any{"file": v.File, "bytes": fi.Size()}
		}
	}

	writeJSON(w, map[string]any{
		"retrieval_latency": map[string]any{
			"ram_avg_us":      ramUs,
			"ram_avg_ms":      math.Round(ramUs/10) / 100,
			"hot_ssd_avg_us":  hotUs,
			"hot_ssd_avg_ms":  math.Round(hotUs/10) / 100,
			"bulk_db_avg_us":  bulkUs,
			"bulk_db_avg_ms":  math.Round(bulkUs/10) / 100,
			"upstream_avg_ms": math.Round(upUs/100) / 10,
			"sub_second_ok":   bulkUs < 1_000_000,
			"sub_ms_local_ok": ramUs < 1000 && hotUs < 1000,
		},
		"tier_hits": map[string]int64{
			"ram":        ramN,
			"hot_ssd":    hotN,
			"bulk_db":    bulkN,
			"upstream":   upN,
			"negative":   st.Negative.Load(),
			"prefetched": st.Prefetched.Load(),
		},
		"storage_summary": map[string]any{
			"total_tiles":           totTiles,
			"total_unique_blobs":    totUniqueBlobs,
			"total_deduped_tiles":   totDeduped,
			"total_missing_index":   totMissing,
			"physical_disk_bytes":   totDisk,
			"logical_raw_bytes":     totLogical,
			"bytes_saved_total":     totSaved,
			"bytes_saved_ingest":    ingestSaved,
			"compression_dedup_pct": dedupPct,
		},
		"ram_cache": s.Tiles.RAM.Stats(),
		"hot_cache": s.Hot.Stats(),
		"vectors":   pmStats,
		"layers":    layerStats,
	})
}

func (s *Server) refreshPublicStorageStats() {
	s.pubStatsMu.Lock()
	if s.pubStatsBusy {
		s.pubStatsMu.Unlock()
		return
	}
	s.pubStatsBusy = true
	s.pubStatsMu.Unlock()

	defer func() {
		s.pubStatsMu.Lock()
		s.pubStatsBusy = false
		s.pubStatsMu.Unlock()
	}()

	type pubLayer struct {
		ID             string        `json:"id"`
		Name           string        `json:"name"`
		Category       string        `json:"category"`
		Format         string        `json:"format"`
		MinZoom        int           `json:"minzoom"`
		MaxZoom        int           `json:"maxzoom"`
		TilesCount     int64         `json:"tiles_count"`
		UniqueBlobs    int64         `json:"unique_blobs"`
		DedupedTiles   int64         `json:"deduped_tiles"`
		MissingMarkers int64         `json:"missing_markers"`
		DiskBytes      int64         `json:"disk_bytes"`
		LogicalBytes   int64         `json:"logical_bytes"`
		BytesSaved     int64         `json:"bytes_saved"`
		DedupPct       float64       `json:"dedup_pct"`
		ByZoom         map[int]int64 `json:"by_zoom,omitempty"`
	}

	var layers []pubLayer
	var totTiles, totUniqueBlobs, totDeduped, totMissing, totDisk, totLogical, totSaved int64
	zoomTotals := map[int]int64{}

	for _, id := range s.Tiles.Order {
		l := s.Tiles.Layers[id]
		db := s.Tiles.DB(id)
		if l == nil || db == nil {
			continue
		}
		d := db.Detailed()
		if d.TilesCount == 0 && d.MissingMarkers == 0 && d.DiskBytes < 65536 {
			continue
		}
		// No ZoomCounts() here: a GROUP BY over multi-GB, hundreds-of-millions-
		// of-row archives blocks this cache refresh for minutes and used to
		// leave the public endpoint reporting zeros. The per-layer zoom range
		// from the catalogue is enough for the public breakdown.
		cat := "Imagery & Basemaps"
		switch {
		case strings.Contains(id, "terrain") || strings.Contains(id, "hillshade") || strings.Contains(id, "3dep") || strings.Contains(id, "topo"):
			cat = "Terrain & Elevation (3DEP / Topo)"
		case strings.Contains(id, "faa") || strings.Contains(id, "vfr") || strings.Contains(id, "ifr") || strings.Contains(id, " aero"):
			cat = "Aviation & Aeronautical Charts"
		case strings.Contains(id, "goes") || strings.Contains(id, "nexrad") || strings.Contains(id, "gibs") || strings.Contains(id, "wx") || strings.Contains(id, "radar"):
			cat = "Weather & Earth Observation"
		case strings.Contains(id, "enc") || strings.Contains(id, "noaa") || strings.Contains(id, "hydro"):
			cat = "Marine & Hydrography"
		case strings.Contains(id, "labels") || strings.Contains(id, "places") || strings.Contains(id, "trans"):
			cat = "Hybrid Overlays & Labels"
		}
		layers = append(layers, pubLayer{
			ID:             id,
			Name:           l.Name,
			Category:       cat,
			Format:         l.Format,
			MinZoom:        l.MinZoom,
			MaxZoom:        l.MaxZoom,
			TilesCount:     d.TilesCount,
			UniqueBlobs:    d.UniqueBlobs,
			DedupedTiles:   d.DedupedTiles,
			MissingMarkers: d.MissingMarkers,
			DiskBytes:      d.DiskBytes,
			LogicalBytes:   d.LogicalBytes,
			BytesSaved:     d.BytesSaved,
			DedupPct:       d.DedupRatioPct,
		})
		totTiles += d.TilesCount
		totUniqueBlobs += d.UniqueBlobs
		totDeduped += d.DedupedTiles
		totMissing += d.MissingMarkers
		totDisk += d.DiskBytes
		totLogical += d.LogicalBytes
		totSaved += d.BytesSaved
	}

	sort.Slice(layers, func(i, j int) bool {
		if layers[i].TilesCount != layers[j].TilesCount {
			return layers[i].TilesCount > layers[j].TilesCount
		}
		return layers[i].DiskBytes > layers[j].DiskBytes
	})

	type pubVec struct {
		ID          string `json:"id"`
		Name        string `json:"name"`
		Description string `json:"description"`
		Bytes       int64  `json:"bytes"`
		Available   bool   `json:"available"`
	}
	var vectors []pubVec
	var vecBytes int64
	for _, id := range s.Tiles.VOrder {
		v := s.Tiles.Vectors[id]
		if v == nil {
			continue
		}
		var sz int64
		if fi, err := os.Stat(filepath.Join(s.Cfg.DataDir, "pmtiles", v.File)); err == nil {
			sz = fi.Size()
		}
		vecBytes += sz
		vectors = append(vectors, pubVec{
			ID:          id,
			Name:        v.Name,
			Description: v.Description,
			Bytes:       sz,
			Available:   sz > 0,
		})
	}

	var gazPlaces int64 // intentionally not counted here: a full gazetteer scan can block startup/public stats

	data := map[string]any{
		"totTiles":       totTiles,
		"totUniqueBlobs": totUniqueBlobs,
		"totDeduped":     totDeduped,
		"totMissing":     totMissing,
		"totDisk":        totDisk,
		"totLogical":     totLogical,
		"totSaved":       totSaved,
		"vecBytes":       vecBytes,
		"zoomTotals":     zoomTotals,
		"layers":         layers,
		"vectors":        vectors,
		"gazPlaces":      gazPlaces,
	}

	s.pubStatsMu.Lock()
	s.pubStatsData = data
	s.pubStatsAt = time.Now()
	s.pubStatsMu.Unlock()
}

// storagePublic returns a public-safe, zero-PII, zero-path breakdown of the
// Atlas tile archive, deduplication engine, sub-millisecond cache speeds, and
// fun cartographic comparisons. Never exposes file paths, internal IPs, keys,
// or user coordinates.
func (s *Server) storagePublic(w http.ResponseWriter, r *http.Request) {
	cors(w)
	// These totals are O(layers) now (atomic counters + os.Stat), so compute
	// them for each request. Serving a cached snapshot taken before the tile
	// archives finished opening was what produced all-zero public numbers.
	s.refreshPublicStorageStats()
	s.pubStatsMu.Lock()
	data := s.pubStatsData
	s.pubStatsMu.Unlock()

	st := &s.Tiles.Stats
	ramN, hotN, bulkN, upN := st.RAM.Load(), st.Hot.Load(), st.Bulk.Load(), st.Upstream.Load()
	ramUs := avgMicros(st.RAMMicros.Load(), ramN)
	hotUs := avgMicros(st.HotMicros.Load(), hotN)
	bulkUs := avgMicros(st.BulkMicros.Load(), bulkN)

	var totTiles, totUniqueBlobs, totDeduped, totMissing, totDisk, totSaved, vecBytes, gazPlaces int64
	var zoomTotals any = map[int]int64{}
	var layers any = []any{}
	var vectors any = []any{}

	if data != nil {
		totTiles, _ = data["totTiles"].(int64)
		totUniqueBlobs, _ = data["totUniqueBlobs"].(int64)
		totDeduped, _ = data["totDeduped"].(int64)
		totMissing, _ = data["totMissing"].(int64)
		totDisk, _ = data["totDisk"].(int64)
		totSaved, _ = data["totSaved"].(int64)
		vecBytes, _ = data["vecBytes"].(int64)
		gazPlaces, _ = data["gazPlaces"].(int64)
		if data["zoomTotals"] != nil {
			zoomTotals = data["zoomTotals"]
		}
		if data["layers"] != nil {
			layers = data["layers"]
		}
		if data["vectors"] != nil {
			vectors = data["vectors"]
		}
	}

	ingestSaved := st.IngestSavedBytes.Load()
	totSaved += ingestSaved
	totalPhysical := totDisk + vecBytes
	logicalTotal := totalPhysical + totSaved
	dedupPct := 0.0
	if logicalTotal > 0 && totSaved > 0 {
		dedupPct = math.Round(float64(totSaved)/float64(logicalTotal)*1000) / 10
	}

	totalPixels := totTiles * 256 * 256
	monitors4K := float64(totalPixels) / float64(3840*2160)
	paperMapSheets := float64(totTiles) / 16.0
	floppyDisks := float64(totDisk+vecBytes) / 1_474_560.0

	ramSt := s.Tiles.RAM.Stats()
	hotSt := s.Hot.Stats()

	writeJSON(w, map[string]any{
		"ok": true,
		"privacy_architecture": map[string]any{
			"guest_mode":                 "local_only",
			"search_history_logged":      false,
			"registered_vault_cipher":    "ML-KEM-1024 + HKDF-SHA3-256 + AES-256-GCM",
			"vault_encryption":           "Guest: WebCrypto AES-256-GCM (IndexedDB) | Registered: ML-KEM-1024 + AES-256-GCM",
			"note":                       "Unregistered visitors use client-side browser encrypted storage only (zero server account or user data). Registered accounts optionally sync an encrypted vault sealed under per-user ML-KEM-1024 (NIST FIPS 203) keys.",
		},
		"engine": map[string]any{
			"dedup_architecture":  "BLAKE2b/SHA-256 Content-Addressed Blob Store (9-byte pointer references + canonical ocean/empty collapse)",
			"streaming_protocol":  "WebTransport HTTP/3 + 2nd-Order Kinematic Multi-Horizon Viewport Raycaster",
			"uptime_s":            int(time.Since(s.started).Seconds()),
			"gazetteer_landmarks": gazPlaces,
		},
		"speed": map[string]any{
			"ram_avg_us":      ramUs,
			"hot_ssd_avg_us":  hotUs,
			"bulk_db_avg_us":  bulkUs,
			"ram_hits":        ramN,
			"hot_ssd_hits":    hotN,
			"bulk_db_hits":    bulkN,
			"upstream_hits":   upN,
			"prefetched":      st.Prefetched.Load(),
			"negative_hits":   st.Negative.Load(),
			"ram_cache_bytes": ramSt.Bytes,
			"ram_cache_items": ramSt.Entries,
			"hot_cache_bytes": hotSt.Bytes,
			"hot_cache_items": hotSt.Entries,
		},
		"totals": map[string]any{
			"raster_tiles":          totTiles,
			"unique_blobs":          totUniqueBlobs,
			"deduped_tiles":         totDeduped,
			"empty_markers":         totMissing,
			"raster_disk_bytes":     totDisk,
			"vector_disk_bytes":     vecBytes,
			"total_disk_bytes":      totalPhysical,
			"logical_raw_bytes":     logicalTotal,
			"bytes_saved_total":     totSaved,
			"bytes_saved_ingest":    ingestSaved,
			"compression_saved_pct": dedupPct,
			"by_zoom":               zoomTotals,
		},
		"fun_equivalents": map[string]any{
			"total_megapixels":    math.Round(float64(totalPixels)/1e6*10) / 10,
			"ultra_hd_4k_screens": math.Round(monitors4K*10) / 10,
			"printed_topo_quads":  math.Round(paperMapSheets),
			"floppy_disks_144mb":  math.Round(floppyDisks),
		},
		"layers":  layers,
		"vectors": vectors,
	})
}

// storageCompact migrates inline MBTiles rows into content-addressed atlas_blobs
// and applies OptimizeTile compression across requested (or all) layers.
func (s *Server) storageCompact(w http.ResponseWriter, r *http.Request) {
	cors(w)
	var req struct {
		Layers []string `json:"layers"`
		Async  bool     `json:"async"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req)
	targets := req.Layers
	if len(targets) == 0 {
		targets = s.Tiles.Order
	}
	runCompact := func() map[string]any {
		res := map[string]any{}
		var totalMigrated, totalSaved int64
		for _, id := range targets {
			l := s.Tiles.Layers[id]
			db := s.Tiles.DB(id)
			if l == nil || db == nil {
				continue
			}
			mig, sav, err := db.Compact(func(b []byte) ([]byte, bool) {
				return tiles.OptimizeTile(l, b)
			})
			if mig > 0 || sav > 0 || err != nil {
				entry := map[string]any{"migrated": mig, "saved_bytes": sav}
				if err != nil {
					entry["error"] = err.Error()
				}
				res[id] = entry
				totalMigrated += mig
				totalSaved += sav
			}
		}
		return map[string]any{"total_migrated": totalMigrated, "total_saved_bytes": totalSaved, "layers": res}
	}
	if req.Async {
		go func() {
			out := runCompact()
			log.Printf("storage compact finished: migrated=%v saved=%v", out["total_migrated"], out["total_saved_bytes"])
		}()
		writeJSON(w, map[string]any{"status": "started_async", "layers": targets})
		return
	}
	writeJSON(w, runCompact())
}

// suiteStatus exposes the unified Gattrose-NG Suite manifest & live interop status
// for Atlas, BeaconFix, and SpectraNode (supporting both standalone and bundled modes).
func (s *Server) suiteStatus(w http.ResponseWriter, r *http.Request) {
	cors(w)
	ip := auth.ClientIP(r)
	k := keyFrom(r)
	includeCoords := s.Auth.IsLAN(ip) || (k != nil && k.ID > 0)
	var posLat, posLon, posAcc float64
	var posSource, posUpdated string
	var hasFix bool
	for _, lid := range []string{"spectranode.position", "spectranode.station"} {
		fc := s.POI.Features(lid, poi.Query{Limit: 1})
		if fc != nil && len(fc.Features) > 0 {
			f := fc.Features[0]
			c := f.Geometry.Bound().Center()
			if c[0] != 0 || c[1] != 0 {
				hasFix = true
				if includeCoords {
					posLon, posLat = c[0], c[1]
				}
				if v, ok := f.Properties["accuracy_m"].(float64); ok {
					posAcc = v
				}
				if v, ok := f.Properties["source"].(string); ok {
					posSource = v
				} else {
					posSource = lid
				}
				if v, ok := f.Properties["updated_at"].(string); ok {
					posUpdated = v
				}
				break
			}
		}
	}
	poiLayers := s.POI.Layers(func(*poi.Layer) bool { return true })
	snLayers := 0
	var snFeatures int
	for _, l := range poiLayers {
		if strings.HasPrefix(l.ID, "spectranode.") || strings.HasPrefix(l.ID, "noaa") || strings.HasPrefix(l.ID, "aprs") {
			snLayers++
			snFeatures += l.Count
		}
	}
	st := &s.Tiles.Stats
	ramN, hotN, bulkN := st.RAM.Load(), st.Hot.Load(), st.Bulk.Load()
	writeJSON(w, map[string]any{
		"suite":              "gattrose-ng",
		"suite_name":         "Gattrose-NG Suite",
		"standalone_capable": true,
		"architecture":       "modular-suite (each component runs standalone or unified under Gattrose-NG)",
		"components": map[string]any{
			"atlas": map[string]any{
				"status":             "online",
				"role":               "Geospatial tile engine, 3DEP terrain/viewshed solver, and OSRM/Valhalla routing core",
				"uptime_s":           int(time.Since(s.started).Seconds()),
				"ram_avg_us":         avgMicros(st.RAMMicros.Load(), ramN),
				"hot_ssd_avg_us":     avgMicros(st.HotMicros.Load(), hotN),
				"bulk_db_avg_us":     avgMicros(st.BulkMicros.Load(), bulkN),
				"active_seed_jobs":   len(s.Seed.List()),
				"PredictiveProtocol": "WebTransport HTTP/3 + 2nd-Order Kinematic Multi-Horizon Raycaster + Content-Addressed MBTiles",
			},
			"beaconfix": map[string]any{
				"status":       map[bool]string{true: "online-fix-active", false: "awaiting-fix"}[hasFix],
				"role":         "High-precision multi-source positioning daemon (Wi-Fi/BLE/GNSS/RF beacon fix)",
				"ingest_url":   "/api/suite/beaconfix",
				"has_fix":      hasFix,
				"lat":          posLat,
				"lon":          posLon,
				"accuracy_m":   posAcc,
				"source":       posSource,
				"updated_at":   posUpdated,
				"auto_pyramid": "warms z10-z18 around live BeaconFix coordinates",
			},
			"spectranode": map[string]any{
				"status":      map[bool]string{true: "online-synced", false: "standalone"}[snLayers > 0],
				"role":        "SDR/RF intelligence, NOAA/NWR weather, satellite pass scheduling, APRS & ADS-B telemetry",
				"layers":      snLayers,
				"features":    snFeatures,
				"skin_themes": len(s.Cfg.Themes),
			},
		},
	})
}

// suiteBeaconFix allows a standalone or Gattrose-NG bundled BeaconFix daemon
// to push a live position fix directly into Atlas, updating spectranode.position
// and triggering local RAM/pyramid warming around the new coordinates.
func (s *Server) suiteBeaconFix(w http.ResponseWriter, r *http.Request) {
	cors(w)
	ip := auth.ClientIP(r)
	k := keyFrom(r)
	if !s.Auth.IsLAN(ip) && !canWrite(k, "spectranode") {
		httpErr(w, 403, "LAN or poi:write:spectranode required")
		return
	}
	var req struct {
		Lat       float64 `json:"lat"`
		Lon       float64 `json:"lon"`
		AccuracyM float64 `json:"accuracy_m"`
		AltitudeM float64 `json:"altitude_m"`
		Heading   float64 `json:"heading"`
		SpeedMps  float64 `json:"speed_mps"`
		Source    string  `json:"source"`
		Label     string  `json:"label"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if req.Lat < -90 || req.Lat > 90 || req.Lon < -180 || req.Lon > 180 || (req.Lat == 0 && req.Lon == 0) {
		httpErr(w, 400, "valid non-zero lat/lon required")
		return
	}
	if req.Source == "" {
		req.Source = "beaconfix"
	}
	if s.POI.Layer("spectranode.position") == nil {
		_, _ = s.POI.UpsertLayer(poi.Layer{
			ID:         "spectranode.position",
			Name:       "BeaconFix / SpectraNode Live Position",
			Kind:       "live",
			Visibility: "public",
		})
	}
	f := geojson.NewFeature(orb.Point{req.Lon, req.Lat})
	f.ID = "self"
	f.Properties = geojson.Properties{
		"name":       map[bool]string{true: req.Label, false: "BeaconFix Live Position"}[req.Label != ""],
		"source":     req.Source,
		"accuracy_m": req.AccuracyM,
		"altitude_m": req.AltitudeM,
		"heading":    req.Heading,
		"speed_mps":  req.SpeedMps,
		"suite":      "gattrose-ng",
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	}
	fc := geojson.NewFeatureCollection()
	fc.Append(f)
	_, err := s.POI.Upsert("spectranode.position", fc, true)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	// Warm RAM tile pyramid (z10-z16) around the new BeaconFix coordinates
	go func(lon, lat float64) {
		for _, lid := range []string{"esri-imagery", "esri-clarity", "usgs-imagery", "usgs-topo", "terrain"} {
			for z := 10; z <= 16; z++ {
				tx, ty := tiles.LonLatToTile(lon, lat, z)
				_, _ = s.Tiles.RasterTile(context.Background(), lid, "", z, tx, ty)
			}
		}
	}(req.Lon, req.Lat)

	writeJSON(w, map[string]any{
		"status": "ok",
		"suite":  "gattrose-ng",
		"lat":    req.Lat,
		"lon":    req.Lon,
		"source": req.Source,
	})
}

func (s *Server) metrics(w http.ResponseWriter, r *http.Request) {
	st := &s.Tiles.Stats
	hs := s.Hot.Stats()
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	rs := s.Tiles.RAM.Stats()
	fmt.Fprintf(w, "atlas_tiles_served_total{tier=\"ram\"} %d\n", st.RAM.Load())
	fmt.Fprintf(w, "atlas_ram_bytes %d\natlas_ram_entries %d\natlas_negative_hits_total %d\natlas_prefetched_total %d\n", rs.Bytes, rs.Entries, st.Negative.Load(), st.Prefetched.Load())
	fmt.Fprintf(w, "atlas_tiles_served_total{tier=\"hot\"} %d\n", st.Hot.Load())
	fmt.Fprintf(w, "atlas_tiles_served_total{tier=\"bulk\"} %d\n", st.Bulk.Load())
	fmt.Fprintf(w, "atlas_upstream_requests_total %d\n", st.Upstream.Load())
	fmt.Fprintf(w, "atlas_upstream_errors_total %d\n", st.UpstreamErr.Load())
	fmt.Fprintf(w, "atlas_tiles_not_found_total %d\n", st.NotFound.Load())
	fmt.Fprintf(w, "atlas_hot_bytes %d\natlas_hot_cap_bytes %d\natlas_hot_entries %d\natlas_hot_hits_total %d\natlas_hot_misses_total %d\n",
		hs.Bytes, hs.Cap, hs.Entries, hs.Hits, hs.Misses)
	for _, j := range s.Seed.List() {
		fmt.Fprintf(w, "atlas_seed_job_done{id=\"%d\",name=%q,state=%q} %d\n", j.ID, j.Spec.Name, j.State, j.Done)
		fmt.Fprintf(w, "atlas_seed_job_total{id=\"%d\",name=%q} %d\n", j.ID, j.Spec.Name, j.Total)
	}
	fmt.Fprintf(w, "atlas_uptime_seconds %d\n", int(time.Since(s.started).Seconds()))
}

// Run serves until ctx is done.
func (s *Server) Run(ctx context.Context) error {
	srv := &http.Server{Addr: s.Cfg.Listen, Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(c)
	}()
	log.Printf("atlasd listening on %s", s.Cfg.Listen)
	err := srv.ListenAndServe()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
