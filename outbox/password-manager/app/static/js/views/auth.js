// Screens before the vault is open: first account, unlock, invite, and the "needs HTTPS" notice.
import { strength } from "../gen.js";
import { api, btn, fill, h, icon, local, secretInput, toggle } from "../lib.js";
import { logo } from "../icons.js";
import { createAccount, unlock } from "../vault.js";
import { meter } from "../widgets.js";
import { themeButton } from "./theme.js";

const MIN_LENGTH = 10;

function frame(root, ...content) {
  fill(root, h("div", { class: "auth" },
    h("div", { class: "auth-glow", "aria-hidden": "true" }),
    h("main", { class: "auth-card" },
      h("div", { class: "auth-brand" }, logo(44), h("div", {}, h("h1", {}, "Password Manager"), h("p", {}, "Mã hoá ngay trên trình duyệt của bạn"))),
      content),
    h("footer", { class: "auth-foot" },
      h("span", { class: "row" }, icon("shieldCheck", 15), "AES-256-GCM · PBKDF2 600.000 vòng · máy chủ chỉ giữ bản mã"),
      themeButton())));
}

function message(kind = "error") {
  return h("div", { class: `auth-msg ${kind}`, role: kind === "error" ? "alert" : "status", hidden: true });
}

// An error stays until the person types again.
function clearOnInput(form, msg) {
  form.addEventListener("input", () => { msg.hidden = true; });
}

function say(el, text, kind) {
  el.textContent = text || "";
  el.hidden = !text;
  if (kind) el.className = `auth-msg ${kind}`;
}

function busy(button, on, label) {
  button.disabled = on;
  button.classList.toggle("busy", on);
  if (label) button.querySelector("span").textContent = label;
}

// Master password + repeat + strength, shared by the first-account and invite screens.
function newPasswordFields() {
  const pw = secretInput({ autocomplete: "new-password", placeholder: "Ít nhất 10 ký tự", id: "new-master" });
  const again = secretInput({ autocomplete: "new-password", placeholder: "Nhập lại", id: "new-master-2" });
  const bar = meter(pw.input);
  const ack = toggle("Tôi hiểu: quên mật khẩu chính thì không ai mở được kho, kể cả quản trị viên",
    false, "Máy chủ không giữ mật khẩu chính nên không có chức năng đặt lại.");
  const check = () => {
    const v = pw.input.value;
    if ([...v].length < MIN_LENGTH) return `Mật khẩu chính cần ít nhất ${MIN_LENGTH} ký tự`;
    if (strength(v).score < 2) return "Mật khẩu chính còn yếu: thêm từ, số hoặc ký tự đặc biệt (một câu dài dễ nhớ là tốt nhất)";
    if (v !== again.input.value) return "Hai lần nhập mật khẩu chính không giống nhau";
    if (!ack.input.checked) return "Hãy xác nhận bạn đã hiểu: quên mật khẩu chính là mất dữ liệu";
    return null;
  };
  const el = [
    h("label", { class: "field" }, h("span", { class: "field-label" }, "Mật khẩu chính"), pw, bar),
    h("label", { class: "field" }, h("span", { class: "field-label" }, "Nhập lại mật khẩu chính"), again),
    h("p", { class: "auth-tip" }, icon("sparkles", 15),
      h("span", {}, "Gợi ý: một câu dài dễ nhớ, ví dụ ", h("em", {}, "“Mèo mướp ăn 3 con cá lúc 7 giờ!”"), ", mạnh hơn một từ ngắn nhiều ký tự lạ.")),
    ack,
  ];
  return { el, check, value: () => pw.input.value, focus: () => pw.input.focus() };
}

export function showSetup(root, status) {
  const user = h("input", { class: "input", autocomplete: "username", placeholder: "vd. duc.pham", id: "setup-user", autocapitalize: "off", spellcheck: "false" });
  const pw = newPasswordFields();
  const msg = message();
  const go = btn("Tạo kho", { kind: "primary block", type: "submit" }, "unlock");
  const form = h("form", { class: "auth-form", novalidate: true },
    h("div", { class: "auth-intro" }, h("h2", {}, "Tạo kho đầu tiên"),
      h("p", {}, "Tài khoản này là quản trị viên: sau đó có thể mời thêm người khác. Mỗi người có kho riêng, không ai đọc được kho của ai.")),
    h("label", { class: "field" }, h("span", { class: "field-label" }, "Tên đăng nhập"), user),
    pw.el, msg, go);
  clearOnInput(form, msg);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const problem = !/^[A-Za-z0-9][A-Za-z0-9._@-]{1,63}$/.test(user.value.trim())
      ? "Tên đăng nhập dài 2–64 ký tự: chữ không dấu, số và . _ @ -" : pw.check();
    if (problem) { say(msg, problem, "error"); return; }
    say(msg, "");
    busy(go, true, "Đang tạo khoá mã hoá…");
    try {
      await createAccount("/api/setup", { username: user.value.trim() }, pw.value(), status.iterations);
      local.set("last-user", user.value.trim());
    } catch (err) {
      say(msg, err.message, "error");
      busy(go, false, "Tạo kho");
    }
  });
  frame(root, form);
  user.focus();
}

