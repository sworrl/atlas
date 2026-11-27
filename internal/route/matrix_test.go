package route

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

func TestComputeMatrixAndCache(t *testing.T) {
	calls := 0
	osrmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if !strings.HasPrefix(r.URL.Path, "/table/v1/driving/") {
			http.NotFound(w, r)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{
			"code": "Ok",
			"distances": [][]float64{
				{29129.0, 18000.0},
				{10000.0, 22530.0},
			},
			"durations": [][]float64{
				{1740.0, 1200.0},
				{780.0, 1500.0},
			},
		})
	}))
	defer osrmSrv.Close()

	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	svc, err := Open(db)
	if err != nil {
		t.Fatal(err)
	}
	svc.OSRMBase = osrmSrv.URL

	origins := []Point{{Lat: 28.2531, Lon: -82.1352}, {Lat: 28.0165, Lon: -82.2500}}
	dests := []Point{{Lat: 28.1956, Lon: -82.3510}, {Lat: 28.0711, Lon: -82.4234}}

	res, err := svc.ComputeMatrix(context.Background(), origins, dests)
	if err != nil {
		t.Fatal(err)
	}
	if res.Source != "osrm" || res.Cached {
		t.Fatalf("unexpected source/cached on first call: %+v", res)
	}
	if len(res.Rows) != 2 || len(res.Rows[0]) != 2 {
		t.Fatalf("unexpected matrix shape: %+v", res.Rows)
	}
	if res.Rows[0][0].DistanceMi != 18.1 || res.Rows[0][0].DurationMin != 29 {
		t.Fatalf("unexpected cell[0][0]: %+v", res.Rows[0][0])
	}

	// Second call should hit SQLite cache
	res2, err := svc.ComputeMatrix(context.Background(), origins, dests)
	if err != nil {
		t.Fatal(err)
	}
	if !res2.Cached || calls != 1 {
		t.Fatalf("expected cache hit (calls=1), got cached=%v calls=%d", res2.Cached, calls)
	}
}
