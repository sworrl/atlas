# POI sources

Open point/line/polygon datasets loaded into the atlas POI store. All public
layers have `visibility: "lan"`, so any key with `poi:read` sees them, and the
`legend` of each layer carries its licence, attribution and load date.
Search (`/api/search?q=`) matches `name` plus the `tags` array set on every
feature.

Loader: `scripts/poi/poi_load.py <source>`, standard library only, run with `python3 -I`.
Each run PUTs the whole layer with `?replace=1`, so re-running it is a full sync.

## Layers

Counts are as loaded on 2026-10-25.

### WanderMage project (`wandermage.*`)

Source: the WanderMage PostgreSQL database (on your WanderMage host). Everything
here is OSM-derived and carries the ODbL credit "© OpenStreetMap contributors (ODbL), via WanderMage".

| Layer | Count | Scope | Contents |
|---|---:|---|---|
| `wandermage.campgrounds` | 45,189 | US | `pois.category=campgrounds` |
| `wandermage.rv-parks` | 8,775 | US | `rv_parks` |
| `wandermage.dump-stations` | 2,300 | US | `dump_stations` |
| `wandermage.water-fill` | 26,376 | US | `water_fill` |
| `wandermage.propane` | 476 | US | `propane` |
| `wandermage.rest-areas` | 6,645 | US | `rest_areas` |
| `wandermage.truck-stops` | 7,768 | US | `truck_stops` |
| `wandermage.walmart` | 4,229 | US | `walmart` (overnight candidates) |
| `wandermage.state-parks` | 1,776 | US | `state_parks` |
| `wandermage.national-parks` | 297 | US | `national_parks` |
| `wandermage.gas-stations` | 23,075 | region* | `gas_stations` (132k nationally) |
| `wandermage.railroad-crossings` | 29,238 | region* | `railroad_crossings` (185k nationally) |
| `wandermage.low-clearance` | 3,390 | US | `overpass_heights` (OSM `maxheight`) |
| `wandermage.historic-routes` | 14,532 lines | US | `historic_route_segments` |

`historic-routes` is OSM ways plus WanderMage's own curated RV advisories.

\* "Region" means lon −84.9…−74.6, lat 36.5…42.6: home plus WV, PA, MD, OH and VA.

### Open sources (`open.*`)

| Layer | Count | Scope | Source | Licence |
|---|---:|---|---|---|
| `open.usgs-gauges` | 11,159 | US + PR | USGS NWIS site service: active stream sites with real-time discharge (00060) or stage (00065) | Public domain (USGS) |
| `open.fcc-asr` | 21,889 | region* | FCC ASR weekly `r_tower.zip`: constructed and granted structures (160,299 nationally) | Public domain (FCC) |
| `open.usfs-recreation` | 14,166 | US | USFS EDW `EDW_RecreationOpportunities_01` | Public domain (USDA FS) |
| `open.blm-recreation` | 1,263 | US | BLM `BLM_Natl_Recreation_Sites_Facilities/0` | Public domain (BLM) |
| `open.nps-units` | 437 polygons | US | NPS Land Resources Division boundaries, thinned to about 50 m | Public domain (NPS) |
| `open.nws-radars` | 208 | US | api.weather.gov `/radar/stations` (NEXRAD/TDWR) | Public domain (NOAA/NWS) |

\* Same region as above.

### Waiting on a free API key

The importers are written but have not been run.

| Layer | Needs | Licence |
|---|---|---|
| `open.ridb-facilities` | `RIDB_API_KEY` from ridb.recreation.gov | Public domain (federal) |
| `open.afdc-stations` (EV + LPG, region) | `NREL_API_KEY` from developer.nrel.gov | Public domain (DOE) |

To enable them, add the keys to `/root/.config/atlas/poi.env` on the CT. The weekly timer runs them automatically once the keys are present.

## Sync

- **Open sources:** the `atlas-poi-sync.timer` on the atlas CT runs every Sunday at 04:30 UTC.
  - Script: `/usr/local/lib/atlas-poi/systemd/atlas-poi-sync.sh`, niced at idle IO with `MemoryMax` 1G.
  - Key: it uses the `poi-loader-open` key (scope `poi:write:open`), kept in root-only `/root/.config/atlas/poi.env`.
- **WanderMage:** run `scripts/poi/wandermage_sync.sh` from a host with SSH access to both the WanderMage host and the Atlas host.
  - WanderMage's HTTP API needs short-lived user JWTs, so there is no atlas pull adapter.
  - The Atlas host is deliberately not given SSH credentials for the WanderMage host.
  - The export is strictly read-only: `default_transaction_read_only=on`, `nice`, one `\copy` per table.
  - Load is done with the `wandermage` key (`poi:write:wandermage`) stored on the CT.

## Excluded, and why

| Dataset | Reason |
|---|---|
| `google_places_pois`, `yelp_pois`, `foursquare_pois` | Provider ToS forbid caching and redistribution. These tables are empty in production today, but they would be excluded even if they had rows. |
| `harvest_hosts` (10,868), `harvest_host_stays` | Scraped from harvesthosts.com through the owner's member account. WanderMage's notes grant no redistribution right. Flagged; not imported. |
| `personal_pois`, `poi_marks`, `user_positions`, `weigh_ins`, `place_photos`, `overnight_reports`, `poi_user_*`, accounts and billing | User-private or user-tied. |
| `fuel_prices` | EIA regional averages with no point geometry. They're public domain, so they could be shown as a regional table later. |
| `pois.notes`, `pois.rating` | May hold user-entered text. Not exported. |
| FCC ASR contact names and owner entity (EN.dat) | Can identify individuals. Never read. |

## Not done yet (sources that need more than a loader)

- **Cracker Barrel / weigh stations:** not in WanderMage's categories. They need an OSM extract by name or by `highway=weigh_station`, from Geofabrik or by decoding the PMTiles `pois` layer.
- **State DOT clearance data:** varies by state and has no uniform open feed. OSM `maxheight` is what we have.
- **State park systems beyond OSM:** no uniform open API. OSM `state_parks` covers them.
- **USDOT rest areas:** the OSM rest areas through WanderMage (6,645) cover these. The BTS NTAD layer could replace them if needed.

## Memory

The POI store is in memory: about 2.6 KB per feature in atlasd. 224k features raised atlasd RSS from 171 MB to about 790 MB.
Loading nationally the dense layers that are now regional would add roughly 390k features and about 1 GB:
- FCC ASR: +138k
- Railroad crossings: +156k
- Gas stations: +109k

Doing that needs the on-disk spatial index first.
