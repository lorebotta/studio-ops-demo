const crypto = require("crypto");
const dayjs = require("dayjs");
const { normalizePaymentMonth, paymentMonth } = require("./paymentCompetence");

const {
  exec,
  getFullClientById,
  findClientById,
  getReceiptUploadActivityByClientIds,
  getPaymentReceiptById,
  getReceiptLinkedPayments,
  updatePaymentReceiptFields,
  insertPayment,
  linkPaymentToReceipt,
  findPaymentByIdempotencyToken,
  getPaymentById,
  updatePayment,
  applyPaymentRenewal,
  promotions,
} = require("./store");
const {
  receiptCompetenceBucket,
  findReceiptCoverageForTransferPayments,
} = require("./receiptCoverage");
const { extractBankTransferEvidence } = require("./bankTransferExtraction");
const {
  getExpectedBeneficiaryConfig,
  normalizeBankTransferAiJson,
  uniqueStrings,
  validateBankTransferAnalysis,
} = require("./bankTransferAi");
const { parseAmountToken } = require("./bankTransferParser");
const { findByKey, getPriceList } = require("./priceList");
const { resolveExpectedPriceItem } = require("./paymentPricing");
const { isSelectableInstructor } = require("./instructors");
const {
  getRenewalMonths,
  isMonthlyAutoRenewEligible,
} = require("./renewals");
const { todayISO } = require("./helpers");
const { isPaymentExemptClientId } = require("./paymentExemptions");
const { monthlyPaymentExpectation } = require("./monthlyPaymentExpectation");
const { romeDateTime, validDate } = require("./promotionTerms");

const BOARD_SORT_VALUES = ["name_asc", "name_desc", "upload_desc", "upload_asc"];
const BOARD_STATUS_VALUES = [
  "all",
  "uploaded",
  "missing",
  "receipt_missing",
  "excluded",
];
const UPLOADED_REVIEW_FILTER_VALUES = ["all", "verified", "to_review", "replaced"];
const REVIEW_STATUS_VALUES = ["pending_review", "auto_paid", "verified", "parse_failed", "rejected"];
const AI_ANALYSIS_STATUS_VALUES = ["pending", "done", "error", "fallback"];
const AMOUNT_CONFIDENCE_MIN = 0.8;
const DATE_CONFIDENCE_MIN = 0.72;
const OVERALL_CONFIDENCE_MIN = 0.72;
const RECEIPT_AUTO_RENEWAL_FALLBACK_MONTHS = 1;

function normalizeMonth(value) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  return dayjs().format("YYYY-MM");
}

function normalizeSort(value) {
  const raw = String(value || "").trim();
  if (BOARD_SORT_VALUES.includes(raw)) return raw;
  return "name_asc";
}

function normalizeBoardStatus(value) {
  const raw = String(value || "").trim();
  if (BOARD_STATUS_VALUES.includes(raw)) return raw;
  return "all";
}

function normalizeUploadedReviewFilter(value) {
  const raw = String(value || "").trim();
  if (UPLOADED_REVIEW_FILTER_VALUES.includes(raw)) return raw;
  return "all";
}

function euroFromCents(cents) {
  const n = Number(cents || 0) / 100;
  return n.toFixed(2).replace(".", ",");
}

function samePaymentPayload(payment, nextFields) {
  if (!payment || !nextFields) return false;
  return (
    Number(payment.clientId || 0) === Number(nextFields.clientId || 0) &&
    String(payment.date || "") === String(nextFields.date || "") &&
    payment.competenceMonth === nextFields.competenceMonth &&
    Number(payment.amountCents || 0) === Number(nextFields.amountCents || 0) &&
    String(payment.method || "") === String(nextFields.method || "") &&
    String(payment.service || "") === String(nextFields.service || "") &&
    String(payment.instructor || "") === String(nextFields.instructor || "") &&
    String(payment.notes || "") === String(nextFields.notes || "") &&
    String(payment.priceItemKey || "") === String(nextFields.priceItemKey || "") &&
    String(payment.priceItemLabel || "") === String(nextFields.priceItemLabel || "")
  );
}

function listAllPriceItemsFlat() {
  const groups = Array.isArray(getPriceList()) ? getPriceList() : [];
  const out = [];
  for (const group of groups) {
    if (!group || !Array.isArray(group.items)) continue;
    for (const item of group.items) {
      if (!item || !item.key) continue;
      out.push({
        key: String(item.key),
        label: String(item.label || item.key),
        amountCents: Number(item.amountCents || 0),
        renewalMonths: Number(item.renewalMonths || 0),
        serviceProfile:
          item.serviceProfile && typeof item.serviceProfile === "object"
            ? item.serviceProfile
            : null,
      });
    }
  }
  return out;
}

const PRICE_ITEMS_FLAT = listAllPriceItemsFlat();

function scorePriceItemCandidate({ item, expectedItem, client }) {
  let score = 0;
  if (expectedItem && expectedItem.key && String(item.key) === String(expectedItem.key)) {
    score += 120;
  }

  const planKind = String(client && client.planKind ? client.planKind : "");
  if (planKind === "monthly" && Number(item.renewalMonths || 0) > 0) score += 18;
  if (planKind === "package" && Number(item.renewalMonths || 0) <= 0) score += 8;

  const service = String(client && client.service ? client.service : "");
  const profile =
    item && item.serviceProfile && typeof item.serviceProfile === "object"
      ? item.serviceProfile
      : null;

  if (service === "prepost" && profile && profile.group === "prepost") score += 14;
  if (service === "matwork" && profile && profile.pilatesSubtype === "matwork") score += 14;
  if (service === "reformer" && profile && profile.pilatesSubtype === "reformer") score += 14;
  if (service === "counseling" && String(item.key).includes("counsel")) score += 12;

  const weeklyFrequency = Number(client && client.weeklyFrequency != null ? client.weeklyFrequency : 0);
  const profileFreq = Number(profile && profile.weeklyFrequency != null ? profile.weeklyFrequency : 0);
  if (weeklyFrequency > 0 && profileFreq > 0 && weeklyFrequency === profileFreq) score += 6;

  if (Number(item.renewalMonths || 0) > 0) score += 2;
  return score;
}

function resolvePriceItemByAmount({ client, payments, amountCents }) {
  const expectedItem = resolveExpectedPriceItem(client, payments);
  const target = Number(amountCents || 0);
  if (!Number.isFinite(target) || target <= 0) {
    return {
      expectedItem,
      chosenItem: null,
      matchedByAmount: false,
      ambiguous: false,
      candidateKeys: [],
    };
  }

  const candidates = PRICE_ITEMS_FLAT.filter(
    (item) => Number(item.amountCents || 0) === target,
  );
  if (!candidates.length) {
    return {
      expectedItem,
      chosenItem: null,
      matchedByAmount: false,
      ambiguous: false,
      candidateKeys: [],
    };
  }

  let best = null;
  let bestScore = -Infinity;
  for (const item of candidates) {
    const score = scorePriceItemCandidate({ item, expectedItem, client });
    if (score > bestScore) {
      best = item;
      bestScore = score;
    }
  }

  return {
    expectedItem,
    chosenItem: best,
    matchedByAmount: true,
    ambiguous: candidates.length > 1,
    candidateKeys: candidates.map((item) => String(item.key)),
  };
}

function normalizeAiAnalysisStatus(value) {
  const raw = String(value || "").trim();
  if (AI_ANALYSIS_STATUS_VALUES.includes(raw)) return raw;
  return "pending";
}

function buildReceiptPaymentIdempotencyKey(receipt) {
  const rid = Number(receipt && receipt.id ? receipt.id : 0);
  const digest = crypto
    .createHash("sha256")
    .update(
      [
        rid,
        String(receipt && receipt.mimeType ? receipt.mimeType : ""),
        String(receipt && receipt.fileBase64 ? receipt.fileBase64 : ""),
      ].join("|"),
    )
    .digest("hex")
    .slice(0, 20);
  return `receipt_ai_${rid}_${digest}`;
}

function choosePaymentDefaults(client, payments) {
  const history = Array.isArray(payments) ? payments : [];
  const latest = history.length ? history[0] : null;
  const service = latest && latest.service ? String(latest.service) : String(client && client.service ? client.service : "matwork");
  let instructor = latest && latest.instructor
    ? String(latest.instructor)
    : String(client && client.instructor ? client.instructor : "aurora");

  if (service === "counseling") instructor = "aurora";

  return {
    service: ["counseling", "matwork", "reformer", "prepost"].includes(service)
      ? service
      : "matwork",
    // Per i nuovi pagamenti si usa solo un'insegnante ancora allo studio.
    instructor: isSelectableInstructor(instructor)
      ? instructor
      : isSelectableInstructor(client && client.instructor)
        ? String(client.instructor)
        : "aurora",
  };
}

function normalizeReviewStatus(value) {
  const raw = String(value || "").trim();
  if (REVIEW_STATUS_VALUES.includes(raw)) return raw;
  return "pending_review";
}

function monthFromDate(dateIso, fallback) {
  const raw = String(dateIso || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.slice(0, 7);
  const f = String(fallback || "").trim();
  if (/^\d{4}-\d{2}$/.test(f)) return f;
  return dayjs().format("YYYY-MM");
}

function normalizeIsoDate(value, fallbackDate) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const fallback = String(fallbackDate || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(fallback)) return fallback;
  return dayjs().format("YYYY-MM-DD");
}

function resolvePromotionReceiptCandidate({ clientId, extraction, month, receivedAt, paymentId, ordinaryAmount, receiptReason }) {
  return promotions.matchPaymentPromotion({ clientId, amountCents: extraction?.amountCents, competenceMonth: month,
    date: extraction?.transferDate }, {
    receiptReason: receiptReason ?? normalizedJsonFromExtraction(extraction)?.reason?.text, receiptPreview: true,
    ordinaryAmount, receivedAt, paymentId,
  });
}

