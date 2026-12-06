// Password generator (crypto.getRandomValues, no modulo bias) and a strength estimate for typed passwords.

export const SETS = {
  lower: "abcdefghijklmnopqrstuvwxyz",
  upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  digits: "0123456789",
  symbols: "!@#$%^&*()-_=+[]{};:,.?/~",
};
const AMBIGUOUS = /[Il1O0o|`'"]/g;

export const DEFAULT_OPTIONS = { length: 20, lower: true, upper: true, digits: true, symbols: true, avoidAmbiguous: true };

function randomInt(n) {
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % n;
}

function pools(opts) {
  const chosen = Object.keys(SETS).filter((k) => opts[k]).map((k) => SETS[k]);
  const list = chosen.length ? chosen : [SETS.lower];
  return opts.avoidAmbiguous ? list.map((s) => s.replace(AMBIGUOUS, "")) : list;
}

// Every chosen kind of character appears at least once (when the length allows).
export function generate(options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const length = Math.max(4, Math.min(128, Math.round(opts.length)));
  const sets = pools(opts);
  const all = sets.join("");
  for (;;) {
    let out = "";
    for (let i = 0; i < length; i += 1) out += all[randomInt(all.length)];
    if (length < sets.length || sets.every((s) => [...out].some((c) => s.includes(c)))) return out;
  }
}

export const generatedBits = (options = {}) => {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  return Math.round(opts.length * Math.log2(pools(opts).join("").length));
};

const COMMON = new Set(["password", "passw0rd", "matkhau", "123456", "12345678", "123456789", "1234567890",
  "qwerty", "qwertyuiop", "abc123", "111111", "123123", "admin", "administrator", "root", "toor", "letmein", "welcome",
  "iloveyou", "000000", "1q2w3e4r", "zaq12wsx", "asdfgh", "abcd1234", "changeme", "default", "secret", "dragon",
  "monkey", "anhyeuem", "emyeuanh", "vietnam", "hanoi", "saigon", "elastic", "postgres", "oracle", "guest", "test",
  "user", "demo", "master", "login", "pass", "p@ss"]);
const ROWS = ["abcdefghijklmnopqrstuvwxyz", "qwertyuiop", "asdfghjkl", "zxcvbnm", "0123456789"];
const LEET = { "@": "a", 4: "a", 3: "e", 1: "i", "!": "i", 0: "o", $: "s", 5: "s", 7: "t" };

// "abcd", "4321", "qwer": a straight run along the alphabet, the digits or a keyboard row.
function isRun(s) {
  const t = s.toLowerCase();
  if (t.length < 3) return false;
  return ROWS.some((row) => row.includes(t) || row.includes([...t].reverse().join("")));
}

function wordCase(s) {
  const lower = s.toLowerCase();
  const upper = s.toUpperCase();
  return s === lower || s === upper || (s[0] === upper[0] && s.slice(1) === lower.slice(1));
}

// -> {score 0..4, bits, label}. A rough estimate in the spirit of zxcvbn: the password is cut into runs of letters,
// digits and other characters. Short runs cost what random characters cost; a run of 4+ letters is priced like a
// word, a year or a straight run of digits like a handful of guesses, and common passwords (also with @ for a, 0 for
// o…) hardly count. Good enough to warn, not a guarantee.
export function strength(password) {
  if (!password) return { score: 0, bits: 0, label: "" };
  const chars = [...password];
  let pool = 0;
  if (/[a-z]/.test(password)) pool += 26;
  if (/[A-Z]/.test(password)) pool += 26;
  if (/[^\x00-\x7F]/.test(password) && /\p{L}/u.test(password.replace(/[A-Za-z]/g, ""))) pool += 40;
  if (/\d/.test(password)) pool += 10;
  if (/[^\p{L}\d]/u.test(password)) pool += 33;
  const per = Math.log2(Math.max(pool, 2));
  let bits = 0;
  for (const seg of password.match(/\p{L}+|\d+|[^\p{L}\d]+/gu)) {
    const n = [...seg].length;
    if (n >= 3 && new Set(seg).size === 1) bits += 4;
    else if (/^\d+$/.test(seg) && n >= 3) bits += /^(19|20)\d\d$/.test(seg) ? 7 : isRun(seg) ? 4 : n * Math.log2(10);
    else if (/^\p{L}+$/u.test(seg) && n >= 4 && wordCase(seg)) {
      // lower, UPPER or Capitalised: typed like a word. Case changes inside the run look random and keep full price.
      bits += (isRun(seg) ? 6 : Math.min(n * per, 11 + 1.2 * n)) + (seg === seg.toLowerCase() ? 0 : 1);
    } else bits += n * per;
  }
  const lower = password.toLowerCase();
  // A common password inside a longer one ("MyPassword!") is worth a few bits, not its length.
  const inside = [...COMMON].filter((w) => w.length >= 5 && lower.includes(w)).sort((a, b) => b.length - a.length)[0];
  if (inside) bits -= inside.length * per - 6;
  const core = lower.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  const plain = [...lower].map((c) => LEET[c] || c).join("").replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (COMMON.has(lower) || COMMON.has(core) || COMMON.has(plain)) bits = Math.min(bits, 18);
  return rate(Math.round(Math.min(bits, chars.length * per)));
}

export function rate(bits) {
  const score = bits < 28 ? 0 : bits < 40 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4;
  return { score, bits, label: ["Rất yếu", "Yếu", "Tạm được", "Mạnh", "Rất mạnh"][score] };
}
