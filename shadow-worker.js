importScripts(`sun.js${self.location.search}`); // same ?v= as the worker itself

const EYE = 1.2; // seated head height on a terrace, metres
const STEP_MIN = 5;
let grid = null;
let venues = [];

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === "init") {
    grid = Sun.makeGrid(new Uint8Array(msg.dsm), msg.meta, new Uint8Array(msg.trees));
    venues = msg.venues.map((v) => {
      const [c, r] = grid.toColRow(v.tlat, v.tlng);
      return [c, r, grid.heightAt(c, r) + EYE];
    });
    self.postMessage({ type: "ready" });
  } else if (msg.type === "day") {
    self.postMessage(computeDay(msg));
  } else if (msg.type === "overlay") {
    const out = computeOverlay(msg);
    self.postMessage(out, [out.mask.buffer]);
  }
};

// Per-venue sun/shade/night for every STEP_MIN minutes of the given local day.
function computeDay({ y, m, d, lat, lng, trees, reqId }) {
  const steps = (24 * 60) / STEP_MIN;
  const times = new Float64Array(steps);
  const altitude = new Float32Array(steps);
  const states = venues.map(() => new Uint8Array(steps)); // 0 shade, 1 sun, 2 sun below horizon
  for (let i = 0; i < steps; i++) {
    const t = new Date(y, m, d, 0, i * STEP_MIN);
    times[i] = t.valueOf();
    const p = Sun.sunPosition(t, lat, lng);
    altitude[i] = p.altitude;
    if (p.altitude <= 0.5 * Sun.RAD) {
      for (const s of states) s[i] = 2;
      continue;
    }
    const sinB = Math.sin(p.azimuth), cosB = Math.cos(p.azimuth), tanA = Math.tan(p.altitude);
    for (let v = 0; v < venues.length; v++) {
      const [c, r, z0] = venues[v];
      states[v][i] = Sun.isShaded(grid, c, r, z0, sinB, cosB, tanA, trees) ? 0 : 1;
    }
  }
  return { type: "day", reqId, stepMin: STEP_MIN, times, altitude, states };
}

// Shadow mask for a window of the grid, sampled every `stride` cells.
function computeOverlay({ c0, r0, c1, r1, stride, altitude, azimuth, trees, reqId }) {
  const w = Math.max(1, Math.ceil((c1 - c0) / stride));
  const h = Math.max(1, Math.ceil((r1 - r0) / stride));
  const mask = new Uint8Array(w * h);
  if (altitude > 0.5 * Sun.RAD) {
    const sinB = Math.sin(azimuth), cosB = Math.cos(azimuth), tanA = Math.tan(altitude);
    for (let y = 0; y < h; y++) {
      const r = r0 + (y + 0.5) * stride;
      for (let x = 0; x < w; x++) {
        const c = c0 + (x + 0.5) * stride;
        mask[y * w + x] = Sun.isShaded(grid, c, r, grid.heightAt(c, r) + 0.3, sinB, cosB, tanA, trees) ? 1 : 0;
      }
    }
  } else {
    mask.fill(1);
  }
  return { type: "overlay", reqId, c0, r0, w, h, stride, mask };
}
