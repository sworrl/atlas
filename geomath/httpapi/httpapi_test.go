package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

type flat struct{}

func (flat) Elevation(lat, lon float64) (float64, bool) { return 100, true }

func TestEndpoints(t *testing.T) {
	dir := os.Getenv("SCI_DIR")
	if dir == "" {
		dir = "/srv/atlas/bulk/sci"
	}
	h := New(Config{DataDir: dir, Elev: flat{}, TLEDir: t.TempDir()})
	for _, u := range []string{
		"/", "/explain", "/explain/sun", "/sun?lat=39.7&lon=-80&t=2026-06-21T12:00:00Z", "/moon?lat=39.7&lon=-80",
		"/frame", "/frames?t0=2026-01-01T00:00:00Z&t1=2026-01-02T00:00:00Z&n=10", "/terminator", "/eclipse?lat=39.7&lon=-80",
		"/geodesic/inverse?lat1=0&lon1=0&lat2=1&lon2=1", "/geodesic/line?lat1=0&lon1=0&lat2=10&lon2=10&n=8",
		"/geodesic/area?coords=0,0|1,0|1,1", "/ellipsoid", "/atmo/profile", "/refraction?el=1", "/kfactor",
		"/rf/profile?lat1=39.7&lon1=-80&lat2=39.75&lon2=-79.9&f=146", "/horizon?lat=39.7&lon=-80&max=5&step=10",
		"/rf/viewshed?lat=39.7&lon=-80&radius=5&size=64&format=json",
	} {
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, u, nil))
		if rr.Code != 200 {
			t.Errorf("%s: %d %s", u, rr.Code, rr.Body.String())
			continue
		}
		var v any
		if err := json.Unmarshal(rr.Body.Bytes(), &v); err != nil {
			t.Errorf("%s: invalid JSON: %v", u, err)
		}
	}
	// Every model referenced by an endpoint has an explain entry.
	for _, id := range []string{"wgs84", "geodesic", "geoid", "sun", "earth-orientation", "moon", "planets", "stars", "terminator", "atmosphere",
		"stdatm", "refraction", "radio-refraction", "fresnel", "diffraction", "itm", "viewshed", "horizon", "sgp4", "terrain"} {
		if _, ok := explainIndex()[id]; !ok {
			t.Errorf("missing explain %s", id)
		}
	}
}
