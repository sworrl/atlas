package route

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"
)

// MatrixRequest asks for road driving distance & time from every Origin to every Destination.
type MatrixRequest struct {
	Origins      []Point `json:"origins"`
	Destinations []Point `json:"destinations"`
}

// MatrixCell is one (origin, destination) driving metric pair.
type MatrixCell struct {
	DistanceM   float64 `json:"distance_m"`
	DurationS   float64 `json:"duration_s"`
	DistanceMi  float64 `json:"distance_mi"`
	DurationMin float64 `json:"duration_min"`
	Estimated   bool    `json:"estimated,omitempty"`
}

// MatrixResponse returns an len(Origins) x len(Destinations) matrix.
type MatrixResponse struct {
	Source string         `json:"source"` // "osrm" | "estimated" | "mixed"
	Cached bool           `json:"cached,omitempty"`
	Rows   [][]MatrixCell `json:"rows"`
}

// ComputeMatrix calls OSRM /table/v1/driving/ (or falls back per-cell to haversine
// road-multiplier estimates) and caches successful OSRM responses in SQLite.
func (s *Service) ComputeMatrix(ctx context.Context, origins, destinations []Point) (*MatrixResponse, error) {
	if len(origins) == 0 || len(destinations) == 0 {
		return nil, errors.New("origins and destinations required")
	}
	if len(origins)+len(destinations) > 95 {
		return nil, errors.New("total origins + destinations must not exceed 95")
	}

	cacheKey := matrixCacheKey(origins, destinations)
	if s.db != nil {
		var payload string
		var updated int64
		if err := s.db.QueryRow(`SELECT payload, updated FROM route_cache WHERE cache_key = ?`, cacheKey).Scan(&payload, &updated); err == nil {
			if time.Now().Unix()-updated < 30*86400 && payload != "" {
				var mr MatrixResponse
				if json.Unmarshal([]byte(payload), &mr) == nil && len(mr.Rows) == len(origins) {
					mr.Cached = true
					return &mr, nil
				}
			}
		}
	}

	var coords strings.Builder
	var srcIdx []string
	var dstIdx []string
	for i, o := range origins {
		if i > 0 {
			coords.WriteByte(';')
		}
		fmt.Fprintf(&coords, "%.5f,%.5f", o.Lon, o.Lat)
		srcIdx = append(srcIdx, fmt.Sprintf("%d", i))
	}
	baseDst := len(origins)
	for j, d := range destinations {
		coords.WriteByte(';')
		fmt.Fprintf(&coords, "%.5f,%.5f", d.Lon, d.Lat)
		dstIdx = append(dstIdx, fmt.Sprintf("%d", baseDst+j))
	}

	u := fmt.Sprintf("%s/table/v1/driving/%s?sources=%s&destinations=%s&annotations=duration,distance",
		strings.TrimRight(s.OSRMBase, "/"),
		coords.String(),
		strings.Join(srcIdx, ";"),
		strings.Join(dstIdx, ";"),
	)

	cctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()

	var osrmPayload struct {
		Code      string       `json:"code"`
		Durations [][]*float64 `json:"durations"`
		Distances [][]*float64 `json:"distances"`
	}
	osrmOK := false
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, u, nil)
	if err == nil {
		req.Header.Set("User-Agent", "Atlas/1.0")
		if resp, err := s.client.Do(req); err == nil {
			if resp.StatusCode == 200 {
				if json.NewDecoder(resp.Body).Decode(&osrmPayload) == nil && osrmPayload.Code == "Ok" {
					osrmOK = true
				}
			}
			resp.Body.Close()
		}
	}

	rows := make([][]MatrixCell, len(origins))
	anyEst := false
	anyOSRM := false
	for i, o := range origins {
		row := make([]MatrixCell, len(destinations))
		for j, d := range destinations {
			var got bool
			if osrmOK && i < len(osrmPayload.Distances) && j < len(osrmPayload.Distances[i]) &&
				i < len(osrmPayload.Durations) && j < len(osrmPayload.Durations[i]) {
				dm := osrmPayload.Distances[i][j]
				ds := osrmPayload.Durations[i][j]
				if dm != nil && ds != nil && *dm >= 0 && *ds >= 0 {
					row[j] = MatrixCell{
						DistanceM:   math.Round(*dm),
						DurationS:   math.Round(*ds),
						DistanceMi:  round1(*dm / metersPerMile),
						DurationMin: math.Round(*ds / 60.0),
					}
					got = true
					anyOSRM = true
				}
			}
			if !got {
				straightM := haversineMeters(o.Lat, o.Lon, d.Lat, d.Lon)
				roadM := straightM * 1.28
				roadMi := roadM / metersPerMile
				mins := math.Max(4, math.Round((roadMi/36.0)*60.0))
				row[j] = MatrixCell{
					DistanceM:   math.Round(roadM),
					DurationS:   mins * 60,
					DistanceMi:  round1(roadMi),
					DurationMin: mins,
					Estimated:   true,
				}
				anyEst = true
			}
		}
		rows[i] = row
	}

	src := "osrm"
	if !anyOSRM {
		src = "estimated"
	} else if anyEst {
		src = "mixed"
	}
	res := &MatrixResponse{
		Source: src,
		Rows:   rows,
	}

	if s.db != nil && anyOSRM && !anyEst {
		if b, err := json.Marshal(res); err == nil {
			_, _ = s.db.Exec(`INSERT OR REPLACE INTO route_cache(cache_key, payload, updated) VALUES(?, ?, ?)`,
				cacheKey, string(b), time.Now().Unix())
		}
	}
	return res, nil
}

func matrixCacheKey(origins, destinations []Point) string {
	var b strings.Builder
	b.WriteString("matrix:v1:")
	for i, o := range origins {
		if i > 0 {
			b.WriteByte(';')
		}
		fmt.Fprintf(&b, "%.4f,%.4f", o.Lat, o.Lon)
	}
	b.WriteByte('|')
	for j, d := range destinations {
		if j > 0 {
			b.WriteByte(';')
		}
		fmt.Fprintf(&b, "%.4f,%.4f", d.Lat, d.Lon)
	}
	sum := sha1.Sum([]byte(b.String()))
	return "mx:" + hex.EncodeToString(sum[:])
}
