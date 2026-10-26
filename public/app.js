"use strict";

const CENTER = { lat: 46.0508, lng: 14.5063 }; // Prešernov trg-ish
const STEP_MIN = 5;
const VERSION = "7"; // bump when sun.js / shadow-worker.js / data change, to bypass stale caches
const KIND_LABEL = { cafe: "Café", bar: "Bar", restaurant: "Restaurant" };
const AMENITY_LABEL = { cafe: "Café", ice_cream: "Ice cream", bar: "Bar", pub: "Pub", biergarten: "Beer garden", restaurant: "Restaurant" };
// Map marker colours (match --sun / --shade / --accent in style.css).
const MAP_SUN = "#F5B000";
const MAP_SHADE = "#8C96A8";
const MAP_SELECTED = "#E07A1F";
const KIND_ICON = { cafe: "☕", bar: "🍸", restaurant: "🍽️" };

const $ = (id) => document.getElementById(id);
const el = {
  time: $("time-label"), sun: $("sun-label"), slider: $("time-slider"),
  sunrise: $("sunrise-label"), sunset: $("sunset-label"),
  now: $("btn-now"), today: $("btn-today"), tomorrow: $("btn-tomorrow"), dateInput: $("date-input"),
  summary: $("summary"), list: $("list"), notice: $("notice"), weather: $("weather"),
  search: $("search"), sort: $("sort"), sunny: $("chip-sunny"), open: $("chip-open"),
  shadows: $("chip-shadows"), trees: $("chip-trees"), busy: $("map-busy"),
};

// Deciduous trees in Ljubljana are roughly in leaf from mid-April to early November.
function inLeaf(d) {
  const md = (d.getMonth() + 1) * 100 + d.getDate();
  return md >= 415 && md <= 1105;
}

const state = {
  date: startOfDay(new Date()),
  minute: minuteOfDay(new Date()),
  followNow: true,
  kinds: new Set(["cafe", "bar"]),
  sunnyOnly: false,
  openOnly: false,
  showShadows: true,
  trees: inLeaf(new Date()),
  treesAuto: true, // follow the season until the user toggles it
  query: "",
  sort: "sun",
  me: null,
  selected: null,
  venues: [],
  meta: null,
  day: null, // { times, altitude, states, sunriseIdx, sunsetIdx }
  weather: null,
};

// ---------- helpers ----------
function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function minuteOfDay(d) { return d.getHours() * 60 + d.getMinutes(); }
function sameDay(a, b) { return a.toDateString() === b.toDateString(); }
function fmt(ms) { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }
function dur(min) {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60), m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }
function compass(rad) {
  const dirs = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
  return dirs[Math.round(rad / (Math.PI / 4)) % 8];
}
function distanceM(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function selectedTime() { return new Date(state.date.getFullYear(), state.date.getMonth(), state.date.getDate(), 0, state.minute); }
function currentIdx() { return Math.min(state.day.times.length - 1, Math.max(0, Math.round(state.minute / STEP_MIN))); }

// ---------- worker ----------
const worker = new Worker(`shadow-worker.js?v=${VERSION}`);
let dayReqId = 0, overlayReqId = 0, overlayBusy = false, overlayQueued = null;

worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === "ready") requestDay();
  else if (m.type === "day" && m.reqId === dayReqId) onDay(m);
  else if (m.type === "overlay") {
    overlayBusy = false;
    if (m.reqId === overlayReqId) drawOverlay(m);
    if (overlayQueued) { const q = overlayQueued; overlayQueued = null; sendOverlay(q); }
    else el.busy.hidden = true;
  }
};

function requestDay() {
  const d = state.date;
  if (state.treesAuto) state.trees = inLeaf(d);
  el.trees.setAttribute("aria-pressed", state.trees);
  worker.postMessage({ type: "day", reqId: ++dayReqId, y: d.getFullYear(), m: d.getMonth(), d: d.getDate(), lat: CENTER.lat, lng: CENTER.lng, trees: state.trees });
}

