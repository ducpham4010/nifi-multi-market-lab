// Settings: security (auto-lock, clipboard, master password), import/export, activity, users (administrators), about.
import { exportCsv, importRows, parseCsv } from "../csv.js";
import { strength } from "../gen.js";
import {
  api, btn, confirmDialog, copy, download, emptyState, field, fill, fmt, h, icon, iconBtn, modal, secretInput,
  select, spinner, toast, toggle,
} from "../lib.js";
import * as vault from "../vault.js";
import { meter } from "../widgets.js";

const TABS = [
  ["security", "Bảo mật", "shield"],
  ["import", "Nhập / Xuất", "upload"],
  ["activity", "Hoạt động", "activity"],
  ["users", "Người dùng", "users", true],
  ["about", "Giới thiệu", "info"],
];

export function renderSettings(el, tab, nav) {
  const admin = vault.state.user?.is_admin;
  const tabs = TABS.filter((t) => !t[3] || admin);
  const body = h("div", { class: "s-body" });
  fill(el, h("div", { class: "settings" },
    h("header", { class: "s-head" },
      iconBtn("left", "Về kho", { kind: "plain", onclick: nav.back }),
      h("h2", {}, "Cài đặt"),
      h("span", { class: "grow" })),
    h("nav", { class: "tabs", role: "tablist" }, tabs.map(([id, label, ic]) => h("button", {
      type: "button", role: "tab", class: `tab ${id === tab ? "active" : ""}`, "aria-selected": String(id === tab),
      onclick: () => nav.go(id),
    }, icon(ic, 16), h("span", {}, label)))),
    body));
  const draw = { security, import: importExport, activity, users, about }[tab] || security;
  draw(body);
}

const card = (title, text, ...content) => h("section", { class: "card s-card" },
  h("div", { class: "s-card-head" }, h("h3", {}, title), text && h("p", { class: "muted" }, text)), content);

// ---- security ----------------------------------------------------------------------------------------------
function security(body) {
  const p = vault.state.prefs;
  const save = async (changes) => {
    try { await vault.setPrefs(changes); toast("Đã lưu"); } catch (err) { toast(err.message, "error"); }
  };
  const lock = select([[1, "1 phút"], [5, "5 phút"], [15, "15 phút"], [30, "30 phút"], [60, "1 giờ"], [240, "4 giờ"]],
    p.lock_minutes, (v) => save({ lock_minutes: Number(v) }));
  const clip = select([[0, "Không xoá"], [15, "15 giây"], [30, "30 giây"], [60, "1 phút"], [120, "2 phút"]],
    p.clipboard_seconds, (v) => save({ clipboard_seconds: Number(v) }));

  const cur = secretInput({ autocomplete: "current-password" });
  const next = secretInput({ autocomplete: "new-password", placeholder: "Ít nhất 10 ký tự" });
  const again = secretInput({ autocomplete: "new-password" });
  const bar = meter(next.input);
  const go = btn("Đổi mật khẩu chính", { kind: "primary" }, "key");
  go.addEventListener("click", async () => {
    const v = next.input.value;
    const problem = !cur.input.value ? "Nhập mật khẩu chính hiện tại"
      : [...v].length < 10 ? "Mật khẩu chính mới cần ít nhất 10 ký tự"
      : strength(v).score < 2 ? "Mật khẩu chính mới còn yếu"
      : v !== again.input.value ? "Hai lần nhập mật khẩu mới không giống nhau"
      : v === cur.input.value ? "Mật khẩu mới trùng mật khẩu hiện tại" : null;
    if (problem) { toast(problem, "error"); return; }
    go.disabled = true;
    go.querySelector("span").textContent = "Đang đổi…";
    try {
      await vault.changeMaster(cur.input.value, v);
      for (const w of [cur, next, again]) w.input.value = "";
      bar.update();
      toast("Đã đổi mật khẩu chính. Các phiên ở nơi khác đã bị đăng xuất");
    } catch (err) {
      toast(err.message, "error");
    } finally {
      go.disabled = false;
      go.querySelector("span").textContent = "Đổi mật khẩu chính";
    }
  });
  fill(body,
    card("Tự khoá", "Khoá thì khoá giải mã bị xoá khỏi bộ nhớ trang; mở lại cần mật khẩu chính. Tải lại trang hoặc đóng tab cũng khoá.",
      h("div", { class: "grid2" },
        field("Khoá kho sau khi không dùng", lock),
        field("Xoá mật khẩu đã chép khỏi clipboard sau", clip, "Áp dụng cho mật khẩu, mã 2 bước và trường bí mật."))),
    card("Đổi mật khẩu chính", "Các mục không phải mã hoá lại: chỉ khoá của kho được bọc lại bằng mật khẩu mới. Bản sao lưu đã xuất trước đó vẫn mở bằng mật khẩu cũ.",
      h("div", { class: "grid2" },
        field("Mật khẩu chính hiện tại", cur),
        h("span"),
        h("label", { class: "field" }, h("span", { class: "field-label" }, "Mật khẩu chính mới"), next, bar),
        field("Nhập lại mật khẩu mới", again)),
      h("div", { class: "s-actions" }, go)));
}