async function getCampaignReceiptCandidates(campaign) {
  const { rows } = await exec(`SELECT r.id, r.clientId, r.createdAt, r.competenceMonth, r.transferDate, r.aiExtractionJson,
    r.amountCentsExtracted, r.linkedPaymentId, r.reviewReason, r.extractionMetadata, c.fullName
    FROM payment_receipts r JOIN clients c ON c.id = r.clientId
    WHERE r.createdAt >= date(?, '-1 day') AND r.createdAt < date(?, '+1 day')
      AND r.transferDate IS NOT NULL AND r.amountCentsExtracted > 0
      AND NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = r.linkedPaymentId)
    ORDER BY r.createdAt DESC, r.id DESC`, [
    campaign.startsAt.slice(0, 10),
    campaign.endsAt.slice(0, 10),
  ]);
  const entries = await Promise.all(rows.map(async ({ aiExtractionJson, extractionMetadata, ...receipt }) => {
    const receivedAt = romeDateTime(new Date(receipt.createdAt)).slice(0, 16);
    if (receivedAt < campaign.startsAt || receivedAt > campaign.endsAt) return null;
    const extraction = {
      amountCents: receipt.amountCentsExtracted, transferDate: receipt.transferDate,
      ai: { extractionJson: aiExtractionJson }, metadata: parseJsonObjectOrNull(extractionMetadata),
    };
    const { line, mentionedCampaigns } = await resolvePromotionReceiptCandidate({
      clientId: receipt.clientId, month: receipt.competenceMonth, receivedAt: receipt.createdAt,
      paymentId: receipt.linkedPaymentId, extraction,
    });
    if (line?.campaignCode === campaign.code) {
      const normalized = applyExtractionOverridesToNormalizedJson(extraction, normalizedJsonFromExtraction(extraction));
      const validation = normalized && validateReceiptAgainstBank(
        normalized, line.amountCents, extraction.metadata?.duplicateEvidence,
      );
      const reviewReason = validation?.reasons.length
        ? buildManualReviewReasonFromExtraction(validation.reasons)
        : validation ? "Verifica l’abbinamento nella scheda del bonifico." : receipt.reviewReason;
      return { ...receipt, offerName: line.terms.name, reviewReason };
    }
    if (mentionedCampaigns.includes(campaign.code)) return { ...receipt, offerName: "Offerta da confermare" };
    return null;
  }));
  return entries.filter(Boolean);
}

async function getClientPaymentsHistory(clientId) {
  const result = await exec(
    `SELECT
       p.id, p.clientId, p.date, p.amountCents, p.method, p.service, p.instructor,
       p.notes, p.priceItemKey, p.priceItemLabel
     FROM payments p
     WHERE p.clientId = ?
       AND NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = p.id)
     ORDER BY p.date DESC, p.id DESC`,
    [Number(clientId)],
  );

  return result.rows.map((p) => ({
    id: Number(p.id),
    clientId: Number(p.clientId),
    date: String(p.date || ""),
    amountCents: Number(p.amountCents || 0),
    method: String(p.method || ""),
    service: String(p.service || ""),
    instructor: String(p.instructor || ""),
    notes: String(p.notes || ""),
    priceItemKey: p.priceItemKey ? String(p.priceItemKey) : null,
    priceItemLabel: p.priceItemLabel ? String(p.priceItemLabel) : null,
  }));
}

async function ensureReceiptLinkedPayment({
  receipt,
  client,
  amountCents,
  transferDate,
  competenceMonth,
  priceItemChoice,
  paymentDefaults,
  idempotencyToken,
  actor,
}) {
  const linked = await getReceiptLinkedPayments(Number(receipt && receipt.id));
  const linkedPayments =
    linked && Array.isArray(linked.payments) ? linked.payments : [];
  const uniqueLinkedPaymentIds = Array.from(
    new Set(
      linkedPayments
        .map((payment) => Number(payment && payment.id ? payment.id : 0))
        .filter((paymentId) => Number.isFinite(paymentId) && paymentId > 0),
    ),
  );

  if (uniqueLinkedPaymentIds.length > 1) {
    return {
      paymentId:
        receipt && receipt.linkedPaymentId != null
          ? Number(receipt.linkedPaymentId)
          : null,
      created: false,
      updated: false,
      requiresManualReview: true,
      reason: "multiple_linked_payments",
      linkedPaymentIds: uniqueLinkedPaymentIds,
    };
  }

  const chosenItem =
    priceItemChoice && priceItemChoice.chosenItem ? priceItemChoice.chosenItem : null;
  const priceItemKey = chosenItem ? String(chosenItem.key) : "custom";
  const priceItemLabel = chosenItem
    ? String(chosenItem.label || "Bonifico auto")
    : "Bonifico auto";
  const nextPaymentFields = {
    clientId: Number(client.id),
    date: String(transferDate),
    competenceMonth: normalizePaymentMonth(competenceMonth),
    amountCents: Number(amountCents),
    method: "transfer",
    service: paymentDefaults.service,
    instructor: paymentDefaults.instructor,
    notes: `Auto da ricevuta #${Number(receipt.id)} (${competenceMonth})`,
    priceItemKey,
    priceItemLabel,
  };

  const fallbackExistingId =
    receipt && receipt.linkedPaymentId != null
      ? Number(receipt.linkedPaymentId)
      : 0;
  const existingId =
    uniqueLinkedPaymentIds.length === 1
      ? Number(uniqueLinkedPaymentIds[0])
      : fallbackExistingId;

  if (existingId > 0) {
    const existingPayment = await getPaymentById(existingId);
    if (existingPayment) {
      const needsUpdate = !samePaymentPayload(existingPayment, nextPaymentFields);
      if (needsUpdate) {
        await updatePayment(existingPayment.id, nextPaymentFields, actor);
      }
      const payment = needsUpdate
        ? await getPaymentById(existingPayment.id)
        : existingPayment;
      return {
        paymentId: existingPayment.id,
        created: false,
        updated: needsUpdate,
        payment,
      };
    }
  }

  const idempotencyCandidates = [
    String(idempotencyToken || "").trim(),
    `receipt_auto_${Number(receipt.id)}`,
  ].filter(Boolean);

  for (const idem of idempotencyCandidates) {
    const already = await findPaymentByIdempotencyToken(idem);
    if (already && already.id != null) {
      const p = await getPaymentById(Number(already.id));
      if (p) return { paymentId: p.id, created: false, payment: p };
    }
  }

  const paymentId = await insertPayment({
    ...nextPaymentFields,
    idempotencyToken: idempotencyCandidates[0],
    createdAt: new Date().toISOString(),
  });

  const payment = await getPaymentById(Number(paymentId));
  return {
    paymentId: Number(paymentId),
    created: true,
    updated: false,
    payment,
  };
}

async function maybeApplyRenewal({
  client,
  paymentId,
  paymentDate,
  expectedItem,
  actor,
  source,
  note,
}) {
  const itemKey =
    expectedItem && expectedItem.key ? String(expectedItem.key).trim() : "";
  const item = itemKey ? findByKey(itemKey) : null;
  let months = getRenewalMonths(item);
  // Known trials and individual lessons never grant a monthly renewal.
  if (item && months <= 0) return { applied: false, reason: "non_renewable_item" };
  if (
    (!Number.isFinite(months) || months <= 0) &&
    String(client && client.planKind ? client.planKind : "") === "monthly"
  ) {
    months = RECEIPT_AUTO_RENEWAL_FALLBACK_MONTHS;
  }
  if (!Number.isFinite(months) || months <= 0) {
    return { applied: false, reason: "non_renewable_item" };
  }

  if (!isMonthlyAutoRenewEligible(client, months)) {
    return { applied: false, reason: "client_not_eligible" };
  }

  try {
    return await applyPaymentRenewal({
      clientId: Number(client.id), paymentId: Number(paymentId), months,
      autoGapPolicy: true, source: String(source || "receipt_auto"),
      userId: actor && actor.userId != null ? Number(actor.userId) : null,
      username: actor && actor.username ? String(actor.username) : "system",
      note: String(note || `Auto rinnovo da pagamento #${Number(paymentId)}`),
    });
  } catch (error) {
    if (error && error.code === "gap_policy_required") return { applied: false, reason: "gap_policy_required" };
    throw error;
  }
}

function reviewReasonForMismatch({ expectedItem, amountCents }) {
  if (!expectedItem || !Number.isFinite(expectedItem.amountCents)) return "";
  if (Number(expectedItem.amountCents) === Number(amountCents)) return "";
  return `Importo estratto € ${euroFromCents(amountCents)} diverso da quota attesa € ${euroFromCents(expectedItem.amountCents)} (${expectedItem.label}).`;
}

function buildLowConfidenceReason({ amountConfidence, dateConfidence, overallConfidence }) {
  return `Confidenza estrazione bassa (importo ${Math.round(amountConfidence * 100)}%, data ${Math.round(dateConfidence * 100)}%, totale ${Math.round(overallConfidence * 100)}%): verifica manuale richiesta.`;
}

function manualReviewReasonsForExtraction(extraction, { forceManual } = {}) {
  if (forceManual || !extraction || typeof extraction !== "object") return [];
  const metadata =
    extraction.metadata && typeof extraction.metadata === "object"
      ? extraction.metadata
      : {};
  const validation =
    metadata.validation && typeof metadata.validation === "object"
      ? metadata.validation
      : null;
  const metadataReasons = Array.isArray(metadata.manualReviewReasons)
    ? metadata.manualReviewReasons
    : [];
  const validationReasons =
    validation && Array.isArray(validation.reasons) ? validation.reasons : [];
  if (validation && String(validation.outcome || "") !== "approved") {
    return uniqueStrings([...metadataReasons, ...validationReasons]);
  }
  if (metadata.requiresManualReview) return uniqueStrings(metadataReasons);
  return [];
}

function manualReviewReasonLabel(reason) {
  return (
    {
      payment_status_missing: "stato pagamento non leggibile",
      payment_status_not_final: "stato pagamento non definitivo",
      payment_status_ambiguous: "stato pagamento ambiguo",
      payment_status_not_executed:
        "stato pagamento non eseguito",
      payment_status_not_executed_or_ambiguous:
        "stato pagamento non eseguito o ambiguo",
      beneficiary_config_missing: "configura il nome e l’IBAN attesi del beneficiario",
      beneficiary_missing: "beneficiario non leggibile",
      beneficiary_iban_missing: "IBAN beneficiario non leggibile",
      beneficiary_iban_mismatch: "IBAN beneficiario diverso da quello atteso",
      beneficiary_name_mismatch: "nome beneficiario diverso da quello atteso",
      beneficiary_name_missing: "nome beneficiario non leggibile",
      amount_missing: "importo non leggibile",
      amount_conflict: "importo ambiguo",
      amount_mismatch: "importo diverso da quello atteso",
      date_missing: "data bonifico non leggibile",
      transfer_date_missing: "data bonifico non leggibile",
      transfer_date_invalid: "data bonifico non valida",
      transfer_date_future: "data bonifico futura",
      transaction_ref_missing: "CRO, TRN o identificativo operazione non leggibile",
      confidence_overall_low: "confidenza complessiva bassa",
      confidence_amount_low: "confidenza importo bassa",
      confidence_beneficiary_iban_low: "confidenza IBAN beneficiario bassa",
      model_requires_manual_review: "il modello richiede revisione manuale",
      duplicate_candidate: "possibile duplicato",
      document_type_invalid: "tipo documento non valido",
      not_bank_transfer_receipt: "documento non riconosciuto come ricevuta di bonifico",
      currency_not_eur: "valuta diversa da EUR",
      technical_analysis_error: "errore tecnico durante analisi automatica",
    }[String(reason || "")] || String(reason || "verifica manuale richiesta")
  );
}

