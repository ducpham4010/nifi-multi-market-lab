// Entry point: picks the screen (first account, invite, unlock, vault) and locks the vault when it sits idle, when
// the server session ends, and when the page goes away.
import { cryptoAvailable } from "./crypto.js";
import { api, hooks, toast, wipeClipboardNow } from "./lib.js";
import * as vault from "./vault.js";
import { showError, showInsecure, showInvite, showLogin, showSetup } from "./views/auth.js";
import { leaveVault, refresh, showVault } from "./views/main.js";

const root = document.getElementById("app");
let status = null;

function closeOverlays() {
  for (const d of document.querySelectorAll("dialog")) d.remove();
  document.querySelector(".popover")?.remove();
}

vault.onChange((what, detail) => {
  if (what === "unlock") {
    closeOverlays();
    showVault(root);
  } else if (what === "lock") {
    leaveVault();
    closeOverlays();
    wipeClipboardNow();
    showLogin(root, { reason: detail.reason, username: detail.username, lockMinutes: vault.state.prefs.lock_minutes });
  } else {
    refresh(what, detail);
  }
});

// The server ended the session (idle on the server side, master password changed elsewhere, account deleted).
hooks.unauthorized = () => vault.lock("expired");

// ---- idle lock ---------------------------------------------------------------------------------------------
let lastActive = Date.now();
for (const ev of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"]) {
  addEventListener(ev, () => { lastActive = Date.now(); }, { passive: true, capture: true });
}
setInterval(() => {
  if (vault.isOpen() && Date.now() - lastActive > vault.state.prefs.lock_minutes * 60_000) vault.lock("idle");
}, 5000);

// Leaving or reloading the page ends the server session (the keys go with the page anyway). A page restored from
// the back-forward cache would still hold them: start over instead.
addEventListener("pagehide", () => {
  if (vault.isOpen()) navigator.sendBeacon("/api/logout");
});
addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });

// ---- start -------------------------------------------------------------------------------------------------
const inviteToken = () => location.hash.match(/^#\/moi\/([A-Za-z0-9_-]{16,100})$/)?.[1];

// An invite link pasted into a tab that already shows the app changes only the #fragment: no reload, no boot().
addEventListener("hashchange", () => {
  const token = inviteToken();
  if (!token || !status) return;
  if (vault.isOpen()) toast("Đang mở kho của bạn: khoá kho rồi mở lại link mời", "info");
  else showInvite(root, token, status);
});

async function boot() {
  if (!cryptoAvailable()) { showInsecure(root); return; }
  try {
    status = await api("/api/status");
  } catch (err) {
    showError(root, `Không tải được trang: ${err.message}`, boot);
    return;
  }
  // A session left from before a reload cannot be used without the master password: end it before logging in.
  await api("/api/logout", { method: "POST" }).catch(() => {});
  const invite = inviteToken();
  if (invite) showInvite(root, invite, status);
  else if (status.setup) showSetup(root, status);
  else showLogin(root);
}

boot();
