// Settings: units, coordinate format, elevation datum, UI theme (light, dark,
// auto or a SpectraNode skin that also picks the matching skin-* map style),
// fly-to speed and smooth animation, Passkey device linking with cryptographic
// IP binding, and the key field with a whoami readout.

import { state, ctx, on, setSetting, set } from "../core/state.js";
import { getKey, setKey, whoami } from "../core/api.js";
import {
  defaultDeviceName,
  passkeySupported,
  passkeyStatus,
  registerPasskey,
  loginPasskey,
  bindCurrentIP,
  unbindIP,
  createPairCode,
  redeemPairCode,
  deletePasskey,
} from "../core/passkey.js";
import { el } from "../core/util.js";
import { FORMATS, FORMAT_NAMES } from "../core/coords.js";
import { openLeft } from "./panels.js";
import { SKINS } from "./theme.js";
import { setBasemap } from "../map/map.js";
import { banner, toast } from "./toast.js";

let root;

function sel(label, key, opts, onchange) {
  const s = el("select", { "data-setting": key, onchange: (e) => { setSetting(key, e.target.value); onchange?.(e.target.value); } },
    ...opts.map(([v, t]) => el("option", { value: v, selected: String(state.settings[key]) === String(v) }, t)));
  return el("label.stack", label, s);
}

function render(node) {
  root = node;
  draw();
}