// ---- import / export ---------------------------------------------------------------------------------------
async function askPassword({ title, text, label = "Mật khẩu chính", confirmLabel, check, extra }) {
  return new Promise((resolve) => {
    const pw = secretInput({ autocomplete: "current-password" });
    let result = null;
    const dlg = modal({
      title,
      body: h("div", { class: "stack" }, text && h("p", {}, text), field(label, pw), extra),
      actions: [{ label: "Huỷ" }, {
        label: confirmLabel, kind: "primary", submit: true,
        onclick: async () => {
          if (!pw.input.value) throw new Error(`Nhập ${label.toLowerCase()}`);
          const ok = await check(pw.input.value);
          if (ok !== true) throw new Error(ok || "Sai mật khẩu");
          result = pw.input.value;
        },
      }],
      onclose: () => resolve(result),
    });
    setTimeout(() => pw.input.focus(), 30);
    return dlg;
  });
}

const stamp = () => new Date().toISOString().slice(0, 10);

function importExport(body) {
  const file = h("input", { type: "file", accept: ".csv,.json,text/csv,application/json", class: "offscreen", id: "import-file" });
  const result = h("div", { class: "import-result" });
  file.addEventListener("change", async () => {
    const f = file.files[0];
    file.value = "";
    if (!f) return;
    if (f.size > 30 * 1024 * 1024) { toast("File quá lớn (tối đa 30 MB)", "error"); return; }
    const text = await f.text();
    try {
      if (/\.json$/i.test(f.name) || text.trimStart().startsWith("{")) await importBackup(f.name, text, result);
      else await importCsv(f.name, text, result);
    } catch (err) { toast(err.message, "error"); }
  });
  const pick = btn("Chọn file CSV hoặc bản sao lưu .json", { kind: "primary", onclick: () => file.click() }, "upload");

  const backupBtn = btn("Tải bản sao lưu mã hoá (.json)", { kind: "primary" }, "download");
  backupBtn.addEventListener("click", async () => {
    const ok = await askPassword({ title: "Tải bản sao lưu mã hoá", confirmLabel: "Tải xuống",
      text: "File chứa các mục ở dạng mã hoá, mở lại bằng mật khẩu chính hiện tại (trên máy này hoặc một cài đặt khác của Password Manager).",
      check: async (pw) => (await vault.verifyMaster(pw)) || "Sai mật khẩu chính" });
    if (!ok) return;
    download(`password-manager-${vault.state.user.username}-${stamp()}.json`, await vault.encryptedBackup(), "application/json");
    toast("Đã tải bản sao lưu");
  });
  const csvBtn = btn("Xuất CSV không mã hoá", { kind: "danger-ghost" }, "alert");
  csvBtn.addEventListener("click", async () => {
    const ack = toggle("Tôi hiểu file này chứa mọi mật khẩu ở dạng chữ rõ", false, "Ai mở được file là đọc được hết. Xoá file ngay sau khi dùng.");
    const ok = await askPassword({ title: "Xuất CSV không mã hoá", confirmLabel: "Xuất CSV", extra: ack,
      text: "Dùng khi chuyển sang trình quản lý mật khẩu khác. Cột theo định dạng Bitwarden (đa số trình quản lý đọc được).",
      check: async (pw) => (!ack.input.checked ? "Hãy xác nhận ô bên dưới" : (await vault.verifyMaster(pw)) || "Sai mật khẩu chính") });
    if (!ok) return;
    const items = vault.items().filter((e) => e.item).map((e) => e.item);
    download(`password-manager-${stamp()}.csv`, exportCsv(items), "text/csv;charset=utf-8");
    toast(`Đã xuất ${fmt.count(items.length)} mục`);
  });

  fill(body,
    card("Nhập", "Đọc file mật khẩu xuất từ trình duyệt hoặc trình quản lý khác. Mục trùng với mục đã có (cùng tên, tài khoản, mật khẩu, website) được bỏ qua.",
      h("ul", { class: "how" },
        h("li", {}, h("strong", {}, "Chrome / Edge: "), "Cài đặt → Mật khẩu (Trình quản lý mật khẩu) → Cài đặt → Xuất mật khẩu."),
        h("li", {}, h("strong", {}, "Firefox: "), "about:logins → ⋯ → Xuất mật khẩu."),
        h("li", {}, h("strong", {}, "Bitwarden: "), "Công cụ → Xuất kho → định dạng .csv."),
        h("li", {}, h("strong", {}, "Password Manager: "), "bản sao lưu .json (cần mật khẩu chính lúc xuất) hoặc CSV.")),
      h("div", { class: "s-actions" }, pick, file),
      result,
      h("p", { class: "field-hint" }, "Nhập xong, hãy xoá file CSV gốc: nó chứa mật khẩu ở dạng chữ rõ.")),
    card("Xuất", null,
      h("div", { class: "export-grid" },
        h("div", { class: "export-opt" }, icon("shieldCheck", 22),
          h("div", {}, h("strong", {}, "Bản sao lưu mã hoá"), h("p", { class: "muted" }, "Nên tải định kỳ và cất ở nơi khác. An toàn để lưu: không có mật khẩu chính thì không đọc được.")),
          backupBtn),
        h("div", { class: "export-opt warn" }, icon("alert", 22),
          h("div", {}, h("strong", {}, "CSV không mã hoá"), h("p", { class: "muted" }, "Chỉ dùng khi chuyển sang công cụ khác.")),
          csvBtn))));
}