function onDay(m) {
  let sunriseIdx = m.altitude.findIndex((a) => a > 0);
  let sunsetIdx = m.altitude.length - 1;
  while (sunsetIdx > 0 && m.altitude[sunsetIdx] <= 0) sunsetIdx--;
  state.day = { times: m.times, altitude: m.altitude, states: m.states, sunriseIdx, sunsetIdx };
  el.slider.min = Math.max(0, sunriseIdx - 2);
  el.slider.max = Math.min(m.times.length - 1, sunsetIdx + 2);
  el.sunrise.textContent = `☀ ${fmt(m.times[sunriseIdx])}`;
  el.sunset.textContent = `${fmt(m.times[sunsetIdx])} ☾`;
  render();
}

// ---------- map ----------
const map = L.map("map", { zoomControl: false, attributionControl: true, minZoom: 14, maxZoom: 19 })
  .setView([CENTER.lat, CENTER.lng], 16);
L.control.zoom({ position: "topright" }).addTo(map);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19, className: "base-tiles",
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);
map.createPane("shadows").style.zIndex = 350;
const renderer = L.canvas({ padding: 0.3 });
const markerLayer = L.layerGroup().addTo(map);
let shadowOverlay = null;
let meMarker = null;
const markers = new Map();

function sendOverlay(req) {
  overlayBusy = true;
  el.busy.hidden = false;
  worker.postMessage(req);
}

function requestOverlay() {
  if (!state.meta || !state.day) return;
  if (!state.showShadows) { if (shadowOverlay) shadowOverlay.remove(), shadowOverlay = null; return; }
  const meta = state.meta, b = map.getBounds();
  const toCR = (lat, lng) => [(lng - meta.west) * meta.mPerDegLng / meta.cell, (meta.north - lat) * meta.mPerDegLat / meta.cell];
  const [ca, ra] = toCR(b.getNorth(), b.getWest());
  const [cb, rb] = toCR(b.getSouth(), b.getEast());
  const c0 = Math.max(0, Math.floor(ca)), r0 = Math.max(0, Math.floor(ra));
  const c1 = Math.min(meta.cols, Math.ceil(cb)), r1 = Math.min(meta.rows, Math.ceil(rb));
  if (c1 <= c0 || r1 <= r0) return;
  const stride = Math.max(1, Math.ceil(Math.max(c1 - c0, r1 - r0) / 420));
  const pos = Sun.sunPosition(selectedTime(), CENTER.lat, CENTER.lng);
  const req = { type: "overlay", reqId: ++overlayReqId, c0, r0, c1, r1, stride, altitude: pos.altitude, azimuth: pos.azimuth, trees: state.trees };
  if (overlayBusy) overlayQueued = req; else sendOverlay(req);
}

function drawOverlay({ c0, r0, w, h, stride, mask }) {
  const meta = state.meta;
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(w, h);
  // Shade gets a cool tint, sunlit ground a warm one.
  const shadeRGBA = [40, 52, 96, 80];
  const sunRGBA = [255, 190, 40, 40];
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i] ? shadeRGBA : sunRGBA;
    img.data[i * 4] = c[0]; img.data[i * 4 + 1] = c[1]; img.data[i * 4 + 2] = c[2]; img.data[i * 4 + 3] = c[3];
  }
  ctx.putImageData(img, 0, 0);
  const north = meta.north - (r0 * meta.cell) / meta.mPerDegLat;
  const south = meta.north - ((r0 + h * stride) * meta.cell) / meta.mPerDegLat;
  const west = meta.west + (c0 * meta.cell) / meta.mPerDegLng;
  const east = meta.west + ((c0 + w * stride) * meta.cell) / meta.mPerDegLng;
  const bounds = [[south, west], [north, east]];
  const url = canvas.toDataURL();
  if (shadowOverlay) shadowOverlay.setUrl(url).setBounds(L.latLngBounds(bounds));
  else shadowOverlay = L.imageOverlay(url, bounds, { pane: "shadows", className: "shadow-overlay" }).addTo(map);
}

map.on("moveend", requestOverlay);

// Dim everything outside the area with sun data, and keep panning close to it.
function showCoverage(area) {
  const world = [[-89, -179], [-89, 179], [89, 179], [89, -179]];
  L.polygon([world, area], {
    stroke: false, fillColor: "#5B6170", fillOpacity: 0.28, interactive: false,
  }).addTo(map);
  L.polygon(area, { color: "#8C96A8", weight: 1.5, dashArray: "6 6", fill: false, interactive: false }).addTo(map);
  map.setMaxBounds(L.latLngBounds(area).pad(0.15));
}

