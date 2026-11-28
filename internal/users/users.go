// Package users provides post-quantum user authentication, recovery codes,
// opaque sessions, and ML-KEM-1024 + HKDF-SHA3-256 + AES-256-GCM server vaults.
package users

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/mlkem"
	"crypto/rand"
	"crypto/sha3"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/argon2"
)

const (
	argonMemoryKiB = 64 * 1024
	argonTime      = 3
	argonThreads   = 4
	argonKeyLen    = 32

	sessionTTL     = 30 * 24 * time.Hour
	maxVaultBytes  = 16 << 20 // 16 MiB JSON payload cap per user vault
	vaultCipherTag = "ML-KEM-1024+HKDF-SHA3-256+AES-256-GCM"
)

var (
	ErrInvalidInput  = errors.New("invalid input")
	ErrUserExists    = errors.New("username already exists")
	ErrUnauthorized  = errors.New("invalid credentials or session")
	ErrNotFound      = errors.New("not found")
	ErrConflict      = errors.New("vault revision conflict")
	ErrVaultTooLarge = errors.New("vault payload exceeds 16 MiB limit")

	validUserRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,31}$`)
)

// SecuritySpec describes the cryptographic primitives protecting registered user accounts and vaults.
type SecuritySpec struct {
	KEM       string `json:"kem"`
	AEAD      string `json:"aead"`
	KDF       string `json:"kdf"`
	Hash      string `json:"hash"`
	Session   string `json:"session"`
	Transport string `json:"transport"`
}

// SecurityProfile returns the active post-quantum security configuration metadata.
func SecurityProfile() SecuritySpec {
	return SecuritySpec{
		KEM:       "ML-KEM-1024 (NIST FIPS 203)",
		AEAD:      "AES-256-GCM (256-bit, Grover-safe)",
		KDF:       "Argon2id (64 MiB, t=3, p=4) + HKDF-SHA3-256",
		Hash:      "SHA3-256 (NIST FIPS 202)",
		Session:   "256-bit opaque token (SHA3-256 hashed, HttpOnly SameSite=Strict)",
		Transport: "TLS 1.3 (X25519MLKEM768 hybrid PQ KEX)",
	}
}

type User struct {
	ID             string `json:"id"`
	Username       string `json:"username"`
	DisplayName    string `json:"display_name"`
	Role           string `json:"role"`
	KEMAlg         string `json:"kem_alg"`
	KEMFingerprint string `json:"kem_fingerprint"`
	CreatedAt      int64  `json:"created_at"`
	UpdatedAt      int64  `json:"updated_at"`
}

type SessionInfo struct {
	ID        string `json:"id"`
	Device    string `json:"device"`
	IP        string `json:"ip"`
	CreatedAt int64  `json:"created_at"`
	LastSeen  int64  `json:"last_seen"`
	ExpiresAt int64  `json:"expires_at"`
	Current   bool   `json:"current"`
}

type VaultMeta struct {
	HasVault       bool   `json:"has_vault"`
	Rev            int64  `json:"rev"`
	Cipher         string `json:"cipher"`
	KEMFingerprint string `json:"kem_fingerprint,omitempty"`
	SizeBytes      int    `json:"size_bytes"`
	UpdatedAt      int64  `json:"updated_at"`
}

type VaultData struct {
	VaultMeta
	Payload json.RawMessage `json:"payload,omitempty"`
}

type Store struct {
	db        *sql.DB
	masterKey []byte
	mu        sync.Mutex
}

// Open initializes user/session/vault SQLite tables and loads or creates the
// 256-bit master wrapping key for user ML-KEM-1024 decapsulation seeds.
// If masterKeyPath is empty (e.g. unit tests), an ephemeral 32-byte key is generated.
func Open(db *sql.DB, masterKeyPath string) (*Store, error) {
	if db == nil {
		return nil, errors.New("nil db")
	}
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			username TEXT NOT NULL UNIQUE,
			display_name TEXT NOT NULL DEFAULT '',
			role TEXT NOT NULL DEFAULT 'user',
			pw_hash TEXT NOT NULL,
			user_salt BLOB NOT NULL,
			kem_ek BLOB NOT NULL,
			kem_seed_enc BLOB NOT NULL,
			kem_seed_nonce BLOB NOT NULL,
			kem_fp TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS user_sessions (
			id TEXT PRIMARY KEY,
			token_hash TEXT NOT NULL UNIQUE,
			user_id TEXT NOT NULL,
			device TEXT NOT NULL DEFAULT '',
			ip TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			last_seen INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id)`,
		`CREATE TABLE IF NOT EXISTS user_recovery_codes (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id TEXT NOT NULL,
			code_hash TEXT NOT NULL,
			used_at INTEGER NOT NULL DEFAULT 0
		)`,
		`CREATE INDEX IF NOT EXISTS idx_user_recovery_user ON user_recovery_codes(user_id)`,
		`CREATE TABLE IF NOT EXISTS user_vaults (
			user_id TEXT PRIMARY KEY,
			rev INTEGER NOT NULL DEFAULT 1,
			kem_ct BLOB NOT NULL,
			hkdf_salt BLOB NOT NULL,
			nonce BLOB NOT NULL,
			ciphertext BLOB NOT NULL,
			size_bytes INTEGER NOT NULL DEFAULT 0,
			updated_at INTEGER NOT NULL
		)`,
	} {
		if _, err := db.Exec(q); err != nil {
			return nil, err
		}
	}

	mk, err := loadOrCreateMasterKey(masterKeyPath)
	if err != nil {
		return nil, err
	}
	return &Store{db: db, masterKey: mk}, nil
}

