// Encryption in the browser (Web Crypto API). The server receives an auth key (to log in) and ciphertext, never the
// master password or a key that decrypts anything.
//
//   master password ──PBKDF2-SHA256 (600 000 rounds, per-account salt)──▶ master key (256 bit)
//   master key ──HKDF "password-manager/auth"──▶ auth key: sent at login, the server keeps a salted hash of it
//   master key ──HKDF "password-manager/wrap"──▶ wrapping key (AES-256-GCM): decrypts the vault key
//   vault key (random AES-256-GCM key, one per account) ──▶ encrypts every item
//
// A new master password re-wraps the same vault key, so the items need not be encrypted again.
// Ciphertext: "1." + base64(12-byte IV || AES-GCM output). The item id is bound in as additional data, so the server
// cannot swap one item's ciphertext for another's.

const te = new TextEncoder();
const td = new TextDecoder();
const VERSION = "1";
const NO_SALT = new Uint8Array(0);   // HKDF with an empty salt = HashLen zero bytes (RFC 5869)

export const DEFAULT_ITERATIONS = 600000;

export function b64(bytes) {
  const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000));
  return btoa(s);
}

export function unb64(text) {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const newKdf = (iterations = DEFAULT_ITERATIONS) => ({ iterations, salt: b64(randomBytes(16)) });

// Web Crypto exists only on HTTPS pages and on localhost.
export const cryptoAvailable = () => Boolean(globalThis.isSecureContext !== false && globalThis.crypto?.subtle);

// Vietnamese can be typed as composed (NFC) or decomposed (NFD) characters depending on the keyboard and system:
// the same visible password must give the same key.
export const normalize = (password) => password.normalize("NFC");

export async function deriveKeys(password, kdf) {
  const base = await crypto.subtle.importKey("raw", te.encode(normalize(password)), "PBKDF2", false, ["deriveBits"]);
  const master = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unb64(kdf.salt), iterations: kdf.iterations }, base, 256);
  const hkdf = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveBits", "deriveKey"]);
  const info = (label) => ({ name: "HKDF", hash: "SHA-256", salt: NO_SALT, info: te.encode(label) });
  const auth = await crypto.subtle.deriveBits(info("password-manager/auth"), hkdf, 256);
  const wrapKey = await crypto.subtle.deriveKey(info("password-manager/wrap"), hkdf, { name: "AES-GCM", length: 256 },
    false, ["encrypt", "decrypt"]);
  return { authKey: b64(auth), wrapKey };
}

async function seal(key, plain, aad) {
  const iv = randomBytes(12);
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(aad) }, key, plain));
  const box = new Uint8Array(12 + out.length);
  box.set(iv);
  box.set(out, 12);
  return `${VERSION}.${b64(box)}`;
}

async function open(key, sealed, aad) {
  const dot = sealed.indexOf(".");
  if (sealed.slice(0, dot) !== VERSION) throw new Error("Dữ liệu ở định dạng mà bản này chưa đọc được");
  const box = unb64(sealed.slice(dot + 1));
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: box.subarray(0, 12), additionalData: te.encode(aad) }, key, box.subarray(12)));
}

export const newVaultKey = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);

export async function wrapVaultKey(wrapKey, vaultKey) {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", vaultKey));
  try { return await seal(wrapKey, raw, "password-manager/vault-key"); } finally { raw.fill(0); }
}

// Fails (OperationError) when wrapKey comes from another password.
export async function unwrapVaultKey(wrapKey, wrapped) {
  const raw = await open(wrapKey, wrapped, "password-manager/vault-key");
  try { return await crypto.subtle.importKey("raw", raw, "AES-GCM", true, ["encrypt", "decrypt"]); } finally { raw.fill(0); }
}

export const encryptItem = (vaultKey, id, item) => seal(vaultKey, te.encode(JSON.stringify(item)), `password-manager/item/${id}`);

export async function decryptItem(vaultKey, id, data) {
  return JSON.parse(td.decode(await open(vaultKey, data, `password-manager/item/${id}`)));
}

export const newId = () => crypto.randomUUID();