// ---------- venue status ----------
function statusOf(vi) {
  const { states, times, sunriseIdx } = state.day;
  const s = states[vi], i = currentIdx(), n = s.length;
  if (s[i] === 2) {
    return i < sunriseIdx
      ? { kind: "night", label: "Before sunrise", sub: `sun rises ${fmt(times[sunriseIdx])}`, rank: 3 }
      : { kind: "night", label: "Sun has set", sub: "", rank: 3 };
  }
  if (s[i] === 1) {
    let j = i;
    while (j < n && s[j] === 1) j++;
    const left = (j - i) * STEP_MIN;
    const sub = j >= n || s[j] === 2 ? `until sunset · ${fmt(times[Math.min(j, n - 1)])}` : `until ${fmt(times[j])}`;
    return { kind: "sun", label: "☀ Sunny", sub, left, rank: 0 };
  }
  let j = i;
  while (j < n && s[j] !== 1) j++;
  if (j < n) return { kind: "shade", label: "Shade", sub: `sun at ${fmt(times[j])}`, wait: (j - i) * STEP_MIN, rank: 1 };
  return { kind: "shade", label: "Shade", sub: "no more sun today", wait: Infinity, rank: 2 };
}

function sunMinutesToday(vi) {
  let n = 0;
  for (const x of state.day.states[vi]) if (x === 1) n++;
  return n * STEP_MIN;
}

