// Plain-language toasts, "once" toasts that do not repeat on every move, and
// banners (one per id: the key banner, alert banner).

import { $, el } from "../core/util.js";

const shown = new Map(); // once-key -> time

export function toast(msg, opts = {}) {
  const host = $("#toasts");
  const t = el("div.toast", { role: "status" }, el("span", msg));
  if (opts.action) t.append(el("button", { type: "button", onclick: () => { opts.action.fn(); t.remove(); } }, opts.action.label));
  host.append(t);
  while (host.children.length > 3) host.firstChild.remove();
  setTimeout(() => t.remove(), opts.ms || 4200);
  return t;
}

// Shows at most once per `key` within `windowMs` (default: the session).
export function toastOnce(key, msg, opts = {}) {
  const last = shown.get(key);
  if (last && (!opts.windowMs || Date.now() - last < opts.windowMs)) return null;
  shown.set(key, Date.now());
  return toast(msg, opts);
}
export const resetOnce = (key) => shown.delete(key);

export function banner(id, msg, opts = {}) {
  const host = $("#banners");
  let b = host.querySelector(`[data-id="${id}"]`);
  if (!msg) { b?.remove(); return null; }
  if (!b) {
    b = el("div.banner", { "data-id": id, role: "alert" });
    host.append(b);
  }
  b.className = "banner" + (opts.danger ? " danger" : "");
  b.innerHTML = "";
  b.append(el("span.t", msg));
  if (opts.action) b.append(el("button.btn", { type: "button", onclick: opts.action.fn }, opts.action.label));
  b.append(el("button.ib", { type: "button", "aria-label": "Dismiss", title: "Dismiss", html: `<svg class="i"><use href="#i-close"/></svg>`, onclick: () => { b.remove(); opts.onDismiss?.(); } }));
  return b;
}
