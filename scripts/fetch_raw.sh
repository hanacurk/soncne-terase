#!/bin/sh
# Downloads the raw inputs for build_data.py into data-raw/.
set -e
mkdir -p "$(dirname "$0")/../data-raw"
cd "$(dirname "$0")/../data-raw"

overpass() {  # $1 = query, $2 = output file; retries because the public server is often busy
  for i in 1 2 3 4 5; do
    curl -s -m 300 -A 'soncne-terase/0.1' -H 'Accept: application/json' -X POST \
      https://overpass-api.de/api/interpreter --data-urlencode "data=$1" -o "$2"
    head -c 1 "$2" | grep -q '{' && { echo "ok $2"; return; }
    sleep 20
  done
  echo "failed $2" >&2; exit 1
}

overpass '[out:json][timeout:120];nwr["amenity"~"^(cafe|bar|pub|restaurant|ice_cream|biergarten)$"](46.0380,14.4820,46.0665,14.5355);out center tags;' venues.json
overpass '[out:json][timeout:250];(way["building"](46.0355,14.4790,46.0690,14.5390);relation["building"](46.0355,14.4790,46.0690,14.5390);way["building:part"](46.0355,14.4790,46.0690,14.5390););out geom tags;' buildings.json
overpass '[out:json][timeout:120];(way["highway"](46.0380,14.4820,46.0665,14.5355);way["place"="square"](46.0380,14.4820,46.0665,14.5355);way["area:highway"](46.0380,14.4820,46.0665,14.5355););out geom tags;' streets.json

# ARSO LiDAR classified point clouds (~50–140 MB per km² tile)
mkdir -p lidar
for e in 460 461 462 463; do for n in 100 101 102; do
  f="lidar/TM_${e}_${n}.laz"
  [ -s "$f" ] || curl -s -m 900 -o "$f" "http://gis.arso.gov.si/lidar/gkot/laz/b_35/D96TM/TM_${e}_${n}.laz" && echo "ok $f"
done; done
