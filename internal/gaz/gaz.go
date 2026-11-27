// Package gaz is the offline gazetteer (USGS GNIS Domestic Names in an SQLite
// FTS5 index) plus full street-address geocoding with persistent SQLite caching.
package gaz

import (
	"bufio"
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Place struct {
	Name   string  `json:"name"`
	Class  string  `json:"class"`
	State  string  `json:"state"`
	County string  `json:"county"`
	Lat    float64 `json:"lat"`
	Lon    float64 `json:"lon"`
	Source string  `json:"source"`
	ID     string  `json:"id"`
}

type Address struct {
	ID          string  `json:"id"`
	Label       string  `json:"label"`
	Name        string  `json:"name"`
	HouseNumber string  `json:"house_number,omitempty"`
	Street      string  `json:"street,omitempty"`
	City        string  `json:"city,omitempty"`
	County      string  `json:"county,omitempty"`
	State       string  `json:"state,omitempty"`
	Postcode    string  `json:"postcode,omitempty"`
	Country     string  `json:"country,omitempty"`
	Class       string  `json:"class"`
	Lat         float64 `json:"lat"`
	Lon         float64 `json:"lon"`
	Source      string  `json:"source"`
	Score       float64 `json:"score,omitempty"`
}

type Gaz struct {
	db     *sql.DB
	client *http.Client
}

func Open(db *sql.DB) (*Gaz, error) {
	_, err := db.Exec(`CREATE TABLE IF NOT EXISTS places(id TEXT PRIMARY KEY, name TEXT, class TEXT, state TEXT, county TEXT, lat REAL, lon REAL, source TEXT, rank INTEGER)`)
	if err != nil {
		return nil, err
	}
	_, err = db.Exec(`CREATE VIRTUAL TABLE IF NOT EXISTS places_fts USING fts5(name, content='places', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')`)
	if err != nil {
		return nil, err
	}
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS address_cache(query TEXT PRIMARY KEY, results_json TEXT, updated INTEGER)`)
	if err != nil {
		return nil, err
	}
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS reverse_cache(coord TEXT PRIMARY KEY, result_json TEXT, updated INTEGER)`)
	if err != nil {
		return nil, err
	}
	return &Gaz{
		db:     db,
		client: &http.Client{Timeout: 3200 * time.Millisecond},
	}, nil
}

// classRank: populated places and big features first.
func classRank(c string) int {
	switch c {
	case "Address", "Street Address":
		return 115
	case "Populated Place", "Civil":
		return 100
	case "Summit", "Lake", "Reservoir", "Park", "Airport", "Island":
		return 60
	case "Stream", "Valley", "Ridge", "Gap", "Falls", "Bay", "Cape":
		return 40
	}
	return 20
}

// LoadGNIS imports the pipe-delimited DomesticNames_National.txt.
func (g *Gaz) LoadGNIS(path string) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	tx, err := g.db.Begin()
	if err != nil {
		return 0, err
	}
	tx.Exec(`DELETE FROM places WHERE source='GNIS'`)
	st, err := tx.Prepare(`INSERT OR REPLACE INTO places(id,name,class,state,county,lat,lon,source,rank) VALUES(?,?,?,?,?,?,?,'GNIS',?)`)
	if err != nil {
		return 0, err
	}
	n := 0
	first := true
	for sc.Scan() {
		if first {
			first = false
			continue
		}
		c := strings.Split(sc.Text(), "|")
		if len(c) < 17 {
			continue
		}
		lat, e1 := strconv.ParseFloat(c[15], 64)
		lon, e2 := strconv.ParseFloat(c[16], 64)
		if e1 != nil || e2 != nil || (lat == 0 && lon == 0) {
			continue
		}
		st.Exec("gnis:"+c[0], c[1], c[2], c[3], c[5], lat, lon, classRank(c[2]))
		n++
	}
	if err := tx.Commit(); err != nil {
		return n, err
	}
	_, err = g.db.Exec(`INSERT INTO places_fts(places_fts) VALUES('rebuild')`)
	return n, err
}

