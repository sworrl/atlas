package auth

import (
	"crypto"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	ipGrantTTL   = 30 * 24 * time.Hour
	challengeTTL = 5 * time.Minute
	pairCodeTTL  = 5 * time.Minute
)

// DefaultPasskeyScopes are granted to devices linked via Passkey.
var DefaultPasskeyScopes = []string{
	ScopeTiles, ScopePOIR, ScopeSeed, ScopeAdmin, "poi:write:*", "poi:read:*",
}

type Passkey struct {
	CredID    string    `json:"id"`
	Name      string    `json:"name"`
	Alg       int       `json:"alg"`
	SignCount uint32    `json:"sign_count"`
	KeyID     int64     `json:"key_id"`
	Created   time.Time `json:"created"`
	LastUsed  time.Time `json:"last_used,omitempty"`
	LastIP    string    `json:"last_ip,omitempty"`
	UserAgent string    `json:"user_agent,omitempty"`
	BoundIPs  []string  `json:"bound_ips,omitempty"`
	pubKey    []byte
	keyToken  string
}

type IPGrant struct {
	IP          string    `json:"ip"`
	CredID      string    `json:"cred_id"`
	PasskeyName string    `json:"passkey_name,omitempty"`
	KeyID       int64     `json:"key_id"`
	Sig         string    `json:"sig"`
	SigPrefix   string    `json:"sig_prefix"`
	Payload     string    `json:"payload"`
	Issued      time.Time `json:"issued"`
	Expires     time.Time `json:"expires"`
	UserAgent   string    `json:"user_agent,omitempty"`
	Verified    bool      `json:"verified"`
}

type challengeEntry struct {
	challenge string
	rpID      string
	name      string
	expires   time.Time
}

type pairCodeEntry struct {
	code      string
	createdBy string
	expires   time.Time
}

