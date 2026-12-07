const crypto = require("crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const analysisLease = new AsyncLocalStorage();
const ANALYSIS_LEASE_MS = 6 * 60 * 1000;
const dayjs = require("dayjs");
const { normalizePaymentMonth, paymentMonth, paymentsPaidThrough } = require("./paymentCompetence");

const {
  exec,
  promotions,
  insertPayment,
  findPaymentByIdempotencyToken,
  getPaymentById,
  getPaymentsByClientId,
  getClientsList,
  getFullClientById,
  updateClientFields,
  insertPaymentAudit,
  getPaymentAuditLog,
  linkPaymentToReceipt,
} = require("./store");
const { parseAmountToken } = require("./bankTransferParser");
const { normalizeDateToIso } = require("./bankTransferAiUtils");
const { extractBankTransferEvidence } = require("./bankTransferExtraction");
const { deriveClientServiceSummary } = require("./paymentServiceSplit");
const { todayISO } = require("./helpers");
const { isSelectableInstructor } = require("./instructors");
const { getPriceList } = require("./priceList");
const { resolveAssistedPaymentPricing } = require("./assistedPaymentPricing");

const IMPORT_STATUSES = new Set([
  "draft",
  "in_analysis",
  "ready_for_review",
  "completed",
  "partially_completed",
  "cancelled",
  "partially_failed",
]);

const ITEM_STATUSES = new Set([
  "pending",
  "analyzing",
  "ready",
  "needs_review",
  "possible_duplicate",
  "linkable_existing",
  "inserted",
  "ignored",
  "failed",
  "cancelled",
]);
const CLOSED_IMPORT_STATUSES = new Set(["completed", "cancelled"]);

const PAYMENT_METHODS = new Set(["cash", "card", "transfer", "other"]);
const ALLOWED_RECEIPT_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
]);

const MAX_TEXT_LINES = clampInt(
  process.env.ASSISTED_PAYMENTS_MAX_TEXT_LINES,
  200,
  1,
  1000,
);
const MAX_FILES = clampInt(
  process.env.ASSISTED_PAYMENTS_MAX_FILES,
  20,
  1,
  80,
);
const MAX_FILE_BYTES = clampInt(
  process.env.ASSISTED_PAYMENTS_MAX_FILE_BYTES,
  Number(process.env.RECEIPT_UPLOAD_MAX_BYTES || 5 * 1024 * 1024),
  64 * 1024,
  25 * 1024 * 1024,
);
const MAX_AI_RETRIES = clampInt(
  process.env.ASSISTED_PAYMENTS_MAX_RETRIES,
  2,
  0,
  5,
);
const WORKER_CONCURRENCY = clampInt(
  process.env.ASSISTED_PAYMENTS_WORKER_CONCURRENCY,
  1,
  1,
  4,
);
const WORKER_BATCH_SIZE = clampInt(
  process.env.ASSISTED_PAYMENTS_WORKER_BATCH_SIZE,
  20,
  1,
  50,
);

let workerActive = 0;
const queuedImports = new Set();

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function toNum(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toNullNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toStr(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  return String(value);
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

function jsonText(value) {
  if (value == null) return null;
  try {
    return JSON.stringify(value);
  } catch (_) {
    return null;
  }
}

function normalizeStatus(value, allowed, fallback) {
  const raw = String(value || "").trim();
  return allowed.has(raw) ? raw : fallback;
}

function normalizeMethod(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (PAYMENT_METHODS.has(raw)) return raw;
  if (!raw) return "";
  if (["contanti", "contante", "cash"].includes(raw)) return "cash";
  if (["carta", "card", "pos", "bancomat"].includes(raw)) return "card";
  if (["bonifico", "transfer", "bank_transfer"].includes(raw)) return "transfer";
  if (["altro", "other"].includes(raw)) return "other";
  return "";
}

function normalizeName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a, b) {
  const s = String(a || "");
  const t = String(b || "");
  if (s === t) return 0;
  if (!s) return t.length;
  if (!t) return s.length;
  const prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  const curr = Array(t.length + 1).fill(0);
  for (let i = 1; i <= s.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= t.length; j += 1) prev[j] = curr[j];
  }
  return prev[t.length];
}

function tokenSimilarity(a, b) {
  const x = String(a || "");
  const y = String(b || "");
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length >= 3 && y.length >= 3 && (x.startsWith(y) || y.startsWith(x))) {
    return 0.86;
  }
  const maxLen = Math.max(x.length, y.length);
  const dist = levenshtein(x, y);
  return Math.max(0, 1 - dist / maxLen);
}

function scoreClientName(query, clientName) {
  const q = normalizeName(query);
  const n = normalizeName(clientName);
  if (!q || !n) return 0;
  if (q === n) return 1;
  if (n.includes(q) || q.includes(n)) return q.length >= 4 ? 0.94 : 0.72;

  const qTokens = q.split(" ").filter((t) => t.length >= 2);
  const nTokens = n.split(" ").filter((t) => t.length >= 2);
  if (!qTokens.length || !nTokens.length) return 0;

  let total = 0;
  for (const qt of qTokens) {
    let best = 0;
    for (const nt of nTokens) {
      best = Math.max(best, tokenSimilarity(qt, nt));
    }
    total += best;
  }
  const avg = total / qTokens.length;
  const coverage = Math.min(1, qTokens.length / Math.max(1, nTokens.length));
  return Math.max(0, Math.min(0.98, avg * (0.74 + coverage * 0.26)));
}

function sourceLabelForFile(mimeType, filename) {
  const mime = String(mimeType || "").toLowerCase();
  const name = String(filename || "").toLowerCase();
  if (mime === "application/pdf" || name.endsWith(".pdf")) return "PDF caricato manualmente";
  if (mime.startsWith("image/")) return "immagine caricata manualmente";
  return "file caricato manualmente";
}

function paymentMethodLabel(method) {
  return (
    {
      cash: "Contanti",
      card: "Carta",
      transfer: "Bonifico",
      other: "Altro",
    }[String(method || "")] || "-"
  );
}

function itemStatusLabel(status) {
  return (
    {
      pending: "in attesa",
      analyzing: "in analisi",
      ready: "pronto da inserire",
      needs_review: "da verificare",
      possible_duplicate: "possibile duplicato",
      linkable_existing: "collegabile a pagamento esistente",
      inserted: "inserito",
      ignored: "ignorato",
      failed: "fallito",
      cancelled: "interrotto",
    }[String(status || "")] || String(status || "-")
  );
}

function importStatusLabel(status) {
  return (
    {
      draft: "bozza importazione",
      in_analysis: "in analisi",
      ready_for_review: "pronta per revisione",
      completed: "completata",
      partially_completed: "completata parzialmente",
      cancelled: "annullata",
      partially_failed: "fallita parzialmente",
    }[String(status || "")] || String(status || "-")
  );
}

function actionLabel(action) {
  return (
    {
      create_payment: "crea nuovo pagamento",
      link_existing: "collega a pagamento esistente",
      ignore: "ignora",
      review: "manda in revisione manuale",
    }[String(action || "")] || "da decidere"
  );
}

function mapImport(row) {
  if (!row) return null;
  return {
    id: toNum(row.id),
    status: normalizeStatus(row.status, IMPORT_STATUSES, "draft"),
    statusLabel: importStatusLabel(row.status),
    sourceMode: toStr(row.sourceMode || "mixed"),
    inputText: toStr(row.inputText || ""),
    createdByUserId: row.createdByUserId == null ? null : toNum(row.createdByUserId),
    createdByUsername: toStr(row.createdByUsername || ""),
    createdAt: toStr(row.createdAt || ""),
    updatedAt: toStr(row.updatedAt || ""),
    completedAt: row.completedAt == null ? null : toStr(row.completedAt),
    cancelledAt: row.cancelledAt == null ? null : toStr(row.cancelledAt),
    error: toStr(row.error || ""),
    metadata: parseJson(row.metadata, {}),
  };
}

function mapItem(row, { includeFile = false } = {}) {
  if (!row) return null;
  const status = normalizeStatus(row.status, ITEM_STATUSES, "pending");
  const action = toStr(row.proposedAction || "");
  return {
    id: toNum(row.id),
    importId: toNum(row.importId),
    kind: toStr(row.kind || "text"),
    sourceLabel: toStr(row.sourceLabel || ""),
    status,
    statusLabel: itemStatusLabel(status),
    proposedAction: action,
    actionLabel: actionLabel(action),
    originalText: toStr(row.originalText || ""),
    filename: toStr(row.filename || ""),
    mimeType: toStr(row.mimeType || ""),
    fileBase64: includeFile ? toStr(row.fileBase64 || "") : "",
    fileSha256: toStr(row.fileSha256 || ""),
    fileSize: row.fileSize == null ? null : toNum(row.fileSize),
    receiptId: row.receiptId == null ? null : toNum(row.receiptId),
    clientId: row.clientId == null ? null : toNum(row.clientId),
    clientNameSnapshot: toStr(row.clientNameSnapshot || ""),
    amountCents: row.amountCents == null ? null : toNum(row.amountCents),
    method: toStr(row.method || ""),
    methodLabel: paymentMethodLabel(row.method),
    paymentDate: row.paymentDate == null ? null : toStr(row.paymentDate),
    notes: toStr(row.notes || ""),
    confidence: row.confidence == null ? 0 : Number(row.confidence || 0),
    warnings: parseJson(row.warnings, []),
    candidateClients: parseJson(row.candidateClients, []),
    duplicates: parseJson(row.duplicates, []),
    extractedData: parseJson(row.extractedData, {}),
    decision: parseJson(row.decision, {}),
    createdPaymentId:
      row.createdPaymentId == null ? null : toNum(row.createdPaymentId),
    linkedPaymentId:
      row.linkedPaymentId == null ? null : toNum(row.linkedPaymentId),
    error: toStr(row.error || ""),
    attempts: toNum(row.attempts, 0),
    lockedAt: row.lockedAt == null ? null : toStr(row.lockedAt),
    analyzedAt: row.analyzedAt == null ? null : toStr(row.analyzedAt),
    confirmedAt: row.confirmedAt == null ? null : toStr(row.confirmedAt),
    confirmedByUserId:
      row.confirmedByUserId == null ? null : toNum(row.confirmedByUserId),
    createdAt: toStr(row.createdAt || ""),
    updatedAt: toStr(row.updatedAt || ""),
  };
}

async function createImportRow({ sourceMode, inputText, actor, metadata }) {
  const now = new Date().toISOString();
  const result = await exec(
    `INSERT INTO payment_assisted_imports(
       status, sourceMode, inputText, createdByUserId, createdByUsername,
       createdAt, updatedAt, completedAt, cancelledAt, error, metadata
     ) VALUES('draft', ?, ?, ?, ?, ?, ?, NULL, NULL, '', ?)`,
    [
      String(sourceMode || "mixed"),
      String(inputText || ""),
      actor && actor.userId != null ? Number(actor.userId) : null,
      actor && actor.username ? String(actor.username) : "",
      now,
      now,
      jsonText(metadata || {}),
    ],
  );
  const id = toNum(result && result.lastInsertRowid, 0);
  if (id > 0) return id;
  const fallback = await exec(
    "SELECT id FROM payment_assisted_imports ORDER BY id DESC LIMIT 1",
  );
  return toNum(fallback.rows[0] && fallback.rows[0].id, 0);
}