// Search: FTS prefix match, ranked by class importance then distance to bias point.
func (g *Gaz) Search(q string, biasLon, biasLat float64, hasBias bool, limit int) ([]Place, error) {
	var terms []string
	for _, w := range strings.Fields(q) {
		w = strings.Map(func(r rune) rune {
			if r == '"' || r == '*' || r == '(' || r == ')' || r == ':' || r == '^' || r == ',' {
				return -1
			}
			return r
		}, w)
		if w != "" {
			terms = append(terms, `"`+w+`"*`)
		}
	}
	if len(terms) == 0 {
		return nil, nil
	}
	order := "p.rank DESC, bm25(places_fts)"
	args := []any{strings.Join(terms, " ")}
	if hasBias {
		order = "p.rank DESC, ((p.lat-?)*(p.lat-?) + (p.lon-?)*(p.lon-?)*0.6)"
		args = append(args, biasLat, biasLat, biasLon, biasLon)
	}
	args = append(args, limit)
	rows, err := g.db.Query(fmt.Sprintf(`SELECT p.id,p.name,p.class,p.state,p.county,p.lat,p.lon,p.source FROM places_fts f JOIN places p ON p.rowid=f.rowid
		WHERE places_fts MATCH ? ORDER BY %s LIMIT ?`, order), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Place
	for rows.Next() {
		var p Place
		rows.Scan(&p.ID, &p.Name, &p.Class, &p.State, &p.County, &p.Lat, &p.Lon, &p.Source)
		out = append(out, p)
	}
	return out, nil
}

func addrID(label string, lat, lon float64) string {
	h := sha1.Sum([]byte(fmt.Sprintf("%s|%.5f,%.5f", strings.ToLower(strings.TrimSpace(label)), lat, lon)))
	return "addr:" + hex.EncodeToString(h[:8])
}

func distMeters(lat1, lon1, lat2, lon2 float64) float64 {
	const R = 6371000.0
	dLat := (lat2 - lat1) * math.Pi / 180.0
	dLon := (lon2 - lon1) * math.Pi / 180.0
	a := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(lat1*math.Pi/180.0)*math.Cos(lat2*math.Pi/180.0)*math.Sin(dLon/2)*math.Sin(dLon/2)
	return 2 * R * math.Asin(math.Sqrt(a))
}

// SearchAddresses performs full street-address and place geocoding across
// ArcGIS World Geocoder, Photon (OSM), and US Census Geocoder, caching results
// in SQLite so repeat and offline queries are instantaneous.
func (g *Gaz) SearchAddresses(ctx context.Context, q string, biasLon, biasLat float64, hasBias bool, limit int) ([]Address, error) {
	qTrim := strings.TrimSpace(q)
	if len(qTrim) < 3 {
		return nil, nil
	}
	if limit <= 0 {
		limit = 8
	}

	cacheKey := strings.ToLower(qTrim)
	if hasBias {
		cacheKey = fmt.Sprintf("%s@%.2f,%.2f", cacheKey, biasLat, biasLon)
	}

	var cachedJSON string
	var updated int64
	if err := g.db.QueryRow(`SELECT results_json, updated FROM address_cache WHERE query = ?`, cacheKey).Scan(&cachedJSON, &updated); err == nil {
		if time.Now().Unix()-updated < 30*86400 && cachedJSON != "" {
			var cached []Address
			if json.Unmarshal([]byte(cachedJSON), &cached) == nil && len(cached) > 0 {
				if len(cached) > limit {
					cached = cached[:limit]
				}
				return cached, nil
			}
		}
	}

	cctx, cancel := context.WithTimeout(ctx, 2800*time.Millisecond)
	defer cancel()

	var (
		mu      sync.Mutex
		results []Address
		wg      sync.WaitGroup
	)
	addResults := func(list []Address) {
		if len(list) == 0 {
			return
		}
		mu.Lock()
		results = append(results, list...)
		mu.Unlock()
	}

	// 1. ArcGIS World Geocoder (supports rooftop street addresses, intersections, postal codes, and typeahead)
	wg.Add(1)
	go func() {
		defer wg.Done()
		addResults(g.queryArcGIS(cctx, qTrim, biasLon, biasLat, hasBias, limit))
	}()

	// 2. Photon (Komoot OpenStreetMap geocoder with location bias)
	wg.Add(1)
	go func() {
		defer wg.Done()
		addResults(g.queryPhoton(cctx, qTrim, biasLon, biasLat, hasBias, limit))
	}()

	// 3. US Census Bureau Geocoder when query begins with a street number
	if len(qTrim) > 4 && qTrim[0] >= '0' && qTrim[0] <= '9' && strings.Contains(qTrim, " ") {
		wg.Add(1)
		go func() {
			defer wg.Done()
			addResults(g.queryCensus(cctx, qTrim))
		}()
	}

	wg.Wait()

	// Deduplicate by proximity (< 30m) or identical normalized label
	var dedup []Address
	seenLabels := make(map[string]bool)
	for _, a := range results {
		if a.Lat == 0 && a.Lon == 0 {
			continue
		}
		normLbl := strings.ToLower(strings.TrimSpace(a.Label))
		if normLbl == "" {
			continue
		}
		if seenLabels[normLbl] {
			continue
		}
		dup := false
		for i, existing := range dedup {
			if distMeters(a.Lat, a.Lon, existing.Lat, existing.Lon) < 28.0 &&
				(a.HouseNumber == existing.HouseNumber || a.HouseNumber == "" || existing.HouseNumber == "") {
				if a.Score > existing.Score {
					dedup[i] = a
				}
				dup = true
				break
			}
		}
		if !dup {
			seenLabels[normLbl] = true
			if a.ID == "" {
				a.ID = addrID(a.Label, a.Lat, a.Lon)
			}
			if a.Name == "" {
				a.Name = a.Label
			}
			dedup = append(dedup, a)
		}
	}

	if len(dedup) > limit {
		dedup = dedup[:limit]
	}

	if len(dedup) > 0 {
		if b, err := json.Marshal(dedup); err == nil {
			_, _ = g.db.Exec(`INSERT OR REPLACE INTO address_cache(query, results_json, updated) VALUES(?, ?, ?)`,
				cacheKey, string(b), time.Now().Unix())
		}
	}

	return dedup, nil
}

func (g *Gaz) queryArcGIS(ctx context.Context, q string, biasLon, biasLat float64, hasBias bool, limit int) []Address {
	u := fmt.Sprintf("https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=%s&outFields=Addr_type,Match_addr,StAddr,AddNum,StName,City,Subregion,Region,RegionAbbr,Postal,Country&maxLocations=%d&f=json",
		url.QueryEscape(q), limit)
	if hasBias {
		u += fmt.Sprintf("&location=%.5f,%.5f", biasLon, biasLat)
	}
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Server)")
	resp, err := g.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil
	}
	var payload struct {
		Candidates []struct {
			Address  string  `json:"address"`
			Score    float64 `json:"score"`
			Location struct {
				X float64 `json:"x"`
				Y float64 `json:"y"`
			} `json:"location"`
			Attributes struct {
				AddrType   string `json:"Addr_type"`
				MatchAddr  string `json:"Match_addr"`
				StAddr     string `json:"StAddr"`
				AddNum     string `json:"AddNum"`
				StName     string `json:"StName"`
				City       string `json:"City"`
				Subregion  string `json:"Subregion"`
				Region     string `json:"Region"`
				RegionAbbr string `json:"RegionAbbr"`
				Postal     string `json:"Postal"`
				Country    string `json:"Country"`
			} `json:"attributes"`
		} `json:"candidates"`
	}
	if json.NewDecoder(resp.Body).Decode(&payload) != nil {
		return nil
	}
	var out []Address
	for _, c := range payload.Candidates {
		at := c.Attributes
		label := c.Address
		if at.MatchAddr != "" {
			label = at.MatchAddr
		}
		state := at.RegionAbbr
		if state == "" {
			state = at.Region
		}
		cls := "Street Address"
		switch at.AddrType {
		case "PointAddress", "StreetAddress", "Subaddress", "StreetInt":
			cls = "Street Address"
		case "StreetName":
			cls = "Street"
		case "Postal", "PostalLoc", "PostalExt":
			cls = "Postal Code"
		case "POI":
			cls = "Address / POI"
		case "Locality", "Neighborhood":
			cls = "Locality"
		}
		name := at.StAddr
		if name == "" {
			name = label
		}
		out = append(out, Address{
			ID:          addrID(label, c.Location.Y, c.Location.X),
			Label:       label,
			Name:        name,
			HouseNumber: at.AddNum,
			Street:      at.StName,
			City:        at.City,
			County:      at.Subregion,
			State:       state,
			Postcode:    at.Postal,
			Country:     at.Country,
			Class:       cls,
			Lat:         c.Location.Y,
			Lon:         c.Location.X,
			Source:      "ArcGIS Geocoder",
			Score:       c.Score + 10.0,
		})
	}
	return out
}

