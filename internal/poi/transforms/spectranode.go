package transforms

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/paulmach/orb"
	"github.com/paulmach/orb/geojson"

	"github.com/sworrl/atlas/internal/poi"
)

// SpectraNode console API (LAN only, read-only GETs). Public data only:
// aircraft, satellites, NWR/FM transmitters, the station, ADS-B coverage.
// Sensors appear only as coarse anonymous clusters and only when the owner
// creates and enables that adapter (no adapter for it is enabled by default).

func init() {
	poi.RegisterTransform("spectranode.aircraft",
		"SpectraNode GET /api/aircraft (readsb aircraft.json + db): live aircraft positions keyed by ICAO hex.",
		"drops ownOp (registered owner name can be a private person), rssi/message counters; positions older than max_age_s (default 60) are skipped",
		snAircraft)
	poi.RegisterTransform("spectranode.transmitters",
		"SpectraNode GET /api/link/transmitters: NOAA Weather Radio and FM broadcast transmitters with the terrain path verdict, predicted level and how often the station heard them. Option categories=nwr|broadcast_fm (comma list).",
		"public FCC/NWS facilities; nothing about listeners",
		snTransmitters)
	poi.RegisterTransform("spectranode.station",
		"SpectraNode GET /api/link/station: the station position, antenna height and model notes. Option round_m rounds the position (use for lan-visible layers).",
		"exact home position: keep the layer private, or set round_m (e.g. 1000) before making it lan-visible",
		snStation)
	poi.RegisterTransform("spectranode.coverage",
		"SpectraNode GET /api/link/coverage: predicted 1090 MHz line-of-sight outlines per altitude, plus the measured readsb 24 h outline.",
		"derived geometry only",
		snCoverage)
	poi.RegisterTransform("spectranode.sats",
		"SpectraNode GET /api/sats: satellite sub-points (name, NORAD id, altitude, visible from the station).",
		"public orbital data",
		snSats)
	poi.RegisterTransform("spectranode.sat_track",
		"SpectraNode GET /api/iss/track (or any [{time,sub_lat,sub_lon,alt_km,...}] track): ground track as LineStrings split at the antimeridian.",
		"public orbital data",
		snTrack)
	poi.RegisterTransform("spectranode.sensor_clusters",
		"SpectraNode GET /api/sensors/locations: OWNER OPT-IN ONLY. Emits anonymous counts of located fixed sensors per grid cell (option cell_m, default 1000; option min_count, default 3).",
		"no sensor keys/IDs, models, readings, P0 or ellipses; positions snapped to a cell_m grid and cells with fewer than min_count sensors dropped (k-anonymity)",
		snSensorClusters)
}

type snAC struct {
	Hex      string   `json:"hex"`
	Flight   string   `json:"flight"`
	Reg      string   `json:"r"`
	Type     string   `json:"t"`
	Desc     string   `json:"desc"`
	TypeDesc string   `json:"type_desc"`
	Lat      *float64 `json:"lat"`
	Lon      *float64 `json:"lon"`
	AltBaro  any      `json:"alt_baro"` // number or "ground"
	AltGeom  *float64 `json:"alt_geom"`
	GS       *float64 `json:"gs"`
	Track    *float64 `json:"track"`
	BaroRate *float64 `json:"baro_rate"`
	Squawk   string   `json:"squawk"`
	Emerg    string   `json:"emergency"`
	Category string   `json:"category"`
	Country  string   `json:"country"`
	Operator *struct {
		N string `json:"n"`
	} `json:"operator"`
	SubType string   `json:"sub_type"`
	Src     string   `json:"src"`
	Mil     *bool    `json:"military"`
	DBFlags *int     `json:"dbFlags"`
	SeenPos *float64 `json:"seen_pos"`
	Year    string   `json:"year"`
}

