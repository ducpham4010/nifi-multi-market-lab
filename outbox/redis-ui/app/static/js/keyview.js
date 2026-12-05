// Content of one key, by type: viewers and editors. env (from views/browser.js): {base, db, key, readonly,
// reload(), edit(op, args), items(params), setValue(value)}.
import { lineChart } from "./chart.js";
import {
  KIND_LABEL, KIND_NAME, api, btn, copyLater, copyText, debounce, fetchText, emptyState, field, fill, fmt, h, icon, iconBtn, isBin, kindChip,
  modal, seg, show, toast,
} from "./lib.js";

const GLOB = /[*?[\]]/;
const LONG = 280;

// ---- small pieces ------------------------------------------------------------------------------------------
function valueNode(v, { clamp = true } = {}) {
  const text = show(v);
  const bin = isBin(v);
  if (text === "") return h("span", { class: "faint" }, "(rỗng)");
  const long = clamp && (text.length > LONG || text.split("\n").length > 4);
  const body = h("span", { class: long ? "clamp" : "" }, text);
  const out = [bin && h("span", { class: "bin-tag", title: "Không phải UTF-8: hiện \\x.. cho byte lạ" }, "BIN"), body];
  if (long) {
    const more = h("button", { type: "button", class: "more-link", onclick: () => {
      const open = body.classList.toggle("clamp");
      more.textContent = open ? "Xem thêm" : "Thu gọn";
    } }, "Xem thêm");
    out.push(h("div", {}, more));
  }
  return out;
}

// Two clicks to delete: the first arms the button (red) for 2.5 s.
function deleteBtn(run, label = "Xoá") {
  const b = iconBtn("trash", label, { kind: "plain sm danger" });
  let timer = null;
  b.addEventListener("click", async () => {
    if (!b.classList.contains("armed")) {
      b.classList.add("armed");
      b.title = "Bấm lần nữa để xoá";
      timer = setTimeout(() => { b.classList.remove("armed"); b.title = label; }, 2500);
      return;
    }
    clearTimeout(timer);
    b.disabled = true;
    try {
      await run();
    } catch (e) {
      toast(e.message, "error");
      b.disabled = false;
      b.classList.remove("armed");
    }
  });
  return b;
}

function autoGrow(ta) {
  const grow = () => { ta.style.height = "auto"; ta.style.height = `${Math.min(ta.scrollHeight + 2, 320)}px`; };
  ta.addEventListener("input", grow);
  requestAnimationFrame(grow);
  return ta;
}

function searchBox(placeholder, onSearch) {
  const input = h("input", { type: "search", placeholder, spellcheck: false, autocapitalize: "none" });
  const run = () => { const v = input.value.trim(); onSearch(!v ? "" : GLOB.test(v) ? v : `*${v}*`); };
  input.addEventListener("input", debounce(run, 400));
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
  return h("div", { class: "search-box" }, icon("search", 15), input);
}

export function highlightJson(text) {
  const out = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],])/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) {
      out.push(h("span", { class: m[2] ? "json-key" : "json-str" }, m[1]));
      if (m[2]) out.push(h("span", { class: "json-punct" }, m[2]));
    } else if (m[3]) out.push(h("span", { class: "json-num" }, m[3]));
    else if (m[4]) out.push(h("span", { class: "json-lit" }, m[4]));
    else out.push(h("span", { class: "json-punct" }, m[5]));
    last = re.lastIndex;
  }
  out.push(text.slice(last));
  return out;
}

function bytesOf(v) {
  if (isBin(v)) return Uint8Array.from(atob(v.b64), (c) => c.charCodeAt(0));
  return new TextEncoder().encode(v ?? "");
}

function hexDump(bytes, limit = 65536) {
  const lines = [];
  const n = Math.min(bytes.length, limit);
  for (let i = 0; i < n; i += 16) {
    const row = bytes.slice(i, Math.min(i + 16, n));
    const hex = [...row].map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(47, " ");
    const ascii = [...row].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : "·")).join("");
    lines.push(`${i.toString(16).padStart(8, "0")}  ${hex}  ${ascii}`);
  }
  if (bytes.length > limit) lines.push(`… còn ${fmt.num(bytes.length - limit)} byte`);
  return h("span", { class: "hex" }, lines.join("\n") || "(rỗng)");
}

function card(tools, ...body) {
  return h("div", { class: "card content-card" }, tools && h("div", { class: "content-tools" }, tools), body);
}

function loadMore(cursor, onclick) {
  if (!cursor) return null;
  return h("div", { class: "load-more" }, btn("Tải thêm", { size: "sm", onclick }, "down"));
}