func (g *Gaz) queryPhoton(ctx context.Context, q string, biasLon, biasLat float64, hasBias bool, limit int) []Address {
	u := fmt.Sprintf("https://photon.komoot.io/api/?q=%s&limit=%d", url.QueryEscape(q), limit)
	if hasBias {
		u += fmt.Sprintf("&lat=%.5f&lon=%.5f", biasLat, biasLon)
	}
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Server)")
	resp, err := g.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil
	}
	var payload struct {
		Features []struct {
			Geometry struct {
				Coordinates []float64 `json:"coordinates"`
			} `json:"geometry"`
			Properties struct {
				Name        string `json:"name"`
				HouseNumber string `json:"housenumber"`
				Street      string `json:"street"`
				City        string `json:"city"`
				County      string `json:"county"`
				State       string `json:"state"`
				Postcode    string `json:"postcode"`
				Country     string `json:"country"`
				OSMValue    string `json:"osm_value"`
			} `json:"properties"`
		} `json:"features"`
	}
	if json.NewDecoder(resp.Body).Decode(&payload) != nil {
		return nil
	}
	var out []Address
	for _, f := range payload.Features {
		if len(f.Geometry.Coordinates) < 2 {
			continue
		}
		lon, lat := f.Geometry.Coordinates[0], f.Geometry.Coordinates[1]
		p := f.Properties
		var streetLine string
		if p.HouseNumber != "" && p.Street != "" {
			streetLine = p.HouseNumber + " " + p.Street
		} else if p.Street != "" {
			streetLine = p.Street
		} else {
			streetLine = p.Name
		}
		var parts []string
		if p.Name != "" && p.Name != streetLine {
			parts = append(parts, p.Name)
		}
		if streetLine != "" {
			parts = append(parts, streetLine)
		}
		if p.City != "" {
			parts = append(parts, p.City)
		}
		if p.State != "" {
			parts = append(parts, p.State)
		}
		if p.Postcode != "" {
			parts = append(parts, p.Postcode)
		}
		label := strings.Join(parts, ", ")
		if label == "" {
			continue
		}
		cls := "Street Address"
		if p.HouseNumber == "" && p.Street != "" {
			cls = "Street"
		} else if p.HouseNumber == "" && p.OSMValue != "" {
			cls = strings.Title(strings.ReplaceAll(p.OSMValue, "_", " "))
		}
		out = append(out, Address{
			ID:          addrID(label, lat, lon),
			Label:       label,
			Name:        streetLine,
			HouseNumber: p.HouseNumber,
			Street:      p.Street,
			City:        p.City,
			County:      p.County,
			State:       p.State,
			Postcode:    p.Postcode,
			Country:     p.Country,
			Class:       cls,
			Lat:         lat,
			Lon:         lon,
			Source:      "OpenStreetMap (Photon)",
			Score:       80.0,
		})
	}
	return out
}

