const { paymentMonthSql, paymentsPaidThrough } = require("./paymentCompetence");

const {
  ensureDb,
  exec,
  getFullClientById,
  updateClientFields,
} = require("./store");
const { todayISO } = require("./helpers");

const CLEANUP_STRATEGIES = ["verified-else-latest", "latest"];

function normalizeMonthFilter(value) {
  const raw = String(value || "").trim();
  return /^\d{4}-\d{2}$/.test(raw) ? raw : "";
}

function normalizeStrategy(value) {
  const raw = String(value || "").trim();
  return CLEANUP_STRATEGIES.includes(raw) ? raw : "verified-else-latest";
}

function receiptSortWeight(receipt, strategy) {
  const createdAt = Date.parse(String(receipt && receipt.createdAt ? receipt.createdAt : "")) || 0;
  const replacementCount = Number(receipt && receipt.replacementCount ? receipt.replacementCount : 0);
  const isVerified = String(receipt && receipt.reviewStatus ? receipt.reviewStatus : "") === "verified";

  if (strategy === "latest") {
    return [createdAt, replacementCount, Number(receipt && receipt.id ? receipt.id : 0)];
  }

  return [
    isVerified ? 1 : 0,
    createdAt,
    replacementCount,
    Number(receipt && receipt.id ? receipt.id : 0),
  ];
}

function chooseKeeper(receipts, strategy) {
  const safeStrategy = normalizeStrategy(strategy);
  const ordered = [...receipts].sort((a, b) => {
    const aw = receiptSortWeight(a, safeStrategy);
    const bw = receiptSortWeight(b, safeStrategy);
    for (let i = 0; i < Math.max(aw.length, bw.length); i += 1) {
      const delta = Number(bw[i] || 0) - Number(aw[i] || 0);
      if (delta !== 0) return delta;
    }
    return Number(b.id || 0) - Number(a.id || 0);
  });
  return ordered[0] || null;
}

function mapReceiptCandidate(row) {
  return {
    id: Number(row.receiptId || 0),
    clientId: Number(row.clientId || 0),
    clientName: String(row.clientFullName || ""),
    competenceMonth: String(row.competenceMonth || ""),
    createdAt: String(row.receiptCreatedAt || ""),
    filename: String(row.filename || ""),
    reviewStatus: String(row.reviewStatus || ""),
    linkedPaymentId:
      row.linkedPaymentId == null ? null : Number(row.linkedPaymentId),
    replacementCount:
      row.replacementCount == null ? 0 : Math.max(0, Number(row.replacementCount || 0)),
    replacedAt: row.replacedAt ? String(row.replacedAt) : null,
    payment: row.paymentId
      ? {
          id: Number(row.paymentId),
          date: String(row.paymentDate || ""),
          amountCents: Number(row.paymentAmountCents || 0),
          method: String(row.paymentMethod || ""),
          notes: String(row.paymentNotes || ""),
          idempotencyToken: row.paymentIdempotencyToken
            ? String(row.paymentIdempotencyToken)
            : null,
          paymentLinkCount:
            row.paymentLinkCount == null ? 0 : Number(row.paymentLinkCount || 0),
          quietanzaCount:
            row.issuedReceiptCount == null ? 0 : Number(row.issuedReceiptCount || 0),
          renewalCount:
            row.renewalCount == null ? 0 : Number(row.renewalCount || 0),
        }
      : null,
  };
}

function isAutoTransferPayment(payment) {
  if (!payment) return false;
  return (
    String(payment.method || "") === "transfer" &&
    /^Auto da ricevuta #\d+/i.test(String(payment.notes || "")) &&
    Number(payment.paymentLinkCount || 0) === 1
  );
}

function buildApplyEligibility(keeper, duplicates) {
  if (!keeper || !keeper.payment || !isAutoTransferPayment(keeper.payment)) {
    return {
      safeToApply: false,
      reason: "keeper_not_auto_transfer",
    };
  }
  if (!duplicates.length) {
    return {
      safeToApply: false,
      reason: "no_duplicates",
    };
  }
  const invalidDuplicate = duplicates.find((item) => !item.payment || !isAutoTransferPayment(item.payment));
  if (invalidDuplicate) {
    return {
      safeToApply: false,
      reason: `duplicate_not_auto_transfer_receipt_${Number(invalidDuplicate.id || 0)}`,
    };
  }
  return { safeToApply: true, reason: "" };
}

