const dayjs = require("dayjs");
const { paymentRenewalMonth } = require("./paymentCompetence");
const { todayISO } = require("./helpers");

const GAP_POLICY_VALUES = ["from_payment", "from_previous_end"];

function renewalsV2Enabled() {
  const raw = String(process.env.RENEWALS_V2_ENABLED || "0")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function toIsoDate(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "";
  const d = dayjs(s);
  return d.isValid() ? d.format("YYYY-MM-DD") : "";
}

function renewalError(code, message, meta = {}) {
  const err = new Error(message);
  err.code = code;
  err.meta = meta;
  return err;
}

function normalizeMonths(months, fallback = 1) {
  const n = Number(months);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.trunc(n);
}

function isExpiredAt(client, refDate) {
  const endDate = toIsoDate(client && client.endDate);
  const at = toIsoDate(refDate) || todayISO();
  if (!endDate) return false;
  return endDate < at;
}

function addMonthsCalendar(baseDate, months) {
  return dayjs(baseDate).add(normalizeMonths(months), "month").format("YYYY-MM-DD");
}

function endDateFromPaymentDate(paymentDate, months) {
  return dayjs(paymentDate)
    .add(normalizeMonths(months), "month")
    .subtract(1, "day")
    .format("YYYY-MM-DD");
}

function defaultMonthlyEndDate(referenceDate) {
  const base = toIsoDate(referenceDate) || todayISO();
  return endDateFromPaymentDate(base, 1);
}

function normalizeGapPolicy(value) {
  const v = String(value || "").trim();
  return GAP_POLICY_VALUES.includes(v) ? v : "";
}

function getRenewalMonths(priceItem) {
  const n = Number(priceItem && priceItem.renewalMonths);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function isMonthlyAutoRenewEligible(client, renewalMonths) {
  if (!client) return false;
  if (String(client.planKind || "") !== "monthly") return false;
  return normalizeMonths(renewalMonths, 0) > 0;
}

function buildMonthlyRenewal({
  client,
  months = 1,
  paymentDate,
  competenceMonth,
  referenceDate,
  gapPolicy,
} = {}) {
  if (!client) {
    throw renewalError("client_required", "Cliente non valido.");
  }

  const safeMonths = normalizeMonths(months, 1);
  const paymentISO = toIsoDate(paymentDate);
  const refISO = toIsoDate(referenceDate) || paymentISO || todayISO();
  const oldEndDate = toIsoDate(client.endDate);
  const oldStatus = String(client.status || "");
  const oldTrialType = String(client.trialType || "");
  const expired = isExpiredAt(client, refISO);
  const differentMonth = paymentRenewalMonth({ date: paymentISO, competenceMonth });
  const normalizedGapPolicy = normalizeGapPolicy(gapPolicy);

  let resolvedGapPolicy = differentMonth ? "from_payment" : normalizedGapPolicy;
  if (!resolvedGapPolicy && !expired) resolvedGapPolicy = "from_previous_end";

  if (expired && !resolvedGapPolicy) {
    throw renewalError(
      "gap_policy_required",
      "Cliente scaduto: seleziona da dove ripartire.",
      { required: GAP_POLICY_VALUES.slice() },
    );
  }

  if (!resolvedGapPolicy) {
    throw renewalError("gap_policy_invalid", "Gap policy non valida.");
  }

  let newEndDate = "";
  if (differentMonth) {
    const monthEnd = endDateFromPaymentDate(`${differentMonth}-01`, safeMonths);
    newEndDate = oldEndDate > monthEnd ? oldEndDate : monthEnd;
  } else if (resolvedGapPolicy === "from_payment") {
    const base = paymentISO || refISO;
    newEndDate = endDateFromPaymentDate(base, safeMonths);
  } else {
    if (!oldEndDate) {
      const base = paymentISO || refISO;
      newEndDate = endDateFromPaymentDate(base, safeMonths);
    } else {
      newEndDate = addMonthsCalendar(oldEndDate, safeMonths);
    }
  }

  return {
    months: safeMonths,
    gapPolicy: resolvedGapPolicy,
    oldEndDate: oldEndDate || "",
    newEndDate,
    oldStatus,
    newStatus: "active",
    oldTrialType,
    newTrialType: "none",
    expired,
    referenceDate: refISO,
    paymentDate: paymentISO || "",
  };
}

function buildManualRenewal({
  client,
  mode = "one_month",
  customEndDate,
  gapPolicy,
  referenceDate,
} = {}) {
  if (!client) {
    throw renewalError("client_required", "Cliente non valido.");
  }

  const normalizedMode = mode === "custom" ? "custom" : "one_month";
  const oldStatus = String(client.status || "");
  const oldTrialType = String(client.trialType || "");
  const oldEndDate = toIsoDate(client.endDate);

  if (normalizedMode === "custom") {
    const nextDate = toIsoDate(customEndDate);
    if (!nextDate) {
      throw renewalError("custom_end_date_invalid", "Data personalizzata non valida.");
    }
    return {
      mode: "custom",
      months: 0,
      gapPolicy: normalizeGapPolicy(gapPolicy) || "",
      oldEndDate: oldEndDate || "",
      newEndDate: nextDate,
      oldStatus,
      newStatus: "active",
      oldTrialType,
      newTrialType: "none",
      expired: isExpiredAt(client, toIsoDate(referenceDate) || todayISO()),
    };
  }

  return {
    mode: "one_month",
    ...buildMonthlyRenewal({
      client,
      months: 1,
      paymentDate: toIsoDate(referenceDate) || todayISO(),
      referenceDate: toIsoDate(referenceDate) || todayISO(),
      gapPolicy,
    }),
  };
}

function toClientPatch(renewal, nowISO) {
  if (!renewal || !renewal.newEndDate) {
    throw renewalError("renewal_invalid", "Rinnovo non valido.");
  }
  return {
    endDate: String(renewal.newEndDate),
    status: "active",
    trialType: "none",
    updatedAt: String(nowISO || new Date().toISOString()),
  };
}

module.exports = {
  GAP_POLICY_VALUES,
  renewalsV2Enabled,
  toIsoDate,
  normalizeGapPolicy,
  defaultMonthlyEndDate,
  getRenewalMonths,
  isMonthlyAutoRenewEligible,
  isExpiredAt,
  buildMonthlyRenewal,
  buildManualRenewal,
  toClientPatch,
  renewalError,
};