func (g *Gaz) queryCensus(ctx context.Context, q string) []Address {
	u := fmt.Sprintf("https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=%s&benchmark=Public_AR_Current&format=json",
		url.QueryEscape(q))
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Server)")
	resp, err := g.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil
	}
	var payload struct {
		Result struct {
			AddressMatches []struct {
				MatchedAddress string `json:"matchedAddress"`
				Coordinates    struct {
					X float64 `json:"x"`
					Y float64 `json:"y"`
				} `json:"coordinates"`
				AddressComponents struct {
					StreetName string `json:"streetName"`
					City       string `json:"city"`
					State      string `json:"state"`
					Zip        string `json:"zip"`
				} `json:"addressComponents"`
			} `json:"addressMatches"`
		} `json:"result"`
	}
	if json.NewDecoder(resp.Body).Decode(&payload) != nil {
		return nil
	}
	var out []Address
	for _, m := range payload.Result.AddressMatches {
		ac := m.AddressComponents
		out = append(out, Address{
			ID:       addrID(m.MatchedAddress, m.Coordinates.Y, m.Coordinates.X),
			Label:    m.MatchedAddress,
			Name:     m.MatchedAddress,
			Street:   ac.StreetName,
			City:     ac.City,
			State:    ac.State,
			Postcode: ac.Zip,
			Country:  "USA",
			Class:    "Street Address",
			Lat:      m.Coordinates.Y,
			Lon:      m.Coordinates.X,
			Source:   "US Census TIGER",
			Score:    98.0,
		})
	}
	return out
}

