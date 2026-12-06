// The open vault: keys and decrypted items live only in this page's memory, and lock() drops them. Reloading the
// page locks it too: nothing that decrypts is ever written to storage.
import {
  decryptItem, deriveKeys, encryptItem, newId, newKdf, newVaultKey, unwrapVaultKey, wrapVaultKey,
} from "./crypto.js";
import { strength } from "./gen.js";
import { api, fold } from "./lib.js";

export const state = {
  user: null,          // {id, username, is_admin}
  kdf: null,           // {iterations, salt}
  wrapped: null,       // the vault key, encrypted with the master key
  prefs: { lock_minutes: 15, clipboard_seconds: 30 },
  key: null,           // the vault key (CryptoKey)
  entries: new Map(),  // id -> {id, rev, created_at, updated_at, item} or {..., error}
};

const listeners = new Set();
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = (what, detail) => { for (const fn of listeners) fn(what, detail); };

export const isOpen = () => state.key != null;

export function blankItem(type = "login") {
  return { type, name: "", folder: "", favorite: false, username: "", password: "", urls: [], totp: "", notes: "",
    fields: [], history: [], password_updated_at: null };
}

// Fill in what an older or imported item lacks, so the views can rely on every field.
export function normalizeItem(raw) {
  const it = { ...blankItem(raw?.type === "note" ? "note" : "login"), ...(raw || {}) };
  it.urls = Array.isArray(it.urls) ? it.urls.filter((u) => typeof u === "string" && u.trim()) : [];
  it.fields = Array.isArray(it.fields) ? it.fields.filter((f) => f && (f.name || f.value))
    .map((f) => ({ name: String(f.name || ""), value: String(f.value || ""), hidden: Boolean(f.hidden) })) : [];
  it.history = Array.isArray(it.history) ? it.history.filter((x) => x && x.password).slice(0, 10) : [];
  for (const k of ["name", "folder", "username", "password", "totp", "notes"]) it[k] = typeof it[k] === "string" ? it[k] : "";
  it.favorite = Boolean(it.favorite);
  return it;
}

// ---- opening and locking -----------------------------------------------------------------------------------
async function opened(res, vaultKey) {
  state.user = res.user;
  state.kdf = res.kdf;
  state.wrapped = res.wrapped_key;
  state.prefs = res.prefs;
  state.key = vaultKey;
  await reload();
  emit("unlock");
}

export async function unlock(username, password) {
  const kdf = await api("/api/prelogin", { method: "POST", body: { username } });
  const keys = await deriveKeys(password, kdf);
  const res = await api("/api/login", { method: "POST", body: { username, auth_key: keys.authKey } });
  await opened(res, await unwrapVaultKey(keys.wrapKey, res.wrapped_key));
}

// A new account: the first one (/api/setup, extra {username}) or from an invite (/api/invites/accept, extra {token}).
// The vault key is made here, in the browser.
export async function createAccount(path, extra, password, iterations) {
  const kdf = newKdf(iterations);
  const keys = await deriveKeys(password, kdf);
  const vaultKey = await newVaultKey();
  const res = await api(path, { method: "POST", body: {
    ...extra, kdf, auth_key: keys.authKey, wrapped_key: await wrapVaultKey(keys.wrapKey, vaultKey),
  } });
  await opened(res, vaultKey);
}

export function lock(reason = "manual") {
  if (!state.key && !state.user) return;
  api("/api/logout", { method: "POST", keepalive: true }).catch(() => {});
  const username = state.user?.username;
  state.key = null;
  state.user = null;
  state.wrapped = null;
  state.entries = new Map();
  emit("lock", { reason, username });
}

// ---- items -------------------------------------------------------------------------------------------------
export async function reload() {
  const { items } = await api("/api/items");
  const entries = await Promise.all(items.map(async (row) => {
    const meta = { id: row.id, rev: row.rev, created_at: row.created_at * 1000, updated_at: row.updated_at * 1000 };
    try { return { ...meta, item: normalizeItem(await decryptItem(state.key, row.id, row.data)) }; } catch {
      return { ...meta, error: "Không giải mã được mục này" };
    }
  }));
  state.entries = new Map(entries.map((e) => [e.id, e]));
  emit("items");
}

// Save a new item (entry null) or a change. A changed password goes into the item's history.
export async function save(entry, item) {
  const now = Date.now();
  const next = normalizeItem(item);
  if (entry?.item) {
    const old = entry.item;
    if (old.password && old.password !== next.password) {
      next.history = [{ password: old.password, changed_at: now }, ...(old.history || [])].slice(0, 10);
      next.password_updated_at = now;
    }
  } else if (next.password) next.password_updated_at = now;
  const id = entry?.id || newId();
  const data = await encryptItem(state.key, id, next);
  let saved;
  if (entry) {
    saved = await api(`/api/items/${id}`, { method: "PUT", body: { data, rev: entry.rev } });
    saved = { ...entry, rev: saved.rev, updated_at: saved.updated_at * 1000, item: next };
  } else {
    const r = await api("/api/items", { method: "POST", body: { id, data } });
    saved = { id, rev: r.rev, created_at: r.created_at * 1000, updated_at: r.updated_at * 1000, item: next };
  }
  state.entries.set(id, saved);
  emit("items", { saved: id });
  return saved;
}