function roNote(env) {
  return env.readonly ? h("span", { class: "badge warn" }, icon("lock", 12), "Chỉ đọc") : null;
}

// ---- entry point -------------------------------------------------------------------------------------------
export function renderContent(d, env) {
  switch (d.kind) {
    case "string": return stringView(d, env);
    case "json": return jsonView(d, env);
    case "hash": return hashView(d, env);
    case "list": return listView(d, env);
    case "set": return setView(d, env);
    case "zset": return zsetView(d, env);
    case "stream": return streamView(d, env);
    case "timeseries": return tsView(d, env);
    case "vectorset": case "bloom": case "cuckoo": case "topk": case "cms": case "tdigest": return infoView(d, env);
    default:
      return card(null, emptyState("help", `Kiểu ${d.type}`, "Trang chưa có cách hiện kiểu dữ liệu này. Dùng CLI để đọc và sửa."));
  }
}

// ---- string ------------------------------------------------------------------------------------------------
const COPY_MAX = 16 * 1024 * 1024;   // bytes: a longer value goes through "Tải về" rather than the clipboard
function stringView(d, env) {
  const value = d.value;
  const bin = isBin(value);
  const text = show(value);
  let parsed;
  if (!bin && /^\s*[[{]/.test(text)) { try { parsed = JSON.parse(text); } catch { parsed = undefined; } }
  let mode = parsed !== undefined ? "json" : bin ? "hex" : "text";
  const body = h("div");
  const modes = [{ value: "text", label: "Văn bản", icon: "text" }];
  if (parsed !== undefined) modes.push({ value: "json", label: "JSON", icon: "braces" });
  modes.push({ value: "hex", label: "Hex", icon: "binary" });
  const why = env.readonly ? "Kết nối chỉ đọc" : bin ? "Giá trị nhị phân: sửa bằng CLI" : d.truncated ? "Giá trị dài, chỉ hiện một phần: sửa bằng CLI" : null;
  const editBtn = btn("Sửa", { size: "sm", disabled: Boolean(why), title: why || "Sửa giá trị (giữ TTL)", onclick: () => drawEdit() }, "edit");
  // A long value reached the page cut (MAX_STRING): copy and download fetch the whole of it (/key/raw).
  const copyValue = () => {
    if (!d.truncated) return copyText(text, "Đã chép giá trị");
    if (bin) return toast("Giá trị nhị phân: bấm Tải về để lấy đủ từng byte", "info");
    if (d.length > COPY_MAX) return toast(`Giá trị dài ${fmt.bytes(d.length)}, quá lớn để chép: bấm Tải về`, "info");
    return copyLater(() => fetchText(env.rawUrl), `Đã chép toàn bộ ${fmt.bytes(d.length)}`);
  };
  const ext = parsed !== undefined ? "json" : bin ? "bin" : "txt";
  const fileName = `${show(d.key).replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(0, 100) || "value"}.${ext}`;
  const tools = [seg(modes, mode, (m) => { mode = m; drawView(); }, "Cách hiện"), h("span", { class: "grow" }), roNote(env),
    iconBtn("copy", d.truncated ? `Chép toàn bộ giá trị (${fmt.bytes(d.length)})` : "Chép giá trị", { kind: "sm", onclick: copyValue }),
    h("a", { class: "icon-btn sm", href: env.rawUrl, download: fileName, title: `Tải về (${fmt.bytes(d.length)})`, "aria-label": "Tải về" }, icon("download", 18)),
    editBtn];

  function drawView() {
    editBtn.hidden = false;
    let content;
    if (mode === "json") content = highlightJson(JSON.stringify(parsed, null, 2));
    else if (mode === "hex") content = hexDump(bytesOf(value));
    else content = text === "" ? h("span", { class: "faint" }, "(chuỗi rỗng)") : text;
    fill(body,
      d.truncated && h("div", { class: "notice", style: { margin: "12px 12px 0" } }, icon("alert", 16),
        `Giá trị dài ${fmt.bytes(d.length)}: trang chỉ hiện ${fmt.bytes(bytesOf(value).length)} đầu. Nút chép và tải về vẫn lấy đủ cả giá trị.`),
      h("pre", { class: "value-view" }, content));
  }

  function drawEdit() {
    editBtn.hidden = true;
    const ta = h("textarea", { spellcheck: false }, text);
    const save = btn("Lưu", { kind: "primary", size: "sm" }, "check");
    const doSave = async () => {
      save.disabled = true;
      try {
        await env.setValue(ta.value);
        toast("Đã lưu giá trị");
        env.reload();
      } catch (e) {
        toast(e.message, "error");
        save.disabled = false;
      }
    };
    save.addEventListener("click", doSave);
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) doSave(); if (e.key === "Escape") drawView(); });
    fill(body, h("div", { class: "value-edit" }, ta,
      h("div", { class: "edit-foot" }, save, btn("Huỷ", { size: "sm", onclick: drawView }),
        parsed !== undefined && btn("Định dạng JSON", { size: "sm", kind: "ghost", onclick: () => {
          try { ta.value = JSON.stringify(JSON.parse(ta.value), null, 2); } catch (e) { toast(`JSON lỗi: ${e.message}`, "error"); }
        } }, "braces"),
        parsed !== undefined && btn("Gọn lại", { size: "sm", kind: "ghost", onclick: () => {
          try { ta.value = JSON.stringify(JSON.parse(ta.value)); } catch (e) { toast(`JSON lỗi: ${e.message}`, "error"); }
        } }),
        h("span", { class: "grow" }), h("span", { class: "faint small" }, h("kbd", {}, "⌘/Ctrl"), " + ", h("kbd", {}, "Enter"), " để lưu · TTL giữ nguyên"))));
    ta.focus();
  }

  drawView();
  return card(tools, body);
}