async function insertItemRow(item) {
  const now = new Date().toISOString();
  const result = await exec(
    `INSERT INTO payment_assisted_import_items(
       importId, kind, sourceLabel, status, proposedAction, originalText,
       filename, mimeType, fileBase64, fileSha256, fileSize, receiptId,
       clientId, clientNameSnapshot, amountCents, method, paymentDate, notes,
       confidence, warnings, candidateClients, duplicates, extractedData,
       decision, createdPaymentId, linkedPaymentId, error, attempts, lockedAt,
       analyzedAt, confirmedAt, confirmedByUserId, createdAt, updatedAt
     ) VALUES(
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     )`,
    [
      Number(item.importId),
      String(item.kind || "text"),
      String(item.sourceLabel || ""),
      normalizeStatus(item.status, ITEM_STATUSES, "pending"),
      String(item.proposedAction || ""),
      String(item.originalText || ""),
      item.filename ? String(item.filename) : null,
      item.mimeType ? String(item.mimeType) : null,
      item.fileBase64 ? String(item.fileBase64) : null,
      item.fileSha256 ? String(item.fileSha256) : null,
      item.fileSize == null ? null : Number(item.fileSize),
      item.receiptId == null ? null : Number(item.receiptId),
      item.clientId == null ? null : Number(item.clientId),
      String(item.clientNameSnapshot || ""),
      item.amountCents == null ? null : Number(item.amountCents),
      item.method ? String(item.method) : null,
      item.paymentDate ? String(item.paymentDate) : null,
      String(item.notes || ""),
      item.confidence == null ? null : Number(item.confidence),
      jsonText(item.warnings || []),
      jsonText(item.candidateClients || []),
      jsonText(item.duplicates || []),
      jsonText(item.extractedData || {}),
      jsonText(item.decision || {}),
      item.createdPaymentId == null ? null : Number(item.createdPaymentId),
      item.linkedPaymentId == null ? null : Number(item.linkedPaymentId),
      String(item.error || ""),
      item.attempts == null ? 0 : Number(item.attempts),
      item.lockedAt ? String(item.lockedAt) : null,
      item.analyzedAt ? String(item.analyzedAt) : null,
      item.confirmedAt ? String(item.confirmedAt) : null,
      item.confirmedByUserId == null ? null : Number(item.confirmedByUserId),
      now,
      now,
    ],
  );
  return toNum(result && result.lastInsertRowid, 0);
}

async function updateImportFields(importId, fields) {
  const allowed = new Set([
    "status",
    "sourceMode",
    "inputText",
    "updatedAt",
    "completedAt",
    "cancelledAt",
    "error",
    "metadata",
  ]);
  const sets = [];
  const args = [];
  for (const [key, rawValue] of Object.entries(fields || {})) {
    if (!allowed.has(key)) continue;
    let value = rawValue;
    if (key === "status") value = normalizeStatus(value, IMPORT_STATUSES, "draft");
    if (key === "metadata") value = jsonText(value);
    sets.push(`${key} = ?`);
    args.push(value);
  }
  if (!sets.includes("updatedAt = ?")) {
    sets.push("updatedAt = ?");
    args.push(new Date().toISOString());
  }
  if (!sets.length) return false;
  args.push(Number(importId));
  await exec(
    `UPDATE payment_assisted_imports SET ${sets.join(", ")} WHERE id = ?`,
    args,
  );
  return true;
}

async function updateItemFields(itemId, fields) {
  const allowed = new Set([
    "status",
    "proposedAction",
    "sourceLabel",
    "originalText",
    "filename",
    "mimeType",
    "fileBase64",
    "fileSha256",
    "fileSize",
    "receiptId",
    "clientId",
    "clientNameSnapshot",
    "amountCents",
    "method",
    "paymentDate",
    "notes",
    "confidence",
    "warnings",
    "candidateClients",
    "duplicates",
    "extractedData",
    "decision",
    "createdPaymentId",
    "linkedPaymentId",
    "error",
    "attempts",
    "lockedAt",
    "analyzedAt",
    "confirmedAt",
    "confirmedByUserId",
    "updatedAt",
  ]);
  const jsonFields = new Set([
    "warnings",
    "candidateClients",
    "duplicates",
    "extractedData",
    "decision",
  ]);
  const sets = [];
  const args = [];
  for (const [key, rawValue] of Object.entries(fields || {})) {
    if (!allowed.has(key)) continue;
    let value = rawValue;
    if (key === "status") value = normalizeStatus(value, ITEM_STATUSES, "needs_review");
    if (jsonFields.has(key)) value = jsonText(value);
    sets.push(`${key} = ?`);
    args.push(value);
  }
  if (!sets.includes("updatedAt = ?")) {
    sets.push("updatedAt = ?");
    args.push(new Date().toISOString());
  }
  if (!sets.length) return false;
  args.push(Number(itemId));
  const lease = analysisLease.getStore();
  let guard = "";
  if (lease) {
    guard = ` AND status = 'analyzing' AND lockedAt = ?
      AND EXISTS (SELECT 1 FROM payment_assisted_imports i
        WHERE i.id = importId AND i.status NOT IN ('cancelled', 'completed'))`;
    args.push(lease.lockedAt);
    sets.push("lockedAt = NULL");
  }
  await exec(
    `UPDATE payment_assisted_import_items SET ${sets.join(", ")} WHERE id = ?${guard}`,
    args,
  );
  return true;
}

async function getAssistedImport(importId) {
  const result = await exec(
    "SELECT * FROM payment_assisted_imports WHERE id = ? LIMIT 1",
    [Number(importId)],
  );
  return result.rows.length ? mapImport(result.rows[0]) : null;
}

async function listAssistedImports({ limit = 25 } = {}) {
  const result = await exec(
    `SELECT
       i.*,
       COUNT(it.id) AS itemCount,
       SUM(CASE WHEN it.status = 'pending' THEN 1 ELSE 0 END) AS pendingCount,
       SUM(CASE WHEN it.status = 'analyzing' THEN 1 ELSE 0 END) AS analyzingCount,
       SUM(CASE WHEN it.status = 'ready' THEN 1 ELSE 0 END) AS readyCount,
       SUM(CASE WHEN it.status = 'possible_duplicate' THEN 1 ELSE 0 END) AS duplicateCount,
       SUM(CASE WHEN it.status = 'needs_review' THEN 1 ELSE 0 END) AS reviewCount,
       SUM(CASE WHEN it.status = 'failed' THEN 1 ELSE 0 END) AS failedCount,
       SUM(CASE WHEN it.status = 'inserted' THEN 1 ELSE 0 END) AS insertedCount,
       SUM(CASE WHEN it.status = 'ignored' THEN 1 ELSE 0 END) AS ignoredCount,
       SUM(CASE WHEN it.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelledCount
     FROM payment_assisted_imports i
     LEFT JOIN payment_assisted_import_items it ON it.importId = i.id
     GROUP BY i.id
     ORDER BY i.updatedAt DESC, i.id DESC
     LIMIT ?`,
    [Math.max(1, Math.min(100, Number(limit) || 25))],
  );
  return result.rows.map((row) => ({
    ...mapImport(row),
    counters: countersFromRow(row),
  }));
}

function countersFromRow(row) {
  return {
    total: toNum(row.itemCount, 0),
    pending: toNum(row.pendingCount, 0),
    analyzing: toNum(row.analyzingCount, 0),
    ready: toNum(row.readyCount, 0),
    duplicate: toNum(row.duplicateCount, 0),
    review: toNum(row.reviewCount, 0),
    failed: toNum(row.failedCount, 0),
    inserted: toNum(row.insertedCount, 0),
    ignored: toNum(row.ignoredCount, 0),
    cancelled: toNum(row.cancelledCount, 0),
  };
}

async function getImportCounters(importId) {
  const result = await exec(
    `SELECT
       COUNT(*) AS itemCount,
       SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pendingCount,
       SUM(CASE WHEN status = 'analyzing' THEN 1 ELSE 0 END) AS analyzingCount,
       SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS readyCount,
       SUM(CASE WHEN status = 'possible_duplicate' THEN 1 ELSE 0 END) AS duplicateCount,
       SUM(CASE WHEN status = 'needs_review' THEN 1 ELSE 0 END) AS reviewCount,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failedCount,
       SUM(CASE WHEN status = 'inserted' THEN 1 ELSE 0 END) AS insertedCount,
       SUM(CASE WHEN status = 'ignored' THEN 1 ELSE 0 END) AS ignoredCount,
       SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelledCount
     FROM payment_assisted_import_items
     WHERE importId = ?`,
    [Number(importId)],
  );
  return countersFromRow(result.rows[0] || {});
}

async function listImportItems(importId, { includeFile = false } = {}) {
  const selectFile = includeFile ? "fileBase64" : "NULL AS fileBase64";
  const result = await exec(
    `SELECT
       id, importId, kind, sourceLabel, status, proposedAction, originalText,
       filename, mimeType, ${selectFile}, fileSha256, fileSize, receiptId,
       clientId, clientNameSnapshot, amountCents, method, paymentDate, notes,
       confidence, warnings, candidateClients, duplicates, extractedData,
       decision, createdPaymentId, linkedPaymentId, error, attempts, lockedAt,
       analyzedAt, confirmedAt, confirmedByUserId, createdAt, updatedAt
     FROM payment_assisted_import_items
     WHERE importId = ?
     ORDER BY id ASC`,
    [Number(importId)],
  );
  return result.rows.map((row) => mapItem(row, { includeFile }));
}

async function getItem(itemId, { includeFile = false } = {}) {
  const selectFile = includeFile ? "fileBase64" : "NULL AS fileBase64";
  const result = await exec(
    `SELECT
       id, importId, kind, sourceLabel, status, proposedAction, originalText,
       filename, mimeType, ${selectFile}, fileSha256, fileSize, receiptId,
       clientId, clientNameSnapshot, amountCents, method, paymentDate, notes,
       confidence, warnings, candidateClients, duplicates, extractedData,
       decision, createdPaymentId, linkedPaymentId, error, attempts, lockedAt,
       analyzedAt, confirmedAt, confirmedByUserId, createdAt, updatedAt
     FROM payment_assisted_import_items
     WHERE id = ?
     LIMIT 1`,
    [Number(itemId)],
  );
  return result.rows.length ? mapItem(result.rows[0], { includeFile }) : null;
}

function detectContextMethod(text) {
  const raw = String(text || "").toLowerCase();
  if (/(tutti|questi|queste|lista|righe)[^\n]{0,80}(contanti|contante|cash|contabti)/i.test(raw)) {
    return "cash";
  }
  if (/(tutti|questi|queste|lista|righe)[^\n]{0,80}(bonifico|bonifici)/i.test(raw)) {
    return "transfer";
  }
  if (/(tutti|questi|queste|lista|righe)[^\n]{0,80}(carta|pos|bancomat)/i.test(raw)) {
    return "card";
  }
  return "";
}

function looksLikeContextOnly(line) {
  const raw = String(line || "").toLowerCase();
  if (!raw.trim()) return true;
  if (/(tutti|questi|queste)[^\n]{0,80}(contanti|contante|cash|bonifico|bonifici|carta|pos)/i.test(raw)) {
    return true;
  }
  return false;
}

