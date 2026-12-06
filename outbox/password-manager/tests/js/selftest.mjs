// Checks of the browser modules that need no page: node tests/js/selftest.mjs [vectors.json]
// With a vectors file (written by tests/test_js.py) it also reads Python's ciphertext and prints its own for Python
// to read: both sides must agree byte for byte on the key derivation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as c from "../../app/static/js/crypto.js";
import { base32, parseTotp, totp } from "../../app/static/js/totp.js";
import { generate, generatedBits, strength, SETS } from "../../app/static/js/gen.js";
import { exportCsv, importRows, parseCsv, toCsv } from "../../app/static/js/csv.js";

const out = {};

// ---- TOTP: RFC 6238 appendix B (8 digits; the seeds are ASCII, given here as base32)
const seeds = {
  "SHA-1": "12345678901234567890",
  "SHA-256": "12345678901234567890123456789012",
  "SHA-512": "1234567890123456789012345678901234567890123456789012345678901234",
};
const expect = {
  59: ["94287082", "46119246", "90693936"],
  1111111109: ["07081804", "68084774", "25091201"],
  1234567890: ["89005924", "91819424", "93441116"],
  20000000000: ["65353130", "77737706", "47863826"],
};
const enc32 = (s) => {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const b of Buffer.from(s)) bits += b.toString(2).padStart(8, "0");
  let o = "";
  for (let i = 0; i < bits.length; i += 5) o += A[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return o;
};
for (const [t, codes] of Object.entries(expect)) {
  for (const [i, alg] of ["SHA-1", "SHA-256", "SHA-512"].entries()) {
    const name = alg.replace("-", "");
    const cfg = parseTotp(`otpauth://totp/ACME:alice?secret=${enc32(seeds[alg])}&digits=8&algorithm=${name}`);
    const { code } = await totp(cfg, Number(t) * 1000);
    assert.equal(code, codes[i], `TOTP ${alg} at ${t}`);
  }
}
const g = parseTotp("otpauth://totp/GitLab%20c%C3%B4ng%20ty:ducpham?secret=JBSWY3DPEHPK3PXP&issuer=GitLab");
assert.equal(g.issuer, "GitLab");
assert.equal(g.account, "ducpham");
assert.equal(g.digits, 6);
assert.deepEqual([...base32("jbsw y3dp-ehpk3pxp")], [...base32("JBSWY3DPEHPK3PXP")]);
assert.throws(() => parseTotp("JBSWY3DP!"), /không hợp lệ/);
assert.throws(() => parseTotp("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP"), /theo thời gian/);
assert.throws(() => parseTotp("JBSW"), /quá ngắn/);
assert.equal((await totp(parseTotp("JBSWY3DPEHPK3PXP"), 30_000)).remaining, 30);

// ---- generator
for (let i = 0; i < 200; i += 1) {
  const pw = generate({ length: 12 });
  assert.equal(pw.length, 12);
  for (const s of Object.values(SETS)) assert.ok([...pw].some((ch) => s.includes(ch)), `${pw} lacks one of ${s}`);
  assert.ok(!/[Il1O0o]/.test(pw), "avoidAmbiguous");
}
assert.match(generate({ length: 30, upper: false, digits: false, symbols: false }), /^[a-z]{30}$/);
assert.match(generate({ length: 16, lower: false, upper: false, symbols: false, avoidAmbiguous: false }), /^\d{16}$/);
assert.equal(generatedBits({ length: 20, avoidAmbiguous: false }), 129);   // 20 × log2(26 + 26 + 10 + 25)
const scores = {
  "123456": 0, "admin123": 0, "Password2024": 0, "P@ssw0rd": 0, "matkhau@123": 0, "aaaaaaaa": 0, "qwertyuiop": 0,
  "elastic@123": 0, "Jira@2024": 1, "Thu,Do\"i@2025!x": 3, "x7#Kq9!vT2@pLm4$Rw8z": 4,
  "Mèo mướp ăn 3 con cá lúc 7 giờ!": 4, "K8s-Argo!lab-2026": 4,
};
for (const [pw, score] of Object.entries(scores)) assert.equal(strength(pw).score, score, `strength(${pw}) = ${JSON.stringify(strength(pw))}`);
// Generated 20-character passwords rate "Rất mạnh" (a heuristic: allow a stray miss in 2 000, none seen in 200 000).
let below = 0;
for (let i = 0; i < 2000; i += 1) if (strength(generate()).score < 4) below += 1;
assert.ok(below <= 2, `${below} of 2000 generated passwords rated below 'Rất mạnh'`);
assert.ok(strength("MyPassword!").score <= 1, "a common password inside a longer one");
assert.equal(strength("").label, "");