function buildManualReviewReasonFromExtraction(reasons) {
  const labels = uniqueStrings(reasons).map(manualReviewReasonLabel).filter(Boolean);
  const detail = labels.slice(0, 4).join("; ");
  return `Analisi completata ma non confermabile automaticamente: ${detail || "verifica manuale richiesta"}.`;
}

function logAiFailureDiagnostics({
  receipt,
  extraction,
  reviewStatus,
  reviewReason,
  aiAnalysisStatus,
  aiConfidence,
}) {
  const extractionAi =
    extraction && extraction.ai && typeof extraction.ai === "object" ? extraction.ai : {};
  const stepList =
    extraction &&
    extraction.metadata &&
    Array.isArray(extraction.metadata.steps)
      ? extraction.metadata.steps
      : [];
  const amountRaw = extraction ? extraction.amountCents : null;

  const payload = {
    timestamp: new Date().toISOString(),
    receipt: {
      id: Number(receipt && receipt.id),
      clientId: Number(receipt && receipt.clientId),
      filename: String((receipt && receipt.filename) || ""),
      mimeType: String((receipt && receipt.mimeType) || ""),
      createdAt: String((receipt && receipt.createdAt) || ""),
    },
    result: {
      reviewStatus: String(reviewStatus || ""),
      reviewReason: String(reviewReason || ""),
      aiAnalysisStatus: String(aiAnalysisStatus || ""),
      aiConfidence:
        aiConfidence == null || !Number.isFinite(Number(aiConfidence))
          ? null
          : Number(aiConfidence),
    },
    extraction: {
      method: String((extraction && extraction.method) || ""),
      amountCents:
        amountRaw == null || !Number.isFinite(Number(amountRaw))
          ? null
          : Number(amountRaw),
      transferDate: String((extraction && extraction.transferDate) || ""),
      confidence: {
        amount: Number((extraction && extraction.amountConfidence) || 0),
        date: Number((extraction && extraction.dateConfidence) || 0),
        overall: Number((extraction && extraction.overallConfidence) || 0),
      },
      error: String((extraction && extraction.error) || ""),
      steps: stepList,
    },
    ai: {
      provider: String(extractionAi.provider || ""),
      model: String(extractionAi.model || ""),
      analyzedAt: String(extractionAi.analyzedAt || ""),
      httpStatus:
        extractionAi.httpStatus == null || !Number.isFinite(Number(extractionAi.httpStatus))
          ? null
          : Number(extractionAi.httpStatus),
      requestId: String(extractionAi.requestId || ""),
      timeout: !!extractionAi.timeout,
      error: String(extractionAi.error || ""),
    },
  };

  console.error("[bank-transfer-ai] Diagnostica errore analisi ricevuta");
  console.error(JSON.stringify(payload, null, 2));
}

function parseJsonObjectOrNull(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  const raw = String(value || "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch (_) {
    return null;
  }
}

function normalizedJsonFromExtraction(extraction) {
  if (!extraction || typeof extraction !== "object") return null;
  const ai =
    extraction.ai && typeof extraction.ai === "object" ? extraction.ai : {};
  const metadata =
    extraction.metadata && typeof extraction.metadata === "object"
      ? extraction.metadata
      : {};
  const candidate =
    parseJsonObjectOrNull(ai.extractionJson) ||
    parseJsonObjectOrNull(metadata.normalizedJson) ||
    parseJsonObjectOrNull(metadata.rawModelJson);
  return candidate ? normalizeBankTransferAiJson(candidate) : null;
}

function applyExtractionOverridesToNormalizedJson(extraction, normalizedJson) {
  const base = normalizedJson ? normalizeBankTransferAiJson(normalizedJson) : null;
  if (!base) return null;
  const amountCents = Number(extraction && extraction.amountCents);
  if (Number.isFinite(amountCents) && amountCents > 0) {
    base.amount = {
      ...(base.amount || {}),
      value: Number((amountCents / 100).toFixed(2)),
      currency: (base.amount && base.amount.currency) || "EUR",
    };
  }
  const transferDate = String((extraction && extraction.transferDate) || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(transferDate)) {
    base.dates = {
      ...(base.dates || {}),
      execution_date:
        (base.dates && base.dates.execution_date) || transferDate,
    };
  }
  return base;
}