func loadOrCreateMasterKey(path string) ([]byte, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		k := make([]byte, 32)
		if _, err := rand.Read(k); err != nil {
			return nil, err
		}
		return k, nil
	}
	if b, err := os.ReadFile(path); err == nil {
		if len(b) == 32 {
			return b, nil
		}
		s := strings.TrimSpace(string(b))
		if dec, err2 := hex.DecodeString(s); err2 == nil && len(dec) == 32 {
			return dec, nil
		}
		if dec, err2 := base64.StdEncoding.DecodeString(s); err2 == nil && len(dec) == 32 {
			return dec, nil
		}
		return nil, fmt.Errorf("invalid pq master key format in %s", path)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	k := make([]byte, 32)
	if _, err := rand.Read(k); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, k, 0o600); err != nil {
		return nil, err
	}
	return k, nil
}

func normalizeUsername(u string) string {
	return strings.ToLower(strings.TrimSpace(u))
}

func validateCredentials(username, password string) (string, error) {
	u := normalizeUsername(username)
	if !validUserRe.MatchString(u) {
		return "", fmt.Errorf("%w: username must be 3-32 characters (lowercase letters, digits, ., _, -)", ErrInvalidInput)
	}
	if len(password) < 10 || len(password) > 256 {
		return "", fmt.Errorf("%w: password must be 10-256 characters", ErrInvalidInput)
	}
	return u, nil
}

func randomHexID(prefix string, nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(b), nil
}

func hashPassword(password string) (string, error) {
	salt := make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	dk := argon2.IDKey([]byte(password), salt, argonTime, argonMemoryKiB, argonThreads, argonKeyLen)
	return fmt.Sprintf("argon2id$v=19$m=%d,t=%d,p=%d$%s$%s",
		argonMemoryKiB, argonTime, argonThreads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(dk)), nil
}

