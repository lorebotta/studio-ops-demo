const { buildMonthlyRenewal } = require('./renewals');
const { paymentMonth } = require('./paymentCompetence');

const PAYMENT_SOURCES = new Set([
  'payment_create', 'payment_update', 'payment_import_preview',
  'payment_import_legacy', 'receipt_auto', 'receipt_auto_backfill',
]);

function isPaymentRenewal(row) {
  return row.paymentId != null || row.cancelledPaymentId != null || PAYMENT_SOURCES.has(row.source);
}

function isAdjustment(row) {
  return ['payment_delete', 'payment_restore', 'renewal_reconcile'].includes(row.source);
}

function paymentFingerprint(payment) {
  if (!payment) return '';
  return JSON.stringify([
    Number(payment.clientId), String(payment.date || ''), Number(payment.amountCents),
    String(payment.method || ''), String(payment.service || ''), String(payment.priceItemKey || ''),
    paymentMonth(payment),
  ]);
}

function invalidPaymentRenewals(rows, payments) {
  const paymentIds = new Set(payments.map(payment => Number(payment.id)));
  const seen = new Set();
  return rows.slice().sort((a, b) => Number(a.id) - Number(b.id)).filter(row => {
    if (row.cancelledAt || !isPaymentRenewal(row)) return false;
    const id = Number(row.paymentId);
    if (row.paymentId == null || !paymentIds.has(id) || seen.has(id)) return true;
    seen.add(id);
    return false;
  });
}

// Replay the ledger in insertion order, keeping explicit/manual date overrides.
// Adjustment rows document a recalculation; they must never buy another month.
function replayRenewals(client, rows, payments, visibleHistory) {
  const ordered = rows.slice().sort((a, b) => Number(a.id) - Number(b.id));
  const events = ordered.filter(row => !isAdjustment(row));
  if (!events.length) return { endDate: client.endDate, status: client.status, trialType: client.trialType };
  const byPaymentId = new Map(payments.map(p => [Number(p.id), p]));
  const invalidIds = new Set(invalidPaymentRenewals(ordered, payments).map(row => Number(row.id)));
  const first = events[0];
  let state = { ...client, endDate: first.oldEndDate || '', status: first.oldStatus || '', trialType: first.oldTrialType || '' };
  let originalEnd = first.oldEndDate || '';
  let originalStatus = first.oldStatus || '';
  let originalTrialType = first.oldTrialType || '';
  for (const row of ordered) {
    if ((row.oldStatus || '') !== originalStatus) state.status = row.oldStatus || '';
    if ((row.oldTrialType || '') !== originalTrialType) state.trialType = row.oldTrialType || '';
    originalStatus = row.newStatus || '';
    originalTrialType = row.newTrialType || '';
    if (isAdjustment(row)) {
      if ((row.oldEndDate || '') !== originalEnd) state.endDate = row.oldEndDate || '';
      originalEnd = row.newEndDate || '';
      continue;
    }
    if ((row.oldEndDate || '') !== originalEnd) {
      state = { ...state, endDate: row.oldEndDate || '', status: row.oldStatus || state.status, trialType: row.oldTrialType || state.trialType };
    }
    originalEnd = row.newEndDate || '';
    const before = { endDate: state.endDate, status: state.status, trialType: state.trialType };
    if (isPaymentRenewal(row)) {
      const payment = byPaymentId.get(Number(row.paymentId));
      // Null paymentId on legacy automatic rows means the payment was deleted.
      if (row.cancelledAt || !payment || invalidIds.has(Number(row.id))) continue;
      const renewal = buildMonthlyRenewal({
        client: state, months: Number(row.months), paymentDate: payment.date,
        competenceMonth: payment.competenceMonth,
        referenceDate: payment.date, gapPolicy: row.gapPolicy || 'from_previous_end',
      });
      state = { ...state, endDate: renewal.newEndDate, status: renewal.newStatus, trialType: renewal.newTrialType };
    } else if (Number(row.months) > 0 && row.gapPolicy === 'from_previous_end' &&
      buildMonthlyRenewal({ client: { ...state, endDate: row.oldEndDate }, months: Number(row.months), gapPolicy: row.gapPolicy }).newEndDate === row.newEndDate) {
      const renewal = buildMonthlyRenewal({ client: state, months: Number(row.months), gapPolicy: row.gapPolicy });
      state = { ...state, endDate: renewal.newEndDate, status: row.newStatus, trialType: row.newTrialType };
    } else {
      state = { ...state, endDate: row.newEndDate, status: row.newStatus, trialType: row.newTrialType };
    }
    if (visibleHistory) visibleHistory.push({
      ...row, oldEndDate: before.endDate, newEndDate: state.endDate,
      oldStatus: before.status, newStatus: state.status,
      oldTrialType: before.trialType, newTrialType: state.trialType,
    });
  }
  const last = ordered[ordered.length - 1];
  // Changes made directly on the client after the last ledger entry take priority.
  if ((client.endDate || '') !== (last.newEndDate || '')) state.endDate = client.endDate;
  if (client.status !== last.newStatus) state.status = client.status;
  if (client.trialType !== last.newTrialType) state.trialType = client.trialType;
  return { endDate: state.endDate, status: state.status, trialType: state.trialType };
}

module.exports = { isPaymentRenewal, invalidPaymentRenewals, paymentFingerprint, replayRenewals };
