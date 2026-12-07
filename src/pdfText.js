// Testo sicuro per i PDF generati con i font standard (Helvetica).
// Quei font coprono solo il set WinAnsi: gli altri caratteri (lettere
// straniere, emoji) vengono semplificati invece di stampare simboli strani.
const WIN_ANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
const LATIN_FALLBACK = { Ł: "L", ł: "l", Đ: "D", đ: "d", Ħ: "H", ħ: "h", ı: "i" };

function safe(value) {
  let out = "";
  for (const ch of String(value == null ? "" : value).normalize("NFC")) {
    const code = ch.codePointAt(0);
    if ((code >= 32 && code < 127) || (code >= 160 && code <= 255) || WIN_ANSI_EXTRA.has(ch)) {
      out += ch;
      continue;
    }
    if (ch === "\n" || ch === "\t") { out += " "; continue; }
    if (code === 0x202f || code === 0x2009) { out += " "; continue; } // spazi sottili (formati numerici)
    if (LATIN_FALLBACK[ch]) { out += LATIN_FALLBACK[ch]; continue; }
    const base = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
    out += base && base.codePointAt(0) < 256 ? base : "?";
  }
  return out;
}

// Accorcia il testo con "…" finché sta nella larghezza (con il font corrente).
function fit(doc, value, width) {
  let t = safe(value);
  if (doc.widthOfString(t) <= width) return t;
  while (t.length > 1 && doc.widthOfString(`${t}…`) > width) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

// Testo su una riga sola, senza mai creare pagine automaticamente.
function put(doc, value, x, y, options = {}) {
  doc.text(safe(value), x, y, { lineBreak: false, ...options });
}

module.exports = { safe, fit, put };
