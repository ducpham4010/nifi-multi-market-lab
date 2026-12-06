// Loaded as a plain script in <head>: applies the saved theme before the first paint (no flash of the wrong one).
// External file because the Content-Security-Policy allows no inline script.
try {
  var t = JSON.parse(localStorage.getItem("pm-theme"));
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (e) { /* private mode: system theme */ }
