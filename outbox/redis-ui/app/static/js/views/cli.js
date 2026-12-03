// CLI: type commands the way redis-cli takes them; every run goes to the server on a connection of its own.
import { api, btn, confirmDialog, fill, h, icon, iconBtn, prefs, toast } from "../lib.js";

const DOCS = new Map();      // connection id -> {list, byName}
const STARTERS = ["PING", "INFO server", "DBSIZE", "SCAN 0 COUNT 20", "CLIENT LIST", "MEMORY STATS", "FT._LIST", "SLOWLOG GET 5"];

function quote(s) {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;
}

// A reply as redis-cli draws it: "text", (integer) 1, (nil), (error) ..., numbered arrays.
export function renderReply(r) {
  switch (r.t) {
    case "status": return h("span", { class: "r-status" }, r.v);
    case "error": return h("span", { class: "r-err" }, `(error) ${r.v}`);
    case "int": return h("span", { class: "r-int" }, `(integer) ${r.v}`);
    case "nil": return h("span", { class: "r-nil" }, "(nil)");
    case "str": {
      const multi = r.v.includes("\n");
      return h("span", { class: "r-str" }, multi ? r.v.replace(/\r\n/g, "\n").replace(/\n$/, "") : quote(r.v),
        r.cut ? h("span", { class: "r-dim" }, ` … (còn ${r.cut.toLocaleString("vi-VN")} ký tự)`) : null);
    }
    case "arr": {
      if (!r.v.length) return h("span", { class: "r-dim" }, "(empty array)");
      const width = String(r.v.length).length;
      return h("div", { class: "r-arr" },
        r.v.map((item, i) => h("div", { class: "r-item" },
          h("span", { class: "r-n" }, `${String(i + 1).padStart(width, " ")}) `), h("div", { class: "r-v" }, renderReply(item)))),
        r.more ? h("div", { class: "r-dim" }, `… còn ${r.more.toLocaleString("vi-VN")} phần tử (trang chỉ hiện 2.000)`) : null);
    }
    default: return h("span", {}, JSON.stringify(r));
  }
}