// ---- RedisJSON ---------------------------------------------------------------------------------------------
function jsonView(d, env) {
  let pretty = d.value;
  try { pretty = JSON.stringify(JSON.parse(d.value), null, 2); } catch { /* show as is */ }
  const body = h("div");
  const editBtn = btn("Sửa", { size: "sm", disabled: env.readonly, onclick: () => drawEdit() }, "edit");
  const tools = [h("span", { class: "badge" }, `Gốc: ${d.json_type || "?"}`), h("span", { class: "grow" }), roNote(env),
    iconBtn("copy", "Chép JSON", { kind: "sm", onclick: () => copyText(pretty, "Đã chép JSON") }), editBtn];
  const drawView = () => { editBtn.hidden = false; fill(body, h("pre", { class: "value-view" }, highlightJson(pretty))); };
  function drawEdit() {
    editBtn.hidden = true;
    const ta = h("textarea", { spellcheck: false }, pretty);
    const save = btn("Lưu", { kind: "primary", size: "sm" }, "check");
    const doSave = async () => {
      try { JSON.parse(ta.value); } catch (e) { toast(`JSON không hợp lệ: ${e.message}`, "error"); return; }
      save.disabled = true;
      try { await env.setValue(ta.value); toast("Đã lưu JSON"); env.reload(); } catch (e) { toast(e.message, "error"); save.disabled = false; }
    };
    save.addEventListener("click", doSave);
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) doSave(); if (e.key === "Escape") drawView(); });
    fill(body, h("div", { class: "value-edit" }, ta, h("div", { class: "edit-foot" }, save, btn("Huỷ", { size: "sm", onclick: drawView }),
      h("span", { class: "grow" }), h("span", { class: "faint small" }, "Ghi cả tài liệu bằng JSON.SET key $"))));
    ta.focus();
  }
  drawView();
  return card(tools, body);
}

// ---- tables (hash, list, set, zset) ------------------------------------------------------------------------
// A table whose rows can be edited in place. spec: {cols: [{label, cls}], cells(item) -> [nodes], editor(item|null)
// -> {cells: [nodes], save() -> Promise}, remove(item) -> Promise, canEdit(item)}
function editableTable(spec, env) {
  const tbody = h("tbody");
  const table = h("table", { class: "data" },
    h("thead", {}, h("tr", {}, spec.cols.map((c) => h("th", { class: c.cls || "" }, c.label)), h("th", {}))),
    tbody);
  const rowOf = (item) => {
    const tr = h("tr", {}, spec.cells(item));
    const acts = h("td", { class: "acts" },
      spec.copy && iconBtn("copy", "Chép", { kind: "plain sm", onclick: () => copyText(spec.copy(item)) }),
      !env.readonly && spec.editor && spec.canEdit(item) && iconBtn("edit", "Sửa", { kind: "plain sm", onclick: () => edit(tr, item) }),
      !env.readonly && spec.remove && deleteBtn(async () => { await spec.remove(item); tr.remove(); toast("Đã xoá"); }));
    tr.append(acts);
    return tr;
  };
  const edit = (tr, item) => {
    const ed = spec.editor(item);
    const save = iconBtn("check", "Lưu", { kind: "sm" });
    const cancel = iconBtn("x", "Huỷ", { kind: "plain sm" });
    const row = h("tr", { class: "editing" }, ed.cells, h("td", { class: "acts" }, save, cancel));
    const doSave = async () => {
      save.disabled = true;
      try {
        const updated = await ed.save();
        toast(item ? "Đã lưu" : "Đã thêm");
        if (updated === "reload") { env.reload(); return; }
        row.replaceWith(rowOf(updated));
      } catch (e) {
        toast(e.message, "error");
        save.disabled = false;
      }
    };
    save.addEventListener("click", doSave);
    cancel.addEventListener("click", () => { if (tr) row.replaceWith(tr); else row.remove(); });
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey || e.target.tagName === "INPUT")) { e.preventDefault(); doSave(); }
      if (e.key === "Escape") cancel.click();
    });
    if (tr) tr.replaceWith(row); else tbody.prepend(row);
    row.querySelector("input, textarea")?.focus();
  };
  return {
    el: h("div", { class: "table-wrap" }, table),
    set(items) { fill(tbody, items.map(rowOf)); },
    add(items) { tbody.append(...items.map(rowOf)); },
    addNew() { edit(null, null); },
    empty(text) { fill(tbody, h("tr", {}, h("td", { colspan: spec.cols.length + 1, class: "faint", style: { textAlign: "center", padding: "28px" } }, text))); },
  };
}