func snAircraft(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
	var body struct {
		Now      float64 `json:"now"`
		Aircraft []snAC  `json:"aircraft"`
	}
	if err := decode(b, &body); err != nil {
		return nil, err
	}
	maxAge := optFloat(opts, "max_age_s", 60)
	ttl := optFloat(opts, "ttl_s", 90)
	now := time.Now()
	if body.Now > 0 {
		now = time.Unix(int64(body.Now), 0)
	}
	var out []*geojson.Feature
	for _, a := range body.Aircraft {
		if a.Hex == "" || a.Lat == nil || a.Lon == nil || !validLatLon(*a.Lat, *a.Lon) {
			continue
		}
		age := 0.0
		if a.SeenPos != nil {
			age = *a.SeenPos
		}
		if age > maxAge {
			continue
		}
		hex := strings.ToLower(strings.TrimPrefix(a.Hex, "~"))
		flight := strings.TrimSpace(a.Flight)
		name := flight
		if name == "" {
			name = a.Reg
		}
		if name == "" {
			name = strings.ToUpper(hex)
		}
		seen := now.Add(-time.Duration(age * float64(time.Second)))
		p := map[string]any{
			"name": name, "hex": hex, "label": name,
			"seen": rfc3339(seen), "valid_until": rfc3339(seen.Add(time.Duration(ttl) * time.Second)),
		}
		set := func(k string, v any) {
			switch x := v.(type) {
			case string:
				if x != "" {
					p[k] = x
				}
			case *float64:
				if x != nil {
					p[k] = *x
				}
			}
		}
		set("flight", flight)
		set("registration", a.Reg)
		set("type", a.Type)
		if a.Desc != "" {
			set("aircraft", a.Desc)
		} else {
			set("aircraft", a.TypeDesc)
		}
		switch v := a.AltBaro.(type) {
		case float64:
			p["alt_baro_ft"] = v
		case string:
			p["alt_baro_ft"] = v // "ground"
		}
		set("alt_geom_ft", a.AltGeom)
		set("gs_kt", a.GS)
		set("track_deg", a.Track)
		set("baro_rate_fpm", a.BaroRate)
		set("squawk", a.Squawk)
		if a.Emerg != "" && a.Emerg != "none" {
			p["emergency"] = a.Emerg
		}
		set("category", a.Category)
		set("country", a.Country)
		set("sub_type", a.SubType)
		set("source", a.Src)
		set("year", a.Year)
		if a.Operator != nil {
			set("operator", a.Operator.N)
		}
		if (a.Mil != nil && *a.Mil) || (a.DBFlags != nil && *a.DBFlags&1 == 1) {
			p["military"] = true
		}
		out = append(out, pointFeature(hex, *a.Lon, *a.Lat, p))
	}
	return fc(out), nil
}

type snPath struct {
	Status     string   `json:"status"`
	DistKm     float64  `json:"dist_km"`
	BearingDeg float64  `json:"bearing_deg"`
	PathLossDB float64  `json:"path_loss_db"`
	LOS        bool     `json:"line_of_sight"`
	MinClear   *float64 `json:"min_clearance_zones"`
	Verdict    string   `json:"verdict"`
	Model      string   `json:"model"`
	ITM        *struct {
		LossDB float64 `json:"loss_db"`
		Mode   string  `json:"mode"`
	} `json:"itm"`
}

func snTransmitters(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
	var body struct {
		Computed     string `json:"computed"`
		Transmitters []struct {
			ID       string   `json:"id"`
			Category string   `json:"category"`
			Name     string   `json:"name"`
			Callsign string   `json:"callsign"`
			City     string   `json:"city"`
			State    string   `json:"state"`
			Mode     string   `json:"mode"`
			FreqHz   float64  `json:"freq_hz"`
			Lat      float64  `json:"lat"`
			Lon      float64  `json:"lon"`
			ERPkW    float64  `json:"erp_kw"`
			Path     *snPath  `json:"path"`
			PredDBm  *float64 `json:"predicted_dbm"`
			Heard    *struct {
				BestSNR float64 `json:"best_snr_db"`
				Heard   int     `json:"heard"`
				Checks  int     `json:"checks"`
			} `json:"heard"`
		} `json:"transmitters"`
	}
	if err := decode(b, &body); err != nil {
		return nil, err
	}
	cats := csvSet(opts["categories"])
	var out []*geojson.Feature
	for _, t := range body.Transmitters {
		if cats != nil && !cats[t.Category] {
			continue
		}
		if t.ID == "" || !validLatLon(t.Lat, t.Lon) {
			continue
		}
		mhz := round(t.FreqHz/1e6, 3)
		label := fmt.Sprintf("%s %.3g", t.Callsign, mhz)
		if t.Callsign == "" {
			label = t.Name
		}
		p := map[string]any{
			"name": t.Name, "label": label, "callsign": t.Callsign, "category": t.Category,
			"city": t.City, "state": t.State, "mode": t.Mode, "freq_mhz": mhz, "erp_kw": t.ERPkW,
		}
		if t.Path != nil {
			p["verdict"] = t.Path.Verdict
			p["dist_km"] = t.Path.DistKm
			p["bearing_deg"] = t.Path.BearingDeg
			p["path_loss_db"] = t.Path.PathLossDB
			p["line_of_sight"] = t.Path.LOS
			p["path_model"] = t.Path.Model
			if t.Path.MinClear != nil {
				p["min_fresnel_clearance"] = *t.Path.MinClear
			}
			if t.Path.ITM != nil {
				p["itm_loss_db"] = t.Path.ITM.LossDB
				p["itm_mode"] = t.Path.ITM.Mode
			}
		}
		if t.PredDBm != nil {
			p["predicted_dbm"] = *t.PredDBm
		}
		if t.Heard != nil && t.Heard.Checks > 0 {
			p["heard_pct"] = round(100*float64(t.Heard.Heard)/float64(t.Heard.Checks), 1)
			p["best_snr_db"] = t.Heard.BestSNR
		}
		if body.Computed != "" {
			p["computed"] = body.Computed
		}
		out = append(out, pointFeature(t.ID, t.Lon, t.Lat, p))
	}
	return fc(out), nil
}