function splitTextLines(text) {
  const rawLines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const rows = [];
  for (const line of rawLines) {
    if (looksLikeContextOnly(line)) continue;
    rows.push(line);
    if (rows.length > MAX_TEXT_LINES) throw new Error(`Troppe righe: massimo ${MAX_TEXT_LINES} per importazione.`);
  }
  return rows;
}

function fileHash(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function validateUploadFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length) {
    return { ok: false, error: "File vuoto o non valido." };
  }
  const mimeType = String(file.mimetype || "").toLowerCase().trim();
  if (!ALLOWED_RECEIPT_MIME_TYPES.has(mimeType)) {
    return { ok: false, error: "Tipo file non supportato." };
  }
  if (file.buffer.length > MAX_FILE_BYTES) {
    return {
      ok: false,
      error: `File troppo grande (max ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB).`,
    };
  }
  return { ok: true };
}

async function createAssistedImport({ inputText, files, defaultDate, defaultMethod, actor }) {
  const text = String(inputText || "").trim();
  const uploadFiles = Array.isArray(files) ? files : [];
  if (uploadFiles.length > MAX_FILES) throw new Error(`Troppi file: massimo ${MAX_FILES}.`);
  const validFiles = [];
  const rejectedFiles = [];

  for (const file of uploadFiles) {
    const validation = validateUploadFile(file);
    if (!validation.ok) {
      rejectedFiles.push({
        filename: String(file && file.originalname ? file.originalname : "file"),
        error: validation.error,
      });
      continue;
    }
    validFiles.push(file);
  }

  const textLines = splitTextLines(text);
  if (!textLines.length && !validFiles.length && !rejectedFiles.length) {
    const err = new Error("Inserisci testo oppure carica almeno un file.");
    err.statusCode = 400;
    throw err;
  }

  const contextMethod = normalizeMethod(defaultMethod) || detectContextMethod(text);
  const safeDefaultDate =
    normalizeDateToIso(defaultDate) || todayISO();
  const sourceMode =
    textLines.length && validFiles.length
      ? "mixed"
      : textLines.length
        ? "text"
        : "files";

  const importId = await createImportRow({
    sourceMode,
    inputText: text,
    actor,
    metadata: {
      defaultDate: safeDefaultDate,
      defaultMethod: contextMethod,
      defaultMethodSource: normalizeMethod(defaultMethod)
        ? "user"
        : contextMethod
          ? "text_context"
          : "",
      rejectedFiles,
      limits: {
        maxTextLines: MAX_TEXT_LINES,
        maxFiles: MAX_FILES,
        maxFileBytes: MAX_FILE_BYTES,
      },
    },
  });

  for (let i = 0; i < textLines.length; i += 1) {
    await insertItemRow({
      importId,
      kind: "text",
      sourceLabel: "testo incollato",
      status: "pending",
      originalText: textLines[i],
      extractedData: {
        lineNumber: i + 1,
        defaultDate: safeDefaultDate,
        contextMethod,
      },
    });
  }

  for (const file of validFiles) {
    const buffer = file.buffer;
    const sha = fileHash(buffer);
    await insertItemRow({
      importId,
      kind: "file",
      sourceLabel: sourceLabelForFile(file.mimetype, file.originalname),
      status: "pending",
      filename: String(file.originalname || "ricevuta"),
      mimeType: String(file.mimetype || "").toLowerCase(),
      fileBase64: buffer.toString("base64"),
      fileSha256: sha,
      fileSize: Number(buffer.length),
      method: "transfer",
      extractedData: {
        fileSha256: sha,
        defaultDate: safeDefaultDate,
      },
    });
  }

  for (const rejected of rejectedFiles) {
    await insertItemRow({
      importId,
      kind: "file",
      sourceLabel: "file caricato manualmente",
      status: "failed",
      filename: rejected.filename,
      error: rejected.error,
      warnings: [rejected.error],
    });
  }

  await updateImportFields(importId, { status: "in_analysis" });
  scheduleImportProcessing(importId);
  return importId;
}

function parseStrictAmount(raw) {
  const text = String(raw || '').trim().replace(/^(?:€|EUR)\s*/i, '').replace(/\s*(?:€|EUR)$/i, '');
  if (!/^(?:\d{1,6}(?:[.,]\d{1,2})?|\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?)$/.test(text)) return null;
  return parseAmountToken(/\.\d{3}(?:\.|,|$)/.test(text) ? text.replace(/\./g, '') : text);
}

function extractAmountFromLine(line) {
  const withoutDates = String(line || "").replace(
    /\b(?:[0-3]?\d[\/\-.][01]?\d[\/\-.](?:19|20)?\d{2}|(?:19|20)\d{2}[\/\-.][01]?\d[\/\-.][0-3]?\d)\b/g,
    " ",
  );
  const rx = /(?<![\w.,])(-?(?:\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d{1,6}(?:[.,]\d{1,2})?))(?![\w.,])/g;
  let best = null;
  let match;
  while ((match = rx.exec(withoutDates))) {
    const raw = match[1];
    if (/^(19|20)\d{2}$/.test(raw)) continue;
    const cents = parseStrictAmount(raw);
    if (!Number.isFinite(cents) || cents <= 0) return null;
    if (cents > 1000000) continue;
    if (best) return null; // More than one amount needs an explicit manual choice.
    best = {
      raw,
      cents,
      start: match.index,
      end: match.index + raw.length,
    };
  }
  return best;
}

function extractDateFromText(text) {
  const raw = String(text || "");
  const match = raw.match(
    /\b(?:[0-3]?\d[\/\-.][01]?\d[\/\-.](?:19|20)?\d{2}|(?:19|20)\d{2}[\/\-.][01]?\d[\/\-.][0-3]?\d)\b/,
  );
  if (!match) return null;
  return normalizeDateToIso(match[0]);
}

function detectMethodFromLine(line, contextMethod) {
  const raw = String(line || "").toLowerCase();
  if (/\b(bonifico|bonifici|transfer|trn|cro)\b/.test(raw)) {
    return { method: "transfer", confidence: 0.9, source: "line" };
  }
  if (/\b(carta|card|pos|bancomat)\b/.test(raw)) {
    return { method: "card", confidence: 0.9, source: "line" };
  }
  if (/\b(contanti|contante|cash)\b/.test(raw)) {
    return { method: "cash", confidence: 0.92, source: "line" };
  }
  const tokens = normalizeName(raw).split(" ");
  for (const token of tokens) {
    if (tokenSimilarity(token, "contanti") >= 0.72) {
      return { method: "cash", confidence: 0.78, source: "line_fuzzy" };
    }
  }
  if (contextMethod) {
    return { method: contextMethod, confidence: 0.78, source: "context" };
  }
  if (/\b(pagat[oaie]?|saldo|ok|fatto|fatta)\b/.test(raw)) {
    return { method: "", confidence: 0.35, source: "generic_paid" };
  }
  return { method: "", confidence: 0, source: "" };
}