const textInput = (v, attrs = {}) => h("input", { type: "text", class: "mono", value: show(v), spellcheck: false, ...attrs });
const textArea = (v) => autoGrow(h("textarea", { spellcheck: false, rows: 1 }, show(v)));

function pagedTable(d, env, spec, { filterable = true, extraTools = [], addLabel, onAdd } = {}) {
  let cursor = d.cursor;
  let match = "";
  let rev = false;
  const geo = d.geo || undefined;
  const t = editableTable(spec, env);
  const moreBox = h("div");
  const drawMore = () => fill(moreBox, loadMore(cursor, async () => {
    try {
      const r = await env.items({ cursor, match, rev: rev || undefined, geo });
      cursor = r.cursor;
      t.add(r.items);
      drawMore();
    } catch (e) { toast(e.message, "error"); }
  }));
  const reloadPage = async () => {
    try {
      const r = await env.items({ cursor: "0", match, rev: rev || undefined, geo });
      cursor = r.cursor;
      if (r.items.length) t.set(r.items); else t.empty(match ? "Không có gì khớp" : "Trống");
      drawMore();
    } catch (e) { toast(e.message, "error"); }
  };
  if (d.items?.length) t.set(d.items); else t.empty("Trống");
  drawMore();
  const tools = [
    filterable && searchBox("Lọc (mẫu * ?)", (m) => { match = m; reloadPage(); }),
    ...extraTools.map((x) => (typeof x === "function" ? x({ setRev: (v) => { rev = v; reloadPage(); } }) : x)),
    h("span", { class: "grow" }), roNote(env),
    !env.readonly && addLabel && btn(addLabel, { size: "sm", kind: "soft", onclick: () => (onAdd ? onAdd() : t.addNew()) }, "plus"),
  ];
  return card(tools, t.el, moreBox);
}

function hashView(d, env) {
  return pagedTable(d, env, {
    cols: [{ label: "Trường" }, { label: "Giá trị" }],
    cells: (it) => [h("td", { class: "cell fname" }, valueNode(it.field)), h("td", { class: "cell" }, valueNode(it.value))],
    copy: (it) => show(it.value),
    canEdit: (it) => !isBin(it.field) && !isBin(it.value),
    editor: (it) => {
      const f = textInput(it?.field ?? "", { placeholder: "tên trường" });
      const v = textArea(it?.value ?? "");
      return {
        cells: [h("td", {}, f), h("td", {}, v)],
        async save() {
          if (!f.value) throw new Error("Tên trường đang trống");
          await env.edit("hset", { field: f.value, value: v.value, old: it ? it.field : null });
          return { field: f.value, value: v.value };
        },
      };
    },
    remove: (it) => env.edit("hdel", { field: it.field }),
  }, { addLabel: "Thêm trường" });
}