// compact: the CLI beside the guide (no starter chips, no guide link).
export function create(ctx, { compact = false } = {}) {
  const el = h("section", { class: `cli-view ${compact ? "compact" : ""}`.trim() });
  const guideLink = !compact && h("a", { class: "btn sm", href: "#/huong-dan" }, icon("book", 15), h("span", {}, "Hướng dẫn"));
  const out = h("div", { class: "term-out", "aria-live": "polite" });
  const input = h("textarea", { rows: 1, spellcheck: false, autocapitalize: "none", autocomplete: "off", "aria-label": "Lệnh Redis",
    placeholder: "Gõ lệnh, vd. HGETALL demo:driver:d1001" });
  const promptEl = h("span", { class: "prompt" });
  const suggest = h("div", { class: "suggest", role: "listbox", hidden: true });
  const hint = h("div", { class: "term-hint" });
  const dbLabel = h("strong", {});
  const nameLabel = h("span", {});
  let history = [];
  let hIndex = -1;
  let draft = "";
  let busy = false;
  let shownFor = null;
  let sugItems = [];
  let sugActive = 0;

  const runBtn = h("button", { type: "button", class: "run", onclick: () => submit() }, icon("play", 13), "Chạy");
  el.append(h("div", { class: "term" },
    h("div", { class: "term-bar" },
      h("span", { class: "term-dots" }, h("i"), h("i"), h("i")),
      h("span", { class: "term-label row" }, icon("terminal", 16), "CLI"), nameLabel, dbLabel,
      h("span", { class: "grow" }),
      guideLink,
      btn("Xoá màn hình", { size: "sm", onclick: () => clear() }),
      iconBtn("help", "Phím tắt và giới hạn", { kind: "sm", onclick: () => help() })),
    out,
    h("div", { class: "term-in" }, suggest,
      h("div", { class: "term-in-row" }, promptEl, input, runBtn),
      hint)));

  const prompt = () => `${ctx.conn.host}:${ctx.conn.port}${ctx.db ? `[${ctx.db}]` : ""}>`;
  const scrollDown = () => { out.scrollTop = out.scrollHeight; };
  const grow = () => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 200)}px`; };

  function welcome() {
    if (compact) {
      fill(out, h("div", { class: "term-welcome" },
        h("div", {}, "Bấm ", h("strong", { style: { color: "var(--term-status)" } }, "Chạy"), " ở một lệnh trong bài: kết quả hiện ở đây. Gõ lệnh khác ở ô dưới, ",
          h("kbd", {}, "Enter"), " để chạy, ", h("kbd", {}, "Tab"), " gợi ý tên lệnh."),
        ctx.conn.readonly && h("div", { style: { color: "var(--term-err)", marginTop: "6px" } }, "Kết nối chỉ đọc: lệnh ghi bị chặn.")));
      return;
    }
    fill(out, h("div", { class: "term-welcome" },
      h("div", {}, "Gõ lệnh Redis như redis-cli. ", h("kbd", {}, "Enter"), " chạy, ", h("kbd", {}, "Shift"), "+", h("kbd", {}, "Enter"),
        " xuống dòng (nhiều lệnh chạy lần lượt trên cùng một kết nối, MULTI … EXEC được), ", h("kbd", {}, "Tab"), " gợi ý tên lệnh, ",
        h("kbd", {}, "↑"), h("kbd", {}, "↓"), " lịch sử, ", h("kbd", {}, "Ctrl"), "+", h("kbd", {}, "L"), " xoá màn hình."),
      ctx.conn.readonly && h("div", { style: { color: "var(--term-err)", marginTop: "6px" } }, "Kết nối chỉ đọc: lệnh ghi, xoá, đổi cấu hình bị chặn."),
      h("div", { class: "chips" }, STARTERS.map((c) => h("button", { type: "button", class: "term-chip", onclick: () => { input.value = c; submit(); } }, c))),
      h("div", { style: { marginTop: "10px" } }, "Mới dùng Redis? Mở ", h("a", { href: ctx.link("guide"), style: { color: "var(--term-prompt)" } }, "Hướng dẫn"),
        ": từng lệnh có giải thích, bấm là chạy.")));
  }

  function clear() { fill(out); input.focus(); }

  function help() {
    out.append(h("div", { class: "term-entry term-welcome" },
      h("div", {}, h("strong", { style: { color: "var(--term-status)" } }, "Hướng dẫn nhanh")),
      h("div", {}, "• Tham số có khoảng trắng: đặt trong \"…\" (hiểu \\n, \\t, \\xHH) hoặc '…'."),
      h("div", {}, "• Không chạy ở đây: SUBSCRIBE, MONITOR (cần giữ kết nối), AUTH, HELLO, QUIT. Lệnh chặn (BLPOP…) chờ tối đa 15 giây."),
      h("div", {}, "• FLUSHDB, FLUSHALL, KEYS, CONFIG SET, SHUTDOWN… hỏi lại trước khi chạy."),
      h("div", {}, "• SELECT n đổi database cho cả trang (ô chọn db ở thanh trên)."),
      h("div", {}, "• Gõ clear để xoá màn hình, help để xem lại hướng dẫn này.")));
    scrollDown();
  }

  // ---- docs: hint line and completion ---------------------------------------------------------------------
  async function loadDocs() {
    const cid = ctx.conn.id;
    if (DOCS.has(cid)) return;
    try {
      const { items } = await api(`/api/c/${encodeURIComponent(cid)}/commands`);
      DOCS.set(cid, { list: items, byName: new Map(items.map((d) => [d.name, d])) });
      updateHint();
    } catch { /* hints are optional */ }
  }

  function docFor(text) {
    const docs = DOCS.get(ctx.conn.id);
    if (!docs) return null;
    const words = text.trimStart().split(/\s+/);
    const first = (words[0] || "").toUpperCase();
    if (words.length > 1) {
      const two = docs.byName.get(`${first} ${(words[1] || "").toUpperCase()}`);
      if (two) return two;
    }
    return docs.byName.get(first) || null;
  }

  function currentLine() {
    const before = input.value.slice(0, input.selectionStart);
    return before.slice(before.lastIndexOf("\n") + 1);
  }

  function updateHint() {
    const line = currentLine();
    const d = line.trim() ? docFor(line) : null;
    fill(hint,
      d ? h("span", { class: "syn" }, d.syntax) : h("span", { class: "sum" }, line.trim() ? "" : "Tab: gợi ý lệnh"),
      d && d.summary ? h("span", { class: "sum" }, `· ${d.summary}${d.since ? ` (từ ${d.since})` : ""}`) : null,
      h("span", { class: "keys" }, h("kbd", {}, "Enter"), " chạy · ", h("kbd", {}, "Shift"), "+", h("kbd", {}, "Enter"), " xuống dòng"));
    updateSuggest(line);
  }

  function updateSuggest(line, force = false) {
    const docs = DOCS.get(ctx.conn.id);
    const word = line.trimStart();
    if (!docs || /\s/.test(word) || (!word && !force)) { closeSuggest(); return; }
    const w = word.toUpperCase();
    sugItems = docs.list.filter((d) => !d.name.includes(" ") && d.name.startsWith(w)).slice(0, 40);
    if (!sugItems.length || (sugItems.length === 1 && sugItems[0].name === w)) { closeSuggest(); return; }
    sugActive = 0;
    drawSuggest();
  }

  function drawSuggest() {
    fill(suggest, sugItems.map((d, i) => h("button", {
      type: "button", role: "option", class: i === sugActive ? "active" : "",
      onmousedown: (e) => { e.preventDefault(); complete(d.name); },
    }, h("span", { class: "n" }, d.name), h("span", { class: "s" }, d.summary))));
    suggest.hidden = false;
    suggest.children[sugActive]?.scrollIntoView({ block: "nearest" });
  }

  function closeSuggest() { suggest.hidden = true; sugItems = []; }

  function complete(name) {
    const pos = input.selectionStart;
    const before = input.value.slice(0, pos);
    const start = before.lastIndexOf("\n") + 1;
    const lead = before.slice(start).match(/^\s*/)[0];
    input.value = `${input.value.slice(0, start)}${lead}${name} ${input.value.slice(pos)}`;
    const caret = start + lead.length + name.length + 1;
    input.setSelectionRange(caret, caret);
    closeSuggest();
    updateHint();
    grow();
  }

  // ---- running --------------------------------------------------------------------------------------------
  function entry(cmd, node, ms, db) {
    const e = h("div", { class: "term-entry" },
      h("div", { class: "term-cmd" }, h("span", { class: "prompt" }, `${ctx.conn.host}:${ctx.conn.port}${db ? `[${db}]` : ""}>`),
        h("span", { class: "cmd" }, cmd), ms != null && h("span", { class: "ms" }, `${ms} ms`)),
      h("div", { class: "reply" }, node));
    out.append(e);
    return e;
  }

  async function submit(confirm = false, text = null) {
    if (busy) return;
    const source = text ?? input.value;
    const lines = source.split("\n");
    if (!source.trim()) return;
    const word = source.trim().toLowerCase();
    if (word === "clear" || word === "cls") { input.value = ""; grow(); clear(); return; }
    if (word === "help" || word === "?") { input.value = ""; grow(); help(); return; }
    if (!text) {
      history = history.filter((x) => x !== source);
      history.push(source);
      history = history.slice(-200);
      prefs.set(`cli-history-${ctx.conn.id}`, history);
      hIndex = -1;
      input.value = "";
      grow();
      closeSuggest();
      updateHint();
    }
    busy = true;
    runBtn.disabled = true;
    const startDb = ctx.db;
    try {
      const r = await api(`/api/c/${encodeURIComponent(ctx.conn.id)}/cli`, { method: "POST", body: { db: ctx.db, lines, confirm } });
      let db = startDb;
      for (const res of r.results) {
        entry(res.command, renderReply(res.reply), res.ms, db);
        if (/^select\s+\d+/i.test(res.command) && res.reply.t !== "error") db = Number(res.command.trim().split(/\s+/)[1]);
      }
      if (r.db !== ctx.db) {
        toast(`Đã chuyển sang db${r.db}`, "info");
        busy = false;
        ctx.setDb(r.db);
      }
    } catch (e) {
      if (e.status === 409 && e.body?.confirm) {
        busy = false;
        runBtn.disabled = false;
        const ok = await confirmDialog({
          title: "Chạy lệnh này?",
          message: h("div", {}, h("p", {}, `Trên ${ctx.conn.name} (${ctx.conn.host}:${ctx.conn.port}), db${ctx.db}:`),
            h("ul", { style: { margin: "8px 0 0", paddingLeft: "18px" } }, e.body.confirm.map((c) =>
              h("li", {}, h("code", {}, c.command), `: ${c.reason}`)))),
          confirm: "Vẫn chạy", danger: true,
        });
        if (ok) submit(true, source);
        else entry(source, h("span", { class: "r-dim" }, "(đã huỷ)"), null, startDb);
        scrollDown();
        return;
      }
      entry(source, h("span", { class: "r-err" }, `(lỗi) ${e.message}`), null, startDb);
    } finally {
      busy = false;
      runBtn.disabled = false;
      scrollDown();
      input.focus();
    }
  }

  input.addEventListener("input", () => { grow(); updateHint(); });
  input.addEventListener("click", updateHint);
  input.addEventListener("keydown", (e) => {
    if (!suggest.hidden && sugItems.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        sugActive = (sugActive + (e.key === "ArrowDown" ? 1 : -1) + sugItems.length) % sugItems.length;
        drawSuggest();
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); complete(sugItems[sugActive].name); return; }
      if (e.key === "Escape") { e.preventDefault(); closeSuggest(); return; }
    }
    if (e.key === "Tab") { e.preventDefault(); updateSuggest(currentLine(), true); return; }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); return; }
    if (e.key.toLowerCase() === "l" && e.ctrlKey) { e.preventDefault(); clear(); return; }
    const firstLine = !input.value.slice(0, input.selectionStart).includes("\n");
    const lastLine = !input.value.slice(input.selectionEnd).includes("\n");
    if (e.key === "ArrowUp" && firstLine && history.length) {
      e.preventDefault();
      if (hIndex === -1) { draft = input.value; hIndex = history.length; }
      hIndex = Math.max(0, hIndex - 1);
      input.value = history[hIndex];
      grow();
      updateHint();
    } else if (e.key === "ArrowDown" && lastLine && hIndex !== -1) {
      e.preventDefault();
      hIndex += 1;
      if (hIndex >= history.length) { hIndex = -1; input.value = draft; } else input.value = history[hIndex];
      grow();
      updateHint();
    }
  });
  input.addEventListener("blur", () => setTimeout(closeSuggest, 150));
  out.addEventListener("click", () => { if (!getSelection().toString()) input.focus(); });

  return {
    el,
    title: "CLI",
    // The guide puts a command here: run it now, or leave it in the input to edit.
    run(text) {
      input.value = text;
      grow();
      submit();
    },
    prefill(text) {
      input.value = text;
      grow();
      input.focus();
      input.setSelectionRange(text.length, text.length);
      updateHint();
    },
    show() {
      if (guideLink) guideLink.href = ctx.link("guide");
      const cid = ctx.conn.id;
      fill(nameLabel, h("strong", {}, ctx.conn.name));
      dbLabel.textContent = `db${ctx.db}`;
      promptEl.textContent = prompt();
      if (shownFor !== cid) {
        shownFor = cid;
        history = prefs.get(`cli-history-${cid}`, []);
        hIndex = -1;
        welcome();
        loadDocs();
      }
      updateHint();
      requestAnimationFrame(() => input.focus());
    },
  };
}