function removeKnownTokensFromLine(line, amountRaw) {
  let cleaned = String(line || "");
  if (amountRaw) {
    cleaned = cleaned.replace(new RegExp(`\\b${escapeRegex(amountRaw)}\\b`, "i"), " ");
  }
  cleaned = cleaned
    .replace(/\b(?:ha|euro|eur|pagat[oaie]?|pagamento|saldo|ok|fatto|fatta|contanti|contante|contabti|cash|bonifico|bonifici|transfer|carta|card|pos|bancomat)\b/gi, " ")
    .replace(
      /\b(?:[0-3]?\d[\/\-.][01]?\d[\/\-.](?:19|20)?\d{2}|(?:19|20)\d{2}[\/\-.][01]?\d[\/\-.][0-3]?\d)\b/g,
      " ",
    )
    .replace(/[€]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rankClientCandidates(query, clients) {
  const ranked = [];
  for (const client of clients || []) {
    const score = scoreClientName(query, client.fullName || "");
    if (score < 0.35) continue;
    ranked.push({
      id: Number(client.id),
      fullName: String(client.fullName || ""),
      phone: String(client.phone || ""),
      score: Number(score.toFixed(3)),
    });
  }
  ranked.sort((a, b) => b.score - a.score || a.fullName.localeCompare(b.fullName, "it"));
  return ranked.slice(0, 5);
}

async function analyzeTextItem(item, importRow, clients) {
  const metadata = importRow.metadata || {};
  const extractedMeta = item.extractedData || {};
  const defaultDate = normalizeDateToIso(extractedMeta.defaultDate || metadata.defaultDate) || todayISO();
  const contextMethod = normalizeMethod(extractedMeta.contextMethod || metadata.defaultMethod);
  const line = item.originalText;
  const warnings = [];
  const amount = extractAmountFromLine(line);
  const explicitDate = extractDateFromText(line);
  const methodInfo = detectMethodFromLine(line, contextMethod);
  const paymentDate = explicitDate || defaultDate;
  const nameQuery = removeKnownTokensFromLine(line, amount && amount.raw);
  clients = clients || await getClientsList({ sort: "name_asc" });
  const candidates = rankClientCandidates(nameQuery, clients);
  const best = candidates[0] || null;

  if (!amount) warnings.push("importo_non_riconosciuto");
  if (!methodInfo.method) warnings.push("metodo_da_verificare");
  if (!explicitDate) warnings.push("data_non_presente_usata_data_predefinita");
  const invalidExplicitDate = /\b\d{1,4}[/.\-]\d{1,2}[/.\-]\d{2,4}\b/.test(line) && !explicitDate;
  if (invalidExplicitDate) warnings.push("data_da_verificare");
  if (!nameQuery) warnings.push("nome_cliente_non_riconosciuto");
  if (!best) warnings.push("cliente_non_trovato");
  else if (best.score < 0.86 || (candidates[1] && best.score - candidates[1].score < 0.08)) warnings.push("cliente_da_verificare");

  const clientId = best && best.score >= 0.78 ? Number(best.id) : null;
  const clientName = best && clientId ? String(best.fullName || "") : "";
  const confidenceParts = [];
  if (amount) confidenceParts.push(0.92);
  else confidenceParts.push(0);
  confidenceParts.push(methodInfo.confidence || 0);
  confidenceParts.push(best ? Number(best.score || 0) : 0);
  confidenceParts.push(explicitDate ? 0.9 : 0.72);
  const confidence =
    confidenceParts.reduce((sum, n) => sum + Number(n || 0), 0) /
    confidenceParts.length;

  const duplicates =
    clientId && amount
      ? await findPotentialDuplicates({
          itemId: item.id,
          clientId,
          amountCents: amount.cents,
          paymentDate,
          method: methodInfo.method,
          reason: line,
        })
      : [];
  const hasBlockingDuplicate = duplicates.some((d) => d.severity === "high");

  let status = "needs_review";
  let proposedAction = "review";
  if (hasBlockingDuplicate) {
    status = "possible_duplicate";
    proposedAction = "link_existing";
  } else if (
    clientId &&
    amount &&
    methodInfo.method &&
    paymentDate &&
    confidence >= 0.74 &&
    !invalidExplicitDate &&
    !warnings.includes("cliente_da_verificare") &&
    !warnings.includes("metodo_da_verificare")
  ) {
    status = "ready";
    proposedAction = "create_payment";
  }

  await updateItemFields(item.id, {
    status,
    proposedAction,
    clientId,
    clientNameSnapshot: clientName,
    amountCents: amount ? amount.cents : null,
    method: methodInfo.method || null,
    paymentDate,
    notes: `Inserimento assistito da testo: ${line}`.slice(0, 1000),
    confidence,
    warnings,
    candidateClients: candidates,
    duplicates,
    extractedData: {
      ...(item.extractedData || {}),
      source: "text",
      originalLine: line,
      parsedName: nameQuery,
      amountRaw: amount ? amount.raw : null,
      methodSource: methodInfo.source,
      dateSource: explicitDate ? "line" : "default",
    },
    error: "",
    analyzedAt: new Date().toISOString(),
  });
}

function canonicalFromExtraction(extraction) {
  if (!extraction || typeof extraction !== "object") return null;
  if (extraction.ai && extraction.ai.extractionJson) return extraction.ai.extractionJson;
  if (extraction.metadata && extraction.metadata.ai && extraction.metadata.ai.extractionJson) {
    return extraction.metadata.ai.extractionJson;
  }
  return null;
}

function canonicalPayerName(canonical) {
  if (!canonical || typeof canonical !== "object") return "";
  if (canonical.payer && canonical.payer.name) return String(canonical.payer.name);
  return String(canonical.payer_name || canonical.payerName || "");
}

function canonicalReasonText(canonical) {
  if (!canonical || typeof canonical !== "object") return "";
  if (canonical.reason && typeof canonical.reason === "object") {
    return String(canonical.reason.text || "");
  }
  return String(canonical.reason || canonical.causale || "");
}

function canonicalTransactionRef(canonical) {
  if (!canonical || typeof canonical !== "object") return "";
  const refs =
    canonical.transaction_refs && typeof canonical.transaction_refs === "object"
      ? canonical.transaction_refs
      : {};
  return String(
    refs.trn ||
      refs.cro ||
      refs.operation_id ||
      canonical.cro_trn ||
      canonical.trn ||
      canonical.cro ||
      canonical.operation_id ||
      "",
  );
}

function warningsFromExtraction(extraction) {
  const out = [];
  const metadata =
    extraction && extraction.metadata && typeof extraction.metadata === "object"
      ? extraction.metadata
      : {};
  const canonical = canonicalFromExtraction(extraction);
  const push = (value) => {
    const s = String(value || "").trim();
    if (s && !out.includes(s)) out.push(s);
  };
  for (const warning of Array.isArray(metadata.warnings) ? metadata.warnings : []) {
    push(warning);
  }
  for (const warning of Array.isArray(metadata.manualReviewReasons) ? metadata.manualReviewReasons : []) {
    push(warning);
  }
  if (canonical && Array.isArray(canonical.warnings)) {
    for (const warning of canonical.warnings) push(warning);
  }
  if (extraction && extraction.error) push(extraction.error);
  return out;
}

async function findReceiptByFileHash(fileSha256) {
  const sha = String(fileSha256 || "").trim().toLowerCase();
  if (!sha) return null;
  const result = await exec(
    `SELECT
       r.id, r.clientId, c.fullName AS clientName, r.filename, r.createdAt,
       r.reviewStatus, r.reviewReason, r.linkedPaymentId, r.transferDate, r.competenceMonth,
       r.amountCentsExtracted, r.extractionConfidence, r.aiExtractionJson,
       r.extractionMetadata, r.aiConfidence
     FROM payment_receipts r
     LEFT JOIN clients c ON c.id = r.clientId
     WHERE r.fileSha256 = ?
     ORDER BY r.id DESC
     LIMIT 1`,
    [sha],
  );
  return result.rows[0] || null;
}

async function findAnalyzedItemByFileHash(fileSha256, excludeItemId) {
  const sha = String(fileSha256 || "").trim().toLowerCase();
  if (!sha) return null;
  const result = await exec(
    `SELECT *
     FROM payment_assisted_import_items
     WHERE fileSha256 = ?
       AND id != ?
       AND status IN ('ready', 'needs_review', 'possible_duplicate', 'linkable_existing', 'inserted')
       AND extractedData IS NOT NULL
       AND TRIM(extractedData) != ''
     ORDER BY analyzedAt DESC, id DESC
     LIMIT 1`,
    [sha, Number(excludeItemId || 0)],
  );
  return result.rows.length ? mapItem(result.rows[0], { includeFile: false }) : null;
}

async function analyzeFileItem(item, clients) {
  const fileSha = String(item.fileSha256 || "").trim().toLowerCase();
  const existingReceipt = await findReceiptByFileHash(fileSha);
  if (existingReceipt) {
    const extracted = {
      source: "existing_receipt_hash",
      reusedReceiptId: Number(existingReceipt.id),
      competenceMonth: normalizePaymentMonth(existingReceipt.competenceMonth),
      bankTransfer: parseJson(existingReceipt.aiExtractionJson, null),
    };
    const amountCents = existingReceipt.amountCentsExtracted == null
      ? null
      : toNum(existingReceipt.amountCentsExtracted);
    const paymentDate = existingReceipt.transferDate
      ? String(existingReceipt.transferDate)
      : null;
    const duplicates = await findPotentialDuplicates({
      itemId: item.id,
      fileSha256: fileSha,
      clientId: existingReceipt.clientId,
      amountCents,
      paymentDate,
      method: "transfer",
      receiptId: Number(existingReceipt.id),
    });
    await updateItemFields(item.id, {
      status: "possible_duplicate",
      proposedAction: "link_existing",
      receiptId: Number(existingReceipt.id),
      clientId: existingReceipt.clientId == null ? null : Number(existingReceipt.clientId),
      clientNameSnapshot: String(existingReceipt.clientName || ""),
      amountCents,
      method: "transfer",
      paymentDate,
      confidence: existingReceipt.aiConfidence == null
        ? Number(existingReceipt.extractionConfidence || 0)
        : Number(existingReceipt.aiConfidence || 0),
      warnings: ["stesso_file_gia_presente"],
      duplicates,
      extractedData: extracted,
      analyzedAt: new Date().toISOString(),
      error: "",
    });
    return;
  }

  const reused = await findAnalyzedItemByFileHash(fileSha, item.id);
  if (reused && reused.extractedData) {
    const duplicates = await findPotentialDuplicates({
      itemId: item.id,
      fileSha256: fileSha,
      clientId: reused.clientId,
      amountCents: reused.amountCents,
      paymentDate: reused.paymentDate,
      method: reused.method || "transfer",
      reason:
        reused.extractedData &&
        reused.extractedData.bankTransfer &&
        reused.extractedData.bankTransfer.reason,
      croTrn:
        reused.extractedData &&
        reused.extractedData.bankTransfer &&
        canonicalTransactionRef(reused.extractedData.bankTransfer),
    });
    await updateItemFields(item.id, {
      status: "possible_duplicate",
      proposedAction: "link_existing",
      clientId: reused.clientId,
      clientNameSnapshot: reused.clientNameSnapshot,
      amountCents: reused.amountCents,
      method: reused.method || "transfer",
      paymentDate: reused.paymentDate,
      notes: reused.notes || "",
      confidence: reused.confidence,
      warnings: [...new Set([...(reused.warnings || []), "analisi_riusata_da_stesso_file"])],
      candidateClients: reused.candidateClients || [],
      duplicates,
      extractedData: {
        ...(reused.extractedData || {}),
        reusedFromItemId: reused.id,
        source: "reused_file_hash",
      },
      analyzedAt: new Date().toISOString(),
      error: "",
    });
    return;
  }

  const buffer = Buffer.from(String(item.fileBase64 || ""), "base64");
  const extraction = await extractBankTransferEvidence({
    mimeType: item.mimeType,
    fileBuffer: buffer,
    filename: item.filename,
  });
  if (extraction.error) {
    await updateItemFields(item.id, {
      status: "failed", proposedAction: "review", error: extraction.error,
      warnings: warningsFromExtraction(extraction),
      extractedData: { ...(item.extractedData || {}), ai: extraction.ai, extractionMetadata: extraction.metadata },
      analyzedAt: new Date().toISOString(),
    });
    return;
  }
  const canonical = canonicalFromExtraction(extraction);
  const warnings = warningsFromExtraction(extraction);
  const payerName = canonicalPayerName(canonical);
  const reason = canonicalReasonText(canonical);
  const croTrn = canonicalTransactionRef(canonical);
  clients = clients || await getClientsList({ sort: "name_asc" });
  // Filename and long bank descriptions must not dilute an exact payer match.
  const payerCandidates = rankClientCandidates(payerName, clients);
  const reasonCandidates = rankClientCandidates(reason, clients);
  const candidates = payerCandidates.length ? payerCandidates : reasonCandidates;
  const payerBest = payerCandidates[0];
  const reasonBest = reasonCandidates[0];
  const conflictingNames = payerBest && reasonBest && payerBest.score >= 0.86 &&
    reasonBest.score >= 0.86 && payerBest.id !== reasonBest.id;
  const best = candidates[0] || null;
  const manualReasons =
    extraction &&
    extraction.metadata &&
    Array.isArray(extraction.metadata.manualReviewReasons)
      ? extraction.metadata.manualReviewReasons
      : [];
  const confidentClient = best && best.score >= 0.86 && !conflictingNames &&
    !(candidates[1] && best.score - candidates[1].score < 0.08);
  const clientId = best && best.score >= 0.78 ? Number(best.id) : null;
  if (!confidentClient) warnings.push("cliente_da_verificare");
  const amountCents = extraction.amountCents == null ? null : Number(extraction.amountCents);
  const paymentDate = extraction.transferDate || null;

  if (!amountCents) warnings.push("importo_non_riconosciuto");
  if (!paymentDate) warnings.push("data_bonifico_non_riconosciuta");
  if (!clientId) warnings.push(best ? "cliente_da_verificare" : "cliente_non_trovato");
  if (manualReasons.length) warnings.push("ricevuta_da_verificare");

  const duplicates = await findPotentialDuplicates({
    itemId: item.id,
    fileSha256: fileSha,
    clientId,
    amountCents,
    paymentDate,
    method: "transfer",
    reason,
    croTrn,
  });
  const highDuplicate = duplicates.some((d) => d.severity === "high");
  let status = "needs_review";
  let proposedAction = "review";
  if (highDuplicate) {
    status = "possible_duplicate";
    proposedAction = "link_existing";
  } else if (confidentClient && clientId && amountCents && paymentDate && !manualReasons.length) {
    status = "ready";
    proposedAction = "create_payment";
  }

  await updateItemFields(item.id, {
    status,
    proposedAction,
    clientId,
    clientNameSnapshot: best && clientId ? String(best.fullName || "") : "",
    amountCents,
    method: "transfer",
    paymentDate,
    notes: reason
      ? `Inserimento assistito da ricevuta: ${reason}`.slice(0, 1000)
      : `Inserimento assistito da ricevuta ${item.filename}`.slice(0, 1000),
    confidence: Number(extraction.overallConfidence || 0),
    warnings: Array.from(new Set(warnings)),
    candidateClients: candidates,
    duplicates,
    extractedData: {
      source: "file_analysis",
      method: extraction.method || "",
      rawText: extraction.rawText || "",
      bankTransfer: canonical || {
        document_type: "bank_transfer_receipt",
        is_bank_transfer_receipt: true,
        bank_name: null,
        payer: { name: null, iban: null, evidence_text: null },
        beneficiary: { name: null, iban: null, evidence_text: null },
        amount: {
          value: amountCents == null ? null : amountCents / 100,
          currency: "EUR",
          evidence_text: null,
        },
        dates: {
          execution_date:
            extraction.operationDate ||
            (extraction.metadata && extraction.metadata.operationDate) ||
            paymentDate ||
            null,
          value_date:
            extraction.executionDate ||
            (extraction.metadata && extraction.metadata.executionDate) ||
            null,
          booking_date: null,
          evidence_text: null,
        },
        transaction_refs: {
          cro: null,
          trn: croTrn || null,
          operation_id: null,
          evidence_text: null,
        },
        reason: { text: reason || null, evidence_text: null },
        status: {
          raw_text:
            (extraction.metadata && extraction.metadata.paymentStatus) || null,
          normalized: "unknown",
          is_executed: false,
          evidence_text: null,
        },
        confidence: {
          overall: Number(extraction.overallConfidence || 0),
          amount: Number(extraction.amountConfidence || 0),
          beneficiary_iban: 0,
          execution_date: Number(extraction.dateConfidence || 0),
          transaction_ref: 0,
        },
        warnings: Array.from(new Set(warnings)),
        requires_manual_review: true,
      },
      extractionMetadata: extraction.metadata || {},
      ai: extraction.ai || null,
      fileSha256: fileSha,
    },
    analyzedAt: new Date().toISOString(),
    error: "",
  });
}

async function findPotentialDuplicates({
  itemId,
  fileSha256,
  clientId,
  amountCents,
  paymentDate,
  method,
  reason,
  croTrn,
  receiptId,
}) {
  const duplicates = [];
  const seen = new Set();
  const add = (dup) => {
    if (!dup || !dup.type) return;
    const key = [
      dup.type,
      dup.paymentId || "",
      dup.receiptId || "",
      dup.itemId || "",
      dup.reason || "",
    ].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    duplicates.push(dup);
  };

  const sha = String(fileSha256 || "").trim().toLowerCase();
  if (sha) {
    const receiptRows = (
      await exec(
        `SELECT r.id, r.clientId, c.fullName AS clientName, r.linkedPaymentId, r.reviewStatus
         FROM payment_receipts r
         LEFT JOIN clients c ON c.id = r.clientId
         WHERE r.fileSha256 = ?
         ORDER BY r.id DESC
         LIMIT 5`,
        [sha],
      )
    ).rows;
    for (const row of receiptRows) {
      add({
        type: "same_file",
        severity: "high",
        reason: "stesso file",
        receiptId: Number(row.id),
        paymentId: row.linkedPaymentId == null ? null : Number(row.linkedPaymentId),
        clientId: row.clientId == null ? null : Number(row.clientId),
        clientName: String(row.clientName || ""),
        status: String(row.reviewStatus || ""),
      });
    }

    const itemRows = (
      await exec(
        `SELECT id, importId, status, receiptId, createdPaymentId, linkedPaymentId
         FROM payment_assisted_import_items
         WHERE fileSha256 = ?
           AND id != ?
         ORDER BY id DESC
         LIMIT 5`,
        [sha, Number(itemId || 0)],
      )
    ).rows;
    for (const row of itemRows) {
      add({
        type: "same_file_import",
        severity: "high",
        reason: "stesso file gia analizzato in importazione assistita",
        itemId: Number(row.id),
        importId: Number(row.importId),
        receiptId: row.receiptId == null ? null : Number(row.receiptId),
        paymentId:
          row.createdPaymentId != null
            ? Number(row.createdPaymentId)
            : row.linkedPaymentId != null
              ? Number(row.linkedPaymentId)
              : null,
        status: String(row.status || ""),
      });
    }

    const auditRows = (
      await exec(
        `SELECT id, client_id, filename, event_type, created_at, metadata
         FROM receipt_upload_audit
         WHERE checksum IN (?, ?)
         ORDER BY id DESC
         LIMIT 5`,
        [sha, `sha256:${sha}`],
      )
    ).rows;
    for (const row of auditRows) {
      const meta = parseJson(row.metadata, {});
      add({
        type: "same_upload_checksum",
        severity: "high",
        reason: "checksum uguale a upload tramite link cliente",
        receiptId: meta && meta.receiptId ? Number(meta.receiptId) : null,
        clientId: row.client_id == null ? null : Number(row.client_id),
        uploadAuditId: Number(row.id),
        filename: String(row.filename || ""),
        status: String(row.event_type || ""),
      });
    }
  }

  const cro = String(croTrn || "").trim();
  if (cro && cro.length >= 4) {
    const like = `%${cro.replace(/[%_]/g, "")}%`;
    const receiptRows = (
      await exec(
        `SELECT id, clientId, linkedPaymentId, filename, createdAt
         FROM payment_receipts
         WHERE aiExtractionJson LIKE ?
            OR extractionMetadata LIKE ?
            OR extractionRawText LIKE ?
         ORDER BY id DESC
         LIMIT 5`,
        [like, like, like],
      )
    ).rows;
    for (const row of receiptRows) {
      add({
        type: "same_cro_trn",
        severity: "high",
        reason: "stesso CRO/TRN",
        receiptId: Number(row.id),
        paymentId: row.linkedPaymentId == null ? null : Number(row.linkedPaymentId),
        clientId: row.clientId == null ? null : Number(row.clientId),
        filename: String(row.filename || ""),
      });
    }
  }

  const cid = Number(clientId);
  const cents = Number(amountCents);
  const date = normalizeDateToIso(paymentDate);
  if (Number.isFinite(cid) && cid > 0 && Number.isFinite(cents) && cents > 0) {
    let start = "1900-01-01";
    let end = "2100-12-31";
    if (date) {
      start = dayjs(date).subtract(7, "day").format("YYYY-MM-DD");
      end = dayjs(date).add(7, "day").format("YYYY-MM-DD");
    }
    const paymentRows = (
      await exec(
        `SELECT p.id, p.clientId, c.fullName AS clientName, p.date, p.amountCents,
                p.method, p.notes
         FROM payments p
         LEFT JOIN clients c ON c.id = p.clientId
         WHERE p.clientId = ?
           AND p.amountCents BETWEEN ? AND ?
           AND p.date BETWEEN ? AND ?
         ORDER BY p.date DESC, p.id DESC
         LIMIT 8`,
        [cid, cents - 100, cents + 100, start, end],
      )
    ).rows;
    for (const row of paymentRows) {
      const sameDate = date && String(row.date || "") === date;
      const sameMethod = method && String(row.method || "") === String(method);
      add({
        type: "same_client_amount_date",
        severity: sameDate && sameMethod ? "high" : "medium",
        reason: sameDate
          ? "stesso cliente, stesso importo e stessa data"
          : "stesso cliente, stesso importo e data simile",
        paymentId: Number(row.id),
        clientId: Number(row.clientId),
        clientName: String(row.clientName || ""),
        date: String(row.date || ""),
        amountCents: Number(row.amountCents || 0),
        method: String(row.method || ""),
      });
    }
  }

  const note = normalizeName(reason);
  if (Number.isFinite(cents) && cents > 0 && note.length >= 8) {
    const paymentRows = (
      await exec(
        `SELECT p.id, p.clientId, c.fullName AS clientName, p.date, p.amountCents, p.notes
         FROM payments p
         LEFT JOIN clients c ON c.id = p.clientId
         WHERE p.amountCents BETWEEN ? AND ?
           AND p.notes IS NOT NULL
           AND TRIM(p.notes) != ''
         ORDER BY p.date DESC, p.id DESC
         LIMIT 20`,
        [cents - 100, cents + 100],
      )
    ).rows;
    for (const row of paymentRows) {
      const score = scoreClientName(note, row.notes || "");
      if (score >= 0.72) {
        add({
          type: "similar_reason_amount",
          severity: "medium",
          reason: "stesso importo e causale/note simili",
          paymentId: Number(row.id),
          clientId: row.clientId == null ? null : Number(row.clientId),
          clientName: String(row.clientName || ""),
          date: String(row.date || ""),
          amountCents: Number(row.amountCents || 0),
        });
      }
    }
  }

  if (receiptId) {
    const linkedRows = (
      await exec(
        `SELECT l.paymentId, p.clientId, c.fullName AS clientName, p.date, p.amountCents
         FROM payment_receipt_links l
         JOIN payments p ON p.id = l.paymentId
         LEFT JOIN clients c ON c.id = p.clientId
         WHERE l.receiptId = ?
         ORDER BY l.id DESC
         LIMIT 5`,
        [Number(receiptId)],
      )
    ).rows;
    for (const row of linkedRows) {
      add({
        type: "receipt_already_linked",
        severity: "high",
        reason: "ricevuta gia collegata",
        receiptId: Number(receiptId),
        paymentId: Number(row.paymentId),
        clientId: row.clientId == null ? null : Number(row.clientId),
        clientName: String(row.clientName || ""),
        date: String(row.date || ""),
        amountCents: Number(row.amountCents || 0),
      });
    }
  }

  return duplicates;
}

async function lockNextItems(importId, limit) {
  const rows = (
    await exec(
      `SELECT id, attempts
       FROM payment_assisted_import_items
       WHERE importId = ?
         AND status = 'pending'
       ORDER BY id ASC
       LIMIT ?`,
      [Number(importId), Number(limit)],
    )
  ).rows;
  const locked = [];
  for (const row of rows) {
    const id = Number(row.id);
    const attempts = Number(row.attempts || 0);
    const now = new Date().toISOString();
    const result = await exec(
      `UPDATE payment_assisted_import_items
       SET status = 'analyzing', attempts = ?, lockedAt = ?, updatedAt = ?
       WHERE id = ? AND status = 'pending'`,
      [attempts + 1, now, now, id],
    );
    if (Number(result.rowsAffected || 0) > 0) {
      const item = await getItem(id, { includeFile: true });
      if (item) locked.push(item);
    }
  }
  return locked;
}

function scheduleImportProcessing(importId) {
  const id = Number(importId);
  if (!Number.isFinite(id) || id <= 0 || process.env.VERCEL) return;
  queuedImports.add(id);
  setImmediate(runQueuedWorkers);
}

function runQueuedWorkers() {
  while (workerActive < WORKER_CONCURRENCY && queuedImports.size > 0) {
    const [importId] = queuedImports;
    queuedImports.delete(importId);
    workerActive += 1;
    processImportQueue(importId)
      .catch((err) => {
        console.error(`[assisted-payments] worker failed importId=${importId}`, err);
      })
      .finally(() => {
        workerActive -= 1;
        if (queuedImports.size > 0) setImmediate(runQueuedWorkers);
      });
  }
}

async function processImportQueue(importId) {
  const importRow = await getAssistedImport(importId);
  if (!importRow || CLOSED_IMPORT_STATUSES.has(importRow.status)) return;
  // A terminated process cannot release its locks. Expired leases are reclaimed
  // atomically; late answers may only update the lease that started them.
  const now = new Date().toISOString();
  await exec(`UPDATE payment_assisted_import_items
    SET status = CASE WHEN attempts > ? THEN 'failed' ELSE 'pending' END,
        lockedAt = NULL, error = 'Analisi interrotta: ripresa automatica.', updatedAt = ?
    WHERE importId = ? AND status = 'analyzing' AND (lockedAt IS NULL OR lockedAt < ?)`,
    [MAX_AI_RETRIES, now, Number(importId), new Date(Date.now() - ANALYSIS_LEASE_MS).toISOString()]);
  const clients = await getClientsList({ sort: "name_asc" });
  const started = Date.now();
  for (let index = 0; index < WORKER_BATCH_SIZE; index += 1) {
    const current = await getAssistedImport(importId);
    if (!current || CLOSED_IMPORT_STATUSES.has(current.status)) break;
    const [item] = await lockNextItems(importId, 1);
    if (!item) break;
    await analysisLease.run({ lockedAt: item.lockedAt }, async () => {
      try {
        if (item.kind === "file") await analyzeFileItem(item, clients);
        else await analyzeTextItem(item, importRow, clients);
      } catch (err) {
        await updateItemFields(item.id, {
          status: "failed",
          error: String(err && err.message ? err.message : err).slice(0, 1000),
          warnings: ["analisi_fallita"],
        });
      }
    });
    await refreshImportStatus(importId);
    // Bound each HTTP invocation to one external analysis or a short text batch.
    if (item.kind === "file" || Date.now() - started > 15000) break;
  }
  await refreshImportStatus(importId);
  const counters = await getImportCounters(importId);
  if (counters.pending > 0) scheduleImportProcessing(importId);
}

async function refreshImportStatus(importId) {
  const importRow = await getAssistedImport(importId);
  if (!importRow || importRow.status === "cancelled") return null;
  const c = await getImportCounters(importId);
  let status = "ready_for_review";
  if (c.pending > 0 || c.analyzing > 0) {
    status = "in_analysis";
  } else if (c.total === 0) {
    status = "draft";
  } else if (c.inserted + c.ignored === c.total) {
    status = "completed";
  } else if (c.inserted > 0 || c.ignored > 0) {
    status = "partially_completed";
  } else if (c.cancelled > 0 && c.cancelled === c.total) {
    status = "cancelled";
  } else if (c.failed > 0 && c.ready + c.review + c.duplicate === 0) {
    status = "partially_failed";
  }
  await exec(`UPDATE payment_assisted_imports SET status = ?, completedAt = ?, updatedAt = ?
    WHERE id = ? AND status != 'cancelled'`,
    [status, status === "completed" ? new Date().toISOString() : importRow.completedAt, new Date().toISOString(), Number(importId)]);
  return status;
}

async function markItemCancelled(itemId) {
  return updateItemFields(itemId, {
    status: "cancelled",
    proposedAction: "review",
    warnings: ["analisi_interrotta"],
    error: "",
    lockedAt: null,
  });
}

async function cancelAssistedImport(importId, actor) {
  const id = Number(importId);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, error: "invalid_import_id" };
  }
  queuedImports.delete(id);
  const importRow = await getAssistedImport(id);
  if (!importRow) return { ok: false, error: "not_found" };
  if (importRow.status === "cancelled") {
    return { ok: true, status: "cancelled", alreadyCancelled: true, changedItems: 0 };
  }
  if (importRow.status === "completed") {
    return { ok: false, error: "import_already_completed" };
  }

  const now = new Date().toISOString();
  const decision = {
    action: "cancel_import",
    actor: actor || null,
    decidedAt: now,
  };
  const result = await exec(
    `UPDATE payment_assisted_import_items
     SET status = 'cancelled',
         proposedAction = 'review',
         warnings = ?,
         decision = ?,
         error = '',
         lockedAt = NULL,
         updatedAt = ?
     WHERE importId = ?
       AND status IN ('pending', 'analyzing')`,
    [jsonText(["analisi_interrotta"]), jsonText(decision), now, id],
  );
  await updateImportFields(id, {
    status: "cancelled",
    cancelledAt: now,
    completedAt: null,
    error: "",
  });
  return {
    ok: true,
    status: "cancelled",
    changedItems: Number(result && result.rowsAffected ? result.rowsAffected : 0),
  };
}