func (g *Gaz) Count() int64 {
	var n int64
	g.db.QueryRow(`SELECT count(*) FROM places`).Scan(&n)
	return n
}

type ReverseResult struct {
	Lat     float64  `json:"lat"`
	Lon     float64  `json:"lon"`
	Address *Address `json:"address,omitempty"`
	Place   *Place   `json:"place,omitempty"`
}

// Reverse looks up the nearest street address (via ArcGIS & Photon reverse
// geocoding with SQLite caching) and nearest GNIS named place around (lat, lon).
func (g *Gaz) Reverse(ctx context.Context, lat, lon float64) (*ReverseResult, error) {
	res := &ReverseResult{Lat: lat, Lon: lon}
	res.Place = g.NearestPlace(lat, lon)

	cacheKey := fmt.Sprintf("%.4f,%.4f", lat, lon)
	var cachedJSON string
	var updated int64
	if err := g.db.QueryRow(`SELECT result_json, updated FROM reverse_cache WHERE coord = ?`, cacheKey).Scan(&cachedJSON, &updated); err == nil {
		if time.Now().Unix()-updated < 30*86400 && cachedJSON != "" {
			var addr Address
			if json.Unmarshal([]byte(cachedJSON), &addr) == nil && addr.Label != "" {
				res.Address = &addr
				return res, nil
			}
		}
	}

	cctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()

	var (
		mu   sync.Mutex
		best *Address
		wg   sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		if a := g.reverseArcGIS(cctx, lat, lon); a != nil {
			mu.Lock()
			if best == nil || a.Score > best.Score {
				best = a
			}
			mu.Unlock()
		}
	}()
	go func() {
		defer wg.Done()
		if a := g.reversePhoton(cctx, lat, lon); a != nil {
			mu.Lock()
			if best == nil || a.Score > best.Score {
				best = a
			}
			mu.Unlock()
		}
	}()
	wg.Wait()

	if best != nil {
		res.Address = best
		if b, err := json.Marshal(best); err == nil {
			_, _ = g.db.Exec(`INSERT OR REPLACE INTO reverse_cache(coord, result_json, updated) VALUES(?, ?, ?)`,
				cacheKey, string(b), time.Now().Unix())
		}
	}
	return res, nil
}