func (s *Store) initPasskeys() error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS auth_secrets(k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS passkeys(
			cred_id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			pub_key BLOB NOT NULL,
			alg INTEGER NOT NULL,
			sign_count INTEGER NOT NULL DEFAULT 0,
			key_id INTEGER NOT NULL,
			key_token TEXT NOT NULL DEFAULT '',
			created INTEGER NOT NULL,
			last_used INTEGER NOT NULL DEFAULT 0,
			last_ip TEXT NOT NULL DEFAULT '',
			user_agent TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE TABLE IF NOT EXISTS passkey_ip_grants(
			ip TEXT PRIMARY KEY,
			cred_id TEXT NOT NULL,
			key_id INTEGER NOT NULL,
			sig TEXT NOT NULL,
			payload TEXT NOT NULL,
			issued INTEGER NOT NULL,
			expires INTEGER NOT NULL,
			user_agent TEXT NOT NULL DEFAULT ''
		)`,
	}
	for _, q := range stmts {
		if _, err := s.db.Exec(q); err != nil {
			return err
		}
	}
	var hexSec string
	err := s.db.QueryRow(`SELECT v FROM auth_secrets WHERE k='hmac_secret'`).Scan(&hexSec)
	if err != nil || len(hexSec) < 64 {
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			return err
		}
		hexSec = hex.EncodeToString(raw)
		if _, err := s.db.Exec(`INSERT OR REPLACE INTO auth_secrets(k,v) VALUES('hmac_secret',?)`, hexSec); err != nil {
			return err
		}
	}
	s.hmacSecret, err = hex.DecodeString(hexSec)
	return err
}

func (s *Store) reloadPasskeys() error {
	rows, err := s.db.Query(`SELECT cred_id,name,pub_key,alg,sign_count,key_id,key_token,created,last_used,last_ip,user_agent FROM passkeys`)
	if err != nil {
		return err
	}
	defer rows.Close()
	pks := map[string]*Passkey{}
	for rows.Next() {
		var p Passkey
		var c, lu int64
		var sc int64
		if err := rows.Scan(&p.CredID, &p.Name, &p.pubKey, &p.Alg, &sc, &p.KeyID, &p.keyToken, &c, &lu, &p.LastIP, &p.UserAgent); err != nil {
			return err
		}
		p.SignCount = uint32(sc)
		p.Created = time.Unix(c, 0)
		if lu > 0 {
			p.LastUsed = time.Unix(lu, 0)
		}
		pk := p
		pks[p.CredID] = &pk
	}

	grows, err := s.db.Query(`SELECT ip,cred_id,key_id,sig,payload,issued,expires,user_agent FROM passkey_ip_grants`)
	if err != nil {
		return err
	}
	defer grows.Close()
	grants := map[string]*IPGrant{}
	now := time.Now().Unix()
	for grows.Next() {
		var g IPGrant
		var iss, exp int64
		if err := grows.Scan(&g.IP, &g.CredID, &g.KeyID, &g.Sig, &g.Payload, &iss, &exp, &g.UserAgent); err != nil {
			return err
		}
		if exp < now {
			continue
		}
		g.Issued = time.Unix(iss, 0)
		g.Expires = time.Unix(exp, 0)
		if len(g.Sig) >= 16 {
			g.SigPrefix = g.Sig[:16]
		}
		if pk := pks[g.CredID]; pk != nil {
			g.PasskeyName = pk.Name
			pk.BoundIPs = append(pk.BoundIPs, g.IP)
		}
		g.Verified = s.verifyGrantMAC(g.Payload, g.Sig)
		gg := g
		grants[g.IP] = &gg
	}

	s.mu.Lock()
	s.passkeys = pks
	s.ipGrants = grants
	s.mu.Unlock()
	return nil
}

func (s *Store) signMAC(payload string) string {
	mac := hmac.New(sha256.New, s.hmacSecret)
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

func (s *Store) verifyGrantMAC(payload, sigHex string) bool {
	want := s.signMAC(payload)
	return hmac.Equal([]byte(want), []byte(sigHex))
}

func (s *Store) encryptToken(plain string) string {
	key := sha256.Sum256(append(append([]byte{}, s.hmacSecret...), []byte("key_token")...))
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return ""
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return ""
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return ""
	}
	ct := gcm.Seal(nonce, nonce, []byte(plain), nil)
	return base64.RawURLEncoding.EncodeToString(ct)
}

func (s *Store) decryptToken(enc string) string {
	if enc == "" {
		return ""
	}
	raw, err := base64.RawURLEncoding.DecodeString(enc)
	if err != nil {
		return ""
	}
	key := sha256.Sum256(append(append([]byte{}, s.hmacSecret...), []byte("key_token")...))
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return ""
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil || len(raw) < gcm.NonceSize() {
		return ""
	}
	nonce, ct := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	pt, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return ""
	}
	return string(pt)
}

// BindIP cryptographically signs and persists an IP address grant tied to a Passkey credential.
func (s *Store) BindIP(ipStr, credID string, keyID int64, assertionTag, userAgent string) (*IPGrant, string, error) {
	if ipStr == "" {
		return nil, "", errors.New("missing client IP")
	}
	if assertionTag == "" {
		assertionTag = "bind"
	}
	now := time.Now()
	exp := now.Add(ipGrantTTL)
	payload := fmt.Sprintf("v1|%s|%s|%d|%d|%d|%s", ipStr, credID, keyID, now.Unix(), exp.Unix(), assertionTag)
	sig := s.signMAC(payload)
	_, err := s.db.Exec(`INSERT OR REPLACE INTO passkey_ip_grants(ip,cred_id,key_id,sig,payload,issued,expires,user_agent) VALUES(?,?,?,?,?,?,?,?)`,
		ipStr, credID, keyID, sig, payload, now.Unix(), exp.Unix(), userAgent)
	if err != nil {
		return nil, "", err
	}
	_, _ = s.db.Exec(`UPDATE passkeys SET last_used=?, last_ip=? WHERE cred_id=?`, now.Unix(), ipStr, credID)
	_ = s.reloadPasskeys()

	proofPayload := fmt.Sprintf("v1|%s|%d|%d|%d", credID, keyID, now.Unix(), exp.Unix())
	proofSig := s.signMAC("proof|" + proofPayload)
	proofCookie := base64.RawURLEncoding.EncodeToString([]byte(proofPayload)) + "." + proofSig

	s.mu.RLock()
	g := s.ipGrants[ipStr]
	s.mu.RUnlock()
	if g == nil {
		g = &IPGrant{
			IP: ipStr, CredID: credID, KeyID: keyID, Sig: sig, SigPrefix: sig[:16],
			Payload: payload, Issued: now, Expires: exp, UserAgent: userAgent, Verified: true,
		}
	}
	return g, proofCookie, nil
}

// UnbindIP removes a cryptographic IP binding.
func (s *Store) UnbindIP(ipStr string) error {
	if _, err := s.db.Exec(`DELETE FROM passkey_ip_grants WHERE ip=?`, ipStr); err != nil {
		return err
	}
	return s.reloadPasskeys()
}

// LookupIPGrant checks if ip has a valid, unrevoked, HMAC-verified passkey IP grant.
func (s *Store) LookupIPGrant(ip net.IP) (*Key, *IPGrant) {
	if ip == nil {
		return nil, nil
	}
	ipStr := ip.String()
	s.mu.RLock()
	g := s.ipGrants[ipStr]
	var pk *Passkey
	if g != nil {
		pk = s.passkeys[g.CredID]
	}
	s.mu.RUnlock()
	if g == nil || pk == nil {
		return nil, nil
	}
	if time.Now().After(g.Expires) {
		return nil, nil
	}
	if !s.verifyGrantMAC(g.Payload, g.Sig) {
		return nil, nil
	}
	// Verify payload fields match the grant record.
	parts := strings.Split(g.Payload, "|")
	if len(parts) < 6 || parts[0] != "v1" || parts[1] != ipStr || parts[2] != g.CredID {
		return nil, nil
	}
	k := s.byID(g.KeyID)
	if k == nil || k.Revoked {
		return nil, nil
	}
	return k, g
}

// VerifyIPProofCookie verifies the signed atlas_ip_proof cookie and, if the
// client's IP changed (e.g. phone roaming between Wi-Fi and cellular),
// automatically re-binds the current IP.
func (s *Store) VerifyIPProofCookie(cookieVal string, clientIP net.IP, userAgent string) (*Key, *IPGrant) {
	dot := strings.IndexByte(cookieVal, '.')
	if dot <= 0 {
		return nil, nil
	}
	b64, sig := cookieVal[:dot], cookieVal[dot+1:]
	raw, err := base64.RawURLEncoding.DecodeString(b64)
	if err != nil {
		return nil, nil
	}
	payload := string(raw)
	if !s.verifyGrantMAC("proof|"+payload, sig) {
		return nil, nil
	}
	parts := strings.Split(payload, "|")
	if len(parts) != 5 || parts[0] != "v1" {
		return nil, nil
	}
	credID := parts[1]
	keyID, err1 := strconv.ParseInt(parts[2], 10, 64)
	expUnix, err2 := strconv.ParseInt(parts[4], 10, 64)
	if err1 != nil || err2 != nil || time.Now().Unix() > expUnix {
		return nil, nil
	}
	s.mu.RLock()
	pk := s.passkeys[credID]
	s.mu.RUnlock()
	if pk == nil {
		return nil, nil
	}
	k := s.byID(keyID)
	if k == nil || k.Revoked {
		return nil, nil
	}
	if clientIP != nil {
		if _, g := s.LookupIPGrant(clientIP); g != nil && g.CredID == credID {
			return k, g
		}
		g, _, err := s.BindIP(clientIP.String(), credID, keyID, "roam", userAgent)
		if err == nil {
			return k, g
		}
	}
	return k, nil
}

// LookupRequest resolves authentication from explicit API key, signed passkey
// cookie proof, or cryptographically bound client IP.
func (s *Store) LookupRequest(r *http.Request) (*Key, *IPGrant, string) {
	ip := ClientIP(r)
	noIPGrant := r.Header.Get("X-Atlas-No-IP-Grant") != ""
	secret := Secret(r)
	if secret != "" {
		k := s.Lookup(secret)
		if k == nil {
			return nil, nil, ""
		}
		var g *IPGrant
		if !noIPGrant && ip != nil {
			_, g = s.LookupIPGrant(ip)
			if g == nil {
				// If this key belongs to a passkey, keep its current IP bound.
				s.mu.RLock()
				var matchPK *Passkey
				for _, pk := range s.passkeys {
					if pk.KeyID == k.ID {
						matchPK = pk
						break
					}
				}
				s.mu.RUnlock()
				if matchPK != nil {
					g, _, _ = s.BindIP(ip.String(), matchPK.CredID, k.ID, "key-roam", r.UserAgent())
				}
			}
		}
		return k, g, "key"
	}
	if noIPGrant {
		return nil, nil, ""
	}
	if c, err := r.Cookie("atlas_ip_proof"); err == nil && c.Value != "" {
		if k, g := s.VerifyIPProofCookie(c.Value, ip, r.UserAgent()); k != nil {
			return k, g, "passkey-ip"
		}
	}
	if k, g := s.LookupIPGrant(ip); k != nil {
		return k, g, "passkey-ip"
	}
	return nil, nil, ""
}

// PasskeyByKeyID returns the Passkey associated with a key ID, if any.
func (s *Store) PasskeyByKeyID(keyID int64) *Passkey {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, pk := range s.passkeys {
		if pk.KeyID == keyID {
			return pk
		}
	}
	return nil
}

// ListPasskeys returns all registered passkeys sorted by creation time.
func (s *Store) ListPasskeys() []*Passkey {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Passkey, 0, len(s.passkeys))
	for _, pk := range s.passkeys {
		cp := *pk
		out = append(out, &cp)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Created.Before(out[b].Created) })
	return out
}

// HasPasskeys reports whether at least one passkey is registered.
func (s *Store) HasPasskeys() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.passkeys) > 0
}

// DeletePasskey removes a passkey, its IP grants, and revokes its associated key.
func (s *Store) DeletePasskey(credID string) error {
	s.mu.RLock()
	pk := s.passkeys[credID]
	s.mu.RUnlock()
	if pk == nil {
		return errors.New("passkey not found")
	}
	_, _ = s.db.Exec(`DELETE FROM passkey_ip_grants WHERE cred_id=?`, credID)
	if _, err := s.db.Exec(`DELETE FROM passkeys WHERE cred_id=?`, credID); err != nil {
		return err
	}
	if pk.KeyID > 0 {
		_ = s.Revoke(pk.KeyID)
	}
	return s.reloadPasskeys()
}

// CreatePairCode creates a short-lived 6-digit code to link a phone or second browser.
func (s *Store) CreatePairCode(createdBy string) (string, time.Time) {
	s.chalMu.Lock()
	defer s.chalMu.Unlock()
	now := time.Now()
	for k, v := range s.pairCodes {
		if now.After(v.expires) {
			delete(s.pairCodes, k)
		}
	}
	var code string
	for {
		n, _ := rand.Int(rand.Reader, big.NewInt(900000))
		code = fmt.Sprintf("%06d", 100000+n.Int64())
		if _, exists := s.pairCodes[code]; !exists {
			break
		}
	}
	exp := now.Add(pairCodeTTL)
	s.pairCodes[code] = &pairCodeEntry{code: code, createdBy: createdBy, expires: exp}
	return code, exp
}

// ConsumePairCode validates and consumes a 6-digit pairing code.
func (s *Store) ConsumePairCode(code string) bool {
	code = strings.TrimSpace(strings.ReplaceAll(code, "-", ""))
	if code == "" {
		return false
	}
	s.chalMu.Lock()
	defer s.chalMu.Unlock()
	e, ok := s.pairCodes[code]
	if !ok {
		return false
	}
	delete(s.pairCodes, code)
	return time.Now().Before(e.expires)
}

// CheckPairCode checks whether a pairing code is valid without consuming it yet.
func (s *Store) CheckPairCode(code string) bool {
	code = strings.TrimSpace(strings.ReplaceAll(code, "-", ""))
	if code == "" {
		return false
	}
	s.chalMu.Lock()
	defer s.chalMu.Unlock()
	e, ok := s.pairCodes[code]
	return ok && time.Now().Before(e.expires)
}

func (s *Store) newChallenge(rpID, name string) string {
	raw := make([]byte, 32)
	_, _ = rand.Read(raw)
	ch := base64.RawURLEncoding.EncodeToString(raw)
	s.chalMu.Lock()
	now := time.Now()
	for k, v := range s.challenges {
		if now.After(v.expires) {
			delete(s.challenges, k)
		}
	}
	s.challenges[ch] = &challengeEntry{challenge: ch, rpID: rpID, name: name, expires: now.Add(challengeTTL)}
	s.chalMu.Unlock()
	return ch
}

func (s *Store) consumeChallenge(ch string) (*challengeEntry, bool) {
	s.chalMu.Lock()
	defer s.chalMu.Unlock()
	e, ok := s.challenges[ch]
	if !ok {
		return nil, false
	}
	delete(s.challenges, ch)
	if time.Now().After(e.expires) {
		return nil, false
	}
	return e, true
}

// --- WebAuthn Ceremonies ---

type RegistrationOptions struct {
	Challenge              string         `json:"challenge"`
	RP                     map[string]any `json:"rp"`
	User                   map[string]any `json:"user"`
	PubKeyCredParams       []map[string]any `json:"pubKeyCredParams"`
	AuthenticatorSelection map[string]any `json:"authenticatorSelection"`
	Timeout                int            `json:"timeout"`
	Attestation            string         `json:"attestation"`
}

func (s *Store) BeginRegistration(rpID, deviceName string) *RegistrationOptions {
	if strings.TrimSpace(deviceName) == "" {
		deviceName = "Atlas Device"
	}
	ch := s.newChallenge(rpID, deviceName)
	uid := make([]byte, 16)
	_, _ = rand.Read(uid)
	return &RegistrationOptions{
		Challenge: ch,
		RP:        map[string]any{"name": "Atlas", "id": rpID},
		User: map[string]any{
			"id":          base64.RawURLEncoding.EncodeToString(uid),
			"name":        deviceName,
			"displayName": deviceName,
		},
		PubKeyCredParams: []map[string]any{
			{"type": "public-key", "alg": -7},   // ES256 (P-256)
			{"type": "public-key", "alg": -8},   // EdDSA (Ed25519)
			{"type": "public-key", "alg": -257}, // RS256
		},
		AuthenticatorSelection: map[string]any{
			"residentKey":      "preferred",
			"userVerification": "preferred",
		},
		Timeout:     120000,
		Attestation: "none",
	}
}

type RegisterFinishReq struct {
	Name              string `json:"name"`
	CredID            string `json:"cred_id"`
	ClientDataJSON    string `json:"client_data_json"`
	AuthenticatorData string `json:"authenticator_data"`
	AttestationObject string `json:"attestation_object"`
	PublicKeySPKI     string `json:"public_key_spki"`
	Alg               int    `json:"alg"`
	PairCode          string `json:"pair_code,omitempty"`
}

type PasskeyAuthResult struct {
	Key     string   `json:"key"`
	Info    *Key     `json:"info"`
	Passkey *Passkey `json:"passkey"`
	IPGrant *IPGrant `json:"ip_grant"`
	IPProof string   `json:"-"`
}

type clientData struct {
	Type      string `json:"type"`
	Challenge string `json:"challenge"`
	Origin    string `json:"origin"`
}

func (s *Store) FinishRegistration(rpID, clientIP, userAgent string, req RegisterFinishReq) (*PasskeyAuthResult, error) {
	if req.CredID == "" || req.ClientDataJSON == "" {
		return nil, errors.New("missing passkey credential data")
	}
	cdBytes, err := base64.RawURLEncoding.DecodeString(req.ClientDataJSON)
	if err != nil {
		return nil, errors.New("bad clientDataJSON encoding")
	}
	var cd clientData
	if err := json.Unmarshal(cdBytes, &cd); err != nil {
		return nil, errors.New("bad clientDataJSON")
	}
	if cd.Type != "webauthn.create" {
		return nil, errors.New("unexpected WebAuthn ceremony type")
	}
	ce, ok := s.consumeChallenge(cd.Challenge)
	if !ok {
		return nil, errors.New("passkey challenge expired or already used")
	}
	effectiveRP := ce.rpID
	if effectiveRP == "" {
		effectiveRP = rpID
	}

	var authData []byte
	if req.AuthenticatorData != "" {
		authData, err = base64.RawURLEncoding.DecodeString(req.AuthenticatorData)
		if err != nil {
			return nil, errors.New("bad authenticatorData")
		}
	} else if req.AttestationObject != "" {
		attBytes, err := base64.RawURLEncoding.DecodeString(req.AttestationObject)
		if err != nil {
			return nil, errors.New("bad attestationObject")
		}
		authData, err = extractAuthDataFromAttestation(attBytes)
		if err != nil {
			return nil, err
		}
	}
	if len(authData) < 37 {
		return nil, errors.New("authenticatorData too short")
	}
	rpHash := sha256.Sum256([]byte(effectiveRP))
	if !hmac.Equal(authData[:32], rpHash[:]) {
		return nil, fmt.Errorf("RP ID hash mismatch for %s", effectiveRP)
	}
	flags := authData[32]
	if flags&0x01 == 0 {
		return nil, errors.New("user presence flag not set")
	}
	signCount := binary.BigEndian.Uint32(authData[33:37])

	var spkiBytes []byte
	alg := req.Alg
	if req.PublicKeySPKI != "" {
		spkiBytes, err = base64.RawURLEncoding.DecodeString(req.PublicKeySPKI)
		if err != nil {
			return nil, errors.New("bad public_key_spki encoding")
		}
		if _, err := x509.ParsePKIXPublicKey(spkiBytes); err != nil {
			spkiBytes = nil
		}
	}
	if len(spkiBytes) == 0 {
		var coseAlg int
		spkiBytes, coseAlg, err = extractPublicKeyFromAuthData(authData)
		if err != nil {
			return nil, fmt.Errorf("public key parse failed: %w", err)
		}
		if alg == 0 {
			alg = coseAlg
		}
	}
	if alg == 0 {
		alg = -7
	}

	devName := strings.TrimSpace(req.Name)
	if devName == "" {
		devName = ce.name
	}
	if devName == "" {
		devName = "Linked Device"
	}

	secret, k, err := s.Create("passkey:"+devName, DefaultPasskeyScopes, 1000, "Passkey linked device ("+devName+")")
	if err != nil {
		return nil, err
	}
	encTok := s.encryptToken(secret)
	now := time.Now().Unix()
	_, err = s.db.Exec(`INSERT OR REPLACE INTO passkeys(cred_id,name,pub_key,alg,sign_count,key_id,key_token,created,last_used,last_ip,user_agent) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		req.CredID, devName, spkiBytes, alg, signCount, k.ID, encTok, now, now, clientIP, userAgent)
	if err != nil {
		return nil, err
	}
	_ = s.reloadPasskeys()

	attDigest := sha256.Sum256(append(append([]byte{}, authData...), cdBytes...))
	tag := hex.EncodeToString(attDigest[:8])
	grant, proof, err := s.BindIP(clientIP, req.CredID, k.ID, tag, userAgent)
	if err != nil {
		return nil, err
	}
	s.mu.RLock()
	pk := s.passkeys[req.CredID]
	s.mu.RUnlock()
	return &PasskeyAuthResult{Key: secret, Info: k, Passkey: pk, IPGrant: grant, IPProof: proof}, nil
}