async function restartAssistedImportAnalysis(importId) {
  const id = Number(importId);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, error: "invalid_import_id" };
  }
  const importRow = await getAssistedImport(id);
  if (!importRow) return { ok: false, error: "not_found" };
  if (importRow.status === "completed") {
    return { ok: false, error: "import_already_completed" };
  }

  const now = new Date().toISOString();
  const result = await exec(
    `UPDATE payment_assisted_import_items
     SET status = 'pending',
         proposedAction = '',
         receiptId = NULL,
         clientId = NULL,
         clientNameSnapshot = '',
         amountCents = NULL,
         method = CASE WHEN kind = 'file' THEN 'transfer' ELSE NULL END,
         paymentDate = NULL,
         notes = '',
         confidence = NULL,
         warnings = ?,
         candidateClients = ?,
         duplicates = ?,
         decision = ?,
         createdPaymentId = NULL,
         linkedPaymentId = NULL,
         error = '',
         attempts = 0,
         lockedAt = NULL,
         analyzedAt = NULL,
         confirmedAt = NULL,
         confirmedByUserId = NULL,
         updatedAt = ?
     WHERE importId = ?
       AND status IN (${importRow.status === 'cancelled' ? "'cancelled', 'failed'" : "'failed'"})
       AND (kind != 'file' OR COALESCE(fileBase64, '') != '')`,
    [
      jsonText(["analisi_riavviata"]),
      jsonText([]),
      jsonText([]),
      jsonText({ action: "retry_analysis", retriedAt: now }),
      now,
      id,
    ],
  );
  const changedItems = Number(result && result.rowsAffected ? result.rowsAffected : 0);
  if (changedItems <= 0 && importRow.status !== "cancelled") {
    return { ok: false, error: "no_retryable_items" };
  }

  await updateImportFields(id, {
    status: "in_analysis",
    cancelledAt: null,
    completedAt: null,
    error: "",
  });
  scheduleImportProcessing(id);
  await refreshImportStatus(id);
  return { ok: true, status: "in_analysis", changedItems };
}

