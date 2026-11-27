package transforms

import (
	"strings"
	"testing"

	"github.com/paulmach/orb"
	"github.com/paulmach/orb/geojson"

	"github.com/sworrl/atlas/internal/poi"
)

// Payloads mirror the real shapes captured from each API on 2026-10-25, with
// positions moved/synthetic and identifiers replaced (no personal data).

const acJSON = `{"now":1792890847,"messages":10,"aircraft":[
 {"hex":"abaa1a","flight":"SWA982  ","r":"N8503A","t":"B738","desc":"BOEING 737-800","lat":39.09,"lon":-80.40,"alt_baro":30000,"gs":429,"track":273.8,"squawk":"5664","category":"A3","emergency":"none","operator":{"n":"Southwest Airlines"},"ownOp":"SOUTHWEST AIRLINES CO","seen_pos":5.2,"rssi":-23.2},
 {"hex":"~a00001","r":"N1PRIV","t":"C172","lat":39.5,"lon":-80.1,"alt_baro":"ground","ownOp":"JOHN Q PRIVATE","seen_pos":2},
 {"hex":"a00002","flight":"STALE1","lat":39.6,"lon":-80.2,"seen_pos":400},
 {"hex":"a00003","flight":"NOPOS"}]}`

const txJSON = `{"computed":"2026-10-24T21:14:08-04:00","transmitters":[
 {"id":"fcc:FM:WTEST:88100:1","category":"broadcast_fm","name":"WTEST","callsign":"WTEST","city":"TOWN","state":"PA","mode":"WFM","freq_hz":88100000,"lat":40.52,"lon":-79.65,"erp_kw":0.001,
  "path":{"status":"known","dist_km":97.3,"bearing_deg":20.9,"path_loss_db":143.9,"line_of_sight":false,"min_clearance_zones":-0.65,"verdict":"blocked by terrain","model":"deygout","itm":{"loss_db":182.4,"mode":"diffraction"}},"predicted_dbm":-111.8,"heard":{"best_snr_db":5.3,"heard":0,"checks":238}},
 {"id":"nws_nwr:KXX00","category":"nwr","name":"NOAA Weather Radio Test","callsign":"KXX00","city":"Thomas","state":"WV","mode":"NFM","freq_hz":162450000,"lat":39.14,"lon":-79.57,"erp_kw":0.145,
  "path":{"dist_km":75,"verdict":"blocked by terrain","model":"deygout"},"predicted_dbm":-94.4,"heard":{"best_snr_db":17.7,"heard":2800,"checks":8806}}]}`

const stationJSON = `{"model":"4/3 earth","station":{"lat":40.0123,"lon":-80.0456,"source":"config","ground_m":300,"antenna_agl_m":3,"antenna_amsl_m":303}}`

const coverageJSON = `{"computed":"x","model":"m","outlines":[{"alt_ft":2000,"median_km":2.6,"max_km":11.4,"smooth_earth_km":77.2,"points":[
 {"bearing_deg":0,"lat":40.02,"lon":-80.0,"km":2.2},{"bearing_deg":120,"lat":39.99,"lon":-79.98,"km":2.2},{"bearing_deg":240,"lat":39.99,"lon":-80.02,"km":2.2}]}],
 "readsb":{"source":"readsb outline.json, last24h","median_ratio":0.68,"p90_ratio":0.91,"points":[
 {"bearing_deg":0,"lat":40.5,"lon":-80.0},{"bearing_deg":120,"lat":39.7,"lon":-79.5},{"bearing_deg":240,"lat":39.7,"lon":-80.5}]}}`

const satsJSON = `[{"norad":25544,"name":"ISS","category":"station","tle_epoch":"2026-10-24T05:01:11Z","now":{"time":"2026-10-25T01:15:10Z","sub_lat":17.9,"sub_lon":-19.9,"alt_km":418.6,"az_deg":94.7,"el_deg":-24.6,"range_km":6187,"footprint_km":4500,"visible":false}},
 {"norad":7530,"name":"AO-7"}]`

const trackJSON = `[{"time":"t0","sub_lat":10,"sub_lon":170},{"time":"t1","sub_lat":11,"sub_lon":179},{"time":"t2","sub_lat":12,"sub_lon":-172},{"time":"t3","sub_lat":13,"sub_lon":-165}]`

const sensorsJSON = `{"note":"n","waiting_for_geometry":2,"estimated":[
 {"key":"meter:ERT:11111111","status":"estimated","estimate":{"lat":40.01110,"lon":-105.26010,"semi_major_m":300,"p0_db":{"a":-20}}},
 {"key":"meter:ERT:22222222","status":"estimated","estimate":{"lat":40.01120,"lon":-105.26030}},
 {"key":"meter:ERT:33333333","status":"estimated","estimate":{"lat":40.01130,"lon":-105.26020}},
 {"key":"meter:ERT:44444444","status":"estimated","estimate":{"lat":40.10000,"lon":-105.40000}}]}`