func verifyPassword(password, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 5 || parts[0] != "argon2id" || parts[1] != "v=19" {
		return false
	}
	var m uint32
	var t uint32
	var p uint8
	if _, err := fmt.Sscanf(parts[2], "m=%d,t=%d,p=%d", &m, &t, &p); err != nil || m == 0 || t == 0 || p == 0 {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[3])
	if err != nil || len(salt) < 8 {
		return false
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(want) == 0 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, t, m, p, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

func kemFingerprint(ekBytes []byte) string {
	sum := sha3.Sum256(ekBytes)
	return hex.EncodeToString(sum[:8])
}

func (s *Store) wrapKEMSeed(userID string, userSalt, seed []byte) (nonce, ct []byte, err error) {
	k, err := hkdf.Key(sha3.New256, s.masterKey, userSalt, "atlas-pq-mlkem1024-seed-v1", 32)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(k)
	if err != nil {
		return nil, nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, err
	}
	nonce = make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, err
	}
	ct = aead.Seal(nil, nonce, seed, []byte("seed:"+userID))
	return nonce, ct, nil
}

func (s *Store) unwrapKEMSeed(userID string, userSalt, nonce, ct []byte) (*mlkem.DecapsulationKey1024, error) {
	k, err := hkdf.Key(sha3.New256, s.masterKey, userSalt, "atlas-pq-mlkem1024-seed-v1", 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(k)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	seed, err := aead.Open(nil, nonce, ct, []byte("seed:"+userID))
	if err != nil {
		return nil, err
	}
	return mlkem.NewDecapsulationKey1024(seed)
}

func encryptVaultPayload(userID string, rev int64, ekBytes []byte, plaintext []byte) (kemCT, hkdfSalt, nonce, ciphertext []byte, err error) {
	ek, err := mlkem.NewEncapsulationKey1024(ekBytes)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	shared, kemCT := ek.Encapsulate()
	hkdfSalt = make([]byte, 32)
	if _, err := rand.Read(hkdfSalt); err != nil {
		return nil, nil, nil, nil, err
	}
	dek, err := hkdf.Key(sha3.New256, shared, hkdfSalt, "atlas-pq-vault-dek-v1", 32)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	block, err := aes.NewCipher(dek)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	nonce = make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, nil, nil, err
	}
	aad := []byte(fmt.Sprintf("atlas-vault-v1:%s:%d", userID, rev))
	ciphertext = aead.Seal(nil, nonce, plaintext, aad)
	return kemCT, hkdfSalt, nonce, ciphertext, nil
}

func decryptVaultPayload(userID string, rev int64, dk *mlkem.DecapsulationKey1024, kemCT, hkdfSalt, nonce, ciphertext []byte) ([]byte, error) {
	shared, err := dk.Decapsulate(kemCT)
	if err != nil {
		return nil, err
	}
	dek, err := hkdf.Key(sha3.New256, shared, hkdfSalt, "atlas-pq-vault-dek-v1", 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(dek)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	aad := []byte(fmt.Sprintf("atlas-vault-v1:%s:%d", userID, rev))
	return aead.Open(nil, nonce, ciphertext, aad)
}

func generateRecoveryCodes(userSalt []byte, n int) (plain []string, hashes []string, err error) {
	const alpha = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	buf := make([]byte, 16)
	for i := 0; i < n; i++ {
		if _, err := rand.Read(buf); err != nil {
			return nil, nil, err
		}
		var b strings.Builder
		for j := 0; j < 16; j++ {
			if j > 0 && j%4 == 0 {
				b.WriteByte('-')
			}
			b.WriteByte(alpha[int(buf[j])%len(alpha)])
		}
		code := b.String()
		plain = append(plain, code)
		hashes = append(hashes, hashRecoveryCode(userSalt, code))
	}
	return plain, hashes, nil
}

func hashRecoveryCode(userSalt []byte, code string) string {
	norm := strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(code), "-", ""))
	h := sha3.New256()
	h.Write(userSalt)
	h.Write([]byte(norm))
	return hex.EncodeToString(h.Sum(nil))
}

