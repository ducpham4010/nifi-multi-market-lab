// One-series line chart in SVG: recessive grid, 2px line, light area, crosshair + tooltip on hover.
// lineChart({format, timeFormat}) -> element with .update(points), points = [{t: ms, v: number}]
import { fmt, h, tip } from "./lib.js";

const SVG = "http://www.w3.org/2000/svg";
const s = (tag, attrs = {}) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

// Gridline step: 1, 2 or 5 times a power of ten, about four steps up to the largest value. bytes: the same in
// KB/MB/GB (powers of 1024), so labels read 1 MB, 2 MB...; integer: never below 1.
function niceStep(max, { bytes = false, integer = false } = {}) {
  if (!(max > 0)) return 1;
  const unit = bytes ? 1024 ** Math.max(0, Math.floor(Math.log(max) / Math.log(1024))) : 1;
  const raw = max / unit / 4;
  const exp = 10 ** Math.floor(Math.log10(raw));
  const f = raw / exp;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp * unit;
  return integer || bytes ? Math.max(1, step) : step;
}

export function lineChart({ format = fmt.num, timeFormat = fmt.clock, label = "", empty = "Đang chờ số liệu…", bytes = false, integer = false } = {}) {
  const wrap = h("div", { class: "chart", role: "img", "aria-label": label });
  const svg = s("svg");
  wrap.append(svg);
  let points = [];
  let width = 0;

  const draw = () => {
    svg.replaceChildren();
    width = wrap.clientWidth - 20;
    const height = wrap.clientHeight - 10;
    if (width <= 0 || height <= 0) return;
    const left = 46, right = 8, top = 8, bottom = 20;
    const w = width - left - right, hgt = height - top - bottom;
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    if (points.length < 2) {
      const t = s("text", { x: width / 2, y: height / 2, "text-anchor": "middle", class: "axis-label" });
      t.textContent = empty;
      svg.append(t);
      return;
    }
    const t0 = points[0].t, t1 = points[points.length - 1].t;
    const peak = Math.max(...points.map((p) => p.v));
    const step = niceStep(peak, { bytes, integer });
    const ticks = Math.max(1, Math.ceil(peak / step));
    const max = step * ticks;
    const x = (t) => left + ((t - t0) / (t1 - t0 || 1)) * w;
    const y = (v) => top + hgt - (v / max) * hgt;
    for (let i = 0; i <= ticks; i++) {
      const v = step * i;
      svg.append(s("line", { x1: left, x2: left + w, y1: y(v), y2: y(v), class: "gridline" }));
      const lab = s("text", { x: left - 8, y: y(v) + 3.5, "text-anchor": "end", class: "axis-label" });
      lab.textContent = format(v);
      svg.append(lab);
    }
    for (const [t, anchor] of [[t0, "start"], [t1, "end"]]) {
      const lab = s("text", { x: x(t), y: height - 4, "text-anchor": anchor, class: "axis-label" });
      lab.textContent = timeFormat(t);
      svg.append(lab);
    }
    const d = points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)} ${y(p.v).toFixed(1)}`).join("");
    svg.append(s("path", { d: `${d}L${x(t1).toFixed(1)} ${y(0)}L${x(t0).toFixed(1)} ${y(0)}Z`, class: "area" }));
    svg.append(s("path", { d, class: "line" }));
    const cross = s("line", { y1: top, y2: top + hgt, class: "cross", visibility: "hidden" });
    const marker = s("circle", { r: 4.5, class: "marker", visibility: "hidden" });
    const hit = s("rect", { x: left, y: top, width: w, height: hgt, fill: "transparent" });
    svg.append(cross, marker, hit);
    const at = (e) => {
      const r = svg.getBoundingClientRect();
      const px = ((e.clientX - r.left) / r.width) * width;
      let best = 0;
      for (let i = 1; i < points.length; i++) if (Math.abs(x(points[i].t) - px) < Math.abs(x(points[best].t) - px)) best = i;
      return points[best];
    };
    hit.addEventListener("pointermove", (e) => {
      const p = at(e);
      cross.setAttribute("x1", x(p.t)); cross.setAttribute("x2", x(p.t)); cross.setAttribute("visibility", "visible");
      marker.setAttribute("cx", x(p.t)); marker.setAttribute("cy", y(p.v)); marker.setAttribute("visibility", "visible");
      tip.show([timeFormat(p.t), `${label ? `${label}: ` : ""}${format(p.v)}`], e.clientX, e.clientY);
    });
    hit.addEventListener("pointerleave", () => {
      cross.setAttribute("visibility", "hidden"); marker.setAttribute("visibility", "hidden"); tip.hide();
    });
  };

  new ResizeObserver(() => { if (wrap.clientWidth - 20 !== width) draw(); }).observe(wrap);
  wrap.update = (next) => { points = next.filter((p) => p.v != null && Number.isFinite(p.v)); draw(); };
  return wrap;
}
