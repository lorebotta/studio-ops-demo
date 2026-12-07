function parsePaymentExemptClientIds(value) {
  const raw = String(value || "").trim();
  if (!raw) return [];
  return raw
    .split(/[,\s;]+/)
    .map((token) => Number(String(token || "").trim()))
    .filter((id) => Number.isFinite(id) && id > 0);
}

const PAYMENT_EXEMPT_CLIENT_IDS = new Set(
  parsePaymentExemptClientIds(process.env.PAYMENT_EXEMPT_CLIENT_IDS),
);

function isPaymentExemptClientId(clientId) {
  const id = Number(clientId);
  if (!Number.isFinite(id) || id <= 0) return false;
  return PAYMENT_EXEMPT_CLIENT_IDS.has(id);
}

module.exports = {
  PAYMENT_EXEMPT_CLIENT_IDS,
  parsePaymentExemptClientIds,
  isPaymentExemptClientId,
};
