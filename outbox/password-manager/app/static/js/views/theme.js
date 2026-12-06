// Light / dark / system theme. The choice is per browser (theme.js applies it before the first paint).
import { icon, iconBtn, local, menu } from "../lib.js";

const LABELS = { system: "Theo hệ thống", light: "Sáng", dark: "Tối" };

export function applyTheme(choice) {
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
}

const isDark = () => document.documentElement.dataset.theme === "dark"
  || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);

export function themeButton(kind = "plain") {
  const b = iconBtn(isDark() ? "moon" : "sun", "Giao diện sáng/tối", { kind });
  b.addEventListener("click", () => menu(b, Object.entries(LABELS).map(([value, label]) => ({
    label, icon: value === "system" ? "monitor" : value === "light" ? "sun" : "moon",
    hint: (local.get("theme", "system") === value) ? "✓" : "",
    onclick: () => {
      local.set("theme", value);
      applyTheme(value);
      for (const el of document.querySelectorAll(".theme-btn")) el.replaceChildren(icon(isDark() ? "moon" : "sun", 18));
    },
  }))));
  b.classList.add("theme-btn");
  return b;
}