// CSS gradient of the venue's sun/shade over daylight hours.
function stripGradient(vi) {
  const { states, sunriseIdx, sunsetIdx } = state.day;
  const s = states[vi];
  const span = sunsetIdx - sunriseIdx + 1;
  const stops = [];
  let runStart = sunriseIdx;
  for (let i = sunriseIdx + 1; i <= sunsetIdx + 1; i++) {
    if (i > sunsetIdx || s[i] !== s[runStart]) {
      const color = s[runStart] === 1 ? "var(--sun)" : "var(--shade-soft)";
      const a = ((runStart - sunriseIdx) / span) * 100, b = ((i - sunriseIdx) / span) * 100;
      stops.push(`${color} ${a.toFixed(2)}% ${b.toFixed(2)}%`);
      runStart = i;
    }
  }
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

function cursorPct() {
  const { sunriseIdx, sunsetIdx } = state.day;
  const p = ((currentIdx() - sunriseIdx + 0.5) / (sunsetIdx - sunriseIdx + 1)) * 100;
  return Math.min(100, Math.max(0, p));
}

function openState(v) {
  if (v._hours === undefined) v._hours = Hours.parse(v.hours);
  return Hours.isOpen(v._hours, selectedTime());
}

// ---------- rendering ----------
function render() {
  if (!state.day) return;
  const t = selectedTime();
  const isNow = state.followNow && sameDay(state.date, new Date());
  el.time.textContent = fmt(t);
  el.now.classList.toggle("is-now", isNow);
  el.slider.value = currentIdx();
  const todayD = startOfDay(new Date());
  const tomorrowD = new Date(todayD.getFullYear(), todayD.getMonth(), todayD.getDate() + 1);
  el.today.setAttribute("aria-pressed", sameDay(state.date, todayD));
  el.tomorrow.setAttribute("aria-pressed", sameDay(state.date, tomorrowD));
  el.dateInput.value = `${state.date.getFullYear()}-${String(state.date.getMonth() + 1).padStart(2, "0")}-${String(state.date.getDate()).padStart(2, "0")}`;

  const pos = Sun.sunPosition(t, CENTER.lat, CENTER.lng);
  const altDeg = pos.altitude / Sun.RAD;
  el.sun.textContent = altDeg > 0
    ? `${isNow ? "Now · " : ""}sun ${Math.round(altDeg)}° high in the ${compass(pos.azimuth)}`
    : "the sun is below the horizon";

  renderWeather(t);

  const rows = [];
  state.venues.forEach((v, vi) => {
    if (!state.kinds.has(v.kind)) return;
    if (state.query && !v.name.toLowerCase().includes(state.query)) return;
    const st = statusOf(vi);
    const open = openState(v);
    if (state.openOnly && open !== true) return;
    rows.push({ v, vi, st, open, dist: state.me ? distanceM(state.me, { lat: v.lat, lng: v.lng }) : null });
  });
  const sunnyCount = rows.filter((r) => r.st.kind === "sun").length;
  const shown = state.sunnyOnly ? rows.filter((r) => r.st.kind === "sun") : rows;

  shown.sort((a, b) => {
    if (state.sort === "name") return a.v.name.localeCompare(b.v.name, "sl");
    if (state.sort === "near" && a.dist != null) {
      if (a.st.kind !== b.st.kind && (a.st.kind === "sun" || b.st.kind === "sun")) return a.st.kind === "sun" ? -1 : 1;
      return a.dist - b.dist;
    }
    if (a.st.rank !== b.st.rank) return a.st.rank - b.st.rank;
    if (a.st.kind === "sun") return b.st.left - a.st.left;
    if (a.st.kind === "shade") return a.st.wait - b.st.wait;
    return a.v.name.localeCompare(b.v.name, "sl");
  });

  el.summary.innerHTML = altDeg > 0
    ? `<span class="num">${sunnyCount}</span> of ${rows.length} terraces in the sun`
    : `${rows.length} places · sun is down`;

  renderNotice(altDeg, t);
  renderList(shown);
  renderMarkers(rows, new Set(shown.map((r) => r.vi)));
  requestOverlay();
}

function renderNotice(altDeg, t) {
  const w = weatherAt(t);
  let msg = "";
  if (altDeg <= 0) {
    const { times, sunriseIdx } = state.day;
    msg = minuteOfDay(t) < minuteOfDay(new Date(times[sunriseIdx]))
      ? `The sun rises at ${fmt(times[sunriseIdx])}. Slide the time to see the day ahead.`
      : "The sun has set. Try tomorrow morning ☕";
  } else if (w && w.cloud >= 75) {
    msg = `☁️ It's forecast to be overcast (${w.cloud}% clouds), so "sunny" here means "would be sunny on a clear day".`;
  } else if (altDeg < 6) {
    msg = "The sun is very low, so even small obstacles block it. Treat results as rough.";
  }
  el.notice.hidden = !msg;
  el.notice.textContent = msg;
}

function renderList(rows) {
  if (!rows.length) {
    el.list.innerHTML = `<li class="empty">${state.sunnyOnly ? "No sunny terraces right now. Try a different time." : "Nothing matches your filters."}</li>`;
    return;
  }
  const cur = cursorPct();
  el.list.innerHTML = rows.map(({ v, vi, st, open, dist }) => {
    const meta = [AMENITY_LABEL[v.amenity] || KIND_LABEL[v.kind]];
    if (open === true) meta.push('<span class="open">Open</span>');
    else if (open === false) meta.push("Closed");
    if (dist != null) meta.push(dist < 1000 ? `${Math.round(dist / 10) * 10} m` : `${(dist / 1000).toFixed(1)} km`);
    else if (v.street) meta.push(esc(v.street));
    const sub = st.kind === "sun" && st.left < 600 ? `${dur(st.left)} left` : st.sub;
    return `<li class="item ${st.kind === "sun" ? "is-sun" : ""} ${state.selected === vi ? "selected" : ""}" data-vi="${vi}">
      <div class="item-name">${KIND_ICON[v.kind]} ${esc(v.name)}</div>
      <div class="item-status"><span class="badge ${st.kind}">${st.label}</span><div class="status-sub">${esc(sub)}</div></div>
      <div class="item-meta">${meta.join(" · ")}</div>
      <div class="strip" style="background:${stripGradient(vi)}"><span class="cursor" style="left:${cur}%"></span></div>
    </li>`;
  }).join("");
}

function renderMarkers(rows, visible) {
  const sun = MAP_SUN, shade = MAP_SHADE, ring = "#ffffff";
  for (const [vi, m] of markers) if (!visible.has(vi)) markerLayer.removeLayer(m);
  for (const r of rows) {
    if (!visible.has(r.vi)) continue;
    let m = markers.get(r.vi);
    if (!m) {
      m = L.circleMarker([r.v.tlat, r.v.tlng], { renderer });
      m.on("click", () => select(r.vi, { fromMap: true }));
      m.bindPopup(() => popupHtml(r.vi), { autoPanPadding: [20, 20] });
      m.bindTooltip(esc(r.v.name), { direction: "top", offset: [0, -6] });
      markers.set(r.vi, m);
    }
    const isSun = r.st.kind === "sun", isSel = state.selected === r.vi;
    m.setStyle({
      radius: isSel ? 10 : isSun ? 8 : 6,
      color: isSel ? MAP_SELECTED : ring, weight: isSel ? 3 : 2,
      fillColor: isSun ? sun : shade, fillOpacity: isSun ? 1 : 0.85,
    });
    if (!markerLayer.hasLayer(m)) markerLayer.addLayer(m);
    if (isSun || isSel) m.bringToFront();
    if (m.isPopupOpen()) m.setPopupContent(popupHtml(r.vi));
  }
}

function popupHtml(vi) {
  const v = state.venues[vi], st = statusOf(vi), { times, sunriseIdx, sunsetIdx } = state.day;
  const total = sunMinutesToday(vi);
  const open = openState(v);
  const links = [`<a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${v.name}, Ljubljana`)}" target="_blank" rel="noopener">Directions</a>`];
  if (v.web) links.push(`<a href="${esc(v.web)}" target="_blank" rel="noopener">Website</a>`);
  return `<div class="pop-name">${KIND_ICON[v.kind]} ${esc(v.name)}</div>
    <div class="pop-meta">${AMENITY_LABEL[v.amenity]}${v.street ? ` · ${esc(v.street)}` : ""}${open === true ? " · Open" : open === false ? " · Closed" : ""}${v.terrace ? " · terrace ✓" : ""}</div>
    <div><span class="badge ${st.kind}">${st.label}</span> <span class="status-sub">${esc(st.sub)}</span></div>
    <div class="pop-strip" style="background:${stripGradient(vi)}"><span class="cursor" style="left:${cursorPct()}%"></span></div>
    <div class="pop-axis"><span>${fmt(times[sunriseIdx])}</span><span>${dur(total)} of sun ${sameDay(state.date, new Date()) ? "today" : "that day"}</span><span>${fmt(times[sunsetIdx])}</span></div>
    ${v.hours ? `<div class="pop-meta" style="margin:8px 0 0">🕑 ${esc(v.hours)}</div>` : ""}
    <div class="pop-links">${links.join("")}</div>`;
}