// ---- CSV
assert.deepEqual(parseCsv('a,b\r\n"x, ""y""","line1\nline2"\n\n'), [["a", "b"], ['x, "y"', "line1\nline2"]]);
assert.deepEqual(parseCsv(toCsv([["a b ", 'q"', "1,2"]])), [["a b ", 'q"', "1,2"]]);
const chrome = importRows(parseCsv("﻿name,url,username,password,note\ngitlab.local,https://gitlab.local/users/sign_in,an,p@ss,\n,https://www.example.com/,bo,pw2,ghi chú\n"));
assert.equal(chrome.format, "Chrome / Edge");
assert.equal(chrome.items[1].name, "example.com");
assert.equal(chrome.items[1].notes, "ghi chú");
const firefox = importRows(parseCsv('"url","username","password","httpRealm","formActionOrigin","guid","timeCreated","timeLastUsed","timePasswordChanged"\n"https://jira.local","an","s3cret",,"https://jira.local","{x}","1","1","1"\n'));
assert.equal(firefox.format, "Firefox");
assert.equal(firefox.items[0].name, "jira.local");
const mine = [{ type: "login", name: "Grafana", folder: "Giám sát", favorite: true, username: "admin", password: 'a,"b"\nc',
  urls: ["https://grafana.local", "http://10.0.0.5:3000"], totp: "JBSWY3DPEHPK3PXP", notes: "dòng 1\ndòng 2",
  fields: [{ name: "Org", value: "Main", hidden: false }] },
{ type: "note", name: "Wifi", folder: "", favorite: false, username: "", password: "", urls: [], totp: "", notes: "SSID: x", fields: [] }];
const back = importRows(parseCsv(exportCsv(mine)));
assert.equal(back.format, "Bitwarden / Password Manager");
assert.deepEqual(back.items, mine);
assert.throws(() => importRows(parseCsv("a,b\n1,2\n")), /password/);

// ---- crypto round trip, then the cross-check with Python
const kdf = c.newKdf(100000);
const keys = await c.deriveKeys("Mật khẩu chính", kdf);
const keysNfd = await c.deriveKeys("Mật khẩu chính".normalize("NFD"), kdf);
assert.equal(keys.authKey, keysNfd.authKey, "NFC and NFD give one key");
const vk = await c.newVaultKey();
const wrapped = await c.wrapVaultKey(keys.wrapKey, vk);
const vk2 = await c.unwrapVaultKey(keys.wrapKey, wrapped);
const id = c.newId();
const sealed = await c.encryptItem(vk, id, { name: "x", password: "y" });
assert.deepEqual(await c.decryptItem(vk2, id, sealed), { name: "x", password: "y" });
await assert.rejects(c.decryptItem(vk2, c.newId(), sealed), "an item's ciphertext only opens under its own id");
const wrong = await c.deriveKeys("sai", kdf);
await assert.rejects(c.unwrapVaultKey(wrong.wrapKey, wrapped));

if (process.argv[2]) {
  const v = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const k = await c.deriveKeys(v.password, v.kdf);
  assert.equal(k.authKey, v.auth_key, "auth key equals Python's");
  const vault = await c.unwrapVaultKey(k.wrapKey, v.wrapped_key);
  assert.equal(c.b64(await crypto.subtle.exportKey("raw", vault)), v.vault_key);
  assert.deepEqual(await c.decryptItem(vault, v.item_id, v.item_data), v.item);
  const jsId = c.newId();
  out.item_id = jsId;
  out.item_data = await c.encryptItem(vault, jsId, v.item);
  out.wrapped_key = await c.wrapVaultKey(k.wrapKey, vault);
}

console.log(JSON.stringify({ ok: true, ...out }));
