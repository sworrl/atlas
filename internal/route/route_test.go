package route

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestComputeFieldAndContour(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/table/v1/driving/") {
			http.NotFound(w, r)
			return
		}
		coordsPart := strings.TrimPrefix(r.URL.Path, "/table/v1/driving/")
		pts := strings.Split(coordsPart, ";")
		n := len(pts)
		durs := make([]float64, n)
		dists := make([]float64, n)
		dests := make([]map[string]any, n)
		for i := 0; i < n; i++ {
			durs[i] = float64(i) * 120.0  // seconds
			dists[i] = float64(i) * 3200.0 // meters
			dests[i] = map[string]any{"location": []float64{-105.0, 39.7}}
		}
		json.NewEncoder(w).Encode(map[string]any{
			"code":         "Ok",
			"durations":    [][]float64{durs},
			"distances":    [][]float64{dists},
			"destinations": dests,
		})
	}))
	defer srv.Close()

	svc, err := Open(nil)
	if err != nil {
		t.Fatal(err)
	}
	svc.OSRMBase = srv.URL

	df, err := svc.ComputeField(context.Background(), 39.7392, -104.9903, 120, 2.5)
	if err != nil {
		t.Fatalf("ComputeField failed: %v", err)
	}
	if len(df.Samples) != 24*7 {
		t.Fatalf("expected 168 samples, got %d", len(df.Samples))
	}

	distRing := ContourFromField(df, "distance", 40)
	if len(distRing) < 24 {
		t.Fatalf("expected smoothed distance contour, got %d pts", len(distRing))
	}
	timeRing := ContourFromField(df, "time", 60)
	if len(timeRing) < 24 {
		t.Fatalf("expected smoothed time contour, got %d pts", len(timeRing))
	}
}

func TestComputeRoutesMulti(t *testing.T) {
	osrmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{
			"code": "Ok",
			"routes": []map[string]any{
				{
					"distance": 160934.4, // 100 mi
					"duration": 5400.0,   // 1.5 hr
					"geometry": map[string]any{
						"type":        "LineString",
						"coordinates": [][]float64{{-104.99, 39.74}, {-105.3, 39.8}, {-105.9, 40.0}},
					},
					"legs": []map[string]any{
						{
							"summary": "I-70 W, US-40 W",
							"steps": []map[string]any{
								{
									"name":     "Interstate 70",
									"ref":      "I-70 W",
									"distance": 110000.0,
									"duration": 3600.0,
									"classes":  []string{"motorway"},
									"maneuver": map[string]any{"type": "depart", "modifier": "straight", "location": []float64{-104.99, 39.74}},
								},
								{
									"name":     "US Highway 40",
									"ref":      "US-40 W",
									"distance": 50934.4,
									"duration": 1800.0,
									"maneuver": map[string]any{"type": "turn", "modifier": "right", "location": []float64{-105.5, 39.75}},
								},
							},
						},
					},
				},
				{
					"distance": 185000.0,
					"duration": 6600.0,
					"geometry": map[string]any{
						"type":        "LineString",
						"coordinates": [][]float64{{-104.99, 39.74}, {-105.2, 40.1}, {-105.9, 40.0}},
					},
					"legs": []map[string]any{
						{
							"summary": "CO-119, US-36",
							"steps": []map[string]any{
								{
									"name":     "Peak to Peak Highway",
									"ref":      "CO-119",
									"distance": 185000.0,
									"duration": 6600.0,
									"maneuver": map[string]any{"type": "depart", "location": []float64{-104.99, 39.74}},
								},
							},
						},
					},
				},
			},
		})
	}))
	defer osrmSrv.Close()

	svc, _ := Open(nil)
	svc.OSRMBase = osrmSrv.URL
	svc.ValhallaURL = "http://127.0.0.1:1/unreachable" // ensure OSRM alone still works cleanly

	res, err := svc.ComputeRoutes(context.Background(), RouteRequest{
		Origin:      Point{Lat: 39.74, Lon: -104.99, Label: "Denver, CO"},
		Destination: Point{Lat: 40.0, Lon: -105.9, Label: "Granby, CO"},
	})
	if err != nil {
		t.Fatalf("ComputeRoutes failed: %v", err)
	}
	if len(res.Routes) != 2 {
		t.Fatalf("expected 2 distinct routes, got %d", len(res.Routes))
	}
	if res.Routes[0].Miles != 100.0 {
		t.Errorf("expected 100.0 miles, got %v", res.Routes[0].Miles)
	}
	if !res.Routes[0].HasHighway {
		t.Errorf("expected route 0 to have highway flag")
	}
}