function normalizedTextForDuplicate(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactIban(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .trim();
}

function duplicatePartyKey(entity) {
  const obj = entity && typeof entity === "object" ? entity : {};
  const iban = compactIban(obj.iban);
  if (iban) return `iban:${iban}`;
  const name = normalizedTextForDuplicate(obj.name);
  return name ? `name:${name}` : "";
}

function transactionRefsFromNormalized(normalizedJson) {
  const refs =
    normalizedJson &&
    normalizedJson.transaction_refs &&
    typeof normalizedJson.transaction_refs === "object"
      ? normalizedJson.transaction_refs
      : {};
  return uniqueStrings([refs.cro, refs.trn, refs.operation_id]).filter(
    (ref) => String(ref || "").length >= 4,
  );
}

async function getReceiptPromotionEvidence(receipt, extraction) {
  const normalized = normalizedJsonFromExtraction(extraction);
  const current = { receivedAt: receipt.createdAt, receiptReason: normalized?.reason?.text };
  if (!receipt.replacementCount || !normalized) return current;

  const refs = new Set(transactionRefsFromNormalized(normalized).map(compactIban).filter(ref => ref.length >= 8));
  if (!refs.size) return current;
  const { rows } = await exec(`SELECT createdAt, extractionJson FROM receipt_shared_submissions
    WHERE receiptId = ? AND matchedClientId = ? AND createdAt < ? AND status = 'matched'
    ORDER BY createdAt, id`, [receipt.id, receipt.clientId, receipt.createdAt]);
  for (const row of rows) {
    const previous = parseJsonObjectOrNull(row.extractionJson);
    if (previous?.amountCents !== extraction.amountCents) continue;
    const evidence = normalizedJsonFromExtraction(previous);
    if (transactionRefsFromNormalized(evidence).some(ref => refs.has(compactIban(ref)))) {
      return { receivedAt: row.createdAt, receiptReason: current.receiptReason || evidence.reason?.text };
    }
  }
  return current;
}

// Reserve all aliases in one SQLite write. Two receipts can pass the historical
// duplicate check simultaneously, but only one can own a given bank reference.
async function reserveTransactionRefs(receiptId, normalized) {
  const refs = [...new Set(transactionRefsFromNormalized(normalized).map(ref => compactIban(ref)).filter(Boolean))];
  if (!refs.length) return false;
  const encoded = JSON.stringify(refs);
  const rows = await exec(
    `INSERT INTO receipt_transfer_refs(reference, receiptId)
     SELECT value, ? FROM json_each(?) WHERE NOT EXISTS (
       SELECT 1 FROM receipt_transfer_refs WHERE reference IN (SELECT value FROM json_each(?)) AND receiptId != ?
     ) ON CONFLICT(reference) DO UPDATE SET receiptId = excluded.receiptId RETURNING reference`,
    [receiptId, encoded, encoded, receiptId]);
  return rows.rows.length === refs.length;
}

async function findDuplicateEvidenceForExtraction({ receiptId, extraction, normalizedJson }) {
  const id = Number(receiptId);
  const duplicates = [];
  const seen = new Set();
  const add = (dup) => {
    if (!dup || !dup.type) return;
    const key = [
      dup.type,
      dup.receiptId || "",
      dup.paymentId || "",
      dup.reference || "",
      dup.reason || "",
    ].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    duplicates.push(dup);
  };

  const refs = transactionRefsFromNormalized(normalizedJson);
  for (const ref of refs.slice(0, 3)) {
    const safeRef = String(ref).replace(/[%_]/g, "");
    if (safeRef.length < 4) continue;
    const like = `%${safeRef}%`;
    const rows = (
      await exec(
        `SELECT id, clientId, linkedPaymentId, filename, createdAt
         FROM payment_receipts
         WHERE id != ?
           AND (
             aiExtractionJson LIKE ?
             OR extractionMetadata LIKE ?
             OR extractionRawText LIKE ?
           )
         ORDER BY id DESC
         LIMIT 8`,
        [id, like, like, like],
      )
    ).rows;
    for (const row of rows) {
      add({
        type: "same_transaction_ref",
        severity: "high",
        reason: "stesso CRO/TRN/identificativo operazione",
        reference: ref,
        receiptId: Number(row.id),
        paymentId: row.linkedPaymentId == null ? null : Number(row.linkedPaymentId),
        clientId: row.clientId == null ? null : Number(row.clientId),
        filename: String(row.filename || ""),
      });
    }
  }

  const amountCents = Number(extraction && extraction.amountCents);
  const transferDate = String((extraction && extraction.transferDate) || "").trim();
  if (Number.isFinite(amountCents) && amountCents > 0 && /^\d{4}-\d{2}-\d{2}$/.test(transferDate)) {
    const payerKey = duplicatePartyKey(normalizedJson && normalizedJson.payer);
    const beneficiaryKey = duplicatePartyKey(normalizedJson && normalizedJson.beneficiary);
    const rows = (
      await exec(
        `SELECT id, clientId, linkedPaymentId, filename, createdAt, aiExtractionJson
         FROM payment_receipts
         WHERE id != ?
           AND amountCentsExtracted = ?
           AND transferDate = ?
         ORDER BY id DESC
         LIMIT 20`,
        [id, amountCents, transferDate],
      )
    ).rows;
    for (const row of rows) {
      const otherJson = normalizeBankTransferAiJson(
        parseJsonObjectOrNull(row.aiExtractionJson) || {},
      );
      const otherPayerKey = duplicatePartyKey(otherJson.payer);
      const otherBeneficiaryKey = duplicatePartyKey(otherJson.beneficiary);
      const strongPartyMatch =
        payerKey &&
        beneficiaryKey &&
        otherPayerKey &&
        otherBeneficiaryKey &&
        payerKey === otherPayerKey &&
        beneficiaryKey === otherBeneficiaryKey;
      if (!strongPartyMatch) continue;
      add({
        type: "same_amount_date_parties",
        severity: "high",
        reason: "stesso importo, data, pagatore e beneficiario",
        receiptId: Number(row.id),
        paymentId: row.linkedPaymentId == null ? null : Number(row.linkedPaymentId),
        clientId: row.clientId == null ? null : Number(row.clientId),
        filename: String(row.filename || ""),
      });
    }
  }

  return duplicates;
}

function validateReceiptAgainstBank(normalizedJson, expectedAmountCents, duplicateEvidence) {
  const expectedBeneficiary = getExpectedBeneficiaryConfig();
  return validateBankTransferAnalysis({
    normalizedJson,
    expectedBeneficiaryIban: expectedBeneficiary.iban,
    expectedBeneficiaryName: expectedBeneficiary.name,
    expectedAmountCents,
    duplicateEvidence,
    today: romeDateTime().slice(0, 10),
  });
}

function mergeValidationIntoExtraction(extraction, validation, normalizedJson, duplicateEvidence) {
  const base = extraction && typeof extraction === "object" ? extraction : {};
  const metadata =
    base.metadata && typeof base.metadata === "object" ? base.metadata : {};
  const ai = base.ai && typeof base.ai === "object" ? base.ai : {};
  const effectiveJson = normalizedJson
    ? {
        ...normalizedJson,
        warnings: validation && Array.isArray(validation.warnings)
          ? validation.warnings
          : normalizedJson.warnings || [],
      }
    : ai.extractionJson || null;
  return {
    ...base,
    metadata: {
      ...metadata,
      normalizedJson: effectiveJson,
      warnings:
        validation && Array.isArray(validation.warnings)
          ? validation.warnings
          : metadata.warnings || [],
      manualReviewReasons:
        validation && Array.isArray(validation.reasons)
          ? validation.reasons
          : metadata.manualReviewReasons || [],
      requiresManualReview: validation
        ? !!validation.requiresManualReview
        : !!metadata.requiresManualReview,
      duplicateEvidence: Array.isArray(duplicateEvidence) ? duplicateEvidence : [],
      validation: validation || metadata.validation || null,
    },
    ai: {
      ...ai,
      extractionJson: effectiveJson,
      confidence:
        effectiveJson &&
        effectiveJson.confidence &&
        Number.isFinite(Number(effectiveJson.confidence.overall))
          ? Number(effectiveJson.confidence.overall)
          : ai.confidence,
    },
  };
}

async function processReceiptAutomation({
  receiptId,
  actor,
  manualOverride,
  preferStoredManual,
  extractionOverride,
}) {
  const receipt = await getPaymentReceiptById(Number(receiptId), { includeFile: true });
  if (!receipt) {
    return { ok: false, error: "ricevuta_non_trovata" };
  }

  const client = await getFullClientById(Number(receipt.clientId));
  if (!client) {
    return { ok: false, error: "cliente_non_trovato" };
  }

  const createdAt = normalizeIsoDate(receipt.createdAt, dayjs().format("YYYY-MM-DD"));

  let extraction = null;
  const forceManual = manualOverride && typeof manualOverride === "object";
  const hasExtractionOverride =
    !forceManual &&
    extractionOverride &&
    typeof extractionOverride === "object";
  const analysisStartedAt = new Date().toISOString();

  if (!forceManual) {
    await updatePaymentReceiptFields(Number(receipt.id), {
      aiAnalysisStatus: "pending",
      aiAnalysisAt: analysisStartedAt,
      aiError: "",
    });
  }

  if (forceManual) {
    const manualAmount = Number(manualOverride.amountCents);
    const manualDate = normalizeIsoDate(manualOverride.transferDate, createdAt);
    extraction = {
      method: "manual_override",
      amountCents: Number.isFinite(manualAmount) && manualAmount > 0 ? manualAmount : null,
      transferDate: manualDate,
      competenceMonth: monthFromDate(manualDate, receipt.competenceMonth || createdAt.slice(0, 7)),
      amountConfidence: 0.99,
      dateConfidence: 0.99,
      overallConfidence: 0.99,
      rawText: receipt.extractionRawText || "",
      error: "",
      metadata: {
        source: "manual_override",
      },
      ai: {
        status: normalizeAiAnalysisStatus(receipt.aiAnalysisStatus || "done"),
        analyzedAt: receipt.aiAnalysisAt || analysisStartedAt,
        confidence:
          receipt.aiConfidence == null ? 0.99 : Number(receipt.aiConfidence || 0.99),
        extractionJson: receipt.aiExtractionJson || null,
        error: receipt.aiError || "",
      },
    };
  } else if (hasExtractionOverride) {
    extraction = extractionOverride;
  } else {
    extraction = await extractBankTransferEvidence({
      mimeType: receipt.mimeType,
      filename: receipt.filename,
      fileBuffer: Buffer.from(String(receipt.fileBase64 || ""), "base64"),
    });

    if (preferStoredManual && (receipt.manualAmountCents || receipt.manualTransferDate)) {
      const manualDate = normalizeIsoDate(receipt.manualTransferDate, extraction.transferDate || createdAt);
      const manualAmount = receipt.manualAmountCents != null
        ? Number(receipt.manualAmountCents)
        : extraction.amountCents;
      extraction = {
        ...extraction,
        method: "manual_override",
        amountCents: Number.isFinite(manualAmount) && manualAmount > 0 ? manualAmount : extraction.amountCents,
        transferDate: manualDate,
        competenceMonth: monthFromDate(manualDate, extraction.competenceMonth || createdAt.slice(0, 7)),
        amountConfidence: 0.99,
        dateConfidence: 0.99,
        overallConfidence: 0.99,
        metadata: {
          ...(extraction.metadata || {}),
          source: "stored_manual_override",
        },
        ai: {
          status: normalizeAiAnalysisStatus(receipt.aiAnalysisStatus || "done"),
          analyzedAt: receipt.aiAnalysisAt || analysisStartedAt,
          confidence:
            receipt.aiConfidence == null ? 0.99 : Number(receipt.aiConfidence || 0.99),
          extractionJson: receipt.aiExtractionJson || null,
          error: receipt.aiError || "",
        },
      };
    }
  }

  // An upload can be replaced while extraction is running. Never apply the
  // obsolete document to payments or renewals.
  const latestReceipt = await getPaymentReceiptById(Number(receipt.id), { includeFile: false });
  if (!latestReceipt || latestReceipt.createdAt !== receipt.createdAt ||
      Number(latestReceipt.replacementCount || 0) !== Number(receipt.replacementCount || 0)) {
    return { ok: false, error: "receipt_replaced_during_analysis" };
  }

  const storedCompetenceMonth = normalizePaymentMonth(receipt.competenceMonth);
  const fallbackCompetenceMonth = storedCompetenceMonth || monthFromDate(
    receipt.transferDate,
    createdAt.slice(0, 7),
  );
  const extractedCompetenceMonth = storedCompetenceMonth || monthFromDate(
    extraction.transferDate,
    extraction.competenceMonth || fallbackCompetenceMonth,
  );
  let competenceMonth = fallbackCompetenceMonth;

  const history = await getClientPaymentsHistory(Number(client.id));
  const priceItemChoice = resolvePriceItemByAmount({
    client,
    payments: history,
    amountCents: extraction.amountCents,
  });
  const scope = await promotions.getPromotionReceiptScope({ receiptId: receipt.id });
  const existingPromotion = receipt.linkedPaymentId ? await promotions.findPaymentPromotion(receipt.linkedPaymentId) : null;
  const scopedInstallment = scope ? await promotions.getPromotionInstallment(scope.installmentId) : existingPromotion;
  const promotionEvidence = await getReceiptPromotionEvidence(receipt, extraction);
  const candidate = !scopedInstallment && !scope
    ? await resolvePromotionReceiptCandidate({ clientId: client.id, extraction, month: extractedCompetenceMonth,
      ordinaryAmount: priceItemChoice.expectedItem?.amountCents, ...promotionEvidence, paymentId: receipt.linkedPaymentId })
    : { line: null, ambiguous: false };
  const promotionLine = scopedInstallment || candidate.line;
  const promotionReview = (scope && !scopedInstallment) || candidate.ambiguous ||
    (!promotionLine && candidate.mentionedCampaigns?.length) || promotionLine?.requiresConfirmation ||
    (promotionLine && (Number(promotionLine.amountCents) !== Number(extraction.amountCents) ||
      Number(promotionLine.clientId) !== Number(client.id) || extraction.transferDate < promotionLine.joinedOn ||
      (promotionLine.paymentId && Number(promotionLine.paymentId) !== Number(receipt.linkedPaymentId))));
  const expectedItem = promotionLine
    ? { key: promotionLine.offerCode, amountCents: promotionLine.amountCents }
    : priceItemChoice.expectedItem;
  const paymentDefaults = choosePaymentDefaults(client, history);
  const idempotencyToken = buildReceiptPaymentIdempotencyKey(receipt);

  let normalizedForValidation = null;
  let duplicateEvidence = [];
  let receiptValidation = null;
  if (!forceManual) {
    normalizedForValidation = applyExtractionOverridesToNormalizedJson(
      extraction,
      normalizedJsonFromExtraction(extraction),
    );
    if (normalizedForValidation) {
      duplicateEvidence = await findDuplicateEvidenceForExtraction({
        receiptId: Number(receipt.id),
        extraction,
        normalizedJson: normalizedForValidation,
      });
      receiptValidation = validateReceiptAgainstBank(
        normalizedForValidation,
        expectedItem?.amountCents,
        duplicateEvidence,
      );
      extraction = mergeValidationIntoExtraction(
        extraction,
        receiptValidation,
        normalizedForValidation,
        duplicateEvidence,
      );
    }
  }

  const hasAmount = Number.isFinite(Number(extraction.amountCents)) && Number(extraction.amountCents) > 0;
  const hasDate = validDate(extraction.transferDate);

  let linkedPaymentId = receipt.linkedPaymentId != null ? Number(receipt.linkedPaymentId) : null;
  let reviewStatus = "pending_review";
  let reviewReason = "";

  const amountConfidence = Number(extraction.amountConfidence || 0);
  const dateConfidence = Number(extraction.dateConfidence || 0);
  const overallConfidence = Number(extraction.overallConfidence || 0);
  const confidenceHigh =
    amountConfidence >= AMOUNT_CONFIDENCE_MIN &&
    dateConfidence >= DATE_CONFIDENCE_MIN &&
    overallConfidence >= OVERALL_CONFIDENCE_MIN;
  const manualReviewReasons = manualReviewReasonsForExtraction(extraction, {
    forceManual,
  });
  const validationOutcome = receiptValidation
    ? String(receiptValidation.outcome || "needs_review")
    : forceManual
      ? "approved"
      : "";

  if (!hasAmount || !hasDate) {
    reviewStatus = "parse_failed";
    reviewReason =
      "Impossibile estrarre in modo affidabile importo e data dal documento. Correzione manuale richiesta.";
  } else if (validationOutcome === "rejected") {
    reviewStatus = "rejected";
    reviewReason = buildManualReviewReasonFromExtraction(manualReviewReasons);
  } else if (validationOutcome === "needs_review") {
    reviewStatus = "pending_review";
    reviewReason = buildManualReviewReasonFromExtraction(manualReviewReasons);
  } else if (extraction.transferDate > romeDateTime().slice(0, 10)) {
    reviewReason = "La data di esecuzione del bonifico è futura.";
  } else if (promotionReview) {
    reviewReason = "Verifica l’associazione alla promozione e seleziona la rata corretta.";
  } else if (promotionLine && !forceManual && !normalizedForValidation) {
    reviewReason = "Verifica l’esecuzione del bonifico e i dati bancari della rata promozionale.";
  } else if (manualReviewReasons.length) {
    reviewStatus = "pending_review";
    reviewReason = buildManualReviewReasonFromExtraction(manualReviewReasons);
  } else if (!confidenceHigh) {
    reviewStatus = "pending_review";
    reviewReason = buildLowConfidenceReason({
      amountConfidence,
      dateConfidence,
      overallConfidence,
    });
  } else if (!forceManual && normalizedForValidation && !await reserveTransactionRefs(Number(receipt.id), normalizedForValidation)) {
    reviewStatus = "pending_review";
    reviewReason = "Riferimento bancario mancante o già riservato da un’altra ricevuta.";
  } else {
    competenceMonth = promotionLine?.months.includes(extractedCompetenceMonth)
      ? extractedCompetenceMonth : promotionLine?.months[0] || extractedCompetenceMonth;
    let paymentResult;
    if (promotionLine) {
      try {
        const existing = linkedPaymentId ? await getPaymentById(linkedPaymentId) : null;
        if (existing && (existing.date !== extraction.transferDate || Number(existing.amountCents) !== Number(extraction.amountCents))) {
          paymentResult = { requiresManualReview: true };
        } else {
          const payload = {
            clientId: client.id, date: extraction.transferDate, amountCents: Number(extraction.amountCents),
            competenceMonth: extractedCompetenceMonth, method: "transfer", instructor: paymentDefaults.instructor, idempotencyToken,
            notes: `Auto da ricevuta #${receipt.id}`,
          };
          const options = { paymentId: linkedPaymentId, receiptId: receipt.id, actor,
            receiptVersion: Number(receipt.replacementCount || 0),
            ordinaryAmount: priceItemChoice.expectedItem?.amountCents, ...promotionEvidence };
          const paymentId = scopedInstallment
            ? await promotions.recordPromotionPayment(scopedInstallment.id, payload, options)
            : await promotions.recordAutomaticPromotionPayment(promotionLine, payload, options);
          paymentResult = { paymentId, created: !existing };
        }
      } catch (error) {
        if (error.code !== "promotion_validation") throw error;
        paymentResult = { requiresManualReview: true };
      }
    } else paymentResult = await ensureReceiptLinkedPayment({
      receipt,
      client,
      amountCents: Number(extraction.amountCents),
      transferDate: normalizeIsoDate(extraction.transferDate, createdAt),
      competenceMonth,
      priceItemChoice,
      paymentDefaults,
      idempotencyToken,
      actor,
    });

    linkedPaymentId =
      paymentResult && paymentResult.paymentId != null
        ? Number(paymentResult.paymentId)
        : linkedPaymentId;

    if (paymentResult && paymentResult.requiresManualReview) {
      reviewStatus = "pending_review";
      reviewReason =
        paymentResult.reason === "multiple_linked_payments"
          ? "Ricevuta collegata a piu pagamenti: rielaborazione automatica bloccata per evitare doppi conteggi. Verifica manuale richiesta."
          : "Rielaborazione automatica bloccata: verifica manuale richiesta.";
    } else {
      const mismatchReason = reviewReasonForMismatch({
        expectedItem,
        amountCents: Number(extraction.amountCents),
      });

      const hasMismatch = !!mismatchReason;
      if (!hasMismatch) {
        reviewStatus = "auto_paid";
        reviewReason = promotionLine
          ? "Rata promozionale registrata automaticamente."
          : "Pagamento registrato automaticamente con confidenza alta.";

        const renewalReferenceItem = priceItemChoice.chosenItem || expectedItem;
        const renewal = promotionLine ? { reason: "promotion_coverage" } : await maybeApplyRenewal({
          client,
          paymentId: linkedPaymentId,
          paymentDate: normalizeIsoDate(extraction.transferDate, createdAt),
          expectedItem: renewalReferenceItem,
          actor,
        });

        if (renewal.reason === "gap_policy_required") {
          reviewStatus = "pending_review";
          reviewReason =
            "Pagamento registrato ma rinnovo non applicato: cliente scaduto, serve scelta manuale sulla gap policy.";
        } else if (paymentResult.updated && renewal.reason === "already_applied") {
          reviewStatus = "pending_review";
          reviewReason =
            "Ricevuta sostituita: pagamento collegato aggiornato, ma il rinnovo gia applicato va verificato manualmente.";
        }
      } else {
        reviewStatus = "pending_review";
        reviewReason = `Pagamento registrato automaticamente ma da verificare. ${mismatchReason}`;
      }
    }
  }

  if (forceManual && !promotionLine) competenceMonth = extractedCompetenceMonth;

  const now = new Date().toISOString();
  const extractionAi =
    extraction && extraction.ai && typeof extraction.ai === "object"
      ? extraction.ai
      : null;
  const aiProviderFailed =
    !forceManual &&
    extractionAi &&
    normalizeAiAnalysisStatus(extractionAi.status || "") === "error";

  const aiAnalysisStatus = forceManual
    ? normalizeAiAnalysisStatus(receipt.aiAnalysisStatus || "done")
    : aiProviderFailed && hasAmount && hasDate
      ? "fallback"
      : normalizeAiAnalysisStatus(
          extractionAi && extractionAi.status
            ? extractionAi.status
            : String(extraction.error || "").trim()
              ? "error"
              : "done",
        );
  const aiAnalysisAt = forceManual
    ? receipt.aiAnalysisAt || now
    : extractionAi && extractionAi.analyzedAt
      ? String(extractionAi.analyzedAt)
      : now;
  const aiExtractionJson = forceManual
    ? receipt.aiExtractionJson || null
    : extractionAi && extractionAi.extractionJson
      ? extractionAi.extractionJson
      : null;
  const aiConfidence = forceManual
    ? receipt.aiConfidence == null
      ? Number(overallConfidence || 0)
      : Number(receipt.aiConfidence)
    : extractionAi &&
        extractionAi.confidence != null &&
        Number.isFinite(Number(extractionAi.confidence))
      ? Number(extractionAi.confidence)
      : Number(overallConfidence || 0);
  const aiError = forceManual
    ? String(receipt.aiError || "")
    : extractionAi && extractionAi.error
      ? String(extractionAi.error)
      : String(extraction.error || "");

  if (!forceManual && aiProviderFailed) {
    logAiFailureDiagnostics({
      receipt,
      extraction,
      reviewStatus: normalizeReviewStatus(reviewStatus),
      reviewReason,
      aiAnalysisStatus,
      aiConfidence,
    });
  }

  await updatePaymentReceiptFields(Number(receipt.id), {
    competenceMonth,
    reviewStatus: normalizeReviewStatus(reviewStatus),
    reviewReason,
    linkedPaymentId,
    transferDate: hasDate ? String(extraction.transferDate) : null,
    transferDateConfidence: hasDate ? Number(dateConfidence) : null,
    amountCentsExtracted: hasAmount ? Number(extraction.amountCents) : null,
    amountConfidence: hasAmount ? Number(amountConfidence) : null,
    extractionConfidence: Number(overallConfidence || 0),
    extractionMethod: String(extraction.method || ""),
    extractionRawText: String(extraction.rawText || ""),
    extractionError: String(extraction.error || ""),
    extractionMetadata: {
      ...(extraction.metadata || {}),
      priceItemChoice: {
        expectedKey: expectedItem ? String(expectedItem.key || "") : "",
        expectedAmountCents:
          expectedItem && expectedItem.amountCents != null
            ? Number(expectedItem.amountCents)
            : null,
        chosenKey:
          priceItemChoice && priceItemChoice.chosenItem
            ? String(priceItemChoice.chosenItem.key || "")
            : "custom",
        matchedByAmount: !!(priceItemChoice && priceItemChoice.matchedByAmount),
        ambiguous: !!(priceItemChoice && priceItemChoice.ambiguous),
        candidateKeys: priceItemChoice ? priceItemChoice.candidateKeys || [] : [],
      },
      manualReviewReasons,
      autoPaymentIdempotencyToken: idempotencyToken,
    },
    extractedAt: now,
    aiAnalysisStatus,
    aiAnalysisAt,
    aiExtractionJson,
    aiConfidence,
    aiError,
    aiIdempotencyKey: idempotencyToken,
    verifiedAt: normalizeReviewStatus(reviewStatus) === "verified" ? now : null,
    verifiedByUserId:
      normalizeReviewStatus(reviewStatus) === "verified" && actor && actor.userId != null
        ? Number(actor.userId)
        : null,
    updatedAt: now,
  });

  return {
    ok: true,
    receiptId: Number(receipt.id),
    linkedPaymentId,
    competenceMonth,
    reviewStatus: normalizeReviewStatus(reviewStatus),
    reviewReason,
    aiAnalysisStatus,
    aiConfidence,
  };
}

function normalizeBackfillLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 1000;
  return Math.min(Math.max(Math.trunc(n), 1), 20000);
}

