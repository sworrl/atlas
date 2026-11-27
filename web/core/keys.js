// Shortcut registry. Every shortcut lives here; the "?" overlay is generated
// from it. Shortcuts are ignored while a text field has focus (Esc excepted).

const registry = [];
const GROUPS = ["Navigation", "Panels", "Tools", "Time", "Places"];

const CODE_KEYS = {
  Comma: ",", Period: ".", Slash: "/", Backslash: "\\", BracketLeft: "[", BracketRight: "]", Minus: "-", Equal: "=",
  Semicolon: ";", Quote: "'", Backquote: "`", Space: "Space", NumpadAdd: "+", NumpadSubtract: "-",
};

export function comboOf(e) {
  let k;
  if (/^Key[A-Z]$/.test(e.code)) k = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) k = e.code.slice(5);
  else if (CODE_KEYS[e.code]) k = CODE_KEYS[e.code];
  else k = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push("Mod");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey && k !== "+") mods.push("Shift");
  return [...mods, k].join("+");
}

const PRETTY = { "Shift+/": "?", "Shift+=": "+", "=": "+", Mod: navigator.platform?.startsWith("Mac") ? "Cmd" : "Ctrl", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right" };
export function pretty(combo) {
  if (PRETTY[combo]) return PRETTY[combo];
  return combo.split("+").map((p) => PRETTY[p] || (p.length === 1 ? p.toUpperCase() : p)).join("+");
}

// bind(["Shift+G"], "Navigation", "Globe or flat map", fn, {when, allowInInput, repeat})
export function bind(combos, group, label, fn, opts = {}) {
  const entry = { combos: [].concat(combos), group, label, fn, ...opts };
  registry.push(entry);
  return entry;
}

export const entries = () => registry.filter((e) => !e.hidden);
export const effective = () => entries().filter((e) => !e.when || safe(e.when));
export const shortcutFor = (label) => {
  const e = registry.find((x) => x.label === label);
  return e ? pretty(e.combos[0]) : "";
};
export const titleWith = (text, label) => {
  const s = shortcutFor(label);
  return s ? `${text} (${s})` : text;
};

function safe(f) { try { return !!f(); } catch { return false; } }

function isTyping(t) {
  if (!t) return false;
  const tag = t.tagName;
  if (t.isContentEditable) return true;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") return !["checkbox", "radio", "range", "button", "submit", "color"].includes(t.type);
  return false;
}

export function install() {
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const combo = comboOf(e);
    const typing = isTyping(e.target);
    for (const r of registry) {
      if (!r.combos.includes(combo)) continue;
      if (typing && !r.allowInInput && combo !== "Escape") continue;
      if (typing && combo === "Escape" && !r.allowInInput && e.target.closest("#searchbox")) continue;
      if (e.repeat && !r.repeat) { e.preventDefault(); return; }
      if (r.when && !safe(r.when)) continue;
      const res = r.fn(e);
      if (res !== false) { e.preventDefault(); e.stopPropagation(); return; }
    }
  }, true);
}

export function overlayGroups() {
  const out = {};
  for (const g of GROUPS) out[g] = [];
  for (const e of entries()) (out[e.group] ||= []).push({ keys: e.combos.map(pretty), label: e.label, active: !e.when || safe(e.when) });
  return out;
}
