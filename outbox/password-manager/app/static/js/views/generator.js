// Random password dialog. The options are remembered per browser.
import { DEFAULT_OPTIONS, generate, generatedBits, rate } from "../gen.js";
import { copy, fill, h, iconBtn, local, modal, toggle } from "../lib.js";
import { colored } from "../widgets.js";

const KINDS = [
  ["lower", "Chữ thường", "a–z"],
  ["upper", "Chữ hoa", "A–Z"],
  ["digits", "Chữ số", "0–9"],
  ["symbols", "Ký tự đặc biệt", "!@#$%…"],
];

export function openGenerator({ onUse, copySeconds = 0 } = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...local.get("gen", {}) };
  let value = "";
  const out = h("div", { class: "gen-out", "aria-live": "polite" });
  const rating = h("div", { class: "gen-rating" });
  const regen = () => {
    value = generate(opts);
    fill(out, colored(value));
    const r = rate(generatedBits(opts));
    rating.dataset.score = String(r.score);
    fill(rating, h("span", { class: "meter-bars" }, [0, 1, 2, 3].map(() => h("i"))), h("span", {}, `${r.label} · ~${r.bits} bit`));
  };
  const remember = () => local.set("gen", opts);
  const lenOut = h("output", { class: "gen-len" }, String(opts.length));
  const len = h("input", { type: "range", class: "range", min: "8", max: "64", value: String(opts.length), "aria-label": "Độ dài" });
  len.addEventListener("input", () => {
    opts.length = Number(len.value);
    lenOut.textContent = len.value;
    remember();
    regen();
  });
  const switches = KINDS.map(([key, label, hint]) => {
    const t = toggle(label, opts[key], hint);
    t.input.addEventListener("change", () => {
      opts[key] = t.input.checked;
      if (!KINDS.some(([k]) => opts[k])) { opts[key] = true; t.input.checked = true; }
      remember();
      regen();
    });
    return t;
  });
  const ambiguous = toggle("Tránh ký tự dễ nhầm", opts.avoidAmbiguous, "I l 1 O 0 o | ` ' \"");
  ambiguous.input.addEventListener("change", () => { opts.avoidAmbiguous = ambiguous.input.checked; remember(); regen(); });
  regen();
  const body = h("div", { class: "gen" },
    h("div", { class: "gen-box" }, out,
      h("div", { class: "gen-tools" },
        iconBtn("refresh", "Tạo mật khẩu khác", { kind: "plain", onclick: regen }),
        iconBtn("copy", "Chép", { kind: "plain", onclick: () => copy(value, "Đã chép mật khẩu", copySeconds) }))),
    rating,
    h("div", { class: "gen-length" }, h("span", { class: "field-label" }, "Độ dài"), len, lenOut),
    h("div", { class: "gen-switches" }, switches, ambiguous));
  modal({
    title: "Tạo mật khẩu",
    subtitle: "Ngẫu nhiên bằng crypto.getRandomValues, tạo ngay trên trình duyệt",
    body,
    actions: onUse
      ? [{ label: "Huỷ" }, { label: "Dùng mật khẩu này", kind: "primary", icon: "check", submit: true, onclick: () => onUse(value) }]
      : [{ label: "Đóng" }, { label: "Chép", kind: "primary", icon: "copy", submit: true, onclick: () => copy(value, "Đã chép mật khẩu", copySeconds) }],
  });
}
