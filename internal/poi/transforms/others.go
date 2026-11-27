package transforms

import (
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/paulmach/orb"
	"github.com/paulmach/orb/geojson"

	"github.com/sworrl/atlas/internal/poi"
)

func init() {
	poi.RegisterTransform("duskfall.feeds",
		"Duskfall GET /api/feeds/?hours=N&limit=N[&feed_type=..]: FeedEvent rows as points. Option types (comma list) keeps only those feed_types; option exclude defaults to \"aprs\".",
		"drops raw_data and llm_summary; descriptions truncated to 400 chars; APRS excluded by default (callsign-level personal positions)",
		duskfallFeeds)
	poi.RegisterTransform("wandermage.trips",
		"WanderMage GET /api/trips/families?with_routes=true: one LineString per trip (shown/chosen option), [lat,lon] swapped to GeoJSON order.",
		"no user ids, check-in notes or fuel logs; trip name/status/dates only",
		wmTrips)
	poi.RegisterTransform("wandermage.pois",
		"WanderMage GET /api/pois-bbox/bbox-search?...: campgrounds and other POIs as points.",
		"public business/campground listings; drops personal notes",
		wmPOIs)
	poi.RegisterTransform("homeassistant.states",
		"Home Assistant GET /api/states (array) or /api/states/<entity_id> (object): device_tracker/person/zone entities with latitude/longitude. Option entities (comma list) is REQUIRED with /api/states so nothing else is published; zones become circles of their radius.",
		"only the listed entities are kept; attributes reduced to name, gps_accuracy, battery_level, source, speed/course when present",
		haStates)
}

// ---------- Duskfall ----------

func duskfallFeeds(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
	var body struct {
		Events []struct {
			UID         string   `json:"uid"`
			FeedType    string   `json:"feed_type"`
			Title       string   `json:"title"`
			Lat         float64  `json:"lat"`
			Lon         float64  `json:"lon"`
			Alt         *float64 `json:"alt"`
			Severity    string   `json:"severity"`
			Status      string   `json:"status"`
			Description string   `json:"description"`
			SourceURL   string   `json:"source_url"`
			LastUpdated string   `json:"last_updated"`
			ExpiresAt   string   `json:"expires_at"`
		} `json:"events"`
	}
	if err := decode(b, &body); err != nil {
		return nil, err
	}
	keep := csvSet(opts["types"])
	excl, ok := opts["exclude"]
	if !ok {
		excl = "aprs"
	}
	drop := csvSet(excl)
	var out []*geojson.Feature
	for _, e := range body.Events {
		if e.UID == "" || !validLatLon(e.Lat, e.Lon) {
			continue
		}
		if keep != nil && !keep[e.FeedType] {
			continue
		}
		if drop[e.FeedType] {
			continue
		}
		p := map[string]any{"name": truncate(e.Title, 160), "feed_type": e.FeedType, "tags": e.FeedType}
		if e.Severity != "" {
			p["severity"] = e.Severity
		}
		if e.Status != "" {
			p["status"] = e.Status
		}
		if e.Description != "" {
			p["description"] = truncate(e.Description, 400)
		}
		if e.SourceURL != "" {
			p["url"] = e.SourceURL
		}
		if e.Alt != nil && *e.Alt != 0 {
			p["alt"] = *e.Alt
		}
		if e.LastUpdated != "" {
			p["last_updated"] = e.LastUpdated
		}
		if e.ExpiresAt != "" {
			p["valid_until"] = e.ExpiresAt
		}
		out = append(out, pointFeature(e.UID, e.Lon, e.Lat, p))
	}
	return fc(out), nil
}

// ---------- WanderMage ----------

func wmTrips(b []byte, _ map[string]string) (*geojson.FeatureCollection, error) {
	var trips []struct {
		ID        int         `json:"id"`
		ShownID   int         `json:"shown_id"`
		Name      string      `json:"name"`
		Status    string      `json:"status"`
		StartDate *string     `json:"start_date"`
		EndDate   *string     `json:"end_date"`
		Miles     *float64    `json:"total_distance_miles"`
		MapURL    *string     `json:"map_url"`
		Historic  *bool       `json:"historic"`
		Route     [][]float64 `json:"route"` // [[lat, lon], ...]
		Stops     []struct {
			Name      string `json:"name"`
			Overnight bool   `json:"is_overnight"`
		} `json:"stops"`
	}
	if err := decode(b, &trips); err != nil {
		return nil, err
	}
	var out []*geojson.Feature
	for _, t := range trips {
		ls := orb.LineString{}
		for _, c := range t.Route {
			if len(c) >= 2 && validLatLon(c[0], c[1]) {
				ls = append(ls, orb.Point{c[1], c[0]})
			}
		}
		if len(ls) < 2 {
			continue
		}
		f := geojson.NewFeature(ls)
		f.ID = fmt.Sprintf("trip-%d", t.ID)
		p := geojson.Properties{"name": t.Name, "status": t.Status, "trip_id": t.ID, "shown_id": t.ShownID, "stops": len(t.Stops)}
		if t.StartDate != nil {
			p["start_date"] = *t.StartDate
			p["valid_from"] = *t.StartDate
		}
		if t.EndDate != nil {
			p["end_date"] = *t.EndDate
		}
		if t.Miles != nil {
			p["distance_mi"] = math.Round(*t.Miles)
		}
		if t.MapURL != nil && *t.MapURL != "" {
			p["map_url"] = *t.MapURL
		}
		if t.Historic != nil && *t.Historic {
			p["historic_route"] = true
		}
		f.Properties = p
		out = append(out, f)
	}
	return fc(out), nil
}

