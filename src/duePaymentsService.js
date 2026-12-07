const crypto = require("crypto");
const dayjs = require("dayjs");
const { exec, batchRead, promotions } = require("./store");
const { ALL_INSTRUCTOR_KEYS } = require("./instructors");
const {
  receiptCompetenceBucket,
  findReceiptCoverageForTransferPayments,
} = require("./receiptCoverage");
const {
  clientEffectiveStatus,
  todayISO,
  notContactedRecently,
  notSnoozed,
  telHref,
  whatsappHref,
  serviceLabel,
  instructorLabel,
  normalizePhone,
} = require("./helpers");
const {
  isPaymentExemptClientId,
  PAYMENT_EXEMPT_CLIENT_IDS,
} = require("./paymentExemptions");
const {
  previousMonthKey,
  monthlyTrackingEligibility,
  monthlyPaymentExpectation,
} = require("./monthlyPaymentExpectation");

const DUE_SORT_VALUES = [
  "priority",
  "name",
  "lastContacted",
  "endDate",
  "latestPayment",
];
const DUE_DIR_VALUES = ["asc", "desc"];
const DUE_SERVICE_VALUES = ["all", "counseling", "matwork", "reformer", "prepost"];
const DUE_INSTRUCTOR_VALUES = ["all", ...ALL_INSTRUCTOR_KEYS];

function normalizeMonth(value) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  return dayjs().format("YYYY-MM");
}

function monthDateRange(value) {
  const month = normalizeMonth(value);
  const start = `${month}-01`;
  const end = dayjs(start).add(1, "month").format("YYYY-MM-DD");
  return { start, end };
}

function normalizeDueSort(value) {
  const raw = String(value || "").trim();
  if (DUE_SORT_VALUES.includes(raw)) return raw;
  return "priority";
}

function normalizeDueDir(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (DUE_DIR_VALUES.includes(raw)) return raw;
  return "asc";
}

function normalizeServiceFilter(value) {
  const raw = String(value || "").trim();
  if (DUE_SERVICE_VALUES.includes(raw)) return raw;
  return "all";
}

function normalizeInstructorFilter(value) {
  const raw = String(value || "").trim();
  if (DUE_INSTRUCTOR_VALUES.includes(raw)) return raw;
  return "all";
}

