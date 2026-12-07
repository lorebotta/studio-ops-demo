const { buildMonthlyRenewal, isMonthlyAutoRenewEligible, isExpiredAt } = require('./renewals');
const { invalidPaymentRenewals, paymentFingerprint, replayRenewals } = require('./renewalLifecycle');
const { paymentRenewalMonth } = require('./paymentCompetence');
const { createWriteTransaction } = require('./writeTransaction');

module.exports = function renewalStore({ getClient, ensureDb }) {
  const transaction = createWriteTransaction({ getClient, ensureDb });
  async function rows(tx, sql, args = []) { return (await tx.execute({ sql, args })).rows; }
  async function ledger(tx, clientId) {
    return rows(tx, 'SELECT * FROM client_renewals WHERE clientId = ? ORDER BY id', [clientId]);
  }
  async function append(tx, row) {
    const columns = ['clientId', 'source', 'paymentId', 'months', 'gapPolicy', 'oldEndDate', 'newEndDate',
      'oldStatus', 'newStatus', 'oldTrialType', 'newTrialType', 'userId', 'username', 'note', 'createdAt'];
    const result = await tx.execute({
      sql: `INSERT INTO client_renewals(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`,
      args: columns.map(key => row[key] == null ? null : row[key]),
    });
    return Number(result.lastInsertRowid);
  }
  function stateChanged(a, b) {
    return ['endDate', 'status', 'trialType'].some(key => String(a[key] || '') !== String(b[key] || ''));
  }
  async function saveCoverage(tx, client, state, source, note, actor = {}) {
    const now = new Date().toISOString();
    await tx.execute({
      sql: 'UPDATE clients SET endDate = ?, status = ?, trialType = ?, updatedAt = ? WHERE id = ?',
      args: [state.endDate || '', state.status || '', state.trialType || '', now, Number(client.id)],
    });
    await append(tx, {
      clientId: Number(client.id), source, paymentId: null, months: 0, gapPolicy: null,
      oldEndDate: client.endDate || '', newEndDate: state.endDate || '',
      oldStatus: client.status || '', newStatus: state.status || '',
      oldTrialType: client.trialType || '', newTrialType: state.trialType || '',
      userId: actor.userId == null ? null : Number(actor.userId), username: actor.username || 'system', note, createdAt: now,
    });
  }

  async function refreshCompetenceCoverage(tx, clientId, paymentIds, actor) {
    const history = await ledger(tx, clientId);
    if (!history.some(row => !row.cancelledAt && paymentIds.has(Number(row.paymentId)))) return;
    const client = (await rows(tx, 'SELECT * FROM clients WHERE id = ?', [clientId]))[0];
    if (!client) return;

    const payments = await rows(tx, 'SELECT * FROM payments WHERE clientId = ?', [clientId]);
    const state = replayRenewals(client, history, payments);
    if (stateChanged(client, state)) {
      await saveCoverage(tx, client, state, 'renewal_reconcile', 'Ricalcolo per cambio del mese di competenza', actor);
    }
  }

  async function updatePaymentWithRenewal(paymentId, sql, args, actor, afterUpdate) {
    return transaction(async tx => {
      const existing = (await rows(tx, 'SELECT * FROM payments WHERE id = ?', [paymentId]))[0];
      if (!existing) return false;
      if ((await rows(tx, 'SELECT id FROM promotion_installments WHERE paymentId = ?', [paymentId])).length) {
        const error = new Error("Scollega il pagamento dalla rata in Promozioni prima di modificare il movimento.");
        error.status = 422;
        throw error;
      }
      const [updated] = await rows(tx, sql, args);
      if (updated && afterUpdate && await afterUpdate(tx, updated, existing)) return true;
      if (updated && existing.clientId != null && existing.clientId === updated.clientId &&
        paymentRenewalMonth(existing) !== paymentRenewalMonth(updated)) {
        await refreshCompetenceCoverage(tx, Number(updated.clientId), new Set([paymentId]), actor);
      }
      return Boolean(updated);
    });
  }

  async function backfillPaymentCompetence(sql) {
    return transaction(async tx => {
      const changedByClient = new Map();
      for (const payment of await rows(tx, sql)) {
        const clientId = Number(payment.clientId);
        if (!changedByClient.has(clientId)) changedByClient.set(clientId, new Set());
        changedByClient.get(clientId).add(Number(payment.id));
      }
      for (const [clientId, paymentIds] of changedByClient) {
        await refreshCompetenceCoverage(tx, clientId, paymentIds, { username: 'system' });
      }
    }, { bootstrapping: true });
  }

  async function applyPaymentRenewal({ clientId, paymentId, months, gapPolicy, autoGapPolicy, source, userId, username, note }) {
    return transaction(async tx => {
      const payment = (await rows(tx, 'SELECT * FROM payments WHERE id = ? AND clientId = ?', [Number(paymentId), Number(clientId)]))[0];
      const client = (await rows(tx, 'SELECT * FROM clients WHERE id = ?', [Number(clientId)]))[0];
      if (!payment || !client) return { applied: false, reason: 'payment_or_client_not_found' };
      if ((await rows(tx, 'SELECT 1 FROM promotion_installments WHERE paymentId = ?', [Number(paymentId)])).length) {
        return { applied: false, reason: 'promotion_coverage' };
      }
      const existing = (await rows(tx, 'SELECT id FROM client_renewals WHERE paymentId = ? AND cancelledAt IS NULL LIMIT 1', [Number(paymentId)]))[0];
      if (existing) return { applied: false, reason: 'already_applied' };
      if (!isMonthlyAutoRenewEligible(client, months)) return { applied: false, reason: 'client_not_eligible' };

      const history = await ledger(tx, Number(clientId));
      const fingerprint = paymentFingerprint(payment);
      const replacement = history.find(row => {
        if (!row.cancelledAt || !row.paymentSnapshot) return false;
        try { return paymentFingerprint(JSON.parse(row.paymentSnapshot)) === fingerprint; } catch (_) { return false; }
      });
      if (replacement) {
        await tx.execute({
          sql: 'UPDATE client_renewals SET paymentId = ?, cancelledAt = NULL, note = ? WHERE id = ?',
          args: [Number(paymentId), `${replacement.note || ''} | Ripristinato con pagamento #${paymentId}`, Number(replacement.id)],
        });
        replacement.paymentId = Number(paymentId);
        replacement.cancelledAt = null;
        const payments = await rows(tx, 'SELECT * FROM payments WHERE clientId = ?', [Number(clientId)]);
        const state = replayRenewals(client, history, payments);
        await saveCoverage(tx, client, state, 'payment_restore', `Ripristino rinnovo da pagamento sostitutivo #${paymentId}`, { userId, username });
        return { applied: true, restored: true, renewal: { ...state, newEndDate: state.endDate } };
      }

      const policy = autoGapPolicy && isExpiredAt(client, payment.date) ? 'from_payment' : gapPolicy;
      const renewal = buildMonthlyRenewal({ client, months, paymentDate: payment.date, competenceMonth: payment.competenceMonth, referenceDate: payment.date, gapPolicy: policy });
      const now = new Date().toISOString();
      // The idempotency check, expiry update and ledger insertion share one write transaction.
      await tx.execute({ sql: 'UPDATE clients SET endDate = ?, status = ?, trialType = ?, updatedAt = ? WHERE id = ?',
        args: [renewal.newEndDate, renewal.newStatus, renewal.newTrialType, now, Number(clientId)] });
      await append(tx, { ...renewal, clientId: Number(clientId), paymentId: Number(paymentId), source: source || 'payment_create',
        userId: userId == null ? null : Number(userId), username: username || 'system', note: note || '', createdAt: now });
      return { applied: true, renewal };
    });
  }

  async function cancelPaymentRenewal(tx, payment, actor, note) {
      const paymentId = Number(payment.id);
      const client = (await rows(tx, 'SELECT * FROM clients WHERE id = ?', [payment.clientId]))[0];
      const history = client ? await ledger(tx, Number(client.id)) : [];
      const cancelled = history.filter(row => Number(row.paymentId) === Number(paymentId) && !row.cancelledAt);
      const now = new Date().toISOString();
      for (const row of cancelled) {
        await tx.execute({
          sql: 'UPDATE client_renewals SET cancelledAt = ?, cancelledPaymentId = ?, paymentSnapshot = ? WHERE id = ?',
          args: [now, Number(paymentId), JSON.stringify(payment), Number(row.id)],
        });
        row.cancelledAt = now;
        row.cancelledPaymentId = Number(paymentId);
      }
      if (client && cancelled.length) {
        const payments = await rows(tx, 'SELECT * FROM payments WHERE clientId = ?', [Number(client.id)]);
        const state = replayRenewals(client, history, payments);
        await saveCoverage(tx, client, state, 'renewal_reconcile', note, actor);
      }
  }

  async function deletePaymentWithRenewal(paymentId, actor = {}) {
    return transaction(async tx => {
      const payment = (await rows(tx, 'SELECT * FROM payments WHERE id = ?', [Number(paymentId)]))[0];
      if (!payment) return null;
      await cancelPaymentRenewal(tx, payment, actor, `Pagamento #${paymentId} eliminato: rinnovo annullato e copertura ricalcolata`);
      const offer = (await rows(tx, `SELECT i.id, i.registrationId, o.campaignId FROM promotion_installments i
        JOIN promotion_registrations r ON r.id = i.registrationId JOIN promotion_offers o ON o.id = r.offerId WHERE i.paymentId = ?`, [Number(paymentId)]))[0];
      if (offer) {
        await tx.execute({ sql: 'UPDATE promotion_installments SET paymentId = NULL WHERE id = ?', args: [offer.id] });
        await tx.execute({
          sql: 'INSERT INTO promotion_events(campaignId, registrationId, actor, action, details, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
          args: [offer.campaignId, offer.registrationId, actor.username || 'system', 'payment_deleted',
            JSON.stringify({ paymentId: Number(paymentId), installmentId: offer.id }), new Date().toISOString()],
        });
      }
      await tx.execute({ sql: 'DELETE FROM payments WHERE id = ?', args: [Number(paymentId)] });
      return { ...payment, id: Number(payment.id), clientId: payment.clientId == null ? null : Number(payment.clientId) };
    });
  }

  async function reconcileClientRenewals(clientId, { dryRun = true, actor = {}, expectedEndDate, expectedNewEndDate } = {}) {
    return transaction(async tx => {
      const client = (await rows(tx, 'SELECT * FROM clients WHERE id = ?', [Number(clientId)]))[0];
      if (!client) return { found: false };
      const history = await ledger(tx, Number(clientId));
      const payments = await rows(tx, `SELECT * FROM payments p WHERE p.clientId = ?
        AND NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = p.id)`, [Number(clientId)]);
      const state = replayRenewals(client, history, payments);
      if (!dryRun && ((expectedEndDate !== undefined && expectedEndDate !== client.endDate) ||
        (expectedNewEndDate !== undefined && expectedNewEndDate !== state.endDate))) {
        return { found: true, conflict: true };
      }
      const orphaned = invalidPaymentRenewals(history, payments);
      const changed = stateChanged(client, state);
      if (!dryRun) {
        for (const row of orphaned) await tx.execute({ sql: 'UPDATE client_renewals SET cancelledAt = ? WHERE id = ?', args: [new Date().toISOString(), Number(row.id)] });
        if (changed || orphaned.length) await saveCoverage(tx, client, state, 'renewal_reconcile', 'Ricalcolo storico: esclusi i rinnovi senza pagamento ordinario valido', actor);
      }
      return { found: true, clientId: Number(clientId), dryRun, changed, oldEndDate: client.endDate, newEndDate: state.endDate, orphanedRenewals: orphaned.map(row => Number(row.id)) };
    });
  }
  async function reconcileAllClientRenewals() {
    await ensureDb();
    // Select every affected client, including records created before this fix.
    // Repeating startup is harmless: repaired rows are already cancelled.
    const candidates = await rows(getClient(), `
      SELECT DISTINCT r.clientId FROM client_renewals r
      WHERE r.cancelledAt IS NULL AND (
        ((r.paymentId IS NOT NULL OR r.source IN (
          'payment_create', 'payment_update', 'payment_import_preview',
          'payment_import_legacy', 'receipt_auto', 'receipt_auto_backfill'
        )) AND NOT EXISTS (
          SELECT 1 FROM payments p WHERE p.id = r.paymentId AND p.clientId = r.clientId
            AND NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = p.id)
        )) OR (r.paymentId IS NOT NULL AND EXISTS (
          SELECT 1 FROM client_renewals earlier
          WHERE earlier.clientId = r.clientId AND earlier.paymentId = r.paymentId
            AND earlier.cancelledAt IS NULL AND earlier.id < r.id
        ))
      ) ORDER BY r.clientId`);
    for (const row of candidates) {
      await reconcileClientRenewals(Number(row.clientId), {
        dryRun: false, actor: { username: 'system_renewal_reconcile' },
      });
    }
    return { reconciled: candidates.length };
  }
  return { applyPaymentRenewal, updatePaymentWithRenewal, backfillPaymentCompetence,
    cancelPaymentRenewal, deletePaymentWithRenewal, reconcileClientRenewals, reconcileAllClientRenewals };
};