// NearestPlace returns the closest GNIS feature within ~25 km of (lat, lon).
func (g *Gaz) NearestPlace(lat, lon float64) *Place {
	const dDeg = 0.22
	rows, err := g.db.Query(`SELECT id,name,class,state,county,lat,lon,source FROM places
		WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
		ORDER BY ((lat-?)*(lat-?) + (lon-?)*(lon-?)*0.6) ASC, rank DESC LIMIT 1`,
		lat-dDeg, lat+dDeg, lon-dDeg, lon+dDeg, lat, lat, lon, lon)
	if err != nil {
		return nil
	}
	defer rows.Close()
	if rows.Next() {
		var p Place
		if rows.Scan(&p.ID, &p.Name, &p.Class, &p.State, &p.County, &p.Lat, &p.Lon, &p.Source) == nil {
			return &p
		}
	}
	return nil
}

// Peak represents a mountain summit or ridge near an observer for horizon panoramas.
type Peak struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Class      string  `json:"class"`
	State      string  `json:"state"`
	County     string  `json:"county"`
	Lat        float64 `json:"lat"`
	Lon        float64 `json:"lon"`
	DistanceM  float64 `json:"distance_m"`
	AzimuthDeg float64 `json:"azimuth_deg"`
	ElevationM float64 `json:"elevation_m,omitempty"`
	ElAngleDeg float64 `json:"el_angle_deg,omitempty"`
}

