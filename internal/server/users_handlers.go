package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/sworrl/atlas/internal/auth"
	"github.com/sworrl/atlas/internal/users"
	"golang.org/x/time/rate"
)

const sessionCookieName = "atlas_session"

func (s *Server) allowRegistration() bool {
	return s.Cfg.AllowRegistration == nil || *s.Cfg.AllowRegistration
}

func (s *Server) allowAuthWrite(r *http.Request) bool {
	ip := auth.ClientIP(r)
	key := "unknown"
	if ip != nil {
		key = ip.String()
	}
	s.authLimMu.Lock()
	defer s.authLimMu.Unlock()
	if s.authLim == nil {
		s.authLim = map[string]*rate.Limiter{}
	}
	lim := s.authLim[key]
	if lim == nil {
		if len(s.authLim) > 2048 {
			s.authLim = map[string]*rate.Limiter{}
		}
		lim = rate.NewLimiter(rate.Every(4*time.Second), 15)
		s.authLim[key] = lim
	}
	return lim.Allow()
}

func sessionTokenFromRequest(r *http.Request) string {
	if c, err := r.Cookie(sessionCookieName); err == nil && strings.HasPrefix(c.Value, "atpq_") {
		return c.Value
	}
	if ah := r.Header.Get("Authorization"); strings.HasPrefix(ah, "Bearer atpq_") {
		return strings.TrimSpace(strings.TrimPrefix(ah, "Bearer "))
	}
	return ""
}

func isHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, token string) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   30 * 24 * 3600,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   isHTTPS(r),
	})
}

func clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   isHTTPS(r),
	})
}

func clientIPStr(r *http.Request) string {
	if ip := auth.ClientIP(r); ip != nil {
		return ip.String()
	}
	return ""
}

func (s *Server) currentAccount(r *http.Request) (*users.User, string, error) {
	tok := sessionTokenFromRequest(r)
	if tok == "" {
		return nil, "", users.ErrUnauthorized
	}
	return s.Users.AuthenticateSession(tok, clientIPStr(r))
}

func (s *Server) needUser(h func(http.ResponseWriter, *http.Request, *users.User, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		u, sid, err := s.currentAccount(r)
		if err != nil {
			httpErr(w, 401, "registered account sign-in required (guest data stays local in browser storage)")
			return
		}
		h(w, r, u, sid)
	}
}

func (s *Server) accountMe(w http.ResponseWriter, r *http.Request) {
	cors(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(204)
		return
	}
	u, sid, err := s.currentAccount(r)
	if err != nil {
		writeJSON(w, map[string]any{
			"authenticated":      false,
			"guest_mode":         "local_only",
			"allow_registration": s.allowRegistration(),
			"security":           users.SecurityProfile(),
		})
		return
	}
	meta, _ := s.Users.VaultInfo(u.ID)
	sessions, _ := s.Users.ListSessions(u.ID, sid)
	writeJSON(w, map[string]any{
		"authenticated":      true,
		"user":               u,
		"vault":              meta,
		"sessions":           sessions,
		"allow_registration": s.allowRegistration(),
		"security":           users.SecurityProfile(),
	})
}

