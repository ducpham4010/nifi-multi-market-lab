// Connections page: the Redis servers this app talks to, each as a card with a live check; add/edit in a dialog.
import {
  api, btn, confirmDialog, emptyState, field, fill, h, icon, iconBtn, modal, spinner, toast, toggle,
} from "../lib.js";

const COLOR_NAMES = { blue: "Xanh dương", teal: "Xanh ngọc", green: "Xanh lá", amber: "Vàng", orange: "Cam", red: "Đỏ", pink: "Hồng", violet: "Tím", gray: "Xám" };

// redis://[user[:password]@]host[:port][/db], rediss:// = TLS
export function parseRedisUrl(text) {
  let u;
  try { u = new URL(text.trim()); } catch { return null; }
  if (u.protocol !== "redis:" && u.protocol !== "rediss:") return null;
  const db = u.pathname.replace(/^\//, "");
  return {
    host: u.hostname.replace(/^\[|\]$/g, ""),
    port: u.port ? Number(u.port) : 6379,
    username: decodeURIComponent(u.username || ""),
    password: decodeURIComponent(u.password || ""),
    db: /^\d+$/.test(db) ? Number(db) : 0,
    tls: u.protocol === "rediss:",
  };
}

export function create(ctx) {
  const el = h("section", { class: "page-view" });
  const grid = h("div", { class: "conn-grid" });
  const page = h("div", { class: "page" },
    h("div", { class: "page-head" },
      h("div", { class: "grow" },
        h("h1", {}, "Kết nối Redis"),
        h("p", {}, "Các Redis mà trang này làm việc cùng. Cấu hình lưu trên máy chủ của redis-ui, mật khẩu không bao giờ gửi ngược về trình duyệt.")),
      btn("Thêm kết nối", { kind: "primary", onclick: () => openForm(null) }, "plus")),
    grid);
  el.append(page);

  function card(c) {
    const status = h("div", { class: "conn-status" }, h("span", { class: "state" }), h("span", {}, "Đang kiểm tra…"));
    const facts = h("div", { class: "conn-facts" },
      h("span", { class: "badge" }, icon("database", 13), `db${c.db}`),
      c.username && h("span", { class: "badge", title: "Tài khoản ACL" }, icon("user", 13), c.username),
      c.has_password && h("span", { class: "badge", title: "Có mật khẩu" }, icon("key", 13), "Mật khẩu"),
      c.tls && h("span", { class: "badge accent" }, icon("shield", 13), c.tls_verify ? "TLS" : "TLS (không kiểm chứng chỉ)"),
      c.readonly && h("span", { class: "badge warn" }, icon("lock", 13), "Chỉ đọc"));
    const node = h("article", { class: `card conn-card c-${c.color}` },
      h("div", { class: "conn-card-top" },
        h("span", { class: "conn-icon" }, icon("database", 20)),
        h("div", { class: "grow", style: { minWidth: 0 } },
          h("h3", { title: c.name }, c.name),
          h("div", { class: "addr", title: `${c.host}:${c.port}` }, `${c.host}:${c.port}`)),
        iconBtn("refresh", "Kiểm tra lại", { kind: "plain sm", onclick: () => check() })),
      status,
      facts,
      h("div", { class: "conn-actions" },
        h("a", { class: "btn primary", href: `#/c/${encodeURIComponent(c.id)}/keys` }, icon("key", 17), h("span", {}, "Mở")),
        h("a", { class: "btn", href: `#/c/${encodeURIComponent(c.id)}/cli`, title: "CLI" }, icon("terminal", 17)),
        iconBtn("edit", "Sửa", { onclick: () => openForm(c) }),
        iconBtn("trash", "Xoá", { kind: "danger", onclick: () => remove(c) })));

    async function check() {
      status.className = "conn-status";
      fill(status, h("span", { class: "state" }), h("span", {}, "Đang kiểm tra…"));
      try {
        const r = await api(`/api/connections/${encodeURIComponent(c.id)}/probe`);
        if (r.ok) {
          status.className = "conn-status ok";
          fill(status, h("span", { class: "state" }),
            h("span", {}, `Redis ${r.version} · ${r.mode || ""}${r.role ? ` · ${r.role}` : ""} · ${r.keys.toLocaleString("vi-VN")} key · ${r.memory} · ${r.latency_ms} ms`));
        } else {
          status.className = "conn-status bad";
          fill(status, h("span", { class: "state" }), h("span", {}, r.error));
        }
      } catch (e) {
        status.className = "conn-status bad";
        fill(status, h("span", { class: "state" }), h("span", {}, e.message));
      }
    }
    check();
    return node;
  }

  function draw() {
    const items = ctx.connections;
    if (!items.length) {
      fill(grid);
      grid.style.display = "block";
      grid.append(h("div", { class: "card" }, emptyState("plug", "Chưa có kết nối nào",
        "Thêm Redis đầu tiên: máy chủ, cổng, tài khoản (nếu có). Dán được cả URL dạng redis://user:mật-khẩu@máy:6379/0.",
        btn("Thêm kết nối", { kind: "primary", onclick: () => openForm(null) }, "plus"))));
      return;
    }
    grid.style.display = "";
    fill(grid, items.map(card));
  }

  async function remove(c) {
    const ok = await confirmDialog({
      title: `Xoá kết nối "${c.name}"?`,
      message: "Chỉ xoá cấu hình kết nối trong redis-ui. Dữ liệu trên Redis không bị đụng tới.",
      confirm: "Xoá kết nối", danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/connections/${encodeURIComponent(c.id)}`, { method: "DELETE" });
      if (ctx.conn?.id === c.id) ctx.conn = null;
      await ctx.loadConnections();
      draw();
      toast(`Đã xoá kết nối ${c.name}`);
    } catch (e) {
      toast(e.message, "error");
    }
  }

  function openForm(c) {
    const editing = Boolean(c);
    const v = c || { name: "", host: "", port: 6379, db: 0, username: "", tls: false, tls_verify: true, readonly: false, color: "blue" };
    const name = h("input", { type: "text", value: v.name, maxlength: 60, placeholder: "vd. Redis staging" });
    const host = h("input", { type: "text", class: "mono", value: v.host, maxlength: 253, placeholder: "redis.staging.svc", autocapitalize: "none", spellcheck: false });
    const port = h("input", { type: "number", class: "mono", value: v.port, min: 1, max: 65535 });
    const db = h("input", { type: "number", class: "mono", value: v.db, min: 0, max: 10000 });
    const user = h("input", { type: "text", class: "mono", value: v.username || "", maxlength: 128, placeholder: "để trống: default", autocomplete: "off", autocapitalize: "none", spellcheck: false });
    const pass = h("input", { type: "password", class: "mono", maxlength: 1024, autocomplete: "new-password",
      placeholder: editing && c.has_password ? "•••••• (để trống: giữ mật khẩu đã lưu)" : "để trống nếu Redis không đặt mật khẩu" });
    const eye = iconBtn("eye", "Hiện mật khẩu", { kind: "plain", onclick: () => {
      const shown = pass.type === "text";
      pass.type = shown ? "password" : "text";
      fill(eye, icon(shown ? "eye" : "eyeOff", 18));
    } });
    const clearPw = editing && c.has_password ? toggle("Bỏ mật khẩu đã lưu", false, "Kết nối không gửi mật khẩu nữa") : null;
    const tls = toggle("Dùng TLS", v.tls, "Redis bật TLS (rediss://), vd. dịch vụ Redis trên cloud");
    const verify = toggle("Kiểm tra chứng chỉ của máy chủ", v.tls_verify, "Tắt khi máy chủ dùng chứng chỉ tự ký");
    const readonly = toggle("Chỉ đọc", v.readonly, "Chặn mọi lệnh ghi, xoá, đổi cấu hình (trang Key và CLI): an toàn khi xem Redis thật");
    let color = v.color || "blue";
    const swatches = h("div", { class: "swatches", role: "radiogroup", "aria-label": "Màu" },
      Object.keys(COLOR_NAMES).map((k) => h("button", {
        type: "button", class: `swatch c-${k}`, role: "radio", "aria-checked": String(k === color), title: COLOR_NAMES[k], "aria-label": COLOR_NAMES[k],
        onclick: (e) => { color = k; for (const s of swatches.children) s.setAttribute("aria-checked", String(s === e.currentTarget)); },
      })));
    const verifyRow = h("div", {}, verify);
    const syncTls = () => { verifyRow.hidden = !tls.input.checked; };
    tls.input.addEventListener("change", syncTls);
    syncTls();
    if (clearPw) clearPw.input.addEventListener("change", () => { pass.disabled = clearPw.input.checked; if (pass.disabled) pass.value = ""; });

    const url = h("input", { type: "text", class: "mono", placeholder: "redis://user:mật-khẩu@máy:6379/0 (tuỳ chọn)", autocomplete: "off", spellcheck: false });
    const applyUrl = () => {
      const p = parseRedisUrl(url.value);
      if (!p) { form.showError("URL phải có dạng redis://… hoặc rediss://…"); return; }
      form.showError("");
      host.value = p.host; port.value = p.port; db.value = p.db; user.value = p.username;
      if (p.password) pass.value = p.password;
      tls.input.checked = p.tls; syncTls();
      if (!name.value) name.value = p.host;
      url.value = "";
      toast("Đã điền theo URL", "info");
    };
    url.addEventListener("paste", () => setTimeout(applyUrl, 0));
    url.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); applyUrl(); } });

    const result = h("div", { class: "test-result" });
    const body = () => {
      const out = {
        name: name.value.trim(), host: host.value.trim(), port: Number(port.value) || 6379, db: Number(db.value) || 0,
        username: user.value.trim() || null, tls: tls.input.checked, tls_verify: verify.input.checked,
        readonly: readonly.input.checked, color,
      };
      if (clearPw?.input.checked) out.password = "";
      else if (pass.value) out.password = pass.value;
      else if (!editing) out.password = null;
      return out;
    };

    async function test(_close, button) {
      fill(result, h("span", { class: "spin" }), "Đang kết nối…");
      result.className = "test-result";
      try {
        const payload = { ...body(), id: editing ? c.id : null };
        if (!payload.host) throw new Error("Điền máy chủ (host) trước");
        const r = await api("/api/connections/test", { method: "POST", body: payload });
        if (r.ok) {
          result.className = "test-result ok";
          fill(result, icon("check", 16), `Kết nối được: Redis ${r.version} (${r.mode}), ${r.keys.toLocaleString("vi-VN")} key, ${r.latency_ms} ms`);
        } else {
          result.className = "test-result bad";
          fill(result, icon("alert", 16), r.error);
        }
      } catch (e) {
        result.className = "test-result bad";
        fill(result, icon("alert", 16), e.message);
      }
      button?.blur();
      return false;
    }

    const form = modal({
      title: editing ? `Sửa kết nối "${c.name}"` : "Thêm kết nối Redis",
      subtitle: "Redis đơn (standalone). Mật khẩu chỉ lưu trên máy chủ redis-ui.",
      wide: true,
      body: [
        h("div", { class: "form-section" },
          field("Dán URL để điền nhanh", h("div", { class: "url-paste" }, url, btn("Điền", { onclick: applyUrl })))),
        h("div", { class: "form-section" },
          h("h4", {}, "Máy chủ"),
          h("div", { class: "grid-3" },
            field("Máy chủ (host)", host, "Tên máy hoặc IP mà pod redis-ui với tới được"),
            field("Cổng", port),
            field("Database mặc định", db)),
          h("div", { class: "grid-2" },
            field("Tên hiển thị", name),
            field("Màu", swatches))),
        h("div", { class: "form-section" },
          h("h4", {}, "Xác thực"),
          h("div", { class: "grid-2" },
            field("Tên đăng nhập (ACL)", user),
            field("Mật khẩu", h("div", { class: "pw-wrap" }, pass, eye))),
          clearPw),
        h("div", { class: "form-section" },
          h("h4", {}, "Bảo mật"),
          tls, verifyRow, readonly),
        result,
      ],
      actions: [
        { label: "Kiểm tra kết nối", icon: "zap", onclick: test },
        { label: "Huỷ" },
        {
          label: editing ? "Lưu" : "Thêm kết nối", kind: "primary",
          onclick: async () => {
            const payload = body();
            if (!payload.name) payload.name = payload.host;
            if (!payload.host) throw new Error("Điền máy chủ (host)");
            const saved = editing
              ? await api(`/api/connections/${encodeURIComponent(c.id)}`, { method: "PUT", body: payload })
              : await api("/api/connections", { method: "POST", body: payload });
            await ctx.loadConnections();
            draw();
            toast(editing ? `Đã lưu ${saved.name}` : `Đã thêm ${saved.name}`);
            if (!editing) location.hash = `#/c/${encodeURIComponent(saved.id)}/keys`;
          },
        },
      ],
    });
    (editing ? name : url).focus();
  }

  return {
    el,
    title: "Kết nối",
    async show(route) {
      if (!ctx.connections.length) fill(grid, spinner());
      try { await ctx.loadConnections(); } catch (e) { toast(e.message, "error"); }
      draw();
      if (route.params.get("them") === "1" || (!ctx.connections.length && !this.prompted)) {
        this.prompted = true;
        if (route.params.get("them") === "1") ctx.replaceParams({});
        openForm(null);
      }
    },
  };
}
