package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"github.com/sworrl/atlas/internal/auth"
	"github.com/sworrl/atlas/internal/route"
	"github.com/sworrl/atlas/internal/worksheets"
)

// needLANOrKey allows API requests from either a keyed client OR an unauthenticated
// device on the trusted private LAN when lan_open_read is enabled (rate-limited).
func (s *Server) needLANOrKey(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		if k, _, _ := s.Auth.LookupRequest(r); k != nil {
			if !s.Auth.Allow(k) {
				w.Header().Set("Retry-After", "1")
				httpErr(w, 429, "rate limit exceeded")
				return
			}
			h(w, r)
			return
		}
		ip := auth.ClientIP(r)
		if ok, limited := s.Auth.Anonymous(ip, false); ok {
			h(w, r)
			return
		} else if limited {
			w.Header().Set("Retry-After", "1")
			httpErr(w, 429, "rate limit exceeded (LAN client)")
			return
		}
		httpErr(w, 401, "trusted LAN or API key required")
	}
}

func (s *Server) routeMatrix(w http.ResponseWriter, r *http.Request) {
	var req route.MatrixRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	res, err := s.ensureRoute().ComputeMatrix(r.Context(), req.Origins, req.Destinations)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	writeJSON(w, res)
}

func (s *Server) worksheetShortcutRedirect(targetID string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/#tool=worksheets:"+url.PathEscape(targetID), http.StatusFound)
	}
}

func (s *Server) worksheetRedirect(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if mapped := s.Cfg.WorksheetShortcuts[id]; mapped != "" {
		id = mapped
	}
	if id == "" {
		http.Redirect(w, r, "/#tool=worksheets", http.StatusFound)
		return
	}
	http.Redirect(w, r, "/#tool=worksheets:"+url.PathEscape(id), http.StatusFound)
}

func (s *Server) worksheetsList(w http.ResponseWriter, r *http.Request) {
	list, err := s.Worksheets.List()
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"worksheets": list})
}

func (s *Server) worksheetsCreate(w http.ResponseWriter, r *http.Request) {
	actor := r.Header.Get("X-Atlas-Actor")
	var body struct {
		ID        string `json:"id"`
		Kind      string `json:"kind"`
		Title     string `json:"title"`
		Subtitle  string `json:"subtitle"`
		PublicLAN *bool  `json:"public_lan"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	pub := true
	if body.PublicLAN != nil {
		pub = *body.PublicLAN
	}
	doc, err := s.Worksheets.Create(body.ID, body.Kind, body.Title, body.Subtitle, actor, pub)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	w.WriteHeader(201)
	writeJSON(w, doc)
}

func (s *Server) worksheetsGet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	doc, events, err := s.Worksheets.Get(id)
	if errors.Is(err, worksheets.ErrNotFound) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"document": doc, "events": events})
}

func (s *Server) worksheetsPut(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	actor := r.Header.Get("X-Atlas-Actor")
	raw, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	doc, err := s.Worksheets.Replace(id, raw, actor)
	if errors.Is(err, worksheets.ErrNotFound) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	writeJSON(w, map[string]any{"document": doc})
}

func (s *Server) worksheetsPatchEntry(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	itemID := r.PathValue("itemId")
	var patch worksheets.EntryPatch
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&patch); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if patch.Actor == "" {
		patch.Actor = r.Header.Get("X-Atlas-Actor")
	}
	doc, entry, summary, err := s.Worksheets.PatchEntry(id, itemID, patch)
	if errors.Is(err, worksheets.ErrNotFound) || errors.Is(err, worksheets.ErrItemNF) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{
		"rev":        doc.Rev,
		"updated_at": doc.UpdatedAt,
		"item_id":    itemID,
		"entry":      entry,
		"summary":    summary,
	})
}

func (s *Server) worksheetsPatchAnchor(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	anchorID := r.PathValue("anchorId")
	var body struct {
		Assigned bool   `json:"assigned"`
		Actor    string `json:"actor"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&body); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if body.Actor == "" {
		body.Actor = r.Header.Get("X-Atlas-Actor")
	}
	doc, anchor, summary, err := s.Worksheets.PatchAnchor(id, anchorID, body.Assigned, body.Actor)
	if errors.Is(err, worksheets.ErrNotFound) || errors.Is(err, worksheets.ErrAnchorNF) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{
		"document": doc,
		"anchor":   anchor,
		"summary":  summary,
	})
}

func (s *Server) worksheetsAddItem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	actor := r.Header.Get("X-Atlas-Actor")
	var item worksheets.Item
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&item); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	doc, saved, err := s.Worksheets.AddItem(id, item, actor)
	if errors.Is(err, worksheets.ErrNotFound) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	w.WriteHeader(201)
	writeJSON(w, map[string]any{"document": doc, "item": saved})
}

func (s *Server) worksheetsUpdateItem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	itemID := r.PathValue("itemId")
	actor := r.Header.Get("X-Atlas-Actor")
	var item worksheets.Item
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&item); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	doc, err := s.Worksheets.UpdateItem(id, itemID, item, actor)
	if errors.Is(err, worksheets.ErrNotFound) || errors.Is(err, worksheets.ErrItemNF) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	writeJSON(w, map[string]any{"document": doc})
}

func (s *Server) worksheetsDeleteItem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	itemID := r.PathValue("itemId")
	actor := r.Header.Get("X-Atlas-Actor")
	doc, err := s.Worksheets.DeleteItem(id, itemID, actor)
	if errors.Is(err, worksheets.ErrNotFound) || errors.Is(err, worksheets.ErrItemNF) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"document": doc})
}

func (s *Server) worksheetsAddRestricted(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	actor := r.Header.Get("X-Atlas-Actor")
	var item worksheets.RestrictedItem
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&item); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	doc, err := s.Worksheets.AddRestricted(id, item, actor)
	if errors.Is(err, worksheets.ErrNotFound) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	w.WriteHeader(201)
	writeJSON(w, map[string]any{"document": doc})
}

func (s *Server) worksheetsReset(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	actor := r.Header.Get("X-Atlas-Actor")
	doc, err := s.Worksheets.Reset(id, actor)
	if errors.Is(err, worksheets.ErrNotFound) {
		httpErr(w, 404, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"document": doc})
}

func (s *Server) worksheetsStream(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	fl, ok := w.(http.Flusher)
	if !ok {
		httpErr(w, 500, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	ch := s.Worksheets.Subscribe(id)
	defer s.Worksheets.Unsubscribe(id, ch)
	fmt.Fprintf(w, ": atlas worksheet stream\n\n")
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
		case ev := <-ch:
			b, _ := json.Marshal(ev)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, b)
			fl.Flush()
		}
	}
}
