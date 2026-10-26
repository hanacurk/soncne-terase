# Sunny terraces · Ljubljana

Which café and bar terraces in central Ljubljana are in the sun right now, and for how long?

Open the app, and it lists every terrace sorted by "most sun left", with a sun/shade bar for the whole day.
Drag the time slider or pick another day to plan ahead. The map shows the live shadow pattern.

## Run locally

```bash
python3 scripts/serve.py
```

Then open http://localhost:5173. Everything in `public/` is static, so it can be deployed to any static host (Netlify, Cloudflare Pages, GitHub Pages).

## How it works

1. **Data build (offline, `scripts/build_data.py`)** produces a 2 m height grid of the city centre:
   - terrain and tree canopy from the ARSO LiDAR survey (2014, 1 km tiles in D96/TM),
   - building footprints from OpenStreetMap, with real roof heights from the LiDAR where available
     (≈80% of buildings), else estimated from `height` / `building:levels`,
   - cafés, bars and restaurants from OpenStreetMap, each with a "terrace point": the nearest street cell outside the building.
2. **In the browser (`public/shadow-worker.js`)**, for every terrace and every 5 minutes of the day, a ray is cast toward the sun
   (`public/sun.js`). Buildings and terrain block it; tree crowns block it after ~4 m of foliage. Trees are on automatically while
   they're in leaf (mid-April to early November) and can be toggled off.
3. Cloud cover and temperature come from [Open-Meteo](https://open-meteo.com) (no key needed).

## Rebuilding the data

Raw inputs live in `data-raw/` (git-ignored, about 800 MB).

```bash
scripts/fetch_raw.sh
python3 -m pip install --user numpy pillow "laspy[lazrs]"
python3 scripts/build_data.py
```

`fetch_raw.sh` downloads the OpenStreetMap extracts (Overpass API) and 12 ARSO LiDAR tiles. To cover a bigger area,
widen the bounding boxes there and in `build_data.py` (`S, N, W, E`).

After changing code in `sun.js` / `shadow-worker.js` or the data, bump `VERSION` in `public/app.js` (and the `?v=` in `index.html`) so browsers don't keep stale copies.

## Known limitations

- The terrace point is a guess (nearest street outside the venue). Some venues have their terrace on the other side of the building.
- Umbrellas, awnings and temporary structures aren't modelled.
- LiDAR is from 2014. Newer buildings fall back to OSM-estimated heights, and trees have grown.
- OSM `outdoor_seating` is only tagged for about a third of venues, so the list includes places that may not have a terrace.
