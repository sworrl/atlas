package server

import (
	"encoding/json"
	"os"

	"github.com/sworrl/atlas/internal/tiles"
)

type Config struct {
	Listen      string             `json:"listen"`
	PublicURL   string             `json:"public_url"`
	DataDir     string             `json:"data_dir"`
	HotPath     string             `json:"hot_path"`
	HotCapGB    float64            `json:"hot_cap_gb"`
	RAMCacheGB  float64            `json:"ram_cache_gb"`
	StateDB     string             `json:"state_db"`
	GazDB       string             `json:"gaz_db"`
	WebDir             string             `json:"web_dir"`
	WorksheetSeedsDir  string             `json:"worksheet_seeds_dir,omitempty"`
	WorksheetShortcuts map[string]string  `json:"worksheet_shortcuts,omitempty"`
	PQMasterKeyPath    string             `json:"pq_master_key_path,omitempty"`
	AllowRegistration  *bool              `json:"allow_registration,omitempty"`
	ScienceDir         string             `json:"science_dir"`
	SciData     string             `json:"sci_data"`
	TLEDir      string             `json:"tle_dir"`
	LANOpenRead bool               `json:"lan_open_read"`
	LANNets     []string           `json:"lan_nets"`    // legacy name for trusted_lan
	TrustedLAN  []string           `json:"trusted_lan"` // anonymous read allowed from these
	AnonRPS     float64            `json:"anon_rps"`
	ComputeRPS  float64            `json:"anon_compute_rps"`
	MaxSeedJobs int                `json:"max_seed_jobs"`
	Layers      []*tiles.Layer     `json:"layers"`
	Vectors     []*tiles.VectorSet `json:"vectors"`
	Themes      []Theme            `json:"themes"`
}

type Theme struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

func LoadConfig(path string) (*Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	c := &Config{Listen: "127.0.0.1:8080", HotCapGB: 60, RAMCacheGB: 2, MaxSeedJobs: 2, LANOpenRead: true, AnonRPS: 400, ComputeRPS: 1}
	if err := json.Unmarshal(b, c); err != nil {
		return nil, err
	}
	if len(c.TrustedLAN) == 0 {
		c.TrustedLAN = append(DefaultTrusted, c.LANNets...)
	}
	return c, nil
}

// DefaultTrusted: private, CGNAT/Tailscale, loopback, ULA and link-local ranges.
var DefaultTrusted = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8",
	"::1/128", "fc00::/7", "fe80::/10", "169.254.0.0/16"}
