// Server overview: headline numbers, live charts (polled every 3 s while the page is open), keyspace, busiest
// commands, modules, slow log, clients, and every INFO field.
import { lineChart } from "../chart.js";
import { api, btn, emptyState, fill, fmt, h, icon, spinner } from "../lib.js";

const POLL_MS = 3000;
const KEEP = 100;            // points per chart: 5 minutes

function stat(iconName, label, value, sub, extra) {
  return h("div", { class: "card stat" },
    h("div", { class: "stat-label" }, icon(iconName, 16), label),
    h("div", { class: "stat-value" }, value),
    sub && h("div", { class: "stat-sub" }, sub),
    extra);
}

function table(head, rows, empty = "Trống") {
  return h("div", { class: "table-wrap" }, h("table", { class: "data" },
    h("thead", {}, h("tr", {}, head.map(([label, cls]) => h("th", { class: cls || "" }, label)))),
    h("tbody", {}, rows.length ? rows : h("tr", {}, h("td", { colspan: head.length, class: "faint", style: { textAlign: "center", padding: "22px" } }, empty)))));
}

export function create(ctx) {
  const el = h("section", {});
  const page = h("div", { class: "page" });
  el.append(page);
  let timer = null;
  let seq = 0;
  let series = { ops: [], memory: [], clients: [], net: [] };
  let charts = null;
  let nowEls = null;

  const base = () => `/api/c/${encodeURIComponent(ctx.conn.id)}`;

  function stop() { clearInterval(timer); timer = null; }

  async function poll() {
    const cid = ctx.conn?.id;
    try {
      const m = await api(`${base()}/metrics`);
      if (cid !== ctx.conn?.id || !charts) return;
      const push = (name, v) => { series[name].push({ t: m.t, v }); if (series[name].length > KEEP) series[name].shift(); };
      push("ops", m.ops);
      push("memory", m.memory);
      push("clients", m.clients);
      push("net", (m.in_kbps || 0) + (m.out_kbps || 0));
      charts.ops.update(series.ops);
      charts.memory.update(series.memory);
      nowEls.ops.textContent = fmt.num(m.ops);
      nowEls.memory.textContent = fmt.bytes(m.memory);
    } catch { /* the next poll tries again */ }
  }

  async function load() {
    const mySeq = ++seq;
    stop();
    fill(page, spinner("Đang đọc INFO…"));
    let o;
    try {
      o = await api(`${base()}/overview`);
    } catch (e) {
      if (mySeq !== seq) return;
      fill(page, h("div", { class: "card" }, emptyState("plugOff", "Không đọc được thông tin server", e.message,
        btn("Thử lại", { onclick: load }, "refresh"), h("a", { class: "btn", href: "#/ket-noi" }, "Xem kết nối"))));
      return;
    }
    if (mySeq !== seq) return;
    draw(o);
    series = { ops: [], memory: [], clients: [], net: [] };
    poll();
    timer = setInterval(poll, POLL_MS);
  }

  function draw(o) {
    const info = o.info;
    const server = info.server || {}, mem = info.memory || {}, stats = info.stats || {}, clients = info.clients || {};
    const persistence = info.persistence || {}, repl = info.replication || {};
    const keyspace = Object.entries(info.keyspace || {}).filter(([, v]) => typeof v === "object")
      .map(([db, v]) => ({ db: Number(db.slice(2)), ...v })).sort((a, b) => a.db - b.db);
    const totalKeys = keyspace.reduce((s, d) => s + (d.keys || 0), 0);
    const totalExp = keyspace.reduce((s, d) => s + (d.expires || 0), 0);
    const hits = stats.keyspace_hits || 0, misses = stats.keyspace_misses || 0;
    const hitRate = hits + misses ? (hits / (hits + misses)) * 100 : null;
    const maxmem = mem.maxmemory || 0;
    const usedPct = maxmem ? (mem.used_memory / maxmem) * 100 : null;

    charts = {
      ops: lineChart({ format: (v) => fmt.num(v), label: "Lệnh/giây", integer: true }),
      memory: lineChart({ format: (v) => fmt.bytes(v), label: "Bộ nhớ", bytes: true }),
    };
    nowEls = { ops: h("span", {}, fmt.num(stats.instantaneous_ops_per_sec)), memory: h("span", {}, fmt.bytes(mem.used_memory)) };

    const top = Array.isArray(o.commands) ? o.commands : [];
    const maxCalls = Math.max(1, ...top.map((c) => c.calls));
    const modules = Array.isArray(o.modules) ? o.modules : [];
    const slow = Array.isArray(o.slowlog) ? o.slowlog : [];
    const cl = Array.isArray(o.clients) ? o.clients : [];

    fill(page,
      h("div", { class: "page-head" },
        h("div", { class: "grow" },
          h("h1", {}, "Tổng quan"),
          h("p", {}, `${ctx.conn.name} · ${ctx.conn.host}:${ctx.conn.port} · Redis ${server.redis_version} (${server.redis_mode}), ${server.os || ""}`)),
        btn("Làm mới", { onclick: load }, "refresh")),
      h("div", { class: "stats" },
        stat("server", "Phiên bản", server.redis_version, `${server.redis_mode} · ${repl.role || "?"}${repl.connected_slaves ? ` · ${repl.connected_slaves} replica` : ""}`),
        stat("clock", "Đã chạy", fmt.duration(server.uptime_in_seconds), server.uptime_in_seconds != null ? `từ ${fmt.time(Date.now() - server.uptime_in_seconds * 1000)}` : ""),
        stat("memory", "Bộ nhớ", fmt.bytes(mem.used_memory),
          maxmem ? `${fmt.dec(usedPct)}% của ${fmt.bytes(maxmem)} · ${mem.maxmemory_policy}` : `không giới hạn · đỉnh ${mem.used_memory_peak_human}`,
          maxmem ? h("div", { class: `meter ${usedPct > 90 ? "danger" : usedPct > 75 ? "warn" : ""}` }, h("i", { style: { width: `${Math.min(100, usedPct)}%` } })) : null),
        stat("users", "Client", fmt.num(clients.connected_clients), `${fmt.num(clients.blocked_clients || 0)} đang chờ lệnh chặn`),
        stat("zap", "Lệnh mỗi giây", fmt.num(stats.instantaneous_ops_per_sec), `tổng ${fmt.num(stats.total_commands_processed)} lệnh`),
        stat("target", "Tỉ lệ đọc trúng", hitRate == null ? "–" : `${fmt.dec(hitRate)}%`, `${fmt.num(hits)} trúng · ${fmt.num(misses)} trượt`),
        stat("key", "Số key", fmt.num(totalKeys), `${fmt.num(totalExp)} có TTL · ${fmt.num(stats.expired_keys)} đã hết hạn · ${fmt.num(stats.evicted_keys)} bị đẩy ra`)),
      h("div", { class: "ov-grid" },
        h("div", { class: "card chart-card" },
          h("div", { class: "card-head" }, icon("zap", 17, "faint"), h("h3", {}, "Lệnh mỗi giây"), h("span", { class: "now" }, nowEls.ops, h("small", {}, " lệnh/s"))),
          charts.ops),
        h("div", { class: "card chart-card" },
          h("div", { class: "card-head" }, icon("memory", 17, "faint"), h("h3", {}, "Bộ nhớ đã dùng"), h("span", { class: "now" }, nowEls.memory)),
          charts.memory)),
      h("div", { class: "ov-grid three" },
        h("div", { class: "card" },
          h("div", { class: "card-head" }, icon("activity", 17, "faint"), h("h3", {}, "Lệnh dùng nhiều nhất"), h("span", { class: "grow" }), h("span", { class: "faint small" }, "từ lúc server chạy")),
          Array.isArray(o.commands)
            ? table([["Lệnh"], ["Số lần"], ["TB mỗi lệnh", "num"]], top.map((c) => h("tr", {},
              h("td", { class: "mono" }, c.name),
              h("td", {}, h("div", { class: "bar-cell" }, h("span", { class: "mono", style: { minWidth: "64px" } }, fmt.num(c.calls)),
                h("span", { class: "bar", title: `${fmt.num(c.calls)} lần` }, h("i", { style: { width: `${(c.calls / maxCalls) * 100}%` } })))),
              h("td", { class: "num mono" }, `${fmt.dec(c.usec_per_call, 2)} µs`))))
            : h("div", { class: "card-body faint" }, o.commands.error)),
        h("div", { style: { display: "grid", gap: "16px", alignContent: "start" } },
          h("div", { class: "card" },
            h("div", { class: "card-head" }, icon("database", 17, "faint"), h("h3", {}, "Database có dữ liệu")),
            table([["DB"], ["Key", "num"], ["Có TTL", "num"], [""]], keyspace.map((d) => h("tr", {},
              h("td", { class: "mono" }, `db${d.db}`), h("td", { class: "num mono" }, fmt.num(d.keys)), h("td", { class: "num mono" }, fmt.num(d.expires)),
              h("td", { class: "acts", style: { width: "1%" } }, h("a", { class: "btn sm ghost", href: ctx.link("keys", { db: d.db }) }, "Xem key")))), "Chưa có key nào")),
          h("div", { class: "card" },
            h("div", { class: "card-head" }, icon("layers", 17, "faint"), h("h3", {}, "Module")),
            h("div", { class: "card-body" }, Array.isArray(o.modules)
              ? (modules.length ? h("div", { class: "chips" }, modules.map((m) => h("span", { class: "mod-chip" }, h("strong", {}, m.name), h("code", {}, fmt.modver(m.ver)))))
                : h("span", { class: "faint" }, "Không có module"))
              : h("span", { class: "faint" }, o.modules.error))),
          h("div", { class: "card" },
            h("div", { class: "card-head" }, icon("history", 17, "faint"), h("h3", {}, "Lưu xuống đĩa")),
            h("div", { class: "card-body", style: { display: "grid", gap: "6px", fontSize: "13px" } },
              h("div", { class: "row" }, h("span", { class: "grow muted" }, "AOF"), persistence.aof_enabled ? h("span", { class: "badge ok" }, "bật") : h("span", { class: "badge" }, "tắt"),
                persistence.aof_enabled ? h("span", { class: "faint small" }, `lần ghi lại cuối: ${persistence.aof_last_bgrewrite_status}`) : null),
              h("div", { class: "row" }, h("span", { class: "grow muted" }, "RDB"),
                h("span", { class: "faint small" }, persistence.rdb_last_save_time ? `lưu cuối ${fmt.time(persistence.rdb_last_save_time * 1000)}` : "–"),
                h("span", { class: "badge" }, `${fmt.num(persistence.rdb_changes_since_last_save)} thay đổi chưa lưu`))))),
      ),
      h("div", { class: "card", style: { marginBottom: "16px" } },
        h("div", { class: "card-head" }, icon("hourglass", 17, "faint"), h("h3", {}, "Slow log"), h("span", { class: "grow" }),
          h("span", { class: "faint small" }, `lệnh chậm hơn ngưỡng slowlog-log-slower-than`)),
        Array.isArray(o.slowlog)
          ? table([["Lúc"], ["Thời gian", "num"], ["Lệnh"], ["Client"]], slow.map((s) => h("tr", {},
            h("td", { class: "mono", style: { whiteSpace: "nowrap" } }, fmt.time(s.time * 1000)),
            h("td", { class: "num mono" }, `${fmt.num(s.us)} µs`),
            h("td", { class: "cell" }, s.args.join(" ")),
            h("td", { class: "mono faint" }, s.name || s.client))), "Chưa có lệnh chậm")
          : h("div", { class: "card-body faint" }, o.slowlog.error)),
      h("div", { class: "card", style: { marginBottom: "16px" } },
        h("div", { class: "card-head" }, icon("users", 17, "faint"), h("h3", {}, "Client đang kết nối"), h("span", { class: "grow" }),
          Array.isArray(o.clients) && h("span", { class: "faint small" }, `${cl.length} kết nối`)),
        Array.isArray(o.clients)
          ? table([["Địa chỉ"], ["Tên"], ["Thư viện"], ["DB", "num"], ["Tuổi", "num"], ["Rảnh", "num"], ["Lệnh cuối"]], cl.map((c) => h("tr", {},
            h("td", { class: "mono" }, c.addr), h("td", { class: "mono" }, c.name || h("span", { class: "faint" }, "–")),
            h("td", { class: "mono faint" }, [c["lib-name"], c["lib-ver"]].filter(Boolean).join(" ") || "–"),
            h("td", { class: "num mono" }, c.db), h("td", { class: "num" }, fmt.duration(c.age)), h("td", { class: "num" }, fmt.duration(c.idle)),
            h("td", { class: "mono" }, c.cmd))))
          : h("div", { class: "card-body faint" }, o.clients.error)),
      infoSections(info));
  }

  function infoSections(info) {
    const search = h("input", { type: "search", placeholder: "Tìm trường INFO, vd. memory, aof, connected", style: { maxWidth: "340px" } });
    const box = h("div", { class: "info-sections" });
    const drawSections = () => {
      const q = search.value.trim().toLowerCase();
      fill(box, Object.entries(info).map(([name, fields]) => {
        const rows = Object.entries(fields).filter(([k, v]) => !q || name.includes(q) || k.toLowerCase().includes(q) || String(JSON.stringify(v)).toLowerCase().includes(q));
        if (!rows.length) return null;
        return h("details", { open: Boolean(q) },
          h("summary", {}, icon("right", 15), name, h("small", {}, `${rows.length} trường`)),
          h("dl", { class: "kv" }, rows.map(([k, v]) => [h("dt", {}, k),
            h("dd", {}, typeof v === "object" ? Object.entries(v).map(([a, b]) => `${a}=${b}`).join(", ") : String(v))])));
      }));
    };
    search.addEventListener("input", drawSections);
    drawSections();
    return h("div", { class: "card" },
      h("div", { class: "card-head" }, icon("info", 17, "faint"), h("h3", {}, "Toàn bộ INFO"), h("span", { class: "grow" }), search),
      box);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stop();
    else if (!el.hidden && charts && !timer) { poll(); timer = setInterval(poll, POLL_MS); }
  });

  return {
    el,
    title: "Tổng quan",
    show() { load(); },
    hide() { stop(); charts = null; },
  };
}
