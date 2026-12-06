// The open vault: sidebar (filters, folders, password checks), item list, and the item view / editor.
import { parseTotp, totp } from "../totp.js";
import {
  btn, byText, confirmDialog, copy, emptyState, fill, fmt, fold, h, hostOf, icon, iconBtn, local, menu,
  safeHref, secretInput, toast,
} from "../lib.js";
import { logo } from "../icons.js";
import * as vault from "../vault.js";
import { avatar, colored, meter, ring, spacedCode, strengthBadge } from "../widgets.js";
import { openGenerator } from "./generator.js";
import { renderSettings } from "./settings.js";
import { themeButton } from "./theme.js";

const MAX_ROWS = 1000;

const ui = {
  filter: { kind: "all" },
  query: "",
  sort: local.get("sort", "name"),
  selected: null,
  editing: null,          // {entry|null, initial: item, gather: () => item}
  view: "vault",          // or "settings"
  tab: "security",
};

let V = null;             // elements of the current screen
let timers = [];

const secs = () => vault.state.prefs.clipboard_seconds;
const copySecret = (text, what) => copy(text, what, secs());

function stopTimers() {
  for (const t of timers) clearInterval(t);
  timers = [];
}

// ---- screen --------------------------------------------------------------------------------------------------
export function showVault(root) {
  Object.assign(ui, { filter: { kind: "all" }, query: "", selected: null, editing: null, view: "vault" });
  const side = h("aside", { class: "side", "aria-label": "Bộ lọc" });
  const listPane = h("section", { class: "list-pane", "aria-label": "Danh sách" });
  const detail = h("section", { class: "detail-pane", "aria-label": "Chi tiết" });
  const settings = h("section", { class: "settings-pane", hidden: true });
  const shell = h("div", { class: "shell", dataset: { mobile: "list" } },
    side, h("div", { class: "scrim", onclick: () => drawer(false) }), listPane, detail, settings);
  fill(root, shell);
  V = { root, shell, side, listPane, detail, settings, list: null, search: null, count: null, title: null };
  buildList();
  renderAll();
}

export function leaveVault() {
  stopTimers();
  V = null;
  ui.editing = null;
}

const drawer = (open) => { if (V) V.shell.dataset.drawer = open ? "open" : ""; };
const mobile = (pane) => { if (V) V.shell.dataset.mobile = pane; };

function renderAll() {
  renderSide();
  renderList();
  renderDetail();
}

// Called by app.js on vault changes (items saved/removed/reloaded, prefs).
export function refresh() {
  if (!V) return;
  renderSide();
  if (ui.view === "vault") {
    renderList();
    if (!ui.editing) renderDetail();
  }
}

// Leaving the editor with changes asks first. -> true when it is fine to go on.
async function canLeave() {
  if (!ui.editing) return true;
  const changed = JSON.stringify(ui.editing.gather()) !== JSON.stringify(ui.editing.initial);
  if (changed && !(await confirmDialog({ title: "Bỏ thay đổi?", message: "Các thay đổi chưa lưu sẽ mất.", confirm: "Bỏ thay đổi", danger: true }))) return false;
  ui.editing = null;
  return true;
}

// ---- sidebar -------------------------------------------------------------------------------------------------
function navItem(iconName, label, count, filter, extra = "") {
  const active = ui.view === "vault" && ui.filter.kind === filter.kind && (ui.filter.folder ?? null) === (filter.folder ?? null);
  return h("button", {
    type: "button", class: `nav-item ${active ? "active" : ""} ${extra}`.trim(), "aria-current": active ? "page" : null,
    onclick: async () => {
      if (!(await canLeave())) return;
      ui.view = "vault";
      ui.filter = filter;
      drawer(false);
      mobile("list");
      showPanes();
      renderAll();
    },
  }, icon(iconName, 17), h("span", { class: "nav-label" }, label), count != null && h("span", { class: "nav-count" }, fmt.count(count)));
}

