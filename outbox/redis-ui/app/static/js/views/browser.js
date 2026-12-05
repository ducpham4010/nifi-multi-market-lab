// Key browser: SCAN list (flat or tree by ":") on the left, the selected key on the right.
import {
  KIND_NAME, api, btn, confirmDialog, copyText, debounce, emptyState, field, fill, fmt, h, icon, iconBtn, isBin,
  keyId, keyQuery, kindChip, modal, prefs, qs, seg, show, spinner, toast,
} from "../lib.js";
import { createKeyDialog, renderContent } from "../keyview.js";

const TYPES = ["", "string", "hash", "list", "set", "zset", "stream", "ReJSON-RL", "TSDB-TYPE", "vectorset"];
const TYPE_LABEL = { "": "Mọi kiểu", "ReJSON-RL": "json", "TSDB-TYPE": "timeseries" };
const GLOB = /[*?[\]]/;
const MAX_LISTED = 5000;     // "Quét hết" stops once this many keys match: the filter is too wide to list them all

export function create(ctx) {
  const el = h("section", { class: "browser" });
  const state = {
    match: "", type: "", mode: prefs.get("key-mode", "list"), keys: new Map(), cursor: "0", done: false,
    loading: false, error: false, selected: null, expanded: new Set(), seq: 0, detailSeq: 0, ttlTimer: null,
    scanned: 0,        // keys SCAN has looked at so far (about 1000 per call, whatever the filter)
    exact: null,       // the key named exactly like the filter text, looked up by name (SCAN may take long to reach it)
    scanAll: 0,        // id of the running "Quét hết" loop, 0 when none
  };

  // ---- left pane ------------------------------------------------------------------------------------------
  const filter = h("input", { type: "search", placeholder: "Lọc key: demo:driver:* hoặc gõ một phần tên", spellcheck: false, autocapitalize: "none", "aria-label": "Lọc key" });
  const typeSel = h("select", { "aria-label": "Kiểu dữ liệu" }, TYPES.map((t) => h("option", { value: t }, TYPE_LABEL[t] ?? t)));
  const modeSeg = seg([{ value: "list", icon: "list", title: "Danh sách" }, { value: "tree", icon: "tree", title: "Cây thư mục (theo dấu :)" }],
    state.mode, (m) => { state.mode = m; prefs.set("key-mode", m); drawList(); }, "Cách hiện");
  const summary = h("div", { class: "keys-summary" });
  const list = h("div", { class: "key-list", role: "listbox", "aria-label": "Key", tabindex: "0" });
  const moreBtn = btn("Tải thêm", { size: "sm", onclick: () => load(false) }, "down");
  const allBtn = btn("Quét hết", { size: "sm", kind: "primary", onclick: () => scanAll() }, "search");
  const stopBtn = btn("Dừng quét", { size: "sm", onclick: () => { state.scanAll = 0; drawList(); } }, "x");
  const foot = h("div", { class: "keys-foot" }, moreBtn, allBtn, stopBtn);
  const pane = h("aside", { class: "keys-pane" },
    h("div", { class: "keys-tools" },
      h("div", { class: "search-box" }, icon("search", 16), filter),
      h("div", { class: "row" }, typeSel, modeSeg,
        iconBtn("refresh", "Tải lại danh sách", { onclick: () => load(true) }),
        iconBtn("plus", "Tạo key", { kind: "primary-ish", onclick: () => newKey() }))),
    summary, list, foot);
  const detail = h("div", { class: "detail-pane" });
  el.append(pane, detail);

  // Key counts (INFO keyspace) may arrive after the first page: redraw the "đã quét x/y" line then.
  window.addEventListener("dbschange", () => { if (!el.hidden && ctx.conn && !state.loading && !state.error) drawList(); });
  filter.addEventListener("input", debounce(() => { state.match = filter.value.trim(); load(true); }, 350));
  filter.addEventListener("keydown", (e) => { if (e.key === "Enter") { state.match = filter.value.trim(); load(true); } });
  typeSel.addEventListener("change", () => { state.type = typeSel.value; load(true); });
  list.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...list.querySelectorAll(".key-row")];
    const i = rows.findIndex((r) => r.getAttribute("aria-selected") === "true");
    const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
    if (next) { e.preventDefault(); next.click(); next.scrollIntoView({ block: "nearest" }); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !el.closest("[hidden]") && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      filter.focus();
    }
  });

  const base = () => `/api/c/${encodeURIComponent(ctx.conn.id)}`;
  const pattern = () => (!state.match ? "" : GLOB.test(state.match) ? state.match : `*${state.match}*`);

  // One request scans for up to half a second (server side); true when its keys made it to the list.
  async function load(reset) {
    if (!ctx.conn) return false;
    const seq = ++state.seq;
    if (reset) {
      state.keys = new Map();
      state.cursor = "0";
      state.done = false;
      state.scanned = 0;
      state.exact = null;
      state.scanAll = 0;
      fill(list, spinner("Đang quét key…"));
    }
    state.loading = true;
    state.error = false;
    drawFoot();
    try {
      const params = { db: ctx.db, cursor: state.cursor, match: pattern(), type: state.type, count: 300 };
      if (reset && state.match) params.exact = state.match;
      const r = await api(`${base()}/keys?${qs(params)}`);
      if (seq !== state.seq) return false;
      for (const k of r.keys) state.keys.set(keyId(k.key), k);
      if (reset) state.exact = r.exact || null;
      state.cursor = r.cursor;
      state.done = r.cursor === "0";
      state.scanned += r.scanned;
      state.loading = false;
      drawList();
      return true;
    } catch (e) {
      if (seq !== state.seq) return false;
      state.error = true;
      state.scanAll = 0;
      fill(list, emptyState("plugOff", "Không đọc được key", e.message,
        btn("Thử lại", { onclick: () => load(true) }, "refresh"), h("a", { class: "btn", href: "#/ket-noi" }, "Xem kết nối")));
      fill(summary);
      return false;
    } finally {
      if (seq === state.seq) { state.loading = false; drawFoot(); }
    }
  }

  // Keep scanning until the end of the database (or MAX_LISTED matches, or "Dừng quét").
  async function scanAll() {
    if (state.scanAll || state.done) return;
    const run = Date.now();
    state.scanAll = run;
    drawList();
    while (state.scanAll === run && !state.done && state.keys.size < MAX_LISTED) {
      if (!(await load(false))) break;
    }
    if (state.scanAll !== run) return;      // stopped, or a new filter started over
    state.scanAll = 0;
    drawList();
    if (!state.done) toast(`Đã dừng ở ${fmt.num(state.keys.size)} key khớp: thu hẹp bộ lọc để xem hết`, "info");
  }

  const filtering = () => Boolean(pattern() || state.type);

  // How far SCAN got: {done, scanned, total, pct}. `total` (INFO keyspace) is missing until the db list loads.
  function progress() {
    const total = ctx.dbs?.keyspace?.[ctx.db]?.keys ?? (ctx.dbs ? 0 : null);
    if (state.done) return { done: true, scanned: total ?? state.scanned, total };
    const scanned = total ? Math.min(state.scanned, total) : state.scanned;
    return { done: false, scanned, total, pct: total ? Math.min(99, Math.floor((scanned / total) * 100)) : null };
  }

  function scannedText(p) {
    return p.total ? `${p.pct || "<1"}% (${fmt.num(p.scanned)}/${fmt.num(p.total)} key)` : `khoảng ${fmt.num(p.scanned)} key`;
  }

  function drawSummary(count) {
    const p = progress();
    if (!filtering()) {
      fill(summary,
        h("span", {}, `${fmt.num(count)} key`),
        p.total != null && h("span", { class: "grow", style: { textAlign: "right" } }, `${fmt.num(p.total)} trong db${ctx.db}`));
      return;
    }
    fill(summary,
      h("span", {}, `${fmt.num(count)} key khớp`),
      h("span", { class: "grow", style: { textAlign: "right" } },
        p.done ? `đã quét hết${p.total ? ` ${fmt.num(p.total)} key` : ""}` : `đã quét ${scannedText(p)}`),
      !p.done && p.pct != null && h("span", { class: "scan-bar", "aria-hidden": "true" }, h("i", { style: { width: `${Math.max(p.pct, 1)}%` } })));
  }

  function drawFoot() {
    foot.hidden = state.error || state.done;
    moreBtn.hidden = Boolean(state.scanAll);
    allBtn.hidden = Boolean(state.scanAll) || !filtering();
    stopBtn.hidden = !state.scanAll;
    moreBtn.disabled = allBtn.disabled = state.loading;
    moreBtn.querySelector("span").textContent = filtering() ? "Quét tiếp" : "Tải thêm";
  }

  // Drop a key from the list (deleted, renamed, gone).
  function forget(key) {
    state.keys.delete(keyId(key));
    if (state.exact && keyId(state.exact.key) === keyId(key)) state.exact = null;
  }

  const sorted = () => [...state.keys.values()].sort((a, b) => show(a.key).localeCompare(show(b.key), "vi", { numeric: true }));

  function keyRow(k, depth = 0, label = null) {
    const id = keyId(k.key);
    const text = show(k.key);
    let name;
    if (label != null) name = h("span", { class: "key-name", title: text }, label);
    else {
      const cut = text.lastIndexOf(":");
      name = h("span", { class: "key-name", title: text },
        cut > 0 && h("span", { class: "seg-dim" }, text.slice(0, cut + 1)), cut > 0 ? text.slice(cut + 1) : text);
    }
    return h("button", {
      type: "button", class: "key-row", role: "option", "aria-selected": String(state.selected === id), dataset: { id },
      style: depth ? { paddingLeft: `${10 + depth * 16}px` } : null,
      onclick: () => select(k.key),
    }, kindChip(k.kind, KIND_NAME[k.kind] + (k.type !== k.kind ? ` (${k.type})` : "")),
    isBin(k.key) && h("span", { class: "bin-tag" }, "BIN"),
    name,
    k.ttl > 0 && h("span", { class: "ttl-pill", title: `Hết hạn sau ${fmt.ttl(k.ttl)}` }, icon("clock", 12), fmt.ttlShort(k.ttl)));
  }

  function buildTree(keys) {
    const root = { children: new Map(), keys: [], count: 0 };
    for (const k of keys) {
      const parts = show(k.key).split(":");
      let node = root;
      node.count += 1;
      for (let i = 0; i < parts.length - 1; i++) {
        const path = parts.slice(0, i + 1).join(":");
        if (!node.children.has(parts[i])) node.children.set(parts[i], { name: parts[i], path, children: new Map(), keys: [], count: 0 });
        node = node.children.get(parts[i]);
        node.count += 1;
      }
      node.keys.push({ k, label: parts[parts.length - 1] || "(trống)" });
    }
    return root;
  }

  function drawTree(node, depth, out) {
    const folders = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name, "vi", { numeric: true }));
    for (const f of folders) {
      // A folder holding one key and nothing else is shown as the key itself.
      if (f.count === 1 && f.keys.length === 1 && !f.children.size) {
        out.push(keyRow(f.keys[0].k, depth, `${f.name}:${f.keys[0].label}`));
        continue;
      }
      const open = state.expanded.has(f.path);
      out.push(h("button", {
        type: "button", class: "folder-row", "aria-expanded": String(open), style: { paddingLeft: `${10 + depth * 16}px` },
        onclick: () => { if (open) state.expanded.delete(f.path); else state.expanded.add(f.path); drawList(); },
      }, icon("right", 14, "chev"), icon(open ? "folderOpen" : "folder", 16, "f"), h("span", {}, f.name || "(trống)"), h("span", { class: "count" }, fmt.num(f.count))));
      if (open) drawTree(f, depth + 1, out);
    }
    for (const { k, label } of node.keys) out.push(keyRow(k, depth, label));
  }

  function drawList() {
    const exactId = state.exact && keyId(state.exact.key);
    const keys = sorted().filter((k) => keyId(k.key) !== exactId);
    drawSummary(keys.length + (state.exact ? 1 : 0));
    drawFoot();
    // A key named exactly like the filter text comes first, found by name: SCAN alone may need the whole database.
    const pinned = state.exact ? [h("div", { class: "list-label" }, "Đúng tên"), keyRow(state.exact)] : [];
    if (!keys.length) {
      const p = progress();
      if (state.exact) {
        fill(list, pinned, h("p", { class: "list-note" }, p.done
          ? `Không có key nào khác khớp ${pattern() || "*"}.`
          : `Chưa thấy key khác khớp ${pattern() || "*"} trong ${scannedText(p)} đã quét.`));
        return;
      }
      if (!state.done) {
        fill(list, emptyState(state.scanAll ? "hourglass" : "search", state.scanAll ? "Đang quét…" : "Chưa thấy key khớp",
          `Mới quét ${scannedText(p)} của db${ctx.db}. SCAN duyệt database từng phần, nên chưa thấy chưa chắc là không có: `
          + "bấm Quét hết, hoặc gõ đúng tên key để tra thẳng."));
        return;
      }
      const emptyDb = !pattern() && !state.type;
      fill(list, emptyState(emptyDb ? "database" : "search", emptyDb ? `db${ctx.db} đang trống` : "Không có key nào khớp",
        emptyDb ? "Tạo key đầu tiên, hoặc nạp bộ dữ liệu mẫu để xem thử." : `Mẫu ${pattern() || "*"}${state.type ? `, kiểu ${TYPE_LABEL[state.type] ?? state.type}` : ""}.`,
        emptyDb && !ctx.conn.readonly && btn("Tạo dữ liệu mẫu", { kind: "primary", onclick: writeSample }, "sparkles"),
        emptyDb && h("a", { class: "btn", href: ctx.link("guide") }, icon("book", 17), h("span", {}, "Học lệnh cơ bản"))));
      return;
    }
    if (state.mode === "tree") {
      if (!state.expandedInit) {
        state.expandedInit = true;
        if (keys.length <= 60) for (const k of keys) {
          const parts = show(k.key).split(":");
          for (let i = 1; i < parts.length; i++) state.expanded.add(parts.slice(0, i).join(":"));
        }
      }
      const out = [];
      drawTree(buildTree(keys), 0, out);
      fill(list, pinned, pinned.length ? h("div", { class: "list-label" }, "Khớp bộ lọc") : null, out);
    } else {
      fill(list, pinned, pinned.length ? h("div", { class: "list-label" }, "Khớp bộ lọc") : null, keys.map((k) => keyRow(k)));
    }
  }

  async function writeSample() {
    const ok = await confirmDialog({
      title: "Tạo dữ liệu mẫu?",
      message: `Ghi khoảng 35 key tiền tố demo: vào db${ctx.db} của ${ctx.conn.name}: tài xế (hash), vị trí (GEO), điểm đánh giá (sorted set), chuyến xe, sự kiện chuyến (stream), hàng đợi điều phối (list), địa điểm (JSON) và số yêu cầu theo giờ (time series) nếu Redis có module.`,
      confirm: "Tạo dữ liệu mẫu",
    });
    if (!ok) return;
    try {
      const r = await api(`${base()}/sample`, { method: "POST", body: { db: ctx.db } });
      toast(`Đã tạo ${r.keys} key mẫu`);
      await ctx.refreshDbs();
      state.mode = "tree";
      modeSeg.set("tree");
      load(true);
    } catch (e) {
      toast(e.message, "error");
    }
  }

  // ---- right pane: one key --------------------------------------------------------------------------------
  function markSelected() {
    for (const r of list.querySelectorAll(".key-row")) r.setAttribute("aria-selected", String(r.dataset.id === state.selected));
  }

  function select(key, { replace = true } = {}) {
    state.selected = keyId(key);
    markSelected();
    el.classList.add("has-key");
    if (replace) ctx.replaceParams({ db: ctx.db, ...keyQuery(key) });
    openKey(key);
  }

  function clearSelection() {
    state.selected = null;
    clearInterval(state.ttlTimer);
    markSelected();
    el.classList.remove("has-key");
    ctx.replaceParams({ db: ctx.db });
    drawNothing();
  }

  function drawNothing() {
    fill(detail, h("div", { class: "detail" }, h("div", { class: "card" }, emptyState("key", "Chọn một key để xem",
      "Bấm một key ở cột trái để xem và sửa nội dung. Phím / để lọc, ↑ ↓ để chuyển key.",
      !ctx.conn?.readonly && btn("Tạo key", { onclick: () => newKey() }, "plus"),
      h("a", { class: "btn", href: ctx.link("cli") }, icon("terminal", 17), h("span", {}, "Mở CLI"))))));
  }

  async function openKey(key) {
    const seq = ++state.detailSeq;
    clearInterval(state.ttlTimer);
    fill(detail, spinner());
    try {
      const d = await api(`${base()}/key?${qs({ db: ctx.db, ...keyQuery(key) })}`);
      if (seq !== state.detailSeq) return;
      drawDetail(d);
      // Keep the list in step (type and TTL may have changed since the scan).
      for (const row of [state.keys.get(keyId(key)), state.exact && keyId(state.exact.key) === keyId(key) ? state.exact : null]) {
        if (row && (row.kind !== d.kind || row.ttl !== d.ttl)) { Object.assign(row, { kind: d.kind, type: d.type, ttl: d.ttl }); drawList(); }
      }
    } catch (e) {
      if (seq !== state.detailSeq) return;
      if (e.status === 404) {
        forget(key);
        drawList();
        fill(detail, h("div", { class: "detail" }, h("div", { class: "card" }, emptyState("hourglass", "Key không còn nữa", e.message,
          btn("Đóng", { onclick: clearSelection })))));
      } else {
        fill(detail, h("div", { class: "detail" }, h("div", { class: "card" }, emptyState("alert", "Không mở được key", e.message,
          btn("Thử lại", { onclick: () => openKey(key) }, "refresh")))));
      }
    }
  }

  function drawDetail(d) {
    const key = d.key;
    const ro = ctx.conn.readonly;
    const reload = () => openKey(key);
    const ttlMeta = h("button", { type: "button", class: `meta ${d.ttl > 0 ? "warn" : ""}`, title: ro ? "TTL" : "Đổi TTL",
      disabled: ro, onclick: () => ttlDialog(d) }, icon("clock", 14), h("span", {}, "TTL"), h("b", {}, fmt.ttl(d.ttl)));
    if (d.ttl > 0) {
      const ends = Date.now() + d.ttl;
      state.ttlTimer = setInterval(() => {
        const left = ends - Date.now();
        ttlMeta.querySelector("b").textContent = left > 0 ? fmt.ttl(left) : "Đã hết hạn";
        if (left <= 0) clearInterval(state.ttlTimer);
      }, 1000);
    }
    const lengthLabel = { string: "byte", hash: "trường", list: "phần tử", set: "phần tử", zset: "phần tử", stream: "bản ghi", timeseries: "mẫu", vectorset: "phần tử" }[d.kind];
    const env = {
      ctx, base: base(), db: ctx.db, key, readonly: ro, reload,
      rawUrl: `${base()}/key/raw?${qs({ db: ctx.db, ...keyQuery(key) })}`,
      async edit(op, args) {
        const r = await api(`${base()}/key/edit`, { method: "POST", body: { db: ctx.db, key, kind: d.kind, op, args } });
        return r;
      },
      items: (params) => api(`${base()}/key/items?${qs({ db: ctx.db, kind: d.kind, ...keyQuery(key), ...params })}`),
      async setValue(value) {
        await api(`${base()}/key/value`, { method: "PUT", body: { db: ctx.db, key, kind: d.kind, value } });
      },
    };
    fill(detail, h("div", { class: "detail" },
      h("div", { class: "detail-head" },
        iconBtn("left", "Về danh sách", { kind: "back-btn", onclick: clearSelection }),
        h("div", { class: "detail-title" },
          h("div", { class: "key-title" }, kindChip(d.kind, `${KIND_NAME[d.kind]} (${d.type})`), isBin(key) && h("span", { class: "bin-tag" }, "BIN"),
            h("h2", {}, show(key))),
          h("div", { class: "meta-row" },
            ttlMeta,
            d.length != null && h("span", { class: "meta" }, icon("list", 14), h("b", {}, fmt.num(d.length)), lengthLabel),
            d.memory != null && h("span", { class: "meta", title: "MEMORY USAGE" }, icon("memory", 14), h("b", {}, fmt.bytes(d.memory))),
            d.encoding && h("span", { class: "meta", title: "OBJECT ENCODING" }, icon("binary", 14), h("b", {}, d.encoding)))),
        h("div", { class: "detail-actions" },
          iconBtn("copy", "Chép tên key", { onclick: () => copyText(show(key), "Đã chép tên key") }),
          iconBtn("refresh", "Tải lại", { onclick: reload }),
          !ro && iconBtn("edit", "Đổi tên", { onclick: () => renameDialog(d) }),
          !ro && iconBtn("trash", "Xoá key", { kind: "danger", onclick: () => deleteKey(d) }))),
      renderContent(d, env)));
  }

  function ttlDialog(d) {
    const input = h("input", { type: "number", class: "mono", min: 1, value: d.ttl > 0 ? Math.ceil(d.ttl / 1000) : "", placeholder: "giây" });
    const presets = [["1 phút", 60], ["1 giờ", 3600], ["1 ngày", 86400], ["7 ngày", 604800]];
    modal({
      title: "Đặt thời gian hết hạn",
      subtitle: show(d.key),
      body: [
        field("Hết hạn sau (giây)", input, "Để trống rồi bấm Lưu: key không hết hạn nữa (PERSIST)"),
        h("div", { class: "preset-row" }, presets.map(([label, s]) => btn(label, { size: "sm", kind: "soft", onclick: () => { input.value = s; } }))),
      ],
      actions: [
        { label: "Huỷ" },
        {
          label: "Lưu", kind: "primary",
          onclick: async () => {
            const v = input.value.trim();
            if (v && !(Number(v) >= 1)) throw new Error("Số giây phải từ 1 trở lên");
            await api(`${base()}/key/ttl`, { method: "POST", body: { db: ctx.db, key: d.key, ttl: v ? Number(v) : null } });
            toast(v ? `Key hết hạn sau ${fmt.duration(Number(v), true)}` : "Key không hết hạn nữa");
            openKey(d.key);
          },
        },
      ],
    });
    input.focus();
  }

  function renameDialog(d) {
    const input = h("input", { type: "text", class: "mono", value: show(d.key), spellcheck: false });
    const overwrite = h("input", { type: "checkbox" });
    modal({
      title: "Đổi tên key",
      body: [field("Tên mới", input), h("label", { class: "check" }, overwrite, "Ghi đè nếu tên mới đã có (RENAME thay vì RENAMENX)")],
      actions: [
        { label: "Huỷ" },
        {
          label: "Đổi tên", kind: "primary",
          onclick: async () => {
            const name = input.value;
            if (!name) throw new Error("Tên mới đang trống");
            const r = await api(`${base()}/key/rename`, { method: "POST", body: { db: ctx.db, key: d.key, new: name, overwrite: overwrite.checked } });
            const row = state.keys.get(keyId(d.key)) || (state.exact && keyId(state.exact.key) === keyId(d.key) ? state.exact : null);
            forget(d.key);
            if (row) state.keys.set(keyId(r.key), { ...row, key: r.key });
            drawList();
            select(r.key);
            toast("Đã đổi tên key");
          },
        },
      ],
    });
    input.focus();
    input.select();
  }

  async function deleteKey(d) {
    const ok = await confirmDialog({
      title: "Xoá key này?",
      message: h("p", {}, "Xoá ", h("code", {}, show(d.key)), ` (${KIND_NAME[d.kind]}${d.length != null ? `, ${fmt.num(d.length)} phần tử` : ""}). Không hoàn tác được.`),
      confirm: "Xoá key", danger: true,
    });
    if (!ok) return;
    try {
      await api(`${base()}/key/delete`, { method: "POST", body: { db: ctx.db, keys: [d.key] } });
      forget(d.key);
      clearSelection();
      drawList();
      ctx.refreshDbs();
      toast("Đã xoá key");
    } catch (e) {
      toast(e.message, "error");
    }
  }

  function newKey() {
    if (ctx.conn.readonly) { toast("Kết nối chỉ đọc: không tạo được key", "error"); return; }
    createKeyDialog({
      base: base(), db: ctx.db, prefix: GLOB.test(state.match) ? state.match.replace(/[*?[\]].*$/, "") : "",
      onCreated: (key, kind) => {
        state.keys.set(keyId(key), { key, kind, type: kind, ttl: null });
        drawList();
        select(key);
        ctx.refreshDbs();
      },
      onExists: (key) => select(key),
    });
  }

  let shownFor = null;
  return {
    el,
    title: "Key",
    show(route) {
      const p = route.params;
      const key = p.has("kb") ? { b64: p.get("kb"), text: "(nhị phân)" } : p.get("k");
      const target = `${ctx.conn.id}/${ctx.db}`;
      if (route.changed || shownFor !== target) {
        shownFor = target;
        state.selected = null;
        state.expandedInit = false;
        state.expanded = new Set();
        el.classList.remove("has-key");
        load(true);
        if (key != null) select(key, { replace: false }); else drawNothing();
      } else if (key != null && keyId(key) !== state.selected) {
        select(key, { replace: false });
      }
    },
    hide() { clearInterval(state.ttlTimer); state.scanAll = 0; },
  };
}
