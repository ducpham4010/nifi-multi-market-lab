// Login page. While redis-ui has no account yet it shows the setup form instead, which creates the first one.
import { logo } from "./icons.js";
import { $, api, fill, h } from "./lib.js";

const box = $("#login");
const params = new URLSearchParams(location.search);
const next = (() => {
  const n = params.get("next") || "/";
  return n.startsWith("/") && !n.startsWith("//") ? n + location.hash : "/";
})();

function brand(subtitle) {
  return h("div", { class: "login-brand" }, logo(44),
    h("div", {}, h("h1", {}, "Redis UI"), h("p", {}, subtitle)));
}

function form({ setup }) {
  const user = h("input", { type: "text", name: "username", autocomplete: "username", required: true, autocapitalize: "none", spellcheck: false,
    placeholder: setup ? "vd. admin" : "", maxlength: 40 });
  const pass = h("input", { type: "password", name: "password", required: true, maxlength: 200,
    autocomplete: setup ? "new-password" : "current-password", placeholder: setup ? "ít nhất 8 ký tự" : "" });
  const pass2 = setup && h("input", { type: "password", autocomplete: "new-password", required: true, maxlength: 200 });
  const remember = !setup && h("input", { type: "checkbox", name: "remember" });
  const err = h("div", { class: "dialog-error", role: "alert", hidden: true });
  const submit = h("button", { type: "submit", class: "btn primary" }, setup ? "Tạo tài khoản và vào trang" : "Đăng nhập");

  const el = h("form", {
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      err.hidden = true;
      if (setup && pass.value !== pass2.value) {
        err.textContent = "Hai lần nhập mật khẩu không khớp";
        err.hidden = false;
        return;
      }
      submit.disabled = true;
      try {
        await api(setup ? "/api/setup" : "/api/login", {
          method: "POST",
          body: { username: user.value.trim().toLowerCase(), password: pass.value, ...(setup ? {} : { remember: remember.checked }) },
        });
        location.href = next;
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
        submit.disabled = false;
        if (ex.status === 409 && setup) setTimeout(() => location.reload(), 1500);
      }
    },
  },
  h("label", { class: "field" }, h("span", { class: "field-label" }, "Tên đăng nhập"), user,
    setup && h("span", { class: "field-hint" }, "Chữ thường không dấu, số và . _ -")),
  h("label", { class: "field" }, h("span", { class: "field-label" }, "Mật khẩu"), pass),
  setup && h("label", { class: "field" }, h("span", { class: "field-label" }, "Nhập lại mật khẩu"), pass2),
  remember && h("label", { class: "check" }, remember, "Ghi nhớ đăng nhập 30 ngày"),
  err,
  submit);
  return { el, focus: () => user.focus() };
}

async function start() {
  let needed = false;
  try {
    ({ needed } = await api("/api/setup"));
  } catch { /* show the login form */ }
  const f = form({ setup: needed });
  fill(box,
    brand(needed ? "Lần đầu mở trang: tạo tài khoản quản trị" : "Duyệt key, chạy lệnh, theo dõi Redis"),
    needed && h("div", { class: "notice info" },
      "Chưa có tài khoản nào. Tài khoản này đăng nhập redis-ui (không phải tài khoản Redis); thêm tài khoản khác ở trang Tài khoản."),
    f.el,
    h("p", { class: "login-foot" }, "Kết nối Redis cấu hình ngay trên trang sau khi đăng nhập."));
  f.focus();
}

start();