async function listDuplicateBankTransferGroups({
  month,
  clientId,
  strategy,
} = {}) {
  await ensureDb();
  const args = [];
  const where = [];

  const safeMonth = normalizeMonthFilter(month);
  if (safeMonth) {
    where.push(
      `COALESCE(NULLIF(TRIM(r.competenceMonth), ''), substr(r.createdAt, 1, 7)) = ?`,
    );
    args.push(safeMonth);
  }

  const safeClientId = Number(clientId);
  if (Number.isFinite(safeClientId) && safeClientId > 0) {
    where.push("r.clientId = ?");
    args.push(safeClientId);
  }

  const result = await exec(
    `SELECT
       r.id AS receiptId,
       r.clientId AS clientId,
       c.fullName AS clientFullName,
       COALESCE(NULLIF(TRIM(r.competenceMonth), ''), substr(r.createdAt, 1, 7)) AS competenceMonth,
       r.createdAt AS receiptCreatedAt,
       r.filename AS filename,
       r.reviewStatus AS reviewStatus,
       r.linkedPaymentId AS linkedPaymentId,
       p.id AS paymentId,
       p.date AS paymentDate,
       p.amountCents AS paymentAmountCents,
       p.method AS paymentMethod,
       p.notes AS paymentNotes,
       p.idempotencyToken AS paymentIdempotencyToken,
       (
         SELECT COUNT(*)
         FROM payment_receipts rx
         WHERE rx.linkedPaymentId = p.id
       ) AS paymentLinkCount,
       (
         SELECT COUNT(*)
         FROM receipts q
         WHERE q.payment_id = p.id
       ) AS issuedReceiptCount,
       (
         SELECT COUNT(*)
         FROM client_renewals cr
         WHERE cr.paymentId = p.id
       ) AS renewalCount
     FROM payment_receipts r
     JOIN clients c ON c.id = r.clientId
     LEFT JOIN payments p ON p.id = r.linkedPaymentId
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY r.clientId ASC, competenceMonth ASC, r.createdAt DESC, r.id DESC`,
    args,
  );

  const groupsMap = new Map();
  for (const row of result.rows) {
    const item = mapReceiptCandidate(row);
    const key = `${item.clientId}:${item.competenceMonth}`;
    if (!groupsMap.has(key)) {
      groupsMap.set(key, {
        clientId: item.clientId,
        clientName: item.clientName,
        competenceMonth: item.competenceMonth,
        receipts: [],
      });
    }
    groupsMap.get(key).receipts.push(item);
  }

  const groups = [];
  for (const group of groupsMap.values()) {
    if (!Array.isArray(group.receipts) || group.receipts.length <= 1) continue;
    const keeper = chooseKeeper(group.receipts, strategy);
    const duplicates = group.receipts.filter((item) => Number(item.id) !== Number(keeper && keeper.id));
    const eligibility = buildApplyEligibility(keeper, duplicates);
    groups.push({
      clientId: group.clientId,
      clientName: group.clientName,
      competenceMonth: group.competenceMonth,
      strategy: normalizeStrategy(strategy),
      keeper,
      duplicates,
      safeToApply: eligibility.safeToApply,
      reason: eligibility.reason,
    });
  }

  return {
    month: safeMonth || null,
    clientId:
      Number.isFinite(safeClientId) && safeClientId > 0 ? safeClientId : null,
    strategy: normalizeStrategy(strategy),
    groups,
  };
}