function renderSide() {
  const all = vault.items();
  const ok = all.filter((e) => e.item);
  const hl = vault.health();
  const folders = vault.folders();
  const noFolder = ok.filter((e) => !e.item.folder).length;
  const u = vault.state.user;
  const newBtn = btn("Thêm mục", { kind: "primary block" }, "plus");
  newBtn.addEventListener("click", () => menu(newBtn, [
    { label: "Đăng nhập", icon: "globe", hint: "tài khoản web, máy chủ", onclick: () => startNew("login") },
    { label: "Ghi chú bảo mật", icon: "note", hint: "khoá API, wifi, ghi chú", onclick: () => startNew("note") },
  ]));
  const checks = [["weak", "alert", "Mật khẩu yếu", hl.weak.size], ["reused", "repeat", "Dùng cho nhiều mục", hl.reused.size],
    ["old", "hourglass", "Hơn 1 năm chưa đổi", hl.old.size]];
  fill(V.side,
    h("div", { class: "side-head" }, logo(34), h("div", { class: "side-brand" }, h("strong", {}, "Password Manager"), h("small", {}, `${fmt.count(ok.length)} mục`))),
    newBtn,
    h("nav", { class: "side-nav" },
      navItem("grid", "Tất cả", all.length, { kind: "all" }),
      navItem("star", "Yêu thích", ok.filter((e) => e.item.favorite).length, { kind: "fav" }),
      navItem("globe", "Đăng nhập", ok.filter((e) => e.item.type === "login").length, { kind: "login" }),
      navItem("note", "Ghi chú bảo mật", ok.filter((e) => e.item.type === "note").length, { kind: "note" }),
      folders.length ? h("div", { class: "nav-title" }, "Thư mục") : null,
      folders.map((f) => navItem("folder", f, ok.filter((e) => e.item.folder === f).length, { kind: "folder", folder: f })),
      folders.length && noFolder ? navItem("folder", "Chưa xếp thư mục", noFolder, { kind: "folder", folder: "" }, "dim") : null,
      h("div", { class: "nav-title" }, "Kiểm tra mật khẩu"),
      checks.map(([kind, ic, label, n]) => navItem(ic, label, n, { kind }, n ? "warn" : ""))),
    h("div", { class: "side-foot" },
      h("button", { type: "button", class: "nav-item", onclick: () => openGenerator({ copySeconds: secs() }) }, icon("wand", 17), h("span", { class: "nav-label" }, "Tạo mật khẩu")),
      h("button", { type: "button", class: `nav-item ${ui.view === "settings" ? "active" : ""}`, onclick: () => openSettings("security") },
        icon("sliders", 17), h("span", { class: "nav-label" }, "Cài đặt")),
      h("div", { class: "me" },
        h("span", { class: "me-avatar" }, [...(u?.username || "?")][0].toUpperCase()),
        h("span", { class: "me-name" }, h("strong", {}, u?.username), h("small", {}, u?.is_admin ? "Quản trị viên" : "Thành viên")),
        themeButton("plain side-ic"),
        iconBtn("lock", "Khoá kho ngay", { kind: "plain side-ic", onclick: () => vault.lock("manual") }))));
}

export async function openSettings(tab) {
  if (!(await canLeave())) return;
  ui.view = "settings";
  ui.tab = tab;
  drawer(false);
  showPanes();
  renderSide();
  renderSettings(V.settings, tab, { go: openSettings, back: backToVault });
}

async function backToVault() {
  ui.view = "vault";
  showPanes();
  renderAll();
}

function showPanes() {
  const s = ui.view === "settings";
  V.shell.dataset.view = ui.view;
  V.listPane.hidden = s;
  V.detail.hidden = s;
  V.settings.hidden = !s;
  if (!s) stopTimers();
}

// ---- list ----------------------------------------------------------------------------------------------------
const TITLES = { all: "Tất cả", fav: "Yêu thích", login: "Đăng nhập", note: "Ghi chú bảo mật", weak: "Mật khẩu yếu", reused: "Dùng cho nhiều mục", old: "Hơn 1 năm chưa đổi" };

