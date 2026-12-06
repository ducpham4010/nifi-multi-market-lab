// CSV import and export. Import reads password lists exported by Chrome/Edge, Firefox, Bitwarden (and this app's own
// CSV, which uses Bitwarden's columns), or any CSV with recognisable column names.

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export function toCsv(rows) {
  const quote = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `${rows.map((r) => r.map(quote).join(",")).join("\r\n")}\r\n`;
}

const BITWARDEN = ["folder", "favorite", "type", "name", "notes", "fields", "reprompt", "login_uri", "login_username",
  "login_password", "login_totp"];

const ALIASES = {
  name: ["name", "title", "tên", "ten", "account", "site name"],
  url: ["url", "uri", "website", "web site", "login_uri", "login url", "địa chỉ", "hostname", "origin_url"],
  username: ["username", "user name", "user", "login", "email", "login_username", "tên đăng nhập", "tai khoan", "tài khoản"],
  password: ["password", "pass", "login_password", "mật khẩu", "mat khau"],
  notes: ["notes", "note", "comment", "comments", "extra", "ghi chú", "ghi chu"],
  folder: ["folder", "group", "grouping", "category", "thư mục", "thu muc"],
  totp: ["totp", "otp", "login_totp", "otpauth", "2fa"],
  favorite: ["favorite", "fav", "yêu thích"],
  type: ["type"],
  fields: ["fields"],
};

function hostOf(url) {
  try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, ""); } catch { return ""; }
}

// rows (parseCsv output, first row = header) -> {format, items: [item fields], skipped}
export function importRows(rows) {
  if (rows.length < 1) throw new Error("File trống");
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = {};
  for (const [field, names] of Object.entries(ALIASES)) {
    const i = header.findIndex((h) => names.includes(h));
    if (i >= 0) col[field] = i;
  }
  if (col.password == null && col.notes == null) {
    throw new Error("Không nhận ra file: cần một cột tên password (hoặc login_password, mật khẩu)");
  }
  const format = BITWARDEN.every((h) => header.includes(h)) ? "Bitwarden / Password Manager"
    : header.includes("httprealm") ? "Firefox"
    : ["name", "url", "username", "password"].every((h) => header.includes(h)) ? "Chrome / Edge"
    : "CSV";
  const items = [];
  let skipped = 0;
  for (const r of rows.slice(1)) {
    const get = (f) => (col[f] == null ? "" : (r[col[f]] ?? "").trim());
    const raw = (f) => (col[f] == null ? "" : r[col[f]] ?? "");
    const urls = get("url") ? get("url").split(/[\n,]\s*(?=[a-z][a-z0-9+.-]*:\/\/)/i).map((u) => u.trim()).filter(Boolean) : [];
    const isNote = get("type").toLowerCase() === "note" || (!raw("password") && !get("username") && !urls.length);
    const name = get("name") || hostOf(urls[0] || "") || get("username") || "";
    if (!name && !raw("password") && !raw("notes")) { skipped += 1; continue; }
    const fields = get("fields")
      ? get("fields").split(/\r?\n/).map((line) => {
        const i = line.indexOf(":");
        return i > 0 ? { name: line.slice(0, i).trim(), value: line.slice(i + 1).trim(), hidden: false } : null;
      }).filter(Boolean)
      : [];
    items.push({
      type: isNote ? "note" : "login",
      name: name || "Không tên",
      folder: get("folder"),
      favorite: ["1", "true", "yes", "x"].includes(get("favorite").toLowerCase()),
      username: isNote ? "" : get("username"),
      password: isNote ? "" : raw("password"),
      urls: isNote ? [] : urls,
      totp: isNote ? "" : get("totp"),
      notes: raw("notes").replace(/\r\n/g, "\n"),
      fields,
    });
  }
  return { format, items, skipped };
}

// Items -> Bitwarden-style CSV (other managers read it, and so does this app's import).
export function exportCsv(items) {
  const rows = [BITWARDEN];
  for (const it of items) {
    rows.push([
      it.folder || "", it.favorite ? "1" : "", it.type === "note" ? "note" : "login", it.name || "", it.notes || "",
      (it.fields || []).map((f) => `${f.name}: ${f.value}`).join("\n"), "0", (it.urls || []).join(","),
      it.username || "", it.password || "", it.totp || "",
    ]);
  }
  return toCsv(rows);
}
