// Bookmarks (camera, basemap, overlays, clock) and tours that fly through
// them in order. Alt+1..9 restores a bookmark; Space pauses a playing tour.

import { state, ctx, set, emit, patch } from "../core/state.js";
import { LS, reducedMotion } from "../core/util.js";
import { setBasemap } from "../map/map.js";
import { toast } from "../ui/toast.js";

const KEY = "atlas.bookmarks.v1";
let list = LS.get(KEY, []);
const tour = { playing: false, paused: false, i: 0, timer: null };

export const bookmarks = () => list;
export const tourState = () => tour;
const save = () => { LS.set(KEY, list); emit("bookmarks"); };

export function replaceBookmarks(nextList, detail = "vault_sync") {
  if (!Array.isArray(nextList)) return;
  list = nextList;
  LS.set(KEY, list);
  emit("bookmarks", detail);
}

export function addBookmark(name) {
  const m = ctx.map, c = m.getCenter();
  list.push({
    name: name || `View ${list.length + 1}`,
    camera: { center: [c.lng, c.lat], zoom: m.getZoom(), bearing: m.getBearing(), pitch: m.getPitch() },
    basemap: state.basemap, overlays: state.overlays.filter((o) => !o.id.startsWith("vs:")).map((o) => ({ ...o })),
    clock: state.clock.live ? null : state.clock.t, terrain: { ...state.terrain },
  });
  save();
}

export function removeBookmark(i) { list.splice(i, 1); save(); }

export function applyBookmark(i, opts = {}) {
  const b = list[i];
  if (!b) { toast(`There is no bookmark ${i + 1}.`); return false; }
  if (b.basemap && b.basemap !== state.basemap) setBasemap(b.basemap);
  set("overlays", b.overlays.map((o) => ({ ...o })));
  if (b.clock == null) patch("clock", { live: true }); else patch("clock", { live: false, t: b.clock });
  if (b.terrain) import("../map/map.js").then((m) => { if (b.terrain.on !== state.terrain.on) m.setTerrain(b.terrain.on); });
  const dur = opts.duration ?? 4000;
  if (reducedMotion() || !state.settings.smooth) ctx.map.jumpTo(b.camera);
  else ctx.map.flyTo({ ...b.camera, duration: dur, essential: true });
  return true;
}

export function playTour() {
  if (list.length < 1) return;
  tour.playing = true; tour.paused = false; tour.i = 0;
  emit("bookmarks");
  step();
}

function step() {
  if (!tour.playing || tour.paused) return;
  if (tour.i >= list.length) { stopTour(); toast("Tour finished."); return; }
  applyBookmark(tour.i, { duration: 3500 });
  window.__atlasTour = { i: tour.i };
  const next = () => { tour.timer = setTimeout(() => { tour.i++; step(); }, 2500); };
  if (ctx.map.isMoving()) ctx.map.once("moveend", next); else next();
}

export function pauseTour() {
  if (!tour.playing) return false;
  tour.paused = !tour.paused;
  clearTimeout(tour.timer);
  if (tour.paused) { ctx.map.stop(); toast("Tour paused. Space to continue."); }
  else step();
  emit("bookmarks");
  return true;
}

export function stopTour() {
  tour.playing = false; tour.paused = false;
  clearTimeout(tour.timer);
  emit("bookmarks");
}