function buildList() {
  const search = h("input", { class: "search-input", type: "search", placeholder: "Tìm tên, tài khoản, website, ghi chú…", "aria-label": "Tìm", autocomplete: "off", spellcheck: "false" });
  search.addEventListener("input", () => { ui.query = search.value; renderList(); });
  search.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter") { const first = visible()[0]; if (first && !ui.selected) select(first.id); }
    else if (e.key === "Escape" && search.value) { search.value = ""; ui.query = ""; renderList(); }
  });
  const sortBtn = iconBtn("sort", "Sắp xếp", { kind: "plain" });
  sortBtn.addEventListener("click", () => menu(sortBtn, [
    { label: "Tên A → Z", icon: "text", hint: ui.sort === "name" ? "✓" : "", onclick: () => { ui.sort = "name"; local.set("sort", "name"); renderList(); } },
    { label: "Sửa gần đây", icon: "clock", hint: ui.sort === "recent" ? "✓" : "", onclick: () => { ui.sort = "recent"; local.set("sort", "recent"); renderList(); } },
  ]));
  V.title = h("h2", {});
  V.count = h("span", { class: "list-count" });
  V.search = search;
  V.list = h("div", { class: "list", role: "listbox", "aria-label": "Các mục", tabindex: "-1" });
  V.list.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
  });
  fill(V.listPane,
    h("header", { class: "list-head" },
      h("div", { class: "list-title" },
        iconBtn("menu", "Bộ lọc", { kind: "plain only-mobile", onclick: () => drawer(true) }),
        V.title, V.count, h("span", { class: "grow" }), sortBtn),
      h("div", { class: "search" }, icon("search", 17), search, h("kbd", { class: "only-desktop" }, navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"))),
    V.list);
}

function haystack(e) {
  const it = e.item;
  if (!it) return "";
  return fold([it.name, it.username, it.folder, ...it.urls, it.notes, ...it.fields.filter((f) => !f.hidden).map((f) => `${f.name} ${f.value}`)].join("\n"));
}

function visible() {
  const tokens = fold(ui.query).split(/\s+/).filter(Boolean);
  const hl = ["weak", "reused", "old"].includes(ui.filter.kind) ? vault.health()[ui.filter.kind] : null;
  const out = vault.items().filter((e) => {
    const it = e.item;
    if (!it) return ui.filter.kind === "all" && !tokens.length;
    switch (ui.filter.kind) {
      case "fav": if (!it.favorite) return false; break;
      case "login": case "note": if (it.type !== ui.filter.kind) return false; break;
      case "folder": if (it.folder !== ui.filter.folder) return false; break;
      case "weak": case "reused": case "old": if (!hl.has(e.id)) return false; break;
      default: break;
    }
    if (!tokens.length) return true;
    const hay = haystack(e);
    return tokens.every((t) => hay.includes(t));
  });
  const name = (e) => e.item?.name || "";
  if (ui.sort === "recent") out.sort((a, b) => b.updated_at - a.updated_at);
  else if (ui.filter.kind === "reused") out.sort((a, b) => byText(a.item.password, b.item.password) || byText(name(a), name(b)));
  else out.sort((a, b) => byText(name(a), name(b)));
  return out;
}

function subtitle(it) {
  if (it.type === "note") return it.notes.split("\n").find((l) => l.trim())?.slice(0, 80) || "Ghi chú";
  return it.username || hostOf(it.urls[0] || "") || "—";
}

function renderList() {
  if (!V || ui.view !== "vault") return;
  const rows = visible();
  V.title.textContent = ui.filter.kind === "folder" ? (ui.filter.folder || "Chưa xếp thư mục") : TITLES[ui.filter.kind];
  V.count.textContent = fmt.count(rows.length);
  if (!rows.length) {
    const empty = !vault.items().length;
    fill(V.list, empty
      ? emptyState("vault", "Kho còn trống", "Thêm tài khoản đầu tiên, hoặc nhập danh sách mật khẩu xuất từ Chrome, Edge, Firefox, Bitwarden.",
        btn("Thêm đăng nhập", { kind: "primary", onclick: () => startNew("login") }, "plus"),
        btn("Nhập từ file", { onclick: () => openSettings("import") }, "upload"))
      : emptyState("search", ui.query ? "Không tìm thấy" : "Không có mục nào", ui.query ? "Thử từ khác: tìm không phân biệt dấu và hoa thường." : null));
    return;
  }
  const shown = rows.slice(0, MAX_ROWS);
  fill(V.list, shown.map((e) => listRow(e)),
    rows.length > MAX_ROWS ? h("p", { class: "list-more" }, `Còn ${fmt.count(rows.length - MAX_ROWS)} mục nữa: gõ để thu hẹp.`) : null);
}

function listRow(e) {
  const it = e.item;
  const selected = e.id === ui.selected;
  const row = h("div", {
    class: `row-item ${selected ? "selected" : ""}`, role: "option", "aria-selected": String(selected), tabindex: selected ? "0" : "-1",
    dataset: { id: e.id }, onclick: () => select(e.id),
  });
  if (!it) {
    return fill(row, h("span", { class: "avatar", dataset: { hue: "err" } }, "!"),
      h("span", { class: "ri-main" }, h("span", { class: "ri-name" }, "Không đọc được"), h("span", { class: "ri-sub" }, e.error)));
  }
  const quick = it.type === "login" ? [
    it.username && iconBtn("user", "Chép tên đăng nhập", { kind: "plain sm", size: 16, onclick: (ev) => { ev.stopPropagation(); copy(it.username, "Đã chép tên đăng nhập"); } }),
    it.password && iconBtn("key", "Chép mật khẩu", { kind: "plain sm", size: 16, onclick: (ev) => { ev.stopPropagation(); copySecret(it.password, "Đã chép mật khẩu"); } }),
  ] : [];
  return fill(row, avatar(it),
    h("span", { class: "ri-main" },
      h("span", { class: "ri-name" }, h("span", { class: "ri-text" }, it.name || "Không tên"), it.favorite && icon("star", 13, "fav")),
      h("span", { class: "ri-sub" }, subtitle(it))),
    h("span", { class: "ri-actions" }, quick));
}

function move(step) {
  const rows = visible().slice(0, MAX_ROWS);
  if (!rows.length) return;
  const i = rows.findIndex((e) => e.id === ui.selected);
  const next = rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + step))];
  select(next.id, true);
}