func (s *Server) accountRegister(w http.ResponseWriter, r *http.Request) {
	cors(w)
	if !s.allowRegistration() {
		httpErr(w, 403, "account registration is disabled on this server")
		return
	}
	if !s.allowAuthWrite(r) {
		httpErr(w, 429, "too many authentication attempts; try again shortly")
		return
	}
	var req struct {
		Username    string `json:"username"`
		DisplayName string `json:"display_name"`
		Password    string `json:"password"`
		Device      string `json:"device"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if req.Device == "" {
		req.Device = r.UserAgent()
	}
	usr, tok, codes, err := s.Users.Register(req.Username, req.DisplayName, req.Password, req.Device, clientIPStr(r))
	if errors.Is(err, users.ErrInvalidInput) {
		httpErr(w, 400, err.Error())
		return
	}
	if errors.Is(err, users.ErrUserExists) {
		httpErr(w, 409, "that username is already taken")
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	setSessionCookie(w, r, tok)
	meta, _ := s.Users.VaultInfo(usr.ID)
	w.WriteHeader(201)
	writeJSON(w, map[string]any{
		"authenticated":  true,
		"user":           usr,
		"vault":          meta,
		"recovery_codes": codes,
		"security":       users.SecurityProfile(),
	})
}

func (s *Server) accountLogin(w http.ResponseWriter, r *http.Request) {
	cors(w)
	if !s.allowAuthWrite(r) {
		httpErr(w, 429, "too many sign-in attempts; try again shortly")
		return
	}
	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Device   string `json:"device"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if req.Device == "" {
		req.Device = r.UserAgent()
	}
	usr, tok, err := s.Users.Login(req.Username, req.Password, req.Device, clientIPStr(r))
	if errors.Is(err, users.ErrUnauthorized) {
		httpErr(w, 401, "invalid username or password")
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	setSessionCookie(w, r, tok)
	meta, _ := s.Users.VaultInfo(usr.ID)
	writeJSON(w, map[string]any{
		"authenticated": true,
		"user":          usr,
		"vault":         meta,
		"security":      users.SecurityProfile(),
	})
}

func (s *Server) accountLogout(w http.ResponseWriter, r *http.Request) {
	cors(w)
	var req struct {
		All bool `json:"all"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req)
	tok := sessionTokenFromRequest(r)
	if req.All && tok != "" {
		if u, _, err := s.Users.AuthenticateSession(tok, clientIPStr(r)); err == nil {
			_ = s.Users.LogoutAll(u.ID)
		}
	} else if tok != "" {
		_ = s.Users.Logout(tok)
	}
	clearSessionCookie(w, r)
	writeJSON(w, map[string]any{"authenticated": false, "guest_mode": "local_only"})
}

func (s *Server) accountChangePassword(w http.ResponseWriter, r *http.Request, u *users.User, _ string) {
	var req struct {
		CurrentPassword string `json:"current_password"`
		NewPassword     string `json:"new_password"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	err := s.Users.ChangePassword(u.ID, req.CurrentPassword, req.NewPassword)
	if errors.Is(err, users.ErrUnauthorized) {
		httpErr(w, 401, "current password did not match")
		return
	}
	if errors.Is(err, users.ErrInvalidInput) {
		httpErr(w, 400, err.Error())
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (s *Server) accountRecover(w http.ResponseWriter, r *http.Request) {
	cors(w)
	if !s.allowAuthWrite(r) {
		httpErr(w, 429, "too many recovery attempts; try again shortly")
		return
	}
	var req struct {
		Username     string `json:"username"`
		RecoveryCode string `json:"recovery_code"`
		NewPassword  string `json:"new_password"`
		Device       string `json:"device"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if req.Device == "" {
		req.Device = r.UserAgent()
	}
	usr, tok, err := s.Users.RecoverPassword(req.Username, req.RecoveryCode, req.NewPassword, req.Device, clientIPStr(r))
	if errors.Is(err, users.ErrInvalidInput) {
		httpErr(w, 400, err.Error())
		return
	}
	if errors.Is(err, users.ErrUnauthorized) {
		httpErr(w, 401, "username or recovery code is invalid")
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	setSessionCookie(w, r, tok)
	meta, _ := s.Users.VaultInfo(usr.ID)
	writeJSON(w, map[string]any{
		"authenticated": true,
		"user":          usr,
		"vault":         meta,
		"security":      users.SecurityProfile(),
	})
}

func (s *Server) accountRotateKEM(w http.ResponseWriter, r *http.Request, u *users.User, _ string) {
	upd, err := s.Users.RotateKEM(u.ID)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	meta, _ := s.Users.VaultInfo(u.ID)
	writeJSON(w, map[string]any{
		"user":  upd,
		"vault": meta,
	})
}

func (s *Server) accountRevokeSession(w http.ResponseWriter, r *http.Request, u *users.User, curSID string) {
	sid := r.PathValue("sid")
	err := s.Users.RevokeSession(u.ID, sid)
	if errors.Is(err, users.ErrNotFound) {
		httpErr(w, 404, "session not found")
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	if sid == curSID {
		clearSessionCookie(w, r)
	}
	sessions, _ := s.Users.ListSessions(u.ID, curSID)
	writeJSON(w, map[string]any{"sessions": sessions, "logged_out": sid == curSID})
}

func (s *Server) accountDelete(w http.ResponseWriter, r *http.Request, u *users.User, _ string) {
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	err := s.Users.DeleteAccount(u.ID, req.Password)
	if errors.Is(err, users.ErrUnauthorized) {
		httpErr(w, 401, "password did not match")
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	clearSessionCookie(w, r)
	writeJSON(w, map[string]any{"deleted": true, "authenticated": false})
}

func (s *Server) accountVaultGet(w http.ResponseWriter, r *http.Request, u *users.User, _ string) {
	vd, err := s.Users.LoadVault(u.ID)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, vd)
}

func (s *Server) accountVaultPut(w http.ResponseWriter, r *http.Request, u *users.User, _ string) {
	var req struct {
		ExpectedRev int64           `json:"expected_rev"`
		Payload     json.RawMessage `json:"payload"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, (16<<20)+4096)).Decode(&req); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	meta, err := s.Users.SaveVault(u.ID, req.Payload, req.ExpectedRev)
	if errors.Is(err, users.ErrInvalidInput) {
		httpErr(w, 400, err.Error())
		return
	}
	if errors.Is(err, users.ErrVaultTooLarge) {
		httpErr(w, 413, err.Error())
		return
	}
	if errors.Is(err, users.ErrConflict) {
		cur, _ := s.Users.VaultInfo(u.ID)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(409)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error(), "vault": cur})
		return
	}
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"vault": meta})
}

func (s *Server) accountVaultDelete(w http.ResponseWriter, r *http.Request, u *users.User, _ string) {
	if err := s.Users.DeleteVault(u.ID); err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	meta, _ := s.Users.VaultInfo(u.ID)
	writeJSON(w, map[string]any{"vault": meta})
}
