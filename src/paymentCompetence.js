const dayjs = require("dayjs");

function normalizePaymentMonth(value) {
  const month = String(value || "").trim();
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : null;
}

function paymentMonth(payment) {
  return normalizePaymentMonth(payment?.competenceMonth) ||
    normalizePaymentMonth(String(payment?.date || "").trim().slice(0, 7)) || "";
}

function paymentRenewalMonth(payment) {
  const explicitMonth = normalizePaymentMonth(payment.competenceMonth);
  return explicitMonth === paymentMonth({ date: payment.date }) ? null : explicitMonth;
}

function paymentMonthSql(alias = "") {
  const prefix = alias ? `${alias}.` : "";
  return `COALESCE(${prefix}competenceMonth, substr(${prefix}date, 1, 7))`;
}

function paymentsPaidThrough(payments) {
  const month = payments.reduce((latest, payment) => {
    const current = paymentMonth(payment);
    return current > latest ? current : latest;
  }, "");
  return month ? dayjs(`${month}-01`).endOf("month").format("YYYY-MM-DD") : "";
}

module.exports = { normalizePaymentMonth, paymentMonth, paymentRenewalMonth, paymentMonthSql, paymentsPaidThrough };