async function deleteAssistedImport(importId) {
  const id = Number(importId);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, error: "invalid_import_id" };
  }
  queuedImports.delete(id);
  await exec("DELETE FROM payment_assisted_import_items WHERE importId = ?", [id]);
  const result = await exec("DELETE FROM payment_assisted_imports WHERE id = ?", [id]);
  const deleted = Number(result && result.rowsAffected ? result.rowsAffected : 0);
  if (deleted <= 0) return { ok: false, error: "not_found" };
  return { ok: true, deleted };
}

async function buildImportDetail(importId) {
  const importRow = await getAssistedImport(importId);
  if (!importRow) return null;
  const [items, counters, clients, recentImports] = await Promise.all([
    listImportItems(importId),
    getImportCounters(importId),
    getClientsList({ sort: "name_asc" }),
    listAssistedImports({ limit: 8 }),
  ]);
  return {
    import: {
      ...importRow,
      statusLabel: importStatusLabel(importRow.status),
    },
    items: items.map(item => ({ ...item, pricing: resolveAssistedPaymentPricing({
      amountCents: item.amountCents, client: clients.find(client => Number(client.id) === item.clientId),
      choice: item.extractedData?.priceItemChoice || "auto",
    }) })),
    priceList: getPriceList(),
    counters,
    clients,
    recentImports,
    labels: {
      paymentMethodLabel,
      itemStatusLabel,
      importStatusLabel,
      actionLabel,
    },
  };
}

async function createManualReceiptForItem(item, payment, actor) {
  if (!item || item.kind !== "file") return null;
  if (item.receiptId) return Number(item.receiptId);
  const cid = Number(payment.clientId);
  if (!Number.isFinite(cid) || cid <= 0) return null;
  const now = new Date().toISOString();
  const extraction = item.extractedData || {};
  const bankTransfer =
    extraction && extraction.bankTransfer && typeof extraction.bankTransfer === "object"
      ? extraction.bankTransfer
      : null;
  const reviewReason = item.warnings && item.warnings.length
    ? `Ricevuta caricata tramite inserimento assistito. Warning: ${item.warnings.slice(0, 4).join(", ")}.`
    : "Ricevuta caricata tramite inserimento assistito.";

  const result = await exec(
    `INSERT INTO payment_receipts(
       clientId, filename, mimeType, fileBase64, fileSha256, note, createdAt,
       competenceMonth, reviewStatus, reviewReason, linkedPaymentId,
       transferDate, transferDateConfidence, amountCentsExtracted, amountConfidence,
       extractionConfidence, extractionMethod, extractionRawText, extractionError,
       extractionMetadata, extractedAt, manualTransferDate, manualAmountCents,
       verifiedAt, verifiedByUserId, updatedAt,
       aiAnalysisStatus, aiAnalysisAt, aiExtractionJson, aiConfidence, aiError,
       aiIdempotencyKey, replacedAt, replacementCount
     ) VALUES(
       ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, NULL,
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL,
       NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, 0
     )`,
    [
      cid,
      item.filename || "ricevuta",
      item.mimeType || "application/octet-stream",
      item.fileBase64 || "",
      item.fileSha256 || "",
      item.notes || "Inserimento pagamenti assistito",
      now,
      paymentMonth(payment),
      reviewReason,
      payment.date,
      item.extractedData && item.extractedData.dateConfidence
        ? Number(item.extractedData.dateConfidence)
        : null,
      payment.amountCents,
      item.extractedData && item.extractedData.amountConfidence
        ? Number(item.extractedData.amountConfidence)
        : null,
      Number(item.confidence || 0),
      extraction.method || "assisted_import",
      extraction.rawText || "",
      item.error || "",
      jsonText({
        ...(extraction.extractionMetadata || {}),
        assistedImport: {
          itemId: Number(item.id),
          importId: Number(item.importId),
          source: "manual_assisted_import",
          actor: actor || null,
        },
      }),
      now,
      now,
      "done",
      now,
      jsonText(bankTransfer),
      Number(item.confidence || 0),
      "",
    ],
  );
  const receiptId = toNum(result && result.lastInsertRowid, 0);
  if (receiptId > 0) {
    await updateItemFields(item.id, { receiptId });
    return receiptId;
  }
  const fallback = await exec(
    `SELECT id
     FROM payment_receipts
     WHERE clientId = ? AND fileSha256 = ?
     ORDER BY id DESC
     LIMIT 1`,
    [cid, item.fileSha256 || ""],
  );
  const id = fallback.rows.length ? Number(fallback.rows[0].id) : null;
  if (id) await updateItemFields(item.id, { receiptId: id });
  return id;
}

async function markReceiptConfirmed(receiptId, paymentId, actor) {
  if (!receiptId) return;
  const now = new Date().toISOString();
  await exec(
    `UPDATE payment_receipts
     SET linkedPaymentId = ?,
         reviewStatus = 'verified',
         reviewReason = 'Pagamento confermato tramite inserimento pagamenti assistito.',
         verifiedAt = ?,
         verifiedByUserId = ?,
         updatedAt = ?
     WHERE id = ?`,
    [
      paymentId == null ? null : Number(paymentId),
      now,
      actor && actor.userId != null ? Number(actor.userId) : null,
      now,
      Number(receiptId),
    ],
  );
}