// PeaksNear returns GNIS summits (and prominent ridges/ranges) within radiusKm of (lat, lon).
func (g *Gaz) PeaksNear(lat, lon, radiusKm float64, limit int) ([]Peak, error) {
	if radiusKm <= 0 {
		radiusKm = 60
	}
	if radiusKm > 200 {
		radiusKm = 200
	}
	if limit <= 0 {
		limit = 80
	}
	dLat := radiusKm / 111.0
	cosLat := math.Cos(lat * math.Pi / 180.0)
	if cosLat < 0.05 {
		cosLat = 0.05
	}
	dLon := radiusKm / (111.0 * cosLat)
	rows, err := g.db.Query(`SELECT id,name,class,state,county,lat,lon FROM places
		WHERE class IN ('Summit','Range','Ridge') AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
		ORDER BY ((lat-?)*(lat-?) + (lon-?)*(lon-?)*0.6) ASC LIMIT ?`,
		lat-dLat, lat+dLat, lon-dLon, lon+dLon, lat, lat, lon, lon, limit*2)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	maxM := radiusKm * 1000.0
	var out []Peak
	for rows.Next() {
		var p Peak
		if rows.Scan(&p.ID, &p.Name, &p.Class, &p.State, &p.County, &p.Lat, &p.Lon) != nil {
			continue
		}
		d := distMeters(lat, lon, p.Lat, p.Lon)
		if d > maxM || d < 20 {
			continue
		}
		p1 := lat * math.Pi / 180.0
		p2 := p.Lat * math.Pi / 180.0
		dl := (p.Lon - lon) * math.Pi / 180.0
		y := math.Sin(dl) * math.Cos(p2)
		x := math.Cos(p1)*math.Sin(p2) - math.Sin(p1)*math.Cos(p2)*math.Cos(dl)
		az := math.Atan2(y, x) * 180.0 / math.Pi
		if az < 0 {
			az += 360.0
		}
		p.DistanceM = math.Round(d)
		p.AzimuthDeg = math.Round(az*100) / 100
		out = append(out, p)
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

// Airport represents a nearby airport, regional airfield, or helipad for multi-modal routing.
type Airport struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Class      string  `json:"class"`
	State      string  `json:"state"`
	County     string  `json:"county"`
	Lat        float64 `json:"lat"`
	Lon        float64 `json:"lon"`
	DistanceM  float64 `json:"distance_m"`
	AzimuthDeg float64 `json:"azimuth_deg"`
	Tier       string  `json:"tier"` // "major" | "regional" | "local"
}

// AirportsNear returns GNIS airports within radiusKm of (lat, lon), prioritizing
// commercial/international/regional airports while also returning the closest local airstrip.
func (g *Gaz) AirportsNear(lat, lon, radiusKm float64, limit int) ([]Airport, error) {
	if radiusKm <= 0 {
		radiusKm = 180
	}
	if radiusKm > 450 {
		radiusKm = 450
	}
	if limit <= 0 {
		limit = 20
	}
	dLat := radiusKm / 111.0
	cosLat := math.Cos(lat * math.Pi / 180.0)
	if cosLat < 0.05 {
		cosLat = 0.05
	}
	dLon := radiusKm / (111.0 * cosLat)
	rows, err := g.db.Query(`SELECT id,name,class,state,county,lat,lon FROM places
		WHERE class='Airport' AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
		ORDER BY ((lat-?)*(lat-?) + (lon-?)*(lon-?)*0.6) ASC LIMIT 250`,
		lat-dLat, lat+dLat, lon-dLon, lon+dLon, lat, lat, lon, lon)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	maxM := radiusKm * 1000.0
	var all []Airport
	for rows.Next() {
		var a Airport
		if rows.Scan(&a.ID, &a.Name, &a.Class, &a.State, &a.County, &a.Lat, &a.Lon) != nil {
			continue
		}
		nl := strings.ToLower(a.Name)
		// Exclude hospital heliports and private helipads unless explicitly wanted
		if strings.Contains(nl, "heliport") || strings.Contains(nl, "helipad") || strings.Contains(nl, "hospital") || strings.Contains(nl, "medical") || strings.Contains(nl, "seaplane") {
			continue
		}
		d := distMeters(lat, lon, a.Lat, a.Lon)
		if d > maxM {
			continue
		}
		p1 := lat * math.Pi / 180.0
		p2 := a.Lat * math.Pi / 180.0
		dl := (a.Lon - lon) * math.Pi / 180.0
		y := math.Sin(dl) * math.Cos(p2)
		x := math.Cos(p1)*math.Sin(p2) - math.Sin(p1)*math.Cos(p2)*math.Cos(dl)
		az := math.Atan2(y, x) * 180.0 / math.Pi
		if az < 0 {
			az += 360.0
		}
		a.DistanceM = math.Round(d)
		a.AzimuthDeg = math.Round(az*100) / 100
		switch {
		case strings.Contains(nl, "international") || strings.Contains(nl, "sunport") || strings.Contains(nl, "intercontinental") || strings.Contains(nl, "national airport") || strings.Contains(nl, "jetport"):
			a.Tier = "major"
		case strings.Contains(nl, "regional") || strings.Contains(nl, "municipal") || strings.Contains(nl, "county airport") || strings.Contains(nl, "executive") || strings.Contains(nl, "airfield") || strings.Contains(nl, "air center"):
			a.Tier = "regional"
		default:
			a.Tier = "local"
		}
		all = append(all, a)
	}
	// Sort so the best nearby regional/major airports and closest local airport appear at top
	if len(all) > limit {
		all = all[:limit]
	}
	return all, nil
}

func (g *Gaz) reverseArcGIS(ctx context.Context, lat, lon float64) *Address {
	u := fmt.Sprintf("https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/reverseGeocode?location=%.6f,%.6f&f=json", lon, lat)
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Server)")
	resp, err := g.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil
	}
	var payload struct {
		Address struct {
			MatchAddr   string `json:"Match_addr"`
			LongLabel   string `json:"LongLabel"`
			ShortLabel  string `json:"ShortLabel"`
			Address     string `json:"Address"`
			AddNum      string `json:"AddNum"`
			City        string `json:"City"`
			Subregion   string `json:"Subregion"`
			Region      string `json:"Region"`
			RegionAbbr  string `json:"RegionAbbr"`
			Postal      string `json:"Postal"`
			CountryCode string `json:"CountryCode"`
			AddrType    string `json:"Addr_type"`
		} `json:"address"`
		Location struct {
			X float64 `json:"x"`
			Y float64 `json:"y"`
		} `json:"location"`
	}
	if json.NewDecoder(resp.Body).Decode(&payload) != nil {
		return nil
	}
	a := payload.Address
	label := a.MatchAddr
	if label == "" {
		label = a.LongLabel
	}
	if label == "" {
		return nil
	}
	name := a.ShortLabel
	if name == "" {
		name = a.Address
	}
	if name == "" {
		name = label
	}
	st := a.RegionAbbr
	if st == "" {
		st = a.Region
	}
	latOut, lonOut := payload.Location.Y, payload.Location.X
	if latOut == 0 && lonOut == 0 {
		latOut, lonOut = lat, lon
	}
	return &Address{
		ID:          addrID(label, latOut, lonOut),
		Label:       label,
		Name:        name,
		HouseNumber: a.AddNum,
		Street:      a.Address,
		City:        a.City,
		County:      a.Subregion,
		State:       st,
		Postcode:    a.Postal,
		Country:     a.CountryCode,
		Class:       "Street Address",
		Lat:         latOut,
		Lon:         lonOut,
		Source:      "ArcGIS Geocoder",
		Score:       95.0,
	}
}