function parseBoolFlag(value) {
  if (value === true || value === 1) return true;
  const raw = String(value || "").trim();
  return raw === "1" || raw.toLowerCase() === "true";
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function statusLabel(status) {
  return (
    {
      trial: "In prova",
      active: "Attivo",
      expired: "Scaduto",
      suspended: "Sospeso",
    }[String(status || "")] || String(status || "—")
  );
}

function paymentMethodLabel(method) {
  return (
    {
      cash: "Contanti",
      card: "Carta",
      transfer: "Bonifico",
    }[String(method || "")] || String(method || "—")
  );
}

function receiptReviewLabel(reviewStatus) {
  return (
    {
      pending_review: "Da verificare",
      auto_paid: "Pagamento registrato",
      verified: "Confermata manualmente",
      parse_failed: "Errore estrazione",
      rejected: "Respinta",
    }[String(reviewStatus || "")] || "Da verificare"
  );
}

function toEuroFromCents(cents) {
  const n = Number(cents || 0) / 100;
  return n.toFixed(2).replace(".", ",");
}

function formatDateTimeLabel(value) {
  const raw = value ? String(value) : "";
  if (!raw) return null;
  return raw.substring(0, 16).replace("T", " ");
}

function snoozeLabel(snoozedUntil, today) {
  const until = String(snoozedUntil || "").trim();
  if (!until || until <= String(today)) return null;
  const diff = dayjs(until).diff(dayjs(today), "day");
  if (diff <= 0) return null;
  if (diff === 1) return `Domani (${until})`;
  return `Fra ${diff} giorni (${until})`;
}

function compareBySort(sort, dir, a, b) {
  const mul = dir === "desc" ? -1 : 1;

  if (sort === "name") {
    return (
      String(a.client.fullName || "").localeCompare(
        String(b.client.fullName || ""),
        "it",
        { sensitivity: "base" },
      ) * mul
    );
  }

  if (sort === "lastContacted") {
    const av = String(a.lastContactedAt || "");
    const bv = String(b.lastContactedAt || "");
    return av.localeCompare(bv) * mul;
  }

  if (sort === "endDate") {
    const av = String(a.client.endDate || "9999-12-31");
    const bv = String(b.client.endDate || "9999-12-31");
    return av.localeCompare(bv) * mul;
  }

  if (sort === "latestPayment") {
    const av = String(
      (a.latestPayment && a.latestPayment.date) || "0000-00-00",
    );
    const bv = String(
      (b.latestPayment && b.latestPayment.date) || "0000-00-00",
    );
    return av.localeCompare(bv) * mul;
  }

  const bucketWeight = (row) => {
    if (row.isSnoozed) return 3;
    if (row.isRecentContact) return 2;
    return 1;
  };

  const ap = bucketWeight(a);
  const bp = bucketWeight(b);
  if (ap !== bp) return (ap - bp) * mul;

  const aEnd = String(a.client.endDate || "9999-12-31");
  const bEnd = String(b.client.endDate || "9999-12-31");
  const endCmp = aEnd.localeCompare(bEnd);
  if (endCmp !== 0) return endCmp * mul;

  return (
    String(a.client.fullName || "").localeCompare(
      String(b.client.fullName || ""),
      "it",
      { sensitivity: "base" },
    ) * mul
  );
}

function buildHash(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const tokens = list
    .map((row) => {
      const receiptId =
        row && row.receipt && row.receipt.id != null
          ? String(row.receipt.id)
          : "";
      const transferDate =
        row &&
        row.latestTransferPaymentThisMonth &&
        row.latestTransferPaymentThisMonth.date
          ? String(row.latestTransferPaymentThisMonth.date)
          : "";
      return [
        String(row.bucket || ""),
        String(row.client && row.client.id ? row.client.id : ""),
        String(row.lastContactedAt || ""),
        String(row.snoozedUntil || ""),
        String(row.latestPayment ? row.latestPayment.date : ""),
        receiptId,
        transferDate,
      ].join(":");
    })
    .sort()
    .join("|");

  return crypto.createHash("sha1").update(tokens).digest("hex");
}

function toRowView({
  client,
  month,
  today,
  paymentsThisMonth,
  transferPaymentsThisMonth,
  latestPayment,
  receiptThisMonth,
  receiptCoverageSource,
  cooldownDays,
}) {
  const normalizedPhone = normalizePhone(client.phone || "");
  const effectiveStatus = clientEffectiveStatus(client, today);
  const snoozedUntil = client.snoozedUntil || client.nextFollowupDate || null;
  const isSnoozed = !notSnoozed(client, today);
  const isRecentContact = !notContactedRecently(client, cooldownDays);

  const latestPaymentThisMonth = paymentsThisMonth.length
    ? paymentsThisMonth[0]
    : null;
  const latestTransferPaymentThisMonth = transferPaymentsThisMonth.length
    ? transferPaymentsThisMonth[0]
    : null;

  return {
    bucket: "",
    month,
    client: {
      id: Number(client.id),
      fullName: String(client.fullName || ""),
      phone: String(client.phone || ""),
      email: String(client.email || ""),
      service: String(client.service || ""),
      instructor: String(client.instructor || ""),
      status: String(client.status || ""),
      effectiveStatus: String(effectiveStatus || client.status || ""),
      statusLabel: statusLabel(effectiveStatus || client.status),
      planKind: String(client.planKind || ""),
      endDate: String(client.endDate || ""),
      trialType: String(client.trialType || ""),
    },
    serviceText: serviceLabel(client.service),
    instructorText: instructorLabel(client.instructor),
    tel: telHref(client.phone),
    wa: whatsappHref(client.phone),
    normalizedPhone,
    lastContactedAt: client.lastContactedAt ? String(client.lastContactedAt) : null,
    lastContactedLabel: formatDateTimeLabel(client.lastContactedAt),
    snoozedUntil: snoozedUntil ? String(snoozedUntil) : null,
    snoozeLabel: snoozeLabel(snoozedUntil, today),
    isSnoozed,
    isRecentContact,
    paymentsThisMonth,
    latestPaymentThisMonth,
    transferPaymentsThisMonth,
    latestTransferPaymentThisMonth,
    latestPayment,
    latestPaymentLabel: latestPayment
      ? `${latestPayment.date} · ${paymentMethodLabel(latestPayment.method)} · EUR ${toEuroFromCents(latestPayment.amountCents)}`
      : null,
    receipt: receiptThisMonth || null,
    receiptCoverageSource: receiptCoverageSource || "",
    receiptReviewLabel: receiptThisMonth
      ? receiptReviewLabel(receiptThisMonth.reviewStatus)
      : "",
    bonificiUrl: `/bonifici?month=${encodeURIComponent(
      month,
    )}&q=${encodeURIComponent(String(client.fullName || ""))}`,
  };
}

async function getDuePaymentsBoard(opts = {}) {
  const month = normalizeMonth(opts.month);
  const sort = normalizeDueSort(opts.sort);
  const dir = normalizeDueDir(opts.dir);
  const q = String(opts.q || "")
    .trim()
    .toLowerCase();
  const serviceFilter = normalizeServiceFilter(opts.service);
  const instructorFilter = normalizeInstructorFilter(opts.instructor);
  const showSnoozed = parseBoolFlag(opts.showSnoozed);
  const showRecent = parseBoolFlag(opts.showRecent);
  const onlyWithPhone = parseBoolFlag(opts.onlyWithPhone);

  const cooldownDays = clampInt(opts.cooldownDays, 7, 0, 60);
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.today || "").trim())
    ? String(opts.today).trim()
    : todayISO();
  const previousMonth = previousMonthKey(month);

  const clientsRows = (
    await exec(
      `SELECT
         id, fullName, phone, email, status, trialType,
         service, instructor, planKind, startDate, endDate,
         lastContactedAt, snoozedUntil, nextFollowupDate
       FROM clients
       WHERE planKind = 'monthly'
         AND status != 'suspended'
       ORDER BY fullName COLLATE NOCASE ASC`,
    )
  ).rows;

  const clients = clientsRows.map((row) => ({
    id: Number(row.id),
    fullName: String(row.fullName || "").trim(),
    phone: String(row.phone || ""),
    email: String(row.email || ""),
    status: String(row.status || ""),
    trialType: String(row.trialType || ""),
    service: String(row.service || ""),
    instructor: String(row.instructor || ""),
    planKind: String(row.planKind || ""),
    startDate: String(row.startDate || ""),
    endDate: String(row.endDate || ""),
    lastContactedAt: row.lastContactedAt ? String(row.lastContactedAt) : null,
    snoozedUntil: row.snoozedUntil ? String(row.snoozedUntil) : null,
    nextFollowupDate: row.nextFollowupDate ? String(row.nextFollowupDate) : "",
  }));

  if (!clients.length) {
    return {
      today,
      month,
      q,
      serviceFilter,
      instructorFilter,
      sort,
      dir,
      showSnoozed,
      showRecent,
      onlyWithPhone,
      cooldownDays,
      previousMonth,
      counters: {
        eligibleTotal: 0,
        dueTotal: 0,
        dueVisible: 0,
        paidMissingReceiptTotal: 0,
        paidMissingReceiptVisible: 0,
        settledTotal: 0,
        snoozedTotal: 0,
        recentContactTotal: 0,
        hiddenBySnooze: 0,
        hiddenByRecentContact: 0,
      },
      dueRows: [],
      paidMissingReceiptRows: [],
      hash: buildHash([]),
    };
  }

  const clientIds = clients
    .map((client) => Number(client.id))
    .filter((id) => Number.isFinite(id) && id > 0);
  const placeholders = clientIds.map(() => "?").join(", ");

  const [boardResults, collection] = await Promise.all([batchRead([
    { sql: `SELECT
         id, clientId, date, competenceMonth, amountCents, method, service, instructor, notes, promotionInstallmentId
       FROM payment_month_entries
       WHERE clientId IN (${placeholders})
         AND competenceMonth = ?
       ORDER BY date DESC, id DESC`, args: [...clientIds, month] },
    { sql: `SELECT
         id, clientId, date, competenceMonth, amountCents, method, service, instructor, notes, promotionInstallmentId
       FROM payment_month_entries
       WHERE clientId IN (${placeholders})
         AND competenceMonth = ?
       ORDER BY date DESC, id DESC`, args: [...clientIds, previousMonth] },
    { sql: `SELECT
         p.id, p.clientId, p.date, p.competenceMonth, p.amountCents, p.method, p.service, p.instructor, p.notes
       FROM payments p
       WHERE p.clientId IN (${placeholders})
         AND p.id = (
           SELECT p2.id
           FROM payments p2
           WHERE p2.clientId = p.clientId
           ORDER BY p2.date DESC, p2.id DESC
           LIMIT 1
         )`, args: clientIds },
    { sql: `SELECT
         id, clientId, filename, createdAt,
         competenceMonth, reviewStatus, reviewReason,
         replacedAt, replacementCount
       FROM payment_receipts
       WHERE clientId IN (${placeholders})
       ORDER BY createdAt DESC, id DESC`, args: clientIds },
    { sql: `SELECT
         l.paymentId AS paymentId,
         r.id AS receiptId,
         r.clientId AS sourceClientId,
         owner.fullName AS sourceClientFullName,
         r.filename AS receiptFilename,
         r.createdAt AS receiptCreatedAt,
         r.competenceMonth AS receiptCompetenceMonth,
         r.reviewStatus AS receiptReviewStatus,
         r.reviewReason AS receiptReviewReason,
         r.replacedAt AS receiptReplacedAt,
         r.replacementCount AS receiptReplacementCount
       FROM payment_receipt_links l
       JOIN payment_month_entries p ON p.id = l.paymentId
       JOIN payment_receipts r ON r.id = l.receiptId
       LEFT JOIN clients owner ON owner.id = r.clientId
       WHERE p.clientId IN (${placeholders})
         AND p.competenceMonth = ?
       ORDER BY r.createdAt DESC, r.id DESC`, args: [...clientIds, month] },
  ]), promotions.promotionCollection(month)]);
  const monthPaymentsRows = boardResults[0].rows;

  const previousMonthPaymentsRows = boardResults[1].rows;

  const latestPaymentsRows = boardResults[2].rows;

  const receiptsRows = boardResults[3].rows;

  const linkedReceiptsRows = boardResults[4].rows;

  const monthPaymentsByClient = new Map();
  for (const row of monthPaymentsRows) {
    const cid = Number(row.clientId || 0);
    if (!Number.isFinite(cid) || cid <= 0) continue;
    if (!monthPaymentsByClient.has(cid)) monthPaymentsByClient.set(cid, []);
    monthPaymentsByClient.get(cid).push({
      id: Number(row.id),
      clientId: cid,
      date: String(row.date || ""),
      competenceMonth: row.competenceMonth,
      promotionInstallmentId: row.promotionInstallmentId,
      amountCents: Number(row.amountCents || 0),
      method: String(row.method || ""),
      service: String(row.service || ""),
      instructor: String(row.instructor || ""),
      notes: String(row.notes || ""),
    });
  }

  const previousMonthPaymentsByClient = new Map();
  for (const row of previousMonthPaymentsRows) {
    const cid = Number(row.clientId || 0);
    if (!Number.isFinite(cid) || cid <= 0) continue;
    if (!previousMonthPaymentsByClient.has(cid)) {
      previousMonthPaymentsByClient.set(cid, []);
    }
    previousMonthPaymentsByClient.get(cid).push({
      id: Number(row.id),
      clientId: cid,
      date: String(row.date || ""),
      competenceMonth: row.competenceMonth,
      promotionInstallmentId: row.promotionInstallmentId,
      amountCents: Number(row.amountCents || 0),
      method: String(row.method || ""),
      service: String(row.service || ""),
      instructor: String(row.instructor || ""),
      notes: String(row.notes || ""),
    });
  }

  const latestPaymentByClient = new Map();
  for (const row of latestPaymentsRows) {
    const cid = Number(row.clientId || 0);
    if (!Number.isFinite(cid) || cid <= 0) continue;
    latestPaymentByClient.set(cid, {
      id: Number(row.id),
      clientId: cid,
      date: String(row.date || ""),
      competenceMonth: row.competenceMonth,
      promotionInstallmentId: row.promotionInstallmentId,
      amountCents: Number(row.amountCents || 0),
      method: String(row.method || ""),
      service: String(row.service || ""),
      instructor: String(row.instructor || ""),
      notes: String(row.notes || ""),
    });
  }

  const receiptsByClient = new Map();
  for (const row of receiptsRows) {
    const cid = Number(row.clientId || 0);
    if (!Number.isFinite(cid) || cid <= 0) continue;
    if (!receiptsByClient.has(cid)) receiptsByClient.set(cid, []);
    receiptsByClient.get(cid).push({
      id: Number(row.id),
      clientId: cid,
      filename: String(row.filename || ""),
      createdAt: String(row.createdAt || ""),
      competenceMonth: row.competenceMonth ? String(row.competenceMonth) : null,
      reviewStatus: String(row.reviewStatus || "pending_review"),
      reviewReason: String(row.reviewReason || ""),
      replacedAt: row.replacedAt ? String(row.replacedAt) : null,
      replacementCount:
        row.replacementCount == null
          ? 0
          : Math.max(0, Number(row.replacementCount || 0)),
      sourceClientId: cid,
      sourceClientFullName: "",
    });
  }

  const linkedReceiptsByPayment = new Map();
  for (const row of linkedReceiptsRows) {
    const paymentId = Number(row.paymentId || 0);
    if (!Number.isFinite(paymentId) || paymentId <= 0) continue;
    if (!linkedReceiptsByPayment.has(paymentId)) {
      linkedReceiptsByPayment.set(paymentId, []);
    }
    linkedReceiptsByPayment.get(paymentId).push({
      id: Number(row.receiptId || 0),
      clientId:
        row.sourceClientId == null ? null : Number(row.sourceClientId || 0),
      filename: String(row.receiptFilename || ""),
      createdAt: String(row.receiptCreatedAt || ""),
      competenceMonth: row.receiptCompetenceMonth
        ? String(row.receiptCompetenceMonth)
        : null,
      reviewStatus: String(row.receiptReviewStatus || "pending_review"),
      reviewReason: String(row.receiptReviewReason || ""),
      replacedAt: row.receiptReplacedAt ? String(row.receiptReplacedAt) : null,
      replacementCount:
        row.receiptReplacementCount == null
          ? 0
          : Math.max(0, Number(row.receiptReplacementCount || 0)),
      sourceClientId:
        row.sourceClientId == null ? null : Number(row.sourceClientId || 0),
      sourceClientFullName: String(row.sourceClientFullName || ""),
    });
  }

  const dueAll = [];
  const paidMissingAll = [];
  let eligibleTotal = 0;
  let settledTotal = 0;

  for (const client of clients) {
    if (isPaymentExemptClientId(client.id)) continue;
    const trackingEligibility = monthlyTrackingEligibility(client, today);
    if (!trackingEligibility.eligible) continue;

    if (serviceFilter !== "all" && String(client.service || "") !== serviceFilter) {
      continue;
    }
    if (
      instructorFilter !== "all" &&
      String(client.instructor || "") !== instructorFilter
    ) {
      continue;
    }
    if (onlyWithPhone && !normalizePhone(client.phone || "")) continue;

    if (q) {
      const hay = `${client.fullName} ${client.phone} ${client.email}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const paymentsThisMonth = monthPaymentsByClient.get(Number(client.id)) || [];
    const previousMonthPayments =
      previousMonthPaymentsByClient.get(Number(client.id)) || [];
    const paymentExpectation = monthlyPaymentExpectation({
      client,
      payments: previousMonthPayments.concat(paymentsThisMonth).filter(payment => !payment.promotionInstallmentId),
      coveredServices: collection.services.get(Number(client.id)),
      month,
      today,
    });
    if (paymentExpectation.expected) eligibleTotal++;
    const transferPaymentsThisMonth = paymentsThisMonth.filter(
      (payment) => String(payment.method || "") === "transfer",
    );

    const ownReceipts = receiptsByClient.get(Number(client.id)) || [];
    const ownReceiptThisMonth =
      ownReceipts.find((receipt) => receiptCompetenceBucket(receipt) === month) ||
      null;
    let receiptThisMonth = ownReceiptThisMonth;
    let receiptCoverageSource = ownReceiptThisMonth ? "own_upload" : "";

    if (!receiptThisMonth && transferPaymentsThisMonth.length) {
      const linkedCoverage = findReceiptCoverageForTransferPayments({
        month,
        transferPayments: transferPaymentsThisMonth,
        linkedReceiptsByPayment,
      });
      if (linkedCoverage && linkedCoverage.receipt) {
        receiptThisMonth = linkedCoverage.receipt;
        receiptCoverageSource =
          Number(linkedCoverage.receipt.sourceClientId || 0) === Number(client.id)
            ? linkedCoverage.matchedMonth
              ? "linked_payment_same_client"
              : "linked_payment_any_month_same_client"
            : linkedCoverage.matchedMonth
              ? "linked_payment_shared"
              : "linked_payment_any_month_shared";
      }
    }

    const latestPayment = latestPaymentByClient.get(Number(client.id)) || null;
    const row = toRowView({
      client,
      month,
      today,
      paymentsThisMonth,
      transferPaymentsThisMonth,
      latestPayment,
      receiptThisMonth,
      receiptCoverageSource,
      cooldownDays,
    });
    row.paymentExpectation = paymentExpectation;
    row.previousMonth = previousMonth;

    const hasMissingReceipt =
      transferPaymentsThisMonth.length > 0 && !receiptThisMonth;
    const hasReceiptWithoutPayment =
      !!receiptThisMonth && paymentsThisMonth.length === 0;
    const hasDuePayment =
      !!paymentExpectation.shouldCollect || hasReceiptWithoutPayment;

    if (hasDuePayment) {
      row.bucket = "due";
      dueAll.push(row);
      continue;
    }

    if (hasMissingReceipt) {
      row.bucket = "paid_missing_receipt";
      paidMissingAll.push(row);
      continue;
    }

    if (paymentExpectation.expected) settledTotal++;
  }

  dueAll.sort((a, b) => compareBySort(sort, dir, a, b));
  paidMissingAll.sort((a, b) => compareBySort(sort, dir, a, b));

  const visibleFilter = (row) => {
    if (!showSnoozed && row.isSnoozed) return false;
    if (!showRecent && row.isRecentContact) return false;
    return true;
  };

  const dueRows = dueAll.filter(visibleFilter);
  const paidMissingReceiptRows = paidMissingAll.filter(visibleFilter);

  const dueAndMissing = dueAll.concat(paidMissingAll);
  const visibleRows = dueRows.concat(paidMissingReceiptRows);
  const hiddenBySnooze = dueAndMissing.filter(
    (row) => row.isSnoozed && !showSnoozed,
  ).length;
  const hiddenByRecentContact = dueAndMissing.filter(
    (row) => row.isRecentContact && !showRecent,
  ).length;

  const counters = {
    eligibleTotal,
    dueTotal: dueAll.length,
    dueVisible: dueRows.length,
    paidMissingReceiptTotal: paidMissingAll.length,
    paidMissingReceiptVisible: paidMissingReceiptRows.length,
    settledTotal,
    snoozedTotal: dueAndMissing.filter((row) => row.isSnoozed).length,
    recentContactTotal: dueAndMissing.filter((row) => row.isRecentContact).length,
    hiddenBySnooze,
    hiddenByRecentContact,
  };

  return {
    today,
    month,
    previousMonth,
    q,
    serviceFilter,
    instructorFilter,
    sort,
    dir,
    showSnoozed,
    showRecent,
    onlyWithPhone,
    cooldownDays,
    counters,
    dueRows,
    paidMissingReceiptRows,
    promotionInstallments: collection.open.filter(line => (!q || String(line.clientName || "").toLowerCase().includes(q)) &&
      (serviceFilter === "all" || Object.hasOwn(line.terms.services, serviceFilter))),
    hash: buildHash(visibleRows),
  };
}

async function getDuePaymentsVisibleCount(opts = {}) {
  const month = normalizeMonth(opts.month);
  const cooldownDays = clampInt(opts.cooldownDays, 7, 0, 60);
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.today || "").trim())
    ? String(opts.today).trim()
    : todayISO();
  const previousMonth = previousMonthKey(month);
  const cooldownCut = dayjs(today).subtract(cooldownDays, "day").toISOString();

  const exemptIds = Array.from(PAYMENT_EXEMPT_CLIENT_IDS || [])
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id) && id > 0);
  const exemptClause = exemptIds.length
    ? `AND c.id NOT IN (${exemptIds.map(() => "?").join(", ")})`
    : "";

  const result = await exec(
    `SELECT COUNT(*) AS cnt
     FROM (
       SELECT
         c.id,
         c.planKind,
         c.service,
         c.startDate,
         c.lastContactedAt,
         CASE
           WHEN c.snoozedUntil IS NOT NULL AND TRIM(c.snoozedUntil) != '' THEN c.snoozedUntil
           ELSE COALESCE(c.nextFollowupDate, '')
         END AS snoozeUntil,
         CASE
           WHEN COALESCE(c.status, '') = 'suspended' THEN 'suspended'
           WHEN COALESCE(TRIM(c.endDate), '') != '' AND c.endDate < ? THEN 'expired'
           WHEN COALESCE(c.status, '') = 'expired'
             AND COALESCE(TRIM(c.endDate), '') != ''
             AND c.endDate >= ?
             THEN CASE
               WHEN COALESCE(c.trialType, '') != '' AND COALESCE(c.trialType, 'none') != 'none' THEN 'trial'
               ELSE 'active'
             END
           ELSE COALESCE(c.status, '')
         END AS effectiveStatus
       FROM clients c
     ) c
     WHERE c.planKind = 'monthly'
       ${exemptClause}
       AND c.effectiveStatus NOT IN ('suspended', 'trial')
       AND (c.snoozeUntil = '' OR c.snoozeUntil <= ?)
       AND (
         c.lastContactedAt IS NULL
         OR TRIM(c.lastContactedAt) = ''
         OR c.lastContactedAt < ?
       )
       AND NOT EXISTS (
         SELECT 1
         FROM payment_month_entries p
         WHERE p.clientId = c.id AND p.promotionInstallmentId IS NULL
           AND p.competenceMonth = ?
         LIMIT 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM promotion_coverage_months pc
         WHERE pc.clientId = c.id AND pc.service = c.service AND pc.month = ?
       )
       AND (
         EXISTS (
           SELECT 1
           FROM payment_receipts r
           WHERE r.clientId = c.id
             AND COALESCE(NULLIF(TRIM(r.competenceMonth), ''), substr(COALESCE(r.createdAt, ''), 1, 7)) = ?
           LIMIT 1
         )
         OR (
           (
             c.startDate IS NULL
             OR TRIM(c.startDate) = ''
             OR substr(c.startDate, 1, 7) <= ?
           )
           AND (
             c.effectiveStatus = 'active'
             OR EXISTS (
               SELECT 1
               FROM payment_month_entries p_prev
               WHERE p_prev.clientId = c.id
                 AND p_prev.promotionInstallmentId IS NULL AND p_prev.competenceMonth = ?
               LIMIT 1
             )
           )
         )
       )`,
    [
      today,
      today,
      ...exemptIds,
      today,
      cooldownCut,
      month,
      month,
      month,
      month,
      previousMonth,
    ],
  );

  const collection = await promotions.promotionCollection(month);
  return Number(result.rows[0]?.cnt || 0) + collection.open.length;
}

module.exports = {
  DUE_SORT_VALUES,
  DUE_DIR_VALUES,
  DUE_SERVICE_VALUES,
  DUE_INSTRUCTOR_VALUES,
  normalizeMonth,
  normalizeDueSort,
  normalizeDueDir,
  normalizeServiceFilter,
  normalizeInstructorFilter,
  monthDateRange,
  getDuePaymentsBoard,
  getDuePaymentsVisibleCount,
};
