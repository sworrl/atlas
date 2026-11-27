#!/bin/sh
# Refresh the open POI layers on the atlas CT (sources that need no credentials).
# Weekly: USGS gauges (national), FCC ASR (weekly FCC file, region), USFS, BLM, NPS, NWS radars.
set -u
set -a; . /root/.config/atlas/poi.env; set +a
L=/usr/local/lib/atlas-poi/poi_load.py
export ATLAS_KEY="$ATLAS_KEY_OPEN"
rc=0
python3 -I $L gauges --states al,ak,az,ar,ca,co,ct,de,dc,fl,ga,hi,id,il,in,ia,ks,ky,la,me,md,ma,mi,mn,ms,mo,mt,ne,nv,nh,nj,nm,ny,nc,nd,oh,ok,or,pa,ri,sc,sd,tn,tx,ut,vt,va,wa,wv,wi,wy,pr || rc=1
python3 -I $L asr --region || rc=1
python3 -I $L usfs || rc=1
python3 -I $L blm || rc=1
python3 -I $L nps || rc=1
python3 -I $L nws || rc=1
# key-gated sources run only once their keys are added to poi.env
[ -n "${RIDB_API_KEY:-}" ] && { python3 -I $L ridb || rc=1; }
[ -n "${NREL_API_KEY:-}" ] && { python3 -I $L afdc || rc=1; }
exit $rc