async function syncClientFromPayments(clientId) {
  const id = Number(clientId);
  if (!Number.isFinite(id) || id <= 0) return;
  const client = await getFullClientById(id);
  if (!client) return;
  const payments = await getPaymentsByClientId(id, { ordinaryOnly: true });
  const summary = deriveClientServiceSummary(payments, client);
  const paidThrough = paymentsPaidThrough(payments);
  const patch = {};
  if (summary.serviceForClient && summary.serviceForClient !== String(client.service || "")) {
    patch.service = summary.serviceForClient;
  }
  if (
    Number.isFinite(summary.weeklyFrequency) &&
    summary.weeklyFrequency >= 0 &&
    summary.weeklyFrequency !== Number(client.weeklyFrequency || 0)
  ) {
    patch.weeklyFrequency = Number(summary.weeklyFrequency);
  }
  if (paidThrough >= todayISO()) {
    if (!client.endDate || String(client.endDate) < paidThrough) {
      patch.endDate = paidThrough;
    }
    if (String(client.status || "") !== "active") patch.status = "active";
    if (String(client.trialType || "") !== "none") patch.trialType = "none";
  }
  if (!Object.keys(patch).length) return;
  patch.updatedAt = new Date().toISOString();
  await updateClientFields(id, patch);
}

function buildPaymentIdempotencyToken(itemId) {
  return `assist_item_${Number(itemId)}`;
}

async function withItemDecisionLock(itemId, action) {
  const lease = new Date().toISOString();
  const result = await exec(`UPDATE payment_assisted_import_items SET lockedAt = ?
    WHERE id = ? AND status NOT IN ('pending', 'analyzing')
      AND (lockedAt IS NULL OR lockedAt < ?)`,
    [lease, Number(itemId), new Date(Date.now() - ANALYSIS_LEASE_MS).toISOString()]);
  if (!result.rowsAffected) return { ok: false, error: 'Riga in lavorazione o non disponibile. Attendi e aggiorna i risultati.' };
  try { return await action(); }
  finally { await exec('UPDATE payment_assisted_import_items SET lockedAt = NULL WHERE id = ? AND lockedAt = ?', [Number(itemId), lease]); }
}

async function applyItemDecision(options) {
  return withItemDecisionLock(options.itemId, () => applyItemDecisionLocked(options));
}

async function applyItemDecisionLocked({ itemId, form, actor }) {
  const item = await getItem(itemId, { includeFile: true });
  if (!item) return { ok: false, error: "item_not_found" };
  const importRow = await getAssistedImport(item.importId);
  if (!importRow) return { ok: false, error: "import_not_found" };
  if (importRow.status === "cancelled") {
    return { ok: false, error: "Importazione interrotta. Crea una nuova importazione per procedere." };
  }
  if (importRow.status === "completed") {
    return { ok: false, error: "Importazione gia completata." };
  }
  if (["pending", "analyzing"].includes(item.status)) {
    return { ok: false, error: "Attendi il completamento dell’analisi prima di modificare questa riga." };
  }
  if (["inserted", "ignored", "cancelled"].includes(item.status)) {
    return { ok: false, error: "item_already_final" };
  }
  const action = String(form.action || form.proposedAction || item.proposedAction || "").trim();
  const now = new Date().toISOString();
  if (action === "ignore") {
    await updateItemFields(item.id, {
      status: "ignored",
      proposedAction: "ignore",
      decision: {
        action: "ignore",
        reason: String(form.decisionNote || ""),
        actor,
        decidedAt: now,
      },
      confirmedAt: now,
      confirmedByUserId: actor && actor.userId != null ? Number(actor.userId) : null,
    });
    await refreshImportStatus(item.importId);
    return { ok: true, status: "ignored" };
  }
  if (action === "review") {
    await updateItemFields(item.id, {
      status: "needs_review",
      proposedAction: "review",
      decision: {
        action: "review",
        reason: String(form.decisionNote || ""),
        actor,
        decidedAt: now,
      },
    });
    await refreshImportStatus(item.importId);
    return { ok: true, status: "needs_review" };
  }

  const clientId = Number(form.clientId ?? item.clientId);
  const amountCents = parseAmountForCommit(form.amount, item.amountCents);
  const method = normalizeMethod(form.method ?? item.method);
  const paymentDate = normalizeDateToIso(form.paymentDate ?? item.paymentDate);
  const rawCompetenceMonth = String(form.competenceMonth ?? item.extractedData?.competenceMonth ?? "").trim();
  const competenceMonth = normalizePaymentMonth(rawCompetenceMonth);
  if (rawCompetenceMonth && !competenceMonth) {
    return { ok: false, error: "Inserisci un mese di competenza valido." };
  }
  const promotionInstallmentId = Number(form.promotionInstallmentId ?? item.extractedData?.promotionInstallmentId) || null;
  const ordinaryPayment = form.ordinaryPaymentPresent === "1" || form.ordinaryPayment != null
    ? form.ordinaryPayment === "1"
    : Boolean(item.extractedData?.ordinaryPayment);
  const extractedData = { ...(item.extractedData || {}), competenceMonth, promotionInstallmentId, ordinaryPayment };
  const notes = String(form.notes != null ? form.notes : item.notes || "").trim();

  if (!Number.isFinite(clientId) || clientId <= 0) {
    return { ok: false, error: "Scegli un cliente valido." };
  }
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return { ok: false, error: "Inserisci un importo valido." };
  }
  if (!paymentDate) {
    return { ok: false, error: "Inserisci una data valida." };
  }
  if (!method) return { ok: false, error: "Scegli un metodo di pagamento." };
  if (!await getFullClientById(clientId)) return { ok: false, error: "Cliente non trovato." };

  let receiptId = item.receiptId;
  let ownsReceipt = false;
  if (receiptId) {
    const receipt = (await exec('SELECT clientId, extractionMetadata FROM payment_receipts WHERE id = ?', [receiptId])).rows[0];
    if (!receipt || Number(receipt.clientId) !== clientId) return { ok: false, error: 'La ricevuta appartiene a un altro cliente. Verifica l’associazione nei Bonifici.' };
    ownsReceipt = Number(parseJson(receipt.extractionMetadata, {}).assistedImport?.itemId) === item.id;
  }

  if (action === "link_existing") {
    const existingPaymentId = Number(form.existingPaymentId || form.linkedPaymentId || item.linkedPaymentId);
    if (!Number.isFinite(existingPaymentId) || existingPaymentId <= 0) {
      return { ok: false, error: "Inserisci l'ID del pagamento esistente da collegare." };
    }
    const existing = await getPaymentById(existingPaymentId);
    if (!existing) return { ok: false, error: "Pagamento esistente non trovato." };
    if (Number(existing.clientId) !== clientId || Number(existing.amountCents) !== amountCents) {
      return { ok: false, error: "Cliente e importo devono corrispondere al pagamento da collegare." };
    }
    if (item.kind === "file") {
      receiptId = await createManualReceiptForItem(item, existing, actor);
    }
    let promotionPaymentId;
    try {
      const options = { paymentId: existingPaymentId, receiptId, actor };
      promotionPaymentId = promotionInstallmentId
        ? await promotions.recordPromotionPayment(promotionInstallmentId, existing, options)
        : ordinaryPayment ? null : await promotions.tryAutomaticPromotionPayment(existing, options);
    } catch (error) {
      if (error.status === 422) return { ok: false, error: error.message };
      throw error;
    }
    if (receiptId) {
      const linked = promotionPaymentId ? { ok: true } : await linkPaymentToReceipt({
        receiptId,
        paymentId: existingPaymentId,
        actor,
      });
      if (!linked || !linked.ok) {
        return { ok: false, error: "Impossibile collegare la ricevuta al pagamento." };
      }
      await markReceiptConfirmed(receiptId, existingPaymentId, actor);
    }
    await updateItemFields(item.id, {
      status: "inserted",
      proposedAction: "link_existing",
      clientId,
      clientNameSnapshot: await clientNameById(clientId),
      amountCents,
      method,
      paymentDate: existing.date,
      extractedData: { ...extractedData, competenceMonth: existing.competenceMonth },
      notes,
      receiptId: receiptId || null,
      linkedPaymentId: existingPaymentId,
      decision: {
        action: "link_existing",
        existingPaymentId,
        actor,
        decidedAt: now,
      },
      confirmedAt: now,
      confirmedByUserId: actor && actor.userId != null ? Number(actor.userId) : null,
      error: "",
    });
    await refreshImportStatus(item.importId);
    return { ok: true, status: "linked", paymentId: existingPaymentId };
  }

  if (action !== "create_payment") {
    return { ok: false, error: "Azione non valida." };
  }

  const token = buildPaymentIdempotencyToken(item.id);
  const recovered = await findPaymentByIdempotencyToken(token);
  const explicit = promotionInstallmentId ? await promotions.getPromotionInstallment(promotionInstallmentId) : null;
  if (promotionInstallmentId && (!explicit || Number(explicit.clientId) !== clientId || explicit.amountCents !== amountCents)) {
    return { ok: false, error: "Cliente e importo devono corrispondere alla rata." };
  }
  const settled = recovered && await promotions.findPaymentPromotion(recovered.id);
  const match = !explicit && !settled && !ordinaryPayment
    ? await promotions.matchPaymentPromotion({ clientId, amountCents, competenceMonth, date: paymentDate }, { paymentId: recovered?.id })
    : { line: null };
  if (match.ambiguous) return { ok: false, error: "Possibile promozione. Seleziona la rata o conferma il pagamento ordinario." };
  const candidate = explicit || settled || match.line;
  if (recovered) {
    if (Number(recovered.clientId) !== clientId || Number(recovered.amountCents) !== amountCents ||
        String(recovered.date) !== paymentDate || String(recovered.method) !== method ||
        (!candidate && paymentMonth(recovered) !== paymentMonth({ date: paymentDate, competenceMonth }))) {
      return { ok: false, error: `Il pagamento #${recovered.id} è già stato registrato. Ripristina i dati originali per completare il collegamento.` };
    }
  }
  const forceCreate = String(form.forceCreate || "").trim() === "1";
  const duplicates = await findPotentialDuplicates({
    itemId: item.id,
    fileSha256: item.fileSha256,
    clientId,
    amountCents,
    paymentDate,
    method,
    reason: notes,
    croTrn:
      item.extractedData &&
      item.extractedData.bankTransfer &&
      canonicalTransactionRef(item.extractedData.bankTransfer),
    receiptId,
  });
  const blockingDuplicate = duplicates.some((dup) => dup.severity === "high" &&
    !(ownsReceipt && Number(dup.receiptId) === receiptId && !dup.paymentId));
  if (blockingDuplicate && !forceCreate && !recovered) {
    await updateItemFields(item.id, {
      status: "possible_duplicate",
      proposedAction: "link_existing",
      duplicates,
      clientId,
      clientNameSnapshot: await clientNameById(clientId),
      amountCents,
      method,
      paymentDate,
      notes,
      extractedData,
      receiptId: receiptId || null,
      error: "Possibile duplicato: scegli collega/ignora oppure crea comunque.",
    });
    await refreshImportStatus(item.importId);
    return { ok: false, error: "Possibile duplicato: conferma 'crea comunque' se vuoi procedere." };
  }

  const clientForPayment = await getFullClientById(clientId);
  const pricing = resolveAssistedPaymentPricing({ amountCents, client: clientForPayment,
    choice: String(form.priceItemKey ?? item.extractedData?.priceItemChoice ?? "auto") });
  if (pricing.error && !candidate) return { ok: false, error: pricing.error };

  let service = candidate ? Object.keys(candidate.terms.services)[0] : pricing.service;
  if (!["counseling", "matwork", "reformer", "prepost"].includes(service)) service = "matwork";
  let instructor = String(
    form.instructor || (clientForPayment && clientForPayment.instructor) || "aurora",
  );
  if (service === "counseling") instructor = "aurora";
  if (!isSelectableInstructor(instructor)) instructor = "aurora";

  const payload = {
    clientId,
    date: paymentDate,
    competenceMonth,
    amountCents,
    method,
    service,
    instructor,
    notes,
    priceItemKey: candidate ? "custom" : (recovered?.priceItemKey || pricing.key),
    priceItemLabel: candidate ? candidate.terms.name : (recovered?.priceItemLabel || pricing.label),
  };
  if (item.kind === "file") {
    receiptId = await createManualReceiptForItem(item, candidate ? { ...payload, competenceMonth: candidate.months[0] } : payload, actor);
    if (!receiptId) throw new Error("Impossibile salvare la ricevuta. Riprova la registrazione.");
  }

  let paymentId;
  try {
    const record = { ...payload, idempotencyToken: token, createdAt: now };
    const options = { paymentId: recovered?.id, receiptId, actor };
    paymentId = explicit ? await promotions.recordPromotionPayment(explicit.id, record, options)
      : candidate ? await promotions.recordAutomaticPromotionPayment(candidate, record, options)
        : recovered?.id || await insertPayment(record);
  } catch (error) {
    if (error.status === 422) return { ok: false, error: error.message };
    throw error;
  }
  if (receiptId) {
    const linked = candidate ? { ok: true } : await linkPaymentToReceipt({ receiptId, paymentId, actor });
    if (!linked?.ok) throw new Error("Pagamento salvato, collegamento ricevuta non riuscito. Riprova per completarlo.");
    await markReceiptConfirmed(receiptId, paymentId, actor);
  }
  const hasCreateAudit = recovered && (await getPaymentAuditLog(paymentId)).some(entry => entry.action === "create");
  if (!hasCreateAudit) await insertPaymentAudit({
    paymentId,
    userId: actor && actor.userId != null ? Number(actor.userId) : null,
    username: actor && actor.username ? String(actor.username) : "",
    action: "create",
    changesSummary: `Creato via Inserimento pagamenti assistito: EUR ${(amountCents / 100).toFixed(2)}`,
    oldData: null,
    newData: {
      ...payload,
      assistedImportItemId: Number(item.id),
      assistedImportId: Number(item.importId),
      receiptId: receiptId || null,
      forceCreate,
    },
  });
  if (!candidate) await syncClientFromPayments(clientId);
  await updateItemFields(item.id, {
    status: "inserted",
    proposedAction: "create_payment",
    clientId,
    clientNameSnapshot: await clientNameById(clientId),
    amountCents,
    method,
    paymentDate,
    notes,
    receiptId: receiptId || null,
    extractedData,
    createdPaymentId: Number(paymentId),
    linkedPaymentId: receiptId ? Number(paymentId) : null,
    duplicates,
    decision: {
      action: "create_payment",
      priceItemKey: payload.priceItemKey,
      priceItemLabel: payload.priceItemLabel,
      forceCreate,
      actor,
      decidedAt: now,
    },
    confirmedAt: now,
    confirmedByUserId: actor && actor.userId != null ? Number(actor.userId) : null,
    error: "",
  });
  await refreshImportStatus(item.importId);
  return { ok: true, status: "created", paymentId: Number(paymentId) };
}

