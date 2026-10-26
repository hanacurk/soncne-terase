// Solar position (after SunCalc / Astronomical Algorithms) and shadow ray-marching.
// Loaded both by the page and by the shadow worker.
(function (root) {
  const RAD = Math.PI / 180;
  const DAY_MS = 864e5;
  const J1970 = 2440588;
  const J2000 = 2451545;
  const OBLIQUITY = RAD * 23.4397;

  // Returns { altitude, azimuth } in radians; azimuth is a compass bearing (0 = north, clockwise).
  function sunPosition(date, lat, lng) {
    const d = date.valueOf() / DAY_MS - 0.5 + J1970 - J2000;
    const M = RAD * (357.5291 + 0.98560028 * d);
    const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const L = M + C + RAD * 102.9372 + Math.PI;
    const dec = Math.asin(Math.sin(OBLIQUITY) * Math.sin(L));
    const ra = Math.atan2(Math.sin(L) * Math.cos(OBLIQUITY), Math.cos(L));
    const H = RAD * (280.16 + 360.9856235 * d) + RAD * lng - ra;
    const phi = RAD * lat;
    let alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
    const azS = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi));
    // Atmospheric refraction lifts the apparent sun near the horizon.
    const altDeg = alt / RAD;
    if (altDeg > -1) alt += (RAD * 0.0002967) / Math.tan(alt + (RAD * 0.00312536) / (alt + RAD * 0.08901179));
    return { altitude: alt, azimuth: (azS + Math.PI) % (2 * Math.PI) };
  }

  // Height grids. `dsm` (terrain + buildings) and optional `trees` (canopy top, 0 = no tree) are
  // Uint8Arrays in `meta.unit` metre steps above meta.baseElev.
  function makeGrid(dsm, meta, trees) {
    let max = 0;
    for (let i = 0; i < dsm.length; i++) {
      if (dsm[i] > max) max = dsm[i];
      if (trees && trees[i] > max) max = trees[i];
    }
    return {
      dsm, trees, meta,
      cols: meta.cols, rows: meta.rows, cell: meta.cell, unit: meta.unit,
      maxH: max * meta.unit,
      toColRow(lat, lng) {
        return [(lng - meta.west) * meta.mPerDegLng / meta.cell, (meta.north - lat) * meta.mPerDegLat / meta.cell];
      },
      heightAt(col, row) {
        const c = Math.floor(col), r = Math.floor(row);
        if (c < 0 || r < 0 || c >= meta.cols || r >= meta.rows) return 0;
        return dsm[r * meta.cols + c] * meta.unit;
      },
    };
  }

  // Foliage lets some light through: a ray only counts as blocked after this much canopy.
  const CANOPY_BLOCK_M = 4;
  // Crowns start roughly this far up the tree; below it you see under the canopy.
  const CROWN_BASE = 0.35;

  // Is a viewpoint at (col,row) and absolute height z0 (metres above base) blocked from the sun?
  // Buildings and terrain block outright; trees (if `useTrees`) block once the ray has crossed
  // CANOPY_BLOCK_M of crown, so a lone thin tree or a crown's edge doesn't throw full shade.
  function isShaded(grid, col, row, z0, sinB, cosB, tanAlt, useTrees) {
    const { dsm, cols, rows, cell, unit, maxH } = grid;
    const trees = useTrees ? grid.trees : null;
    const maxD = (maxH - z0) / tanAlt;
    const dc = sinB / cell, dr = -cosB / cell;
    const pathPerStep = Math.sqrt(1 + tanAlt * tanAlt); // ray length per metre of horizontal step
    let canopy = 0;
    let d = 0.5;
    let step = 0.5;
    while (d <= maxD) {
      const c = col + dc * d, r = row + dr * d;
      if (c < 0 || r < 0 || c >= cols || r >= rows) return false;
      const i = (r | 0) * cols + (c | 0);
      const z = z0 + d * tanAlt;
      const ground = dsm[i] * unit;
      if (ground > z) return true;
      if (trees && trees[i]) {
        const top = trees[i] * unit;
        if (z < top && z > ground + (top - ground) * CROWN_BASE) {
          canopy += step * pathPerStep;
          if (canopy >= CANOPY_BLOCK_M) return true;
        }
      }
      step = d < 80 ? 1 : d < 300 ? 2 : 4;
      d += step;
    }
    return false;
  }

  root.Sun = { sunPosition, makeGrid, isShaded, RAD };
})(typeof self !== "undefined" ? self : this);