function listView(d, env) {
  const push = (where) => {
    const ta = autoGrow(h("textarea", { spellcheck: false, rows: 3 }));
    modal({
      title: where === "lpush" ? "Thêm vào đầu list" : "Thêm vào cuối list",
      body: field("Giá trị", ta),
      actions: [{ label: "Huỷ" }, { label: "Thêm", kind: "primary", onclick: async () => {
        await env.edit(where, { values: [ta.value] });
        toast("Đã thêm phần tử");
        env.reload();
      } }],
    });
    ta.focus();
  };
  return pagedTable(d, env, {
    cols: [{ label: "#", cls: "num" }, { label: "Giá trị" }],
    cells: (it) => [h("td", { class: "idx" }, it.index), h("td", { class: "cell" }, valueNode(it.value))],
    copy: (it) => show(it.value),
    canEdit: (it) => !isBin(it.value),
    editor: (it) => {
      const v = textArea(it.value);
      return {
        cells: [h("td", { class: "idx" }, it.index), h("td", {}, v)],
        async save() {
          await env.edit("lset", { index: it.index, value: v.value, expect: it.value });
          return { index: it.index, value: v.value };
        },
      };
    },
    remove: async (it) => { await env.edit("ldel", { index: it.index, expect: it.value }); env.reload(); },
  }, {
    filterable: false,
    extraTools: env.readonly ? [] : [btn("Thêm vào đầu", { size: "sm", onclick: () => push("lpush") }, "plus"),
      btn("Thêm vào cuối", { size: "sm", onclick: () => push("rpush") }, "plus")],
  });
}

function setView(d, env) {
  const add = () => {
    const ta = autoGrow(h("textarea", { spellcheck: false, rows: 4, placeholder: "mỗi dòng một phần tử" }));
    modal({
      title: "Thêm phần tử vào set",
      body: field("Phần tử", ta, "Mỗi dòng là một phần tử; phần tử đã có thì bỏ qua"),
      actions: [{ label: "Huỷ" }, { label: "Thêm", kind: "primary", onclick: async () => {
        const members = ta.value.split("\n").filter((x) => x !== "");
        if (!members.length) throw new Error("Chưa có phần tử nào");
        await env.edit("sadd", { members });
        toast(`Đã thêm ${members.length} phần tử`);
        env.reload();
      } }],
    });
    ta.focus();
  };
  return pagedTable(d, env, {
    cols: [{ label: "Phần tử" }],
    cells: (it) => [h("td", { class: "cell" }, valueNode(it.member))],
    copy: (it) => show(it.member),
    canEdit: (it) => !isBin(it.member),
    editor: (it) => {
      const v = textArea(it.member);
      return {
        cells: [h("td", {}, v)],
        async save() {
          await env.edit("sreplace", { old: it.member, member: v.value });
          return { member: v.value };
        },
      };
    },
    remove: (it) => env.edit("srem", { member: it.member }),
  }, { addLabel: "Thêm phần tử", onAdd: add });
}

function geoLink(pos) {
  if (!pos) return h("span", { class: "faint" }, "–");
  const [lon, lat] = pos;
  return h("a", { class: "geo-link", target: "_blank", rel: "noopener", title: "Mở trên OpenStreetMap",
    href: `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lon.toFixed(6)}#map=17/${lat.toFixed(6)}/${lon.toFixed(6)}` },
  `${lat.toFixed(5)}, ${lon.toFixed(5)}`);
}

function zsetView(d, env) {
  const geo = Boolean(d.geo);
  const add = () => {
    const m = h("input", { type: "text", class: "mono", spellcheck: false });
    const s = h("input", { type: "text", class: "mono", value: "0", inputmode: "decimal" });
    modal({
      title: "Thêm phần tử vào sorted set",
      body: h("div", { class: "grid-2" }, field("Phần tử", m), field("Điểm (score)", s, "Số thực, hoặc +inf / -inf")),
      actions: [{ label: "Huỷ" }, { label: "Thêm", kind: "primary", onclick: async () => {
        await env.edit("zadd", { member: m.value, score: s.value });
        toast("Đã thêm phần tử");
        env.reload();
      } }],
    });
    m.focus();
  };
  return pagedTable(d, env, {
    cols: [{ label: "#", cls: "num" }, { label: "Phần tử" }, geo && { label: "Vĩ độ, kinh độ (GEOPOS)" }, { label: geo ? "Điểm (geohash)" : "Điểm", cls: "num" }].filter(Boolean),
    cells: (it) => [h("td", { class: "idx" }, it.rank ?? ""), h("td", { class: "cell" }, valueNode(it.member)),
      geo && h("td", {}, geoLink(it.geo)), h("td", { class: "num mono" }, it.score)],
    copy: (it) => show(it.member),
    canEdit: (it) => !isBin(it.member),
    editor: (it) => {
      const m = textInput(it.member);
      const s = textInput(it.score, { inputmode: "decimal", style: { textAlign: "right", maxWidth: "180px" } });
      return {
        cells: [h("td", { class: "idx" }, it.rank ?? ""), h("td", {}, m), geo && h("td", {}, geoLink(it.geo)), h("td", {}, s)],
        async save() {
          await env.edit("zadd", { member: m.value, score: s.value, old: it.member });
          return "reload";
        },
      };
    },
    remove: (it) => env.edit("zrem", { member: it.member }),
  }, {
    addLabel: "Thêm phần tử", onAdd: add,
    extraTools: [({ setRev }) => seg([{ value: "asc", label: "Tăng dần" }, { value: "desc", label: "Giảm dần" }], "asc",
      (v) => setRev(v === "desc"), "Thứ tự điểm")],
  });
}