async function reconcileMissingReceiptRenewals({
  actor,
  limit,
} = {}) {
  const maxRows = normalizeBackfillLimit(limit);
  const candidateLimit = Math.min(Math.max(maxRows * 3, maxRows), 50000);
  const rows = (
    await exec(
      `SELECT
         r.id AS receiptId,
         r.clientId AS clientId,
         r.linkedPaymentId AS paymentId,
         r.createdAt AS receiptCreatedAt,
         p.date AS paymentDate,
         p.priceItemKey AS paymentPriceItemKey
       FROM payment_receipts r
       JOIN payments p ON p.id = r.linkedPaymentId
       LEFT JOIN client_renewals cr ON cr.paymentId = r.linkedPaymentId
       WHERE r.linkedPaymentId IS NOT NULL
         AND r.linkedPaymentId > 0
         AND cr.id IS NULL
         AND NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = p.id)
         AND COALESCE(r.reviewStatus, '') NOT IN ('rejected', 'parse_failed')
       ORDER BY r.clientId ASC, p.date ASC, p.id ASC, r.id ASC
       LIMIT ?`,
      [Number(candidateLimit)],
    )
  ).rows;

  const stats = {
    scanned: 0,
    applied: 0,
    skipped: 0,
    errors: 0,
  };

  const clientCache = new Map();
  for (const row of rows) {
    if (stats.applied >= maxRows) break;
    stats.scanned++;

    const clientId = Number(row.clientId || 0);
    const paymentId = Number(row.paymentId || 0);
    if (!Number.isFinite(clientId) || clientId <= 0 || !Number.isFinite(paymentId) || paymentId <= 0) {
      stats.skipped++;
      continue;
    }

    let client = clientCache.get(clientId) || null;
    if (!client) {
      client = await getFullClientById(clientId);
      if (!client) {
        stats.skipped++;
        continue;
      }
      clientCache.set(clientId, client);
    }

    const paymentDate = normalizeIsoDate(
      row.paymentDate,
      String(row.receiptCreatedAt || "").slice(0, 10),
    );
    const paymentKeyRaw = String(row.paymentPriceItemKey || "").trim();
    const expectedItem =
      paymentKeyRaw && paymentKeyRaw !== "custom"
        ? { key: paymentKeyRaw }
        : null;

    try {
      const result = await maybeApplyRenewal({
        client,
        paymentId,
        paymentDate,
        expectedItem,
        actor,
        source: "receipt_auto_backfill",
        note: `Backfill auto rinnovo da ricevuta #${Number(row.receiptId || 0)}`,
      });

      if (result && result.applied) {
        stats.applied++;
        const refreshed = await getFullClientById(clientId);
        if (refreshed) clientCache.set(clientId, refreshed);
      } else {
        stats.skipped++;
      }
    } catch (_) {
      stats.errors++;
    }
  }

  return stats;
}

