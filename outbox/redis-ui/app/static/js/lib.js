// Shared helpers. Every string from the server reaches the page as a text node (h() below), never as HTML.
import { icon } from "./icons.js";

export { icon };

// ---- DOM ---------------------------------------------------------------------------------------------------
// h("a", {class: "x", href: "#", onclick: fn}, "text", child, [more]) -> element. Strings become text nodes;
// null/false children are skipped and arrays are flattened.
export function h(tag, attrs = {}, ...children) {
  const el = tag.startsWith("svg:")
    ? document.createElementNS("http://www.w3.org/2000/svg", tag.slice(4))
    : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "class") el.setAttribute("class", value);
    else if (key === "style" && typeof value === "object") Object.assign(el.style, value);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key in el && !tag.startsWith("svg:") && typeof value !== "string") el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

// replaceChildren() that flattens arrays and skips null (the native one prints "null").
export function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);

export function btn(label, attrs = {}, iconName = null) {
  const { kind = "", size = "", ...rest } = attrs;
  return h("button", { type: "button", class: `btn ${kind} ${size}`.trim(), ...rest },
    iconName && icon(iconName, size === "sm" ? 16 : 18), label && h("span", {}, label));
}

export function iconBtn(name, label, attrs = {}) {
  const { kind = "", ...rest } = attrs;
  return h("button", { type: "button", class: `icon-btn ${kind}`.trim(), "aria-label": label, title: label, ...rest },
    icon(name, 18));
}

// ---- API ---------------------------------------------------------------------------------------------------
export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export async function api(path, options = {}) {
  const { body, ...rest } = options;
  const res = await fetch(path, {
    ...rest,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith("/api/login") && !path.startsWith("/api/setup")) {
    location.href = `/login?next=${encodeURIComponent("/")}${location.hash}`;
    throw new ApiError("Phiên đăng nhập đã hết", 401, data);
  }
  if (!res.ok) throw new ApiError(detailText(data.detail) || `HTTP ${res.status}`, res.status, data);
  return data;
}

// FastAPI validation errors come as a list of {loc, msg}; our own errors as a string.
export function detailText(detail) {
  if (!detail) return "";
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail.map((d) => `${(d.loc || []).filter((x) => x !== "body" && x !== "query").join(".")}: ${d.msg}`).join("; ");
  }
  return JSON.stringify(detail);
}

export function qs(params) {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") out.set(k, v);
  return out.toString();
}

// ---- keys and values (str, or {b64, text} when the bytes are not UTF-8) -----------------------------------
export const isBin = (v) => v != null && typeof v === "object" && "b64" in v;
export const show = (v) => (isBin(v) ? v.text : v ?? "");
export const keyId = (k) => (isBin(k) ? `b64:${k.b64}` : `s:${k}`);
export const keyQuery = (k) => (isBin(k) ? { kb: k.b64 } : { k });

export const KIND_LABEL = {
  string: "STRING", hash: "HASH", list: "LIST", set: "SET", zset: "ZSET", stream: "STREAM", json: "JSON",
  timeseries: "TS", vectorset: "VECTOR", bloom: "BLOOM", cuckoo: "CUCKOO", topk: "TOPK", cms: "CMS",
  tdigest: "TDIGEST", other: "KHÁC",
};
export const KIND_NAME = {
  string: "String", hash: "Hash", list: "List", set: "Set", zset: "Sorted set", stream: "Stream", json: "JSON",
  timeseries: "Time series", vectorset: "Vector set", bloom: "Bloom filter", cuckoo: "Cuckoo filter",
  topk: "Top-K", cms: "Count-min sketch", tdigest: "t-digest", other: "Kiểu khác",
};

export function kindChip(kind, title) {
  const k = KIND_LABEL[kind] ? kind : "other";
  return h("span", { class: `kind k-${k}`, title: title || KIND_NAME[k] }, KIND_LABEL[k]);
}

// ---- formatting --------------------------------------------------------------------------------------------
const NUM = new Intl.NumberFormat("vi-VN");
const DEC = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 });
const DEC2 = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 });

