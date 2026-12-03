// Shell: navigation rail, top bar (connection switcher, database, account), hash router.
// Routes: #/ket-noi, #/c/<id>/keys?db=0&k=..., #/c/<id>/cli?db=0, #/c/<id>/tong-quan, #/tai-khoan
import { logo } from "./icons.js";
import { $, api, fill, fmt, h, icon, prefs, toast } from "./lib.js";
import * as accountView from "./views/account.js";
import * as browserView from "./views/browser.js";
import * as cliView from "./views/cli.js";
import * as connectionsView from "./views/connections.js";
import * as guideView from "./views/guide.js";
import * as overviewView from "./views/overview.js";

const VIEWS = { connections: connectionsView, keys: browserView, cli: cliView, overview: overviewView, guide: guideView, account: accountView };
const CONN_VIEWS = { keys: "keys", cli: "cli", "tong-quan": "overview", "huong-dan": "guide" };
const SLUG = { keys: "keys", cli: "cli", overview: "tong-quan", guide: "huong-dan" };

const instances = {};
let current = null;

export const ctx = {
  me: null,
  connections: [],
  conn: null,          // the connection the Key / CLI / Tổng quan pages work on
  db: 0,
  dbs: null,           // {databases, keyspace} of ctx.conn
  async loadConnections() {
    const { items } = await api("/api/connections");
    ctx.connections = items;
    if (ctx.conn) ctx.conn = items.find((c) => c.id === ctx.conn.id) || null;
    drawTop();
    drawRail();
    return items;
  },
  link(view, params = {}) {
    const cid = params.cid || ctx.conn?.id;
    const q = new URLSearchParams();
    q.set("db", params.db ?? ctx.db);
    for (const [k, v] of Object.entries(params)) if (!["cid", "db"].includes(k) && v != null) q.set(k, v);
    return `#/c/${encodeURIComponent(cid)}/${SLUG[view]}?${q}`;
  },
  // A view changes the address without a new route (the browser selects a key): no hashchange, no reload.
  replaceParams(params) {
    const [path] = location.hash.split("?");
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v != null && v !== "") q.set(k, v);
    history.replaceState(null, "", `${path}?${q}`);
  },
  setDb(db) {
    if (!current || !ctx.conn) return;
    const view = CONN_VIEWS[SLUG[current.name]] ? current.name : "keys";
    const bai = view === "guide" ? parseHash().params.get("bai") : null;
    location.hash = ctx.link(view, { db, bai });
  },
  async refreshDbs() {
    if (!ctx.conn) return;
    const cid = ctx.conn.id;
    try {
      const dbs = await api(`/api/c/${encodeURIComponent(cid)}/dbs`);
      if (ctx.conn?.id === cid) { ctx.dbs = dbs; drawDbSelect(); window.dispatchEvent(new Event("dbschange")); }
    } catch (e) {
      if (ctx.conn?.id === cid) { ctx.dbs = null; drawDbSelect(); }
    }
  },
};

// ---- router ------------------------------------------------------------------------------------------------
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, query = ""] = raw.split("?");
  return { parts: path.split("/").filter(Boolean).map(decodeURIComponent), params: new URLSearchParams(query) };
}

async function route() {
  const { parts, params } = parseHash();
  if (parts[0] === "c" && parts[1]) {
    let conn = ctx.connections.find((c) => c.id === parts[1]);
    if (!conn) {
      await ctx.loadConnections().catch(() => []);
      conn = ctx.connections.find((c) => c.id === parts[1]);
    }
    if (!conn) {
      toast("Không có kết nối này (đã bị xoá?)", "error");
      location.replace("#/ket-noi");
      return;
    }
    const name = CONN_VIEWS[parts[2]] || "keys";
    const saved = prefs.get(`db-${conn.id}`);
    const db = params.has("db") && /^\d+$/.test(params.get("db")) ? Number(params.get("db")) : (saved ?? conn.db ?? 0);
    const changed = ctx.conn?.id !== conn.id || ctx.db !== db;
    const connChanged = ctx.conn?.id !== conn.id;
    ctx.conn = conn;
    ctx.db = db;
    prefs.set("last-conn", conn.id);
    prefs.set(`db-${conn.id}`, db);
    if (connChanged) ctx.dbs = null;
    if (connChanged || !ctx.dbs) ctx.refreshDbs();
    show(name, { params, changed });
    return;
  }
  if (parts[0] === "tai-khoan") { show("account", { params }); return; }
  if (parts[0] === "huong-dan") {
    // Reading needs no connection; running the examples uses the last one when there is one.
    const last = prefs.get("last-conn");
    if (last && ctx.connections.some((c) => c.id === last)) {
      location.replace(`#/c/${encodeURIComponent(last)}/huong-dan${params.toString() ? `?${params}` : ""}`);
      return;
    }
    ctx.conn = null;
    show("guide", { params, changed: false });
    return;
  }
  if (parts[0] === "ket-noi") { show("connections", { params }); return; }
  const last = prefs.get("last-conn");
  if (last && ctx.connections.some((c) => c.id === last)) location.replace(`#/c/${encodeURIComponent(last)}/keys`);
  else location.replace("#/ket-noi");
}

