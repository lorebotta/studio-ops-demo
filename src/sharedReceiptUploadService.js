const crypto = require("crypto");
const { setTimeout: delay } = require("node:timers/promises");

const {
  ensureDb,
  exec,
  getClientsList,
  findClientById,
  findLatestPaymentReceiptByClientMonth,
  promotions,
  insertReceipt,
  replacePaymentReceiptUpload,
} = require("./store");
const { extractBankTransferEvidence } = require("./bankTransferExtraction");
const { matchClientFromDocumentName } = require("./clientNameMatcher");

const SHARED_UPLOAD_TOKEN_KEY = "receipt_shared_upload_token_v1";
const MAX_ANALYSIS_ATTEMPTS = 3;

function jsonText(value) {
  if (value == null) return null;
  try {
    return JSON.stringify(value);
  } catch (_) {
    return null;
  }
}

function parseJson(value, fallback) {
  const raw = String(value || "").trim();
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function normalizeSharedUploadToken(value) {
  return String(value || "").trim();
}

function validateConfiguredToken(value) {
  const token = normalizeSharedUploadToken(value);
  if (!token) return "";
  if (
    token.length < 24 ||
    token.length > 160 ||
    !/^[A-Za-z0-9_-]+$/.test(token)
  ) {
    throw new Error(
      "RECEIPT_SHARED_UPLOAD_TOKEN deve contenere 24-160 caratteri URL-safe (lettere, numeri, _ o -).",
    );
  }
  return token;
}

async function getSharedReceiptUploadToken() {
  const configured = validateConfiguredToken(
    process.env.RECEIPT_SHARED_UPLOAD_TOKEN,
  );
  if (configured) return configured;

  await ensureDb();
  const existing = await exec(
    "SELECT value FROM app_bootstrap WHERE key = ? LIMIT 1",
    [SHARED_UPLOAD_TOKEN_KEY],
  );
  if (existing.rows.length) {
    const token = normalizeSharedUploadToken(existing.rows[0].value);
    if (token) return token;
  }

  const generated = crypto.randomBytes(24).toString("base64url");
  const now = new Date().toISOString();
  await exec(
    `INSERT INTO app_bootstrap(key, value, updatedAt)
     VALUES(?, ?, ?)
     ON CONFLICT(key) DO NOTHING`,
    [SHARED_UPLOAD_TOKEN_KEY, generated, now],
  );
  const stored = await exec(
    "SELECT value FROM app_bootstrap WHERE key = ? LIMIT 1",
    [SHARED_UPLOAD_TOKEN_KEY],
  );
  const token = stored.rows.length
    ? normalizeSharedUploadToken(stored.rows[0].value)
    : generated;
  if (!token) throw new Error("Impossibile inizializzare il link unico bonifici.");
  return token;
}

async function isValidSharedReceiptUploadToken(rawToken) {
  const supplied = normalizeSharedUploadToken(rawToken);
  if (!supplied || supplied.length > 160) return false;
  const expected = await getSharedReceiptUploadToken();
  const suppliedBuffer = Buffer.from(supplied, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (suppliedBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}

async function buildSharedReceiptUploadUrl(req) {
  const token = await getSharedReceiptUploadToken();
  const host = req && typeof req.get === "function" ? req.get("host") : "";
  const protocol = req && req.protocol ? String(req.protocol) : "https";
  const path = `/invia-bonifico/${encodeURIComponent(token)}`;
  return host ? `${protocol}://${host}${path}` : path;
}

function mapSubmission(row, { includeFile = false } = {}) {
  if (!row) return null;
  const numberOrNull = (value) => {
    if (value == null || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  return {
    id: Number(row.id),
    status: String(row.status || "needs_review"),
    filename: String(row.filename || ""),
    mimeType: String(row.mimeType || ""),
    fileBase64: includeFile ? String(row.fileBase64 || "") : "",
    fileSha256: String(row.fileSha256 || ""),
    fileSize: Number(row.fileSize || 0),
    note: String(row.note || ""),
    competenceMonth: String(row.competenceMonth || ""),
    replaceExisting: Number(row.replaceExisting || 0) === 1,
    nameNotOnDocument: Number(row.nameNotOnDocument || 0) === 1,
    declaredClientName: String(row.declaredClientName || ""),
    detectedPayerName: String(row.detectedPayerName || ""),
    payerNameConfidence: numberOrNull(row.payerNameConfidence),
    matchStatus: String(row.matchStatus || ""),
    matchConfidence: numberOrNull(row.matchConfidence),
    matchReason: String(row.matchReason || ""),
    candidateClients: parseJson(row.candidateClients, []),
    extraction: parseJson(row.extractionJson, null),
    matchedClientId: numberOrNull(row.matchedClientId),
    receiptId: numberOrNull(row.receiptId),
    error: String(row.error || ""),
    ip: String(row.ip || ""),
    userAgent: String(row.userAgent || ""),
    createdAt: String(row.createdAt || ""),
    updatedAt: String(row.updatedAt || ""),
    reviewedAt: row.reviewedAt ? String(row.reviewedAt) : null,
    reviewedByUserId: numberOrNull(row.reviewedByUserId),
    reviewedByUsername: String(row.reviewedByUsername || ""),
  };
}

async function createSharedReceiptSubmission({
  filename,
  mimeType,
  fileBuffer,
  note,
  competenceMonth,
  replaceExisting,
  nameNotOnDocument,
  declaredClientName,
  ip,
  userAgent,
}) {
  await ensureDb();
  const buffer = Buffer.isBuffer(fileBuffer)
    ? fileBuffer
    : Buffer.from(fileBuffer || "");
  if (!buffer.length) throw new Error("Il file del tuo bonifico è vuoto.");
  const month = String(competenceMonth || "").trim();
  if (!/^\d{4}-\d{2}$/.test(month)) {
    const error = new Error("Mese competenza non valido.");
    error.statusCode = 400;
    throw error;
  }
  const declaredMissing = nameNotOnDocument === true;
  const manualName = declaredMissing
    ? String(declaredClientName || "").trim().slice(0, 160)
    : "";
  if (declaredMissing && manualName.length < 3) {
    const error = new Error(
      "Scrivi il tuo nome e cognome quando non sono presenti nel documento.",
    );
    error.statusCode = 400;
    throw error;
  }

  const now = new Date().toISOString();
  const sha = crypto.createHash("sha256").update(buffer).digest("hex");
  const replaceFlag = Number(replaceExisting === true);
  const nameMissingFlag = Number(declaredMissing);
  const normalizedNote = String(note || "").trim().slice(0, 1000);
  const intent = [sha, month, replaceFlag, nameMissingFlag, manualName, normalizedNote];
  const sameUpload = "fileSha256 = ? AND competenceMonth = ? AND replaceExisting = ? AND nameNotOnDocument = ? AND COALESCE(declaredClientName, '') = ? AND COALESCE(note, '') = ?";
  const result = await exec(
    `INSERT INTO receipt_shared_submissions(
       status, filename, mimeType, fileBase64, fileSha256, fileSize,
       note, competenceMonth, replaceExisting, nameNotOnDocument,
       declaredClientName, detectedPayerName, payerNameConfidence,
       matchStatus, matchConfidence, matchReason, candidateClients,
       extractionJson, matchedClientId, receiptId, error, ip, userAgent,
       createdAt, updatedAt, reviewedAt, reviewedByUserId, reviewedByUsername
     ) SELECT
       'processing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', NULL,
       '', NULL, '', '[]', NULL, NULL, NULL, '', ?, ?, ?, ?, NULL, NULL, ''
     WHERE NOT EXISTS (SELECT 1 FROM receipt_shared_submissions WHERE ${sameUpload}) RETURNING id`,
    [
      String(filename || "bonifico").trim().slice(0, 240),
      String(mimeType || "").trim().toLowerCase(),
      buffer.toString("base64"),
      sha,
      buffer.length,
      normalizedNote,
      month,
      replaceFlag,
      nameMissingFlag,
      manualName,
      String(ip || "").slice(0, 200),
      String(userAgent || "").slice(0, 500),
      now,
      now,
      ...intent,
    ],
  );
  const id = Number(result.rows[0]?.id);
  if (Number.isFinite(id) && id > 0) return id;
  // Replacing a payment receipt preserves its ID. Check the file hash before
  // treating a resend as already associated with the current receipt.
  const repeated = await exec(
    `UPDATE receipt_shared_submissions
     SET updatedAt = MAX(updatedAt, ?),
         fileBase64 = CASE WHEN fileBase64 = '' THEN ? ELSE fileBase64 END,
         status = CASE WHEN previous.receiptChanged THEN 'needs_review' ELSE status END,
         receiptId = CASE WHEN previous.receiptChanged THEN NULL ELSE receiptId END,
         matchReason = CASE WHEN previous.receiptChanged THEN ? ELSE matchReason END
     FROM (
       SELECT s.id, s.status = 'matched' AND NOT EXISTS (
         SELECT 1 FROM payment_receipts r WHERE r.id = s.receiptId AND r.fileSha256 = s.fileSha256
       ) AS receiptChanged
       FROM receipt_shared_submissions s
       WHERE ${sameUpload}
       ORDER BY s.id DESC
       LIMIT 1
     ) AS previous
     WHERE receipt_shared_submissions.id = previous.id
     RETURNING id, status`,
    [now, buffer.toString("base64"), "Documento reinviato dopo la rimozione o sostituzione della ricevuta. Verifica il file e conferma il cliente.", ...intent],
  );
  const previous = repeated.rows[0];
  if (!previous) {
    throw new Error("Non siamo riusciti a salvare il tuo bonifico. Riprova.");
  }
  if (previous.status === "rejected") {
    const error = new Error("Lo studio ha già scartato questo invio. Contattalo per verificare il documento.");
    error.statusCode = 409;
    throw error;
  }
  return Number(previous.id);
}

async function getSharedReceiptSubmission(
  submissionId,
  { includeFile = false } = {},
) {
  await ensureDb();
  const id = Number(submissionId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const fileColumn = includeFile ? "fileBase64" : "NULL AS fileBase64";
  const result = await exec(
    `SELECT
       id, status, filename, mimeType, ${fileColumn}, fileSha256, fileSize,
       note, competenceMonth, replaceExisting, nameNotOnDocument,
       declaredClientName, detectedPayerName, payerNameConfidence,
       matchStatus, matchConfidence, matchReason, candidateClients,
       extractionJson, matchedClientId, receiptId, error, ip, userAgent,
       createdAt, updatedAt, reviewedAt, reviewedByUserId, reviewedByUsername
     FROM receipt_shared_submissions
     WHERE id = ?
     LIMIT 1`,
    [id],
  );
  return result.rows.length
    ? mapSubmission(result.rows[0], { includeFile })
    : null;
}

async function listPendingSharedReceiptSubmissions() {
  await ensureDb();
  const result = await exec(
    `SELECT id, status, filename, competenceMonth, declaredClientName,
            detectedPayerName, matchReason, createdAt, error, retryAt, analysisAttempts
     FROM receipt_shared_submissions
     WHERE status IN ('processing', 'needs_review')
     ORDER BY updatedAt DESC, id DESC
     LIMIT 50`,
  );
  return result.rows;
}

async function updateSubmissionFields(submissionId, fields, { leaseAt } = {}) {
  const allowed = new Set([
    "status",
    "detectedPayerName",
    "payerNameConfidence",
    "matchStatus",
    "matchConfidence",
    "matchReason",
    "candidateClients",
    "extractionJson",
    "matchedClientId",
    "receiptId",
    "error",
    "updatedAt",
    "reviewedAt",
    "reviewedByUserId",
    "reviewedByUsername",
  ]);
  const sets = [];
  const args = [];
  for (const [key, rawValue] of Object.entries(fields || {})) {
    if (!allowed.has(key)) continue;
    let value = rawValue;
    if (key === "candidateClients" || key === "extractionJson") {
      value = jsonText(rawValue);
    }
    sets.push(`${key} = ?`);
    args.push(value);
  }
  if (!sets.some((set) => set.startsWith("updatedAt ="))) {
    sets.push("updatedAt = ?");
    args.push(new Date().toISOString());
  }
  if (!sets.length) return false;
  args.push(Number(submissionId));
  const leaseCondition = leaseAt ? " AND leaseAt = ? AND status = 'processing'" : "";
  if (leaseAt) args.push(leaseAt);
  const updated = await exec(
    `UPDATE receipt_shared_submissions SET ${sets.join(", ")} WHERE id = ?${leaseCondition}`,
    args,
  );
  return updated.rowsAffected > 0;
}

function canonicalAiJson(extraction) {
  if (!extraction || typeof extraction !== "object") return null;
  if (
    extraction.ai &&
    extraction.ai.extractionJson &&
    typeof extraction.ai.extractionJson === "object"
  ) {
    return extraction.ai.extractionJson;
  }
  if (
    extraction.metadata &&
    extraction.metadata.normalizedJson &&
    typeof extraction.metadata.normalizedJson === "object"
  ) {
    return extraction.metadata.normalizedJson;
  }
  return null;
}

function payerNameFromExtraction(extraction) {
  const canonical = canonicalAiJson(extraction);
  return String(
    canonical &&
      canonical.payer &&
      canonical.payer.name
      ? canonical.payer.name
      : "",
  ).trim();
}

function payerNameConfidenceFromExtraction(extraction) {
  const canonical = canonicalAiJson(extraction);
  const confidence =
    canonical &&
    canonical.confidence &&
    typeof canonical.confidence === "object"
      ? canonical.confidence
      : {};
  const explicit = Number(
    confidence.payer_name != null
      ? confidence.payer_name
      : confidence.payerName,
  );
  if (Number.isFinite(explicit)) return Math.max(0, Math.min(1, explicit));
  const overall = Number(confidence.overall);
  return Number.isFinite(overall) ? Math.max(0, Math.min(1, overall)) : 0;
}

function withAssociationMetadata(extraction, submission, association) {
  const base =
    extraction && typeof extraction === "object" ? extraction : {};
  const metadata =
    base.metadata && typeof base.metadata === "object" ? base.metadata : {};
  return {
    ...base,
    metadata: {
      ...metadata,
      clientAssociation: {
        sharedSubmissionId: Number(submission.id),
        source: String(association.source || ""),
        detectedPayerName: String(submission.detectedPayerName || ""),
        declaredClientName: String(submission.declaredClientName || ""),
        nameNotOnDocument: submission.nameNotOnDocument === true,
        matchConfidence:
          association.confidence == null
            ? null
            : Number(association.confidence),
        confirmedByUserId:
          association.actor && association.actor.userId != null
            ? Number(association.actor.userId)
            : null,
        confirmedByUsername:
          association.actor && association.actor.username
            ? String(association.actor.username)
            : "",
      },
    },
  };
}

async function promoteSharedReceiptSubmission({
  submissionId,
  clientId,
  source,
  confidence,
  forceReplace = false,
  actor,
}) {
  const submission = await getSharedReceiptSubmission(submissionId, {
    includeFile: true,
  });
  if (!submission) return { ok: false, error: "submission_not_found" };
  if (submission.status === "rejected") {
    return { ok: false, error: "submission_rejected" };
  }
  if (submission.receiptId && submission.status === "matched") {
    return {
      ok: true,
      alreadyPromoted: true,
      receiptId: Number(submission.receiptId),
      clientId: Number(submission.matchedClientId || clientId),
    };
  }

  const client = await findClientById(Number(submission.receiptId ? submission.matchedClientId : clientId));
  if (!client) return { ok: false, error: "client_not_found" };
  const existing = await findLatestPaymentReceiptByClientMonth(
    Number(client.id),
    submission.competenceMonth,
  );
  const shouldReplace =
    !!existing && (submission.replaceExisting === true || forceReplace === true);
  const { processReceiptAutomation, resolvePromotionReceiptCandidate } = require("./bankTransferService");
  let promotionInstallmentId = null;
  let newPromotion = false;
  if (!submission.receiptId && existing && !shouldReplace) {
    const { line } = await resolvePromotionReceiptCandidate({
      clientId: client.id, extraction: submission.extraction, month: submission.competenceMonth,
      receivedAt: submission.createdAt,
    });
    if (line?.id && !await promotions.getPromotionReceiptScope({ installmentId: line.id })) promotionInstallmentId = line.id;
    newPromotion = Boolean(line && !line.id);
  }
  if (!submission.receiptId && existing && !shouldReplace && !promotionInstallmentId && !newPromotion) {
    await updateSubmissionFields(submission.id, {
      status: "needs_review",
      matchStatus: "duplicate_month",
      matchedClientId: null,
      matchReason: `Per ${client.fullName} esiste gia una ricevuta per ${submission.competenceMonth}. Scegli esplicitamente se sostituirla.`,
    });
    return {
      ok: false,
      error: "receipt_duplicate_month",
      requiresReplace: true,
      existingReceipt: {
        id: Number(existing.id),
        filename: String(existing.filename || ""),
        createdAt: String(existing.createdAt || ""),
        competenceMonth: String(existing.competenceMonth || ""),
      },
      client,
    };
  }

  const filePayload = {
    sharedSubmissionId: submission.id,
    clientId: Number(client.id),
    filename: submission.filename,
    mimeType: submission.mimeType,
    fileBase64: submission.fileBase64,
    note: submission.note,
    createdAt: submission.createdAt || new Date().toISOString(),
    competenceMonth: submission.competenceMonth,
    promotionInstallmentId,
  };
  let receiptId = submission.receiptId;
  if (!receiptId && existing && shouldReplace) {
    const replaced = await replacePaymentReceiptUpload(existing.id, filePayload);
    if (!replaced) {
      return { ok: false, error: "receipt_replace_failed" };
    }
    receiptId = Number(existing.id);
  } else if (!receiptId) {
    try {
      receiptId = await insertReceipt(filePayload);
    } catch (error) {
      if (String(error && error.code) === "receipt_duplicate_month") {
        await updateSubmissionFields(submission.id, {
          status: "needs_review",
          matchStatus: "duplicate_month",
          matchReason:
            "Nel frattempo e' stata caricata un'altra ricevuta per lo stesso cliente e mese. Verifica prima di sostituire.",
        });
        return {
          ok: false,
          error: "receipt_duplicate_month",
          requiresReplace: true,
        };
      }
      throw error;
    }
  }

  const association = {
    source: String(source || "admin_confirmed"),
    confidence:
      confidence == null || !Number.isFinite(Number(confidence))
        ? null
        : Number(confidence),
    actor: actor || null,
  };
  const extraction = withAssociationMetadata(
    submission.extraction,
    submission,
    association,
  );

  let automation = null;
  let automationError = "";
  try {
    automation = await processReceiptAutomation({
      receiptId: Number(receiptId),
      actor: actor || { userId: null, username: "shared_receipt_portal" },
      preferStoredManual: false,
      extractionOverride: extraction,
    });
  } catch (error) {
    automationError = String(
      error && error.message ? error.message : error || "",
    ).slice(0, 1000);
  }

  const now = new Date().toISOString();
  await updateSubmissionFields(submission.id, {
    status: automationError ? "needs_review" : "matched",
    matchStatus:
      source === "document_ai" ? "auto_matched" : "admin_confirmed",
    matchConfidence: association.confidence,
    matchReason:
      source === "document_ai"
        ? "Cliente associato automaticamente dal nome presente nel documento."
        : "Cliente associato e confermato manualmente dallo studio.",
    matchedClientId: Number(client.id),
    receiptId: Number(receiptId),
    error: automationError,
    reviewedAt: source === "document_ai" ? null : now,
    reviewedByUserId:
      source === "document_ai" || !actor || actor.userId == null
        ? null
        : Number(actor.userId),
    reviewedByUsername:
      source === "document_ai" || !actor ? "" : String(actor.username || ""),
  });

  return {
    ok: true,
    receiptId: Number(receiptId),
    clientId: Number(client.id),
    client,
    replaced: !!(existing && shouldReplace),
    automation,
    automationError,
  };
}

async function analyzeAndRouteSharedReceiptSubmission({
  submissionId,
  actor,
}) {
  const now = new Date();
  const leaseAt = now.toISOString();
  const expired = new Date(now.getTime() - 3 * 60000).toISOString();
  const claimed = await exec(
    `UPDATE receipt_shared_submissions SET leaseAt = ?, analysisAttempts = analysisAttempts + 1
     WHERE id = ? AND status = 'processing' AND (leaseAt IS NULL OR leaseAt < ?)
     AND (retryAt IS NULL OR retryAt <= ?)
     AND (SELECT COUNT(*) FROM receipt_shared_submissions WHERE status = 'processing' AND leaseAt >= ?) < 4
     RETURNING analysisAttempts`, [leaseAt, Number(submissionId), expired, leaseAt, expired]);
  if (!claimed.rows.length) return { ok: true, skipped: true };
  const { analysisAttempts } = claimed.rows[0];
  const submission = await getSharedReceiptSubmission(submissionId, {
    includeFile: true,
  });
  if (!submission) return { ok: false, error: "submission_not_found" };

  let extraction;
  try {
    extraction = submission.extraction?.ai?.status === "done" && !submission.extraction.ai.retryable ? submission.extraction : await extractBankTransferEvidence({
      requirePayer: !submission.nameNotOnDocument,
      mimeType: submission.mimeType,
      filename: submission.filename,
      fileBuffer: Buffer.from(submission.fileBase64, "base64"),
    });
  } catch (error) {
    await updateSubmissionFields(submission.id, {
      status: "needs_review",
      matchStatus: "analysis_error",
      matchReason:
        "Analisi tecnica non completata. Il file e' salvo e deve essere associato manualmente.",
      error: String(error && error.message ? error.message : error).slice(0, 1000),
    }, { leaseAt });
    return { ok: false, error: "analysis_error" };
  }

  if (extraction.ai?.retryable && analysisAttempts < MAX_ANALYSIS_ATTEMPTS) {
    const waitSeconds = Math.max(60 * Number(analysisAttempts), Math.min(86400, extraction.ai.retryAfterSeconds || 0));
    await exec("UPDATE receipt_shared_submissions SET leaseAt = NULL, retryAt = ?, error = ? WHERE id = ? AND leaseAt = ? AND status = 'processing'",
      [new Date(Date.now() + 1000 * waitSeconds).toISOString(), extraction.error, submission.id, leaseAt]);
    return { ok: true, deferred: true };
  }
  const detectedPayerName = payerNameFromExtraction(extraction);
  const payerNameConfidence = payerNameConfidenceFromExtraction(extraction);
  const clients = await getClientsList({ sort: "name_asc" });
  const match = matchClientFromDocumentName({
    detectedName: detectedPayerName,
    declaredName: submission.declaredClientName,
    nameNotOnDocument: submission.nameNotOnDocument,
    payerNameConfidence,
    clients,
  });

  const saved = await updateSubmissionFields(submission.id, {
    status: match.autoMatch ? "processing" : "needs_review",
    detectedPayerName,
    payerNameConfidence,
    matchStatus: match.status,
    matchConfidence: match.confidence,
    matchReason: match.reason,
    candidateClients: match.candidates,
    extractionJson: extraction,
    error: String(extraction.error || ""),
  }, { leaseAt });
  if (!saved) return { ok: true, skipped: true };

  if (!match.autoMatch || !match.matchedClient) {
    return {
      ok: true,
      matched: false,
      submissionId: Number(submission.id),
      match,
    };
  }

  const promoted = await promoteSharedReceiptSubmission({
    submissionId: Number(submission.id),
    clientId: Number(match.matchedClient.id),
    source: "document_ai",
    confidence: match.confidence,
    forceReplace: false,
    actor: actor || { userId: null, username: "shared_receipt_portal" },
  });
  return {
    ok: true,
    matched: !!promoted.ok,
    submissionId: Number(submission.id),
    match,
    promoted,
  };
}

// waitForRetries keeps the caller alive until deferred analyses are due, within the budget.
async function recoverSharedReceipts({ onProcessed, budgetMs = 80000, waitForRetries = false } = {}) {
  await ensureDb();
  const deadline = Date.now() + budgetMs;
  let processed = 0;
  do {
    const now = Date.now();
    const rows = await exec(
      `SELECT id FROM receipt_shared_submissions WHERE status = 'processing'
       AND (leaseAt IS NULL OR leaseAt < ?) AND (retryAt IS NULL OR retryAt <= ?)
       ORDER BY id LIMIT 4`, [new Date(now - 180000).toISOString(), new Date(now).toISOString()]);
    if (!rows.rows.length) {
      if (!waitForRetries) break;
      const next = await exec(
        `SELECT MIN(retryAt) AS retryAt FROM receipt_shared_submissions
         WHERE status = 'processing' AND leaseAt IS NULL AND retryAt > ?`, [new Date(now).toISOString()]);
      const dueAt = Date.parse(next.rows[0]?.retryAt || "");
      // Leave room for one Groq analysis after waking up.
      if (!Number.isFinite(dueAt) || dueAt + 30_000 > deadline) break;
      await delay(dueAt - Date.now() + 250);
      continue;
    }
    const batch = await Promise.all(rows.rows.map(async row => {
      const submissionId = Number(row.id);
      const result = await analyzeAndRouteSharedReceiptSubmission({ submissionId });
      if (!result.skipped && !result.deferred && onProcessed) {
        await onProcessed({ submissionId, matchedClient: result.promoted?.client });
      }
      return !result.skipped;
    }));
    const count = batch.filter(Boolean).length;
    if (!count) {
      // Rows exist but another run holds them: check again shortly.
      if (!waitForRetries || Date.now() + 5_000 >= deadline) break;
      await delay(5_000);
    }
    processed += count;
  } while (Date.now() < deadline);
  return processed;
}

// Retention (see /privacy): IP and browser data for 6 months; the inbox copy of a
// document already registered or rejected for 6 months (the hash stays for duplicates).
const NETWORK_DATA_RETENTION_DAYS = 183;

async function purgeUploadNetworkData(now = Date.now()) {
  await ensureDb();
  const cutoff = new Date(now - NETWORK_DATA_RETENTION_DAYS * 86_400_000).toISOString();
  const results = await Promise.all([
    exec(`UPDATE receipt_shared_submissions SET ip = '', userAgent = ''
          WHERE createdAt < ? AND (COALESCE(ip, '') <> '' OR COALESCE(userAgent, '') <> '')`, [cutoff]),
    exec(`UPDATE receipt_shared_submissions SET fileBase64 = ''
          WHERE updatedAt < ? AND fileBase64 <> '' AND (status = 'rejected' OR (status = 'matched' AND receiptId IS NOT NULL))`, [cutoff]),
    exec(`UPDATE receipt_upload_audit SET ip = NULL, user_agent = NULL
          WHERE created_at < ? AND (ip IS NOT NULL OR user_agent IS NOT NULL)`, [cutoff]),
    exec(`UPDATE receipt_upload_grants SET ip = NULL, user_agent = NULL
          WHERE created_at < ? AND (ip IS NOT NULL OR user_agent IS NOT NULL)`, [cutoff]),
  ]);
  return results.reduce((sum, result) => sum + Number(result.rowsAffected || 0), 0);
}

async function confirmSharedReceiptSubmissionClient({
  submissionId,
  clientId,
  replaceExisting,
  actor,
}) {
  const submission = await getSharedReceiptSubmission(submissionId, {
    includeFile: false,
  });
  if (!submission) return { ok: false, error: "submission_not_found" };
  return promoteSharedReceiptSubmission({
    submissionId: Number(submission.id),
    clientId: Number(clientId),
    source: "admin_confirmed",
    confidence: submission.matchConfidence,
    forceReplace: replaceExisting === true,
    actor,
  });
}

async function rejectSharedReceiptSubmission({ submissionId, reason, actor }) {
  const submission = await getSharedReceiptSubmission(submissionId);
  if (!submission) return { ok: false, error: "submission_not_found" };
  if (submission.receiptId) {
    return { ok: false, error: "submission_already_promoted" };
  }
  const now = new Date().toISOString();
  await updateSubmissionFields(submission.id, {
    status: "rejected",
    matchStatus: "rejected",
    matchReason:
      String(reason || "").trim().slice(0, 500) ||
      "Invio scartato manualmente dallo studio.",
    reviewedAt: now,
    reviewedByUserId:
      actor && actor.userId != null ? Number(actor.userId) : null,
    reviewedByUsername: actor ? String(actor.username || "") : "",
  });
  return { ok: true };
}

module.exports = {
  recoverSharedReceipts,
  purgeUploadNetworkData,
  getSharedReceiptUploadToken,
  isValidSharedReceiptUploadToken,
  buildSharedReceiptUploadUrl,
  createSharedReceiptSubmission,
  getSharedReceiptSubmission,
  listPendingSharedReceiptSubmissions,
  analyzeAndRouteSharedReceiptSubmission,
  confirmSharedReceiptSubmissionClient,
  rejectSharedReceiptSubmission,
};