export const fmt = {
  num: (n) => (n == null || n === "" ? "–" : NUM.format(n)),
  dec: (n, digits = 1) => (n == null ? "–" : (digits === 2 ? DEC2 : DEC).format(n)),
  bytes(n) {
    if (n == null) return "–";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    let v = Number(n);
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return `${i ? DEC.format(v) : NUM.format(v)} ${units[i]}`;
  },
  // 93784 s -> "1 ngày 2 giờ"; precise=true keeps minutes and seconds.
  duration(seconds, precise = false) {
    if (seconds == null) return "–";
    let s = Math.max(0, Math.round(seconds));
    const parts = [];
    for (const [unit, size] of [["ngày", 86400], ["giờ", 3600], ["phút", 60], ["giây", 1]]) {
      if (s >= size || (unit === "giây" && !parts.length)) {
        parts.push(`${Math.floor(s / size)} ${unit}`);
        s %= size;
      }
    }
    return parts.slice(0, precise ? 3 : 2).join(" ");
  },
  ttl(ms) {
    if (ms == null || ms === -2) return "–";
    if (ms === -1) return "Không hết hạn";
    return fmt.duration(ms / 1000, true);
  },
  ttlShort(ms) {
    if (ms == null || ms < 0) return "";
    const s = ms / 1000;
    if (s < 60) return `${Math.ceil(s)}s`;
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    return `${Math.round(s / 86400)}d`;
  },
  time: (ms) => new Date(ms).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "medium" }),
  clock: (ms) => new Date(ms).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
  // 81200 (module version) -> "8.12.0"
  modver(v) {
    if (typeof v !== "number") return String(v ?? "");
    return `${Math.floor(v / 10000)}.${Math.floor(v / 100) % 100}.${v % 100}`;
  },
};

// ---- small pieces ------------------------------------------------------------------------------------------
export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function toast(text, kind = "ok") {
  let box = $("#toasts");
  if (!box) { box = h("div", { id: "toasts", class: "toasts", role: "status", "aria-live": "polite" }); document.body.append(box); }
  const item = h("div", { class: `toast ${kind}` },
    h("span", { class: "toast-ic" }, icon(kind === "error" ? "alert" : kind === "info" ? "info" : "check", 18)),
    h("span", {}, text));
  box.append(item);
  setTimeout(() => item.classList.add("out"), kind === "error" ? 6500 : 3500);
  setTimeout(() => item.remove(), kind === "error" ? 7000 : 4000);
}

export async function copyText(value, what = "Đã chép") {
  try {
    await navigator.clipboard.writeText(value);
    copied(value, what);
  } catch {
    // Clipboard API needs HTTPS (or localhost): fall back to a hidden textarea.
    const ta = h("textarea", { style: { position: "fixed", opacity: "0" } }, value);
    document.body.append(ta);
    ta.select();
    try {
      if (!document.execCommand("copy")) throw new Error();
      copied(value, what);
    } catch { toast("Trình duyệt không cho chép", "error"); }
    ta.remove();
  }
}

// Copy text that is still loading (a fetch started by the click). ClipboardItem takes the promise during the click,
// which browsers that want a user gesture (Safari) accept; without it (plain HTTP has no Clipboard API) the text is
// fetched first and copied through copyText.
export async function copyLater(load, what = "Đã chép") {
  const pending = load();
  pending.catch(() => {});
  if (window.ClipboardItem && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": pending.then((t) => new Blob([t], { type: "text/plain" })) })]);
      copied(await pending, what);
      return;
    } catch { /* the fetch failed (said below) or the browser refused: try the other way */ }
  }
  let value;
  try { value = await pending; } catch (e) { toast(e.message, "error"); return; }
  await copyText(value, what);
}

function copied(value, what) {
  // Most apps end a pasted text at its first NUL byte: say so rather than let the paste look complete.
  if (value.includes("\0")) toast(`${what}. Giá trị có ký tự NUL (\\0): nhiều ứng dụng cắt chuỗi tại đó khi dán`, "info");
  else toast(what);
}