func hashSessionToken(token string) string {
	sum := sha3.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (s *Store) createSessionLocked(tx *sql.Tx, userID, device, ip string) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	token := "atpq_" + base64.RawURLEncoding.EncodeToString(raw)
	sid, err := randomHexID("sid_", 12)
	if err != nil {
		return "", err
	}
	now := time.Now().UnixMilli()
	exp := now + sessionTTL.Milliseconds()
	dev := strings.TrimSpace(device)
	if len(dev) > 80 {
		dev = dev[:80]
	}
	if _, err := tx.Exec(
		`INSERT INTO user_sessions(id, token_hash, user_id, device, ip, created_at, last_seen, expires_at) VALUES(?,?,?,?,?,?,?,?)`,
		sid, hashSessionToken(token), userID, dev, strings.TrimSpace(ip), now, now, exp,
	); err != nil {
		return "", err
	}
	return token, nil
}

// Register creates a new user account with an Argon2id password hash,
// a fresh ML-KEM-1024 keypair, 8 single-use SHA3-256 recovery codes, and an initial session.
func (s *Store) Register(username, displayName, password, device, ip string) (user *User, token string, recoveryCodes []string, err error) {
	cleanUser, err := validateCredentials(username, password)
	if err != nil {
		return nil, "", nil, err
	}
	disp := strings.TrimSpace(displayName)
	if disp == "" {
		disp = cleanUser
	}
	if len(disp) > 64 {
		disp = disp[:64]
	}

	pwHash, err := hashPassword(password)
	if err != nil {
		return nil, "", nil, err
	}
	uid, err := randomHexID("usr_", 12)
	if err != nil {
		return nil, "", nil, err
	}
	userSalt := make([]byte, 32)
	if _, err := rand.Read(userSalt); err != nil {
		return nil, "", nil, err
	}
	dk, err := mlkem.GenerateKey1024()
	if err != nil {
		return nil, "", nil, err
	}
	ekBytes := dk.EncapsulationKey().Bytes()
	kemNonce, kemSeedEnc, err := s.wrapKEMSeed(uid, userSalt, dk.Bytes())
	if err != nil {
		return nil, "", nil, err
	}
	fp := kemFingerprint(ekBytes)
	codes, codeHashes, err := generateRecoveryCodes(userSalt, 8)
	if err != nil {
		return nil, "", nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	var exists int
	if err := s.db.QueryRow(`SELECT COUNT(1) FROM users WHERE username = ?`, cleanUser).Scan(&exists); err == nil && exists > 0 {
		return nil, "", nil, ErrUserExists
	}
	var totalUsers int
	_ = s.db.QueryRow(`SELECT COUNT(1) FROM users`).Scan(&totalUsers)
	role := "user"
	if totalUsers == 0 {
		role = "admin"
	}

	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return nil, "", nil, err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(
		`INSERT INTO users(id, username, display_name, role, pw_hash, user_salt, kem_ek, kem_seed_enc, kem_seed_nonce, kem_fp, created_at, updated_at)
		 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		uid, cleanUser, disp, role, pwHash, userSalt, ekBytes, kemSeedEnc, kemNonce, fp, now, now,
	); err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return nil, "", nil, ErrUserExists
		}
		return nil, "", nil, err
	}
	for _, ch := range codeHashes {
		if _, err := tx.Exec(`INSERT INTO user_recovery_codes(user_id, code_hash, used_at) VALUES(?,?,0)`, uid, ch); err != nil {
			return nil, "", nil, err
		}
	}
	tok, err := s.createSessionLocked(tx, uid, device, ip)
	if err != nil {
		return nil, "", nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, "", nil, err
	}

	return &User{
		ID:             uid,
		Username:       cleanUser,
		DisplayName:    disp,
		Role:           role,
		KEMAlg:         "ML-KEM-1024",
		KEMFingerprint: fp,
		CreatedAt:      now,
		UpdatedAt:      now,
	}, tok, codes, nil
}

// Login verifies username + Argon2id password and issues a fresh opaque session token.
func (s *Store) Login(username, password, device, ip string) (*User, string, error) {
	u := normalizeUsername(username)
	if u == "" || password == "" {
		return nil, "", ErrUnauthorized
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	var usr User
	var pwHash string
	err := s.db.QueryRow(
		`SELECT id, username, display_name, role, pw_hash, kem_fp, created_at, updated_at FROM users WHERE username = ?`,
		u,
	).Scan(&usr.ID, &usr.Username, &usr.DisplayName, &usr.Role, &pwHash, &usr.KEMFingerprint, &usr.CreatedAt, &usr.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "", ErrUnauthorized
	}
	if err != nil {
		return nil, "", err
	}
	if !verifyPassword(password, pwHash) {
		return nil, "", ErrUnauthorized
	}
	usr.KEMAlg = "ML-KEM-1024"

	tx, err := s.db.Begin()
	if err != nil {
		return nil, "", err
	}
	defer tx.Rollback()
	tok, err := s.createSessionLocked(tx, usr.ID, device, ip)
	if err != nil {
		return nil, "", err
	}
	if err := tx.Commit(); err != nil {
		return nil, "", err
	}
	return &usr, tok, nil
}

// AuthenticateSession validates an opaque session token and refreshes last_seen.
func (s *Store) AuthenticateSession(token, ip string) (*User, string, error) {
	token = strings.TrimSpace(token)
	if !strings.HasPrefix(token, "atpq_") {
		return nil, "", ErrUnauthorized
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UnixMilli()
	var sid string
	var exp int64
	var usr User
	err := s.db.QueryRow(
		`SELECT s.id, s.expires_at, u.id, u.username, u.display_name, u.role, u.kem_fp, u.created_at, u.updated_at
		 FROM user_sessions s
		 JOIN users u ON u.id = s.user_id
		 WHERE s.token_hash = ?`,
		hashSessionToken(token),
	).Scan(&sid, &exp, &usr.ID, &usr.Username, &usr.DisplayName, &usr.Role, &usr.KEMFingerprint, &usr.CreatedAt, &usr.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "", ErrUnauthorized
	}
	if err != nil {
		return nil, "", err
	}
	if now > exp {
		_, _ = s.db.Exec(`DELETE FROM user_sessions WHERE id = ?`, sid)
		return nil, "", ErrUnauthorized
	}
	usr.KEMAlg = "ML-KEM-1024"
	if ip != "" {
		_, _ = s.db.Exec(`UPDATE user_sessions SET last_seen = ?, ip = ? WHERE id = ?`, now, ip, sid)
	} else {
		_, _ = s.db.Exec(`UPDATE user_sessions SET last_seen = ? WHERE id = ?`, now, sid)
	}
	return &usr, sid, nil
}

// Logout revokes a single opaque session token.
func (s *Store) Logout(token string) error {
	if token == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`DELETE FROM user_sessions WHERE token_hash = ?`, hashSessionToken(token))
	return err
}

// LogoutAll revokes all active sessions for a user.
func (s *Store) LogoutAll(userID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`DELETE FROM user_sessions WHERE user_id = ?`, userID)
	return err
}

// ListSessions lists active sessions for a user, marking currentSID as Current.
func (s *Store) ListSessions(userID, currentSID string) ([]SessionInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UnixMilli()
	_, _ = s.db.Exec(`DELETE FROM user_sessions WHERE user_id = ? AND expires_at < ?`, userID, now)
	rows, err := s.db.Query(
		`SELECT id, device, ip, created_at, last_seen, expires_at FROM user_sessions WHERE user_id = ? ORDER BY last_seen DESC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []SessionInfo{}
	for rows.Next() {
		var si SessionInfo
		if err := rows.Scan(&si.ID, &si.Device, &si.IP, &si.CreatedAt, &si.LastSeen, &si.ExpiresAt); err != nil {
			return nil, err
		}
		si.Current = si.ID == currentSID
		out = append(out, si)
	}
	return out, nil
}

// RevokeSession removes a specific session owned by userID.
func (s *Store) RevokeSession(userID, sessionID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM user_sessions WHERE id = ? AND user_id = ?`, sessionID, userID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// ChangePassword updates a user's password after verifying currentPassword.
func (s *Store) ChangePassword(userID, currentPassword, newPassword string) error {
	if len(newPassword) < 10 || len(newPassword) > 256 {
		return fmt.Errorf("%w: new password must be 10-256 characters", ErrInvalidInput)
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	var pwHash string
	if err := s.db.QueryRow(`SELECT pw_hash FROM users WHERE id = ?`, userID).Scan(&pwHash); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if !verifyPassword(currentPassword, pwHash) {
		return ErrUnauthorized
	}
	nextHash, err := hashPassword(newPassword)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`UPDATE users SET pw_hash = ?, updated_at = ? WHERE id = ?`, nextHash, time.Now().UnixMilli(), userID)
	return err
}

// RecoverPassword resets password using a one-time recovery code, revokes old sessions,
// and returns a fresh session while leaving the user's ML-KEM-1024 encrypted vault intact.
func (s *Store) RecoverPassword(username, recoveryCode, newPassword, device, ip string) (*User, string, error) {
	cleanUser, err := validateCredentials(username, newPassword)
	if err != nil {
		return nil, "", err
	}
	nextHash, err := hashPassword(newPassword)
	if err != nil {
		return nil, "", err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	var usr User
	var userSalt []byte
	err = s.db.QueryRow(
		`SELECT id, username, display_name, role, user_salt, kem_fp, created_at, updated_at FROM users WHERE username = ?`,
		cleanUser,
	).Scan(&usr.ID, &usr.Username, &usr.DisplayName, &usr.Role, &userSalt, &usr.KEMFingerprint, &usr.CreatedAt, &usr.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "", ErrUnauthorized
	}
	if err != nil {
		return nil, "", err
	}
	usr.KEMAlg = "ML-KEM-1024"

	codeHash := hashRecoveryCode(userSalt, recoveryCode)
	var codeRowID int64
	err = s.db.QueryRow(
		`SELECT id FROM user_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at = 0`,
		usr.ID, codeHash,
	).Scan(&codeRowID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "", ErrUnauthorized
	}
	if err != nil {
		return nil, "", err
	}

	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return nil, "", err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(`UPDATE user_recovery_codes SET used_at = ? WHERE id = ?`, now, codeRowID); err != nil {
		return nil, "", err
	}
	if _, err := tx.Exec(`UPDATE users SET pw_hash = ?, updated_at = ? WHERE id = ?`, nextHash, now, usr.ID); err != nil {
		return nil, "", err
	}
	if _, err := tx.Exec(`DELETE FROM user_sessions WHERE user_id = ?`, usr.ID); err != nil {
		return nil, "", err
	}
	tok, err := s.createSessionLocked(tx, usr.ID, device, ip)
	if err != nil {
		return nil, "", err
	}
	if err := tx.Commit(); err != nil {
		return nil, "", err
	}
	usr.UpdatedAt = now
	return &usr, tok, nil
}

// RotateKEM generates a new ML-KEM-1024 keypair and re-encrypts any existing vault
// inside a single database transaction.
func (s *Store) RotateKEM(userID string) (*User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var usr User
	var userSalt, oldSeedEnc, oldSeedNonce []byte
	err := s.db.QueryRow(
		`SELECT id, username, display_name, role, user_salt, kem_seed_enc, kem_seed_nonce, kem_fp, created_at, updated_at
		 FROM users WHERE id = ?`,
		userID,
	).Scan(&usr.ID, &usr.Username, &usr.DisplayName, &usr.Role, &userSalt, &oldSeedEnc, &oldSeedNonce, &usr.KEMFingerprint, &usr.CreatedAt, &usr.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}

	newDK, err := mlkem.GenerateKey1024()
	if err != nil {
		return nil, err
	}
	newEKBytes := newDK.EncapsulationKey().Bytes()
	newFP := kemFingerprint(newEKBytes)
	newNonce, newSeedEnc, err := s.wrapKEMSeed(userID, userSalt, newDK.Bytes())
	if err != nil {
		return nil, err
	}

	var hasVault bool
	var vRev int64
	var oldPlain []byte
	var oldKEMCT, oldHKDFSalt, oldVNonce, oldVCipher []byte
	err = s.db.QueryRow(
		`SELECT rev, kem_ct, hkdf_salt, nonce, ciphertext FROM user_vaults WHERE user_id = ?`,
		userID,
	).Scan(&vRev, &oldKEMCT, &oldHKDFSalt, &oldVNonce, &oldVCipher)
	if err == nil {
		hasVault = true
		oldDK, err := s.unwrapKEMSeed(userID, userSalt, oldSeedNonce, oldSeedEnc)
		if err != nil {
			return nil, err
		}
		oldPlain, err = decryptVaultPayload(userID, vRev, oldDK, oldKEMCT, oldHKDFSalt, oldVNonce, oldVCipher)
		if err != nil {
			return nil, err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(
		`UPDATE users SET kem_ek = ?, kem_seed_enc = ?, kem_seed_nonce = ?, kem_fp = ?, updated_at = ? WHERE id = ?`,
		newEKBytes, newSeedEnc, newNonce, newFP, now, userID,
	); err != nil {
		return nil, err
	}
	if hasVault {
		nextRev := vRev + 1
		nCT, nSalt, nNonce, nCipher, err := encryptVaultPayload(userID, nextRev, newEKBytes, oldPlain)
		if err != nil {
			return nil, err
		}
		if _, err := tx.Exec(
			`UPDATE user_vaults SET rev = ?, kem_ct = ?, hkdf_salt = ?, nonce = ?, ciphertext = ?, size_bytes = ?, updated_at = ? WHERE user_id = ?`,
			nextRev, nCT, nSalt, nNonce, nCipher, len(oldPlain), now, userID,
		); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	usr.KEMAlg = "ML-KEM-1024"
	usr.KEMFingerprint = newFP
	usr.UpdatedAt = now
	return &usr, nil
}

// VaultInfo returns encrypted vault metadata without decrypting payload bytes.
func (s *Store) VaultInfo(userID string) (*VaultMeta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var fp string
	_ = s.db.QueryRow(`SELECT kem_fp FROM users WHERE id = ?`, userID).Scan(&fp)

	var m VaultMeta
	m.Cipher = vaultCipherTag
	m.KEMFingerprint = fp
	err := s.db.QueryRow(
		`SELECT rev, size_bytes, updated_at FROM user_vaults WHERE user_id = ?`,
		userID,
	).Scan(&m.Rev, &m.SizeBytes, &m.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return &m, nil
	}
	if err != nil {
		return nil, err
	}
	m.HasVault = true
	return &m, nil
}

// SaveVault encrypts payload with a fresh ML-KEM-1024 encapsulation + HKDF-SHA3-256 + AES-256-GCM
// and stores only ciphertext and encapsulation parameters in SQLite.
func (s *Store) SaveVault(userID string, payload json.RawMessage, expectedRev int64) (*VaultMeta, error) {
	if len(payload) == 0 || !json.Valid(payload) {
		return nil, fmt.Errorf("%w: valid JSON payload required", ErrInvalidInput)
	}
	if len(payload) > maxVaultBytes {
		return nil, ErrVaultTooLarge
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	var ekBytes []byte
	var fp string
	err := s.db.QueryRow(`SELECT kem_ek, kem_fp FROM users WHERE id = ?`, userID).Scan(&ekBytes, &fp)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}

	var curRev int64
	err = s.db.QueryRow(`SELECT rev FROM user_vaults WHERE user_id = ?`, userID).Scan(&curRev)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if expectedRev > 0 && curRev != expectedRev {
		return nil, ErrConflict
	}

	nextRev := curRev + 1
	kemCT, hkdfSalt, nonce, ct, err := encryptVaultPayload(userID, nextRev, ekBytes, payload)
	if err != nil {
		return nil, err
	}
	now := time.Now().UnixMilli()
	sz := len(payload)
	if _, err := s.db.Exec(
		`INSERT INTO user_vaults(user_id, rev, kem_ct, hkdf_salt, nonce, ciphertext, size_bytes, updated_at)
		 VALUES(?,?,?,?,?,?,?,?)
		 ON CONFLICT(user_id) DO UPDATE SET
		   rev = excluded.rev,
		   kem_ct = excluded.kem_ct,
		   hkdf_salt = excluded.hkdf_salt,
		   nonce = excluded.nonce,
		   ciphertext = excluded.ciphertext,
		   size_bytes = excluded.size_bytes,
		   updated_at = excluded.updated_at`,
		userID, nextRev, kemCT, hkdfSalt, nonce, ct, sz, now,
	); err != nil {
		return nil, err
	}
	return &VaultMeta{
		HasVault:       true,
		Rev:            nextRev,
		Cipher:         vaultCipherTag,
		KEMFingerprint: fp,
		SizeBytes:      sz,
		UpdatedAt:      now,
	}, nil
}

// LoadVault decapsulates the user's ML-KEM-1024 ciphertext, derives the DEK with
// HKDF-SHA3-256, and decrypts the user's JSON payload.
func (s *Store) LoadVault(userID string) (*VaultData, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var userSalt, seedEnc, seedNonce []byte
	var fp string
	err := s.db.QueryRow(
		`SELECT user_salt, kem_seed_enc, kem_seed_nonce, kem_fp FROM users WHERE id = ?`,
		userID,
	).Scan(&userSalt, &seedEnc, &seedNonce, &fp)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}

	out := &VaultData{
		VaultMeta: VaultMeta{
			Cipher:         vaultCipherTag,
			KEMFingerprint: fp,
		},
	}

	var rev, updatedAt int64
	var sz int
	var kemCT, hkdfSalt, nonce, ct []byte
	err = s.db.QueryRow(
		`SELECT rev, kem_ct, hkdf_salt, nonce, ciphertext, size_bytes, updated_at FROM user_vaults WHERE user_id = ?`,
		userID,
	).Scan(&rev, &kemCT, &hkdfSalt, &nonce, &ct, &sz, &updatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}

	dk, err := s.unwrapKEMSeed(userID, userSalt, seedNonce, seedEnc)
	if err != nil {
		return nil, err
	}
	plain, err := decryptVaultPayload(userID, rev, dk, kemCT, hkdfSalt, nonce, ct)
	if err != nil {
		return nil, err
	}
	out.HasVault = true
	out.Rev = rev
	out.SizeBytes = sz
	out.UpdatedAt = updatedAt
	out.Payload = json.RawMessage(plain)
	return out, nil
}

// DeleteVault removes a registered user's server-side encrypted vault without deleting their account.
func (s *Store) DeleteVault(userID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`DELETE FROM user_vaults WHERE user_id = ?`, userID)
	return err
}

// DeleteAccount verifies password and permanently removes the user, all sessions,
// recovery codes, and encrypted vault data.
func (s *Store) DeleteAccount(userID, password string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	var pwHash string
	if err := s.db.QueryRow(`SELECT pw_hash FROM users WHERE id = ?`, userID).Scan(&pwHash); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if !verifyPassword(password, pwHash) {
		return ErrUnauthorized
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		`DELETE FROM user_vaults WHERE user_id = ?`,
		`DELETE FROM user_recovery_codes WHERE user_id = ?`,
		`DELETE FROM user_sessions WHERE user_id = ?`,
		`DELETE FROM users WHERE id = ?`,
	} {
		if _, err := tx.Exec(q, userID); err != nil {
			return err
		}
	}
	return tx.Commit()
}
