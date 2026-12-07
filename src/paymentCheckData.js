// Letture per il controllo pagamenti del mese: solo i campi necessari, mai i
// file dei bonifici (fileBase64), in un'unica andata al database.
const dayjs = require("dayjs");

async function readPaymentCheckData(batchRead, month) {
  const start = `${month}-01`;
  const end = dayjs(start).add(1, "month").format("YYYY-MM-DD");
  const previousMonth = dayjs(start).subtract(1, "month").format("YYYY-MM");
  const monthSql = "p.competenceMonth";
  const priorMonthSql = "p2.competenceMonth";
  const paymentCols = "p.id, p.clientId, p.date, p.competenceMonth, p.amountCents, p.method, p.service, p.priceItemKey, p.priceItemLabel, p.promotionName, p.promotionInstallmentId";
  const results = await batchRead([
    {
      sql: `SELECT id, fullName, phone, status, trialType, planKind, startDate, endDate, service
              FROM clients ORDER BY fullName COLLATE NOCASE, id`,
      args: [],
    },
    { sql: `SELECT ${paymentCols} FROM payment_month_entries p WHERE ${monthSql} = ? ORDER BY p.date, p.id`, args: [month] },
    { sql: `SELECT ${paymentCols} FROM payment_month_entries p WHERE ${monthSql} = ? ORDER BY p.date, p.id`, args: [previousMonth] },
    {
      // Ultimo pagamento di ogni cliente prima del mese scelto.
      sql: `SELECT ${paymentCols} FROM payment_month_entries p
             WHERE p.clientId IS NOT NULL AND ${monthSql} < ?
               AND (p.id, p.competenceMonth) = (SELECT p2.id, p2.competenceMonth FROM payment_month_entries p2
                            WHERE p2.clientId = p.clientId AND ${priorMonthSql} < ?
                            ORDER BY ${priorMonthSql} DESC, p2.date DESC, p2.id DESC LIMIT 1)`,
      args: [month, month],
    },
    {
      sql: `SELECT e.clientId AS clientId, COUNT(*) AS lessons
              FROM enrollments e JOIN sessions s ON s.id = e.sessionId
             WHERE s.date >= ? AND s.date < ? AND COALESCE(e.status, '') != 'cancelled'
             GROUP BY e.clientId`,
      args: [start, end],
    },
    {
      // Bonifici caricati per il mese ma non collegati a nessun pagamento.
      sql: `SELECT r.id, r.clientId, r.createdAt, r.transferDate, r.manualTransferDate,
                   r.amountCentsExtracted, r.manualAmountCents, r.reviewStatus
              FROM payment_receipts r
             WHERE COALESCE(NULLIF(TRIM(r.competenceMonth), ''), substr(COALESCE(r.createdAt, ''), 1, 7)) = ?
               AND (r.linkedPaymentId IS NULL OR r.linkedPaymentId <= 0)
               AND NOT EXISTS (SELECT 1 FROM payment_receipt_links l WHERE l.receiptId = r.id)
               AND COALESCE(r.reviewStatus, '') != 'rejected'
             ORDER BY r.createdAt, r.id`,
      args: [month],
    },
    {
      // Bonifici inviati dal link unico ancora da associare a un cliente.
      sql: `SELECT id, createdAt, declaredClientName, detectedPayerName
              FROM receipt_shared_submissions
             WHERE competenceMonth = ? AND status IN ('processing', 'needs_review')
             ORDER BY createdAt, id`,
      args: [month],
    },
  ]);
  const plain = (r) => r.rows.map((row) => ({ ...row }));
  const [clients, monthPayments, previousPayments, lastPaymentsBefore, lessonCounts, pendingReceipts, pendingSubmissions] =
    results.map(plain);
  return { clients, monthPayments, previousPayments, lastPaymentsBefore, lessonCounts, pendingReceipts, pendingSubmissions };
}

module.exports = { readPaymentCheckData };
