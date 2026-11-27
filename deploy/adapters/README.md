# Integration Adapters

Sample layer and pull-adapter definitions for connecting external telemetry and mapping systems into Atlas.

## Supported Integration Patterns

1. **SpectraNode** (`spectranode-*.json`): Pulls aircraft, transmitters, satellites, ISS ground track, sensor clusters, and RF coverage outlines from a LAN SpectraNode instance (default placeholder: `http://spectranode.local:8090`).
2. **Gattrose-NG / BeaconFix** (push API): Push live wardriving telemetry, GPS/fix positions, or RF emitter points into Atlas via `POST /api/poi/layers/{layer}/features` using a scoped `poi:write:<layer>` key.
3. **Home Assistant** (`homeassistant-rv.json`): Pulls filtered `device_tracker` and `zone` entities via `homeassistant.states` once configured with a long-lived access token.
4. **WanderMage** (`wandermage.json`): Defines push layers (`wandermage.trips`, `wandermage.campgrounds`) populated by external sync jobs or `scripts/poi/wandermage_sync.sh`.
5. **Duskfall** (`duskfall-feeds.json`): Aggregates event feeds (`duskfall.feeds`) with configurable exclusions.

## Applying an Adapter

Replace placeholder hosts (`spectranode.local`, `homeassistant.local`, `*.example.com`) for your environment and push through the admin API:

```sh
ATLAS_KEY=atk_... python3 scripts/poi_apply.py --base https://atlas.example.com deploy/adapters/spectranode-aircraft.json
```

Never commit bearer tokens or private coordinates into repository files; supply `headers.Authorization` via the runtime admin API (`PUT /api/poi/adapters/{id}`).