function draw() {
  if (!root) return;
  root.innerHTML = "";
  const acct = state.account;
  const isReg = Boolean(acct?.authenticated && acct?.user);
  root.append(
    el("div.acct-box", { style: { marginBottom: "10px" } },
      el("div.acct-row-between",
        el("strong", isReg ? `Signed in: ${acct.user.username}` : "Guest Mode (Local Storage Only)"),
        el("span.pill", isReg ? "ML-KEM-1024 Vault" : "Unregistered"),
      ),
      el("p.muted", { style: { fontSize: "11.5px", margin: "4px 0 6px" } },
        isReg
          ? "Your places, bookmarks, and settings sync to your server-side post-quantum encrypted vault."
          : "Unregistered users store all personal data in local encrypted browser storage only.",
      ),
      el("div.actions", { style: { margin: 0 } },
        el("button.primary.small", { type: "button", onclick: () => openLeft("account") }, isReg ? "Manage Account & Sync" : "Open Account / Sign In"),
      ),
    ),
  );
  root.append(
    sel("Units", "units", [["imperial", "Imperial (ft, mi)"], ["metric", "Metric (m, km)"], ["nautical", "Nautical (nmi, kn)"]]),
    sel("Coordinate format", "coordFormat", FORMATS.map((f) => [f, FORMAT_NAMES[f]])),
    sel("Elevation datum", "datum", [["orthometric", "Above sea level (orthometric, NAVD88)"], ["ellipsoidal", "Above the WGS84 ellipsoid (GPS height)"]]),
    sel("Theme", "theme", [["auto", "Follow the system"], ["light", "Light"], ["dark", "Dark"], ...Object.keys(SKINS).map((k) => ["skin-" + k, "Console skin: " + k])], (v) => {
      if (v.startsWith("skin-") && ctx.catalog.themes.some((t) => t.id === v)) setBasemap("style:" + v);
    }),
    el("label.stack", "Fly-to speed", el("input", { type: "range", min: 0.4, max: 3, step: 0.1, value: state.settings.flySpeed, "data-setting": "flySpeed", oninput: (e) => setSetting("flySpeed", +e.target.value) })),
    el("label.row", el("input", { type: "checkbox", checked: state.settings.smooth, "data-setting": "smooth", onchange: (e) => setSetting("smooth", e.target.checked) }), "Smooth camera animation (off jumps straight there)"),
    el("label.row", el("input", { type: "checkbox", checked: state.settings.utc, "data-setting": "utc", onchange: (e) => setSetting("utc", e.target.checked) }), "Show times in UTC"),
    el("h3", "Map interface"),
    el("label.row", el("input", { type: "checkbox", checked: state.settings.autoHideChrome !== false, "data-setting": "autoHideChrome", onchange: (e) => setSetting("autoHideChrome", e.target.checked) }), "Auto-hide map controls when idle"),
    el("p", el("small", "Categories slide away while the map is moving, while a panel is open, or while you search. After you move the map, idle controls fade out like Google Earth; move the pointer or press a key to bring them back. Press \\ to hide or show the whole interface at any time.")),
  );

  // Passkey & Cryptographic IP Binding
  const pkBox = el("div.passkey-box");
  root.append(el("h3", "Device linking & Passkey"), pkBox);
  const ipReadout = el("p.ip-status", el("small", "Checking device and IP binding..."));
  const devNameInput = el("input", {
    type: "text",
    value: defaultDeviceName(),
    placeholder: "e.g. Mac Chrome or iPhone",
    "aria-label": "Passkey device name",
    style: { width: "100%" },
  });
  const pairInput = el("input", {
    type: "text",
    inputmode: "numeric",
    placeholder: "6-digit pairing code (optional)",
    "aria-label": "6-digit pairing code",
    style: { width: "100%" },
  });
  const pairOut = el("div.pair-code-out");
  const pkList = el("div.passkey-list");
  const ipActions = el("div.actions");

  pkBox.append(
    el("p", el("small", "Link this browser or phone with a Passkey (Touch ID, Face ID, or Chrome passkey). Linking issues a full-access device key and cryptographically signs your IP address (HMAC-SHA256) so your device stays authenticated automatically.")),
    ipReadout,
    el("label.stack", "Device label", devNameInput),
    el("div.actions",
      el("button.primary", {
        type: "button",
        "data-act": "passkey-register",
        disabled: !passkeySupported(),
        onclick: async () => {
          try {
            const res = await registerPasskey(devNameInput.value, pairInput.value);
            banner("key", null);
            set("whoami", await whoami(true));
            toast(`Linked ${res.passkey?.name || "device"} and bound IP ${res.ip_grant?.ip || ""}.`);
            draw();
          } catch (e) {
            toast(e.message || "Passkey linking did not complete.", { danger: true });
          }
        },
      }, "Link with Passkey"),
      el("button", {
        type: "button",
        "data-act": "passkey-login",
        disabled: !passkeySupported(),
        onclick: async () => {
          try {
            const res = await loginPasskey();
            banner("key", null);
            set("whoami", await whoami(true));
            toast(`Signed in with Passkey (${res.passkey?.name || "linked"}) and bound IP ${res.ip_grant?.ip || ""}.`);
            draw();
          } catch (e) {
            toast(e.message || "Passkey sign-in failed.", { danger: true });
          }
        },
      }, "Sign in with Passkey"),
    ),
    ipActions,
    el("label.stack", "Phone or cross-browser pairing code", pairInput),
    el("div.actions",
      el("button", {
        type: "button",
        "data-act": "passkey-pair-code",
        onclick: async () => {
          try {
            const r = await createPairCode();
            pairOut.innerHTML = "";
            pairOut.append(el("p", el("small", `Pairing code: `), el("b", r.code), el("small", " (valid 5 minutes — enter this on your phone and tap Link with code or Link with Passkey).")));
          } catch (e) {
            toast(e.message || "Could not create pairing code.", { danger: true });
          }
        },
      }, "Generate 6-digit code"),
      el("button", {
        type: "button",
        "data-act": "passkey-pair-redeem",
        onclick: async () => {
          const code = pairInput.value.trim();
          if (!code) { toast("Enter the 6-digit pairing code first."); return; }
          try {
            const res = await redeemPairCode(code, devNameInput.value);
            banner("key", null);
            set("whoami", await whoami(true));
            toast(`Paired ${res.passkey?.name || "device"} and bound IP ${res.ip_grant?.ip || ""}.`);
            draw();
          } catch (e) {
            toast(e.message || "Pairing code was not accepted.", { danger: true });
          }
        },
      }, "Link with code"),
    ),
    pairOut,
    pkList,
  );

  // Manual API key section (kept intact for power users and automated scripts)
  const box = el("div");
  root.append(el("h3", "Atlas key"), box);
  const readout = el("p.who", el("small", "Checking..."));
  const input = el("input", { type: "password", placeholder: "atk_...", autocomplete: "off", "aria-label": "Atlas key", value: getKey() ? "••••••••" : "", style: { width: "100%" } });
  box.append(
    el("p", el("small", "Reading maps needs no key on the home network. A key is only needed to save My Places to the server or to download areas for offline use. It is kept in a cookie on this device and never put in a link.")),
    input,
    el("div.actions",
      el("button.primary", { type: "button", onclick: async () => {
        const v = input.value.trim();
        if (!v || v.startsWith("•")) return;
        setKey(v);
        const w = await whoami(true);
        if (w.error) { setKey(""); banner("key", "That key was not accepted. Reading still works without one.", { danger: true }); }
        else { banner("key", null); toast(`Key accepted: ${w.name}.`); }
        set("whoami", w);
        draw();
      } }, "Use this key"),
      el("button", { type: "button", onclick: async () => { setKey(""); set("whoami", await whoami(true)); draw(); toast("Key removed."); } }, "Remove key")),
    readout,
  );

  whoami().then((w) => {
    readout.innerHTML = "";
    readout.append(el("small", w.error ? `Not signed in: ${w.error}` : `Signed in as ${w.name}. Allowed: ${w.scopes.join(", ") || "nothing"}.`));
  });

  passkeyStatus().then((st) => {
    ipReadout.innerHTML = "";
    ipActions.innerHTML = "";
    pkList.innerHTML = "";
    const g = st.ip_grant;
    if (g && g.verified) {
      ipReadout.append(
        el("small", `IP ${g.ip} is cryptographically bound to ${g.passkey_name || g.cred_id} (HMAC-SHA256 sig ${g.sig_prefix}…, valid until ${new Date(g.expires).toLocaleDateString()}).`)
      );
      ipActions.append(
        el("button", {
          type: "button",
          "data-act": "passkey-bind-ip",
          onclick: async () => {
            try {
              const r = await bindCurrentIP();
              toast(`Re-signed IP ${r.ip_grant?.ip || st.client_ip} (sig ${r.ip_grant?.sig_prefix}…).`);
              draw();
            } catch (e) { toast(e.message, { danger: true }); }
          },
        }, "Re-sign current IP"),
        el("button", {
          type: "button",
          "data-act": "passkey-unbind-ip",
          onclick: async () => {
            try {
              await unbindIP();
              set("whoami", await whoami(true));
              toast("Removed cryptographic IP binding for this IP.");
              draw();
            } catch (e) { toast(e.message, { danger: true }); }
          },
        }, "Unbind IP"),
      );
    } else {
      ipReadout.append(
        el("small", `Current IP: ${st.client_ip || "unknown"} (not cryptographically bound yet).`)
      );
      if (getKey() && st.has_passkeys) {
        ipActions.append(
          el("button", {
            type: "button",
            "data-act": "passkey-bind-ip",
            onclick: async () => {
              try {
                const r = await bindCurrentIP();
                toast(`Cryptographically bound IP ${r.ip_grant?.ip || st.client_ip}.`);
                draw();
              } catch (e) { toast(e.message, { danger: true }); }
            },
          }, "Bind current IP"),
        );
      }
    }
    if (Array.isArray(st.passkeys) && st.passkeys.length) {
      const ul = el("ul.list");
      for (const pk of st.passkeys) {
        const ips = pk.bound_ips?.length ? `Bound IPs: ${pk.bound_ips.join(", ")}` : pk.last_ip ? `Last IP: ${pk.last_ip}` : "No bound IP";
        ul.append(
          el("li.row", { style: { justifyContent: "space-between", alignItems: "center", gap: "8px", padding: "4px 0" } },
            el("span", el("b", pk.name), el("br"), el("small", ips)),
            el("button", {
              type: "button",
              "aria-label": `Unlink ${pk.name}`,
              onclick: async () => {
                try {
                  await deletePasskey(pk.id);
                  set("whoami", await whoami(true));
                  toast(`Unlinked ${pk.name}.`);
                  draw();
                } catch (e) { toast(e.message, { danger: true }); }
              },
            }, "Unlink"),
          )
        );
      }
      pkList.append(el("p", el("small", "Linked devices:")), ul);
    }
  }).catch(() => {
    ipReadout.innerHTML = "";
    ipReadout.append(el("small", "Passkey status unavailable."));
  });
}

export function install(registerPane) {
  registerPane({ id: "settings", label: "Settings", icon: "settings", render, onShow: draw });
  on("settings", () => {
    // reflect changes made elsewhere (status bar clicks)
    if (!root) return;
    for (const s of root.querySelectorAll("select[data-setting]")) s.value = state.settings[s.dataset.setting];
  });
}