func wmPOIs(b []byte, _ map[string]string) (*geojson.FeatureCollection, error) {
	var pois []struct {
		ID          any      `json:"id"`
		Name        string   `json:"name"`
		Category    string   `json:"category"`
		Subcategory *string  `json:"subcategory"`
		City        *string  `json:"city"`
		State       *string  `json:"state"`
		Lat         float64  `json:"latitude"`
		Lon         float64  `json:"longitude"`
		Phone       *string  `json:"phone"`
		Website     *string  `json:"website"`
		Amenities   *string  `json:"amenities"`
		RVFriendly  *bool    `json:"rv_friendly"`
		MaxRVLength *float64 `json:"max_rv_length"`
		Rating      *float64 `json:"rating"`
		Source      *string  `json:"source"`
	}
	if err := decode(b, &pois); err != nil {
		return nil, err
	}
	var out []*geojson.Feature
	for _, x := range pois {
		if x.ID == nil || !validLatLon(x.Lat, x.Lon) {
			continue
		}
		id := fmt.Sprint(x.ID)
		if f, ok := x.ID.(float64); ok {
			id = fmt.Sprintf("%.0f", f)
		}
		p := map[string]any{"name": x.Name, "category": x.Category, "tags": x.Category, "poi_id": id}
		str := func(k string, v *string) {
			if v != nil && *v != "" {
				p[k] = *v
			}
		}
		str("subcategory", x.Subcategory)
		str("city", x.City)
		str("state", x.State)
		str("phone", x.Phone)
		str("website", x.Website)
		str("amenities", x.Amenities)
		str("source", x.Source)
		if x.Subcategory != nil && *x.Subcategory != "" {
			p["tags"] = x.Category + " " + *x.Subcategory
		}
		if x.RVFriendly != nil {
			p["rv_friendly"] = *x.RVFriendly
		}
		if x.MaxRVLength != nil {
			p["max_rv_length_ft"] = *x.MaxRVLength
		}
		if x.Rating != nil {
			p["rating"] = *x.Rating
		}
		out = append(out, pointFeature("poi-"+id, x.Lon, x.Lat, p))
	}
	return fc(out), nil
}

// ---------- Home Assistant ----------

type haState struct {
	EntityID    string         `json:"entity_id"`
	State       string         `json:"state"`
	Attributes  map[string]any `json:"attributes"`
	LastUpdated string         `json:"last_updated"`
}

func num(v any) (float64, bool) {
	f, ok := v.(float64)
	return f, ok
}

// circle approximates a zone as a 48-gon of radius r metres.
func circle(lat, lon, r float64) orb.Polygon {
	ring := orb.Ring{}
	for i := 0; i <= 48; i++ {
		a := float64(i) / 48 * 2 * math.Pi
		dlat := r * math.Cos(a) / 111320
		dlon := r * math.Sin(a) / (111320 * math.Cos(lat*math.Pi/180))
		ring = append(ring, orb.Point{lon + dlon, lat + dlat})
	}
	return orb.Polygon{ring}
}

func haStates(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
	var states []haState
	trim := strings.TrimSpace(string(b))
	if strings.HasPrefix(trim, "{") {
		var one haState
		if err := decode(b, &one); err != nil {
			return nil, err
		}
		states = []haState{one}
	} else if err := decode(b, &states); err != nil {
		return nil, err
	}
	want := csvSet(opts["entities"])
	if want == nil && len(states) > 1 {
		return nil, fmt.Errorf("option entities is required when pulling /api/states (refusing to publish every entity)")
	}
	var out []*geojson.Feature
	for _, s := range states {
		if want != nil && !want[s.EntityID] {
			continue
		}
		lat, ok1 := num(s.Attributes["latitude"])
		lon, ok2 := num(s.Attributes["longitude"])
		if !ok1 || !ok2 || !validLatLon(lat, lon) {
			continue
		}
		name, _ := s.Attributes["friendly_name"].(string)
		if name == "" {
			name = s.EntityID
		}
		p := geojson.Properties{"name": name, "entity_id": s.EntityID, "state": s.State}
		for _, k := range []string{"gps_accuracy", "battery_level", "source_type", "speed", "course", "altitude", "radius"} {
			if v, ok := s.Attributes[k]; ok {
				p[k] = v
			}
		}
		if s.LastUpdated != "" {
			p["last_updated"] = s.LastUpdated
			if t, err := time.Parse(time.RFC3339Nano, s.LastUpdated); err == nil {
				p["updated_at"] = rfc3339(t)
			}
		}
		var f *geojson.Feature
		if strings.HasPrefix(s.EntityID, "zone.") {
			r, ok := num(s.Attributes["radius"])
			if !ok || r <= 0 {
				r = 100
			}
			f = geojson.NewFeature(circle(lat, lon, r))
		} else {
			f = geojson.NewFeature(orb.Point{lon, lat})
		}
		f.ID = s.EntityID
		f.Properties = p
		out = append(out, f)
	}
	return fc(out), nil
}