const duskJSON = `{"count":3,"events":[
 {"uid":"usgs:quake:1","feed_type":"earthquake","title":"M 2.1 - 5 km N of Somewhere","lat":38.1,"lon":-81.2,"alt":0,"severity":"low","status":"active","description":"d","source_url":"https://earthquake.usgs.gov/x","raw_data":"{\"secret\":1}","last_updated":"2026-10-24T20:00:00Z","expires_at":"2026-10-25T20:00:00Z"},
 {"uid":"aprs:N0CALL-9","feed_type":"aprs","title":"N0CALL-9","lat":39.8,"lon":-105.0},
 {"uid":"fire:2","feed_type":"fire","title":"Fire","lat":0,"lon":0}]}`

const tripsJSON = `[{"id":7,"shown_id":8,"name":"Fall loop","status":"planned","start_date":"2026-11-01T00:00:00+00:00","end_date":null,"total_distance_miles":812.4,
 "map_url":null,"route":[[40.01,-105.26],[40.08,-105.30],[40.15,-105.35]],"stops":[{"name":"A","is_overnight":true}]},
 {"id":9,"name":"No route","route":null}]`

const poisJSON = `[{"id":101,"name":"Test Campground","category":"campground","subcategory":"state_park","city":"Town","state":"CO","latitude":40.0,"longitude":-105.2,"rv_friendly":true,"max_rv_length":40,"rating":4.5,"notes":"private note","source":"osm"}]`

const haArray = `[{"entity_id":"zone.home","state":"0","attributes":{"latitude":40.0,"longitude":-105.2,"radius":120,"friendly_name":"Home"},"last_updated":"2026-10-25T00:00:00.123+00:00"},
 {"entity_id":"device_tracker.rv_location","state":"not_home","attributes":{"latitude":40.1,"longitude":-105.3,"gps_accuracy":5,"friendly_name":"RV"},"last_updated":"2026-10-25T00:01:00+00:00"},
 {"entity_id":"person.someone","state":"home","attributes":{"latitude":40.0,"longitude":-105.2}},
 {"entity_id":"light.kitchen","state":"on","attributes":{}}]`

func get(t *testing.T, name string) poi.TransformInfo {
	for _, ti := range poi.Transforms() {
		if ti.Name == name {
			return ti
		}
	}
	t.Fatalf("transform %s not registered", name)
	return poi.TransformInfo{}
}

func byID(c *geojson.FeatureCollection) map[string]*geojson.Feature {
	m := map[string]*geojson.Feature{}
	for _, f := range c.Features {
		m[f.ID.(string)] = f
	}
	return m
}

