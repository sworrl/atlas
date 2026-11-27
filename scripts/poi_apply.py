#!/usr/bin/env python3
"""Apply POI layer + adapter specs (deploy/adapters/*.json) to atlas.

usage: ATLAS_KEY=atk_... poi_apply.py [--base https://atlas.example.com] FILE.json...
Each file holds "layer"/"layers" and "adapter"/"adapters"; layers are PUT first.
"""
import argparse, json, os, sys, urllib.request

ap = argparse.ArgumentParser()
ap.add_argument("--base", default="https://atlas.example.com")
ap.add_argument("files", nargs="+")
a = ap.parse_args()
key = os.environ.get("ATLAS_KEY") or sys.exit("set ATLAS_KEY (needs poi:write:<project> or admin)")


def put(path, body):
    req = urllib.request.Request(a.base + path, data=json.dumps(body).encode(), method="PUT",
                                 headers={"X-Atlas-Key": key, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read().decode()[:200]
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:200]


def items(d, *keys):
    out = []
    for k in keys:
        v = d.get(k)
        if isinstance(v, list):
            out += v
        elif v:
            out.append(v)
    return out


for f in a.files:
    d = json.load(open(f))
    for l in items(d, "layer", "layers"):
        print(f, "layer", l["id"], *put("/api/poi/layers/" + l["id"], l))
    for ad in items(d, "adapter", "adapters"):
        print(f, "adapter", ad["id"], *put("/api/poi/adapters/" + ad["id"], ad))