export async function remove(entry) {
  await api(`/api/items/${entry.id}?rev=${entry.rev}`, { method: "DELETE" });
  state.entries.delete(entry.id);
  emit("items", { removed: entry.id });
}

const fingerprint = (it) => JSON.stringify([it.type, fold(it.name).trim(), it.username, it.password, (it.urls || [])[0] || "", it.notes]);

// Add many items (import). Items equal to one already in the vault (same name, user, password, first website and
// note) are skipped. -> {added, duplicates}
export async function importItems(items, onProgress) {
  const seen = new Set([...state.entries.values()].filter((e) => e.item).map((e) => fingerprint(e.item)));
  const fresh = [];
  let duplicates = 0;
  for (const raw of items) {
    const it = normalizeItem(raw);
    const fp = fingerprint(it);
    if (seen.has(fp)) { duplicates += 1; continue; }
    seen.add(fp);
    if (it.password && !it.password_updated_at) it.password_updated_at = Date.now();
    fresh.push(it);
  }
  let added = 0;
  for (let i = 0; i < fresh.length; i += 200) {
    const chunk = await Promise.all(fresh.slice(i, i + 200).map(async (it) => {
      const id = newId();
      return { id, data: await encryptItem(state.key, id, it), item: it };
    }));
    const res = await api("/api/items/bulk", { method: "POST", body: { items: chunk.map(({ id, data }) => ({ id, data })) } });
    res.items.forEach((r, n) => {
      state.entries.set(r.id, { id: r.id, rev: r.rev, created_at: r.created_at * 1000, updated_at: r.updated_at * 1000, item: chunk[n].item });
    });
    added += chunk.length;
    onProgress?.(added, fresh.length);
  }
  emit("items");
  return { added, duplicates };
}

// ---- master password, preferences --------------------------------------------------------------------------
// True when `password` is the current master password (checked here: it must open the wrapped vault key).
export async function verifyMaster(password) {
  try {
    const keys = await deriveKeys(password, state.kdf);
    await unwrapVaultKey(keys.wrapKey, state.wrapped);
    return true;
  } catch { return false; }
}

export async function changeMaster(current, next) {
  const cur = await deriveKeys(current, state.kdf);
  try { await unwrapVaultKey(cur.wrapKey, state.wrapped); } catch { throw new Error("Mật khẩu chính hiện tại không đúng"); }
  const kdf = newKdf(Math.max(state.kdf.iterations, 600000));
  const keys = await deriveKeys(next, kdf);
  const res = await api("/api/account/password", { method: "POST", body: {
    auth_key: cur.authKey, kdf, new_auth_key: keys.authKey, wrapped_key: await wrapVaultKey(keys.wrapKey, state.key),
  } });
  state.kdf = res.kdf;
  state.wrapped = res.wrapped_key;
}

export async function setPrefs(changes) {
  const res = await api("/api/account/prefs", { method: "PUT", body: { ...state.prefs, ...changes } });
  state.prefs = res.prefs;
  emit("prefs");
}

// ---- backups -----------------------------------------------------------------------------------------------
// The encrypted backup is the server's own ciphertext plus what opens it (KDF settings, wrapped vault key): it opens
// with the master password in use when it was made, on this or another install.
export async function encryptedBackup() {
  const { items } = await api("/api/items");
  return JSON.stringify({
    format: "password-manager-backup", version: 1, exported_at: new Date().toISOString(), username: state.user.username,
    kdf: state.kdf, wrapped_key: state.wrapped, items: items.map(({ id, data }) => ({ id, data })),
  }, null, 1);
}

// -> list of items (decrypted) from a backup file and its master password.
export async function readBackup(text, password) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error("File không phải JSON"); }
  if (doc?.format !== "password-manager-backup" || !doc.kdf || !doc.wrapped_key || !Array.isArray(doc.items)) {
    throw new Error("Không phải file sao lưu của Password Manager");
  }
  const keys = await deriveKeys(password, doc.kdf);
  let key;
  try { key = await unwrapVaultKey(keys.wrapKey, doc.wrapped_key); } catch {
    throw new Error("Sai mật khẩu của bản sao lưu (mật khẩu chính lúc xuất file)");
  }
  const out = [];
  let failed = 0;
  for (const row of doc.items) {
    try { out.push(await decryptItem(key, row.id, row.data)); } catch { failed += 1; }
  }
  return { items: out, failed, username: doc.username, exportedAt: doc.exported_at };
}

// ---- views of the vault ------------------------------------------------------------------------------------
export const items = () => [...state.entries.values()];

export function folders() {
  const set = new Set();
  for (const e of state.entries.values()) if (e.item?.folder) set.add(e.item.folder);
  return [...set].sort((a, b) => a.localeCompare(b, "vi"));
}

const YEAR = 365 * 86400 * 1000;

// Logins worth a look: weak passwords, a password used for several items, passwords older than a year.
export function health() {
  const weak = new Set();
  const old = new Set();
  const byPassword = new Map();
  for (const e of state.entries.values()) {
    const it = e.item;
    if (!it || it.type !== "login" || !it.password) continue;
    if (strength(it.password).score <= 1) weak.add(e.id);
    if (Date.now() - (it.password_updated_at || e.created_at) > YEAR) old.add(e.id);
    byPassword.set(it.password, [...(byPassword.get(it.password) || []), e.id]);
  }
  const reused = new Set([...byPassword.values()].filter((ids) => ids.length > 1).flat());
  return { weak, reused, old };
}