func snStation(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
	var body struct {
		Model   string `json:"model"`
		DEM     string `json:"dem"`
		Station struct {
			Lat       float64 `json:"lat"`
			Lon       float64 `json:"lon"`
			Source    string  `json:"source"`
			GroundM   float64 `json:"ground_m"`
			AntAGL    float64 `json:"antenna_agl_m"`
			AntAMSL   float64 `json:"antenna_amsl_m"`
		} `json:"station"`
	}
	if err := decode(b, &body); err != nil {
		return nil, err
	}
	s := body.Station
	if !validLatLon(s.Lat, s.Lon) {
		return fc(nil), nil
	}
	lat, lon := roundCoord(s.Lat, s.Lon, optFloat(opts, "round_m", 0))
	p := map[string]any{"name": "SpectraNode station", "ground_m": s.GroundM, "antenna_agl_m": s.AntAGL,
		"antenna_amsl_m": s.AntAMSL, "model": body.Model}
	if r := optFloat(opts, "round_m", 0); r > 0 {
		p["position_rounded_m"] = r
		delete(p, "ground_m")
		delete(p, "antenna_amsl_m")
	}
	return fc([]*geojson.Feature{pointFeature("station", lon, lat, p)}), nil
}

func snCoverage(b []byte, _ map[string]string) (*geojson.FeatureCollection, error) {
	type pt struct {
		Lat        float64 `json:"lat"`
		Lon        float64 `json:"lon"`
		BearingDeg float64 `json:"bearing_deg"`
		AltFt      float64 `json:"alt_ft"`
		Km         float64 `json:"km"`
	}
	var body struct {
		Computed string `json:"computed"`
		Model    string `json:"model"`
		Outlines []struct {
			AltFt    float64 `json:"alt_ft"`
			MedianKm float64 `json:"median_km"`
			MaxKm    float64 `json:"max_km"`
			SmoothKm float64 `json:"smooth_earth_km"`
			Points   []pt    `json:"points"`
		} `json:"outlines"`
		Readsb *struct {
			Source      string  `json:"source"`
			MedianRatio float64 `json:"median_ratio"`
			P90Ratio    float64 `json:"p90_ratio"`
			Points      []pt    `json:"points"`
		} `json:"readsb"`
	}
	if err := decode(b, &body); err != nil {
		return nil, err
	}
	ring := func(ps []pt) orb.Ring {
		sort.SliceStable(ps, func(i, j int) bool { return ps[i].BearingDeg < ps[j].BearingDeg })
		r := orb.Ring{}
		for _, p := range ps {
			if validLatLon(p.Lat, p.Lon) {
				r = append(r, orb.Point{p.Lon, p.Lat})
			}
		}
		if len(r) >= 3 && r[0] != r[len(r)-1] {
			r = append(r, r[0])
		}
		return r
	}
	var out []*geojson.Feature
	for _, o := range body.Outlines {
		r := ring(o.Points)
		if len(r) < 4 {
			continue
		}
		f := geojson.NewFeature(orb.Polygon{r})
		f.ID = fmt.Sprintf("predicted-%.0fft", o.AltFt)
		f.Properties = geojson.Properties{"name": fmt.Sprintf("1090 MHz LOS at %.0f ft (predicted)", o.AltFt), "kind": "predicted",
			"alt_ft": o.AltFt, "median_km": o.MedianKm, "max_km": o.MaxKm, "smooth_earth_km": o.SmoothKm,
			"model": body.Model, "computed": body.Computed}
		out = append(out, f)
	}
	if body.Readsb != nil {
		if r := ring(body.Readsb.Points); len(r) >= 4 {
			f := geojson.NewFeature(orb.Polygon{r})
			f.ID = "measured-readsb"
			f.Properties = geojson.Properties{"name": "1090 MHz measured outline (readsb)", "kind": "measured",
				"source": body.Readsb.Source, "median_ratio": body.Readsb.MedianRatio, "p90_ratio": body.Readsb.P90Ratio}
			out = append(out, f)
		}
	}
	return fc(out), nil
}

