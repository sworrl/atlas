#!/usr/bin/env python3
"""Load open POI datasets into atlas POI layers.

usage (on the atlas CT, keys in a root-only env file):
  ATLAS_KEY=... python3 -I poi_load.py wandermage   [--src /srv/atlas/bulk/poi-src]
  ATLAS_KEY=... python3 -I poi_load.py gauges|asr|usfs|blm|nps|nws|ridb|afdc ...

Each subcommand (re)creates its layers with licence/attribution metadata and
replaces their contents in one PUT (?replace=1), so re-running is a sync.
Properties are kept lean (the atlas POI store is in memory): name, tags (for
search), category, a few useful fields, and source ids for deep links.
Standard library only.
"""
import argparse, csv, io, json, math, os, ssl, sys, time, urllib.parse, urllib.request, zipfile

BASE = os.environ.get("ATLAS_URL", "https://atlas.example.com")
KEY = os.environ.get("ATLAS_KEY", "")
SRC = "/srv/atlas/bulk/poi-src"
REGION = (-84.9, 36.5, -74.6, 42.6)  # home + WV/PA/MD/OH/VA (dense layers)
csv.field_size_limit(1 << 26)
CTX = ssl.create_default_context()
UA = "atlas-poi-loader/0.1 (private LAN map server)"

ODBL = "ODbL 1.0 (OpenStreetMap contributors)"
OSM_ATTR = "© OpenStreetMap contributors (ODbL), via WanderMage"


def http(method, path, body=None, timeout=600):
    data = json.dumps(body, separators=(",", ":")).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"X-Atlas-Key": KEY, "Content-Type": "application/json", "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=CTX) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:300]