const REASONS = {
  idle: (m) => `Kho đã tự khoá sau ${m} phút không dùng.`,
  expired: () => "Phiên đã hết hạn: hãy mở khoá lại.",
  manual: () => "Đã khoá kho.",
};

export function showLogin(root, { reason, username, lockMinutes } = {}) {
  const user = h("input", { class: "input", autocomplete: "username", id: "login-user", autocapitalize: "off", spellcheck: "false",
    value: username || local.get("last-user", "") });
  const pw = secretInput({ autocomplete: "current-password", id: "login-pass", placeholder: "Mật khẩu chính" });
  const msg = message();
  const go = btn("Mở khoá", { kind: "primary block", type: "submit" }, "unlock");
  const note = reason && REASONS[reason] ? h("div", { class: "auth-msg info" }, icon("lock", 15), REASONS[reason](lockMinutes)) : null;
  const form = h("form", { class: "auth-form", novalidate: true },
    note,
    h("label", { class: "field" }, h("span", { class: "field-label" }, "Tên đăng nhập"), user),
    h("label", { class: "field" }, h("span", { class: "field-label" }, "Mật khẩu chính"), pw),
    msg, go,
    h("p", { class: "auth-small" }, "Quên mật khẩu chính thì dữ liệu không khôi phục được. Quản trị viên chỉ có thể xoá tài khoản rồi mời lại."));
  clearOnInput(form, msg);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!user.value.trim() || !pw.input.value) { say(msg, "Nhập tên đăng nhập và mật khẩu chính", "error"); return; }
    say(msg, "");
    busy(go, true, "Đang giải mã kho…");
    try {
      await unlock(user.value.trim(), pw.input.value);
      local.set("last-user", user.value.trim());
    } catch (err) {
      say(msg, err.status === 0 || err.status >= 400 ? err.message : "Không mở được kho: dữ liệu không giải mã được", "error");
      busy(go, false, "Mở khoá");
      pw.input.select();
    }
  });
  frame(root, form);
  (user.value ? pw.input : user).focus();
}

export async function showInvite(root, token, status) {
  frame(root, h("div", { class: "auth-form" }, h("p", { class: "muted" }, "Đang kiểm tra lời mời…")));
  let invite;
  try {
    invite = await api("/api/invites/check", { method: "POST", body: { token } });
  } catch (err) {
    const back = btn("Về trang đăng nhập", { kind: "block", onclick: () => { history.replaceState(null, "", "/"); showLogin(root); } });
    frame(root, h("div", { class: "auth-form" }, h("div", { class: "auth-msg error" }, err.message), back));
    return;
  }
  const pw = newPasswordFields();
  const msg = message();
  const go = btn("Tạo tài khoản", { kind: "primary block", type: "submit" }, "unlock");
  const form = h("form", { class: "auth-form", novalidate: true },
    h("div", { class: "auth-intro" }, h("h2", {}, "Bạn được mời dùng Password Manager"),
      h("p", {}, "Tên đăng nhập: ", h("strong", {}, invite.username), ". Đặt mật khẩu chính của riêng bạn: người mời không biết và không mở được kho của bạn.")),
    pw.el, msg, go);
  clearOnInput(form, msg);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const problem = pw.check();
    if (problem) { say(msg, problem, "error"); return; }
    say(msg, "");
    busy(go, true, "Đang tạo khoá mã hoá…");
    try {
      await createAccount("/api/invites/accept", { token }, pw.value(), status.iterations);
      local.set("last-user", invite.username);
      history.replaceState(null, "", "/");
    } catch (err) {
      say(msg, err.message, "error");
      busy(go, false, "Tạo tài khoản");
    }
  });
  frame(root, form);
  pw.focus();
}

export function showInsecure(root) {
  const https = `https://${location.host}${location.pathname}`;
  frame(root, h("div", { class: "auth-form" },
    h("div", { class: "auth-msg error" }, icon("alert", 16), "Trang này cần HTTPS"),
    h("p", {}, "Trình duyệt chỉ cho mã hoá (Web Crypto) trên trang HTTPS hoặc localhost, và Password Manager mã hoá mọi thứ ngay trên trình duyệt. Trang đang mở bằng HTTP thường nên không mở được kho."),
    h("p", {}, "Mở bằng HTTPS, ví dụ ", h("code", {}, https), ", hoặc chạy app với TLS bật (mặc định)."),
    h("a", { class: "btn primary block", href: https }, icon("lock", 18), h("span", {}, "Mở bằng HTTPS"))));
}

export function showError(root, text, retry) {
  frame(root, h("div", { class: "auth-form" }, h("div", { class: "auth-msg error" }, text), btn("Thử lại", { kind: "block", onclick: retry }, "refresh")));
}
