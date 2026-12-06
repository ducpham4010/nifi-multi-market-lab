// Shared helpers. Every string reaches the page as a text node (h() below), never as HTML: a saved name or note
// cannot inject markup or script.
import { icon } from "./icons.js";

export { icon };

// ---- DOM ---------------------------------------------------------------------------------------------------
// h("a", {class: "x", onclick: fn}, "text", child, [more]) -> element. Strings become text nodes; null/false
// children are skipped and arrays flattened. style takes an object only (CSP forbids style="" strings).
export function h(tag, attrs = {}, ...children) {
  const svg = tag.startsWith("svg:");
  const el = svg ? document.createElementNS("http://www.w3.org/2000/svg", tag.slice(4)) : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "class") el.setAttribute("class", value);
    else if (key === "style") Object.assign(el.style, value);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (!svg && key in el && typeof value !== "string") el[key] = value;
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
  const { kind = "", size = 18, ...rest } = attrs;
  return h("button", { type: "button", class: `icon-btn ${kind}`.trim(), "aria-label": label, title: label, ...rest },
    icon(name, size));
}

// ---- API ---------------------------------------------------------------------------------------------------
export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// hooks.unauthorized(): the session ended on the server (idle, password changed elsewhere): the page locks.
export const hooks = { unauthorized: null };

export async function api(path, { method = "GET", body, keepalive = false } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      keepalive,
    });
  } catch {
    throw new ApiError("Không kết nối được máy chủ", 0, {});
  }
  const text = res.status === 204 ? "" : await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  if (res.status === 401 && !path.startsWith("/api/login") && hooks.unauthorized) hooks.unauthorized();
  if (!res.ok) throw new ApiError(detailText(data.detail) || `Lỗi máy chủ (HTTP ${res.status})`, res.status, data);
  return data;
}

export function detailText(detail) {
  if (!detail) return "";
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => d.msg).join("; ");
  return JSON.stringify(detail);
}

// ---- text --------------------------------------------------------------------------------------------------
// "Máy chủ Đà Nẵng" -> "may chu da nang": search ignores accents and case.
export const fold = (s) => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d")
  .replace(/Đ/g, "D").toLowerCase();

const COLL = new Intl.Collator("vi", { sensitivity: "base", numeric: true });
export const byText = (a, b) => COLL.compare(a, b);

export function hostOf(url) {
  try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`).host.replace(/^www\./, ""); } catch { return ""; }
}

// Only http(s) links may be opened: a saved "javascript:" URL must never run.
export function safeHref(url) {
  const u = (url || "").trim();
  if (!u) return null;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `https://${u}`);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch { return null; }
}

const DATE = new Intl.DateTimeFormat("vi-VN", { dateStyle: "medium" });
const DATETIME = new Intl.DateTimeFormat("vi-VN", { dateStyle: "short", timeStyle: "short" });
const REL = new Intl.RelativeTimeFormat("vi", { numeric: "auto" });

export const fmt = {
  date: (ms) => (ms ? DATE.format(new Date(ms)) : "–"),
  datetime: (ms) => (ms ? DATETIME.format(new Date(ms)) : "–"),
  ago(ms) {
    if (!ms) return "–";
    const s = (ms - Date.now()) / 1000;
    for (const [unit, size] of [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]]) {
      if (Math.abs(s) >= size) return REL.format(Math.round(s / size), unit);
    }
    return "vừa xong";
  },
  count: (n) => new Intl.NumberFormat("vi-VN").format(n),
};

// ---- feedback ----------------------------------------------------------------------------------------------
export function toast(text, kind = "ok") {
  let box = $("#toasts");
  if (!box) {
    box = h("div", { id: "toasts", class: "toasts", role: "status", "aria-live": "polite" });
    document.body.append(box);
  }
  const item = h("div", { class: `toast ${kind}` },
    h("span", { class: "toast-ic" }, icon(kind === "error" ? "alert" : kind === "info" ? "info" : "check", 18)),
    h("span", {}, text));
  box.append(item);
  const life = kind === "error" ? 6500 : 3200;
  setTimeout(() => item.classList.add("out"), life);
  setTimeout(() => item.remove(), life + 400);
}

