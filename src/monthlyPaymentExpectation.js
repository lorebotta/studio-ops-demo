const dayjs = require("dayjs");

const { clientEffectiveStatus, todayISO } = require("./helpers");
const { paymentMonth } = require("./paymentCompetence");

function normalizeMonth(value) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  return dayjs().format("YYYY-MM");
}

function previousMonthKey(value) {
  const month = normalizeMonth(value);
  return dayjs(`${month}-01`).subtract(1, "month").format("YYYY-MM");
}

function clientStartMonth(client) {
  const raw = String(client && client.startDate ? client.startDate : "").trim();
  return /^\d{4}-\d{2}/.test(raw) ? raw.slice(0, 7) : "";
}

function clientStartedByMonth(client, month) {
  const startMonth = clientStartMonth(client);
  if (!startMonth) return true;
  return startMonth <= normalizeMonth(month);
}

function paymentsForMonth(payments, month) {
  const safeMonth = normalizeMonth(month);
  return (Array.isArray(payments) ? payments : []).filter(
    (payment) => paymentMonth(payment) === safeMonth,
  );
}

function hasPaymentInMonth(payments, month) {
  return paymentsForMonth(payments, month).length > 0;
}

function monthlyTrackingEligibility(client, today = todayISO()) {
  if (!client) {
    return { eligible: false, source: "not_client", effectiveStatus: "unknown" };
  }

  const effectiveStatus = clientEffectiveStatus(client, today);
  if (String(client.planKind || "") !== "monthly") {
    return { eligible: false, source: "plan_not_monthly", effectiveStatus };
  }
  if (effectiveStatus === "suspended" || String(client.status || "") === "suspended") {
    return { eligible: false, source: "status_suspended", effectiveStatus };
  }
  if (effectiveStatus === "trial" || String(client.status || "") === "trial") {
    return { eligible: false, source: "status_trial", effectiveStatus };
  }

  return { eligible: true, source: "monthly_client", effectiveStatus };
}

function monthlyPaymentExpectation({ client, payments, month, today, coveredServices } = {}) {
  const safeMonth = normalizeMonth(month);
  const previousMonth = previousMonthKey(safeMonth);
  const history = Array.isArray(payments) ? payments : [];
  const eligibility = monthlyTrackingEligibility(client, today || todayISO());
  const hasPreviousMonthPayment = hasPaymentInMonth(history, previousMonth);
  const hasCurrentMonthPayment = hasPaymentInMonth(history, safeMonth);
  const isEffectivelyActive = eligibility.effectiveStatus === "active";
  const startedByMonth = clientStartedByMonth(client, safeMonth);
  const expected =
    eligibility.eligible &&
    startedByMonth &&
    (isEffectivelyActive || hasPreviousMonthPayment);
  const shouldCollect = expected && !hasCurrentMonthPayment && !coveredServices?.has(client?.service);

  if (!eligibility.eligible) {
    return {
      expected: false,
      shouldCollect: false,
      source: eligibility.source,
      month: safeMonth,
      previousMonth,
      hasPreviousMonthPayment,
      hasCurrentMonthPayment,
      effectiveStatus: eligibility.effectiveStatus,
      isEffectivelyActive: false,
      startedByMonth,
    };
  }

  if (!startedByMonth) {
    return {
      expected: false,
      shouldCollect: false,
      source: "before_start_date",
      month: safeMonth,
      previousMonth,
      hasPreviousMonthPayment,
      hasCurrentMonthPayment,
      effectiveStatus: eligibility.effectiveStatus,
      isEffectivelyActive,
      startedByMonth: false,
    };
  }

  if (isEffectivelyActive && hasPreviousMonthPayment) {
    return {
      expected: true,
      shouldCollect,
      source: "active_and_paid_previous_month",
      month: safeMonth,
      previousMonth,
      hasPreviousMonthPayment: true,
      hasCurrentMonthPayment,
      effectiveStatus: eligibility.effectiveStatus,
      isEffectivelyActive: true,
      startedByMonth: true,
    };
  }

  if (isEffectivelyActive) {
    return {
      expected: true,
      shouldCollect,
      source: "status_active",
      month: safeMonth,
      previousMonth,
      hasPreviousMonthPayment,
      hasCurrentMonthPayment,
      effectiveStatus: eligibility.effectiveStatus,
      isEffectivelyActive: true,
      startedByMonth: true,
    };
  }

  if (hasPreviousMonthPayment) {
    return {
      expected: true,
      shouldCollect,
      source: "paid_previous_month",
      month: safeMonth,
      previousMonth,
      hasPreviousMonthPayment: true,
      hasCurrentMonthPayment,
      effectiveStatus: eligibility.effectiveStatus,
      isEffectivelyActive: false,
      startedByMonth: true,
    };
  }

  return {
    expected: false,
    shouldCollect: false,
    source: "not_active_and_no_previous_month_payment",
    month: safeMonth,
    previousMonth,
    hasPreviousMonthPayment: false,
    hasCurrentMonthPayment,
    effectiveStatus: eligibility.effectiveStatus,
    isEffectivelyActive: false,
    startedByMonth: true,
  };
}

function monthlyTrackingClientSql(alias = "c") {
  const a = String(alias || "c").trim() || "c";
  return `(
    ${a}.planKind = 'monthly'
    AND COALESCE(${a}.status, '') NOT IN ('suspended', 'trial')
  )`;
}

module.exports = {
  normalizeMonth,
  previousMonthKey,
  clientStartMonth,
  clientStartedByMonth,
  paymentsForMonth,
  hasPaymentInMonth,
  monthlyTrackingEligibility,
  monthlyPaymentExpectation,
  monthlyTrackingClientSql,
};