function show(name, route) {
  let inst = instances[name];
  if (!inst) {
    inst = VIEWS[name].create(ctx);
    inst.el.classList.add("view");
    instances[name] = inst;
    $("#views").append(inst.el);
  }
  if (current && current.name !== name) current.inst.hide?.();
  for (const [n, i] of Object.entries(instances)) i.el.hidden = n !== name;
  current = { name, inst };
  document.title = `${inst.title}${ctx.conn && CONN_VIEWS[SLUG[name]] ? ` · ${ctx.conn.name}` : ""} · Redis UI`;
  drawRail();
  drawTop();
  inst.show(route);
}

window.addEventListener("hashchange", route);

// ---- navigation rail ---------------------------------------------------------------------------------------
function isDark() {
  const t = document.documentElement.dataset.theme;
  return t ? t === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function toggleTheme() {
  const dark = !isDark();
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  prefs.set("theme", dark ? "dark" : "light");
  window.dispatchEvent(new Event("themechange"));
  drawRail();
}
// The account page has the same switch (the rail hides it on phones).
window.addEventListener("toggletheme", toggleTheme);

function drawRail() {
  const active = current?.name;
  const item = (name, label, iconName, href) => {
    const disabled = !href;
    return h("a", {
      class: "nav-item", href: href || undefined, title: disabled ? `${label}: chọn một kết nối trước` : label,
      "aria-current": active === name ? "page" : null, "aria-disabled": disabled ? "true" : null,
    }, icon(iconName, 21), h("span", {}, label));
  };
  const c = ctx.conn;
  fill($("#rail"),
    h("a", { class: "rail-logo", href: "#/ket-noi", title: "Redis UI" }, logo(38)),
    item("connections", "Kết nối", "plug", "#/ket-noi"),
    item("keys", "Key", "key", c && ctx.link("keys")),
    item("cli", "CLI", "terminal", c && ctx.link("cli")),
    item("overview", "Tổng quan", "activity", c && ctx.link("overview")),
    item("guide", "Hướng dẫn", "book", c ? ctx.link("guide") : "#/huong-dan"),
    h("span", { class: "rail-sep" }),
    item("account", "Tài khoản", "user", "#/tai-khoan"),
    h("button", {
      class: "nav-item theme-btn", type: "button", title: "Đổi giao diện sáng/tối",
      onclick: toggleTheme,
    }, icon(isDark() ? "sun" : "moon", 21), h("span", {}, isDark() ? "Sáng" : "Tối")));
}

// ---- top bar -----------------------------------------------------------------------------------------------
let menuEl = null;
function closeMenu() { menuEl?.remove(); menuEl = null; }
document.addEventListener("click", (e) => { if (menuEl && !menuEl.contains(e.target) && !e.target.closest("[data-menu]")) closeMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });

function openMenu(anchor, content, align = "left") {
  closeMenu();
  menuEl = h("div", { class: "menu", role: "menu" }, content);
  document.body.append(menuEl);
  const r = anchor.getBoundingClientRect();
  const w = menuEl.offsetWidth;
  const left = align === "right" ? r.right - w : r.left;
  menuEl.style.left = `${Math.max(8, Math.min(left, window.innerWidth - w - 8))}px`;
  menuEl.style.top = `${r.bottom + 6}px`;
}

function connMenu(anchor) {
  const items = ctx.connections.map((c) => h("a", {
    class: "menu-item", role: "menuitemradio", "aria-checked": String(ctx.conn?.id === c.id),
    href: `#/c/${encodeURIComponent(c.id)}/${SLUG[CONN_VIEWS[SLUG[current?.name]] ? current.name : "keys"]}`,
    onclick: closeMenu,
  }, h("span", { class: `dot c-${c.color}` }),
  h("span", { class: "meta" }, h("strong", {}, c.name), h("small", {}, `${c.host}:${c.port}`)),
  c.readonly && h("span", { class: "badge warn", title: "Chỉ đọc" }, icon("lock", 12))));
  openMenu(anchor, [
    h("div", { class: "menu-head" }, "Kết nối"),
    items.length ? items : h("div", { class: "menu-item faint" }, "Chưa có kết nối nào"),
    h("div", { class: "menu-sep" }),
    h("a", { class: "menu-item", href: "#/ket-noi", onclick: closeMenu }, icon("plug", 18), h("span", {}, "Quản lý kết nối")),
  ]);
}

function userMenu(anchor) {
  openMenu(anchor, [
    h("div", { class: "menu-item", style: { cursor: "default" } },
      h("span", { class: "avatar" }, (ctx.me?.user || "?").slice(0, 2)),
      h("span", { class: "meta" }, h("strong", {}, ctx.me?.user || ""), h("small", {}, `redis-ui ${ctx.me?.version || ""}`))),
    h("div", { class: "menu-sep" }),
    h("a", { class: "menu-item", href: "#/tai-khoan", onclick: closeMenu }, icon("user", 18), h("span", {}, "Tài khoản")),
    h("button", { class: "menu-item", type: "button", onclick: logout }, icon("logout", 18), h("span", {}, "Đăng xuất")),
  ], "right");
}

async function logout() {
  try { await api("/api/logout", { method: "POST" }); } catch { /* the cookie goes anyway */ }
  location.href = "/login";
}

function drawDbSelect() {
  const sel = $("#db-select");
  if (!sel) return;
  const dbs = ctx.dbs;
  const count = dbs?.databases ?? 16;
  const keyspace = dbs?.keyspace || {};
  const list = count <= 64 ? [...Array(count).keys()] : [...new Set([0, ctx.db, ...Object.keys(keyspace).map(Number)])].sort((a, b) => a - b);
  if (!list.includes(ctx.db)) list.push(ctx.db);
  fill(sel, list.map((n) => {
    const ks = keyspace[n];
    return h("option", { value: n, selected: n === ctx.db }, ks ? `db${n} · ${fmt.num(ks.keys)} key` : `db${n}`);
  }));
}

function drawTop() {
  const top = $("#topbar");
  if (!top) return;
  const onConn = current && CONN_VIEWS[SLUG[current.name]] && ctx.conn;
  const c = ctx.conn;
  const switcher = h("button", { class: "conn-switch", type: "button", dataset: { menu: "conn" }, "aria-haspopup": "menu",
    onclick: (e) => { e.stopPropagation(); if (menuEl) closeMenu(); else connMenu(e.currentTarget); } },
  c ? h("span", { class: `dot c-${c.color}` }) : icon("plug", 18),
  h("span", { class: "names" },
    h("strong", {}, c ? c.name : "Chọn kết nối"),
    h("small", {}, c ? `${c.username ? `${c.username}@` : ""}${c.host}:${c.port}${c.tls ? " · TLS" : ""}` : `${ctx.connections.length} kết nối đã lưu`)),
  icon("down", 16, "faint"));
  const dbSel = onConn && h("select", { id: "db-select", class: "db-select", "aria-label": "Database",
    onchange: (e) => ctx.setDb(Number(e.target.value)) });
  fill(top,
    switcher,
    dbSel,
    h("span", { class: "grow" }),
    onConn && c?.readonly && h("span", { class: "badge warn", title: "Kết nối chỉ đọc: trang chặn mọi lệnh ghi" }, icon("lock", 13), "Chỉ đọc"),
    h("button", { class: "icon-btn plain user-btn", type: "button", dataset: { menu: "user" }, "aria-label": "Tài khoản", style: { width: "auto" },
      onclick: (e) => { e.stopPropagation(); if (menuEl) closeMenu(); else userMenu(e.currentTarget); } },
    h("span", { class: "avatar" }, (ctx.me?.user || "?").slice(0, 2))));
  if (dbSel) drawDbSelect();
}

// ---- start -------------------------------------------------------------------------------------------------
async function start() {
  try {
    ctx.me = await api("/api/me");
    await ctx.loadConnections();
  } catch (e) {
    if (e.status !== 401) toast(e.message, "error");
    return;
  }
  route();
}

start();