// ---- clipboard ---------------------------------------------------------------------------------------------
// A copied secret is wiped from the clipboard after `clearSeconds` (0: never). Browsers only allow the write while
// the page has focus: when it has not, the wipe happens as soon as the page gets focus back.
let clearTimer = null;
let clearPending = false;

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h("textarea", { class: "offscreen", readonly: true }, text);
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

export async function copy(text, what = "Đã chép", clearSeconds = 0) {
  if (!(await writeClipboard(text))) { toast("Trình duyệt không cho chép", "error"); return; }
  clearTimeout(clearTimer);
  clearPending = false;
  if (clearSeconds > 0) {
    toast(`${what} · tự xoá khỏi clipboard sau ${clearSeconds} giây`);
    clearTimer = setTimeout(async () => {
      try { await navigator.clipboard.writeText(""); } catch { clearPending = true; }
    }, clearSeconds * 1000);
  } else {
    toast(what);
  }
}

export function wipeClipboardNow() {
  clearTimeout(clearTimer);
  navigator.clipboard?.writeText("").catch(() => { clearPending = true; });
}

window.addEventListener("focus", () => {
  if (!clearPending) return;
  clearPending = false;
  navigator.clipboard?.writeText("").catch(() => {});
});

export function download(name, text, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url, download: name, class: "offscreen" });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

// ---- dialogs -----------------------------------------------------------------------------------------------
// modal({title, body, actions}) -> {el, close, showError}. actions: [{label, kind, icon, onclick(close) -> bool|Promise}]
// An action returning false keeps the dialog open; a thrown error is shown inside it.
export function modal({ title, subtitle, body, actions = [], wide = false, onclose, className = "" }) {
  const err = h("div", { class: "dialog-error", role: "alert", hidden: true });
  const dlg = h("dialog", { class: `dialog ${wide ? "wide" : ""} ${className}`.trim() });
  const close = () => { if (dlg.open) dlg.close(); };
  dlg.addEventListener("close", () => { dlg.remove(); onclose?.(); });
  dlg.addEventListener("mousedown", (e) => { if (e.target === dlg) close(); });
  const buttons = actions.map((a) => {
    const b = btn(a.label, { kind: a.kind || "" }, a.icon);
    if (a.submit) b.dataset.submit = "1";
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
  // Enter in a text field presses the dialog's main button.
  dlg.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.tagName === "INPUT" && e.target.type !== "checkbox") {
      const main = buttons.find((b) => b.dataset.submit);
      if (main) { e.preventDefault(); main.click(); }
    }
  });
  fill(dlg,
    h("header", { class: "dialog-head" },
      h("div", {}, h("h2", {}, title), subtitle && h("p", { class: "muted" }, subtitle)),
      iconBtn("x", "Đóng", { onclick: close, kind: "plain" })),
    h("div", { class: "dialog-body" }, body, err),
    actions.length ? h("footer", { class: "dialog-foot" }, buttons) : null);
  document.body.append(dlg);
  dlg.showModal();
  // Start in the first field (or on the main button), not on the close button.
  (dlg.querySelector(".dialog-body input:not([type=checkbox]):not([type=range]), .dialog-body textarea")
    || buttons.find((b) => b.dataset.submit))?.focus();
  const showError = (msg) => { err.textContent = msg || ""; err.hidden = !msg; };
  return { el: dlg, close, buttons, showError };
}

