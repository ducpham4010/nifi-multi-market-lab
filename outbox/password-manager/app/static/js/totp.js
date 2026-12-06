// Two-step codes (TOTP, RFC 6238) from a secret saved with a login: the base32 key a site shows under its QR code,
// or the whole otpauth://totp/... link.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ALGORITHMS = { SHA1: "SHA-1", SHA256: "SHA-256", SHA512: "SHA-512" };

export function base32(text) {
  const clean = text.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  const out = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error(`Khoá có ký tự không hợp lệ: "${ch}" (base32 chỉ gồm A–Z và 2–7)`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

// -> {key, digits, period, algorithm, issuer, account}; throws Error with a Vietnamese message.
export function parseTotp(input) {
  const text = (input || "").trim();
  if (!text) throw new Error("Chưa có khoá");
  let secret = text;
  let digits = 6;
  let period = 30;
  let algorithm = "SHA-1";
  let issuer = "";
  let account = "";
  if (/^otpauth:/i.test(text)) {
    let url;
    try { url = new URL(text); } catch { throw new Error("Link otpauth:// không hợp lệ"); }
    if (url.host.toLowerCase() !== "totp") throw new Error("Chỉ hỗ trợ mã theo thời gian (otpauth://totp/…)");
    const p = url.searchParams;
    secret = p.get("secret") || "";
    digits = Number(p.get("digits") || 6);
    period = Number(p.get("period") || 30);
    algorithm = ALGORITHMS[(p.get("algorithm") || "SHA1").toUpperCase()];
    if (!algorithm) throw new Error(`Thuật toán ${p.get("algorithm")} không được hỗ trợ`);
    const label = decodeURIComponent(url.pathname.replace(/^\//, ""));
    const [left, right] = label.includes(":") ? label.split(/:(.*)/s) : ["", label];
    issuer = p.get("issuer") || left.trim();
    account = (right || "").trim();
  }
  if (![6, 7, 8].includes(digits)) throw new Error("Số chữ số của mã phải là 6, 7 hoặc 8");
  if (!(period >= 10 && period <= 300)) throw new Error("Chu kỳ phải từ 10 đến 300 giây");
  const key = base32(secret);
  if (key.length < 10) throw new Error("Khoá quá ngắn (cần ít nhất 16 ký tự base32)");
  return { key, digits, period, algorithm, issuer, account };
}

// -> {code, remaining} for the time given (ms).
export async function totp(cfg, now = Date.now()) {
  const step = Math.floor(now / 1000 / cfg.period);
  const msg = new Uint8Array(8);
  let c = step;
  for (let i = 7; i >= 0; i -= 1) {
    msg[i] = c % 256;
    c = Math.floor(c / 256);
  }
  const key = await crypto.subtle.importKey("raw", cfg.key, { name: "HMAC", hash: cfg.algorithm }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) * 2 ** 24) + (mac[off + 1] << 16) + (mac[off + 2] << 8) + mac[off + 3];
  const code = String(bin % 10 ** cfg.digits).padStart(cfg.digits, "0");
  return { code, remaining: cfg.period - (Math.floor(now / 1000) % cfg.period) };
}