function select(vi, { fromMap = false } = {}) {
  state.selected = vi;
  const v = state.venues[vi];
  render();
  const m = markers.get(vi);
  if (!fromMap) {
    map.flyTo([v.tlat, v.tlng], Math.max(map.getZoom(), 17), { duration: 0.6 });
    map.once("moveend", () => m && m.openPopup());
  } else {
    m && m.openPopup();
    const li = el.list.querySelector(`[data-vi="${vi}"]`);
    li && li.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

// ---------- weather (Open-Meteo, no key) ----------
async function loadWeather() {
  try {
    const url = "https://api.open-meteo.com/v1/forecast?latitude=46.0511&longitude=14.5051" +
      "&hourly=cloud_cover,temperature_2m&timezone=Europe%2FLjubljana&forecast_days=10";
    const r = await fetch(url);
    if (!r.ok) return;
    const j = await r.json();
    const map = new Map();
    j.hourly.time.forEach((t, i) => map.set(t, { cloud: j.hourly.cloud_cover[i], temp: j.hourly.temperature_2m[i] }));
    state.weather = map;
    render();
  } catch { /* weather is optional */ }
}

function weatherAt(t) {
  if (!state.weather) return null;
  const key = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}T${String(t.getHours()).padStart(2, "0")}:00`;
  return state.weather.get(key) || null;
}

function renderWeather(t) {
  const w = weatherAt(t);
  if (!w) { el.weather.hidden = true; return; }
  const icon = w.cloud < 20 ? "☀️" : w.cloud < 50 ? "🌤️" : w.cloud < 80 ? "⛅" : "☁️";
  el.weather.hidden = false;
  el.weather.innerHTML = `${icon} <b>${Math.round(w.temp)}°</b> · ${w.cloud}% clouds`;
}

// ---------- controls ----------
function setDate(d) {
  state.date = startOfDay(d);
  state.followNow = false;
  requestDay();
}

el.slider.addEventListener("input", () => {
  state.minute = +el.slider.value * STEP_MIN;
  state.followNow = false;
  render();
});
el.now.addEventListener("click", () => {
  const now = new Date();
  const dayChanged = !sameDay(state.date, now);
  state.date = startOfDay(now);
  state.minute = minuteOfDay(now);
  state.followNow = true;
  dayChanged ? requestDay() : render();
});
el.today.addEventListener("click", () => setDate(new Date()));
el.tomorrow.addEventListener("click", () => { const d = new Date(); d.setDate(d.getDate() + 1); setDate(d); });
el.dateInput.addEventListener("change", () => {
  const [y, m, d] = el.dateInput.value.split("-").map(Number);
  if (y) setDate(new Date(y, m - 1, d));
});
document.querySelectorAll(".chip[data-kind]").forEach((b) => b.addEventListener("click", () => {
  const k = b.dataset.kind;
  state.kinds.has(k) ? state.kinds.delete(k) : state.kinds.add(k);
  b.setAttribute("aria-pressed", state.kinds.has(k));
  render();
}));
el.sunny.addEventListener("click", () => { state.sunnyOnly = !state.sunnyOnly; el.sunny.setAttribute("aria-pressed", state.sunnyOnly); render(); });
el.open.addEventListener("click", () => { state.openOnly = !state.openOnly; el.open.setAttribute("aria-pressed", state.openOnly); render(); });
el.shadows.addEventListener("click", () => {
  state.showShadows = !state.showShadows;
  el.shadows.setAttribute("aria-pressed", state.showShadows);
  requestOverlay();
});
el.trees.addEventListener("click", () => {
  state.trees = !state.trees;
  state.treesAuto = false;
  requestDay();
});
el.search.addEventListener("input", () => { state.query = el.search.value.trim().toLowerCase(); render(); });
el.sort.addEventListener("change", () => {
  state.sort = el.sort.value;
  if (state.sort === "near" && !state.me) locate();
  render();
});
el.list.addEventListener("click", (e) => {
  const li = e.target.closest("[data-vi]");
  if (li) select(+li.dataset.vi);
});

function locate() {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition((p) => {
    state.me = { lat: p.coords.latitude, lng: p.coords.longitude };
    const icon = L.divIcon({ className: "", html: '<div class="me-dot"></div>', iconSize: [14, 14] });
    meMarker ? meMarker.setLatLng(state.me) : (meMarker = L.marker(state.me, { icon, interactive: false }).addTo(map));
    render();
  }, () => { el.sort.value = state.sort = "sun"; render(); }, { enableHighAccuracy: true, timeout: 10000 });
}

// Keep "Now" ticking while following the clock.
setInterval(() => {
  if (!state.followNow || !state.day) return;
  const now = new Date();
  if (!sameDay(state.date, now)) { state.date = startOfDay(now); state.minute = minuteOfDay(now); requestDay(); return; }
  if (minuteOfDay(now) !== state.minute) { state.minute = minuteOfDay(now); render(); }
}, 30000);

// ---------- boot ----------
(async function boot() {
  const [meta, venues, dsm, trees] = await Promise.all([
    fetch(`data/meta.json?v=${VERSION}`).then((r) => r.json()),
    fetch(`data/venues.json?v=${VERSION}`).then((r) => r.json()),
    fetch(`data/dsm.bin?v=${VERSION}`).then((r) => r.arrayBuffer()),
    fetch(`data/trees.bin?v=${VERSION}`).then((r) => r.arrayBuffer()),
  ]);
  state.meta = meta;
  state.venues = venues;
  showCoverage(meta.area);
  el.summary.textContent = "Calculating sun for every terrace…";
  worker.postMessage({ type: "init", dsm, trees, meta, venues }, [dsm, trees]);
  loadWeather();
})();
