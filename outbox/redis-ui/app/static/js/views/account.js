// Account page: change your password, manage redis-ui accounts (not Redis ACL users), about.
import { api, btn, confirmDialog, field, fill, fmt, h, icon, iconBtn, spinner, toast } from "../lib.js";

export function create(ctx) {
  const el = h("section", {});
  const users = h("div");
  const cur = h("input", { type: "password", autocomplete: "current-password", maxlength: 200 });
  const next = h("input", { type: "password", autocomplete: "new-password", maxlength: 200, placeholder: "ít nhất 8 ký tự" });
  const next2 = h("input", { type: "password", autocomplete: "new-password", maxlength: 200 });
  const nu = h("input", { type: "text", maxlength: 40, autocapitalize: "none", spellcheck: false, placeholder: "vd. an.nguyen" });
  const np = h("input", { type: "password", autocomplete: "new-password", maxlength: 200, placeholder: "ít nhất 8 ký tự" });
  const about = h("div", { class: "card-body muted", style: { fontSize: "13px", display: "grid", gap: "6px" } });

  el.append(h("div", { class: "page" },
    h("div", { class: "page-head" }, h("div", {},
      h("h1", {}, "Tài khoản"),
      h("p", {}, "Tài khoản đăng nhập redis-ui (không phải tài khoản Redis). Mọi tài khoản đều dùng được mọi kết nối."))),
    h("div", { class: "acct-grid" },
      h("div", { style: { display: "grid", gap: "16px" } },
        h("div", { class: "card" },
          h("div", { class: "card-head" }, icon("lock", 17, "faint"), h("h3", {}, "Đổi mật khẩu")),
          h("form", { class: "card-body", style: { display: "grid", gap: "12px" }, onsubmit: changePassword },
            field("Mật khẩu hiện tại", cur), field("Mật khẩu mới", next), field("Nhập lại mật khẩu mới", next2),
            h("div", {}, h("button", { type: "submit", class: "btn primary" }, "Đổi mật khẩu")))),
        h("div", { class: "card" }, h("div", { class: "card-head" }, icon("info", 17, "faint"), h("h3", {}, "Về redis-ui"), h("span", { class: "grow" }),
          btn("Sáng/tối", { size: "sm", kind: "ghost", onclick: () => window.dispatchEvent(new Event("toggletheme")) }, "moon"),
          btn("Đăng xuất", { size: "sm", onclick: async () => {
            try { await api("/api/logout", { method: "POST" }); } catch { /* the cookie goes anyway */ }
            location.href = "/login";
          } }, "logout")), about)),
      h("div", { class: "card" },
        h("div", { class: "card-head" }, icon("users", 17, "faint"), h("h3", {}, "Tài khoản redis-ui")),
        h("div", { class: "card-body" }, users),
        h("form", { class: "card-body", style: { display: "grid", gap: "12px", borderTop: "1px solid var(--line-2)" }, onsubmit: addUser },
          h("strong", {}, "Thêm tài khoản"),
          h("div", { class: "grid-2" }, field("Tên đăng nhập", nu, "a-z 0-9 . _ -"), field("Mật khẩu", np)),
          h("div", {}, h("button", { type: "submit", class: "btn" }, icon("plus", 17), h("span", {}, "Thêm"))))))));

  async function changePassword(e) {
    e.preventDefault();
    if (next.value !== next2.value) { toast("Hai lần nhập mật khẩu mới không khớp", "error"); return; }
    try {
      await api("/api/account/password", { method: "POST", body: { current: cur.value, new: next.value } });
      cur.value = next.value = next2.value = "";
      toast("Đã đổi mật khẩu");
    } catch (ex) { toast(ex.message, "error"); }
  }

  async function addUser(e) {
    e.preventDefault();
    try {
      await api("/api/users", { method: "POST", body: { username: nu.value.trim().toLowerCase(), password: np.value } });
      toast(`Đã thêm tài khoản ${nu.value.trim().toLowerCase()}`);
      nu.value = np.value = "";
      loadUsers();
    } catch (ex) { toast(ex.message, "error"); }
  }

  async function loadUsers() {
    fill(users, spinner());
    try {
      const { items } = await api("/api/users");
      fill(users, items.map((u) => h("div", { class: "user-row" },
        h("span", { class: "avatar" }, u.name.slice(0, 2)),
        h("div", { class: "grow" }, h("strong", {}, u.name), u.name === ctx.me.user && h("span", { class: "badge accent", style: { marginLeft: "8px" } }, "Bạn"),
          h("div", { class: "faint small" }, `Tạo ${u.created_at ? fmt.time(u.created_at) : ""}${u.created_by ? ` bởi ${u.created_by}` : " (tài khoản đầu tiên)"}`)),
        u.name !== ctx.me.user && iconBtn("trash", `Xoá ${u.name}`, { kind: "danger", onclick: async () => {
          if (!await confirmDialog({ title: `Xoá tài khoản ${u.name}?`, message: "Người này không đăng nhập redis-ui được nữa.", confirm: "Xoá", danger: true })) return;
          try { await api(`/api/users/${encodeURIComponent(u.name)}`, { method: "DELETE" }); toast(`Đã xoá ${u.name}`); loadUsers(); } catch (ex) { toast(ex.message, "error"); }
        } }))));
    } catch (ex) { fill(users, h("p", { class: "faint" }, ex.message)); }
  }

  return {
    el,
    title: "Tài khoản",
    show() {
      loadUsers();
      fill(about,
        h("div", {}, "Phiên bản ", h("code", {}, ctx.me.version), ctx.me.revision && [" · ", h("code", {}, ctx.me.revision)]),
        h("div", {}, `${ctx.connections.length} kết nối đã lưu. Cấu hình và tài khoản nằm trong file redis-ui.json trên ổ dữ liệu của app.`),
        h("div", {}, "Mỗi lệnh chạy trong CLI được ghi vào log của app (tên lệnh, người chạy)."));
    },
  };
}