function compareBySort(sort, a, b) {
  if (sort === "name_desc") {
    return String(b.client.fullName || "").localeCompare(String(a.client.fullName || ""), "it", { sensitivity: "base" });
  }
  if (sort === "upload_desc") {
    return String(b.latestUploadAt || "").localeCompare(String(a.latestUploadAt || ""));
  }
  if (sort === "upload_asc") {
    return String(a.latestUploadAt || "").localeCompare(String(b.latestUploadAt || ""));
  }
  return String(a.client.fullName || "").localeCompare(String(b.client.fullName || ""), "it", { sensitivity: "base" });
}

async function getBankTransferBoard({ month, q, sort, boardStatus, uploadedReview }) {
  const safeMonth = normalizeMonth(month);
  const safeSort = normalizeSort(sort);
  const safeBoardStatus = normalizeBoardStatus(boardStatus);
  const safeUploadedReview = normalizeUploadedReviewFilter(uploadedReview);
  const query = String(q || "").trim().toLowerCase();

  const clientsRows = (
    await exec(
      `SELECT *
       FROM clients
       ORDER BY fullName COLLATE NOCASE ASC`,
    )
  ).rows;

  const clients = clientsRows.map((c) => ({
    id: Number(c.id),
    fullName: String(c.fullName || "").trim(),
    phone: String(c.phone || ""),
    email: String(c.email || ""),
    status: String(c.status || ""),
    trialType: String(c.trialType || ""),
    planKind: String(c.planKind || ""),
    service: String(c.service || ""),
    instructor: String(c.instructor || ""),
    weeklyFrequency: Number(c.weeklyFrequency || 0),
    uploadToken: c.uploadToken ? String(c.uploadToken) : "",
    startDate: String(c.startDate || ""),
    endDate: String(c.endDate || ""),
  }));
  const clientNameById = new Map(
    clients.map((c) => [Number(c.id), String(c.fullName || "")]),
  );

  if (!clients.length) {
    return {
      month: safeMonth,
      sort: safeSort,
      boardStatus: safeBoardStatus,
      uploadedReview: safeBoardStatus === "uploaded" ? safeUploadedReview : "all",
      q: query,
      counters: {
        uploaded: 0,
        missing: 0,
        receiptMissing: 0,
        excluded: 0,
        totalExpected: 0,
        uploadedVerified: 0,
        uploadedToReview: 0,
        uploadedReplaced: 0,
      },
      rows: [],
    };
  }

  const clientIds = clients.map((c) => Number(c.id)).filter((id) => Number.isFinite(id) && id > 0);
  const placeholders = clientIds.map(() => "?").join(", ");

  const paymentsRows = (
    await exec(
      `SELECT id, clientId, date, competenceMonth, amountCents, method, service, instructor, notes, priceItemKey,
              priceItemLabel, actualAmountCents, promotionName
       FROM payment_month_entries
       WHERE clientId IN (${placeholders})
         AND competenceMonth <= ?
       ORDER BY competenceMonth DESC, date DESC, id DESC`,
      [...clientIds, safeMonth],
    )
  ).rows;

  const receiptsRows = (
    await exec(
      `SELECT
         id, clientId, filename, mimeType, createdAt, note,
         competenceMonth, reviewStatus, reviewReason, linkedPaymentId,
         transferDate, amountCentsExtracted, extractionConfidence,
         replacedAt, replacementCount
       FROM payment_receipts
       WHERE clientId IN (${placeholders})
       ORDER BY createdAt DESC, id DESC`,
      clientIds,
    )
  ).rows;

  const linkedReceiptsRows = (
    await exec(
      `SELECT
         l.paymentId AS paymentId,
         r.id AS receiptId,
         r.clientId AS receiptClientId,
         r.filename AS receiptFilename,
         r.mimeType AS receiptMimeType,
         r.note AS receiptNote,
         r.createdAt AS receiptCreatedAt,
         r.competenceMonth AS receiptCompetenceMonth,
         r.reviewStatus AS receiptReviewStatus,
         r.reviewReason AS receiptReviewReason,
         r.linkedPaymentId AS receiptLinkedPaymentId,
         r.transferDate AS receiptTransferDate,
         r.amountCentsExtracted AS receiptAmountCentsExtracted,
         r.extractionConfidence AS receiptExtractionConfidence,
         r.replacedAt AS receiptReplacedAt,
         r.replacementCount AS receiptReplacementCount,
         owner.fullName AS receiptClientFullName
       FROM payment_receipt_links l
       JOIN payment_month_entries p ON p.id = l.paymentId
       JOIN payment_receipts r ON r.id = l.receiptId
       LEFT JOIN clients owner ON owner.id = r.clientId
       WHERE p.clientId IN (${placeholders})
         AND p.competenceMonth = ?
       ORDER BY r.createdAt DESC, r.id DESC`,
      [...clientIds, safeMonth],
    )
  ).rows;

  const paymentsByClient = new Map();
  for (const row of paymentsRows) {
    const cid = Number(row.clientId);
    if (!paymentsByClient.has(cid)) paymentsByClient.set(cid, []);
    paymentsByClient.get(cid).push({
      id: Number(row.id),
      clientId: cid,
      date: String(row.date || ""),
      competenceMonth: normalizePaymentMonth(row.competenceMonth),
      actualAmountCents: Number(row.actualAmountCents || 0),
      promotionName: row.promotionName || "",
      amountCents: Number(row.amountCents || 0),
      method: String(row.method || ""),
      service: String(row.service || ""),
      instructor: String(row.instructor || ""),
      notes: String(row.notes || ""),
      priceItemKey: row.priceItemKey ? String(row.priceItemKey) : null,
      priceItemLabel: row.priceItemLabel ? String(row.priceItemLabel) : null,
    });
  }

  const receiptsByClient = new Map();
  for (const row of receiptsRows) {
    const cid = Number(row.clientId);
    if (!receiptsByClient.has(cid)) receiptsByClient.set(cid, []);
    receiptsByClient.get(cid).push({
      id: Number(row.id),
      clientId: cid,
      filename: String(row.filename || ""),
      mimeType: String(row.mimeType || ""),
      note: String(row.note || ""),
      createdAt: String(row.createdAt || ""),
      competenceMonth: row.competenceMonth ? String(row.competenceMonth) : null,
      reviewStatus: String(row.reviewStatus || "pending_review"),
      reviewReason: String(row.reviewReason || ""),
      linkedPaymentId: row.linkedPaymentId == null ? null : Number(row.linkedPaymentId),
      transferDate: row.transferDate ? String(row.transferDate) : null,
      amountCentsExtracted:
        row.amountCentsExtracted == null ? null : Number(row.amountCentsExtracted),
      extractionConfidence:
        row.extractionConfidence == null ? null : Number(row.extractionConfidence),
      replacedAt: row.replacedAt ? String(row.replacedAt) : null,
      replacementCount:
        row.replacementCount == null ? 0 : Math.max(0, Number(row.replacementCount || 0)),
      source: "own_upload",
      sourceClientId: cid,
      sourceClientFullName: String(clientNameById.get(cid) || ""),
    });
  }

  const linkedReceiptsByPayment = new Map();
  for (const row of linkedReceiptsRows) {
    const paymentId = Number(row.paymentId || 0);
    if (!Number.isFinite(paymentId) || paymentId <= 0) continue;
    if (!linkedReceiptsByPayment.has(paymentId)) {
      linkedReceiptsByPayment.set(paymentId, []);
    }

    const sourceClientId =
      row.receiptClientId == null ? null : Number(row.receiptClientId);
    const sourceClientFullName = String(
      row.receiptClientFullName ||
      (sourceClientId != null ? clientNameById.get(Number(sourceClientId)) || "" : ""),
    );

    linkedReceiptsByPayment.get(paymentId).push({
      id: Number(row.receiptId),
      clientId: sourceClientId,
      filename: String(row.receiptFilename || ""),
      mimeType: String(row.receiptMimeType || ""),
      note: String(row.receiptNote || ""),
      createdAt: String(row.receiptCreatedAt || ""),
      competenceMonth: row.receiptCompetenceMonth
        ? String(row.receiptCompetenceMonth)
        : null,
      reviewStatus: String(row.receiptReviewStatus || "pending_review"),
      reviewReason: String(row.receiptReviewReason || ""),
      linkedPaymentId:
        row.receiptLinkedPaymentId == null ? null : Number(row.receiptLinkedPaymentId),
      transferDate: row.receiptTransferDate ? String(row.receiptTransferDate) : null,
      amountCentsExtracted:
        row.receiptAmountCentsExtracted == null
          ? null
          : Number(row.receiptAmountCentsExtracted),
      extractionConfidence:
        row.receiptExtractionConfidence == null
          ? null
          : Number(row.receiptExtractionConfidence),
      replacedAt: row.receiptReplacedAt ? String(row.receiptReplacedAt) : null,
      replacementCount:
        row.receiptReplacementCount == null
          ? 0
          : Math.max(0, Number(row.receiptReplacementCount || 0)),
      source: "linked_payment",
      sourceClientId,
      sourceClientFullName,
    });
  }

  const rows = [];
  const counters = {
    uploaded: 0,
    missing: 0,
    receiptMissing: 0,
    excluded: 0,
    totalExpected: 0,
    uploadedVerified: 0,
    uploadedToReview: 0,
    uploadedReplaced: 0,
  };
  const referenceToday = todayISO();

  for (const client of clients) {
    if (isPaymentExemptClientId(client.id)) continue;

    if (query) {
      const hay = `${client.fullName} ${client.phone} ${client.email}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }

    const paymentHistory = paymentsByClient.get(Number(client.id)) || [];
    const clientReceipts = receiptsByClient.get(Number(client.id)) || [];

    const paymentsThisMonth = paymentHistory.filter(
      (p) => paymentMonth(p) === safeMonth,
    );
    const transferPaymentsThisMonth = paymentsThisMonth.filter(
      (p) => String(p.method || "") === "transfer",
    );
    const hasOtherMethodPayment = paymentsThisMonth.some(
      (p) => String(p.method || "") !== "transfer",
    );

    const directReceiptThisMonth = clientReceipts.find(
      (r) => receiptCompetenceBucket(r) === safeMonth,
    ) || null;

    let receiptThisMonth = directReceiptThisMonth;
    let receiptCoverageSource = directReceiptThisMonth ? "own_upload" : "";

    if (!receiptThisMonth && transferPaymentsThisMonth.length) {
      const linkedCoverage = findReceiptCoverageForTransferPayments({
        month: safeMonth,
        transferPayments: transferPaymentsThisMonth,
        linkedReceiptsByPayment,
      });

      if (linkedCoverage && linkedCoverage.receipt) {
        receiptThisMonth = linkedCoverage.receipt;
        receiptCoverageSource =
          Number(linkedCoverage.receipt.clientId || 0) === Number(client.id)
            ? linkedCoverage.matchedMonth
              ? "linked_payment_same_client"
              : "linked_payment_any_month_same_client"
            : linkedCoverage.matchedMonth
              ? "linked_payment_shared"
              : "linked_payment_any_month_shared";
      }
    }

    const transferExpectation = monthlyPaymentExpectation({
      client,
      payments: paymentHistory,
      month: safeMonth,
      today: referenceToday,
    });
    const hasMonthActivity = !!receiptThisMonth || paymentsThisMonth.length > 0;
    if (!transferExpectation.expected && !hasMonthActivity) continue;

    counters.totalExpected++;

    let boardStatus = "";
    if (receiptThisMonth) boardStatus = "uploaded";
    else if (transferExpectation.shouldCollect) boardStatus = "missing";
    else if (transferPaymentsThisMonth.length) boardStatus = "receipt_missing";
    else if (hasOtherMethodPayment) boardStatus = "excluded";
    else continue;

    const receiptReviewStatus = receiptThisMonth
      ? normalizeReviewStatus(receiptThisMonth.reviewStatus)
      : "pending_review";
    const isUploadedVerified = boardStatus === "uploaded" && receiptReviewStatus === "verified";
    const isUploadedReplaced =
      boardStatus === "uploaded" &&
      !!receiptThisMonth &&
      (Number(receiptThisMonth.replacementCount || 0) > 0 || !!receiptThisMonth.replacedAt);

    if (boardStatus === "uploaded") {
      counters.uploaded++;
      if (isUploadedVerified) counters.uploadedVerified++;
      else counters.uploadedToReview++;
      if (isUploadedReplaced) counters.uploadedReplaced++;
    }
    if (boardStatus === "missing") counters.missing++;
    if (boardStatus === "receipt_missing") counters.receiptMissing++;
    if (boardStatus === "excluded") counters.excluded++;

    if (safeBoardStatus !== "all" && boardStatus !== safeBoardStatus) {
      continue;
    }

    if (safeBoardStatus === "uploaded" && safeUploadedReview !== "all") {
      if (safeUploadedReview === "verified" && !isUploadedVerified) continue;
      if (safeUploadedReview === "to_review" && isUploadedVerified) continue;
      if (safeUploadedReview === "replaced" && !isUploadedReplaced) continue;
    }

    const expectedItem = resolveExpectedPriceItem(client, paymentHistory);

    rows.push({
      client,
      shouldPayTransfer: true,
      transferExpectationSource: transferExpectation.source,
      boardStatus,
      latestUploadAt: receiptThisMonth ? String(receiptThisMonth.createdAt || "") : "",
      receipt: receiptThisMonth,
      receiptCoverageSource,
      expectedItem,
      paymentsThisMonth,
      hasOtherMethodPayment,
    });
  }

  rows.sort((a, b) => compareBySort(safeSort, a, b));
  const receiptLinkActivityByClientId = await getReceiptUploadActivityByClientIds(
    rows.map((row) => row && row.client && row.client.id),
  );

  return {
    month: safeMonth,
    sort: safeSort,
    boardStatus: safeBoardStatus,
    uploadedReview: safeBoardStatus === "uploaded" ? safeUploadedReview : "all",
    q: query,
    counters,
    rows: rows.map((row) => ({
      ...row,
      receiptLinkActivity:
        receiptLinkActivityByClientId.get(Number(row.client.id)) || null,
    })),
  };
}

async function requestTransferResendLink(clientId) {
  const id = Number(clientId);
  const client = await findClientById(id);
  if (!client) return null;

  return {
    clientId: id,
    clientName: String(client.fullName || "").trim(),
    sharedUpload: true,
  };
}

async function getReceiptReviewData(receiptId) {
  const id = Number(receiptId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const result = await exec(
    `SELECT
       r.*,
       c.fullName AS clientFullName,
       c.phone AS clientPhone,
       c.email AS clientEmail
     FROM payment_receipts r
      LEFT JOIN clients c ON c.id = r.clientId
     WHERE r.id = ?
     LIMIT 1`,
    [id],
  );
  if (!result.rows.length) return null;

  const row = result.rows[0];
  const [linked, scope] = await Promise.all([
    getReceiptLinkedPayments(id), promotions.getPromotionReceiptScope({ receiptId: id }),
  ]);
  const linkedPayments =
    linked && Array.isArray(linked.payments) ? linked.payments : [];
  const primaryPayment = linkedPayments.find((p) => p && p.isPrimary) || null;
  const promotionOptions = scope
    ? [await promotions.getPromotionInstallment(scope.installmentId)].filter(Boolean)
    : await promotions.findPromotionInstallments({ clientId: row.clientId });

  return {
    scopedPromotion: Boolean(scope),
    promotionOptions,
    id: Number(row.id),
    clientId: Number(row.clientId),
    client: {
      fullName: String(row.clientFullName || ""),
      phone: String(row.clientPhone || ""),
      email: String(row.clientEmail || ""),
    },
    filename: String(row.filename || ""),
    mimeType: String(row.mimeType || ""),
    createdAt: String(row.createdAt || ""),
    note: String(row.note || ""),
    competenceMonth: row.competenceMonth ? String(row.competenceMonth) : null,
    reviewStatus: normalizeReviewStatus(row.reviewStatus),
    reviewReason: String(row.reviewReason || ""),
    linkedPaymentId: row.linkedPaymentId == null ? null : Number(row.linkedPaymentId),
    transferDate: row.transferDate ? String(row.transferDate) : null,
    transferDateConfidence:
      row.transferDateConfidence == null ? null : Number(row.transferDateConfidence),
    amountCentsExtracted:
      row.amountCentsExtracted == null ? null : Number(row.amountCentsExtracted),
    amountConfidence: row.amountConfidence == null ? null : Number(row.amountConfidence),
    extractionConfidence:
      row.extractionConfidence == null ? null : Number(row.extractionConfidence),
    extractionMethod: String(row.extractionMethod || ""),
    extractionRawText: String(row.extractionRawText || ""),
    extractionError: String(row.extractionError || ""),
    extractionMetadata: (() => {
      const raw = String(row.extractionMetadata || "").trim();
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    })(),
    aiAnalysisStatus: String(row.aiAnalysisStatus || "pending"),
    aiAnalysisAt: row.aiAnalysisAt ? String(row.aiAnalysisAt) : null,
    aiExtractionJson: (() => {
      const raw = String(row.aiExtractionJson || "").trim();
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    })(),
    aiConfidence:
      row.aiConfidence == null ? null : Number(row.aiConfidence),
    aiError: String(row.aiError || ""),
    aiIdempotencyKey: row.aiIdempotencyKey
      ? String(row.aiIdempotencyKey)
      : null,
    replacedAt: row.replacedAt ? String(row.replacedAt) : null,
    replacementCount:
      row.replacementCount == null ? 0 : Math.max(0, Number(row.replacementCount || 0)),
    manualTransferDate: row.manualTransferDate ? String(row.manualTransferDate) : null,
    manualAmountCents: row.manualAmountCents == null ? null : Number(row.manualAmountCents),
    linkedPayments,
    payment: primaryPayment
      ? {
          id: Number(primaryPayment.id || 0),
          clientId:
            primaryPayment.clientId == null
              ? null
              : Number(primaryPayment.clientId),
          clientFullName: String(primaryPayment.clientFullName || ""),
          date: String(primaryPayment.date || ""),
          amountCents: Number(primaryPayment.amountCents || 0),
          method: String(primaryPayment.method || ""),
          priceItemLabel: String(primaryPayment.priceItemLabel || ""),
        }
      : null,
  };
}

async function markReceiptVerified({ receiptId, actor }) {
  const receipt = await getPaymentReceiptById(Number(receiptId), { includeFile: false });
  if (!receipt) return null;

  await updatePaymentReceiptFields(Number(receipt.id), {
    reviewStatus: "verified",
    reviewReason: "Verificato manualmente da admin.",
    verifiedAt: new Date().toISOString(),
    verifiedByUserId: actor && actor.userId != null ? Number(actor.userId) : null,
  });

  return getPaymentReceiptById(Number(receipt.id), { includeFile: false });
}

function parseManualAmount(amountInput) {
  const raw = String(amountInput || "").trim();
  if (!raw) return null;
  const cents = parseAmountToken(raw);
  return Number.isFinite(cents) && cents > 0 ? cents : null;
}

function normalizeManualDate(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  return validDate(raw) && raw <= romeDateTime().slice(0, 10) ? raw : null;
}

async function applyManualReview({
  receiptId,
  amountInput,
  dateInput,
  competenceMonthInput,
  actor,
}) {
  const receipt = await getPaymentReceiptById(Number(receiptId), { includeFile: false });
  if (!receipt) return { ok: false, error: "ricevuta_non_trovata" };

  const manualAmountCents = parseManualAmount(amountInput);
  const manualTransferDate = normalizeManualDate(dateInput);
  const manualCompetenceMonth = normalizePaymentMonth(competenceMonthInput);

  if (!manualAmountCents || !manualTransferDate || !manualCompetenceMonth) {
    return {
      ok: false,
      error: "manual_fields_invalid",
      message: "Inserisci importo, data di esecuzione valida e non futura e mese di competenza.",
    };
  }

  await updatePaymentReceiptFields(Number(receipt.id), {
    manualAmountCents,
    manualTransferDate,
    competenceMonth: manualCompetenceMonth,
    reviewStatus: "pending_review",
    reviewReason: "Correzione manuale salvata. Ricalcolo automatico in corso.",
  });

  return processReceiptAutomation({
    receiptId: Number(receipt.id),
    actor,
    manualOverride: {
      amountCents: manualAmountCents,
      transferDate: manualTransferDate,
    },
  });
}

async function linkExistingPaymentFromReview({ receiptId, paymentId, actor }) {
  const [receipt, payment] = await Promise.all([
    getPaymentReceiptById(receiptId, { includeFile: false }),
    getPaymentById(paymentId),
  ]);
  if (!receipt) return { ok: false, error: "receipt_not_found" };
  if (!payment) return { ok: false, error: "payment_not_found" };
  const scope = await promotions.getPromotionReceiptScope({ receiptId });
  if (scope || (payment.clientId === receipt.clientId && payment.method === "transfer")) {
    try {
      if (payment.method !== "transfer") return { ok: false, message: "Seleziona un movimento registrato come bonifico." };
      const payload = { ...payment, competenceMonth: receipt.competenceMonth || payment.competenceMonth };
      const options = { paymentId, receiptId, actor, receivedAt: receipt.createdAt,
        receiptVersion: Number(receipt.replacementCount || 0), verifyReceipt: true,
        receiptReason: normalizeBankTransferAiJson(receipt.aiExtractionJson)?.reason?.text };
      const linked = scope
        ? await promotions.recordPromotionPayment(scope.installmentId, payload, options)
        : await promotions.tryAutomaticPromotionPayment(payload, options);
      if (linked) return { ok: true, promotion: true };
    } catch (error) {
      if (error.code !== "promotion_validation") throw error;
      return { ok: false, message: error.message };
    }
  }
  return linkPaymentToReceipt({ receiptId, paymentId, actor });
}

async function createLinkedPaymentFromReview({
  receiptId,
  clientIdInput,
  amountInput,
  dateInput,
  competenceMonthInput,
  promotionInstallmentId,
  ordinaryPayment,
  notesInput,
  actor,
}) {
  const receipt = await getPaymentReceiptById(Number(receiptId), { includeFile: true });
  if (!receipt) return { ok: false, error: "receipt_not_found" };

  const requestedClientId = Number(clientIdInput);
  const selectedClientId =
    Number.isFinite(requestedClientId) && requestedClientId > 0
      ? requestedClientId
      : Number(receipt.clientId);
  const receiptOwnerClientId = Number(receipt.clientId);

  const client = await getFullClientById(selectedClientId);
  if (!client) return { ok: false, error: "client_not_found" };

  const amountCents = parseManualAmount(amountInput);
  if (!amountCents) {
    return {
      ok: false,
      error: "invalid_amount",
      message: "Inserisci un importo valido.",
    };
  }
  if (Number(amountCents) > 100000) {
    return {
      ok: false,
      error: "amount_too_large",
      message: "Importo troppo elevato (max 1.000,00 EUR).",
    };
  }

  const paymentDate = normalizeManualDate(dateInput);
  if (!paymentDate) {
    return {
      ok: false,
      error: "invalid_date",
      message: "Inserisci una data di esecuzione valida e non futura.",
    };
  }

  const competenceMonth = normalizePaymentMonth(competenceMonthInput ?? receipt.competenceMonth);
  if (String(competenceMonthInput || "").trim() && !competenceMonth) {
    return { ok: false, error: "invalid_month", message: "Inserisci un mese di competenza valido." };
  }

  const history = await getClientPaymentsHistory(Number(client.id));
  const paymentDefaults = choosePaymentDefaults(client, history);
  const priceItemChoice = resolvePriceItemByAmount({
    client,
    payments: history,
    amountCents: Number(amountCents),
  });
  const chosenItem =
    priceItemChoice && priceItemChoice.chosenItem ? priceItemChoice.chosenItem : null;

  const customNote = String(notesInput || "").trim();
  const traceTokens = [`Creato da revisione bonifico #${Number(receipt.id)}`];
  if (selectedClientId !== receiptOwnerClientId) {
    traceTokens.push(
      `ricevuta cliente #${receiptOwnerClientId}`,
      `pagamento cliente #${selectedClientId}`,
    );
  }
  const traceNote = traceTokens.join(" | ");
  const notes = customNote ? `${customNote} | ${traceNote}` : traceNote;

  const scope = await promotions.getPromotionReceiptScope({ receiptId });
  const installmentId = promotionInstallmentId || scope?.installmentId;
  if (installmentId || (!ordinaryPayment && selectedClientId === receiptOwnerClientId)) {
    try {
      const existing = receipt.linkedPaymentId ? await getPaymentById(receipt.linkedPaymentId) : null;
      const samePayment = existing && existing.date === paymentDate && existing.amountCents === amountCents &&
        existing.method === "transfer" && existing.clientId === selectedClientId;
      if (existing && !samePayment && installmentId) {
        return { ok: false, message: "Il movimento già collegato ha dati diversi. Verificalo prima di assegnare la rata." };
      }
      const payload = {
        clientId: selectedClientId, date: paymentDate, competenceMonth, amountCents, method: "transfer",
        instructor: paymentDefaults.instructor, notes, idempotencyToken: buildReceiptPaymentIdempotencyKey(receipt),
      };
      const options = { paymentId: samePayment ? existing.id : null, receiptId, actor, receivedAt: receipt.createdAt,
        receiptVersion: Number(receipt.replacementCount || 0), verifyReceipt: true,
        receiptReason: normalizeBankTransferAiJson(receipt.aiExtractionJson)?.reason?.text };
      const paymentId = installmentId
        ? await promotions.recordPromotionPayment(installmentId, payload, options)
        : await promotions.tryAutomaticPromotionPayment(payload, options);
      if (paymentId) return { ok: true, paymentId, promotion: true, clientId: selectedClientId };
    } catch (error) {
      if (error.code !== "promotion_validation") throw error;
      return { ok: false, message: error.message };
    }
  }

  const paymentId = Number(
    await insertPayment({
      clientId: Number(client.id),
      date: paymentDate,
      competenceMonth,
      amountCents: Number(amountCents),
      method: "transfer",
      service: paymentDefaults.service,
      instructor: paymentDefaults.instructor,
      notes,
      priceItemKey:
        chosenItem && chosenItem.key ? String(chosenItem.key) : "custom",
      priceItemLabel: chosenItem
        ? String(chosenItem.label || "Bonifico manuale")
        : "Bonifico manuale",
      createdAt: new Date().toISOString(),
    }),
  );

  if (!Number.isFinite(paymentId) || paymentId <= 0) {
    return {
      ok: false,
      error: "payment_create_failed",
      message: "Impossibile creare il pagamento.",
    };
  }

  const linked = await linkPaymentToReceipt({
    receiptId: Number(receipt.id),
    paymentId,
    actor,
  });
  if (!linked || !linked.ok) {
    return {
      ok: false,
      error: "payment_link_failed",
      message: "Pagamento creato ma non collegato alla ricevuta.",
      paymentId,
    };
  }

  return {
    ok: true,
    paymentId,
    clientId: selectedClientId,
    linked,
    payment: await getPaymentById(paymentId),
  };
}

module.exports = {
  BOARD_SORT_VALUES,
  BOARD_STATUS_VALUES,
  UPLOADED_REVIEW_FILTER_VALUES,
  normalizeMonth,
  normalizeSort,
  normalizeBoardStatus,
  normalizeUploadedReviewFilter,
  euroFromCents,
  getBankTransferBoard,
  processReceiptAutomation,
  resolvePromotionReceiptCandidate,
  getCampaignReceiptCandidates,
  reconcileMissingReceiptRenewals,
  requestTransferResendLink,
  getReceiptReviewData,
  markReceiptVerified,
  applyManualReview,
  createLinkedPaymentFromReview,
  linkExistingPaymentFromReview,
};
