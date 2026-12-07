const dayjs = require("dayjs");

const { parseAmountToken } = require("./bankTransferParser");

const MAX_AMOUNT_CENTS = 50000000; // 500k EUR guardrail

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function firstPlainObject(value) {
  if (isPlainObject(value)) return value;
  if (Array.isArray(value)) {
    return value.find((item) => isPlainObject(item)) || null;
  }
  return null;
}

function normalizeAmountToCents(input) {
  const raw = String(input == null ? "" : input).trim();
  if (!raw) return null;
  const cents = parseAmountToken(raw);
  if (!Number.isFinite(cents) || cents <= 0 || cents > MAX_AMOUNT_CENTS) {
    return null;
  }
  return Number(cents);
}

function normalizeAmountCentsInteger(input) {
  const n = Number(input);
  if (!Number.isFinite(n)) return null;
  const cents = Math.trunc(n);
  if (Math.abs(n - cents) > 1e-9) return null;
  if (cents <= 0 || cents > MAX_AMOUNT_CENTS) return null;
  return cents;
}

function normalizeYear(rawYear) {
  const s = String(rawYear || "").trim();
  if (!s) return null;
  let y = Number(s);
  if (!Number.isFinite(y)) return null;
  if (s.length <= 2 && y >= 0 && y <= 99) {
    y += y >= 70 ? 1900 : 2000;
  }
  if (y < 1900 || y > 2100) return null;
  return y;
}

function toIsoDateParts(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return null;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const iso = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (!dayjs(iso).isValid() || dayjs(iso).format("YYYY-MM-DD") !== iso) return null;
  return iso;
}

function normalizeDateToIso(input) {
  const raw = String(input == null ? "" : input).trim();
  if (!raw) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [year, month, day] = raw.split("-").map(Number);
    return toIsoDateParts(year, month, day);
  }

  let m = raw.match(/^([0-3]?\d)[\/\-.]([01]?\d)[\/\-.]((?:19|20)?\d{2})$/);
  if (m) {
    const y = normalizeYear(m[3]);
    return toIsoDateParts(y, Number(m[2]), Number(m[1]));
  }

  m = raw.match(/^((?:19|20)\d{2})[\/\-.]([01]?\d)[\/\-.]([0-3]?\d)$/);
  if (m) {
    return toIsoDateParts(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  const maybeDate = dayjs(raw);
  if (maybeDate.isValid()) return maybeDate.format("YYYY-MM-DD");

  return null;
}

function normalizeConfidence(input, fallback = 0) {
  const n = Number(input);
  if (Number.isFinite(n)) {
    if (n >= 0 && n <= 1) return n;
    if (n > 1 && n <= 100) return n / 100;
  }
  const f = Number(fallback);
  if (!Number.isFinite(f) || f <= 0) return 0;
  if (f >= 1) return 1;
  return f;
}

function extractJsonObjectFromText(text) {
  if (isPlainObject(text)) return text;

  const raw = String(text || "").trim();
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    const obj = firstPlainObject(parsed);
    if (obj) return obj;
  } catch (_) {}

  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    try {
      const parsed = JSON.parse(String(fenced[1]).trim());
      const obj = firstPlainObject(parsed);
      if (obj) return obj;
    } catch (_) {}
  }

  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const candidate = raw.slice(firstBrace, lastBrace + 1).trim();
    try {
      const parsed = JSON.parse(candidate);
      const obj = firstPlainObject(parsed);
      if (obj) return obj;
    } catch (_) {}
  }

  return null;
}

module.exports = {
  normalizeAmountToCents,
  normalizeAmountCentsInteger,
  normalizeDateToIso,
  normalizeConfidence,
  extractJsonObjectFromText,
};
