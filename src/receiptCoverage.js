function receiptCompetenceBucket(receipt) {
  if (!receipt || typeof receipt !== "object") return "";
  return (
    String(receipt.competenceMonth || "").trim() ||
    String(receipt.createdAt || "").slice(0, 7)
  );
}

function findReceiptCoverageForTransferPayments({
  month,
  transferPayments,
  linkedReceiptsByPayment,
} = {}) {
  const safeMonth = String(month || "").trim();
  const payments = Array.isArray(transferPayments) ? transferPayments : [];
  const receiptsByPayment =
    linkedReceiptsByPayment instanceof Map ? linkedReceiptsByPayment : new Map();

  const exactMatches = new Map();
  const fallbackMatches = new Map();

  for (const payment of payments) {
    const paymentId = Number(payment && payment.id ? payment.id : 0);
    if (!Number.isFinite(paymentId) || paymentId <= 0) continue;
    const linkedReceipts = receiptsByPayment.get(paymentId) || [];
    for (const receipt of linkedReceipts) {
      const receiptId = Number(receipt && receipt.id ? receipt.id : 0);
      if (!Number.isFinite(receiptId) || receiptId <= 0) continue;
      if (!fallbackMatches.has(receiptId)) fallbackMatches.set(receiptId, receipt);
      if (
        safeMonth &&
        receiptCompetenceBucket(receipt) === safeMonth &&
        !exactMatches.has(receiptId)
      ) {
        exactMatches.set(receiptId, receipt);
      }
    }
  }

  const exactReceipt = Array.from(exactMatches.values())[0] || null;
  if (exactReceipt) {
    return { receipt: exactReceipt, matchedMonth: true };
  }

  const fallbackReceipt = Array.from(fallbackMatches.values())[0] || null;
  if (fallbackReceipt) {
    return { receipt: fallbackReceipt, matchedMonth: false };
  }

  return null;
}

module.exports = {
  receiptCompetenceBucket,
  findReceiptCoverageForTransferPayments,
};