export function confirmDialog({ title, message, confirm = "Đồng ý", danger = false }) {
  return new Promise((resolve) => {
    let ok = false;
    modal({
      title,
      body: h("div", { class: "confirm-body" },
        danger && h("span", { class: "confirm-ic" }, icon("alert", 22)),
        typeof message === "string" ? h("p", {}, message) : message),
      actions: [
        { label: "Huỷ" },
        { label: confirm, kind: danger ? "danger" : "primary", submit: true, onclick: () => { ok = true; } },
      ],
      onclose: () => resolve(ok),
    });
  });
}

// Popup menu under a button: menu(anchor, [{label, icon, danger, onclick}, ...]). Closes on choice, Esc or a
// click elsewhere.
export function menu(anchor, entries) {
  document.querySelector(".popover")?.remove();
  const pop = h("div", { class: "popover", role: "menu" },
    entries.filter(Boolean).map((e) => h("button", {
      type: "button", role: "menuitem", class: `pop-item ${e.danger ? "danger" : ""}`.trim(),
      onclick: () => { done(); e.onclick(); },
    }, e.icon && icon(e.icon, 16), h("span", {}, e.label), e.hint && h("small", {}, e.hint))));
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  pop.style.top = `${Math.min(r.bottom + 6, window.innerHeight - pop.offsetHeight - 8)}px`;
  pop.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
  pop.querySelector("button")?.focus();
  const away = (e) => { if (!pop.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) done(); };
  const key = (e) => { if (e.key === "Escape") { done(); anchor.focus(); } };
  function done() {
    pop.remove();
    document.removeEventListener("mousedown", away, true);
    document.removeEventListener("keydown", key, true);
  }
  setTimeout(() => {
    document.addEventListener("mousedown", away, true);
    document.addEventListener("keydown", key, true);
  });
  return done;
}

// ---- form pieces -------------------------------------------------------------------------------------------
export function field(label, control, hint, extra = "") {
  return h("label", { class: `field ${extra}`.trim() },
    h("span", { class: "field-label" }, label), control, hint && h("span", { class: "field-hint" }, hint));
}

export function toggle(label, checked, hint) {
  const input = h("input", { type: "checkbox", class: "switch-input", checked });
  const row = h("label", { class: "toggle" },
    input, h("span", { class: "switch", "aria-hidden": "true" }),
    h("span", { class: "toggle-text" }, h("strong", {}, label), hint && h("small", {}, hint)));
  row.input = input;
  return row;
}

export function select(options, value, onchange) {
  const el = h("select", { class: "input", onchange: () => onchange(el.value) },
    options.map(([v, label]) => h("option", { value: String(v), selected: String(v) === String(value) }, label)));
  return el;
}

// Password input with a show/hide eye.
export function secretInput(attrs = {}) {
  const input = h("input", { class: "input", type: "password", autocomplete: "off", spellcheck: "false", ...attrs });
  const eye = iconBtn("eye", "Hiện", { kind: "plain in-input", size: 17 });
  eye.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    eye.replaceChildren(icon(show ? "eyeOff" : "eye", 17));
    eye.title = show ? "Ẩn" : "Hiện";
    input.focus();
  });
  const wrap = h("div", { class: "input-wrap" }, input, h("div", { class: "input-actions" }, eye));
  wrap.input = input;
  wrap.actions = wrap.lastChild;
  return wrap;
}

export function emptyState(iconName, title, text, ...actions) {
  return h("div", { class: "empty" },
    h("span", { class: "empty-ic" }, icon(iconName, 28)),
    h("h3", {}, title),
    text && h("p", {}, text),
    actions.length ? h("div", { class: "empty-actions" }, actions) : null);
}

export const spinner = (label = "Đang tải…") => h("div", { class: "loading", role: "status" }, h("span", { class: "spin" }), h("span", {}, label));

// Per-browser conveniences (theme, last user name, sort order); private mode just forgets them.
export const local = {
  get(name, fallback = null) {
    try { const v = localStorage.getItem(`pm-${name}`); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(name, value) {
    try { localStorage.setItem(`pm-${name}`, JSON.stringify(value)); } catch { /* ignore */ }
  },
};
