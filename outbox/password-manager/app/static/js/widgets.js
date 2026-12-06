// Small view pieces shared by the screens.
import { strength } from "./gen.js";
import { fold, h, hostOf } from "./lib.js";

// Strength bar under a password input: meter(input) -> element that follows the input.
export function meter(input) {
  const bars = [0, 1, 2, 3].map(() => h("i"));
  const label = h("span", { class: "meter-label" });
  const el = h("div", { class: "meter", dataset: { score: "" } }, h("div", { class: "meter-bars" }, bars), label);
  const update = () => {
    const s = strength(input.value);
    el.dataset.score = input.value ? String(s.score) : "";
    label.textContent = input.value ? `${s.label} · ~${s.bits} bit` : "";
  };
  input.addEventListener("input", update);
  update();
  el.update = update;
  return el;
}

export function strengthBadge(password) {
  const s = strength(password);
  return h("span", { class: "badge strength", dataset: { score: String(s.score) }, title: `Ước lượng ~${s.bits} bit` }, s.label);
}

const HUES = 10;
function hueOf(text) {
  let n = 0;
  for (const ch of fold(text)) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return n % HUES;
}

// Letter tile for an item (no favicon fetched from anywhere: that would tell other sites what is in the vault).
export function avatar(item, size = "") {
  const name = item?.name || hostOf(item?.urls?.[0] || "") || "?";
  const letter = [...name.trim()][0]?.toUpperCase() || "?";
  return h("span", { class: `avatar ${size}`.trim(), dataset: { hue: String(hueOf(name)), type: item?.type || "login" }, "aria-hidden": "true" },
    item?.type === "note" ? "✎" : letter);
}

// A revealed password: digits and symbols coloured so that 0/O and l/1 can be told apart.
export function colored(password) {
  return h("span", { class: "pw" }, [...password].map((ch) => {
    const kind = /\d/.test(ch) ? "d" : /[A-Za-z]/.test(ch) ? "" : "s";
    return kind ? h("span", { class: `pw-${kind}` }, ch) : ch;
  }));
}

// Ring that empties as the TOTP code ages: ring() -> svg with .set(remaining, period)
export function ring() {
  const r = 9;
  const len = 2 * Math.PI * r;
  const track = h("svg:circle", { cx: "12", cy: "12", r: String(r), class: "ring-track" });
  const bar = h("svg:circle", { cx: "12", cy: "12", r: String(r), class: "ring-bar", "stroke-dasharray": String(len) });
  const svg = h("svg:svg", { viewBox: "0 0 24 24", width: "22", height: "22", class: "ring", "aria-hidden": "true" }, track, bar);
  svg.set = (remaining, period) => {
    bar.setAttribute("stroke-dashoffset", String(len * (1 - remaining / period)));
    svg.classList.toggle("low", remaining <= 5);
  };
  return svg;
}

export const spacedCode = (code) => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code.length === 8 ? `${code.slice(0, 4)} ${code.slice(4)}` : code);