function parseAmountForCommit(rawAmount, fallbackCents) {
  if (rawAmount === undefined || rawAmount === null) {
    return toNullNum(fallbackCents);
  }
  const cents = parseStrictAmount(String(rawAmount));
  return Number.isFinite(cents) ? cents : null;
}

async function clientNameById(clientId) {
  const client = await getFullClientById(Number(clientId));
  return client ? String(client.fullName || "") : "";
}

async function updateItemDraft(options) {
  return withItemDecisionLock(options.itemId, () => updateItemDraftLocked(options));
}

async function updateItemDraftLocked({ itemId, form }) {
  const item = await getItem(itemId, { includeFile: false });
  if (!item) return { ok: false, error: "item_not_found" };
  const importRow = await getAssistedImport(item.importId);
  if (!importRow) return { ok: false, error: "import_not_found" };
  if (importRow.status === "cancelled") {
    return { ok: false, error: "Importazione interrotta. Crea una nuova importazione per procedere." };
  }
  if (importRow.status === "completed") {
    return { ok: false, error: "Importazione gia completata." };
  }
  if (["pending", "analyzing"].includes(item.status)) {
    return { ok: false, error: "Attendi il completamento dell’analisi prima di modificare questa riga." };
  }
  if (["inserted", "ignored", "cancelled"].includes(item.status)) {
    return { ok: false, error: "item_already_final" };
  }
  const selectedClientId = Number(form.clientId ?? item.clientId);
  const clientId = selectedClientId > 0 && await getFullClientById(selectedClientId) ? selectedClientId : null;
  const amountCents = parseAmountForCommit(form.amount, item.amountCents);
  const method = normalizeMethod(form.method ?? item.method);
  const paymentDate = normalizeDateToIso(form.paymentDate ?? item.paymentDate);
  const rawCompetenceMonth = String(form.competenceMonth ?? item.extractedData?.competenceMonth ?? "").trim();
  const competenceMonth = normalizePaymentMonth(rawCompetenceMonth);
  if (rawCompetenceMonth && !competenceMonth) {
    return { ok: false, error: "Inserisci un mese di competenza valido." };
  }
  const promotionInstallmentId = Number(form.promotionInstallmentId ?? item.extractedData?.promotionInstallmentId) || null;
  const ordinaryPayment = form.ordinaryPaymentPresent === "1" || form.ordinaryPayment != null
    ? form.ordinaryPayment === "1"
    : Boolean(item.extractedData?.ordinaryPayment);
  const extractedData = { ...(item.extractedData || {}), competenceMonth, promotionInstallmentId, ordinaryPayment };
  const notes = String(form.notes != null ? form.notes : item.notes || "").trim();
  const choice = String(form.priceItemKey ?? item.extractedData?.priceItemChoice ?? "auto");
  const pricing = resolveAssistedPaymentPricing({ amountCents, client: clientId ? await getFullClientById(clientId) : null, choice });
  const match = clientId && !promotionInstallmentId && !ordinaryPayment
    ? await promotions.matchPaymentPromotion({ clientId, amountCents, date: paymentDate, competenceMonth })
    : { line: null, ambiguous: false };
  const validPrice = promotionInstallmentId || match.line || !pricing.error;
  if (!validPrice && choice !== "auto" && !match.ambiguous) return { ok: false, error: pricing.error };
  const warnings = [...(item.warnings || [])].filter(Boolean);
  if (!clientId) warnings.push("cliente_da_verificare");
  if (!amountCents) warnings.push("importo_da_verificare");
  if (!method) warnings.push("metodo_da_verificare");
  if (!paymentDate) warnings.push("data_da_verificare");
  const duplicates = await findPotentialDuplicates({
    itemId: item.id,
    fileSha256: item.fileSha256,
    clientId,
    amountCents,
    paymentDate,
    method,
    reason: notes,
    croTrn:
      item.extractedData &&
      item.extractedData.bankTransfer &&
      canonicalTransactionRef(item.extractedData.bankTransfer),
    receiptId: item.receiptId,
  });
  const status = duplicates.some((d) => d.severity === "high")
    ? "possible_duplicate"
    : clientId && amountCents && method && paymentDate && validPrice && !match.ambiguous
      ? "ready"
      : "needs_review";
  await updateItemFields(item.id, {
    status,
    proposedAction: status === "ready" ? "create_payment" : item.proposedAction || "review",
    clientId: clientId || null,
    clientNameSnapshot: clientId ? await clientNameById(clientId) : "",
    amountCents: amountCents || null,
    method: method || null,
    paymentDate: paymentDate || null,
    notes,
    extractedData: { ...extractedData, priceItemChoice: choice },
    warnings: Array.from(new Set(warnings)),
    duplicates,
    error: match.ambiguous ? "Possibile promozione. Seleziona la rata o conferma il pagamento ordinario." : "",
  });
  await refreshImportStatus(item.importId);
  return { ok: true };
}

async function confirmSafeItems(importId, actor) {
  const importRow = await getAssistedImport(importId);
  if (!importRow) {
    return { created: 0, skipped: 0, errors: 1, firstError: "Importazione non trovata." };
  }
  if (importRow.status === "cancelled") {
    return { created: 0, skipped: 0, errors: 1, firstError: "Importazione interrotta." };
  }
  if (importRow.status === "completed") {
    return { created: 0, skipped: 0, errors: 1, firstError: "Importazione gia completata." };
  }
  const items = await listImportItems(importId, { includeFile: false });
  let created = 0;
  let skipped = 0;
  let errors = 0;
  let firstError = "";
  for (const item of items) {
    if (item.status !== "ready" || item.proposedAction !== "create_payment") {
      skipped += 1;
      continue;
    }
    if (item.duplicates && item.duplicates.some((d) => d.severity === "high")) {
      skipped += 1;
      continue;
    }
    let result;
    try {
      result = await applyItemDecision({
      itemId: item.id,
      form: {
        action: "create_payment",
        clientId: item.clientId,
        amount: item.amountCents ? String(Number(item.amountCents) / 100) : "",
        method: item.method,
        paymentDate: item.paymentDate,
        notes: item.notes,
      },
      actor,
      });
    } catch (err) {
      result = { ok: false, error: err.message || `Errore riga #${item.id}` };
    }
    if (result.ok) created += 1;
    else {
      errors += 1;
      if (!firstError) firstError = result.error || `Errore riga #${item.id}`;
    }
  }
  await refreshImportStatus(importId);
  return { created, skipped, errors, firstError };
}

module.exports = {
  MAX_TEXT_LINES,
  MAX_FILES,
  MAX_FILE_BYTES,
  IMPORT_STATUSES,
  ITEM_STATUSES,
  createAssistedImport,
  listAssistedImports,
  getAssistedImport,
  listImportItems,
  getItem,
  getImportCounters,
  buildImportDetail,
  scheduleImportProcessing,
  processImportQueue,
  refreshImportStatus,
  cancelAssistedImport,
  restartAssistedImportAnalysis,
  deleteAssistedImport,
  updateItemDraft,
  applyItemDecision,
  confirmSafeItems,
  normalizeMethod,
  paymentMethodLabel,
  itemStatusLabel,
  importStatusLabel,
  actionLabel,
  findPotentialDuplicates,
};