async function select(id, keepFocus = false) {
  if (ui.selected === id && !ui.editing) { mobile("detail"); return; }
  if (!(await canLeave())) return;
  ui.selected = id;
  for (const el of V.list.querySelectorAll(".row-item")) {
    const on = el.dataset.id === id;
    el.classList.toggle("selected", on);
    el.setAttribute("aria-selected", String(on));
    el.tabIndex = on ? 0 : -1;
    if (on) { el.scrollIntoView({ block: "nearest" }); if (keepFocus && document.activeElement !== V.search) el.focus(); }
  }
  mobile("detail");
  renderDetail();
}

// ---- detail: view ------------------------------------------------------------------------------------------
function renderDetail() {
  if (!V || ui.view !== "vault") return;
  stopTimers();
  if (ui.editing) return;
  const entry = ui.selected && vault.state.entries.get(ui.selected);
  if (!entry) {
    ui.selected = null;
    mobile("list");
    fill(V.detail, h("div", { class: "detail-empty" },
      h("div", { class: "detail-empty-art" }, logo(64)),
      h("h3", {}, vault.items().length ? "Chọn một mục để xem" : "Bắt đầu với kho của bạn"),
      h("p", { class: "muted" }, "Mọi mục được mã hoá trên trình duyệt trước khi gửi đi. Máy chủ chỉ giữ bản mã."),
      h("div", { class: "kbd-tips" },
        h("span", {}, h("kbd", {}, navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"), " tìm"),
        h("span", {}, h("kbd", {}, "↑"), h("kbd", {}, "↓"), " chọn"),
        h("span", {}, h("kbd", {}, navigator.platform.startsWith("Mac") ? "⌘S" : "Ctrl S"), " lưu khi sửa"))));
    return;
  }
  if (!entry.item) {
    fill(V.detail, h("div", { class: "detail-empty" }, emptyState("alert", "Không đọc được mục này",
      "Bản mã không khớp khoá của kho (dữ liệu hỏng hoặc bị sửa trên máy chủ). Có thể xoá mục này.",
      btn("Xoá mục", { kind: "danger", onclick: () => removeEntry(entry) }, "trash"))));
    return;
  }
  fill(V.detail, viewItem(entry));
}

function fieldRow(label, value, actions = [], extra = "") {
  return h("div", { class: `f-row ${extra}`.trim() },
    h("div", { class: "f-label" }, label),
    h("div", { class: "f-value" }, value),
    h("div", { class: "f-actions" }, actions));
}

const copyBtn = (text, what, secret = false) => iconBtn("copy", "Chép", {
  kind: "plain", onclick: () => (secret ? copySecret(text, what) : copy(text, what)),
});

function secretValue(text) {
  const masked = h("span", { class: "masked" }, "•".repeat(Math.min(Math.max([...text].length, 8), 16)));
  const shown = colored(text);
  shown.hidden = true;
  const eye = iconBtn("eye", "Hiện", { kind: "plain" });
  eye.addEventListener("click", () => {
    const show = shown.hidden;
    shown.hidden = !show;
    masked.hidden = show;
    eye.replaceChildren(icon(show ? "eyeOff" : "eye", 18));
    eye.title = show ? "Ẩn" : "Hiện";
  });
  return { value: h("span", { class: "secret" }, masked, shown), eye };
}

function totpRow(secret) {
  let cfg;
  try { cfg = parseTotp(secret); } catch (err) {
    return fieldRow("Mã 2 bước", h("span", { class: "f-error" }, `Khoá 2 bước không dùng được: ${err.message}`));
  }
  const code = h("span", { class: "totp-code" }, "––– –––");
  const r = ring();
  const left = h("span", { class: "totp-left" });
  let current = "";
  const tick = async () => {
    const t = await totp(cfg);
    current = t.code;
    code.textContent = spacedCode(t.code);
    left.textContent = `${t.remaining}s`;
    r.set(t.remaining, cfg.period);
  };
  tick();
  timers.push(setInterval(tick, 1000));
  return fieldRow("Mã 2 bước", h("span", { class: "totp" }, code, r, left),
    [iconBtn("copy", "Chép mã", { kind: "plain", onclick: () => copySecret(current, "Đã chép mã 2 bước") })]);
}

function viewItem(entry) {
  const it = entry.item;
  const star = iconBtn("star", it.favorite ? "Bỏ yêu thích" : "Yêu thích", {
    kind: `plain star-btn ${it.favorite ? "on" : ""}`,
    onclick: async () => {
      try { await vault.save(entry, { ...it, favorite: !it.favorite }); } catch (err) { toast(err.message, "error"); }
    },
  });
  const more = iconBtn("more", "Thêm thao tác", { kind: "plain" });
  more.addEventListener("click", () => menu(more, [
    { label: "Nhân bản", icon: "duplicate", onclick: () => startNew(it.type, { ...it, name: `${it.name} (bản sao)`, history: [], favorite: false }) },
    { label: "Xoá", icon: "trash", danger: true, onclick: () => removeEntry(entry) },
  ]));
  const rows = [];
  if (it.type === "login") {
    if (it.username) rows.push(fieldRow("Tên đăng nhập", h("span", { class: "f-text" }, it.username), [copyBtn(it.username, "Đã chép tên đăng nhập")]));
    if (it.password) {
      const s = secretValue(it.password);
      rows.push(fieldRow(h("span", {}, "Mật khẩu ", strengthBadge(it.password)), s.value, [s.eye, copyBtn(it.password, "Đã chép mật khẩu", true)]));
    }
    if (it.totp) rows.push(totpRow(it.totp));
    for (const url of it.urls) {
      const href = safeHref(url);
      rows.push(fieldRow("Website", href
        ? h("a", { class: "f-link", href, target: "_blank", rel: "noopener noreferrer" }, url)
        : h("span", { class: "f-text" }, url),
      [href && h("a", { class: "icon-btn plain", href, target: "_blank", rel: "noopener noreferrer", title: "Mở trang", "aria-label": "Mở trang" }, icon("external", 18)),
        copyBtn(url, "Đã chép địa chỉ")]));
    }
  }
  for (const f of it.fields) {
    if (f.hidden) {
      const s = secretValue(f.value);
      rows.push(fieldRow(f.name || "Trường", s.value, [s.eye, copyBtn(f.value, `Đã chép ${f.name || "giá trị"}`, true)]));
    } else {
      rows.push(fieldRow(f.name || "Trường", h("span", { class: "f-text" }, f.value), [copyBtn(f.value, `Đã chép ${f.name || "giá trị"}`)]));
    }
  }
  const history = it.history.length ? h("details", { class: "history" },
    h("summary", {}, icon("history", 16), `Mật khẩu cũ (${it.history.length})`),
    it.history.map((old) => {
      const s = secretValue(old.password);
      return fieldRow(fmt.datetime(old.changed_at), s.value, [s.eye, copyBtn(old.password, "Đã chép mật khẩu cũ", true)], "compact");
    })) : null;
  return h("article", { class: "detail" },
    h("header", { class: "d-head" },
      iconBtn("left", "Quay lại danh sách", { kind: "plain only-mobile", onclick: () => mobile("list") }),
      avatar(it, "lg"),
      h("div", { class: "d-title" },
        h("h2", {}, it.name || "Không tên"),
        h("div", { class: "d-meta" },
          h("span", { class: "chip" }, icon(it.type === "note" ? "note" : "globe", 13), it.type === "note" ? "Ghi chú bảo mật" : "Đăng nhập"),
          it.folder && h("button", { type: "button", class: "chip link", onclick: () => { ui.filter = { kind: "folder", folder: it.folder }; renderAll(); } }, icon("folder", 13), it.folder))),
      h("div", { class: "d-actions" }, star, btn("Sửa", { onclick: () => startEdit(entry) }, "edit"), more)),
    rows.length ? h("section", { class: "card" }, rows) : null,
    it.notes ? h("section", { class: "card" },
      h("div", { class: "card-head" }, h("span", { class: "f-label" }, it.type === "note" ? "Nội dung" : "Ghi chú"), h("span", { class: "grow" }), copyBtn(it.notes, "Đã chép ghi chú", it.type === "note")),
      h("pre", { class: "notes" }, it.notes)) : null,
    !rows.length && !it.notes ? h("p", { class: "muted pad" }, "Mục này chưa có nội dung.") : null,
    history,
    h("footer", { class: "d-foot" },
      h("span", {}, `Tạo ${fmt.datetime(entry.created_at)}`),
      h("span", {}, `Sửa ${fmt.ago(entry.updated_at)}`),
      it.password_updated_at ? h("span", {}, `Đổi mật khẩu ${fmt.ago(it.password_updated_at)}`) : null));
}

async function removeEntry(entry) {
  const name = entry.item?.name || "mục này";
  if (!(await confirmDialog({ title: "Xoá mục?", message: h("p", {}, "Xoá vĩnh viễn ", h("strong", {}, name), ". Không khôi phục được (trừ khi có bản sao lưu)."), confirm: "Xoá", danger: true }))) return;
  try {
    await vault.remove(entry);
    ui.selected = null;
    toast("Đã xoá");
    renderAll();
  } catch (err) {
    toast(err.message, "error");
    if (err.status === 409) vault.reload().catch(() => {});
  }
}

// ---- detail: editor ----------------------------------------------------------------------------------------
async function startNew(type, preset) {
  if (!(await canLeave())) return;
  if (ui.view !== "vault") { ui.view = "vault"; showPanes(); renderList(); }
  const item = { ...vault.blankItem(type), ...(preset || {}) };
  if (!preset && ui.filter.kind === "folder" && ui.filter.folder) item.folder = ui.filter.folder;
  ui.selected = null;
  for (const el of V.list.querySelectorAll(".row-item.selected")) el.classList.remove("selected");
  mobile("detail");
  editor(null, item);
}

async function startEdit(entry) {
  editor(entry, structuredClone(entry.item));
}

function urlRow(value = "") {
  const input = h("input", { class: "input", value, placeholder: "https://…", inputmode: "url", autocomplete: "off", spellcheck: "false" });
  const row = h("div", { class: "multi-row" }, icon("globe", 16, "lead"), input,
    iconBtn("x", "Bỏ website này", { kind: "plain", onclick: () => row.remove() }));
  row.read = () => input.value.trim();
  return row;
}

function customRow(f = { name: "", value: "", hidden: false }) {
  const name = h("input", { class: "input", value: f.name, placeholder: "Tên trường (vd. Tenant ID)", autocomplete: "off" });
  const value = h("input", { class: "input", value: f.value, placeholder: "Giá trị", type: f.hidden ? "password" : "text", autocomplete: "off", spellcheck: "false" });
  let hidden = f.hidden;
  const hide = iconBtn(hidden ? "eyeOff" : "eye", "", { kind: "plain" });
  const setHide = () => {
    hide.replaceChildren(icon(hidden ? "eyeOff" : "eye", 18));
    hide.title = hidden ? "Trường bí mật (đang che): bấm để bỏ che" : "Trường thường: bấm để che như mật khẩu";
    value.type = hidden ? "password" : "text";
  };
  hide.addEventListener("click", () => { hidden = !hidden; setHide(); });
  setHide();
  const row = h("div", { class: "multi-row field-row" }, name, value, hide, iconBtn("x", "Bỏ trường này", { kind: "plain", onclick: () => row.remove() }));
  row.read = () => ({ name: name.value.trim(), value: value.value, hidden });
  return row;
}

function editor(entry, item) {
  stopTimers();
  const isLogin = item.type === "login";
  const name = h("input", { class: "input lg", value: item.name, placeholder: isLogin ? "vd. GitLab công ty" : "vd. Wifi văn phòng", autocomplete: "off", id: "ed-name" });
  const folderList = h("datalist", { id: "folder-list" }, vault.folders().map((f) => h("option", { value: f })));
  const folder = h("input", { class: "input", value: item.folder, placeholder: "Không có", list: "folder-list", autocomplete: "off" });
  let favorite = item.favorite;
  const fav = iconBtn("star", "Yêu thích", { kind: `plain star-btn ${favorite ? "on" : ""}` });
  fav.addEventListener("click", () => { favorite = !favorite; fav.classList.toggle("on", favorite); });

  const user = h("input", { class: "input", value: item.username, autocomplete: "off", spellcheck: "false", placeholder: "tên đăng nhập hoặc email" });
  const pw = secretInput({ value: item.password, autocomplete: "new-password", placeholder: "Mật khẩu" });
  pw.input.classList.add("mono");
  const bar = meter(pw.input);
  const gen = iconBtn("wand", "Tạo mật khẩu ngẫu nhiên", { kind: "plain in-input", size: 17 });
  gen.addEventListener("click", () => openGenerator({
    copySeconds: secs(),
    onUse: (value) => { pw.input.value = value; pw.input.type = "text"; bar.update(); },
  }));
  pw.actions.prepend(gen);
  const urls = h("div", { class: "multi" }, (item.urls.length ? item.urls : [""]).map((u) => urlRow(u)));
  const totpInput = h("input", { class: "input mono", value: item.totp, placeholder: "Khoá base32 (JBSW Y3DP…) hoặc otpauth://totp/…", autocomplete: "off", spellcheck: "false" });
  const totpHint = h("span", { class: "field-hint" });
  const checkTotp = () => {
    if (!totpInput.value.trim()) { totpHint.textContent = "Khoá mà trang web hiện cạnh mã QR khi bật xác thực 2 bước."; totpHint.className = "field-hint"; return; }
    try {
      const cfg = parseTotp(totpInput.value);
      totp(cfg).then((t) => { totpHint.textContent = `Mã hiện tại: ${spacedCode(t.code)} (${cfg.digits} số, ${cfg.period} giây)`; totpHint.className = "field-hint ok"; });
    } catch (err) { totpHint.textContent = err.message; totpHint.className = "field-hint bad"; }
  };
  totpInput.addEventListener("input", checkTotp);
  checkTotp();
  const fields = h("div", { class: "multi" }, item.fields.map((f) => customRow(f)));
  const notes = h("textarea", { class: "input notes-input", rows: isLogin ? 4 : 10, placeholder: isLogin ? "Ghi chú thêm (không bắt buộc)" : "Nội dung cần giữ bí mật: khoá API, mật khẩu wifi, mã khôi phục…", spellcheck: "false" }, item.notes);

  const gather = () => ({
    ...item,
    name: name.value.trim(),
    folder: folder.value.trim(),
    favorite,
    username: isLogin ? user.value.trim() : "",
    password: isLogin ? pw.input.value : "",
    urls: isLogin ? [...urls.children].map((r) => r.read()).filter(Boolean) : [],
    totp: isLogin ? totpInput.value.trim() : "",
    fields: [...fields.children].map((r) => r.read()).filter((f) => f.name || f.value),
    notes: notes.value,
  });
  const initial = gather();
  ui.editing = { entry, initial, gather };

  const saveBtn = btn("Lưu", { kind: "primary" }, "check");
  const save = async () => {
    const it = gather();
    if (!it.name) it.name = hostOf(it.urls[0] || "") || "";
    if (!it.name) { toast("Đặt tên cho mục này", "error"); name.focus(); return; }
    if (it.totp) { try { parseTotp(it.totp); } catch (err) { toast(`Khoá 2 bước: ${err.message}`, "error"); totpInput.focus(); return; } }
    saveBtn.disabled = true;
    try {
      const saved = await vault.save(entry, it);
      ui.editing = null;
      ui.selected = saved.id;
      toast(entry ? "Đã lưu" : "Đã thêm vào kho");
      renderAll();
    } catch (err) {
      saveBtn.disabled = false;
      toast(err.status === 409 ? "Mục vừa được sửa ở nơi khác: đã tải lại kho, hãy sửa lại" : err.message, "error");
      if (err.status === 409) { ui.editing = null; await vault.reload(); }
    }
  };
  saveBtn.addEventListener("click", save);
  const cancel = async () => {
    if (!(await canLeave())) return;
    if (!entry) mobile("list");
    renderDetail();
  };
  const form = h("article", { class: "detail editing" },
    h("header", { class: "d-head" },
      iconBtn("left", "Quay lại", { kind: "plain only-mobile", onclick: cancel }),
      h("div", { class: "d-title" }, h("h2", {}, entry ? "Sửa mục" : isLogin ? "Thêm đăng nhập" : "Thêm ghi chú bảo mật"),
        h("div", { class: "d-meta" }, h("span", { class: "chip" }, icon(isLogin ? "globe" : "note", 13), isLogin ? "Đăng nhập" : "Ghi chú bảo mật"))),
      h("div", { class: "d-actions" }, fav)),
    h("section", { class: "card form" },
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Tên"), name),
      h("label", { class: "field" }, h("span", { class: "field-label" }, "Thư mục"), folder, folderList),
      isLogin && h("label", { class: "field" }, h("span", { class: "field-label" }, "Tên đăng nhập"), user),
      isLogin && h("label", { class: "field" }, h("span", { class: "field-label" }, "Mật khẩu"), pw, bar),
      isLogin && h("div", { class: "field" }, h("span", { class: "field-label" }, "Website"), urls,
        btn("Thêm website", { kind: "ghost sm", onclick: () => { const r = urlRow(); urls.append(r); r.querySelector("input").focus(); } }, "plus")),
      isLogin && h("label", { class: "field" }, h("span", { class: "field-label" }, "Xác thực 2 bước (TOTP)"), totpInput, totpHint)),
    h("section", { class: "card form" },
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Trường thêm"), fields,
        btn("Thêm trường", { kind: "ghost sm", onclick: () => { const r = customRow(); fields.append(r); r.querySelector("input").focus(); } }, "plus"),
        h("span", { class: "field-hint" }, "Ví dụ Tenant ID, khoá API, mã PIN. Bấm hình con mắt để che trường bí mật như mật khẩu.")),
      h("label", { class: "field" }, h("span", { class: "field-label" }, isLogin ? "Ghi chú" : "Nội dung"), notes)),
    h("footer", { class: "form-foot" },
      h("span", { class: "muted small" }, navigator.platform.startsWith("Mac") ? "⌘S để lưu · Esc để huỷ" : "Ctrl S để lưu · Esc để huỷ"),
      h("span", { class: "grow" }),
      btn("Huỷ", { onclick: cancel }),
      saveBtn));
  form.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); save(); }
    else if (e.key === "Escape" && !document.querySelector("dialog[open]") && !document.querySelector(".popover")) { e.preventDefault(); cancel(); }
  });
  fill(V.detail, form);
  V.detail.scrollTop = 0;
  name.focus();
}

// ---- keyboard ----------------------------------------------------------------------------------------------
document.addEventListener("keydown", (e) => {
  if (!V || !vault.isOpen() || document.querySelector("dialog[open]")) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "");
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (ui.view !== "vault") backToVault().then(() => V.search.focus());
    else { mobile("list"); V.search.focus(); V.search.select(); }
  } else if (e.key === "/" && !typing && ui.view === "vault") {
    e.preventDefault();
    V.search.focus();
  }
});