function previewImport(source, format, items, extra, result) {
  const folder = h("input", { class: "input", placeholder: "Giữ thư mục trong file", list: "import-folders" });
  const logins = items.filter((i) => i.type !== "note").length;
  modal({
    title: "Nhập vào kho",
    body: h("div", { class: "stack" },
      h("p", {}, "Đọc được ", h("strong", {}, fmt.count(items.length)), ` mục từ ${source} (${format}): ${fmt.count(logins)} đăng nhập, ${fmt.count(items.length - logins)} ghi chú.`),
      extra,
      field("Đưa tất cả vào thư mục", folder, "Để trống: giữ thư mục ghi trong file (nếu có)."),
      h("datalist", { id: "import-folders" }, vault.folders().map((f) => h("option", { value: f })))),
    actions: [{ label: "Huỷ" }, {
      label: `Nhập ${fmt.count(items.length)} mục`, kind: "primary", icon: "upload", submit: true,
      onclick: async (_, button) => {
        const target = folder.value.trim();
        const list = target ? items.map((i) => ({ ...i, folder: target })) : items;
        const label = button.querySelector("span");
        const res = await vault.importItems(list, (done, total) => { label.textContent = `Đang nhập ${done}/${total}…`; });
        const text = !res.added ? `Không có mục mới: ${fmt.count(res.duplicates)} mục đã có trong kho.`
          : `Đã nhập ${fmt.count(res.added)} mục` + (res.duplicates ? `, bỏ qua ${fmt.count(res.duplicates)} mục đã có.` : ".");
        fill(result, h("div", { class: `notice ${res.added ? "ok" : "warn"}` }, icon(res.added ? "check" : "info", 16), text));
        toast(text, res.added ? "ok" : "info");
      },
    }],
  });
}

async function importCsv(name, text, result) {
  const { format, items, skipped } = importRows(parseCsv(text));
  if (!items.length) throw new Error("File không có mục nào");
  previewImport(name, format, items, skipped ? h("p", { class: "muted" }, `Bỏ qua ${skipped} dòng trống.`) : null, result);
}

async function importBackup(name, text, result) {
  let backup = null;
  const ok = await askPassword({
    title: "Mở bản sao lưu", label: "Mật khẩu chính lúc xuất file", confirmLabel: "Mở",
    text: `File ${name}: nhập mật khẩu chính của tài khoản đã xuất file này.`,
    check: async (pw) => {
      try { backup = await vault.readBackup(text, pw); return true; } catch (err) { return err.message; }
    },
  });
  if (!ok || !backup) return;
  if (!backup.items.length) throw new Error("Bản sao lưu không có mục nào");
  previewImport(name, `bản sao lưu của ${backup.username}, ${fmt.datetime(Date.parse(backup.exportedAt))}`, backup.items,
    backup.failed ? h("p", { class: "notice warn" }, `${backup.failed} mục không giải mã được, sẽ bỏ qua.`) : null, result);
}

