// Live weather layers: radar precipitation and GOES satellite cloud imagery.
// These are observed products (radar reflectivity + satellite cloud tops), not a
// volumetric cloud model; they are the most accurate "as detected" view Atlas can
// stream without a 3D weather volume.

import { state, ctx } from "../core/state.js";
import { el } from "../core/util.js";
import { openRight, closeRight, rightKey } from "./panels.js";
import { addOverlay, overlay, toggleOverlay, setOpacity, removeOverlay } from "../map/layers.js";
import { raster } from "../core/catalog.js";
import { toast } from "./toast.js";
import { WebGPU } from "../core/webgpu.js";
import { toggleClouds, cloudsEnabled } from "../core/webgpu-clouds.js";

const LAYERS = [
  { id: "radar", name: "Radar precipitation", sub: "RainViewer / NWS reflectivity" },
  { id: "goes-east-geocolor", name: "GOES-East GeoColor", sub: "Satellite clouds, day/night" },
  { id: "goes-east-infrared", name: "GOES-East infrared", sub: "Cloud-top temperature" },
  { id: "poi:noaa.alerts", name: "NWS alerts", sub: "Warnings and watches" },
];

let body = null;

function render() {
  if (!body) return;
  body.innerHTML = "";
  body.append(el("p.muted", "Live observed weather: radar precipitation and GOES satellite cloud imagery. These are detection products, not a volumetric cloud simulation."));
  for (const L of LAYERS) {
    if (!raster(L.id) && !L.id.startsWith("poi:")) continue;
    const on = !!overlay(L.id) && overlay(L.id).visible !== false;
    const op = overlay(L.id)?.opacity ?? (L.id.startsWith("poi:") ? 1 : 0.85);
    const row = el("div", { style: { padding: "8px 0", borderBottom: "1px solid var(--line)" } },
      el("label.row", el("input", { type: "checkbox", checked: on, onchange: (e) => {
        if (e.target.checked) addOverlay(L.id, { opacity: op });
        else toggleOverlay(L.id, false);
        render();
      } }), el("strong", L.name), el("small.muted", ` ${L.sub}`)),
      el("label.row", el("span", { style: { width: "70px", fontSize: "11px" } }, "Opacity"),
        el("input", { type: "range", min: 0, max: 1, step: 0.05, value: op, style: { flex: 1 }, oninput: (e) => {
          if (!overlay(L.id)) addOverlay(L.id, { opacity: +e.target.value });
          else setOpacity(L.id, +e.target.value);
        } })),
    );
    body.append(row);
  }
  body.append(el("div.actions",
    el("button.primary", { type: "button", onclick: () => {
      for (const L of LAYERS) if (raster(L.id)) addOverlay(L.id);
      toast("Radar and satellite layers enabled.");
      render();
    } }, "Enable live weather"),
    el("button", { type: "button", onclick: () => {
      for (const L of LAYERS) if (overlay(L.id)) removeOverlay(L.id);
      render();
    } }, "Clear weather layers"),
  ));
  body.append(el("p", el("small", "Use the timeline at the bottom to step radar frames. GOES layers update from the satellite feed; radar is the actual observed precipitation field.")));
  body.append(el("div.tool-card",
    el("h4", "WebGPU cloud shadows"),
    el("p", { style: { margin: "0 0 6px" } }, el("small.muted", "Compute-generated cloud field, drifting with the map and lit by the current sun. This runs on WebGPU; the map stays on MapLibre/WebGL2.")),
    el("label.row", el("input", { type: "checkbox", checked: cloudsEnabled(), disabled: !WebGPU.supported, onchange: async (e) => {
      const on = await toggleClouds(ctx.map);
      if (!WebGPU.supported) toast("WebGPU unavailable: " + (WebGPU.error || "no adapter"));
      else toast(on ? "WebGPU cloud shadows enabled." : "WebGPU cloud shadows disabled.");
      if (e.target.checked !== on) e.target.checked = on;
    } }), "Enable WebGPU cloud shadows"),
    !WebGPU.supported ? el("p", { style: { margin: "4px 0 0" } }, el("small.err", WebGPU.error || "WebGPU is unavailable in this browser.")) : null,
  ));
}

export function open() {
  body = openRight({ key: "weather", title: "Live weather — radar & clouds", snap: "half", render: () => {}, onClose: (r) => { if (r !== "replaced") body = null; } });
  render();
}
