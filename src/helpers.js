const dayjs = require("dayjs");
const { instructorLabel } = require("./instructors");

function todayISO() {
  return dayjs().format("YYYY-MM-DD");
}

function toCents(eurString) {
  if (eurString == null) return 0;
  const cleaned = String(eurString)
    .replace(",", ".")
    .replace(/[^0-9.]/g, "");
  const n = Number(cleaned || 0);
  return Math.round(n * 100);
}

function fromCents(cents) {
  const n = Number(cents || 0) / 100;
  return n.toFixed(2);
}

function monthKey(d = dayjs()) {
  return d.format("YYYY-MM");
}

function withinDays(dateISO, days) {
  if (!dateISO) return false;
  const d = dayjs(dateISO);
  const now = dayjs();
  return (
    d.isAfter(now.subtract(1, "day")) && d.isBefore(now.add(days + 1, "day"))
  );
}

function statusBadge(status) {
  switch (status) {
    case "trial":
      return { text: "In prova", cls: "badge-trial badge-status" };
    case "active":
      return { text: "Attivo", cls: "badge-active badge-status" };
    case "expiring":
      return { text: "In scadenza", cls: "badge-expiring badge-status" };
    case "expired":
      return { text: "Scaduto", cls: "badge-expired badge-status" };
    case "suspended":
      return { text: "Sospeso", cls: "badge-suspended badge-status" };
    default:
      return { text: status || "-", cls: "bg-light text-dark badge-status" };
  }
}

function serviceLabel(service) {
  if (service === "prepost") return "Pre/Post Parto";
  if (service === "counseling") return "Counseling";
  if (service === "matwork") return "Pilates Matwork";
  if (service === "reformer") return "Pilates Reformer";
  return service || "-";
}

/**
 * Stato “effettivo” senza scrivere su DB (utile per conteggi navbar / dashboard).
 */
function clientEffectiveStatus(c, today = todayISO()) {
  if (!c) return "unknown";
  if (c.status === "suspended") return "suspended";
  if (c.endDate && String(c.endDate) < today) return "expired";

  if (c.status === "expired" && c.endDate && String(c.endDate) >= today) {
    return c.trialType && c.trialType !== "none" ? "trial" : "active";
  }

  return c.status || "unknown";
}

/**
 * Telefono -> link robusti (Italia by default).
 */
function normalizePhoneForLinks(v) {
  const raw = String(v || "").trim();
  if (!raw) return "";
  return raw.replace(/\s+/g, "").replace(/(?!^\+)[^0-9]/g, "");
}

function phoneToE164IT(phoneRaw) {
  const p = normalizePhoneForLinks(phoneRaw);
  if (!p) return null;

  if (p.startsWith("00")) return "+" + p.slice(2);
  if (p.startsWith("+")) return p;

  const digits = p.replace(/[^0-9]/g, "");
  if (!digits) return null;

  if (digits.startsWith("39")) return "+" + digits;
  return "+39" + digits;
}

function telHref(phoneRaw) {
  const e164 = phoneToE164IT(phoneRaw);
  return e164 ? `tel:${e164}` : null;
}

function whatsappHref(phoneRaw) {
  const e164 = phoneToE164IT(phoneRaw);
  if (!e164) return null;
  const digits = e164.replace("+", "");
  return `https://wa.me/${digits}`;
}

function receiptLinkActivityLabel(stage) {
  const value = String(stage || "").trim();
  return (
    {
      uploaded: "Ricevuta caricata",
      upload_started: "Upload avviato",
      opened: "Aperto/usato",
      never_used: "Mai aperto",
    }[value] || "Mai aperto"
  );
}

function receiptLinkActivityBadgeClass(stage) {
  const value = String(stage || "").trim();
  return (
    {
      uploaded: "text-bg-success",
      upload_started: "text-bg-info",
      opened: "text-bg-warning",
      never_used: "text-bg-secondary",
    }[value] || "text-bg-secondary"
  );
}

/**
 * Normalizza numero di telefono (rimuove spazi).
 */
function normalizePhone(v) {
  return String(v || "")
    .trim()
    .replace(/\s+/g, "")
    .replace(/[^\d+]/g, "")
    .replace(/(?!^)\+/g, "");
}

/**
 * Verifica se un cliente è stato contattato di recente (entro cooldownDays).
 */
function notContactedRecently(c, cooldownDays) {
  if (!c.lastContactedAt) return true;
  const t = dayjs(c.lastContactedAt);
  if (!t.isValid()) return true;
  return t.isBefore(dayjs().subtract(cooldownDays, "day"));
}

/**
 * Verifica se un cliente ha un followup "rimandato" ancora futuro.
 * ✅ Coerente con dashboard: considera snoozedUntil e nextFollowupDate.
 */
function notSnoozed(c, today = todayISO()) {
  const until = String(c.snoozedUntil || c.nextFollowupDate || "").trim();
  if (!until) return true;
  return until <= today;
}

function intParam(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  const x = Math.floor(n);
  if (x < min) return min;
  if (x > max) return max;
  return x;
}

function safeEnum(v, allowed, fallback) {
  const s = String(v || "").trim();
  return allowed.includes(s) ? s : fallback;
}

module.exports = {
  todayISO,
  toCents,
  fromCents,
  monthKey,
  withinDays,
  statusBadge,
  serviceLabel,
  instructorLabel,

  clientEffectiveStatus,
  telHref,
  whatsappHref,
  receiptLinkActivityLabel,
  receiptLinkActivityBadgeClass,

  normalizePhone,
  notContactedRecently,
  notSnoozed,
  intParam,
  safeEnum,
};