// ---- activity ----------------------------------------------------------------------------------------------
const EVENTS = {
  login: ["unlock", "Mở khoá kho", ""],
  login_failed: ["alert", "Sai mật khẩu chính khi mở khoá", "warn"],
  login_blocked: ["lock", "Tạm chặn mở khoá: sai quá nhiều lần", "bad"],
  password_changed: ["key", "Đổi mật khẩu chính", ""],
  password_failed: ["alert", "Sai mật khẩu chính khi đổi mật khẩu", "warn"],
  account_created: ["userPlus", "Tạo tài khoản", ""],
  invite_created: ["userPlus", "Mời người dùng", ""],
  user_deleted: ["trash", "Xoá tài khoản", ""],
};

function browserOf(ua) {
  if (!ua) return "";
  const b = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : /curl|python|httpx|Go-http/i.test(ua) ? "Script" : "Khác";
  const os = /Windows/.test(ua) ? "Windows" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS"
    : /Android/.test(ua) ? "Android" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${b} · ${os}` : b;
}

async function activity(body) {
  fill(body, spinner());
  let events;
  try { ({ events } = await api("/api/account/events")); } catch (err) { fill(body, h("div", { class: "notice bad" }, err.message)); return; }
  fill(body, card("Hoạt động gần đây", "Các lần mở khoá, nhập sai và thay đổi tài khoản của bạn (500 sự kiện gần nhất).",
    events.length ? h("ul", { class: "events" }, events.map((e) => {
      const [ic, label, tone] = EVENTS[e.kind] || ["info", e.kind, ""];
      return h("li", { class: `event ${tone}` },
        h("span", { class: "event-ic" }, icon(ic, 16)),
        h("span", { class: "event-main" }, h("strong", {}, label, e.detail ? `: ${e.detail}` : ""),
          h("small", {}, [browserOf(e.agent), e.ip].filter(Boolean).join(" · "))),
        h("time", { title: fmt.datetime(e.at * 1000) }, fmt.ago(e.at * 1000)));
    })) : emptyState("activity", "Chưa có hoạt động")));
}

// ---- users (administrators) --------------------------------------------------------------------------------
async function users(body) {
  fill(body, spinner());
  let data;
  try { data = await api("/api/users"); } catch (err) { fill(body, h("div", { class: "notice bad" }, err.message)); return; }
  const me = vault.state.user;
  const name = h("input", { class: "input", placeholder: "vd. binh.tran", autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
  const admin = toggle("Quản trị viên", false, "Được mời và xoá người dùng khác");
  const invite = btn("Tạo link mời", { kind: "primary" }, "userPlus");
  invite.addEventListener("click", async () => {
    if (!name.value.trim()) { toast("Nhập tên đăng nhập của người được mời", "error"); return; }
    try {
      const res = await api("/api/invites", { method: "POST", body: { username: name.value.trim(), is_admin: admin.input.checked } });
      const link = `${location.origin}/#/moi/${res.token}`;
      modal({
        title: "Link mời đã sẵn sàng",
        body: h("div", { class: "stack" },
          h("p", {}, "Gửi link này cho ", h("strong", {}, res.invite.username), " qua kênh riêng. Link dùng được một lần, hết hạn sau 72 giờ. Người được mời tự đặt mật khẩu chính: bạn không biết và không mở được kho của họ."),
          h("div", { class: "linkbox" }, h("code", {}, link), iconBtn("copy", "Chép link", { kind: "plain", onclick: () => copy(link, "Đã chép link mời") }))),
        actions: [{ label: "Xong", kind: "primary", submit: true }],
        onclose: () => users(body),
      });
    } catch (err) { toast(err.message, "error"); }
  });
  const del = async (u) => {
    if (!(await confirmDialog({ title: "Xoá tài khoản?", danger: true, confirm: "Xoá tài khoản",
      message: h("p", {}, "Xoá ", h("strong", {}, u.username), ` cùng ${fmt.count(u.items)} mục trong kho của họ. Không khôi phục được.`) }))) return;
    try { await api(`/api/users/${u.id}`, { method: "DELETE" }); toast("Đã xoá tài khoản"); users(body); } catch (err) { toast(err.message, "error"); }
  };
  const revoke = async (i) => {
    try { await api(`/api/invites/${i.id}`, { method: "DELETE" }); toast("Đã huỷ lời mời"); users(body); } catch (err) { toast(err.message, "error"); }
  };
  fill(body,
    card("Người dùng", "Mỗi người có kho và mật khẩu chính riêng. Quản trị viên không đọc được kho của người khác.",
      h("div", { class: "table-wrap" }, h("table", { class: "table" },
        h("thead", {}, h("tr", {}, ["Tên đăng nhập", "Vai trò", "Số mục", "Mở khoá gần nhất", "Tạo lúc", ""].map((t) => h("th", {}, t)))),
        h("tbody", {}, data.users.map((u) => h("tr", {},
          h("td", {}, h("strong", {}, u.username), u.id === me.id ? h("span", { class: "chip sm" }, "bạn") : null),
          h("td", {}, u.is_admin ? "Quản trị viên" : "Thành viên"),
          h("td", {}, fmt.count(u.items)),
          h("td", {}, u.last_login ? fmt.ago(u.last_login * 1000) : "–"),
          h("td", {}, fmt.date(u.created_at * 1000)),
          h("td", { class: "right" }, u.id !== me.id ? iconBtn("trash", `Xoá ${u.username}`, { kind: "plain danger", onclick: () => del(u) }) : null))))))),
    card("Mời người dùng", "Tạo link mời dùng một lần. Người được mời mở link, tự đặt mật khẩu chính.",
      h("div", { class: "grid2" }, field("Tên đăng nhập", name), admin),
      h("div", { class: "s-actions" }, invite),
      data.invites.length ? h("div", { class: "stack" }, h("h4", {}, "Lời mời đang chờ"),
        data.invites.map((i) => h("div", { class: "invite" },
          icon("clock", 16), h("span", { class: "grow" }, h("strong", {}, i.username), i.is_admin ? " (quản trị viên)" : "",
            h("small", {}, ` · hết hạn ${fmt.ago(i.expires_at * 1000)}`)),
          btn("Huỷ", { kind: "sm", onclick: () => revoke(i) })))) : null));
}