// GET a URL as text (a whole string value): errors come as {detail} like api().
export async function fetchText(path) {
  const res = await fetch(path, { credentials: "same-origin" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(detailText(data.detail) || `HTTP ${res.status}`, res.status, data);
  }
  return res.text();
}

// Hover tooltip shared by the charts: one floating box that follows the pointer.
export const tip = {
  el: null,
  show(lines, x, y) {
    if (!this.el) { this.el = h("div", { class: "tip", role: "tooltip" }); document.body.append(this.el); }
    fill(this.el, lines.map((l, i) => h(i ? "div" : "strong", {}, l)));
    this.el.hidden = false;
    const r = this.el.getBoundingClientRect();
    const left = Math.min(x + 14, window.innerWidth - r.width - 8);
    const top = y + 16 + r.height > window.innerHeight ? y - r.height - 10 : y + 16;
    this.el.style.transform = `translate(${Math.max(8, left)}px, ${Math.max(8, top)}px)`;
  },
  hide() { if (this.el) this.el.hidden = true; },
};

// ---- dialogs -----------------------------------------------------------------------------------------------
// modal({title, body, actions, wide}) -> {el, close}. actions: [{label, kind, onclick(close) -> bool|Promise}]
// An action returning false keeps the dialog open (validation failed); errors are shown inside the dialog.
export function modal({ title, subtitle, body, actions = [], wide = false, onclose }) {
  const err = h("div", { class: "dialog-error", role: "alert", hidden: true });
  const dlg = h("dialog", { class: `dialog ${wide ? "wide" : ""}` });
  const close = () => { dlg.close(); };
  dlg.addEventListener("close", () => { dlg.remove(); onclose?.(); });
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });
  const buttons = actions.map((a) => {
    const b = btn(a.label, { kind: a.kind || "" }, a.icon);
    b.addEventListener("click", async () => {
      err.hidden = true;
      b.disabled = true;
      try {
        const keep = await a.onclick?.(close, b);
        if (keep !== false) close();
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
      } finally {
        b.disabled = false;
      }
    });
    return b;
  });
  fill(dlg,
    h("header", { class: "dialog-head" },
      h("div", {}, h("h2", {}, title), subtitle && h("p", { class: "muted" }, subtitle)),
      iconBtn("x", "Đóng", { onclick: close, kind: "plain" })),
    h("div", { class: "dialog-body" }, body, err),
    actions.length ? h("footer", { class: "dialog-foot" }, h("span", { class: "grow" }), buttons) : null);
  document.body.append(dlg);
  dlg.showModal();
  dlg.showError = (msg) => { err.textContent = msg; err.hidden = !msg; };
  return { el: dlg, close, buttons, showError: dlg.showError };
}

// confirmDialog({title, message, confirm: "Xoá", danger: true}) -> Promise<boolean>
export function confirmDialog({ title, message, confirm = "Đồng ý", danger = false, details }) {
  return new Promise((resolve) => {
    let ok = false;
    modal({
      title,
      body: h("div", { class: "confirm-body" },
        danger && h("span", { class: "confirm-ic" }, icon("alert", 22)),
        h("div", {}, typeof message === "string" ? h("p", {}, message) : message, details)),
      actions: [
        { label: "Huỷ" },
        { label: confirm, kind: danger ? "danger" : "primary", onclick: () => { ok = true; } },
      ],
      onclose: () => resolve(ok),
    });
  });
}

// A labelled form field: field("Tên", input, "gợi ý")
export function field(label, control, hint, attrs = {}) {
  return h("label", { class: `field ${attrs.class || ""}`.trim() },
    h("span", { class: "field-label" }, label),
    control,
    hint && h("span", { class: "field-hint" }, hint));
}

export function toggle(label, checked, hint) {
  const input = h("input", { type: "checkbox", class: "switch-input", checked });
  const row = h("label", { class: "toggle" },
    input, h("span", { class: "switch", "aria-hidden": "true" }),
    h("span", { class: "toggle-text" }, h("strong", {}, label), hint && h("small", {}, hint)));
  row.input = input;
  return row;
}

// Segmented control: seg([{value, label, icon}], value, onchange)
export function seg(options, value, onchange, label = "") {
  const wrap = h("div", { class: "seg", role: "radiogroup", "aria-label": label });
  const draw = (v) => {
    for (const b of wrap.children) b.setAttribute("aria-checked", String(b.dataset.value === v));
  };
  for (const o of options) {
    wrap.append(h("button", {
      type: "button", role: "radio", dataset: { value: o.value }, title: o.title || o.label,
      onclick: () => { draw(o.value); onchange(o.value); },
    }, o.icon && icon(o.icon, 15), o.label && h("span", {}, o.label)));
  }
  draw(value);
  wrap.set = draw;
  return wrap;
}

export function emptyState(iconName, title, text, ...actions) {
  return h("div", { class: "empty" },
    h("span", { class: "empty-ic" }, icon(iconName, 28)),
    h("h3", {}, title),
    text && h("p", {}, text),
    actions.length ? h("div", { class: "empty-actions" }, actions) : null);
}

export function spinner(label = "Đang tải…") {
  return h("div", { class: "loading", role: "status" }, h("span", { class: "spin" }), h("span", {}, label));
}

// Remember small per-browser preferences; private mode or blocked storage just forgets them.
export const prefs = {
  get(name, fallback = null) {
    try { const v = localStorage.getItem(`ru-${name}`); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(name, value) {
    try { localStorage.setItem(`ru-${name}`, JSON.stringify(value)); } catch { /* ignore */ }
  },
};
