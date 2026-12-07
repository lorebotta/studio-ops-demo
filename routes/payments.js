const express = require("express");
const crypto = require("crypto");
const dayjs = require("dayjs");
const { normalizePaymentMonth, paymentMonth, paymentsPaidThrough } = require("../src/paymentCompetence");
const multer = require("multer");
const { parse } = require("csv-parse/sync");
const bankTransfersRoutes = require("./bonifici");
const assistedPaymentImportRoutes = require("./payment-assisted-imports");

const {
  insertPayment,
  insertPaymentIdempotent,
  exec,
  getPaymentsByMonth,
  getPaymentsCountByMonth,
  getPaymentsTotalByMonth,
  deletePaymentById,
  getPaymentById,
  updatePayment,
  getPaymentsByClientId,
  getFullClientById,
  updateClientFields,
  getClientsList,
  createReceiptForPayment,
  getReceiptsByPaymentIds,
  insertPaymentAudit,
  getPaymentAuditLog,
  getPushSubscriptionsByRoles,
  applyPaymentRenewal,
  getClientRenewalByPaymentId,
  promotions,
} = require("../src/store");
const { sendToMany } = require("../src/pushService");
const {
  todayISO,
  toCents,
  fromCents,
  serviceLabel,
  instructorLabel,
  normalizePhone,
  safeEnum,
} = require("../src/helpers");
const { getPriceList, findByKey, isValidKey } = require("../src/priceList");
const { deriveClientServiceSummary } = require("../src/paymentServiceSplit");
const { ALL_INSTRUCTOR_KEYS } = require("../src/instructors");
const {
  GAP_POLICY_VALUES,
  renewalsV2Enabled,
  normalizeGapPolicy,
  getRenewalMonths,
  isMonthlyAutoRenewEligible,
  buildMonthlyRenewal,
} = require("../src/renewals");
const { asyncHandler } = require("../src/middleware");

const CSV_COMPETENCE_MONTH_HEADERS = ["competencemonth", "competence_month", "mese_competenza", "mese_di_competenza"];

const router = express.Router();

function isAdmin(req) {
  const u = req.session && req.session.user ? req.session.user : null;
  return !!u && String(u.role) === "admin";
}

function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  if (req.flash) req.flash("error", "Non autorizzato.");
  return res.redirect("/");
}

router.use(requireAdmin);
// Backward-safe mount: keeps /bonifici available even if server-level mount is missing/stale.
router.use(bankTransfersRoutes);
router.use(assistedPaymentImportRoutes);

const PAYMENT_SORT_VALUES = [
  "date_desc",
  "date_asc",
  "amount_desc",
  "amount_asc",
  "client_asc",
  "client_desc",
  "service_asc",
  "service_desc",
];
const PAYMENT_METHOD_VALUES = ["cash", "card", "transfer", "other"];
const PAYMENT_SERVICE_VALUES = ["counseling", "matwork", "reformer", "prepost"];
// Tutte le insegnanti note (comprese quelle storiche già salvate sui pagamenti).
const PAYMENT_INSTRUCTOR_VALUES = ALL_INSTRUCTOR_KEYS;
const APPLY_RENEWAL_VALUES = ["1", "0"];

function euroItFromCents(cents) {
  const n = Number(cents || 0) / 100;
  return n.toFixed(2).replace(".", ",");
}

function normMonth(v) {
  const s = String(v || "").trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  return dayjs().format("YYYY-MM");
}

function getSessionUser(req) {
  return req.session && req.session.user ? req.session.user : null;
}

function isSafeIdempotencyToken(token) {
  const t = String(token || "").trim();
  return (
    t.length >= 16 &&
    t.length <= 120 &&
    /^[A-Za-z0-9._:-]+$/.test(t)
  );
}

function buildPaymentRequestHash(payload) {
  const stablePayload = {
    clientId:
      payload.clientId === null || payload.clientId === undefined
        ? null
        : Number(payload.clientId),
    date: String(payload.date || ""),
    ...(paymentMonth(payload) !== paymentMonth({ date: payload.date })
      ? { competenceMonth: paymentMonth(payload) }
      : {}),
    amountCents: Number(payload.amountCents || 0),
    method: String(payload.method || ""),
    service: String(payload.service || ""),
    instructor: String(payload.instructor || ""),
    notes: String(payload.notes || ""),
    priceItemKey: payload.priceItemKey ? String(payload.priceItemKey) : null,
    priceItemLabel: payload.priceItemLabel
      ? String(payload.priceItemLabel)
      : null,
  };

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(stablePayload))
    .digest("hex");
}

function addQuery(path, params) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    .map(
      ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
    )
    .join("&");
  if (!qs) return path;
  return path.includes("?") ? `${path}&${qs}` : `${path}?${qs}`;
}

function isUniqueConstraintError(err) {
  const msg = String(err && err.message ? err.message : err).toLowerCase();
  return (
    msg.includes("unique constraint") ||
    msg.includes("constraint failed") ||
    msg.includes("duplicate key")
  );
}

async function pushNowAdmin(payload) {
  try {
    const subs = await getPushSubscriptionsByRoles(["admin"]);
    if (!subs.length) return;
    void sendToMany(subs, payload).catch((e) =>
      console.error("[push] payments:", e),
    );
  } catch (e) {
    console.error("[push] payments:", e);
  }
}

async function syncClientFromPayments(clientId) {
  const id = Number(clientId);
  if (!Number.isFinite(id) || id <= 0) return;

  const client = await getFullClientById(id);
  if (!client) return;

  const payments = await getPaymentsByClientId(id, { ordinaryOnly: true });
  const summary = deriveClientServiceSummary(payments, client);
  const paidThrough = paymentsPaidThrough(payments);
  const today = todayISO();

  const patch = {};
  if (
    summary.serviceForClient &&
    summary.serviceForClient !== String(client.service || "")
  ) {
    patch.service = summary.serviceForClient;
  }

  if (
    Number.isFinite(summary.weeklyFrequency) &&
    summary.weeklyFrequency >= 0 &&
    summary.weeklyFrequency !== Number(client.weeklyFrequency || 0)
  ) {
    patch.weeklyFrequency = Number(summary.weeklyFrequency);
  }

  if (paidThrough && paidThrough >= today) {
    const currentEndDate = String(client.endDate || "").trim();
    if (!currentEndDate || currentEndDate < paidThrough) {
      patch.endDate = paidThrough;
    }
    if (String(client.status || "") !== "active") {
      patch.status = "active";
    }
    if (String(client.trialType || "") !== "none") {
      patch.trialType = "none";
    }
  }

  if (!Object.keys(patch).length) return;
  patch.updatedAt = new Date().toISOString();
  await updateClientFields(id, patch);
}