// ---- stream ------------------------------------------------------------------------------------------------
function pairsEditor(left = "Trường", right = "Giá trị", { rightNumber = false, rows = 1 } = {}) {
  const list = h("div", { class: "pair-rows" });
  const addRow = (a = "", b = "") => {
    const l = h("input", { type: "text", class: "mono", value: a, placeholder: left, spellcheck: false });
    const r = rightNumber
      ? h("input", { type: "text", class: "mono", value: b, placeholder: right, inputmode: "decimal" })
      : autoGrow(h("textarea", { spellcheck: false, rows: 1, placeholder: right }, b));
    const row = h("div", { class: "pair-row" }, l, r, iconBtn("x", "Bỏ dòng", { kind: "plain", onclick: () => { if (list.children.length > 1) row.remove(); } }));
    list.append(row);
    return l;
  };
  for (let i = 0; i < rows; i++) addRow();
  return {
    el: h("div", { class: "pair-rows" }, list, h("div", {}, btn("Thêm dòng", { size: "sm", kind: "ghost", onclick: () => addRow().focus() }, "plus"))),
    values: () => [...list.children].map((row) => [row.children[0].value, row.children[1].value]).filter(([a]) => a !== ""),
    focus: () => list.querySelector("input")?.focus(),
  };
}

function streamView(d, env) {
  let cursor = d.cursor;
  const box = h("div");
  const moreBox = h("div");
  const entry = (it) => {
    const ms = Number(it.id.split("-")[0]);
    const node = h("div", { class: "entry" },
      h("div", { class: "entry-head" },
        h("span", { class: "entry-id" }, it.id),
        h("span", { class: "faint small" }, Number.isFinite(ms) ? fmt.time(ms) : ""),
        h("span", { class: "grow" }),
        iconBtn("copy", "Chép bản ghi (JSON)", { kind: "plain sm", onclick: () => copyText(JSON.stringify(Object.fromEntries(it.fields.map((f) => [show(f.field), show(f.value)])))) }),
        !env.readonly && deleteBtn(async () => { await env.edit("xdel", { id: it.id }); node.remove(); toast("Đã xoá bản ghi"); }, "Xoá bản ghi")),
      h("dl", { class: "entry-fields" }, it.fields.map((f) => [h("dt", {}, show(f.field)), h("dd", {}, valueNode(f.value))])));
    return node;
  };
  const drawMore = () => fill(moreBox, loadMore(cursor, async () => {
    try { const r = await env.items({ cursor }); cursor = r.cursor; box.append(...r.items.map(entry)); drawMore(); } catch (e) { toast(e.message, "error"); }
  }));
  if (d.items?.length) fill(box, d.items.map(entry)); else fill(box, emptyState("list", "Stream trống", "Chưa có bản ghi nào."));
  drawMore();
  const add = () => {
    const pairs = pairsEditor("trường", "giá trị", { rows: 2 });
    const id = h("input", { type: "text", class: "mono", value: "*" });
    modal({
      title: "Thêm bản ghi vào stream",
      body: [pairs.el, field("ID", id, "* để Redis tự sinh theo giờ máy chủ")],
      actions: [{ label: "Huỷ" }, { label: "Thêm", kind: "primary", onclick: async () => {
        const fields = pairs.values();
        if (!fields.length) throw new Error("Cần ít nhất một trường");
        const r = await env.edit("xadd", { fields, id: id.value.trim() || "*" });
        toast(`Đã thêm bản ghi ${r.id}`);
        env.reload();
      } }],
    });
    pairs.focus();
  };
  const s = d.stream || {};
  const tools = [
    h("span", { class: "badge" }, `Nhóm consumer: ${s.groups ?? 0}`),
    s["last-generated-id"] && h("span", { class: "badge" }, `ID cuối: ${s["last-generated-id"]}`),
    s["entries-added"] != null && h("span", { class: "badge" }, `Đã thêm: ${fmt.num(s["entries-added"])}`),
    h("span", { class: "grow" }), h("span", { class: "faint small" }, "Mới nhất trước"), roNote(env),
    !env.readonly && btn("Thêm bản ghi", { size: "sm", kind: "soft", onclick: add }, "plus"),
  ];
  return card(tools, box, moreBox);
}