def fetch(url, timeout=300, headers=None):
    h = {"User-Agent": UA}
    h.update(headers or {})
    req = urllib.request.Request(url, headers=h)
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=CTX) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            if attempt == 3:
                raise
            print(f"  retry {url[:80]}: {e}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))


def layer(lid, name, desc, licence, attribution, color, source, link=None, kind="static", vis="lan", icon=None, legend=None):
    spec = {"name": name, "kind": kind, "visibility": vis, "description": desc, "source": source,
            "attribution": attribution, "style": {"color": color},
            "legend": {"licence": licence, "attribution": attribution, "updated": time.strftime("%Y-%m-%d")}}
    if link:
        spec["link_template"] = link
    if icon:
        spec["icon"] = icon
    if legend:
        spec["legend"].update(legend)
    code, r = http("PUT", "/api/poi/layers/" + lid, spec)
    if code != 200:
        sys.exit(f"layer {lid}: {code} {r}")


def push(lid, feats):
    fc = {"type": "FeatureCollection", "features": feats}
    code, r = http("PUT", f"/api/poi/layers/{lid}/features?replace=1", fc, timeout=1800)
    print(f"{lid}: {len(feats)} features -> {code} {r}")
    if code != 200:
        sys.exit(1)


def pt(fid, lon, lat, props):
    return {"type": "Feature", "id": fid, "geometry": {"type": "Point", "coordinates": [round(lon, 6), round(lat, 6)]},
            "properties": {k: v for k, v in props.items() if v not in (None, "", [])}}


def fnum(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def in_region(lon, lat):
    w, s, e, n = REGION
    return w <= lon <= e and s <= lat <= n


# ---------------------------------------------------------------- WanderMage

WM_CATS = {
    # category: (layer suffix, display name, colour)
    "campgrounds": ("campgrounds", "Campgrounds", "#2f855a"),
    "rv_parks": ("rv-parks", "RV parks", "#276749"),
    "dump_stations": ("dump-stations", "Dump stations", "#744210"),
    "water_fill": ("water-fill", "Potable water fill", "#2b6cb0"),
    "propane": ("propane", "Propane", "#c05621"),
    "rest_areas": ("rest-areas", "Rest areas", "#4a5568"),
    "truck_stops": ("truck-stops", "Truck stops", "#9c4221"),
    "walmart": ("walmart", "Walmart (overnight candidates)", "#2c5282"),
    "state_parks": ("state-parks", "State parks", "#38a169"),
    "national_parks": ("national-parks", "National parks", "#22543d"),
    "gas_stations": ("gas-stations", "Fuel stations (region)", "#b7791f"),
}


def osm_ref(ext):
    # WanderMage external_id like "osm_w918335015" / "osm_n123" / "osm_r5"
    if not ext or not ext.startswith("osm_") or len(ext) < 6:
        return None, None
    t = {"n": "node", "w": "way", "r": "relation"}.get(ext[4])
    return t, ext[5:] if t else None


def amen_tags(raw):
    """Pull a few searchable OSM keys out of WanderMage's amenities JSON (truncated text)."""
    out = []
    for k in ("fuel:diesel", "hgv", "sanitary_dump_station", "drinking_water", "power_supply", "fee", "tents", "caravans"):
        if f'"{k}": "yes"' in (raw or ""):
            out.append(k)
    return out


def cmd_wandermage(a):
    d = os.path.join(a.src, "wandermage")
    by = {}
    for fn in ("pois_national.csv", "pois_gas_region.csv"):
        with open(os.path.join(d, fn), newline="") as f:
            for r in csv.DictReader(f):
                lat, lon = fnum(r["latitude"]), fnum(r["longitude"])
                if lat is None or lon is None or r["category"] not in WM_CATS:
                    continue
                ot, oid = osm_ref(r["external_id"])
                cat = r["category"]
                tags = [cat.replace("_", " ")] + [t for t in (r["brand"], r["city"], r["state"]) if t] + amen_tags(r["amenities"])
                by.setdefault(cat, []).append(pt("wm" + r["id"], lon, lat, {
                    "name": r["name"] or cat.replace("_", " ").title(), "category": cat, "tags": tags,
                    "brand": r["brand"], "city": r["city"], "state": r["state"], "website": r["website"], "phone": r["phone"],
                    "max_rv_length_ft": fnum(r["max_rv_length"]), "rv_friendly": r["rv_friendly"] == "t" or None,
                    "osm_type": ot, "osm_id": oid, "updated": None}))
    for cat, feats in by.items():
        suf, name, color = WM_CATS[cat]
        lid = "wandermage." + suf
        layer(lid, name, f"WanderMage {name.lower()} (OSM-derived POIs harvested by WanderMage)." +
              (" Limited to the home region + WV/PA/MD/OH/VA." if cat == "gas_stations" else ""),
              ODBL, OSM_ATTR, color, "WanderMage pois table (source=osm/overpass)",
              link="https://www.openstreetmap.org/{osm_type}/{osm_id}")
        push(lid, feats)

    # railroad crossings (region)
    feats = []
    with open(os.path.join(d, "railroad_crossings_region.csv"), newline="") as f:
        for r in csv.DictReader(f):
            lat, lon = fnum(r["latitude"]), fnum(r["longitude"])
            if lat is None:
                continue
            prot = [k for k in ("gates", "light", "bell", "supervised") if r[k] == "t"]
            nm = r["name"] or (f"{r['road_name']} × {r['railway_name']}" if r["road_name"] or r["railway_name"] else "Railroad crossing")
            feats.append(pt("rr" + (r["serial"] or f"{lat:.6f},{lon:.6f}"), lon, lat, {
                "name": nm, "tags": ["railroad crossing", r["crossing_type"] or "", r["state"] or ""] + prot,
                "road": r["road_name"], "railway": r["railway_name"], "crossing_type": r["crossing_type"],
                "protection": ",".join(prot) or "none recorded", "tracks": fnum(r["tracks"]), "state": r["state"]}))
    layer("wandermage.railroad-crossings", "Railroad crossings (region)",
          "Railroad/road crossings with recorded protection (gates/lights/bells) from OSM, via WanderMage. Home region + WV/PA/MD/OH/VA.",
          ODBL, OSM_ATTR, "#c53030", "WanderMage railroad_crossings (source=osm)")
    push("wandermage.railroad-crossings", feats)

    # low clearance (national, sparse)
    feats = []
    with open(os.path.join(d, "low_clearance.csv"), newline="") as f:
        for r in csv.DictReader(f):
            lat, lon = fnum(r["latitude"]), fnum(r["longitude"])
            h = fnum(r["height_feet"])
            if lat is None or h is None:
                continue
            ft = int(h)
            inch = round((h - ft) * 12)  # WanderMage height_inches is the TOTAL height in inches
            if inch == 12:
                ft, inch = ft + 1, 0
            label = f"{ft}′{inch}″"
            feats.append(pt("lc" + (r["serial"] or f"{lat:.6f},{lon:.6f}"), lon, lat, {
                "name": f"Low clearance {label}" + (f" – {r['road_name']}" if r["road_name"] else ""), "label": label,
                "tags": ["low clearance", "maxheight", r["restriction_type"] or "", r["road_name"] or ""],
                "height_ft": round(h, 2), "restriction": r["restriction_type"], "direction": r["direction"]}))
    layer("wandermage.low-clearance", "Low clearances (maxheight)",
          "Signed vertical clearances (OSM maxheight) harvested by WanderMage; verify on the ground — OSM is not authoritative.",
          ODBL, OSM_ATTR, "#e53e3e", "WanderMage overpass_heights (source=osm)")
    push("wandermage.low-clearance", feats)

    # historic routes (lines)
    feats = []
    with open(os.path.join(d, "historic_routes.csv"), newline="") as f:
        for r in csv.DictReader(f):
            try:
                g = json.loads(r["geom"])
            except Exception:  # noqa: BLE001
                continue
            nm = r["name"] or r["ref"] or r["route"] or "Historic route"
            props = {"name": nm, "route": r["route"], "ref": r["ref"], "alignment": r["alignment"], "highway": r["highway"],
                     "surface": r["surface"], "maxheight_ft": fnum(r["maxheight_ft"]), "maxweight_tons": fnum(r["maxweight_tons"]),
                     "rv_advisory": r["rv_advisory"], "advisory_note": (r["advisory_note"] or "")[:300], "state": r["state"],
                     "osm_type": "way" if r["way_id"] else None, "osm_id": r["way_id"],
                     "tags": ["historic route", r["route"] or "", r["state"] or ""]}
            feats.append({"type": "Feature", "id": "hr" + r["id"], "geometry": g,
                          "properties": {k: v for k, v in props.items() if v not in (None, "", [])}})
    layer("wandermage.historic-routes", "Historic routes (Route 66 etc.)",
          "Historic highway alignments (OSM ways) with WanderMage's curated RV advisories.",
          ODBL + "; advisories © WanderMage (owner's own data)", OSM_ATTR, "#975a16", "WanderMage historic_route_segments",
          link="https://www.openstreetmap.org/{osm_type}/{osm_id}")
    push("wandermage.historic-routes", feats)


# ---------------------------------------------------------------- USGS gauges

def cmd_gauges(a):
    """Active USGS stream gauges (surface water, discharge or stage reported in the last year)."""
    states = a.states.split(",")
    feats = []
    for st in states:
        url = ("https://waterservices.usgs.gov/nwis/site/?format=rdb&stateCd=" + st +
               "&siteType=ST&siteStatus=active&hasDataTypeCd=iv&parameterCd=00060,00065")
        txt = fetch(url).decode("utf-8", "replace")
        rows = [l.split("\t") for l in txt.splitlines() if l and not l.startswith("#")]
        if len(rows) < 3:
            continue
        hdr = rows[0]
        ix = {k: i for i, k in enumerate(hdr)}
        for r in rows[2:]:
            try:
                lat, lon = float(r[ix["dec_lat_va"]]), float(r[ix["dec_long_va"]])
            except (ValueError, IndexError, KeyError):
                continue
            sid = r[ix["site_no"]]
            nm = r[ix["station_nm"]].title()
            feats.append(pt("usgs" + sid, lon, lat, {"name": nm, "site_no": sid, "state": st.upper(),
                                                    "tags": ["stream gauge", "usgs", sid, st.upper()]}))
        print(f"  {st}: {len(feats)} cumulative", flush=True)
    layer("open.usgs-gauges", "USGS stream gauges (active)",
          "Active USGS NWIS surface-water sites reporting discharge (00060) or gage height (00065) in real time.",
          "Public domain (USGS)", "USGS National Water Information System", "#3182ce", "waterservices.usgs.gov site service",
          link="https://waterdata.usgs.gov/monitoring-location/{site_no}/")
    push("open.usgs-gauges", feats)


# ---------------------------------------------------------------- FCC ASR

def cmd_asr(a):
    """FCC Antenna Structure Registration (constructed structures) from the weekly public ULS file."""
    d = os.path.join(a.src, "fcc-asr")
    os.makedirs(d, exist_ok=True)
    zp = os.path.join(d, "r_tower.zip")
    if not os.path.exists(zp) or time.time() - os.path.getmtime(zp) > 6 * 86400:
        print("downloading FCC r_tower.zip", flush=True)
        b = fetch("https://data.fcc.gov/download/pub/uls/complete/r_tower.zip", timeout=1800)
        open(zp + ".tmp", "wb").write(b)
        os.replace(zp + ".tmp", zp)
    z = zipfile.ZipFile(zp)

    def rows(name):
        with z.open(name) as f:
            for line in io.TextIOWrapper(f, encoding="latin-1", newline=""):
                yield line.rstrip("\r\n").split("|")

    # Field layout (FCC ASR public access files, pipe-delimited):
    #  RA: [3]=registration number [4]=unique system id [8]=status (C constructed, G granted, ...)
    #      [24]=city [25]=state [28]=structure height m [29]=ground elevation m [30]=overall height AGL m
    #      [31]=overall height AMSL m [32]=structure type.  [17..21] are personal contact names: never read.
    #  CO: [4]=unique system id [5]=coord type (T) [6..9]=lat d,m,s,N/S [11..14]=lon d,m,s,E/W
    #  EN (owner entity) is not used.
    reg = {}
    for c in rows("RA.dat"):
        if len(c) > 32 and c[8] in ("C", "G"):
            reg[c[4]] = c
    co = {}
    for c in rows("CO.dat"):
        if len(c) > 14 and (c[4] not in co or c[5] == "T"):
            co[c[4]] = c
    feats, total = [], 0
    for usi, r in reg.items():
        c = co.get(usi)
        if not c:
            continue
        try:
            lat = (float(c[6]) + float(c[7] or 0) / 60 + float(c[8] or 0) / 3600) * (-1 if c[9] == "S" else 1)
            lon = (float(c[11]) + float(c[12] or 0) / 60 + float(c[13] or 0) / 3600) * (-1 if c[14] == "W" else 1)
        except (ValueError, IndexError):
            continue
        total += 1
        if a.region and not in_region(lon, lat):
            continue
        regno, stype = r[3], r[32]
        agl = fnum(r[30])
        feats.append(pt("asr" + regno, lon, lat, {
            "name": f"ASR {regno} {stype}".strip() + (f" {agl:.0f} m" if agl else ""), "asr": regno, "structure": stype,
            "height_agl_m": agl, "height_amsl_m": fnum(r[31]), "ground_m": fnum(r[29]),
            "status": {"C": "constructed", "G": "granted"}[r[8]], "city": r[24].title(), "state": r[25],
            "tags": ["antenna structure", "tower", "asr", stype, r[25]]}))
    print(f"ASR constructed/granted nationally: {total}; loading {len(feats)}")
    layer("open.fcc-asr", "FCC antenna structures (ASR)" + (" – region" if a.region else ""),
          "FCC Antenna Structure Registration: constructed/granted structures with height above ground. Owner names are omitted.",
          "Public domain (FCC public data)", "FCC Universal Licensing System – ASR", "#805ad5", "data.fcc.gov r_tower.zip (weekly)",
          link="https://wireless2.fcc.gov/UlsApp/AsrSearch/asrRegistration.jsp?regKey={asr}")
    push("open.fcc-asr", feats)


# ---------------------------------------------------------------- ArcGIS feature services (USFS / BLM / NPS)

def arcgis_query(url, where="1=1", fields="*", bbox=None, page=2000, geom=True):
    """Page through an ArcGIS FeatureServer/MapServer layer query endpoint as GeoJSON."""
    out, offset = [], 0
    while True:
        q = {"where": where, "outFields": fields, "returnGeometry": "true" if geom else "false", "f": "geojson",
             "outSR": "4326", "resultOffset": offset, "resultRecordCount": page}
        if bbox:
            q.update({"geometry": ",".join(map(str, bbox)), "geometryType": "esriGeometryEnvelope", "inSR": "4326",
                      "spatialRel": "esriSpatialRelIntersects"})
        data = json.loads(fetch(url + "/query?" + urllib.parse.urlencode(q)))
        fs = data.get("features") or []
        out += fs
        if len(fs) < page and not data.get("exceededTransferLimit") and not (data.get("properties") or {}).get("exceededTransferLimit"):
            break
        offset += len(fs)
        if not fs:
            break
    return out


def first(p, *keys):
    for k in keys:
        if p.get(k) not in (None, ""):
            return p[k]
    return None


def cmd_usfs(a):
    url = "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_RecreationOpportunities_01/MapServer/0"
    fs = arcgis_query(url, fields="recareaname,recareaurl,markeractivity,markeractivitygroup,forestname,openstatus,recareaid,objectid")
    feats = []
    for f in fs:
        p, g = f.get("properties") or {}, f.get("geometry")
        if not g or g.get("type") != "Point":
            continue
        nm = first(p, "recareaname") or "USFS recreation site"
        feats.append({"type": "Feature", "id": f"usfs{p.get('objectid')}", "geometry": g, "properties": {k: v for k, v in {
            "name": nm, "recarea_id": p.get("recareaid"), "activity": p.get("markeractivity"), "group": p.get("markeractivitygroup"),
            "forest": p.get("forestname"), "status": p.get("openstatus"), "url": p.get("recareaurl"),
            "tags": ["usfs", "recreation", p.get("markeractivity") or "", p.get("forestname") or ""]}.items() if v not in (None, "")}})
    layer("open.usfs-recreation", "USFS recreation sites",
          "US Forest Service recreation opportunities (campgrounds, trailheads, day-use) from the FS Enterprise Data Warehouse.",
          "Public domain (USDA Forest Service)", "USDA Forest Service EDW", "#276749", url,
          link="https://www.fs.usda.gov/recarea/{recarea_id}")
    push("open.usfs-recreation", feats)


def cmd_blm(a):
    url = a.url or "https://gis.blm.gov/arcgis/rest/services/recreation/BLM_Natl_Recreation_Sites_Facilities/MapServer/0"
    fs = arcgis_query(url, fields="OBJECTID,FacilityID,FacilityName,FacilityTypeDescription,State,BLMFacURL,Reservable,StayLimit")
    feats = []
    for i, f in enumerate(fs):
        p, g = f.get("properties") or {}, f.get("geometry")
        if not g:
            continue
        nm = first(p, "FacilityName") or "BLM recreation facility"
        props = {"name": nm, "type": p.get("FacilityTypeDescription"), "state": p.get("State"), "url": p.get("BLMFacURL"),
                 "facility_id": p.get("FacilityID"), "stay_limit": p.get("StayLimit"),
                 "tags": ["blm", "recreation", p.get("FacilityTypeDescription") or "", p.get("State") or ""]}
        feats.append({"type": "Feature", "id": f"blm{first(p, 'OBJECTID') or i}", "geometry": g,
                      "properties": {k: v for k, v in props.items() if v not in (None, "")}})
    layer("open.blm-recreation", "BLM recreation sites", "Bureau of Land Management recreation sites.",
          "Public domain (BLM)", "Bureau of Land Management", "#b7791f", url)
    push("open.blm-recreation", feats)


def cmd_nps(a):
    url = "https://services1.arcgis.com/fBc8EJBxQRMcHlei/arcgis/rest/services/NPS_Land_Resources_Division_Boundary_and_Tract_Data_Service/FeatureServer/2"
    fs = arcgis_query(url, fields="UNIT_NAME,UNIT_CODE,UNIT_TYPE,STATE", page=50)
    feats = []
    for i, f in enumerate(fs):
        p, g = f.get("properties") or {}, f.get("geometry")
        if not g:
            continue
        g = simplify_geom(g, 0.0005)
        code = p.get("UNIT_CODE") or ""
        feats.append({"type": "Feature", "id": f"nps{code}-{i}", "geometry": g, "properties": {
            "name": p.get("UNIT_NAME"), "unit_code": code.lower(), "unit_type": p.get("UNIT_TYPE"), "state": p.get("STATE"),
            "tags": ["nps", "national park", p.get("UNIT_TYPE") or "", code]}})
    layer("open.nps-units", "National Park Service units", "NPS unit boundaries (simplified ~50 m).",
          "Public domain (National Park Service)", "National Park Service Land Resources Division", "#22543d", url,
          link="https://www.nps.gov/{unit_code}/")
    push("open.nps-units", feats)


def simplify_geom(g, tol):
    """Radial-distance thinning of polygon rings (cheap, keeps topology for display)."""
    def ring(r):
        out = [r[0]]
        for p in r[1:-1]:
            if abs(p[0] - out[-1][0]) > tol or abs(p[1] - out[-1][1]) > tol:
                out.append(p)
        out.append(r[-1])
        return out if len(out) >= 4 else r
    t = g.get("type")
    if t == "Polygon":
        return {"type": t, "coordinates": [ring(r) for r in g["coordinates"]]}
    if t == "MultiPolygon":
        return {"type": t, "coordinates": [[ring(r) for r in poly] for poly in g["coordinates"]]}
    return g


# ---------------------------------------------------------------- NWS / NOAA sites

def cmd_nws(a):
    feats = []
    # NEXRAD + TDWR radar sites from api.weather.gov
    data = json.loads(fetch("https://api.weather.gov/radar/stations", headers={"Accept": "application/geo+json"}))
    for f in data.get("features", []):
        p = f.get("properties") or {}
        sid = p.get("id")
        feats.append({"type": "Feature", "id": "radar" + sid, "geometry": f["geometry"], "properties": {
            "name": f"{sid} {p.get('name', '')} radar", "station": sid, "radar_type": p.get("stationType"),
            "tags": ["nws", "radar", "nexrad", sid, p.get("stationType") or ""]}})
    layer("open.nws-radars", "NWS radar sites (NEXRAD/TDWR)", "WSR-88D and TDWR radar locations.",
          "Public domain (NOAA/NWS)", "NOAA National Weather Service", "#3182ce", "api.weather.gov/radar/stations",
          link="https://radar.weather.gov/station/{station}/standard")
    push("open.nws-radars", feats)


# ---------------------------------------------------------------- waiting on keys

def cmd_ridb(a):
    key = os.environ.get("RIDB_API_KEY")
    if not key:
        sys.exit("RIDB_API_KEY not set: get a free key at https://ridb.recreation.gov/ (profile → API keys)")
    feats, offset = [], 0
    while True:
        u = f"https://ridb.recreation.gov/api/v1/facilities?limit=50&offset={offset}&full=false"
        data = json.loads(fetch(u, headers={"apikey": key}))
        recs = data.get("RECDATA") or []
        for r in recs:
            lat, lon = fnum(r.get("FacilityLatitude")), fnum(r.get("FacilityLongitude"))
            if not lat or not lon:
                continue
            fid = r.get("FacilityID")
            feats.append(pt("ridb" + str(fid), lon, lat, {"name": r.get("FacilityName"), "facility_id": fid,
                                                          "type": r.get("FacilityTypeDescription"), "reservable": r.get("Reservable"),
                                                          "tags": ["recreation.gov", r.get("FacilityTypeDescription") or ""]}))
        offset += len(recs)
        if not recs or offset >= int((data.get("METADATA") or {}).get("RESULTS", {}).get("TOTAL_COUNT", 0)):
            break
        time.sleep(0.3)
    layer("open.ridb-facilities", "Recreation.gov facilities (RIDB)", "Federal recreation facilities (campgrounds, permits, tours) from RIDB.",
          "Public domain (RIDB, US federal data)", "Recreation.gov RIDB", "#2c7a7b", "ridb.recreation.gov API",
          link="https://www.recreation.gov/camping/campgrounds/{facility_id}")
    push("open.ridb-facilities", feats)


def cmd_afdc(a):
    key = os.environ.get("NREL_API_KEY")
    if not key:
        sys.exit("NREL_API_KEY not set: get a free key at https://developer.nrel.gov/signup/")
    u = (f"https://developer.nrel.gov/api/alt-fuel-stations/v1.geojson?api_key={key}&status=E&access=public"
         "&fuel_type=ELEC,LPG&state=WV,PA,MD,OH,VA&limit=all")
    data = json.loads(fetch(u))
    feats = []
    for f in data.get("features", []):
        p = f.get("properties") or {}
        feats.append({"type": "Feature", "id": f"afdc{p.get('id')}", "geometry": f["geometry"], "properties": {
            "name": p.get("station_name"), "fuel": p.get("fuel_type_code"), "city": p.get("city"), "state": p.get("state"),
            "ev_connectors": ",".join(p.get("ev_connector_types") or []), "tags": ["alt fuel", p.get("fuel_type_code") or ""]}})
    layer("open.afdc-stations", "EV + propane stations (AFDC, region)", "Public EV charging and propane (LPG) stations.",
          "Public domain (US DOE / NREL AFDC)", "U.S. DOE Alternative Fuels Data Center", "#38a169", "developer.nrel.gov AFDC")
    push("open.afdc-stations", feats)


def main():
    global KEY, BASE
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("--src", default=SRC)
    ap.add_argument("--states", default="wv,pa,md,oh,va")
    ap.add_argument("--region", action="store_true", help="limit dense national datasets to the home region")
    ap.add_argument("--url", default="")
    a = ap.parse_args()
    if not KEY:
        sys.exit("set ATLAS_KEY")
    fn = globals().get("cmd_" + a.source)
    if not fn:
        sys.exit("unknown source " + a.source)
    fn(a)


if __name__ == "__main__":
    main()