async function syncClientsFromPayments(clientIds) {
  const unique = Array.from(
    new Set(
      (Array.isArray(clientIds) ? clientIds : [clientIds])
        .map((v) => Number(v))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  );

  for (const id of unique) {
    try {
      await syncClientFromPayments(id);
    } catch (e) {
      console.error(`[payments] sync client summary failed clientId=${id}`, e);
    }
  }
}

function buildImportFlash(query) {
  const hasAny =
    Object.prototype.hasOwnProperty.call(query, "created") ||
    Object.prototype.hasOwnProperty.call(query, "updated") ||
    Object.prototype.hasOwnProperty.call(query, "imported") ||
    Object.prototype.hasOwnProperty.call(query, "skipped") ||
    Object.prototype.hasOwnProperty.call(query, "errors");

  if (!hasAny) return null;

  const created = Number(query.created || query.imported || 0);
  const updated = Number(query.updated || 0);
  const skipped = Number(query.skipped || 0);
  const errors = Number(query.errors || 0);
  const err1 = String(query.err1 || "").trim();

  return {
    type: errors > 0 ? "warning" : "success",
    text:
      `Import completato: ${created} nuovi - ${updated} sostituiti - ${skipped} saltati - ${errors} errori` +
      (err1 ? `\nPrimo errore: ${err1}` : ""),
  };
}

function normalizeHeader(h) {
  return String(h || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}

function pick(row, names, fallback = "") {
  for (const n of names) {
    const v = row[n];
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      return String(v).trim();
    }
  }
  return fallback;
}

function parseISOorITDate(v) {
  const s = String(v || "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
    const [dd, mm, yyyy] = s.split("/");
    return `${yyyy}-${mm}-${dd}`;
  }
  return "";
}

function detectDelimiter(text) {
  const firstLine = String(text || "").split(/\r?\n/)[0] || "";
  const semi = (firstLine.match(/;/g) || []).length;
  const comma = (firstLine.match(/,/g) || []).length;
  return semi > comma ? ";" : ",";
}

function mapMethod(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return "other";
  if (["cash", "contanti", "contante"].includes(s)) return "cash";
  if (["card", "carta", "pos", "bancomat"].includes(s)) return "card";
  if (["transfer", "bonifico", "bank_transfer"].includes(s)) return "transfer";
  if (["other", "altro"].includes(s)) return "other";
  return "other";
}

function mapService(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  if (["counseling", "counselling", "consulenza"].includes(s)) {
    return "counseling";
  }
  if (["reformer", "pilates_reformer", "pilates reformer"].includes(s)) {
    return "reformer";
  }
  if (
    ["matwork", "mat_work", "pilates_matwork", "pilates matwork", "mat"].includes(
      s,
    )
  ) {
    return "matwork";
  }
  if (["counseling", "matwork", "reformer", "prepost"].includes(s)) return s;
  return "";
}

function mapInstructor(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  const aliases = { aur: "aurora", dia: "diana", liv: "livia" };
  const key = aliases[s] || s;
  return ALL_INSTRUCTOR_KEYS.includes(key) ? key : "";
}

function parseAmountCents(row) {
  const rawCents = pick(
    row,
    ["amountcents", "amount_cents", "importocents", "importo_centesimi"],
    "",
  );

  if (rawCents) {
    const n = Number(String(rawCents).replace(",", ".").trim());
    if (Number.isFinite(n)) return Math.trunc(n);
  }

  const rawAmount = pick(row, ["amount", "importo"], "");
  if (!rawAmount) return NaN;
  return toCents(rawAmount);
}

function paymentReplaceKey(payload) {
  return [
    payload.clientId == null ? "" : String(payload.clientId),
    String(payload.date || ""),
    String(payload.amountCents || 0),
    String(payload.method || ""),
  ].join("|");
}

function safePaymentsReturnTo(v, fallbackMonth) {
  const s = String(v || "").trim();
  if (/^\/payments(\?.*)?$/.test(s)) return s;
  return `/payments?month=${encodeURIComponent(normMonth(fallbackMonth))}`;
}

function parsePaymentIds(v) {
  const raw = Array.isArray(v) ? v : [v];
  const values = raw
    .flatMap((x) => String(x || "").split(","))
    .map((x) => Number(String(x).trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  return Array.from(new Set(values));
}

function safePaymentsSort(v) {
  return safeEnum(v, PAYMENT_SORT_VALUES, "date_desc");
}

function safePaymentsMethod(v) {
  return safeEnum(v, ["", ...PAYMENT_METHOD_VALUES], "");
}

function buildPaymentsIndexUrl({ month, sort, method, page } = {}) {
  return addQuery("/payments", {
    month: normMonth(month),
    sort:
      sort !== undefined && String(sort || "").trim()
        ? safePaymentsSort(sort)
        : undefined,
    method: safePaymentsMethod(method) || undefined,
    page:
      Number.isFinite(Number(page)) && Number(page) > 1
        ? Math.floor(Number(page))
        : undefined,
  });
}

function safeGapPolicy(v) {
  return normalizeGapPolicy(v);
}

function safeApplyRenewal(v) {
  const safe = safeEnum(v, APPLY_RENEWAL_VALUES, "1");
  return safe !== "0";
}

function getRenewalMonthsByKey(priceItemKey) {
  if (!priceItemKey || priceItemKey === "custom") return 0;
  const item = findByKey(priceItemKey);
  return getRenewalMonths(item);
}

function shouldEvaluateAutoRenewal({ enabled, applyRenewal, client, months }) {
  if (!enabled || !applyRenewal) return false;
  return isMonthlyAutoRenewEligible(client, months);
}

async function applyRenewalForPayment({
  clientId,
  paymentId,
  paymentDate,
  months,
  gapPolicy,
  source,
  user,
  note,
}) {
  return applyPaymentRenewal({
    clientId, paymentId, months, gapPolicy, source,
    userId: user && user.id != null ? Number(user.id) : null,
    username: user ? String(user.username || "") : "",
    note: String(note || ""),
  });
}

function previewRenewalForClient({
  client,
  paymentDate,
  competenceMonth,
  priceItemKey,
  gapPolicy,
  applyRenewal,
}) {
  const enabled = renewalsV2Enabled();
  const months = getRenewalMonthsByKey(priceItemKey);
  const applicable = shouldEvaluateAutoRenewal({
    enabled,
    applyRenewal,
    client,
    months,
  });

  if (!applicable) {
    return {
      enabled,
      months,
      applicable: false,
      requiresGapPolicy: false,
      reason:
        !enabled
          ? "feature_disabled"
          : !applyRenewal
            ? "apply_disabled"
            : String(client && client.planKind) !== "monthly"
              ? "plan_not_monthly"
              : "item_not_renewable",
    };
  }

  try {
    const renewal = buildMonthlyRenewal({
      client,
      months,
      paymentDate,
      competenceMonth,
      referenceDate: paymentDate,
      gapPolicy,
    });
    return {
      enabled,
      months,
      applicable: true,
      requiresGapPolicy: false,
      renewal,
    };
  } catch (e) {
    if (e && e.code === "gap_policy_required") {
      return {
        enabled,
        months,
        applicable: true,
        requiresGapPolicy: true,
        errorCode: "gap_policy_required",
      };
    }
    throw e;
  }
}

const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

function handleImportUpload(req, res, next) {
  importUpload.single("file")(req, res, (err) => {
    if (err) {
      const month = normMonth(req.body.month || req.query.month);
      const sort = safePaymentsSort(req.body.sort || req.query.sort);
      const method = safePaymentsMethod(req.body.method || req.query.method);
      const msg =
        err.code === "LIMIT_FILE_SIZE"
          ? "File troppo grande (max 2 MB)."
          : "Errore nel caricamento del file.";

      return res.redirect(
        addQuery("/payments", {
          month,
          sort,
          method,
          created: 0,
          skipped: 0,
          errors: 1,
          err1: msg,
        }),
      );
    }
    next();
  });
}

function encodePreviewPayload(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodePreviewPayload(raw) {
  const token = String(raw || "").trim();
  if (!token) return null;
  try {
    const json = Buffer.from(token, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_) {
    return null;
  }
}

function normalizeCsvRows(rawBuffer) {
  let raw = rawBuffer.toString("utf8");
  if (raw.includes("\uFFFD")) {
    raw = rawBuffer.toString("latin1");
  }
  const delimiter = detectDelimiter(raw);
  return parse(raw, {
    columns: (h) => h.map(normalizeHeader),
    skip_empty_lines: true,
    delimiter,
    bom: true,
    trim: true,
  });
}

function readCsvPromotion(row) {
  const campaignCode = pick(row, ["promotioncampaign", "promotion_campaign", "campagna"]);
  const offerCode = pick(row, ["promotionoffer", "promotion_offer", "offerta"]);
  const position = pick(row, ["promotioninstallment", "promotion_installment", "rata"]);
  return campaignCode || offerCode || position ? { campaignCode, offerCode, position } : null;
}

async function resolveCsvPromotion(payment, codes) {
  if (!codes.campaignCode || !codes.offerCode || (codes.position && !/^[1-9]\d*$/.test(codes.position))) {
    const error = new Error("Indica i codici campagna e offerta e, se necessario, il numero di rata.");
    error.status = 422;
    throw error;
  }
  return promotions.resolvePromotionInstallment(payment, codes);
}

function normalizeImportRow({
  row,
  rowNumber,
  clientsById,
  clientsByPhone,
}) {
  const rowLabel = `Riga ${rowNumber}`;
  const rawClientId = pick(
    row,
    ["clientid", "client_id", "clienteid", "cliente_id"],
    "",
  );
  const rawClientPhone = pick(
    row,
    ["clientphone", "client_phone", "phone", "telefono"],
    "",
  );

  let client = null;
  if (rawClientId) {
    const cid = Number(rawClientId);
    if (Number.isFinite(cid) && cid > 0) {
      client = clientsById.get(cid) || null;
    }
  }
  if (!client && rawClientPhone) {
    const byPhone = clientsByPhone.get(normalizePhone(rawClientPhone));
    if (byPhone === null) {
      return { ok: false, error: `${rowLabel}: telefono associato a piu clienti.` };
    }
    client = byPhone || null;
  }
  if (!client) {
    return {
      ok: false,
      error: `${rowLabel}: cliente non trovato (usa clientId o telefono valido).`,
    };
  }

  const date = parseISOorITDate(
    pick(row, ["date", "data", "paymentdate", "payment_date"], ""),
  );
  if (!date) return { ok: false, error: `${rowLabel}: data non valida.` };
  const rawCompetenceMonth = pick(row, CSV_COMPETENCE_MONTH_HEADERS);
  const competenceMonth = normalizePaymentMonth(rawCompetenceMonth);
  if (rawCompetenceMonth && !competenceMonth) {
    return { ok: false, error: `${rowLabel}: mese di competenza non valido (AAAA-MM).` };
  }

  const amountCents = parseAmountCents(row);
  if (!Number.isFinite(amountCents) || amountCents < 0) {
    return { ok: false, error: `${rowLabel}: importo non valido.` };
  }
  if (amountCents > 100000) {
    return {
      ok: false,
      error: `${rowLabel}: importo troppo elevato (max 1.000,00 EUR).`,
    };
  }

  const method = mapMethod(pick(row, ["method", "metodo", "paymentmethod"], ""));
  let service =
    mapService(pick(row, ["service", "servizio"], "")) ||
    String(client.service || "");
  let instructor =
    mapInstructor(pick(row, ["instructor", "insegnante"], "")) ||
    String(client.instructor || "");

  if (!PAYMENT_SERVICE_VALUES.includes(service)) {
    service = "matwork";
  }
  if (service === "counseling") {
    instructor = "aurora";
  }
  if (!PAYMENT_INSTRUCTOR_VALUES.includes(instructor)) {
    instructor = "aurora";
  }

  const notes = pick(row, ["notes", "note"], "");
  const rawPriceItemKey = pick(
    row,
    ["priceitemkey", "price_item_key", "listkey", "list_key"],
    "",
  );
  const rawPriceItemLabel = pick(
    row,
    ["priceitemlabel", "price_item_label", "listlabel", "list_label"],
    "",
  );
  let resolvedPriceItemKey = rawPriceItemKey || "custom";
  let resolvedPriceItemLabel = rawPriceItemLabel || "";

  if (resolvedPriceItemKey !== "custom") {
    if (!isValidKey(resolvedPriceItemKey)) {
      return { ok: false, error: `${rowLabel}: voce listino non valida.` };
    }
    const item = findByKey(resolvedPriceItemKey);
    if (!item) return { ok: false, error: `${rowLabel}: voce listino non trovata.` };
    if (!resolvedPriceItemLabel) resolvedPriceItemLabel = item.label;
  }
  if (!resolvedPriceItemLabel) {
    resolvedPriceItemLabel = notes || "Import CSV";
  }

  const csvGapPolicy = safeGapPolicy(
    pick(row, ["gappolicy", "gap_policy", "renewalgappolicy"], ""),
  );
  const preview = previewRenewalForClient({
    client,
    paymentDate: date,
    competenceMonth,
    priceItemKey: resolvedPriceItemKey,
    gapPolicy: csvGapPolicy,
    applyRenewal: true,
  });

  return {
    ok: true,
    rowNumber,
    clientId: Number(client.id),
    clientName: String(client.fullName || ""),
    promotion: readCsvPromotion(row),
    payload: {
      clientId: Number(client.id),
      date,
      competenceMonth,
      amountCents,
      method,
      service,
      instructor,
      notes,
      priceItemKey: resolvedPriceItemKey,
      priceItemLabel: resolvedPriceItemLabel,
    },
    gapPolicy: csvGapPolicy,
    preview,
  };
}

async function renderPaymentsIndexPage(req, res, {
  month,
  sort,
  method,
  importFlash = null,
  importPreview = null,
  importPreviewPayload = "",
} = {}) {
  const safeMonth = normMonth(month || req.query.month);
  const rawSort = sort !== undefined ? sort : req.query.sort;
  const rawMethod = method !== undefined ? method : req.query.method;
  const safeSort = safePaymentsSort(rawSort);
  const safeMethod = safePaymentsMethod(rawMethod);
  const pageSize = 100;
  const pageInput = Number.parseInt(String(req.query.page || "1"), 10);
  let page = Number.isFinite(pageInput) && pageInput > 0 ? pageInput : 1;

  const [totalRows, totalCents] = await Promise.all([
    getPaymentsCountByMonth(safeMonth, { method: safeMethod }),
    getPaymentsTotalByMonth(safeMonth, { method: safeMethod }),
  ]);
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
  if (page > totalPages) page = totalPages;
  const offset = (page - 1) * pageSize;

  const payments = await getPaymentsByMonth(safeMonth, {
    sort: safeSort,
    method: safeMethod,
    limit: pageSize,
    offset,
  });

  const receiptRows = await getReceiptsByPaymentIds(payments.map((p) => p.id));
  const receiptByPaymentId = new Map(
    receiptRows
      .filter((r) => r && r.paymentId != null)
      .map((r) => [Number(r.paymentId), r]),
  );
  const paymentsWithReceipt = payments.map((p) => ({
    ...p,
    receipt: receiptByPaymentId.get(Number(p.id)) || null,
  }));

  return res.render("payments/index", {
    title: "Pagamenti",
    month: safeMonth,
    sort: safeSort,
    method: safeMethod,
    payments: paymentsWithReceipt,
    importFlash,
    importPreview,
    importPreviewPayload,
    renewalsV2Enabled: renewalsV2Enabled(),
    total: fromCents(totalCents),
    fromCents,
    serviceLabel,
    instructorLabel,
    pagination: {
      page,
      pageSize,
      totalRows,
      totalPages,
      hasPrev: page > 1,
      hasNext: page < totalPages,
    },
    originalUrl: buildPaymentsIndexUrl({
      month: safeMonth,
      sort: String(rawSort || "").trim() ? safeSort : undefined,
      method: safeMethod,
      page,
    }),
  });
}

// ===================== IMPORT CSV =====================

router.get(
  "/payments/import-template",
  asyncHandler(async (req, res) => {
    const csv = [
      "clientId,date,competenceMonth,amount,method,service,instructor,priceItemKey,priceItemLabel,notes,promotionCampaign,promotionOffer,promotionInstallment",
      '3,2026-02-17,2026-03,50,cash,matwork,aurora,abb_matwork_1,"Matwork 1 a settimana","Rinnovo marzo"',
      '3,18/02/2026,,35,card,reformer,livia,custom,"Importo personalizzato","Lezione singola"',
    ].join("\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="pagamenti-template.csv"',
    );
    return res.send("\uFEFF" + csv);
  }),
);

router.post(
  "/payments/import/preview",
  handleImportUpload,
  asyncHandler(async (req, res) => {
    const month = normMonth(req.body.month || req.query.month);
    const sort = safePaymentsSort(req.body.sort || req.query.sort);
    const method = safePaymentsMethod(req.body.method || req.query.method);

    if (!req.file || !req.file.buffer) {
      return res.redirect(
        addQuery("/payments", {
          month,
          sort,
          method,
          created: 0,
          skipped: 0,
          errors: 1,
          err1: "Nessun file selezionato.",
        }),
      );
    }

    let records = [];
    try {
      records = normalizeCsvRows(req.file.buffer);
    } catch (e) {
      const detail = e && e.message ? String(e.message).slice(0, 120) : "";
      return res.redirect(
        addQuery("/payments", {
          month,
          sort,
          method,
          created: 0,
          skipped: 0,
          errors: 1,
          err1: `CSV non valido: ${detail || "controlla separatore e intestazioni"}.`,
        }),
      );
    }

    const clients = await getClientsList({ sort: "name_asc" });
    const clientsById = new Map(
      clients.map((c) => [Number(c.id), c]).filter(([id]) => Number.isFinite(id)),
    );
    const clientsByPhone = new Map();
    for (const c of clients) {
      const phone = normalizePhone(c.phone || "");
      if (!phone) continue;
      if (clientsByPhone.has(phone)) {
        clientsByPhone.set(phone, null);
        continue;
      }
      clientsByPhone.set(phone, c);
    }

    const previewRows = [];
    const commitRows = [];
    let valid = 0;
    let invalid = 0;
    let renewalRows = 0;
    let ambiguousRows = 0;

    for (let i = 0; i < records.length; i++) {
      const rowNumber = i + 2;
      const normalized = normalizeImportRow({
        row: records[i] || {},
        rowNumber,
        clientsById,
        clientsByPhone,
      });

      if (!normalized.ok) {
        invalid++;
        previewRows.push({
          rowNumber,
          ok: false,
          error: normalized.error,
        });
        continue;
      }

      try {
        const match = normalized.promotion
          ? { line: await resolveCsvPromotion(normalized.payload, normalized.promotion) }
          : await promotions.matchPaymentPromotion(normalized.payload);
        if (match.ambiguous) {
          invalid++;
          previewRows.push({ rowNumber, ok: false, error: "Possibile promozione: specifica campagna, offerta e rata nel CSV oppure registra dalla scheda del cliente." });
          continue;
        }
        if (match.line) {
          const line = match.line;
          if (normalized.promotion) normalized.payload.promotionInstallmentId = line.id;
          normalized.preview = null;
          normalized.displayMonth = line.months[0];
          normalized.displayLabel = line.terms.name + " · rata " + line.position;
        }
      } catch (error) {
        if (error.status !== 422) throw error;
        invalid++;
        previewRows.push({ rowNumber, ok: false, error: error.message });
        continue;
      }

      valid++;
      const requiresGapPolicy = !!(
        normalized.preview &&
        normalized.preview.applicable &&
        normalized.preview.requiresGapPolicy
      );
      const willRenew = !!(
        normalized.preview &&
        normalized.preview.applicable &&
        normalized.preview.renewal
      );
      if (willRenew || requiresGapPolicy) renewalRows++;
      if (requiresGapPolicy) ambiguousRows++;

      previewRows.push({
        rowNumber,
        ok: true,
        clientName: normalized.clientName,
        clientId: normalized.clientId,
        date: normalized.payload.date,
        competenceMonth: normalized.displayMonth || paymentMonth(normalized.payload),
        amountCents: normalized.payload.amountCents,
        priceItemLabel: normalized.displayLabel || normalized.payload.priceItemLabel,
        willRenew,
        requiresGapPolicy,
        gapPolicy: normalized.gapPolicy || "",
        oldEndDate:
          normalized.preview && normalized.preview.renewal
            ? normalized.preview.renewal.oldEndDate || ""
            : "",
        newEndDate:
          normalized.preview && normalized.preview.renewal
            ? normalized.preview.renewal.newEndDate || ""
            : "",
      });

      commitRows.push({
        rowNumber,
        payload: normalized.payload,
        requiresGapPolicy,
        gapPolicy: normalized.gapPolicy || "",
      });
    }

    const importPreview = {
      summary: {
        totalRows: records.length,
        valid,
        invalid,
        renewalRows,
        ambiguousRows,
      },
      rows: previewRows,
    };

    const importPreviewPayload = encodePreviewPayload({
      month,
      sort,
      rows: commitRows,
    });

    return renderPaymentsIndexPage(req, res, {
      month,
      sort,
      method,
      importPreview,
      importPreviewPayload,
    });
  }),
);

router.post(
  "/payments/import/commit",
  asyncHandler(async (req, res) => {
    const month = normMonth(req.body.month || req.query.month);
    const sort = safePaymentsSort(req.body.sort || req.query.sort);
    const method = safePaymentsMethod(req.body.method || req.query.method);
    const decoded = decodePreviewPayload(req.body.previewPayload);

    if (!decoded || !Array.isArray(decoded.rows)) {
      return res.redirect(
        addQuery("/payments", {
          month,
          sort,
          method,
          created: 0,
          skipped: 0,
          errors: 1,
          err1: "Anteprima non valida o scaduta. Carica di nuovo il CSV.",
        }),
      );
    }

    const user = getSessionUser(req);
    const rows = decoded.rows;
    let created = 0;
    let skipped = 0;
    let errors = 0;
    let err1 = "";
    let createdTotalCents = 0;
    const affectedClientIds = new Set();

    for (const row of rows) {
      const rowNumber = Number(row && row.rowNumber);
      const payload = row && row.payload ? row.payload : null;
      if (!payload || !payload.clientId || !payload.date ||
          (payload.competenceMonth && !normalizePaymentMonth(payload.competenceMonth))) {
        errors++;
        if (!err1) err1 = `Riga ${rowNumber || "?"}: dati non validi.`;
        continue;
      }

      let gapPolicy = safeGapPolicy(row.gapPolicy);
      if (row.requiresGapPolicy) {
        const formGapPolicy = safeGapPolicy(req.body[`gapPolicy_${rowNumber}`]);
        gapPolicy = formGapPolicy || gapPolicy;
        if (!gapPolicy) {
          errors++;
          if (!err1) {
            err1 = `Riga ${rowNumber}: cliente scaduto, scegli una gap policy prima del commit.`;
          }
          continue;
        }
      }

      const importToken = `impv2_${buildPaymentRequestHash(payload).slice(0, 56)}`;

      try {
        const promoPayload = { ...payload, idempotencyToken: importToken };
        const promoOptions = { actor: { userId: user?.id, username: user?.username }, keepOrdinary: true };
        const promoPaymentId = payload.promotionInstallmentId
          ? await promotions.recordPromotionPayment(payload.promotionInstallmentId, promoPayload, promoOptions)
          : await promotions.tryAutomaticPromotionPayment(promoPayload, promoOptions);
        if (promoPaymentId) {
          created++;
          createdTotalCents += Number(payload.amountCents);
          continue;
        }
        const paymentId = Number(
          await insertPayment({
            ...payload,
            idempotencyToken: importToken,
            createdAt: new Date().toISOString(),
          }),
        );
        if (!Number.isFinite(paymentId) || paymentId <= 0) {
          errors++;
          if (!err1) err1 = `Riga ${rowNumber}: errore salvataggio pagamento.`;
          continue;
        }

        created++;
        createdTotalCents += Number(payload.amountCents || 0);
        affectedClientIds.add(Number(payload.clientId));

        await insertPaymentAudit({
          paymentId,
          userId: user ? user.id : null,
          username: user ? user.username : "",
          action: "create",
          changesSummary: `Creato via import CSV preview/commit: EUR ${euroItFromCents(payload.amountCents)}`,
          oldData: null,
          newData: payload,
        });

        if (renewalsV2Enabled()) {
          const client = await getFullClientById(payload.clientId);
          const renewalPreview = previewRenewalForClient({
            client,
            paymentDate: payload.date,
            competenceMonth: payload.competenceMonth,
            priceItemKey: payload.priceItemKey,
            gapPolicy,
            applyRenewal: true,
          });
          if (renewalPreview.applicable && renewalPreview.renewal) {
            await applyRenewalForPayment({
              clientId: payload.clientId,
              paymentId,
              paymentDate: payload.date,
              months: getRenewalMonthsByKey(payload.priceItemKey),
              gapPolicy: gapPolicy || renewalPreview.renewal.gapPolicy,
              source: "payment_import_preview",
              user,
              note: `Import CSV preview/commit riga ${rowNumber}`,
            });
          }
        }
      } catch (e) {
        if (isUniqueConstraintError(e)) {
          skipped++;
          continue;
        }
        errors++;
        if (!err1) err1 = `Riga ${rowNumber}: ${e.status === 422 ? e.message : "errore salvataggio pagamento."}`;
      }
    }

    if (affectedClientIds.size > 0) {
      await syncClientsFromPayments(Array.from(affectedClientIds));
    }

    if (created > 0) {
      void pushNowAdmin({
        title: "Studio Demo",
        body: `Import pagamenti commit: ${created} nuovi (EUR ${euroItFromCents(createdTotalCents)}).`,
        url: `/payments?month=${encodeURIComponent(month)}`,
        tag: `cmc-pay-import-commit-${month}`,
      });
    }

    return res.redirect(
      addQuery("/payments", {
        month,
        sort,
        method,
        created,
        skipped,
        errors,
        err1: err1 ? err1.slice(0, 160) : "",
      }),
    );
  }),
);

router.post(
  "/payments/import",
  handleImportUpload,
  asyncHandler(async (req, res) => {
    const month = normMonth(req.body.month || req.query.month);
    const sort = safePaymentsSort(req.body.sort || req.query.sort);
    const method = safePaymentsMethod(req.body.method || req.query.method);

    if (!req.file || !req.file.buffer) {
      return res.redirect(
        addQuery("/payments", {
          month,
          sort,
          method,
          created: 0,
          skipped: 0,
          errors: 1,
          err1: "Nessun file selezionato.",
        }),
      );
    }

    let raw = req.file.buffer.toString("utf8");
    if (raw.includes("\uFFFD")) {
      raw = req.file.buffer.toString("latin1");
    }

    const delimiter = detectDelimiter(raw);

    let records = [];
    try {
      records = parse(raw, {
        columns: (h) => h.map(normalizeHeader),
        skip_empty_lines: true,
        delimiter,
        bom: true,
        trim: true,
      });
    } catch (e) {
      const detail = e && e.message ? String(e.message).slice(0, 120) : "";
      return res.redirect(
        addQuery("/payments", {
          month,
          sort,
          method,
          created: 0,
          skipped: 0,
          errors: 1,
          err1: `CSV non valido: ${detail || "controlla separatore e intestazioni"}.`,
        }),
      );
    }

    const clients = await getClientsList({ sort: "name_asc" });
    const clientsById = new Map(
      clients.map((c) => [Number(c.id), c]).filter(([id]) => Number.isFinite(id)),
    );
    const clientsByPhone = new Map();

    for (const c of clients) {
      const phone = normalizePhone(c.phone || "");
      if (!phone) continue;
      if (clientsByPhone.has(phone)) {
        clientsByPhone.set(phone, null);
        continue;
      }
      clientsByPhone.set(phone, c);
    }

    const existingRows = await exec(
      "SELECT id, clientId, date, competenceMonth, amountCents, method, service, instructor, notes, priceItemKey, priceItemLabel FROM payments",
    );

    const existingById = new Map();
    const existingByKey = new Map();

    for (const p of existingRows.rows || []) {
      const normalized = {
        id: Number(p.id),
        clientId: p.clientId === null ? null : Number(p.clientId),
        date: String(p.date || ""),
        competenceMonth: normalizePaymentMonth(p.competenceMonth),
        amountCents: Number(p.amountCents || 0),
        method: String(p.method || ""),
        service: String(p.service || ""),
        instructor: String(p.instructor || ""),
        notes: String(p.notes || ""),
        priceItemKey: p.priceItemKey ? String(p.priceItemKey) : null,
        priceItemLabel: p.priceItemLabel ? String(p.priceItemLabel) : null,
      };

      existingById.set(normalized.id, normalized);

      const key = paymentReplaceKey(normalized);
      if (!existingByKey.has(key)) existingByKey.set(key, []);
      existingByKey.get(key).push(normalized);
    }

    let created = 0;
    let updated = 0;
    let skipped = 0;
    let errors = 0;
    let err1 = "";
    let createdTotalCents = 0;
    const affectedClientIds = new Set();

    const user = getSessionUser(req);

    for (let i = 0; i < records.length; i++) {
      const row = records[i] || {};
      const rowLabel = `Riga ${i + 2}`;

      const rawClientId = pick(
        row,
        ["clientid", "client_id", "clienteid", "cliente_id"],
        "",
      );
      const rawClientPhone = pick(
        row,
        ["clientphone", "client_phone", "phone", "telefono"],
        "",
      );
      const rawPaymentId = pick(row, ["id", "paymentid", "payment_id"], "");

      let client = null;
      let paymentIdFromCsv = null;

      if (rawPaymentId) {
        const pid = Number(rawPaymentId);
        if (Number.isFinite(pid) && pid > 0) {
          paymentIdFromCsv = pid;
        }
      }

      if (rawClientId) {
        const cid = Number(rawClientId);
        if (Number.isFinite(cid) && cid > 0) {
          client = clientsById.get(cid) || null;
        }
      }

      if (!client && rawClientPhone) {
        const phone = normalizePhone(rawClientPhone);
        const byPhone = phone ? clientsByPhone.get(phone) : null;
        if (byPhone) client = byPhone;
        if (byPhone === null) {
          errors++;
          if (!err1) err1 = `${rowLabel}: telefono associato a piu clienti.`;
          continue;
        }
      }

      if (!client) {
        errors++;
        if (!err1) {
          err1 = `${rowLabel}: cliente non trovato (usa clientId o telefono valido).`;
        }
        continue;
      }

      const date = parseISOorITDate(
        pick(row, ["date", "data", "paymentdate", "payment_date"], ""),
      );
      if (!date) {
        errors++;
        if (!err1) err1 = `${rowLabel}: data non valida.`;
        continue;
      }

      const rawCompetenceMonth = pick(row, CSV_COMPETENCE_MONTH_HEADERS);
      const competenceMonth = normalizePaymentMonth(rawCompetenceMonth);
      if (rawCompetenceMonth && !competenceMonth) {
        errors++;
        if (!err1) err1 = `${rowLabel}: mese di competenza non valido (AAAA-MM).`;
        continue;
      }

      let amountCents = parseAmountCents(row);
      if (!Number.isFinite(amountCents) || amountCents < 0) {
        errors++;
        if (!err1) err1 = `${rowLabel}: importo non valido.`;
        continue;
      }
      if (amountCents > 100000) {
        errors++;
        if (!err1) err1 = `${rowLabel}: importo troppo elevato (max 1.000,00 EUR).`;
        continue;
      }

      const method = mapMethod(pick(row, ["method", "metodo", "paymentmethod"], ""));

      let service =
        mapService(pick(row, ["service", "servizio"], "")) ||
        String(client.service || "");
      let instructor =
        mapInstructor(pick(row, ["instructor", "insegnante"], "")) ||
        String(client.instructor || "");

      if (!["counseling", "matwork", "reformer", "prepost"].includes(service)) {
        service = "matwork";
      }
      if (service === "counseling") {
        instructor = "aurora";
      }
      if (!ALL_INSTRUCTOR_KEYS.includes(instructor)) {
        instructor = "aurora";
      }

      const notes = pick(row, ["notes", "note"], "");
      const rawPriceItemKey = pick(
        row,
        ["priceitemkey", "price_item_key", "listkey", "list_key"],
        "",
      );
      const rawPriceItemLabel = pick(
        row,
        ["priceitemlabel", "price_item_label", "listlabel", "list_label"],
        "",
      );
      const rowGapPolicy = safeGapPolicy(
        pick(row, ["gappolicy", "gap_policy", "renewalgappolicy"], ""),
      );

      let resolvedPriceItemKey = rawPriceItemKey || "custom";
      let resolvedPriceItemLabel = rawPriceItemLabel || "";

      if (resolvedPriceItemKey !== "custom") {
        if (!isValidKey(resolvedPriceItemKey)) {
          errors++;
          if (!err1) err1 = `${rowLabel}: voce listino non valida.`;
          continue;
        }

        const priceItem = findByKey(resolvedPriceItemKey);
        if (!priceItem) {
          errors++;
          if (!err1) err1 = `${rowLabel}: voce listino non trovata.`;
          continue;
        }

        if (!resolvedPriceItemLabel) resolvedPriceItemLabel = priceItem.label;
      }

      if (!resolvedPriceItemLabel) {
        resolvedPriceItemLabel = notes || "Import CSV";
      }

      const payload = {
        clientId: Number(client.id),
        date,
        ...(competenceMonth ? { competenceMonth } : {}),
        amountCents,
        method,
        service,
        instructor,
        notes,
        priceItemKey: resolvedPriceItemKey,
        priceItemLabel: resolvedPriceItemLabel,
      };

      const promotionCodes = readCsvPromotion(row);
      if (promotionCodes) {
        try {
          const line = await resolveCsvPromotion(payload, promotionCodes);
          await promotions.recordPromotionPayment(line.id, {
            ...payload, idempotencyToken: "promo-import:" + buildPaymentRequestHash(payload),
          }, { paymentId: paymentIdFromCsv, actor: { userId: user?.id, username: user?.username } });
          if (paymentIdFromCsv) updated++;
          else {
            created++;
            createdTotalCents += amountCents;
          }
        } catch (error) {
          if (error.status !== 422) throw error;
          errors++;
          if (!err1) err1 = rowLabel + ": " + error.message;
        }
        continue;
      }

      let targetPayment = null;

      if (paymentIdFromCsv != null) {
        targetPayment = existingById.get(paymentIdFromCsv) || null;
        if (!targetPayment) {
          errors++;
          if (!err1) err1 = `${rowLabel}: pagamento id=${paymentIdFromCsv} non trovato.`;
          continue;
        }
      } else {
        const key = paymentReplaceKey(payload);
        const matches = existingByKey.get(key) || [];
        if (matches.length > 1) {
          errors++;
          if (!err1) {
            err1 = `${rowLabel}: trovati più pagamenti corrispondenti, usa la colonna id per la sostituzione.`;
          }
          continue;
        }
        if (matches.length === 1) targetPayment = matches[0];
      }

      if (!competenceMonth && targetPayment?.competenceMonth) {
        payload.competenceMonth = targetPayment.competenceMonth;
      }

      const renewalPreview = previewRenewalForClient({
        client,
        paymentDate: date,
        competenceMonth: payload.competenceMonth,
        priceItemKey: resolvedPriceItemKey,
        gapPolicy: rowGapPolicy,
        applyRenewal: true,
      });
      const requiresGapPolicy = renewalPreview.applicable && renewalPreview.requiresGapPolicy;
      if (targetPayment) {
        const oldData = {
          clientId: targetPayment.clientId,
          date: targetPayment.date,
          competenceMonth: targetPayment.competenceMonth,
          amountCents: targetPayment.amountCents,
          method: targetPayment.method,
          service: targetPayment.service,
          instructor: targetPayment.instructor,
          notes: targetPayment.notes,
          priceItemKey: targetPayment.priceItemKey,
          priceItemLabel: targetPayment.priceItemLabel,
        };

        let ok;
        try {
          ok = await updatePayment(targetPayment.id, payload, { userId: user?.id, username: user?.username },
            { autoPromotion: true, requiresGapPolicy });
        } catch (error) {
          if (error.status !== 422) throw error;
          errors++;
          if (!err1) err1 = `${rowLabel}: ${error.message}`;
          continue;
        }
        if (ok && await promotions.findPaymentPromotion(targetPayment.id)) {
          updated++;
          continue;
        }
        if (!ok) {
          errors++;
          if (!err1) err1 = `${rowLabel}: errore sostituzione pagamento.`;
          continue;
        }

        updated++;
        affectedClientIds.add(Number(payload.clientId));
        affectedClientIds.add(Number(oldData.clientId));

        await insertPaymentAudit({
          paymentId: targetPayment.id,
          userId: user ? user.id : null,
          username: user ? user.username : "",
          action: "update",
          changesSummary: "Sostituito via import CSV",
          oldData,
          newData: payload,
        });

        if (renewalsV2Enabled()) {
          const existingRenewal = await getClientRenewalByPaymentId(targetPayment.id);
          if (!existingRenewal && renewalPreview.applicable && renewalPreview.renewal) {
            await applyRenewalForPayment({
              clientId: payload.clientId,
              paymentId: targetPayment.id,
              paymentDate: payload.date,
              months: getRenewalMonthsByKey(payload.priceItemKey),
              gapPolicy: rowGapPolicy || renewalPreview.renewal.gapPolicy,
              source: "payment_import_legacy",
              user,
              note: `Import CSV legacy ${rowLabel}`,
            });
          }
        }

        const oldKey = paymentReplaceKey(oldData);
        const oldList = existingByKey.get(oldKey) || [];
        const oldIdx = oldList.findIndex((x) => Number(x.id) === Number(targetPayment.id));
        if (oldIdx >= 0) oldList.splice(oldIdx, 1);
        if (oldList.length === 0) existingByKey.delete(oldKey);
        else existingByKey.set(oldKey, oldList);

        const refreshed = { id: targetPayment.id, ...payload };
        existingById.set(refreshed.id, refreshed);
        const newKey = paymentReplaceKey(refreshed);
        if (!existingByKey.has(newKey)) existingByKey.set(newKey, []);
        existingByKey.get(newKey).push(refreshed);

        continue;
      }

      const importToken = `imp_${buildPaymentRequestHash(payload).slice(0, 44)}`;

      try {
        const promoPaymentId = await promotions.tryAutomaticPromotionPayment(
          { ...payload, idempotencyToken: importToken },
          { actor: { userId: user?.id, username: user?.username }, keepOrdinary: true },
        );
        if (promoPaymentId) {
          created++;
          createdTotalCents += amountCents;
          continue;
        }
        if (requiresGapPolicy) {
          errors++;
          if (!err1) err1 = `${rowLabel}: cliente scaduto, specifica una gap policy.`;
          continue;
        }
        const paymentId = Number(
          await insertPayment({
            ...payload,
            idempotencyToken: importToken,
            createdAt: new Date().toISOString(),
          }),
        );

        if (!Number.isFinite(paymentId) || paymentId <= 0) {
          errors++;
          if (!err1) err1 = `${rowLabel}: errore salvataggio pagamento.`;
          continue;
        }

        created++;
        createdTotalCents += amountCents;
        affectedClientIds.add(Number(payload.clientId));

        await insertPaymentAudit({
          paymentId,
          userId: user ? user.id : null,
          username: user ? user.username : "",
          action: "create",
          changesSummary: `Creato via import CSV: EUR ${euroItFromCents(amountCents)} - ${resolvedPriceItemLabel}`,
          oldData: null,
          newData: payload,
        });

        if (renewalsV2Enabled() && renewalPreview.applicable && renewalPreview.renewal) {
          await applyRenewalForPayment({
            clientId: payload.clientId,
            paymentId,
            paymentDate: payload.date,
            months: getRenewalMonthsByKey(payload.priceItemKey),
            gapPolicy: rowGapPolicy || renewalPreview.renewal.gapPolicy,
            source: "payment_import_legacy",
            user,
            note: `Import CSV legacy ${rowLabel}`,
          });
        }

        const createdRow = { id: paymentId, ...payload };
        existingById.set(createdRow.id, createdRow);
        const createdKey = paymentReplaceKey(createdRow);
        if (!existingByKey.has(createdKey)) existingByKey.set(createdKey, []);
        existingByKey.get(createdKey).push(createdRow);
      } catch (e) {
        if (isUniqueConstraintError(e)) {
          skipped++;
          continue;
        }

        errors++;
        if (!err1) err1 = `${rowLabel}: errore salvataggio pagamento.`;
      }
    }

    if (affectedClientIds.size > 0) {
      await syncClientsFromPayments(Array.from(affectedClientIds));
    }

    if (created > 0 || updated > 0) {
      const parts = [];
      if (created > 0) parts.push(`${created} nuovi`);
      if (updated > 0) parts.push(`${updated} sostituiti`);

      const amountPart =
        created > 0 ? ` (EUR ${euroItFromCents(createdTotalCents)})` : "";

      void pushNowAdmin({
        title: "Studio Demo",
        body: `Import pagamenti: ${parts.join(" | ")}${amountPart}.`,
        url: `/payments?month=${encodeURIComponent(month)}`,
        tag: `cmc-pay-import-${month}`,
      });
    }

    return res.redirect(
      addQuery("/payments", {
        month,
        sort,
        method,
        created,
        updated,
        skipped,
        errors,
        err1: err1 ? err1.slice(0, 160) : "",
      }),
    );
  }),
);

// ===================== BULK ACTIONS =====================

router.post(
  "/payments/bulk",
  asyncHandler(async (req, res) => {
    const month = normMonth(req.body.month || req.query.month);
    const returnTo = safePaymentsReturnTo(req.body.returnTo, month);

    const action = safeEnum(req.body.bulkAction, ["delete", "create_receipts"], "");
    const ids = parsePaymentIds(req.body.paymentIds);

    if (!action || !ids.length) {
      if (req.flash) req.flash("error", "Seleziona almeno un pagamento e un'azione.");
      return res.redirect(returnTo);
    }

    const user = getSessionUser(req);

    if (action === "create_receipts") {
      let created = 0;
      let existing = 0;
      let missing = 0;
      let errors = 0;
      const receiptDefaults = { issuedAt: todayISO() };

      for (const id of ids) {
        try {
          const result = await createReceiptForPayment(id, receiptDefaults, user);
          if (result && result.created) {
            created += 1;
          } else if (result && result.receipt) {
            existing += 1;
          } else {
            missing += 1;
          }
        } catch (err) {
          const code = String(err && err.code ? err.code : "");
          if (code === "payment_not_found" || code === "invalid_payment") {
            missing += 1;
            continue;
          }
          errors += 1;
          console.error(`[payments] bulk create receipt failed paymentId=${id}`, err);
        }
      }

      if (created > 0) {
        void pushNowAdmin({
          title: "Studio Demo",
          body: `Create ${created} quietanze dai pagamenti selezionati.`,
          url: returnTo,
          tag: "cmc-pay-bulk-receipts",
        });
      }

      if (created > 0 || existing > 0) {
        const parts = [];
        if (created > 0) parts.push(`${created} create`);
        if (existing > 0) parts.push(`${existing} gia presenti`);
        if (req.flash) req.flash("success", `Quietanze: ${parts.join(" · ")}.`);
      }

      if (missing > 0 || errors > 0) {
        const parts = [];
        if (missing > 0) parts.push(`${missing} pagamenti non trovati`);
        if (errors > 0) parts.push(`${errors} errori`);
        if (req.flash) req.flash("error", `Quietanze non elaborate: ${parts.join(" · ")}.`);
      }

      if (created <= 0 && existing <= 0 && missing <= 0 && errors <= 0) {
        if (req.flash) req.flash("error", "Nessun pagamento valido selezionato.");
      }

      return res.redirect(returnTo);
    }

    let affected = 0;
    const affectedClientIds = new Set();

    for (const id of ids) {
      const deleted = await deletePaymentById(id, { userId: req.session?.user?.id, username: req.session?.user?.username });
      if (!deleted) continue;

      affected++;
      affectedClientIds.add(Number(deleted.clientId));

      await insertPaymentAudit({
        paymentId: id,
        userId: user ? user.id : null,
        username: user ? user.username : "",
        action: "delete",
        changesSummary: `Eliminato via azione di massa: EUR ${euroItFromCents(deleted.amountCents)}`,
        oldData: deleted,
        newData: null,
      });
    }

    if (affected <= 0) {
      if (req.flash) req.flash("error", "Nessun pagamento valido selezionato.");
      return res.redirect(returnTo);
    }

    if (affectedClientIds.size > 0) {
      await syncClientsFromPayments(Array.from(affectedClientIds));
    }

    void pushNowAdmin({
      title: "Studio Demo",
      body: `Eliminati ${affected} pagamenti.`,
      url: returnTo,
      tag: "cmc-pay-bulk-delete",
    });

    if (req.flash) req.flash("success", `Eliminati ${affected} pagamenti.`);
    return res.redirect(returnTo);
  }),
);

// ===================== LIST =====================

router.get(
  "/payments",
  asyncHandler(async (req, res) => {
    const importFlash = buildImportFlash(req.query);
    return renderPaymentsIndexPage(req, res, {
      month: req.query.month,
      sort: req.query.sort,
      method: req.query.method,
      importFlash,
    });
  }),
);

// ===================== NEW =====================

router.get(
  "/payments/new",
  asyncHandler(async (req, res) => {
    const clients = await getClientsList({ sort: "name_asc" });

    const selectedClientId = req.query.clientId ? Number(req.query.clientId) : null;

    const form = {
      clientId: selectedClientId ? String(selectedClientId) : "",
      date: todayISO(),
      competenceMonth: normalizePaymentMonth(req.query.month),
      amount: "",
      method: "cash",
      service: "matwork",
      instructor: "aurora",
      notes: "",
      priceItemKey: "",
      customAmount: false,
      gapPolicy: "",
      applyRenewal: true,
    };

    res.render("payments/new", {
      title: "Registra pagamento",
      today: todayISO(),
      clients,
      selectedClientId,
      error: null,
      form,
      serviceLabel,
      instructorLabel,
      priceList: getPriceList(),
      fromCents,
      idempotencyToken: crypto.randomUUID(),
      renewalsV2Enabled: renewalsV2Enabled(),
      gapPolicyValues: GAP_POLICY_VALUES,
    });
  }),
);

// ===================== CREATE =====================

router.get("/payments/promotion-installments", asyncHandler(async (req, res) => {
  const lines = await promotions.findPromotionInstallments({ clientId: Number(req.query.clientId || 0) });
  res.json(lines.map(line => ({ id: line.id, name: line.terms.name, position: line.position,
    dueOn: line.dueOn, amountCents: line.amountCents })));
}));

router.post(
  "/payments",
  asyncHandler(async (req, res) => {
    const clientId = Number(req.body.clientId);
    const date = String(req.body.date || "").trim();
    const rawCompetenceMonth = String(req.body.competenceMonth ?? "").trim();
    const competenceMonth = normalizePaymentMonth(rawCompetenceMonth);
    const amount = String(req.body.amount || "").trim();
    const methodInput = String(req.body.method || "cash").trim();
    const serviceInput = String(req.body.service || "").trim();
    const instructorInput = String(req.body.instructor || "").trim();
    const notes = String(req.body.notes || "").trim();
    const token = String(req.body._idempotencyToken || "").trim();
    const priceItemKey = String(req.body.priceItemKey || "").trim();
    const customAmount = req.body.customAmount === "1";
    const gapPolicy = safeGapPolicy(req.body.gapPolicy);
    const applyRenewal = safeApplyRenewal(req.body.applyRenewal);

    const form = {
      clientId: req.body.clientId ? String(req.body.clientId) : "",
      promotionInstallmentId: String(req.body.promotionInstallmentId || ""),
      date,
      competenceMonth: rawCompetenceMonth,
      amount,
      method: methodInput,
      service: serviceInput,
      instructor: instructorInput,
      notes,
      priceItemKey,
      customAmount,
      gapPolicy,
      applyRenewal,
    };

    const selectedClientId = Number.isFinite(clientId) ? clientId : null;

    async function renderError(error) {
      const clients = await getClientsList({ sort: "name_asc" });
      return res.render("payments/new", {
        title: "Registra pagamento",
        today: todayISO(),
        clients,
        selectedClientId,
        error,
        form,
        serviceLabel,
        instructorLabel,
        priceList: getPriceList(),
        fromCents,
        idempotencyToken: token || crypto.randomUUID(),
        renewalsV2Enabled: renewalsV2Enabled(),
        gapPolicyValues: GAP_POLICY_VALUES,
      });
    }

    if (!isSafeIdempotencyToken(token)) {
      return renderError(
        "Token richiesta non valido. Ricarica la pagina e riprova.",
      );
    }

    const client = await getFullClientById(clientId);
    if (!client) {
      return renderError("Seleziona un cliente valido.");
    }
    const promotionInstallment = req.body.promotionInstallmentId;
    if (promotionInstallment && PAYMENT_METHOD_VALUES.includes(methodInput)) {
      try {
        const installment = await promotions.getPromotionInstallment(promotionInstallment);
        if (!installment) return renderError("La rata selezionata non è disponibile.");
        const user = getSessionUser(req);
        await promotions.recordPromotionPayment(installment.id, {
          clientId, date, method: methodInput, amountCents: installment.amountCents, notes,
          instructor: PAYMENT_INSTRUCTOR_VALUES.includes(instructorInput) ? instructorInput : client.instructor,
          idempotencyToken: "promo-manual:" + token,
        }, { actor: { username: user?.username, userId: user?.id } });
        req.flash?.("success", "Pagamento promozionale registrato.");
        return res.redirect("/payments?month=" + encodeURIComponent(installment.months[0]));
      } catch (error) {
        if (error.status === 422) return renderError(error.message);
        throw error;
      }
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return renderError("Data non valida.");
    }
    if (rawCompetenceMonth && !competenceMonth) {
      return renderError("Mese di competenza non valido.");
    }

    const method = safeEnum(methodInput, PAYMENT_METHOD_VALUES, "");
    if (!method) {
      return renderError("Metodo di pagamento non valido.");
    }

    if (serviceInput && !PAYMENT_SERVICE_VALUES.includes(serviceInput)) {
      return renderError("Servizio non valido.");
    }

    if (instructorInput && !PAYMENT_INSTRUCTOR_VALUES.includes(instructorInput)) {
      return renderError("Insegnante non valido.");
    }

    let resolvedPriceItemKey = null;
    let resolvedPriceItemLabel = null;
    let amountCents;

    if (customAmount || !priceItemKey) {
      amountCents = toCents(amount);
      if (!Number.isFinite(amountCents) || amountCents < 0) {
        return renderError("Importo non valido.");
      }
      if (amountCents > 100000) {
        return renderError("Importo troppo elevato (max 1.000,00 EUR).");
      }
      resolvedPriceItemKey = "custom";
      resolvedPriceItemLabel = notes || "Importo personalizzato";
    } else {
      if (!isValidKey(priceItemKey)) {
        return renderError("Voce listino non valida.");
      }
      const priceItem = findByKey(priceItemKey);
      if (!priceItem) {
        return renderError("Voce listino non trovata.");
      }
      amountCents = priceItem.amountCents;
      resolvedPriceItemKey = priceItemKey;
      resolvedPriceItemLabel = priceItem.label;
    }

    if (!Number.isFinite(amountCents) || amountCents < 0) {
      return renderError("Importo non valido.");
    }

    const autoRenewEnabled = renewalsV2Enabled();
    const renewalMonths = getRenewalMonthsByKey(resolvedPriceItemKey);
    const renewalPreview = previewRenewalForClient({
      client,
      paymentDate: date,
      competenceMonth,
      priceItemKey: resolvedPriceItemKey,
      gapPolicy,
      applyRenewal,
    });
    const resolvedService = safeEnum(
      serviceInput || String(client.service || ""),
      PAYMENT_SERVICE_VALUES,
      "matwork",
    );
    let resolvedInstructor = safeEnum(
      instructorInput || String(client.instructor || ""),
      PAYMENT_INSTRUCTOR_VALUES,
      "aurora",
    );
    if (resolvedService === "counseling") {
      resolvedInstructor = "aurora";
    }

    const payload = {
      clientId,
      date,
      competenceMonth,
      amountCents,
      method,
      service: resolvedService,
      instructor: resolvedInstructor,
      notes,
      priceItemKey: resolvedPriceItemKey,
      priceItemLabel: resolvedPriceItemLabel,
    };

    if (!promotionInstallment && req.body.ordinaryPayment !== "1") {
      try {
        const user = getSessionUser(req);
        const paymentId = await promotions.tryAutomaticPromotionPayment({
          ...payload, idempotencyToken: token,
        }, { actor: { userId: user?.id, username: user?.username }, keepOrdinary: true });
        if (paymentId) {
          const line = await promotions.findPaymentPromotion(paymentId);
          req.flash?.("success", "Pagamento promozionale registrato.");
          return res.redirect("/payments?month=" + encodeURIComponent(line.months[0]));
        }
      } catch (error) {
        if (error.status === 422) return renderError(error.message);
        throw error;
      }
    }

    if (autoRenewEnabled && renewalPreview.applicable && renewalPreview.requiresGapPolicy) {
      return renderError("Cliente scaduto: scegli da dove ripartire prima di salvare il pagamento.");
    }

    const requestHash = buildPaymentRequestHash(payload);
    const idemResult = await insertPaymentIdempotent({
      idempotencyKey: token,
      requestHash,
      payment: {
        ...payload,
        createdAt: new Date().toISOString(),
      },
    });

    if (idemResult.status === "invalid") {
      return renderError(
        "Token richiesta non valido. Ricarica la pagina e riprova.",
      );
    }

    if (idemResult.status === "conflict") {
      return renderError(
        "Questa richiesta e' gia' stata inviata con dati diversi. Ricarica la pagina.",
      );
    }

    if (idemResult.status === "processing") {
      return renderError(
        "Salvataggio gia' in corso. Attendi qualche secondo e riprova.",
      );
    }

    const paymentId = Number(idemResult.paymentId || 0);
    const persisted = paymentId > 0 ? await getPaymentById(paymentId) : null;
    const month = paymentMonth(persisted || payload);

    if (idemResult.status === "created") {
      const user = getSessionUser(req);
      await insertPaymentAudit({
        paymentId,
        userId: user ? user.id : null,
        username: user ? user.username : "",
        action: "create",
        changesSummary: `Creato: EUR ${euroItFromCents(amountCents)} - ${resolvedPriceItemLabel || "personalizzato"}`,
        oldData: null,
        newData: payload,
      });

      if (autoRenewEnabled && renewalPreview.applicable && renewalPreview.renewal) {
        await applyRenewalForPayment({
          clientId: payload.clientId,
          paymentId,
          paymentDate: payload.date,
          months: renewalMonths,
          gapPolicy: gapPolicy || renewalPreview.renewal.gapPolicy,
          source: "payment_create",
          user,
          note: `Pagamento #${paymentId} (${resolvedPriceItemLabel || payload.priceItemKey || "custom"})`,
        });
      }

      await syncClientFromPayments(payload.clientId);

      void pushNowAdmin({
        title: "Studio Demo",
        body: `Pagamento registrato: ${euroItFromCents(amountCents)} EUR - ${serviceLabel(payload.service)} - ${instructorLabel(payload.instructor)}`,
        url: `/payments?month=${encodeURIComponent(month)}`,
        tag: `cmc-pay-${paymentId}`,
      });

      if (req.flash) req.flash("success", "Pagamento registrato.");
      return res.redirect(`/payments?month=${encodeURIComponent(month)}`);
    }

    if (idemResult.status === "reused") {
      await syncClientFromPayments(payload.clientId);
      if (req.flash) req.flash("success", "Pagamento gia' registrato.");
      return res.redirect(`/payments?month=${encodeURIComponent(month)}`);
    }

    return renderError("Errore inatteso durante il salvataggio.");
  }),
);

// ===================== EDIT =====================

router.get(
  "/payments/:id/edit",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const payment = await getPaymentById(id);

    if (!payment) {
      if (req.flash) req.flash("error", "Pagamento non trovato.");
      return res.redirect("/payments");
    }

    const clients = await getClientsList({ sort: "name_asc" });
    const auditLog = await getPaymentAuditLog(id);
    const existingRenewal = await getClientRenewalByPaymentId(id);

    const form = {
      clientId: payment.clientId != null ? String(payment.clientId) : "",
      date: payment.date,
      competenceMonth: payment.competenceMonth,
      amount: fromCents(payment.amountCents).replace(".", ","),
      method: payment.method || "cash",
      service: payment.service || "matwork",
      instructor: payment.instructor || "aurora",
      notes: payment.notes || "",
      priceItemKey: payment.priceItemKey || "",
      customAmount: payment.priceItemKey === "custom" || !payment.priceItemKey,
      gapPolicy: "",
      applyRenewal: existingRenewal ? false : true,
    };

    res.render("payments/edit", {
      title: "Modifica pagamento",
      today: todayISO(),
      payment,
      clients,
      selectedClientId: payment.clientId,
      error: null,
      form,
      serviceLabel,
      instructorLabel,
      priceList: getPriceList(),
      fromCents,
      auditLog,
      renewalsV2Enabled: renewalsV2Enabled(),
      gapPolicyValues: GAP_POLICY_VALUES,
      existingRenewal,
    });
  }),
);

router.put(
  "/payments/:id",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const oldPayment = await getPaymentById(id);

    if (!oldPayment) {
      if (req.flash) req.flash("error", "Pagamento non trovato.");
      return res.redirect("/payments");
    }

    const clientId = Number(req.body.clientId);
    const date = String(req.body.date || "").trim();
    const rawCompetenceMonth = String(req.body.competenceMonth ?? oldPayment.competenceMonth ?? "").trim();
    const competenceMonth = normalizePaymentMonth(rawCompetenceMonth);
    const amount = String(req.body.amount || "").trim();
    const methodInput = String(req.body.method || "cash").trim();
    const serviceInput = String(req.body.service || "").trim();
    const instructorInput = String(req.body.instructor || "").trim();
    const notes = String(req.body.notes || "").trim();
    const priceItemKey = String(req.body.priceItemKey || "").trim();
    const customAmount = req.body.customAmount === "1";
    const gapPolicy = safeGapPolicy(req.body.gapPolicy);
    const applyRenewal = safeApplyRenewal(req.body.applyRenewal);

    const form = {
      clientId: req.body.clientId ? String(req.body.clientId) : "",
      promotionInstallmentId: String(req.body.promotionInstallmentId || ""),
      date,
      competenceMonth: rawCompetenceMonth,
      amount,
      method: methodInput,
      service: serviceInput,
      instructor: instructorInput,
      notes,
      priceItemKey,
      customAmount,
      gapPolicy,
      applyRenewal,
    };

    async function renderError(error) {
      const clients = await getClientsList({ sort: "name_asc" });
      const auditLog = await getPaymentAuditLog(id);
      const existingRenewal = await getClientRenewalByPaymentId(id);
      return res.render("payments/edit", {
        title: "Modifica pagamento",
        today: todayISO(),
        payment: oldPayment,
        clients,
        selectedClientId: clientId,
        error,
        form,
        serviceLabel,
        instructorLabel,
        priceList: getPriceList(),
        fromCents,
        auditLog,
        renewalsV2Enabled: renewalsV2Enabled(),
        gapPolicyValues: GAP_POLICY_VALUES,
        existingRenewal,
      });
    }

    const client = await getFullClientById(clientId);
    if (!client) {
      return renderError("Seleziona un cliente valido.");
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return renderError("Data non valida.");
    }
    if (rawCompetenceMonth && !competenceMonth) {
      return renderError("Mese di competenza non valido.");
    }

    const method = safeEnum(methodInput, PAYMENT_METHOD_VALUES, "");
    if (!method) {
      return renderError("Metodo di pagamento non valido.");
    }

    if (serviceInput && !PAYMENT_SERVICE_VALUES.includes(serviceInput)) {
      return renderError("Servizio non valido.");
    }

    if (instructorInput && !PAYMENT_INSTRUCTOR_VALUES.includes(instructorInput)) {
      return renderError("Insegnante non valido.");
    }

    let resolvedPriceItemKey = null;
    let resolvedPriceItemLabel = null;
    let amountCents;

    if (customAmount || !priceItemKey) {
      amountCents = toCents(amount);
      if (!Number.isFinite(amountCents) || amountCents < 0) {
        return renderError("Importo non valido.");
      }
      if (amountCents > 100000) {
        return renderError("Importo troppo elevato (max 1.000,00 EUR).");
      }
      resolvedPriceItemKey = "custom";
      resolvedPriceItemLabel = notes || "Importo personalizzato";
    } else {
      if (!isValidKey(priceItemKey)) {
        return renderError("Voce listino non valida.");
      }
      const priceItem = findByKey(priceItemKey);
      if (!priceItem) {
        return renderError("Voce listino non trovata.");
      }
      amountCents = priceItem.amountCents;
      resolvedPriceItemKey = priceItemKey;
      resolvedPriceItemLabel = priceItem.label;
    }

    if (!Number.isFinite(amountCents) || amountCents < 0) {
      return renderError("Importo non valido.");
    }

    const autoRenewEnabled = renewalsV2Enabled();
    const renewalMonths = getRenewalMonthsByKey(resolvedPriceItemKey);
    const existingRenewal = await getClientRenewalByPaymentId(id);
    const canAutoRenewOnUpdate = !existingRenewal;
    const renewalPreview = previewRenewalForClient({
      client,
      paymentDate: date,
      competenceMonth,
      priceItemKey: resolvedPriceItemKey,
      gapPolicy,
      applyRenewal: applyRenewal && canAutoRenewOnUpdate,
    });
    const requiresGapPolicy = autoRenewEnabled && canAutoRenewOnUpdate &&
      renewalPreview.applicable && renewalPreview.requiresGapPolicy;

    const resolvedService = safeEnum(
      serviceInput || String(client.service || ""),
      PAYMENT_SERVICE_VALUES,
      "matwork",
    );
    let resolvedInstructor = safeEnum(
      instructorInput || String(client.instructor || ""),
      PAYMENT_INSTRUCTOR_VALUES,
      "aurora",
    );
    if (resolvedService === "counseling") {
      resolvedInstructor = "aurora";
    }

    const changes = [];
    if (oldPayment.amountCents !== amountCents) {
      changes.push(
        `importo EUR ${euroItFromCents(oldPayment.amountCents)} -> EUR ${euroItFromCents(amountCents)}`,
      );
    }
    if (oldPayment.date !== date) {
      changes.push(`data ${oldPayment.date} -> ${date}`);
    }
    const oldMonth = paymentMonth(oldPayment);
    const newMonth = paymentMonth({ date, competenceMonth });
    if (oldMonth !== newMonth) {
      changes.push(`mese di competenza ${oldMonth} -> ${newMonth}`);
    }
    if (oldPayment.method !== method) {
      changes.push(`metodo ${oldPayment.method} -> ${method}`);
    }
    if (oldPayment.clientId !== clientId) {
      changes.push(`cliente #${oldPayment.clientId} -> #${clientId}`);
    }
    if ((oldPayment.notes || "") !== notes) {
      changes.push("note aggiornate");
    }
    if ((oldPayment.priceItemKey || "") !== (resolvedPriceItemKey || "")) {
      changes.push(
        `voce ${oldPayment.priceItemLabel || "-"} -> ${resolvedPriceItemLabel || "-"}`,
      );
    }

    const nextPayload = {
      clientId,
      date,
      competenceMonth,
      amountCents,
      method,
      service: resolvedService,
      instructor: resolvedInstructor,
      notes,
      priceItemKey: resolvedPriceItemKey,
      priceItemLabel: resolvedPriceItemLabel,
    };

    const user = getSessionUser(req);
    let updated;
    try {
      updated = await updatePayment(id, nextPayload, { userId: user?.id, username: user?.username },
        { autoPromotion: req.body.ordinaryPayment !== "1", requiresGapPolicy });
    } catch (error) {
      if (error.status === 422) return renderError(error.message);
      throw error;
    }
    if (!updated) {
      return renderError("Errore durante il salvataggio.");
    }

    const promotion = await promotions.findPaymentPromotion(id);
    if (changes.length) {
      await insertPaymentAudit({
        paymentId: id,
        userId: user ? user.id : null,
        username: user ? user.username : "",
        action: "update",
        changesSummary: changes.join(" - "),
        oldData: oldPayment,
        newData: nextPayload,
      });
    }

    if (
      !promotion && autoRenewEnabled &&
      canAutoRenewOnUpdate &&
      renewalPreview.applicable &&
      renewalPreview.renewal
    ) {
      await applyRenewalForPayment({
        clientId: nextPayload.clientId,
        paymentId: id,
        paymentDate: nextPayload.date,
        months: renewalMonths,
        gapPolicy: gapPolicy || renewalPreview.renewal.gapPolicy,
        source: "payment_update",
        user,
        note: `Aggiornamento pagamento #${id}`,
      });
    }

    await syncClientsFromPayments([oldPayment.clientId, nextPayload.clientId]);

    const month = promotion?.months[0] || paymentMonth(nextPayload);

    void pushNowAdmin({
      title: "Studio Demo",
      body: `Pagamento modificato: ${euroItFromCents(amountCents)} EUR${changes.length ? " - " + changes[0] : ""}`,
      url: `/payments?month=${encodeURIComponent(month)}`,
      tag: `cmc-pay-edit-${id}`,
    });

    if (req.flash) req.flash("success", "Pagamento aggiornato.");
    res.redirect(`/payments?month=${encodeURIComponent(month)}`);
  }),
);

// ===================== DELETE =====================

router.delete(
  "/payments/:id",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const sort = safePaymentsSort(req.query.sort);
    const method = safePaymentsMethod(req.query.method);
    const pageInput = Number.parseInt(String(req.query.page || "1"), 10);
    const page = Number.isFinite(pageInput) && pageInput > 1 ? pageInput : 1;

    const deleted = await deletePaymentById(id, { userId: req.session?.user?.id, username: req.session?.user?.username });
    const month = paymentMonth(deleted) || normMonth(req.query.month);

    if (deleted) {
      const user = getSessionUser(req);
      await insertPaymentAudit({
        paymentId: id,
        userId: user ? user.id : null,
        username: user ? user.username : "",
        action: "delete",
        changesSummary: `Eliminato: EUR ${euroItFromCents(deleted.amountCents)}`,
        oldData: deleted,
        newData: null,
      });
      await syncClientFromPayments(deleted.clientId);
    }

    void pushNowAdmin({
      title: "Studio Demo",
      body: "Pagamento eliminato.",
      url: buildPaymentsIndexUrl({ month, sort, method, page }),
      tag: "cmc-pay-deleted",
      renotify: false,
    });

    if (req.flash) req.flash("success", "Pagamento eliminato.");
    res.redirect(buildPaymentsIndexUrl({ month, sort, method, page }));
  }),
);

module.exports = router;
