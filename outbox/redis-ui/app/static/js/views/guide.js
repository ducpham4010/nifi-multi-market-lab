// Guide for Redis newcomers: lessons from static/guide.json on the left/middle, a CLI beside them to run each
// example. Printed replies come from a real Redis (tests/test_redis.py keeps them true).
import {
  btn, copyText, emptyState, fill, fmt, h, icon, iconBtn, prefs, spinner, toast,
} from "../lib.js";
import { create as createCli } from "./cli.js";

let data = null;

async function loadGuide() {
  if (!data) {
    const res = await fetch("/static/guide.json", { credentials: "same-origin" });
    if (!res.ok) throw new Error(`Không tải được bài hướng dẫn (HTTP ${res.status})`);
    data = await res.json();
  }
  return data;
}

// `code` and **bold** inside lesson text; everything else stays plain text.
function rich(text) {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/).filter(Boolean).map((part) => {
    if (part.startsWith("`")) return h("code", {}, part.slice(1, -1));
    if (part.startsWith("**")) return h("strong", {}, part.slice(2, -2));
    return part;
  });
}

export function create(ctx) {
  const el = h("section", { class: "guide" });
  const toc = h("aside", { class: "guide-toc", "aria-label": "Các bài" });
  const body = h("article", { class: "guide-body" });
  const termBox = h("div", { class: "guide-term" });
  el.append(toc, body, termBox);
  let lessons = [];
  let current = null;
  let term = null;
  const seen = new Set(prefs.get("guide-seen", []));

  // ---- terminal -------------------------------------------------------------------------------------------
  function drawTerm() {
    if (!ctx.conn) {
      fill(termBox, h("div", { class: "card guide-term-empty" }, emptyState("terminal", "Chưa có kết nối để chạy thử",
        "Bài vẫn đọc được. Thêm hoặc chọn một kết nối Redis để bấm Chạy ở từng lệnh.",
        h("a", { class: "btn primary", href: "#/ket-noi" }, icon("plug", 17), h("span", {}, "Kết nối")))));
      return;
    }
    if (!term) term = createCli(ctx, { compact: true });
    if (term.el.parentNode !== termBox) fill(termBox, term.el);
    term.show();
  }

  function needsOtherDb(lesson) {
    return lesson.db != null && ctx.conn && ctx.db !== lesson.db;
  }

  function run(cmd, lesson) {
    if (!ctx.conn || !term) { toast("Chọn một kết nối trước", "error"); return; }
    if (needsOtherDb(lesson)) { toast(`Bài này chạy trên db${lesson.db}: bấm "Chuyển sang db${lesson.db}" ở đầu bài`, "error"); return; }
    term.run(cmd);
  }

  function prefill(cmd) {
    if (!ctx.conn || !term) { copyText(cmd, "Đã chép lệnh (chưa có kết nối để chạy)"); return; }
    term.prefill(cmd);
  }

  // ---- lesson list ----------------------------------------------------------------------------------------
  function drawToc() {
    fill(toc,
      h("div", { class: "toc-head" }, h("h2", {}, "Hướng dẫn Redis"),
        h("p", {}, `${lessons.filter((l) => seen.has(l.id)).length}/${lessons.length} bài đã xem`)),
      h("nav", { class: "toc-list" }, lessons.map((l, i) => h("a", {
        class: `toc-item ${seen.has(l.id) ? "seen" : ""}`, href: "#", "aria-current": current?.id === l.id ? "page" : null,
        onclick: (e) => { e.preventDefault(); open(l.id); },
      }, h("span", { class: "toc-num" }, seen.has(l.id) && current?.id !== l.id ? icon("check", 14) : String(i + 1)),
      h("span", { class: "toc-text" }, h("strong", {}, l.title), h("small", {}, l.summary))))));
  }

  // ---- one lesson -----------------------------------------------------------------------------------------
  function stepCard(st, lesson) {
    const noConn = !ctx.conn;
    const main = st.edit
      ? h("button", { type: "button", class: "step-run", onclick: () => prefill(st.cmd), title: "Đưa vào ô gõ để sửa rồi Enter" }, icon("edit", 13), "Sửa rồi chạy")
      : h("button", { type: "button", class: "step-run", disabled: noConn, title: noConn ? "Chọn một kết nối trước" : "Chạy trong CLI bên cạnh",
        onclick: () => run(st.cmd, lesson) }, icon("play", 13), "Chạy");
    const label = st.error ? "Kết quả: lỗi này là đúng ý" : st.vary ? "Kết quả mẫu (trên máy bạn sẽ khác)" : "Kết quả";
    return h("div", { class: "step" },
      h("div", { class: "step-cmd" },
        h("code", {}, st.cmd),
        h("div", { class: "step-acts" },
          !st.edit && iconBtn("edit", "Đưa vào ô gõ để sửa", { kind: "plain sm", onclick: () => prefill(st.cmd) }),
          iconBtn("copy", "Chép lệnh", { kind: "plain sm", onclick: () => copyText(st.cmd, "Đã chép lệnh") }),
          main)),
      st.note && h("p", { class: "step-note" }, rich(st.note)),
      st.out && h("div", { class: `step-out ${st.error ? "is-error" : ""}` },
        h("span", { class: "step-out-label" }, label),
        h("pre", {}, st.out.join("\n"))));
  }

  function notices(lesson) {
    const out = [];
    if (!ctx.conn) {
      out.push(h("div", { class: "notice info" }, icon("info", 16),
        h("span", {}, "Chưa chọn kết nối: đọc bài được, muốn chạy thử thì ", h("a", { href: "#/ket-noi" }, "thêm một kết nối Redis"), ".")));
      return out;
    }
    if (ctx.conn.readonly) {
      out.push(h("div", { class: "notice" }, icon("lock", 16),
        h("span", {}, `Kết nối "${ctx.conn.name}" đang chỉ đọc: các lệnh ghi trong bài sẽ bị chặn. Chọn kết nối khác để thực hành.`)));
    }
    if (needsOtherDb(lesson)) {
      out.push(h("div", { class: "notice" }, icon("alert", 16),
        h("span", { class: "grow" }, `Bài này chạy trên db${lesson.db}, bạn đang ở db${ctx.db}.`),
        btn(`Chuyển sang db${lesson.db}`, { size: "sm", onclick: () => ctx.setDb(lesson.db) }, "database")));
    } else if (lesson.db == null && lesson.sections) {
      const keys = ctx.dbs?.keyspace?.[ctx.db]?.keys || 0;
      if (keys > 0) {
        const total = ctx.dbs?.databases ?? 16;
        let empty = null;
        for (let n = Math.min(total, 16) - 1; n >= 0; n--) if (!ctx.dbs.keyspace[n]) { empty = n; break; }
        out.push(h("div", { class: "notice info" }, icon("info", 16),
          h("span", { class: "grow" }, `db${ctx.db} đang có ${fmt.num(keys)} key. Ví dụ chỉ dùng key hoc:, nhưng nên thực hành ở một database trống.`),
          empty != null && btn(`Sang db${empty} (trống)`, { size: "sm", onclick: () => ctx.setDb(empty) }, "database")));
      }
    }
    return out;
  }

  function drawLesson() {
    const lesson = current;
    const i = lessons.indexOf(lesson);
    const select = h("select", { class: "lesson-select", "aria-label": "Chọn bài", onchange: (e) => open(e.target.value) },
      lessons.map((l, n) => h("option", { value: l.id, selected: l.id === lesson.id }, `${n + 1}. ${l.title}`)));
    const prev = lessons[i - 1];
    const next = lessons[i + 1];
    fill(body, h("div", { class: "lesson" },
      select,
      h("header", { class: "lesson-head" },
        h("span", { class: "lesson-ic" }, icon(lesson.icon || "book", 22)),
        h("div", {}, h("small", {}, `Bài ${i + 1}/${lessons.length}`), h("h1", {}, lesson.title), h("p", {}, lesson.summary))),
      notices(lesson),
      (lesson.intro || []).map((p) => h("p", { class: "lesson-p" }, rich(p))),
      lesson.usecase && h("div", { class: "callout" }, icon("zap", 18), h("p", {}, rich(lesson.usecase))),
      (lesson.sections || []).map((s) => h("section", { class: "lesson-sec" },
        h("h2", {}, s.title),
        (s.text || []).map((p) => h("p", { class: "lesson-p" }, rich(p))),
        s.steps.map((st) => stepCard(st, lesson)))),
      lesson.cheatsheet && h("div", { class: "cheat-grid" }, lesson.cheatsheet.map((g) => h("div", { class: "card cheat" },
        h("h3", {}, g.group),
        h("table", {}, h("tbody", {}, g.items.map(([cmd, desc]) => h("tr", {},
          h("td", {}, h("button", { type: "button", class: "cheat-cmd", title: "Đưa vào ô gõ", onclick: () => prefill(cmd) }, cmd)),
          h("td", {}, desc)))))))),
      lesson.tips?.length && h("div", { class: "tips" },
        h("h3", {}, icon("sparkles", 16), "Mẹo"),
        h("ul", {}, lesson.tips.map((t) => h("li", {}, rich(t))))),
      lesson.cleanup && h("section", { class: "lesson-sec" },
        h("h2", {}, "Dọn dẹp"),
        h("p", { class: "lesson-p" }, "Xoá những key (và chỉ mục) bài này đã tạo."),
        stepCard({ cmd: lesson.cleanup }, lesson)),
      h("nav", { class: "lesson-nav" },
        prev ? btn(`${prev.title}`, { onclick: () => open(prev.id) }, "left") : h("span"),
        next ? h("button", { type: "button", class: "btn primary", onclick: () => open(next.id) }, h("span", {}, `Bài tiếp: ${next.title}`), icon("right", 18)) : h("span", { class: "faint" }, "Hết bài. Thử lại ở trang Key và Tổng quan nhé!"))));
  }

  function open(id) {
    current = lessons.find((l) => l.id === id) || lessons[0];
    seen.add(current.id);
    prefs.set("guide-seen", [...seen]);
    prefs.set("guide-last", current.id);
    ctx.replaceParams(ctx.conn ? { db: ctx.db, bai: current.id } : { bai: current.id });
    drawToc();
    drawLesson();
    body.scrollTop = 0;
  }

  // The database list arrives after the page: redraw the "this database has keys" notice then.
  window.addEventListener("dbschange", () => { if (!el.hidden && current) drawLesson(); });

  return {
    el,
    title: "Hướng dẫn",
    async show(route) {
      if (!lessons.length) {
        fill(body, spinner("Đang tải bài…"));
        try {
          ({ lessons } = await loadGuide());
        } catch (e) {
          fill(body, emptyState("alert", "Không tải được hướng dẫn", e.message));
          return;
        }
      }
      drawTerm();
      const want = route.params.get("bai") || prefs.get("guide-last") || lessons[0].id;
      if (!current || current.id !== want || route.changed) {
        current = lessons.find((l) => l.id === want) || lessons[0];
        seen.add(current.id);
        prefs.set("guide-seen", [...seen]);
        prefs.set("guide-last", current.id);
        drawToc();
        drawLesson();
        body.scrollTop = 0;
      } else {
        drawLesson();      // db or connection notices may have changed
      }
    },
  };
}
