package users

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"testing"

	_ "modernc.org/sqlite"
)

func openTestDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestRegisterLoginSessionAndLogout(t *testing.T) {
	st, err := Open(openTestDB(t), "")
	if err != nil {
		t.Fatal(err)
	}

	u1, tok1, codes1, err := st.Register("alice", "Alice", "correct-horse-battery", "Desktop", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if u1.Role != "admin" || len(codes1) != 8 || u1.KEMFingerprint == "" {
		t.Fatalf("unexpected first user: %+v codes=%d", u1, len(codes1))
	}

	u2, _, _, err := st.Register("bob", "Bob", "another-strong-pass", "Phone", "127.0.0.2")
	if err != nil {
		t.Fatal(err)
	}
	if u2.Role != "user" {
		t.Fatalf("expected second user role 'user', got %q", u2.Role)
	}

	if _, _, _, err := st.Register("alice", "Dup", "something-else-123", "", ""); err != ErrUserExists {
		t.Fatalf("expected ErrUserExists, got %v", err)
	}
	if _, _, err := st.Login("alice", "wrong-password", "Desktop", "127.0.0.1"); err != ErrUnauthorized {
		t.Fatalf("expected ErrUnauthorized, got %v", err)
	}

	gotU, sid, err := st.AuthenticateSession(tok1, "127.0.0.1")
	if err != nil || gotU.ID != u1.ID || sid == "" {
		t.Fatalf("session auth failed: u=%v sid=%q err=%v", gotU, sid, err)
	}

	uLogin, tok2, err := st.Login("alice", "correct-horse-battery", "Phone", "127.0.0.3")
	if err != nil || uLogin.ID != u1.ID || tok2 == tok1 {
		t.Fatalf("login failed: err=%v", err)
	}
	sessions, err := st.ListSessions(u1.ID, sid)
	if err != nil || len(sessions) != 2 {
		t.Fatalf("expected 2 sessions, got %d (%v)", len(sessions), err)
	}

	if err := st.Logout(tok1); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.AuthenticateSession(tok1, "127.0.0.1"); err != ErrUnauthorized {
		t.Fatalf("expected logged out session to fail, got %v", err)
	}
}

func TestPQVaultRoundTripAndIsolation(t *testing.T) {
	db := openTestDB(t)
	st, err := Open(db, "")
	if err != nil {
		t.Fatal(err)
	}
	alice, _, _, err := st.Register("alice", "Alice", "alice-super-secret", "PC", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	bob, _, _, err := st.Register("bob", "Bob", "bob-super-secret-2", "PC", "127.0.0.2")
	if err != nil {
		t.Fatal(err)
	}

	secretNote := "TOP-SECRET-PARCEL-42"
	payload := json.RawMessage(`{"root":[{"id":"my","name":"My Places","children":[{"name":"` + secretNote + `"}]}]}`)
	meta, err := st.SaveVault(alice.ID, payload, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !meta.HasVault || meta.Rev != 1 || meta.SizeBytes != len(payload) {
		t.Fatalf("unexpected meta: %+v", meta)
	}

	// Raw DB ciphertext must not contain plaintext secrets
	var rawCT []byte
	if err := db.QueryRow(`SELECT ciphertext FROM user_vaults WHERE user_id = ?`, alice.ID).Scan(&rawCT); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(rawCT, []byte(secretNote)) {
		t.Fatal("plaintext leaked into encrypted ciphertext column")
	}

	// Alice loads decrypted vault cleanly
	loaded, err := st.LoadVault(alice.ID)
	if err != nil || !loaded.HasVault || string(loaded.Payload) != string(payload) {
		t.Fatalf("alice load mismatch: loaded=%+v err=%v", loaded, err)
	}

	// Bob has no vault and never sees Alice's data
	bobVault, err := st.LoadVault(bob.ID)
	if err != nil || bobVault.HasVault {
		t.Fatalf("bob should not have vault: %+v (%v)", bobVault, err)
	}

	// Optimistic revision check
	if _, err := st.SaveVault(alice.ID, json.RawMessage(`{"ok":true}`), 99); err != ErrConflict {
		t.Fatalf("expected ErrConflict, got %v", err)
	}
}

func TestRotateKEMPreservesVault(t *testing.T) {
	st, err := Open(openTestDB(t), "")
	if err != nil {
		t.Fatal(err)
	}
	u, _, _, err := st.Register("carol", "Carol", "carol-passphrase-1", "PC", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	origPayload := json.RawMessage(`{"history":[{"title":"Ridge Camp"}]}`)
	if _, err := st.SaveVault(u.ID, origPayload, 0); err != nil {
		t.Fatal(err)
	}

	rotated, err := st.RotateKEM(u.ID)
	if err != nil {
		t.Fatal(err)
	}
	if rotated.KEMFingerprint == u.KEMFingerprint {
		t.Fatal("expected KEM fingerprint to change on rotation")
	}

	loaded, err := st.LoadVault(u.ID)
	if err != nil || !loaded.HasVault || string(loaded.Payload) != string(origPayload) || loaded.Rev != 2 {
		t.Fatalf("expected vault preserved and re-encrypted at rev 2, got %+v (%v)", loaded, err)
	}
}

func TestRecoveryCodeResetAndSingleUse(t *testing.T) {
	st, err := Open(openTestDB(t), "")
	if err != nil {
		t.Fatal(err)
	}
	u, oldTok, codes, err := st.Register("dave", "Dave", "initial-passphrase-1", "PC", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	origPayload := json.RawMessage(`{"bookmarks":[{"name":"Lookout"}]}`)
	if _, err := st.SaveVault(u.ID, origPayload, 0); err != nil {
		t.Fatal(err)
	}

	uRec, newTok, err := st.RecoverPassword("dave", codes[0], "recovered-passphrase-2", "Laptop", "127.0.0.4")
	if err != nil || uRec.ID != u.ID || newTok == "" {
		t.Fatalf("recovery failed: err=%v", err)
	}
	// Old password and old session rejected; code cannot be reused
	if _, _, err := st.Login("dave", "initial-passphrase-1", "PC", "127.0.0.1"); err != ErrUnauthorized {
		t.Fatalf("old password should fail, got %v", err)
	}
	if _, _, err := st.AuthenticateSession(oldTok, "127.0.0.1"); err != ErrUnauthorized {
		t.Fatalf("old session should be revoked, got %v", err)
	}
	if _, _, err := st.RecoverPassword("dave", codes[0], "third-passphrase-3", "PC", "127.0.0.1"); err != ErrUnauthorized {
		t.Fatalf("recovery code must be single-use, got %v", err)
	}
	if _, _, err := st.Login("dave", "recovered-passphrase-2", "PC", "127.0.0.1"); err != nil {
		t.Fatalf("new password login failed: %v", err)
	}
	loaded, err := st.LoadVault(u.ID)
	if err != nil || string(loaded.Payload) != string(origPayload) {
		t.Fatalf("vault should survive password recovery intact: %+v (%v)", loaded, err)
	}
}

func TestDeleteAccount(t *testing.T) {
	st, err := Open(openTestDB(t), "")
	if err != nil {
		t.Fatal(err)
	}
	u, tok, _, err := st.Register("erin", "Erin", "erin-secret-1234", "PC", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveVault(u.ID, json.RawMessage(`{"x":1}`), 0); err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteAccount(u.ID, "wrong-pass"); err != ErrUnauthorized {
		t.Fatalf("expected ErrUnauthorized for wrong password, got %v", err)
	}
	if err := st.DeleteAccount(u.ID, "erin-secret-1234"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.AuthenticateSession(tok, "127.0.0.1"); err != ErrUnauthorized {
		t.Fatalf("expected deleted session unauthorized, got %v", err)
	}
	if _, err := st.LoadVault(u.ID); err != ErrNotFound {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}