// ---- time series -------------------------------------------------------------------------------------------
function infoGrid(info, skip = []) {
  const cells = [];
  for (const [k, v] of Object.entries(info || {})) {
    if (skip.includes(k)) continue;
    let text = v;
    if (Array.isArray(v)) text = v.length ? v.map((x) => (Array.isArray(x) ? x.join("=") : x)).join(", ") : "–";
    else if (v == null || v === "") text = "–";
    cells.push(h("div", {}, h("small", {}, k), h("b", {}, String(text))));
  }
  return h("div", { class: "info-grid" }, cells);
}

function tsView(d, env) {
  let cursor = d.cursor;
  let samples = [...(d.items || [])];
  const info = d.info || {};
  const chart = lineChart({ format: (v) => fmt.dec(v, 2), timeFormat: (t) => fmt.time(t), label: "Giá trị" });
  const tbody = h("tbody");
  const draw = () => {
    fill(tbody, samples.map((s) => h("tr", {}, h("td", { class: "mono" }, fmt.time(s.ts)), h("td", { class: "mono faint" }, s.ts), h("td", { class: "num mono" }, s.value))));
    chart.update([...samples].reverse().map((s) => ({ t: s.ts, v: Number(s.value) })));
  };
  const moreBox = h("div");
  const drawMore = () => fill(moreBox, loadMore(cursor, async () => {
    try { const r = await env.items({ cursor }); cursor = r.cursor; samples = samples.concat(r.items); draw(); drawMore(); } catch (e) { toast(e.message, "error"); }
  }));
  requestAnimationFrame(draw);
  drawMore();
  const add = () => {
    const ts = h("input", { type: "text", class: "mono", value: "*" });
    const v = h("input", { type: "text", class: "mono", inputmode: "decimal" });
    modal({
      title: "Thêm mẫu vào time series",
      body: h("div", { class: "grid-2" }, field("Thời điểm (ms)", ts, "* = bây giờ"), field("Giá trị", v)),
      actions: [{ label: "Huỷ" }, { label: "Thêm", kind: "primary", onclick: async () => {
        if (v.value.trim() === "" || Number.isNaN(Number(v.value))) throw new Error("Giá trị phải là số");
        await env.edit("tsadd", { ts: ts.value.trim() || "*", value: v.value.trim() });
        toast("Đã thêm mẫu");
        env.reload();
      } }],
    });
    v.focus();
  };
  const labels = Array.isArray(info.labels) ? info.labels : [];
  return h("div", {},
    card([h("strong", {}, `${fmt.num(samples.length)} mẫu gần nhất`), h("span", { class: "grow" }),
      ...labels.map((l) => h("span", { class: "badge accent" }, Array.isArray(l) ? l.join("=") : l)), roNote(env),
      !env.readonly && btn("Thêm mẫu", { size: "sm", kind: "soft", onclick: add }, "plus")],
    h("div", { class: "card-body", style: { paddingTop: "8px" } }, chart)),
    card(h("strong", {}, "Thông tin (TS.INFO)"), infoGrid({
      ...info,
      firstTimestamp: info.firstTimestamp ? `${fmt.time(info.firstTimestamp)}` : info.firstTimestamp,
      lastTimestamp: info.lastTimestamp ? `${fmt.time(info.lastTimestamp)}` : info.lastTimestamp,
      retentionTime: info.retentionTime ? `${fmt.duration(info.retentionTime / 1000)}` : "không giới hạn",
      memoryUsage: fmt.bytes(info.memoryUsage),
    }, ["labels"])),
    card(null, h("div", { class: "table-wrap" }, h("table", { class: "data" },
      h("thead", {}, h("tr", {}, h("th", {}, "Thời điểm"), h("th", {}, "ms"), h("th", { class: "num" }, "Giá trị"))), tbody)), moreBox));
}

function infoView(d, env) {
  const members = d.items || [];
  return h("div", {},
    card([h("strong", {}, `Thông tin ${KIND_NAME[d.kind]}`), h("span", { class: "grow" }),
      h("span", { class: "faint small" }, "Thêm/sửa bằng CLI (", d.kind === "vectorset" ? "VADD, VREM" : "BF.ADD, CF.ADD…", ")")], infoGrid(d.info)),
    members.length ? card(h("strong", {}, `Một số phần tử ngẫu nhiên (VRANDMEMBER)`),
      h("div", { class: "card-body chips" }, members.map((m) => h("span", { class: "mod-chip mono" }, show(m.member))))) : null);
}

