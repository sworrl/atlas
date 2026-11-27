#!/usr/bin/env python3
"""Regenerate the layer/licence table in README.md from deploy/atlas.json.
usage: python3 scripts/gen-layer-table.py   (from the repo root)"""
import json, re

c = json.load(open("deploy/atlas.json"))


def policy(l):
    if l.get("kind") == "store":
        return "built locally (pipeline)"
    if l.get("kind") == "alias":
        return "alias"
    if l.get("time"):
        t = l["time"]
        return f"time frames every {t['step_s']//60} min, {t['keep']} kept" if t["step_s"] < 86400 else f"daily frames, {t['keep']} kept"
    p = l.get("policy") or ""
    cache = l.get("cache", "persistent")
    if l.get("cycle_days"):
        return f"cached, refreshed each {l['cycle_days']}-day FAA cycle"
    if cache == "ttl":
        return f"cached {l.get('ttl_s', 3600)} s"
    if p:
        return p
    seed = l.get("seedable", True)
    return "cached + seedable" if seed else "cache-on-view"


rows = ["| Layer | Group | Zoom | Licence | Cache policy | Attribution |", "|---|---|---|---|---|---|"]
for l in c["layers"]:
    rows.append(f"| `{l['id']}` {l['name']} | {l.get('group','')} | {l['minzoom']}–{l['maxzoom']} | {l.get('license','')} | {policy(l)} | {l.get('attribution','')} |")
for v in c["vectors"]:
    rows.append(f"| `{v['id']}` {v['name']} (vector) | vector | per archive | {v['license']} | built locally | {v['attribution']} |")
table = "\n".join(rows)

r = open("README.md").read()
r = re.sub(r"<!-- LAYERS:BEGIN -->.*<!-- LAYERS:END -->", "<!-- LAYERS:BEGIN -->\n" + table.replace("\\", "\\\\") + "\n<!-- LAYERS:END -->", r, flags=re.S)
open("README.md", "w").write(r)
print(f"{len(c['layers'])} raster layers, {len(c['vectors'])} vector sets")
