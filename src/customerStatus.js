const dayjs = require("dayjs");

const CUSTOMER_STATUS = Object.freeze({
  TRIAL: "trial",
  ACTIVE: "active",
  EXPIRING: "expiring",
  EXPIRED: "expired",
  SUSPENDED: "suspended",
  UNKNOWN: "unknown",
});

const CUSTOMER_STATUS_DETAIL = Object.freeze({
  TRIAL: "trial",
  ACTIVE: "active",
  EXPIRING: "expiring",
  EXPIRED_RECENT: "expired_recent",
  EXPIRED_OLD: "expired_old",
  SUSPENDED: "suspended",
  UNKNOWN: "unknown",
});

const DEFAULT_TIMEZONE = "Europe/Rome";
const END_DATE_FIELDS = ["subscriptionEndDate", "endDate", "expiresAt"];
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function buildDateFormatter(timeZone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function dateFromParts(parts, type) {
  const found = parts.find((p) => p.type === type);
  return found ? found.value : "";
}

function isoDateInTimeZone(input = new Date(), timeZone = DEFAULT_TIMEZONE) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return "";

  const fmt = buildDateFormatter(timeZone);
  const parts = fmt.formatToParts(d);
  const year = dateFromParts(parts, "year");
  const month = dateFromParts(parts, "month");
  const day = dateFromParts(parts, "day");
  if (!year || !month || !day) return "";
  return `${year}-${month}-${day}`;
}

function normalizeISODate(value) {
  const s = String(value || "").trim();
  if (!ISO_DATE_RE.test(s)) return "";

  const [yearRaw, monthRaw, dayRaw] = s.split("-");
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);

  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return "";
  }

  const dt = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(dt.getTime())) return "";
  if (dt.getUTCFullYear() !== year) return "";
  if (dt.getUTCMonth() !== month - 1) return "";
  if (dt.getUTCDate() !== day) return "";
  return s;
}

function normalizeStatus(status) {
  const s = String(status || "")
    .trim()
    .toLowerCase();
  if (
    s === CUSTOMER_STATUS.TRIAL ||
    s === CUSTOMER_STATUS.ACTIVE ||
    s === CUSTOMER_STATUS.EXPIRED ||
    s === CUSTOMER_STATUS.SUSPENDED
  ) {
    return s;
  }
  return CUSTOMER_STATUS.UNKNOWN;
}

function toIsoDate(value, timeZone = DEFAULT_TIMEZONE) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  const iso = normalizeISODate(raw);
  if (iso) return iso;
  if (ISO_DATE_RE.test(raw)) return "";

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return "";
  return isoDateInTimeZone(parsed, timeZone);
}

function getCustomerEndDate(customer, timeZone = DEFAULT_TIMEZONE) {
  if (!customer || typeof customer !== "object") return "";
  for (const field of END_DATE_FIELDS) {
    const raw = customer[field];
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const normalized = toIsoDate(raw, timeZone);
    if (normalized) return normalized;
    return "";
  }
  return "";
}

function getCustomerStatus(customer, opts = {}) {
  const timeZone = String(opts.timeZone || DEFAULT_TIMEZONE);
  const expiringDays = Number.isFinite(Number(opts.expiringDays))
    ? Math.max(0, Math.trunc(Number(opts.expiringDays)))
    : 7;
  const expiredRecentMonths = Number.isFinite(Number(opts.expiredRecentMonths))
    ? Math.max(0, Math.trunc(Number(opts.expiredRecentMonths)))
    : 2;

  const todayISO =
    normalizeISODate(opts.todayISO) || isoDateInTimeZone(opts.now || new Date(), timeZone);
  const statusFromDb = normalizeStatus(customer && customer.status);
  const endDate = getCustomerEndDate(customer, timeZone);
  const statusBase = {
    status: statusFromDb,
    detailStatus: statusFromDb,
    endDate,
    todayISO,
    expiringLimitISO: todayISO
      ? dayjs(todayISO).add(expiringDays, "day").format("YYYY-MM-DD")
      : "",
    isEndDateValid: !!endDate,
  };

  if (!todayISO) {
    return {
      ...statusBase,
      status: CUSTOMER_STATUS.UNKNOWN,
      detailStatus: CUSTOMER_STATUS_DETAIL.UNKNOWN,
    };
  }

  if (statusFromDb === CUSTOMER_STATUS.SUSPENDED) {
    return {
      ...statusBase,
      status: CUSTOMER_STATUS.SUSPENDED,
      detailStatus: CUSTOMER_STATUS_DETAIL.SUSPENDED,
    };
  }

  if (statusFromDb === CUSTOMER_STATUS.TRIAL) {
    return {
      ...statusBase,
      status: CUSTOMER_STATUS.TRIAL,
      detailStatus: CUSTOMER_STATUS_DETAIL.TRIAL,
    };
  }

  if (!endDate) {
    return {
      ...statusBase,
      status: statusFromDb === CUSTOMER_STATUS.UNKNOWN ? CUSTOMER_STATUS.UNKNOWN : statusFromDb,
      detailStatus:
        statusFromDb === CUSTOMER_STATUS.UNKNOWN
          ? CUSTOMER_STATUS_DETAIL.UNKNOWN
          : statusFromDb,
    };
  }

  if (endDate < todayISO) {
    const recentCutoffISO = dayjs(todayISO)
      .subtract(expiredRecentMonths, "month")
      .format("YYYY-MM-DD");
    const isRecent = endDate > recentCutoffISO;

    return {
      ...statusBase,
      status: CUSTOMER_STATUS.EXPIRED,
      detailStatus: isRecent
        ? CUSTOMER_STATUS_DETAIL.EXPIRED_RECENT
        : CUSTOMER_STATUS_DETAIL.EXPIRED_OLD,
      recentCutoffISO,
    };
  }

  if (endDate <= statusBase.expiringLimitISO) {
    return {
      ...statusBase,
      status: CUSTOMER_STATUS.EXPIRING,
      detailStatus: CUSTOMER_STATUS_DETAIL.EXPIRING,
    };
  }

  return {
    ...statusBase,
    status: CUSTOMER_STATUS.ACTIVE,
    detailStatus: CUSTOMER_STATUS_DETAIL.ACTIVE,
  };
}

function shouldShowRenewButton(customer, opts = {}) {
  const statusInfo =
    opts.statusInfo && typeof opts.statusInfo === "object"
      ? opts.statusInfo
      : getCustomerStatus(customer, opts);

  if (!statusInfo || !statusInfo.isEndDateValid) return false;
  if (String((customer && customer.planKind) || "") !== "monthly") return false;

  return (
    statusInfo.status === CUSTOMER_STATUS.EXPIRING ||
    statusInfo.detailStatus === CUSTOMER_STATUS_DETAIL.EXPIRED_RECENT
  );
}

module.exports = {
  CUSTOMER_STATUS,
  CUSTOMER_STATUS_DETAIL,
  DEFAULT_TIMEZONE,
  getCustomerEndDate,
  getCustomerStatus,
  shouldShowRenewButton,
  isoDateInTimeZone,
  normalizeISODate,
};