type LoginOptions struct {
	Challenge        string           `json:"challenge"`
	RPID             string           `json:"rpId"`
	Timeout          int              `json:"timeout"`
	UserVerification string           `json:"userVerification"`
	AllowCredentials []map[string]any `json:"allowCredentials,omitempty"`
}

func (s *Store) BeginLogin(rpID string) (*LoginOptions, error) {
	pks := s.ListPasskeys()
	ch := s.newChallenge(rpID, "")
	var allow []map[string]any
	for _, pk := range pks {
		allow = append(allow, map[string]any{
			"type":       "public-key",
			"id":         pk.CredID,
			"transports": []string{"internal", "hybrid", "usb", "nfc", "ble"},
		})
	}
	return &LoginOptions{
		Challenge:        ch,
		RPID:             rpID,
		Timeout:          120000,
		UserVerification: "preferred",
		AllowCredentials: allow,
	}, nil
}

type LoginFinishReq struct {
	CredID            string `json:"cred_id"`
	ClientDataJSON    string `json:"client_data_json"`
	AuthenticatorData string `json:"authenticator_data"`
	Signature         string `json:"signature"`
}

func (s *Store) FinishLogin(rpID, clientIP, userAgent string, req LoginFinishReq) (*PasskeyAuthResult, error) {
	s.mu.RLock()
	pk := s.passkeys[req.CredID]
	s.mu.RUnlock()
	if pk == nil {
		return nil, errors.New("unknown passkey credential")
	}
	cdBytes, err := base64.RawURLEncoding.DecodeString(req.ClientDataJSON)
	if err != nil {
		return nil, errors.New("bad clientDataJSON encoding")
	}
	var cd clientData
	if err := json.Unmarshal(cdBytes, &cd); err != nil {
		return nil, errors.New("bad clientDataJSON")
	}
	if cd.Type != "webauthn.get" {
		return nil, errors.New("unexpected WebAuthn ceremony type")
	}
	ce, ok := s.consumeChallenge(cd.Challenge)
	if !ok {
		return nil, errors.New("passkey challenge expired or already used")
	}
	effectiveRP := ce.rpID
	if effectiveRP == "" {
		effectiveRP = rpID
	}
	authData, err := base64.RawURLEncoding.DecodeString(req.AuthenticatorData)
	if err != nil || len(authData) < 37 {
		return nil, errors.New("bad authenticatorData")
	}
	rpHash := sha256.Sum256([]byte(effectiveRP))
	if !hmac.Equal(authData[:32], rpHash[:]) {
		return nil, fmt.Errorf("RP ID hash mismatch for %s", effectiveRP)
	}
	if authData[32]&0x01 == 0 {
		return nil, errors.New("user presence flag not set")
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(req.Signature)
	if err != nil || len(sigBytes) == 0 {
		return nil, errors.New("bad signature encoding")
	}

	cdHash := sha256.Sum256(cdBytes)
	signed := append(append([]byte{}, authData...), cdHash[:]...)
	if err := verifyWebAuthnSignature(pk.pubKey, signed, sigBytes); err != nil {
		return nil, fmt.Errorf("signature verification failed: %w", err)
	}

	signCount := binary.BigEndian.Uint32(authData[33:37])
	if signCount > pk.SignCount {
		_, _ = s.db.Exec(`UPDATE passkeys SET sign_count=? WHERE cred_id=?`, signCount, pk.CredID)
	}

	k := s.byID(pk.KeyID)
	secret := s.decryptToken(pk.keyToken)
	if k == nil || k.Revoked || secret == "" {
		var err error
		secret, k, err = s.Create("passkey:"+pk.Name, DefaultPasskeyScopes, 1000, "Passkey linked device ("+pk.Name+")")
		if err != nil {
			return nil, err
		}
		encTok := s.encryptToken(secret)
		_, _ = s.db.Exec(`UPDATE passkeys SET key_id=?, key_token=? WHERE cred_id=?`, k.ID, encTok, pk.CredID)
	}

	sigDigest := sha256.Sum256(sigBytes)
	tag := hex.EncodeToString(sigDigest[:8])
	grant, proof, err := s.BindIP(clientIP, pk.CredID, k.ID, tag, userAgent)
	if err != nil {
		return nil, err
	}
	s.mu.RLock()
	updatedPK := s.passkeys[pk.CredID]
	s.mu.RUnlock()
	return &PasskeyAuthResult{Key: secret, Info: k, Passkey: updatedPK, IPGrant: grant, IPProof: proof}, nil
}

// RedeemPairDevice links a device directly using a valid 6-digit pairing code
// (useful when linking a phone browser or webview via code).
func (s *Store) RedeemPairDevice(code, deviceName, clientIP, userAgent string) (*PasskeyAuthResult, error) {
	if !s.ConsumePairCode(code) {
		return nil, errors.New("invalid or expired 6-digit pairing code")
	}
	if strings.TrimSpace(deviceName) == "" {
		deviceName = "Paired Phone"
	}
	rawID := make([]byte, 16)
	_, _ = rand.Read(rawID)
	credID := "pair_" + base64.RawURLEncoding.EncodeToString(rawID)
	secret, k, err := s.Create("paired:"+deviceName, DefaultPasskeyScopes, 1000, "Paired device ("+deviceName+")")
	if err != nil {
		return nil, err
	}
	encTok := s.encryptToken(secret)
	now := time.Now().Unix()
	_, err = s.db.Exec(`INSERT OR REPLACE INTO passkeys(cred_id,name,pub_key,alg,sign_count,key_id,key_token,created,last_used,last_ip,user_agent) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		credID, deviceName, []byte{}, 0, 0, k.ID, encTok, now, now, clientIP, userAgent)
	if err != nil {
		return nil, err
	}
	_ = s.reloadPasskeys()
	grant, proof, err := s.BindIP(clientIP, credID, k.ID, "paircode", userAgent)
	if err != nil {
		return nil, err
	}
	s.mu.RLock()
	pk := s.passkeys[credID]
	s.mu.RUnlock()
	return &PasskeyAuthResult{Key: secret, Info: k, Passkey: pk, IPGrant: grant, IPProof: proof}, nil
}

func verifyWebAuthnSignature(spki []byte, signed, sig []byte) error {
	pub, err := x509.ParsePKIXPublicKey(spki)
	if err != nil {
		return err
	}
	switch pk := pub.(type) {
	case *ecdsa.PublicKey:
		digest := sha256.Sum256(signed)
		if ecdsa.VerifyASN1(pk, digest[:], sig) {
			return nil
		}
		if len(sig) == 64 {
			r := new(big.Int).SetBytes(sig[:32])
			s := new(big.Int).SetBytes(sig[32:])
			if ecdsa.Verify(pk, digest[:], r, s) {
				return nil
			}
		}
		return errors.New("ECDSA signature invalid")
	case ed25519.PublicKey:
		if ed25519.Verify(pk, signed, sig) {
			return nil
		}
		return errors.New("Ed25519 signature invalid")
	case *rsa.PublicKey:
		digest := sha256.Sum256(signed)
		return rsa.VerifyPKCS1v15(pk, crypto.SHA256, digest[:], sig)
	default:
		return errors.New("unsupported public key type")
	}
}

// --- Minimal CBOR / COSE parser for fallback attestationObject / authData ---

func extractAuthDataFromAttestation(att []byte) ([]byte, error) {
	v, _, err := cborDecode(att, 0)
	if err != nil {
		return nil, err
	}
	m, ok := v.(map[any]any)
	if !ok {
		return nil, errors.New("attestationObject not a CBOR map")
	}
	ad, ok := m["authData"].([]byte)
	if !ok {
		return nil, errors.New("authData missing in attestationObject")
	}
	return ad, nil
}

func extractPublicKeyFromAuthData(authData []byte) ([]byte, int, error) {
	if len(authData) < 55 || authData[32]&0x40 == 0 {
		return nil, 0, errors.New("no attestedCredentialData in authData")
	}
	credLen := int(binary.BigEndian.Uint16(authData[53:55]))
	coseOffset := 55 + credLen
	if len(authData) <= coseOffset {
		return nil, 0, errors.New("authData truncated before COSE key")
	}
	v, _, err := cborDecode(authData, coseOffset)
	if err != nil {
		return nil, 0, err
	}
	m, ok := v.(map[any]any)
	if !ok {
		return nil, 0, errors.New("COSE key is not a map")
	}
	kty, _ := toInt(m[int64(1)])
	alg, _ := toInt(m[int64(3)])
	switch kty {
	case 2: // EC2 (P-256)
		xBytes, _ := m[int64(-2)].([]byte)
		yBytes, _ := m[int64(-3)].([]byte)
		if len(xBytes) == 0 || len(yBytes) == 0 {
			return nil, 0, errors.New("EC2 COSE key missing x/y")
		}
		pub := &ecdsa.PublicKey{
			Curve: elliptic.P256(),
			X:     new(big.Int).SetBytes(xBytes),
			Y:     new(big.Int).SetBytes(yBytes),
		}
		spki, err := x509.MarshalPKIXPublicKey(pub)
		return spki, alg, err
	case 1: // OKP (Ed25519)
		xBytes, _ := m[int64(-2)].([]byte)
		if len(xBytes) != ed25519.PublicKeySize {
			return nil, 0, errors.New("OKP COSE key bad Ed25519 length")
		}
		spki, err := x509.MarshalPKIXPublicKey(ed25519.PublicKey(xBytes))
		return spki, alg, err
	case 3: // RSA
		nBytes, _ := m[int64(-1)].([]byte)
		eBytes, _ := m[int64(-2)].([]byte)
		if len(nBytes) == 0 || len(eBytes) == 0 {
			return nil, 0, errors.New("RSA COSE key missing n/e")
		}
		pub := &rsa.PublicKey{
			N: new(big.Int).SetBytes(nBytes),
			E: int(new(big.Int).SetBytes(eBytes).Int64()),
		}
		spki, err := x509.MarshalPKIXPublicKey(pub)
		return spki, alg, err
	default:
		return nil, 0, fmt.Errorf("unsupported COSE kty %d", kty)
	}
}

func toInt(v any) (int, bool) {
	if i, ok := v.(int64); ok {
		return int(i), true
	}
	return 0, false
}

func cborDecode(b []byte, off int) (any, int, error) {
	if off >= len(b) {
		return nil, off, errors.New("cbor EOF")
	}
	ib := b[off]
	off++
	major := ib >> 5
	ai := ib & 0x1f
	val, next, err := cborUint(b, off, ai)
	if err != nil {
		return nil, off, err
	}
	off = next
	switch major {
	case 0:
		return int64(val), off, nil
	case 1:
		return -1 - int64(val), off, nil
	case 2:
		if off+int(val) > len(b) {
			return nil, off, errors.New("cbor bytes EOF")
		}
		out := append([]byte{}, b[off:off+int(val)]...)
		return out, off + int(val), nil
	case 3:
		if off+int(val) > len(b) {
			return nil, off, errors.New("cbor text EOF")
		}
		out := string(b[off : off+int(val)])
		return out, off + int(val), nil
	case 4:
		arr := make([]any, 0, int(val))
		for i := 0; i < int(val); i++ {
			elem, nOff, err := cborDecode(b, off)
			if err != nil {
				return nil, off, err
			}
			arr = append(arr, elem)
			off = nOff
		}
		return arr, off, nil
	case 5:
		mp := make(map[any]any, int(val))
		for i := 0; i < int(val); i++ {
			k, nOff, err := cborDecode(b, off)
			if err != nil {
				return nil, off, err
			}
			v, nOff2, err := cborDecode(b, nOff)
			if err != nil {
				return nil, nOff, err
			}
			mp[k] = v
			off = nOff2
		}
		return mp, off, nil
	case 7:
		return nil, off, nil
	default:
		return nil, off, fmt.Errorf("unsupported cbor major %d", major)
	}
}

func cborUint(b []byte, off int, ai byte) (uint64, int, error) {
	switch {
	case ai < 24:
		return uint64(ai), off, nil
	case ai == 24:
		if off+1 > len(b) {
			return 0, off, errors.New("cbor uint8 EOF")
		}
		return uint64(b[off]), off + 1, nil
	case ai == 25:
		if off+2 > len(b) {
			return 0, off, errors.New("cbor uint16 EOF")
		}
		return uint64(binary.BigEndian.Uint16(b[off : off+2])), off + 2, nil
	case ai == 26:
		if off+4 > len(b) {
			return 0, off, errors.New("cbor uint32 EOF")
		}
		return uint64(binary.BigEndian.Uint32(b[off : off+4])), off + 4, nil
	case ai == 27:
		if off+8 > len(b) {
			return 0, off, errors.New("cbor uint64 EOF")
		}
		return binary.BigEndian.Uint64(b[off : off+8]), off + 8, nil
	default:
		return 0, off, errors.New("unsupported cbor additional info")
	}
}

// Keep asn1 import used for any raw signature conversions.
var _ = asn1.Marshal
