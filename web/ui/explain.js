// "How this works" sheets from /api/sci/explain/{id}: plain explanation,
// equations, sources and measured accuracy. Any element with data-explain
// opens one.

import { sci } from "../core/api.js";
import { el, esc } from "../core/util.js";
import { openRight, currentRight, setRightTitle } from "./panels.js";

const cache = new Map();

export function explainBtn(id, label = "How this works") {
  return el("button.explain-btn", { type: "button", "data-explain": id, title: "How this works: the model, its equations and accuracy" }, label);
}

export async function getExplain(id) {
  if (!cache.has(id)) cache.set(id, sci(`explain/${encodeURIComponent(id)}`).catch((e) => { cache.delete(id); throw e; }));
  return cache.get(id);
}

export async function openExplain(id) {
  const prev = currentRight();
  const back = prev && prev.key !== "explain:" + id ? prev : null;
  const body = openRight({ key: "explain:" + id, title: "How this works", snap: "half", render: (b) => b.append(el("p.empty", "Loading the explanation...")) });
  try {
    const x = await getExplain(id);
    body.innerHTML = "";
    const wrap = el("div.explain", { "data-explain-id": id });
    if (back) wrap.append(el("button.link", { type: "button", onclick: () => openRight(back) }, "Back to " + (back.title || "previous")));
    setRightTitle(x.title);
    wrap.append(el("p.plain", x.plain));
    if (x.equations?.length) {
      wrap.append(el("h3", "Equations"));
      wrap.append(el("pre", x.equations.join("\n")));
    }
    wrap.append(el("h3", "Accuracy"), el("p.accuracy", x.accuracy || "Not stated."));
    if (x.validation) wrap.append(el("h3", "How it was checked"), el("p", x.validation));
    if (x.sources?.length) {
      wrap.append(el("h3", "Sources"));
      const ul = el("ul");
      for (const s of x.sources) ul.append(el("li", s));
      wrap.append(ul);
    }
    if (x.code) wrap.append(el("p", el("small", "Code: ", el("span.mono", x.code))));
    body.append(wrap);
  } catch (e) {
    body.innerHTML = `<p class="err">${esc(e.message)}</p>`;
  }
}

export function install() {
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-explain]");
    if (!b) return;
    e.preventDefault();
    openExplain(b.dataset.explain);
  });
}
