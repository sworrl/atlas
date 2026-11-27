package auth

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net"
	"testing"

	_ "modernc.org/sqlite"
)

func TestPasskeyRegisterLoginAndIPBinding(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	s, err := Open(db)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Begin registration
	rpID := "atlas.example.com"
	regOpts := s.BeginRegistration(rpID, "Test Desktop Chrome")
	if regOpts.Challenge == "" {
		t.Fatal("expected challenge")
	}

	// Generate P-256 keypair simulating browser WebAuthn authenticator
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	spki, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatal(err)
	}

	// Build authenticatorData (32-byte rpIdHash + 1-byte flags(UP=0x01|UV=0x04) + 4-byte signCount)
	rpHash := sha256.Sum256([]byte(rpID))
	authData := make([]byte, 37)
	copy(authData[:32], rpHash[:])
	authData[32] = 0x05 // UP | UV
	binary.BigEndian.PutUint32(authData[33:37], 1)

	cdJSON, _ := json.Marshal(map[string]any{
		"type":      "webauthn.create",
		"challenge": regOpts.Challenge,
		"origin":    "https://" + rpID,
	})

	credID := base64.RawURLEncoding.EncodeToString([]byte("test-cred-id-123456"))
	res, err := s.FinishRegistration(rpID, "192.168.1.50", "Mozilla/5.0 Chrome/130", RegisterFinishReq{
		Name:              "Test Desktop Chrome",
		CredID:            credID,
		ClientDataJSON:    base64.RawURLEncoding.EncodeToString(cdJSON),
		AuthenticatorData: base64.RawURLEncoding.EncodeToString(authData),
		PublicKeySPKI:     base64.RawURLEncoding.EncodeToString(spki),
		Alg:               -7,
	})
	if err != nil {
		t.Fatalf("FinishRegistration failed: %v", err)
	}
	if res.Key == "" || res.IPGrant == nil || !res.IPGrant.Verified {
		t.Fatalf("unexpected registration result: %+v", res)
	}

	// 2. Verify cryptographic IP grant lookup for 192.168.1.50
	k, grant := s.LookupIPGrant(net.ParseIP("192.168.1.50"))
	if k == nil || grant == nil {
		t.Fatal("expected valid IP grant for 192.168.1.50")
	}
	if !k.Has(ScopeAdmin) || !k.Has(ScopeSeed) {
		t.Fatalf("expected full scopes on passkey key, got %v", k.Scopes)
	}

	// 3. Verify login ceremony from a second IP (e.g. phone on 192.168.1.51)
	loginOpts, err := s.BeginLogin(rpID)
	if err != nil {
		t.Fatal(err)
	}
	cdLogin, _ := json.Marshal(map[string]any{
		"type":      "webauthn.get",
		"challenge": loginOpts.Challenge,
		"origin":    "https://" + rpID,
	})
	binary.BigEndian.PutUint32(authData[33:37], 2)
	cdHash := sha256.Sum256(cdLogin)
	signed := append(append([]byte{}, authData...), cdHash[:]...)
	digest := sha256.Sum256(signed)
	sig, err := ecdsa.SignASN1(rand.Reader, priv, digest[:])
	if err != nil {
		t.Fatal(err)
	}

	loginRes, err := s.FinishLogin(rpID, "192.168.1.51", "Mozilla/5.0 iPhone", LoginFinishReq{
		CredID:            credID,
		ClientDataJSON:    base64.RawURLEncoding.EncodeToString(cdLogin),
		AuthenticatorData: base64.RawURLEncoding.EncodeToString(authData),
		Signature:         base64.RawURLEncoding.EncodeToString(sig),
	})
	if err != nil {
		t.Fatalf("FinishLogin failed: %v", err)
	}
	if loginRes.Key != res.Key {
		t.Fatalf("expected same decrypted key on synced passkey login, got %s vs %s", loginRes.Key, res.Key)
	}
	if _, g2 := s.LookupIPGrant(net.ParseIP("192.168.1.51")); g2 == nil {
		t.Fatal("expected 192.168.1.51 to be cryptographically bound after login")
	}

	// 4. Verify roaming IP proof cookie updates IP when roaming to 100.64.1.25
	kRoam, gRoam := s.VerifyIPProofCookie(loginRes.IPProof, net.ParseIP("100.64.1.25"), "Mozilla/5.0 iPhone")
	if kRoam == nil || gRoam == nil || gRoam.IP != "100.64.1.25" {
		t.Fatalf("expected roaming IP proof cookie to bind 100.64.1.25, got %v %v", kRoam, gRoam)
	}
}