func snSats(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
	var sats []struct {
		Norad    int    `json:"norad"`
		Name     string `json:"name"`
		Category string `json:"category"`
		TLEEpoch string `json:"tle_epoch"`
		Now      *struct {
			Time      string  `json:"time"`
			SubLat    float64 `json:"sub_lat"`
			SubLon    float64 `json:"sub_lon"`
			AltKm     float64 `json:"alt_km"`
			AzDeg     float64 `json:"az_deg"`
			ElDeg     float64 `json:"el_deg"`
			RangeKm   float64 `json:"range_km"`
			Footprint float64 `json:"footprint_km"`
			Visible   bool    `json:"visible"`
		} `json:"now"`
	}
	if err := decode(b, &sats); err != nil {
		return nil, err
	}
	ttl := optFloat(opts, "ttl_s", 120)
	var out []*geojson.Feature
	for _, s := range sats {
		if s.Now == nil || s.Norad == 0 {
			continue
		}
		t, err := time.Parse(time.RFC3339Nano, s.Now.Time)
		if err != nil {
			t = time.Now()
		}
		p := map[string]any{"name": s.Name, "label": s.Name, "norad": s.Norad, "category": s.Category,
			"alt_km": round(s.Now.AltKm, 1), "az_deg": round(s.Now.AzDeg, 1), "el_deg": round(s.Now.ElDeg, 1),
			"range_km": round(s.Now.RangeKm, 0), "footprint_km": round(s.Now.Footprint, 0), "visible": s.Now.Visible,
			"tle_epoch": s.TLEEpoch, "time": rfc3339(t), "valid_until": rfc3339(t.Add(time.Duration(ttl) * time.Second))}
		out = append(out, pointFeature(fmt.Sprintf("norad-%d", s.Norad), s.Now.SubLon, s.Now.SubLat, p))
	}
	return fc(out), nil
}

func snTrack(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
	var pts []struct {
		Time   string  `json:"time"`
		SubLat float64 `json:"sub_lat"`
		SubLon float64 `json:"sub_lon"`
		AltKm  float64 `json:"alt_km"`
	}
	if err := decode(b, &pts); err != nil {
		return nil, err
	}
	name := opts["name"]
	if name == "" {
		name = "ISS"
	}
	var ll []orb.Point
	var t0, t1 string
	for _, p := range pts {
		if validLatLon(p.SubLat, p.SubLon) {
			ll = append(ll, orb.Point{p.SubLon, p.SubLat})
			if t0 == "" {
				t0 = p.Time
			}
			t1 = p.Time
		}
	}
	var out []*geojson.Feature
	for i, ls := range splitAntimeridian(ll) {
		f := geojson.NewFeature(ls)
		f.ID = fmt.Sprintf("%s-track-%d", strings.ToLower(strings.ReplaceAll(name, " ", "-")), i)
		f.Properties = geojson.Properties{"name": name + " ground track", "segment": i, "from": t0, "to": t1}
		out = append(out, f)
	}
	return fc(out), nil
}

func snSensorClusters(b []byte, opts map[string]string) (*geojson.FeatureCollection, error) {
	var body struct {
		Estimated []struct {
			Estimate *struct {
				Lat float64 `json:"lat"`
				Lon float64 `json:"lon"`
			} `json:"estimate"`
		} `json:"estimated"`
	}
	if err := decode(b, &body); err != nil {
		return nil, err
	}
	cell := optFloat(opts, "cell_m", 1000)
	if cell < 250 {
		cell = 250 // never finer than 250 m
	}
	minN := int(optFloat(opts, "min_count", 3))
	if minN < 3 {
		minN = 3
	}
	label := opts["label"]
	if label == "" {
		label = "fixed sensor cluster"
	}
	type key struct{ lat, lon float64 }
	counts := map[key]int{}
	for _, e := range body.Estimated {
		if e.Estimate == nil || !validLatLon(e.Estimate.Lat, e.Estimate.Lon) {
			continue
		}
		la, lo := roundCoord(e.Estimate.Lat, e.Estimate.Lon, cell)
		counts[key{round(la, 5), round(lo, 5)}]++
	}
	keys := make([]key, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].lat != keys[j].lat {
			return keys[i].lat < keys[j].lat
		}
		return keys[i].lon < keys[j].lon
	})
	var out []*geojson.Feature
	for _, k := range keys {
		n := counts[k]
		if n < minN {
			continue
		}
		id := fmt.Sprintf("cell-%.5f-%.5f", k.lat, k.lon)
		out = append(out, pointFeature(id, k.lon, k.lat, map[string]any{
			"name": fmt.Sprintf("%s (%d)", label, n), "count": n, "cell_m": cell,
			"note": "anonymous aggregate: no IDs, models or readings; position snapped to the cell grid"}))
	}
	return fc(out), nil
}