// ---- create a key ------------------------------------------------------------------------------------------
const CREATE_KINDS = ["string", "hash", "list", "set", "zset", "stream", "json", "timeseries"];

export function createKeyDialog({ base, db, prefix = "", onCreated, onExists }) {
  let kind = "string";
  const name = h("input", { type: "text", class: "mono", value: prefix, placeholder: "vd. demo:driver:d2001", spellcheck: false });
  const ttl = h("input", { type: "number", class: "mono", min: 1, placeholder: "không hết hạn" });
  const content = h("div");
  const exists = h("div", { class: "notice", hidden: true });
  name.addEventListener("input", () => { exists.hidden = true; });
  let read = () => ({});
  const picker = h("div", { class: "type-pick", role: "radiogroup", "aria-label": "Kiểu dữ liệu" },
    CREATE_KINDS.map((k) => h("button", {
      type: "button", role: "radio", "aria-checked": String(k === kind), dataset: { k },
      onclick: () => { kind = k; for (const b of picker.children) b.setAttribute("aria-checked", String(b.dataset.k === k)); drawContent(); },
    }, kindChip(k), h("span", {}, KIND_NAME[k]))));

  function drawContent() {
    if (kind === "string" || kind === "json") {
      const ta = autoGrow(h("textarea", { spellcheck: false, rows: 5 }, kind === "json" ? '{\n  "name": "Hồ Hoàn Kiếm"\n}' : ""));
      fill(content, field(kind === "json" ? "Tài liệu JSON" : "Giá trị", ta));
      read = () => ({ value: ta.value });
    } else if (kind === "hash" || kind === "stream") {
      const p = pairsEditor("trường", "giá trị", { rows: 2 });
      fill(content, field(kind === "hash" ? "Các trường" : "Bản ghi đầu tiên", p.el));
      read = () => ({ fields: p.values() });
    } else if (kind === "list" || kind === "set") {
      const ta = autoGrow(h("textarea", { spellcheck: false, rows: 4, placeholder: "mỗi dòng một phần tử" }));
      fill(content, field("Phần tử", ta, "Mỗi dòng là một phần tử"));
      read = () => ({ values: ta.value.split("\n").filter((x) => x !== "") });
    } else if (kind === "zset") {
      const p = pairsEditor("phần tử", "điểm", { rightNumber: true, rows: 2 });
      fill(content, field("Phần tử và điểm", p.el));
      read = () => ({ scored: p.values() });
    } else {
      fill(content, h("div", { class: "notice info" }, icon("info", 16), "Tạo time series rỗng (TS.CREATE); thêm mẫu sau ở trang key."));
      read = () => ({});
    }
  }
  drawContent();

  modal({
    title: "Tạo key mới",
    subtitle: `Vào db${db}`,
    wide: true,
    body: [
      field("Tên key", name),
      field("Kiểu dữ liệu", picker),
      content,
      field("Hết hạn sau (giây)", ttl, "Để trống: không hết hạn"),
      exists,
    ],
    actions: [
      { label: "Huỷ" },
      {
        label: "Tạo key", kind: "primary",
        onclick: async (close) => {
          if (!name.value) throw new Error("Tên key đang trống");
          const body = { db, key: name.value, kind, ttl: ttl.value ? Number(ttl.value) : null, ...read() };
          try {
            await api(`${base}/key/create`, { method: "POST", body });
          } catch (e) {
            // The key list only shows what SCAN reached so far: say what the existing key is and offer to open it.
            const x = e.status === 409 && e.body?.exists;
            if (!x) throw e;
            const key = name.value;
            fill(exists, icon("alert", 16),
              h("span", { class: "grow" }, `db${db} đã có key `, h("code", {}, key), ` (${KIND_NAME[x.kind] || x.type}, `,
                x.ttl > 0 ? `hết hạn sau ${fmt.ttl(x.ttl)}` : "không hết hạn",
                "). Danh sách key quét dần từng phần nên có thể chưa hiện nó."),
              onExists && btn("Mở key này", { size: "sm", onclick: () => { close(); onExists(key); } }, "right"));
            exists.hidden = false;
            return false;
          }
          toast(`Đã tạo ${KIND_LABEL[kind].toLowerCase()} ${name.value}`);
          onCreated(name.value, kind);
        },
      },
    ],
  });
  name.focus();
  name.setSelectionRange(name.value.length, name.value.length);
}
