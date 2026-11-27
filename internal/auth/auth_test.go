package auth

import (
	"net"
	"net/http/httptest"
	"testing"
)

func lanStore() *Store {
	s := &Store{LANOpenRead: true, AnonRPS: 1000, ComputeRPS: 1}
	for _, c := range []string{"192.168.0.0/16", "10.0.0.0/8"} {
		_, n, _ := net.ParseCIDR(c)
		s.LANNets = append(s.LANNets, n)
	}
	return s
}

func TestClientIPTrustsHeadersOnlyFromLoopback(t *testing.T) {
	cases := []struct {
		peer, xff, xreal, want string
	}{
		{"127.0.0.1:5000", "", "192.168.1.20", "192.168.1.20"},   // Caddy sets X-Real-IP
		{"127.0.0.1:5000", "192.168.1.21", "", "192.168.1.21"},   // Caddy X-Forwarded-For
		{"203.0.113.9:4433", "192.168.1.20", "192.168.1.20", "203.0.113.9"}, // forged by a direct (H3) peer
		{"192.168.1.50:4433", "203.0.113.9", "", "192.168.1.50"},  // LAN peer forging an outside address: still its own IP
	}
	for _, c := range cases {
		r := httptest.NewRequest("GET", "/tiles/x/0/0/0.png", nil)
		r.RemoteAddr = c.peer
		if c.xff != "" {
			r.Header.Set("X-Forwarded-For", c.xff)
		}
		if c.xreal != "" {
			r.Header.Set("X-Real-IP", c.xreal)
		}
		if got := ClientIP(r).String(); got != c.want {
			t.Errorf("peer %s xff %q xreal %q: got %s want %s", c.peer, c.xff, c.xreal, got, c.want)
		}
	}
}

func TestAnonymousOnlyForTrustedLAN(t *testing.T) {
	s := lanStore()
	if ok, _ := s.Anonymous(net.ParseIP("203.0.113.9"), false); ok {
		t.Fatal("outside address must not get anonymous access")
	}
	if ok, _ := s.Anonymous(net.ParseIP("192.168.1.20"), false); !ok {
		t.Fatal("LAN address should get anonymous read")
	}
	// compute endpoints: tight per-IP limit (1 rps, burst 4)
	n := 0
	for i := 0; i < 20; i++ {
		if ok, _ := s.Anonymous(net.ParseIP("10.1.2.3"), true); ok {
			n++
		}
	}
	if n > 5 {
		t.Fatalf("compute limiter let %d requests through", n)
	}
	s.LANOpenRead = false
	if ok, _ := s.Anonymous(net.ParseIP("192.168.1.20"), false); ok {
		t.Fatal("anonymous access must be off when disabled")
	}
}

func TestAnonKeyHasNoWriteOrAdmin(t *testing.T) {
	for _, sc := range []string{ScopeAdmin, ScopeSeed, "poi:write:spectranode", "poi:read:spectranode"} {
		if AnonKey.Has(sc) {
			t.Errorf("anonymous principal must not have %s", sc)
		}
	}
}