// ---- about -------------------------------------------------------------------------------------------------
async function about(body) {
  let status = {};
  try { status = await api("/api/status"); } catch { /* shown without version */ }
  fill(body,
    card("Cách Password Manager giữ bí mật", null,
      h("ol", { class: "how" },
        h("li", {}, "Mật khẩu chính đi qua PBKDF2-SHA256 600.000 vòng ngay trên trình duyệt, cho ra khoá chính. Mật khẩu chính không bao giờ được gửi đi."),
        h("li", {}, "Từ khoá chính tách ra hai khoá: khoá xác thực (gửi lên để đăng nhập, máy chủ chỉ giữ mã băm) và khoá bọc (không rời trình duyệt)."),
        h("li", {}, "Khoá bọc mở khoá của kho (AES-256 ngẫu nhiên, tạo lúc lập tài khoản). Khoá của kho mã hoá từng mục bằng AES-256-GCM."),
        h("li", {}, "Máy chủ chỉ lưu bản mã. Không có mật khẩu chính thì không ai đọc được, kể cả quản trị viên hay người lấy được file dữ liệu.")),
      h("p", { class: "notice warn" }, icon("alert", 16), "Quên mật khẩu chính là mất dữ liệu. Hãy tải bản sao lưu mã hoá định kỳ.")),
    card("Phiên bản", null,
      h("dl", { class: "kv" },
        h("dt", {}, "Phiên bản"), h("dd", {}, `${status.version || "?"}${status.revision ? ` (${status.revision})` : ""}`),
        h("dt", {}, "Số vòng PBKDF2"), h("dd", {}, fmt.count(vault.state.kdf?.iterations || 0)),
        h("dt", {}, "Chứng chỉ HTTPS"), h("dd", {}, status.self_signed
          ? h("span", {}, "Tự ký. ", h("a", { href: "/tls/cert.pem", download: "password-manager.crt" }, "Tải chứng chỉ"), " rồi đặt là tin cậy trên máy để trình duyệt hết cảnh báo.")
          : "Do người cài đặt cung cấp"))));
}