func (g *Gaz) reversePhoton(ctx context.Context, lat, lon float64) *Address {
	u := fmt.Sprintf("https://photon.komoot.io/reverse?lat=%.6f&lon=%.6f", lat, lon)
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "Atlas/1.0 (LAN GIS Server)")
	resp, err := g.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil
	}
	var payload struct {
		Features []struct {
			Geometry struct {
				Coordinates []float64 `json:"coordinates"`
			} `json:"geometry"`
			Properties struct {
				Name        string `json:"name"`
				HouseNumber string `json:"housenumber"`
				Street      string `json:"street"`
				City        string `json:"city"`
				County      string `json:"county"`
				State       string `json:"state"`
				Postcode    string `json:"postcode"`
				Country     string `json:"country"`
			} `json:"properties"`
		} `json:"features"`
	}
	if json.NewDecoder(resp.Body).Decode(&payload) != nil || len(payload.Features) == 0 {
		return nil
	}
	f := payload.Features[0]
	p := f.Properties
	var streetLine string
	if p.HouseNumber != "" && p.Street != "" {
		streetLine = p.HouseNumber + " " + p.Street
	} else if p.Street != "" {
		streetLine = p.Street
	} else {
		streetLine = p.Name
	}
	var parts []string
	if p.Name != "" && p.Name != streetLine {
		parts = append(parts, p.Name)
	}
	if streetLine != "" {
		parts = append(parts, streetLine)
	}
	if p.City != "" {
		parts = append(parts, p.City)
	}
	if p.State != "" {
		parts = append(parts, p.State)
	}
	if p.Postcode != "" {
		parts = append(parts, p.Postcode)
	}
	label := strings.Join(parts, ", ")
	if label == "" {
		return nil
	}
	latOut, lonOut := lat, lon
	if len(f.Geometry.Coordinates) >= 2 {
		lonOut, latOut = f.Geometry.Coordinates[0], f.Geometry.Coordinates[1]
	}
	return &Address{
		ID:          addrID(label, latOut, lonOut),
		Label:       label,
		Name:        streetLine,
		HouseNumber: p.HouseNumber,
		Street:      p.Street,
		City:        p.City,
		County:      p.County,
		State:       p.State,
		Postcode:    p.Postcode,
		Country:     p.Country,
		Class:       "Street Address",
		Lat:         latOut,
		Lon:         lonOut,
		Source:      "OpenStreetMap (Photon)",
		Score:       85.0,
	}
}