func TestTransforms(t *testing.T) {
	cases := []struct {
		name  string
		fn    poi.Transform
		body  string
		opts  map[string]string
		ids   []string // expected feature ids (exact set)
		check func(t *testing.T, m map[string]*geojson.Feature)
	}{
		{"aircraft", snAircraft, acJSON, nil, []string{"abaa1a", "a00001"}, func(t *testing.T, m map[string]*geojson.Feature) {
			p := m["abaa1a"].Properties
			if p["name"] != "SWA982" || p["operator"] != "Southwest Airlines" || p["valid_until"] == nil {
				t.Errorf("props %v", p)
			}
			if _, ok := p["emergency"]; ok {
				t.Error("emergency none should be omitted")
			}
			for _, f := range m {
				if _, ok := f.Properties["ownOp"]; ok {
					t.Error("ownOp must be dropped")
				}
				for _, v := range f.Properties {
					if s, ok := v.(string); ok && strings.Contains(s, "PRIVATE") {
						t.Error("owner name leaked")
					}
				}
			}
			if m["a00001"].Properties["alt_baro_ft"] != "ground" {
				t.Error("ground altitude")
			}
		}},
		{"transmitters nwr only", snTransmitters, txJSON, map[string]string{"categories": "nwr"}, []string{"nws_nwr:KXX00"}, func(t *testing.T, m map[string]*geojson.Feature) {
			p := m["nws_nwr:KXX00"].Properties
			if p["verdict"] != "blocked by terrain" || p["freq_mhz"] != 162.45 || p["heard_pct"] != 31.8 {
				t.Errorf("props %v", p)
			}
		}},
		{"transmitters all", snTransmitters, txJSON, nil, []string{"nws_nwr:KXX00", "fcc:FM:WTEST:88100:1"}, nil},
		{"station rounded", snStation, stationJSON, map[string]string{"round_m": "1000"}, []string{"station"}, func(t *testing.T, m map[string]*geojson.Feature) {
			pt := m["station"].Geometry.(orb.Point)
			if pt[1] == 40.0123 || pt[0] == -80.0456 {
				t.Error("position not rounded")
			}
			if _, ok := m["station"].Properties["ground_m"]; ok {
				t.Error("ground_m reveals position when rounded")
			}
		}},
		{"coverage", snCoverage, coverageJSON, nil, []string{"predicted-2000ft", "measured-readsb"}, func(t *testing.T, m map[string]*geojson.Feature) {
			r := m["predicted-2000ft"].Geometry.(orb.Polygon)[0]
			if len(r) != 4 || r[0] != r[3] {
				t.Errorf("ring not closed: %v", r)
			}
		}},
		{"sats", snSats, satsJSON, nil, []string{"norad-25544"}, nil},
		{"track antimeridian", snTrack, trackJSON, nil, []string{"iss-track-0", "iss-track-1"}, nil},
		{"sensor clusters k-anon", snSensorClusters, sensorsJSON, nil, nil, func(t *testing.T, m map[string]*geojson.Feature) {
			if len(m) != 1 {
				t.Fatalf("want 1 cluster (lone sensor suppressed), got %d", len(m))
			}
			for id, f := range m {
				if strings.Contains(id, "ERT") || f.Properties["count"] != 3 {
					t.Errorf("bad cluster %s %v", id, f.Properties)
				}
				for _, v := range f.Properties {
					if s, ok := v.(string); ok && strings.Contains(s, "1111") {
						t.Error("sensor id leaked")
					}
				}
			}
		}},
		{"duskfall default excludes aprs", duskfallFeeds, duskJSON, nil, []string{"usgs:quake:1"}, func(t *testing.T, m map[string]*geojson.Feature) {
			p := m["usgs:quake:1"].Properties
			if _, ok := p["raw_data"]; ok {
				t.Error("raw_data must be dropped")
			}
			if p["valid_until"] != "2026-10-25T20:00:00Z" || p["url"] == nil {
				t.Errorf("props %v", p)
			}
		}},
		{"duskfall types", duskfallFeeds, duskJSON, map[string]string{"types": "aprs", "exclude": ""}, []string{"aprs:N0CALL-9"}, nil},
		{"wandermage trips", wmTrips, tripsJSON, nil, []string{"trip-7"}, func(t *testing.T, m map[string]*geojson.Feature) {
			ls := m["trip-7"].Geometry.(orb.LineString)
			if ls[0] != (orb.Point{-105.26, 40.01}) {
				t.Errorf("lat/lon not swapped: %v", ls[0])
			}
		}},
		{"wandermage pois", wmPOIs, poisJSON, nil, []string{"poi-101"}, func(t *testing.T, m map[string]*geojson.Feature) {
			if _, ok := m["poi-101"].Properties["notes"]; ok {
				t.Error("notes must be dropped")
			}
		}},
		{"home assistant filtered", haStates, haArray, map[string]string{"entities": "zone.home,device_tracker.rv_location"}, []string{"zone.home", "device_tracker.rv_location"}, func(t *testing.T, m map[string]*geojson.Feature) {
			if _, ok := m["zone.home"].Geometry.(orb.Polygon); !ok {
				t.Error("zone should be a polygon")
			}
		}},
		{"home assistant single object", haStates, `{"entity_id":"device_tracker.rv_location","state":"x","attributes":{"latitude":39.9,"longitude":-80.1}}`, nil, []string{"device_tracker.rv_location"}, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			out, err := c.fn([]byte(c.body), c.opts)
			if err != nil {
				t.Fatal(err)
			}
			m := byID(out)
			if c.ids != nil {
				if len(m) != len(c.ids) {
					t.Errorf("got ids %v, want %v", keys(m), c.ids)
				}
				for _, id := range c.ids {
					if m[id] == nil {
						t.Errorf("missing %s (got %v)", id, keys(m))
					}
				}
			}
			for id, f := range m {
				if f.Properties["name"] == nil || f.Properties["name"] == "" {
					t.Errorf("%s has no name", id)
				}
			}
			if c.check != nil {
				c.check(t, m)
			}
		})
	}
}

func TestHomeAssistantRequiresEntityFilter(t *testing.T) {
	if _, err := haStates([]byte(haArray), nil); err == nil {
		t.Fatal("pulling /api/states without an entities filter must fail")
	}
}

func TestRegistered(t *testing.T) {
	for _, n := range []string{"spectranode.aircraft", "spectranode.transmitters", "spectranode.station", "spectranode.coverage",
		"spectranode.sats", "spectranode.sat_track", "spectranode.sensor_clusters", "duskfall.feeds", "wandermage.trips",
		"wandermage.pois", "homeassistant.states"} {
		if get(t, n).Privacy == "" {
			t.Errorf("%s has no privacy note", n)
		}
	}
}

func keys(m map[string]*geojson.Feature) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}