async function recomputeClientCoverage(clientId) {
  const client = await getFullClientById(Number(clientId));
  if (!client) return false;

  const latestRenewalRows = (
    await exec(
      `SELECT newEndDate, newStatus, newTrialType
       FROM client_renewals
       WHERE clientId = ?
       ORDER BY createdAt DESC, id DESC
       LIMIT 1`,
      [Number(clientId)],
    )
  ).rows;

  const latestPaymentRows = (
    await exec(
      `SELECT date, competenceMonth
       FROM payments
       WHERE clientId = ?
       ORDER BY ${paymentMonthSql()} DESC, date DESC, id DESC
       LIMIT 1`,
      [Number(clientId)],
    )
  ).rows;

  const patch = {};
  if (latestRenewalRows.length) {
    const latestRenewal = latestRenewalRows[0];
    patch.endDate = String(latestRenewal.newEndDate || client.endDate || "");
    patch.status = String(latestRenewal.newStatus || client.status || "active");
    patch.trialType = String(latestRenewal.newTrialType || client.trialType || "none");
  } else if (latestPaymentRows.length && String(client.planKind || "") === "monthly") {
    const paidThrough = paymentsPaidThrough(latestPaymentRows);
    if (paidThrough) {
      patch.endDate = paidThrough;
      patch.status = paidThrough >= todayISO() ? "active" : "expired";
      patch.trialType = "none";
    }
  }

  if (!Object.keys(patch).length) return false;
  patch.updatedAt = new Date().toISOString();
  await updateClientFields(Number(clientId), patch);
  return true;
}

async function applyDuplicateBankTransferCleanup({
  month,
  clientId,
  strategy,
  dryRun = true,
} = {}) {
  const report = await listDuplicateBankTransferGroups({
    month,
    clientId,
    strategy,
  });

  const stats = {
    groupsFound: report.groups.length,
    groupsApplied: 0,
    groupsSkipped: 0,
    duplicateReceiptsDeleted: 0,
    duplicatePaymentsDeleted: 0,
    duplicateQuietanzeDeleted: 0,
    duplicateRenewalsDeleted: 0,
    paymentIdempotencyDeleted: 0,
    clientsRecomputed: 0,
  };

  const groups = [];
  for (const group of report.groups) {
    if (dryRun || !group.safeToApply) {
      if (!group.safeToApply) stats.groupsSkipped += 1;
      groups.push({
        ...group,
        applied: false,
        dryRun: !!dryRun,
      });
      continue;
    }

    for (const duplicate of group.duplicates) {
      const paymentId = duplicate.payment ? Number(duplicate.payment.id || 0) : 0;
      const paymentToken = duplicate.payment && duplicate.payment.idempotencyToken
        ? String(duplicate.payment.idempotencyToken)
        : "";

      if (paymentId > 0) {
        const receiptDelete = await exec(
          "DELETE FROM receipts WHERE payment_id = ?",
          [paymentId],
        );
        const quietanzeDeleted = Number(receiptDelete.rowsAffected || 0);
        stats.duplicateQuietanzeDeleted += quietanzeDeleted;

        const renewalDelete = await exec(
          "DELETE FROM client_renewals WHERE paymentId = ?",
          [paymentId],
        );
        stats.duplicateRenewalsDeleted += Number(renewalDelete.rowsAffected || 0);

        const idemDelete = await exec(
          `DELETE FROM payment_idempotency
           WHERE paymentId = ?
              OR (? != '' AND idempotencyKey = ?)`,
          [paymentId, paymentToken, paymentToken],
        );
        stats.paymentIdempotencyDeleted += Number(idemDelete.rowsAffected || 0);

        const paymentDelete = await exec(
          "DELETE FROM payments WHERE id = ?",
          [paymentId],
        );
        stats.duplicatePaymentsDeleted += Number(paymentDelete.rowsAffected || 0);
      }

      const receiptDelete = await exec(
        "DELETE FROM payment_receipts WHERE id = ?",
        [Number(duplicate.id)],
      );
      stats.duplicateReceiptsDeleted += Number(receiptDelete.rowsAffected || 0);
    }

    const recomputed = await recomputeClientCoverage(group.clientId);
    if (recomputed) stats.clientsRecomputed += 1;
    stats.groupsApplied += 1;

    groups.push({
      ...group,
      applied: true,
      dryRun: false,
    });
  }

  return {
    ...report,
    dryRun: !!dryRun,
    stats,
    groups,
  };
}

module.exports = {
  CLEANUP_STRATEGIES,
  listDuplicateBankTransferGroups,
  applyDuplicateBankTransferCleanup,
};
