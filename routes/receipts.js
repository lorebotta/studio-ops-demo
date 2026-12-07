const crypto = require("crypto");
const express = require("express");
const multer = require("multer");

const {
  findClientById,
  promotions,
  resolveReceiptUploadLinkByToken,
  getReceiptUploadLinkByClientId,
  getReceiptUploadActivityByClientId,
  setReceiptUploadLinkStatusByClientId,
  touchReceiptUploadLinkLastUsed,
  insertReceiptUploadAudit,
  issueReceiptUploadGrant,
  findReceiptUploadGrantByToken,
  confirmReceiptUploadGrant,
  insertReceipt,
  findLatestPaymentReceiptByClientMonth,
  replacePaymentReceiptUpload,
  countReceiptsByClientId,
  getReceiptFile,
  getPaymentReceiptById,
  deleteReceipt,
  readDb,
  exec,
  updatePaymentReceiptFields,
} = require("../src/store");
const { sendToMany } = require("../src/pushService");
const { asyncHandler } = require("../src/middleware");
const { processReceiptAutomation } = require("../src/bankTransferService");
const {
  isValidSharedReceiptUploadToken,
  createSharedReceiptSubmission,
  recoverSharedReceipts,
  purgeUploadNetworkData,
  analyzeAndRouteSharedReceiptSubmission,
} = require("../src/sharedReceiptUploadService");

const { runReceiptUploadAfterResponse } = require("../src/receiptUploadTasks");

const router = express.Router();

function wantsUploadAcknowledgement(req) {
  return String(req.headers.accept || "").includes("application/json");
}

const DEFAULT_ALLOWED_UPLOAD_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
];

const MAX_UPLOAD_BYTES = (() => {
  const n = Number(process.env.RECEIPT_UPLOAD_MAX_BYTES || 5 * 1024 * 1024);
  if (!Number.isFinite(n) || n <= 0) return 5 * 1024 * 1024;
  return Math.min(Math.floor(n), 25 * 1024 * 1024);
})();

const ALLOWED_UPLOAD_MIME_TYPES = (() => {
  const raw = String(process.env.RECEIPT_UPLOAD_ALLOWED_MIME || "").trim();
  if (!raw) return DEFAULT_ALLOWED_UPLOAD_MIME_TYPES;
  const list = raw
    .split(",")
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_UPLOAD_MIME_TYPES;
})();

const RECEIPT_UPLOAD_POLICY = (() => {
  const raw = String(process.env.RECEIPT_UPLOAD_POLICY || "multi")
    .trim()
    .toLowerCase();
  return raw === "single" ? "single" : "multi";
})();

const RECEIPT_UPLOAD_GRANT_TTL_SECONDS = (() => {
  const n = Number(process.env.RECEIPT_UPLOAD_GRANT_TTL_SECONDS || 900);
  if (!Number.isFinite(n) || n <= 0) return 900;
  return Math.min(Math.max(Math.floor(n), 60), 3600);
})();

function getRequestIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").trim();
  if (xff) return xff.split(",")[0].trim();
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function safeReturnTo(v) {
  const s = String(v || "").trim();
  if (/^\/clients(\/\d+)?(\?.*)?$/.test(s)) return s;
  if (/^\/bonifici(\?.*)?$/.test(s)) return s;
  if (/^\/quietanze(\?.*)?$/.test(s)) return s;
  if (/^\/payments(\?.*)?$/.test(s)) return s;
  if (s === "/") return s;
  return "/clients";
}

function euroFromCents(cents) {
  const value = Number(cents || 0) / 100;
  return value.toFixed(2).replace(".", ",");
}

function ensurePublicReceiptHeaders(req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  next();
}

function createTokenIpRateLimiter({
  windowMs,
  max,
  message,
  getToken = (req) => req.params.token,
}) {
  const maxHits = Number.isFinite(Number(max)) ? Number(max) : 20;
  const span = Number.isFinite(Number(windowMs)) ? Number(windowMs) : 60000;
  const errMsg = String(message || "Troppi tentativi, riprova tra poco.");
  const hits = new Map();

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, item] of hits) {
      if (!item || item.resetAt <= now) hits.delete(key);
    }
  }, span);
  if (cleanup.unref) cleanup.unref();

  return function tokenIpRateLimit(req, res, next) {
    const token = String(getToken(req) || "").trim() || "_";
    const ip = getRequestIp(req);
    const key = `${token}:${ip}`;
    const now = Date.now();

    let item = hits.get(key);
    if (!item || item.resetAt <= now) {
      item = { count: 0, resetAt: now + span };
      hits.set(key, item);
    }

    item.count += 1;
    if (item.count > maxHits) {
      if (String(req.path || "").startsWith("/api/")) {
        return res.status(429).json({ error: errMsg });
      }
      if (req.accepts("html")) {
        return res.status(429).render("receipts/not-found", {
          title: "Troppi tentativi",
          reason: errMsg,
        });
      }
      return res.status(429).json({ error: errMsg });
    }
    next();
  };
}

function normalizeToken(raw) {
  return String(raw || "").trim();
}

const MAX_UPLOAD_TOKEN_LENGTH = 512;
const SHARED_ANALYSIS_BUDGET_MS = 250_000;

function toOptionalBool(value) {
  if (value === true || value === false) return value;
  const raw = String(value || "")
    .trim()
    .toLowerCase();
  if (!raw) return null;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return null;
}

function validateUploadToken(rawToken) {
  const token = normalizeToken(rawToken);
  if (!token) {
    return { ok: false, statusCode: 400, reason: "Token mancante." };
  }
  if (token.length > MAX_UPLOAD_TOKEN_LENGTH) {
    return { ok: false, statusCode: 400, reason: "Formato token non valido." };
  }
  if (/\s/.test(token) || /[\u0000-\u001F\u007F]/.test(token)) {
    return { ok: false, statusCode: 400, reason: "Formato token non valido." };
  }
  return { ok: true, token };
}

function shouldEnforceLinkExpiry(link) {
  const metadata =
    link && link.metadata && typeof link.metadata === "object"
      ? link.metadata
      : null;
  if (!metadata) return false;

  // Compatibilità totale: per default i link restano permanenti.
  const neverExpires = toOptionalBool(metadata.neverExpires);
  if (neverExpires === true) return false;
  if (neverExpires === false) return true;

  if (toOptionalBool(metadata.enforceExpiresAt) === true) return true;
  if (String(metadata.tokenVersion || "").trim() === "v2-expiring") return true;
  return false;
}

function isExpiredIsoDate(value) {
  const raw = String(value || "").trim();
  if (!raw) return false;
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return false;
  return ts < Date.now();
}

function mbLabel(maxBytes) {
  return (Number(maxBytes) / (1024 * 1024)).toFixed(0);
}

function currentCompetenceMonth() {
  return new Date().toISOString().slice(0, 7);
}

function normalizeCompetenceMonthInput(value) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  return currentCompetenceMonth();
}

function isTruthyFormValue(value) {
  const raw = String(value || "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

function buildUploadViewModel({
  token,
  client,
  formAction,
  error = null,
  form = null,
  duplicateReceipt = null,
  sharedPortal = false,
  promotion = null,
}) {
  const nextForm = form && typeof form === "object" ? form : {};
  return {
    title: "Invia ricevuta",
    client,
    token,
    formAction,
    error: error ? String(error) : null,
    form: {
      note: String(nextForm.note || ""),
      competenceMonth: normalizeCompetenceMonthInput(nextForm.competenceMonth),
      replaceExisting: !!nextForm.replaceExisting,
      nameNotOnDocument: !!nextForm.nameNotOnDocument,
      manualClientName: String(nextForm.manualClientName || ""),
    },
    duplicateReceipt,
    sharedPortal: sharedPortal === true,
    promotion,
    maxUploadMb: mbLabel(MAX_UPLOAD_BYTES),
    maxUploadBytes: MAX_UPLOAD_BYTES,
    allowedUploadMimeTypes: ALLOWED_UPLOAD_MIME_TYPES,
  };
}

function buildUploadErrorViewModelFromRequest(req, { token, error, client } = {}) {
  return buildUploadViewModel({
    token: normalizeToken(token || (req.params && req.params.token)),
    client:
      client && typeof client === "object" ? client : { fullName: "" },
    formAction: req.originalUrl.split("?")[0],
    error,
    sharedPortal: String(req.path || "").startsWith("/invia-bonifico/"),
    form: {
      note: String(req.body && req.body.note ? req.body.note : ""),
      competenceMonth: normalizeCompetenceMonthInput(
        req.body && req.body.competenceMonth,
      ),
      replaceExisting: isTruthyFormValue(
        req.body && req.body.replaceExisting,
      ),
      nameNotOnDocument: isTruthyFormValue(
        req.body && req.body.nameNotOnDocument,
      ),
      manualClientName: String(
        req.body && req.body.manualClientName
          ? req.body.manualClientName
          : "",
      ),
    },
  });
}

async function resolveActiveUploadLink(rawToken) {
  const tokenValidation = validateUploadToken(rawToken);
  if (!tokenValidation.ok) {
    return {
      ok: false,
      statusCode: tokenValidation.statusCode,
      reason: tokenValidation.reason,
    };
  }
  const token = tokenValidation.token;

  const link = await resolveReceiptUploadLinkByToken(token);
  if (!link || !link.client) {
    return { ok: false, statusCode: 404, reason: "Link non valido" };
  }

  if (shouldEnforceLinkExpiry(link) && isExpiredIsoDate(link.expiresAt)) {
    return {
      ok: false,
      statusCode: 403,
      reason: "Link scaduto",
      link,
      token,
    };
  }

  if (String(link.status || "active") !== "active") {
    return {
      ok: false,
      statusCode: 403,
      reason: "Link disattivato",
      link,
      token,
    };
  }

  return { ok: true, link, token };
}

function makeObjectKey(clientId, filename) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const random = crypto.randomBytes(6).toString("hex");
  const safeName = String(filename || "ricevuta")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 80);
  return `receipt/${Number(clientId)}/${ts}-${random}-${safeName}`;
}

async function notifyAdminsNewReceipt(client) {
  try {
    const db = await readDb({ tables: ['users', 'push_subscriptions'] });
    const adminSubs = (db.pushSubscriptions || []).filter((s) => {
      const user = (db.users || []).find(
        (u) => Number(u.id) === Number(s.userId),
      );
      return user && String(user.role) === "admin";
    });
    if (!adminSubs.length) return;
    void sendToMany(adminSubs, {
      title: "Studio Demo",
      body: `Nuova ricevuta da ${client.fullName}`,
      url: `/clients/${client.id}`,
      tag: `cmc-receipt-${client.id}`,
    }).catch((e) => console.error("[push] receipt:", e));
  } catch (_) {}
}

async function notifyAdminsSharedSubmission({ matchedClient, submissionId }) {
  try {
    const db = await readDb({ tables: ['users', 'push_subscriptions'] });
    const adminSubs = (db.pushSubscriptions || []).filter((s) => {
      const user = (db.users || []).find(
        (u) => Number(u.id) === Number(s.userId),
      );
      return user && String(user.role) === "admin";
    });
    if (!adminSubs.length) return;
    const matchedName =
      matchedClient && matchedClient.fullName
        ? String(matchedClient.fullName)
        : "";
    await sendToMany(adminSubs, {
      title: "Studio Demo",
      body: matchedName
        ? `Nuovo bonifico associato a ${matchedName}`
        : "Nuovo bonifico da associare manualmente",
      url: matchedName
        ? "/bonifici"
        : `/bonifici/submissions/${Number(submissionId)}/review`,
      tag: `cmc-shared-receipt-${Number(submissionId)}`,
    }).catch((e) => console.error("[push] shared receipt:", e));
  } catch (_) {}
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (_req, file, cb) => {
    const mime = String(file && file.mimetype ? file.mimetype : "")
      .trim()
      .toLowerCase();
    if (ALLOWED_UPLOAD_MIME_TYPES.includes(mime)) {
      cb(null, true);
      return;
    }
    const unsupportedFileError = new Error(
      "Il file che hai scelto non è supportato. Scegli una foto JPG, PNG, WEBP, HEIC oppure un PDF.",
    );
    unsupportedFileError.code = "UNSUPPORTED_RECEIPT_FILE";
    cb(unsupportedFileError);
  },
});

const viewLimiter = createTokenIpRateLimiter({
  windowMs: 60 * 1000,
  max: 80,
  message: "Troppi accessi al link. Riprova tra poco.",
});

const uploadLimiter = createTokenIpRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: "Troppi tentativi di upload. Riprova tra poco.",
});

const apiInitLimiter = createTokenIpRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  message: "Troppi tentativi di inizializzazione upload.",
  getToken: (req) => req.body && req.body.token,
});

const apiConfirmLimiter = createTokenIpRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  message: "Troppi tentativi di conferma upload.",
  getToken: (req) => req.body && req.body.token,
});

router.use(ensurePublicReceiptHeaders);

async function renderSharedUploadPage(req, res) {
  const token = normalizeToken(req.params.token);
  if (!(await isValidSharedReceiptUploadToken(token))) {
    return res.status(404).render("receipts/not-found", {
      title: "Link non valido",
      reason: "Link non valido",
    });
  }
  return res.render(
    "receipts/upload",
    buildUploadViewModel({
      token,
      client: null,
      sharedPortal: true,
      formAction: `/invia-bonifico/${encodeURIComponent(token)}`,
    }),
  );
}

router.get(
  "/invia-bonifico/:token",
  viewLimiter,
  asyncHandler(renderSharedUploadPage),
);

router.get("/privacy", (req, res) => res.render("privacy"));

async function resolvePromotionUploadLink(token) {
  const installment = await promotions.getPromotionReceiptLink(token);
  const client = installment && await findClientById(installment.clientId);
  if (!client) return { ok: false, statusCode: 404, reason: "Link per la rata non disponibile." };
  return { ok: true, token, installment, link: { id: null, client } };
}

async function renderUploadPage(req, res, next, { allowNextOnMissing, formAction }) {
  const token = normalizeToken(req.params.token);
  const resolved = req.path.startsWith("/rata/") ? await resolvePromotionUploadLink(token) : await resolveActiveUploadLink(token);
  if (!resolved.ok) {
    if (allowNextOnMissing && resolved.statusCode === 404) return next();
    return res.status(resolved.statusCode).render("receipts/not-found", {
      title: "Link non valido",
      reason: resolved.reason,
    });
  }

  if (resolved.link.id) await touchReceiptUploadLinkLastUsed(resolved.link.id);
  return res.render(
    "receipts/upload",
    buildUploadViewModel({
      token: resolved.token,
      client: resolved.link.client,
      promotion: resolved.installment,
      form: resolved.installment ? { competenceMonth: resolved.installment.months[0] } : null,
      formAction: formAction || `/r/${encodeURIComponent(resolved.token)}`,
    }),
  );
}

router.get(
  "/r/:token",
  viewLimiter,
  asyncHandler(async (req, res, next) => {
    await renderUploadPage(req, res, next, {
      allowNextOnMissing: true,
      formAction: `/r/${encodeURIComponent(normalizeToken(req.params.token))}`,
    });
  }),
);

router.get(
  "/ricevuta/:token",
  viewLimiter,
  asyncHandler(async (req, res, next) => {
    await renderUploadPage(req, res, next, {
      allowNextOnMissing: false,
      formAction: `/ricevuta/${encodeURIComponent(normalizeToken(req.params.token))}`,
    });
  }),
);

async function handleUploadSubmit(req, res) {
  const token = normalizeToken(req.params.token);
  const resolved = req.path.startsWith("/rata/") ? await resolvePromotionUploadLink(token) : await resolveActiveUploadLink(token);
  if (!resolved.ok) {
    return res.status(resolved.statusCode).render("receipts/not-found", {
      title: "Link non valido",
      reason: resolved.reason,
    });
  }

  const client = resolved.link.client;
  const link = resolved.link;
  const formAction = req.originalUrl.split("?")[0];
  const promotion = resolved.installment;
  const competenceMonth = promotion?.months[0] || normalizeCompetenceMonthInput(req.body.competenceMonth);
  const findExistingReceipt = () => promotion ? promotions.getPromotionReceiptScope({ installmentId: promotion.id }) : findLatestPaymentReceiptByClientMonth(client.id, competenceMonth);
  const replaceExisting = isTruthyFormValue(req.body.replaceExisting);

  function duplicateReceiptSummary(existingReceipt) {
    if (!existingReceipt) return null;
    return {
      id: Number(existingReceipt.id),
      filename: String(existingReceipt.filename || ""),
      createdAt: String(existingReceipt.createdAt || ""),
      competenceMonth: String(existingReceipt.competenceMonth || ""),
      reviewStatus: String(existingReceipt.reviewStatus || "pending_review"),
    };
  }

  function renderUploadError(statusCode, errorMessage, duplicateReceipt = null) {
    return res.status(statusCode).render(
      "receipts/upload",
      buildUploadViewModel({
        token,
        client,
        formAction,
        promotion,
        error: String(errorMessage || "Errore nel caricamento del file."),
        form: {
          note: String(req.body.note || ""),
          competenceMonth,
          replaceExisting,
        },
        duplicateReceipt: duplicateReceiptSummary(duplicateReceipt),
      }),
    );
  }

  if (req.body?.privacyAcknowledged !== "1") {
    return renderUploadError(400, "Per inviare la ricevuta, conferma di aver preso visione dell’informativa.");
  }

  if (!req.file) {
    return renderUploadError(400, "Scegli una foto o il PDF del tuo bonifico.");
  }

  const fileMimeType = String(req.file.mimetype || "")
    .trim()
    .toLowerCase();
  if (!ALLOWED_UPLOAD_MIME_TYPES.includes(fileMimeType)) {
    return renderUploadError(
      400,
      "Il file che hai scelto non è supportato. Scegli una foto JPG, PNG, WEBP, HEIC oppure un PDF.",
    );
  }

  const fileBuffer = Buffer.isBuffer(req.file.buffer) ? req.file.buffer : null;
  if (!fileBuffer || Number(fileBuffer.length) <= 0) {
    return renderUploadError(400, "Il file che hai scelto è vuoto.");
  }

  const note = String(req.body.note || "").trim();
  const filename = String(req.file.originalname || "").trim() || "ricevuta";
  const fileBase64 = fileBuffer.toString("base64");
  const createdAt = new Date().toISOString();
  const existingReceiptThisMonth = await findExistingReceipt();

  if (!promotion && RECEIPT_UPLOAD_POLICY === "single") {
    const existingCount = await countReceiptsByClientId(client.id);
    if (existingCount > 0 && !(existingReceiptThisMonth && replaceExisting)) {
      return renderUploadError(
        409,
        "Upload gia registrato per questo link. Contatta lo studio se serve sostituire il file.",
        existingReceiptThisMonth,
      );
    }
  }

  if (existingReceiptThisMonth && !replaceExisting) {
    return renderUploadError(
      409,
      `Hai gia inviato il bonifico per ${competenceMonth}. Se devi correggerlo, seleziona la sostituzione qui sotto e ricarica il file corretto.`,
      existingReceiptThisMonth,
    );
  }

  let receiptId;
  try {
    if (existingReceiptThisMonth && replaceExisting) {
      const replaced = await replacePaymentReceiptUpload(existingReceiptThisMonth.id, {
        filename,
        mimeType: fileMimeType,
        fileBase64,
        note,
        createdAt,
        competenceMonth,
      });
      if (!replaced) {
        return renderUploadError(404, "Ricevuta da sostituire non trovata.");
      }
      receiptId = Number(existingReceiptThisMonth.id);
    } else {
      receiptId = await insertReceipt({
        clientId: client.id,
        filename,
        mimeType: fileMimeType,
        fileBase64,
        note,
        createdAt,
        competenceMonth,
        promotionInstallmentId: promotion?.id,
      });
    }
  } catch (err) {
    const statusCode = Number(err && err.statusCode);
    if (statusCode >= 400 && statusCode < 500) {
      if (String((err && err.code) || "") === "receipt_duplicate_month") {
        const duplicateReceipt = await findExistingReceipt();
        return renderUploadError(statusCode, err && err.message, duplicateReceipt);
      }
      return renderUploadError(statusCode, err && err.message);
    }
    throw err;
  }

  const objectKey = makeObjectKey(client.id, filename);
  if (link.id) await touchReceiptUploadLinkLastUsed(link.id);
  await insertReceiptUploadAudit({
    linkId: link.id,
    clientId: client.id,
    eventType:
      existingReceiptThisMonth && replaceExisting
        ? "upload_form_replaced"
        : "upload_form_completed",
    filename,
    mimeType: fileMimeType,
    sizeBytes: Number(fileBuffer.length),
    objectKey,
    checksum: "",
    ip: getRequestIp(req),
    userAgent: String(req.headers["user-agent"] || ""),
    metadata: {
      receiptId,
      sourcePath: req.path,
      policy: RECEIPT_UPLOAD_POLICY,
      competenceMonth,
      replaceExisting,
      replacedReceiptId:
        existingReceiptThisMonth && replaceExisting
          ? Number(existingReceiptThisMonth.id)
          : null,
    },
  });

  const uploadGrantToken = String(req.body.uploadGrantToken || "").trim();
  if (link.id && uploadGrantToken) {
    const grant = await findReceiptUploadGrantByToken(uploadGrantToken);
    if (
      grant &&
      Number(grant.linkId) === Number(link.id) &&
      String(grant.status) === "issued" &&
      (!grant.expiresAt || String(grant.expiresAt) >= new Date().toISOString())
    ) {
      await confirmReceiptUploadGrant({
        grantId: grant.id,
        checksum: "",
        objectKey,
        metadata: { autoConfirmedByFormUpload: true, receiptId },
      });
    }
  }

  const afterUpload = async () => {
    await notifyAdminsNewReceipt(client);

    try {
      await processReceiptAutomation({
        receiptId: Number(receiptId),
        actor: { userId: null, username: "receipt_upload_portal" },
        preferStoredManual: false,
      });
    } catch (automationErr) {
      console.error(
        `[receipts] automation failed receiptId=${receiptId}`,
        automationErr,
      );
      const latest = await getPaymentReceiptById(Number(receiptId), { includeFile: false });
      const uploadedVersion = existingReceiptThisMonth && replaceExisting ? Number(existingReceiptThisMonth.replacementCount || 0) + 1 : 0;
      if (latest && latest.createdAt === createdAt && Number(latest.replacementCount || 0) === uploadedVersion) {
        await updatePaymentReceiptFields(Number(receiptId), {
          aiAnalysisStatus: "error", aiError: String(automationErr.message || automationErr).slice(0, 500),
          reviewStatus: "pending_review", reviewReason: "Documento ricevuto. Analisi non completata: verifica dello studio richiesta.",
        });
      }
      await insertReceiptUploadAudit({
        linkId: link.id,
        clientId: client.id,
        eventType: "upload_auto_process_failed",
        filename,
        mimeType: fileMimeType,
        sizeBytes: Number(fileBuffer.length),
        objectKey,
        checksum: "",
        ip: getRequestIp(req),
        userAgent: String(req.headers["user-agent"] || ""),
        metadata: {
          receiptId,
          error: String(
            automationErr && automationErr.message
              ? automationErr.message
              : automationErr,
          ).slice(0, 500),
        },
      });
    }

    };
  if (wantsUploadAcknowledgement(req)) {
    runReceiptUploadAfterResponse(afterUpload);
    return res.json({ ok: true });
  }
  await afterUpload();

  return res.render("receipts/thanks", {
    title: "Ricevuta inviata",
    client,
    token,
    retryUrl: `/r/${encodeURIComponent(token)}`,
  });
}

async function handleSharedUploadSubmit(req, res) {
  const token = normalizeToken(req.params.token);
  if (!(await isValidSharedReceiptUploadToken(token))) {
    return res.status(404).render("receipts/not-found", {
      title: "Link non valido",
      reason: "Link non valido",
    });
  }

  const competenceMonth = normalizeCompetenceMonthInput(
    req.body.competenceMonth,
  );
  const replaceExisting = isTruthyFormValue(req.body.replaceExisting);
  const nameNotOnDocument = isTruthyFormValue(req.body.nameNotOnDocument);
  const manualClientName = nameNotOnDocument
    ? String(req.body.manualClientName || "").trim()
    : "";
  const formAction = `/invia-bonifico/${encodeURIComponent(token)}`;

  function renderError(statusCode, message) {
    return res.status(statusCode).render(
      "receipts/upload",
      buildUploadViewModel({
        token,
        client: null,
        sharedPortal: true,
        formAction,
        error: message,
        form: {
          note: String(req.body.note || ""),
          competenceMonth,
          replaceExisting,
          nameNotOnDocument,
          manualClientName,
        },
      }),
    );
  }

  if (req.body?.privacyAcknowledged !== "1") {
    return renderError(400, "Per inviare la ricevuta, conferma di aver preso visione dell’informativa.");
  }

  if (!req.file) {
    return renderError(400, "Scegli una foto o il PDF del tuo bonifico.");
  }
  const fileMimeType = String(req.file.mimetype || "")
    .trim()
    .toLowerCase();
  if (!ALLOWED_UPLOAD_MIME_TYPES.includes(fileMimeType)) {
    return renderError(
      400,
      "Il file che hai scelto non è supportato. Scegli una foto JPG, PNG, WEBP, HEIC oppure un PDF.",
    );
  }
  const fileBuffer = Buffer.isBuffer(req.file.buffer) ? req.file.buffer : null;
  if (!fileBuffer || !fileBuffer.length) {
    return renderError(400, "Il file che hai scelto è vuoto.");
  }
  if (nameNotOnDocument && manualClientName.length < 3) {
    return renderError(
      400,
      "Hai indicato che il nome non è presente: scrivi il tuo nome e cognome.",
    );
  }

  let submissionId;
  try {
    submissionId = await createSharedReceiptSubmission({
      filename:
        String(req.file.originalname || "").trim() || "ricevuta-bonifico",
      mimeType: fileMimeType,
      fileBuffer,
      note: String(req.body.note || "").trim(),
      competenceMonth,
      replaceExisting,
      nameNotOnDocument,
      declaredClientName: manualClientName,
      ip: getRequestIp(req),
      userAgent: String(req.headers["user-agent"] || ""),
    });
  } catch (error) {
    const statusCode = Number(error && error.statusCode);
    if (statusCode >= 400 && statusCode < 500) {
      return renderError(statusCode, error.message);
    }
    throw error;
  }

  console.info("[receipts] shared upload saved submissionId=%d rid=%s", submissionId, req.requestId);
  // Vercel (Fluid compute) keeps this work alive up to 300 s: stay well inside it.
  const deadlineAt = (req.receivedAt || Date.now()) + SHARED_ANALYSIS_BUDGET_MS;
  const afterUpload = async () => {
    let routed = null;
    try {
      routed = await analyzeAndRouteSharedReceiptSubmission({
        submissionId,
        actor: { userId: null, username: "shared_receipt_portal" },
      });
    } catch (error) {
      console.error(
        `[receipts] shared automation failed submissionId=${submissionId}`,
        error,
      );
      await exec("UPDATE receipt_shared_submissions SET status = ?, error = ?, matchReason = ?, updatedAt = ? WHERE id = ? AND status = ?", [
        "needs_review", String(error.message || error).slice(0, 500), "Documento ricevuto. Analisi non completata: verifica dello studio richiesta.", new Date().toISOString(), Number(submissionId), "processing",
      ]);
    }

    const matchedClient =
      routed &&
      routed.promoted &&
      routed.promoted.ok &&
      routed.promoted.client
        ? routed.promoted.client
        : null;
    if (!routed?.skipped && !routed?.deferred) await notifyAdminsSharedSubmission({ matchedClient, submissionId });
    return matchedClient;
  };
  // Retries a deferred analysis (e.g. Groq rate limit) and any other due submission.
  const recoverAfterUpload = () => recoverSharedReceipts({
    onProcessed: notifyAdminsSharedSubmission,
    budgetMs: Math.max(0, deadlineAt - Date.now()),
    waitForRetries: true,
  });
  if (wantsUploadAcknowledgement(req)) {
    runReceiptUploadAfterResponse(async () => {
      await afterUpload();
      await recoverAfterUpload();
    });
    return res.json({ ok: true });
  }
  const matchedClient = await afterUpload();
  runReceiptUploadAfterResponse(recoverAfterUpload);

  return res.render("receipts/thanks", {
    title: "Ricevuta inviata",
    client: matchedClient,
    token,
    retryUrl: formAction,
    sharedPortal: true,
  });
}

router.get("/cron/receipt-recovery", asyncHandler(async (req, res) => {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || req.headers.authorization !== "Bearer " + secret) return res.sendStatus(401);
  const processed = await recoverSharedReceipts({ onProcessed: notifyAdminsSharedSubmission });
  const purged = await purgeUploadNetworkData();
  res.json({ processed, purged });
}));

// Opening the admin pages resumes analyses whose retry time has passed.
function kickSharedReceiptRecovery() {
  return runReceiptUploadAfterResponse(() => recoverSharedReceipts({ onProcessed: notifyAdminsSharedSubmission }));
}

router.post(
  "/invia-bonifico/:token",
  // Vercel counts the function time from the request, including the file upload.
  (req, _res, next) => { req.receivedAt = Date.now(); next(); },
  uploadLimiter,
  upload.single("file"),
  asyncHandler(handleSharedUploadSubmit),
);

router.post(
  "/r/:token",
  uploadLimiter,
  upload.single("file"),
  asyncHandler(handleUploadSubmit),
);

router.get("/rata/:token", viewLimiter, asyncHandler((req, res, next) => renderUploadPage(req, res, next, {
  formAction: "/rata/" + encodeURIComponent(normalizeToken(req.params.token)),
})));
router.post("/rata/:token", uploadLimiter, upload.single("file"), asyncHandler(handleUploadSubmit));

router.post(
  "/ricevuta/:token",
  uploadLimiter,
  upload.single("file"),
  asyncHandler(handleUploadSubmit),
);

router.get(
  "/r/:token/grazie",
  viewLimiter,
  asyncHandler(async (req, res, next) => {
    const token = normalizeToken(req.params.token);
    const resolved = await resolveActiveUploadLink(token);
    if (!resolved.ok) return next();
    return res.render("receipts/thanks", {
      title: "Ricevuta inviata",
      client: resolved.link.client,
      token,
      retryUrl: `/r/${encodeURIComponent(token)}`,
    });
  }),
);

router.get(
  "/ricevuta/:token/grazie",
  viewLimiter,
  asyncHandler(async (req, res) => {
    const token = normalizeToken(req.params.token);
    const resolved = await resolveActiveUploadLink(token);
    if (!resolved.ok) {
      return res.status(resolved.statusCode).render("receipts/not-found", {
        title: "Link non valido",
        reason: resolved.reason,
      });
    }

    return res.render("receipts/thanks", {
      title: "Ricevuta inviata",
      client: resolved.link.client,
      token,
      retryUrl: `/r/${encodeURIComponent(token)}`,
    });
  }),
);

router.post(
  "/api/receipts/upload-init",
  express.json({ limit: "50kb" }),
  apiInitLimiter,
  asyncHandler(async (req, res) => {
    const rawToken = req.body && req.body.token;
    const resolved = await resolveActiveUploadLink(rawToken);
    if (!resolved.ok) {
      return res.status(resolved.statusCode).json({ error: resolved.reason });
    }
    const token = resolved.token;

    const grantResult = await issueReceiptUploadGrant({
      linkId: resolved.link.id,
      clientId: resolved.link.client.id,
      maxSizeBytes: MAX_UPLOAD_BYTES,
      allowedMimeTypes: ALLOWED_UPLOAD_MIME_TYPES,
      ttlSeconds: RECEIPT_UPLOAD_GRANT_TTL_SECONDS,
      ip: getRequestIp(req),
      userAgent: String(req.headers["user-agent"] || ""),
      metadata: {
        source: "upload-init",
      },
    });
    if (!grantResult) {
      return res.status(500).json({ error: "Impossibile inizializzare upload" });
    }

    await insertReceiptUploadAudit({
      linkId: resolved.link.id,
      clientId: resolved.link.client.id,
      eventType: "upload_init_issued",
      filename: String(req.body && req.body.filename ? req.body.filename : ""),
      mimeType: String(req.body && req.body.mimeType ? req.body.mimeType : ""),
      sizeBytes:
        req.body && req.body.sizeBytes != null
          ? Number(req.body.sizeBytes)
          : null,
      objectKey: "",
      checksum: String(req.body && req.body.checksum ? req.body.checksum : ""),
      ip: getRequestIp(req),
      userAgent: String(req.headers["user-agent"] || ""),
      metadata: {
        grantId: grantResult.grant.id,
      },
    });

    return res.json({
      ok: true,
      uploadGrantToken: grantResult.grantToken,
      expiresAt: grantResult.grant.expiresAt,
      policy: {
        mode: RECEIPT_UPLOAD_POLICY,
      },
      upload: {
        method: "POST",
        endpoint: `/r/${encodeURIComponent(token)}`,
        fieldName: "file",
        maxSizeBytes: MAX_UPLOAD_BYTES,
        allowedMimeTypes: ALLOWED_UPLOAD_MIME_TYPES,
      },
    });
  }),
);

router.post(
  "/api/receipts/confirm",
  express.json({ limit: "50kb" }),
  apiConfirmLimiter,
  asyncHandler(async (req, res) => {
    const rawToken = req.body && req.body.token;
    const uploadGrantToken = normalizeToken(
      req.body && req.body.uploadGrantToken,
    );
    const objectKey = String(req.body && req.body.objectKey ? req.body.objectKey : "");
    const checksum = String(req.body && req.body.checksum ? req.body.checksum : "");

    const resolved = await resolveActiveUploadLink(rawToken);
    if (!resolved.ok) {
      return res.status(resolved.statusCode).json({ error: resolved.reason });
    }
    const token = resolved.token;
    if (!uploadGrantToken) {
      return res.status(400).json({ error: "uploadGrantToken obbligatorio" });
    }

    const grant = await findReceiptUploadGrantByToken(uploadGrantToken);
    if (!grant) {
      return res.status(404).json({ error: "Grant upload non valido" });
    }
    if (Number(grant.linkId) !== Number(resolved.link.id)) {
      return res.status(403).json({ error: "Grant non associato al link" });
    }
    if (String(grant.status) !== "issued") {
      return res.status(409).json({ error: "Grant gia utilizzato o non valido" });
    }
    if (grant.expiresAt && String(grant.expiresAt) < new Date().toISOString()) {
      return res.status(410).json({ error: "Grant upload scaduto" });
    }

    const confirmed = await confirmReceiptUploadGrant({
      grantId: grant.id,
      checksum,
      objectKey,
      metadata: {
        source: "confirm-endpoint",
        filename: String(req.body && req.body.filename ? req.body.filename : ""),
      },
    });
    await touchReceiptUploadLinkLastUsed(resolved.link.id);
    await insertReceiptUploadAudit({
      linkId: resolved.link.id,
      clientId: resolved.link.client.id,
      eventType: "upload_confirmed",
      filename: String(req.body && req.body.filename ? req.body.filename : ""),
      mimeType: String(req.body && req.body.mimeType ? req.body.mimeType : ""),
      sizeBytes:
        req.body && req.body.sizeBytes != null
          ? Number(req.body.sizeBytes)
          : null,
      objectKey,
      checksum,
      ip: getRequestIp(req),
      userAgent: String(req.headers["user-agent"] || ""),
      metadata: {
        grantId: grant.id,
      },
    });

    return res.json({
      ok: true,
      grantId: grant.id,
      confirmedAt: confirmed ? confirmed.confirmedAt : new Date().toISOString(),
      objectKey,
    });
  }),
);

router.use((err, req, res, next) => {
  if (err && err.name === "MulterError") {
    const token = normalizeToken(req.params.token);
    console.error("[multer] receipt upload:", err.code, err.message);
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).render(
        "receipts/upload",
        buildUploadErrorViewModelFromRequest(req, {
          token,
          error: `Il file che hai scelto è troppo grande. Può pesare al massimo ${mbLabel(MAX_UPLOAD_BYTES)} MB.`,
        }),
      );
    }
    return res.status(400).render(
      "receipts/upload",
      buildUploadErrorViewModelFromRequest(req, {
        token,
        error: "Non siamo riusciti a caricare il tuo file. Riprova.",
      }),
    );
  }
  if (
    err &&
    (err.code === "UNSUPPORTED_RECEIPT_FILE" ||
      (err.message && err.message.includes("Tipo di file")))
  ) {
    const token = normalizeToken(req.params.token);
    return res.status(400).render(
      "receipts/upload",
      buildUploadErrorViewModelFromRequest(req, {
        token,
        error: err.message,
      }),
    );
  }
  next(err);
});

const adminRouter = express.Router();

adminRouter.get(
  "/receipts/:id/file",
  asyncHandler(async (req, res) => {
    const receipt = await getReceiptFile(Number(req.params.id));
    if (!receipt) return res.status(404).render("404", { title: "Non trovato" });

    const buf = Buffer.from(receipt.fileBase64, "base64");
    res.setHeader("Content-Type", receipt.mimeType);
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${receipt.filename}"`,
    );
    res.setHeader("Content-Length", buf.length);
    res.send(buf);
  }),
);

adminRouter.post(
  "/receipts/:id/analyze",
  asyncHandler(async (req, res) => {
    const receiptId = Number(req.params.id);
    const initialReturnTo = safeReturnTo(req.body.returnTo || req.query.returnTo);

    if (!Number.isFinite(receiptId) || receiptId <= 0) {
      if (req.flash) req.flash("error", "Ricevuta non valida.");
      return res.redirect(initialReturnTo);
    }

    const receipt = await getPaymentReceiptById(receiptId, { includeFile: false });
    if (!receipt) {
      if (req.flash) req.flash("error", "Ricevuta non trovata.");
      return res.redirect(initialReturnTo);
    }

    const returnTo = safeReturnTo(
      req.body.returnTo || req.query.returnTo || `/clients/${Number(receipt.clientId)}`,
    );

    try {
      const processed = await processReceiptAutomation({
        receiptId: Number(receiptId),
        actor: {
          userId: req.session?.user?.id || null,
          username: req.session?.user?.username || "admin",
        },
        preferStoredManual: false,
      });

      if (!processed || !processed.ok) {
        if (req.flash) {
          req.flash("error", "Analisi IA non completata. Verifica manuale richiesta.");
        }
        return res.redirect(returnTo);
      }

      const updated = await getPaymentReceiptById(receiptId, { includeFile: false });
      if (!updated) {
        if (req.flash) req.flash("error", "Ricevuta aggiornata non disponibile.");
        return res.redirect(returnTo);
      }

      const amountLabel =
        updated.amountCentsExtracted != null
          ? `€ ${euroFromCents(updated.amountCentsExtracted)}`
          : "n/d";
      const dateLabel = updated.transferDate || "n/d";
      const confidenceLabel =
        updated.extractionConfidence != null
          ? `${Math.round(Number(updated.extractionConfidence) * 100)}%`
          : "n/d";
      const needsReview = ["pending_review", "parse_failed", "rejected"].includes(
        String(updated.reviewStatus || ""),
      );

      if (req.flash) {
        if (needsReview) {
          req.flash(
            "success",
            `Analisi completata (${dateLabel}, ${amountLabel}, conf. ${confidenceLabel}). Da verificare.`,
          );
        } else {
          req.flash(
            "success",
            `Analisi completata (${dateLabel}, ${amountLabel}, conf. ${confidenceLabel}).`,
          );
        }
        if (updated.aiAnalysisStatus === "error") {
          const publicDetail =
            String(updated.extractionError || "").trim() ||
            "Analisi automatica non disponibile: verifica manuale richiesta.";
          req.flash("error", `Dettaglio analisi: ${publicDetail.slice(0, 180)}`);
        }
      }

      return res.redirect(returnTo);
    } catch (err) {
      const detail = String(err && err.message ? err.message : err).slice(0, 220);
      console.error(`[receipts] analyze failed receiptId=${receiptId}: ${detail}`);
      if (err && err.stack) {
        console.error(String(err.stack));
      }
      if (req.flash) {
        req.flash("error", `Analisi IA fallita: ${detail || "errore tecnico"}.`);
      }
      return res.redirect(returnTo);
    }
  }),
);

adminRouter.delete(
  "/receipts/:id",
  asyncHandler(async (req, res) => {
    await deleteReceipt(Number(req.params.id));
    if (req.flash) req.flash("success", "Ricevuta eliminata.");
    res.redirect(safeReturnTo(req.query.returnTo));
  }),
);

adminRouter.post(
  "/clients/:id/receipt-link/disable",
  asyncHandler(async (req, res) => {
    const clientId = Number(req.params.id);
    const client = await findClientById(clientId);
    if (!client) return res.status(404).render("404", { title: "Non trovato" });

    const changed = await setReceiptUploadLinkStatusByClientId(
      clientId,
      "disabled",
      {
        source: "admin_disable",
        userId: req.session?.user?.id || null,
      },
    );

    if (req.flash) {
      req.flash(
        "success",
        changed > 0 ? "Link ricevute disattivato." : "Nessun link da disattivare.",
      );
    }
    res.redirect(`/clients/${clientId}`);
  }),
);

adminRouter.post(
  "/clients/:id/receipt-link/enable",
  asyncHandler(async (req, res) => {
    const clientId = Number(req.params.id);
    const client = await findClientById(clientId);
    if (!client) return res.status(404).render("404", { title: "Non trovato" });

    const changed = await setReceiptUploadLinkStatusByClientId(
      clientId,
      "active",
      {
        source: "admin_enable",
        userId: req.session?.user?.id || null,
      },
    );

    if (req.flash) {
      req.flash(
        "success",
        changed > 0 ? "Link ricevute riattivato." : "Nessun link da riattivare.",
      );
    }
    res.redirect(`/clients/${clientId}`);
  }),
);

adminRouter.get(
  "/clients/:id/receipt-link/status",
  asyncHandler(async (req, res) => {
    const clientId = Number(req.params.id);
    const status = await getReceiptUploadLinkByClientId(clientId);
    if (!status) return res.status(404).json({ error: "Link non trovato" });
    const activity = await getReceiptUploadActivityByClientId(clientId);
    return res.json({
      id: status.id,
      clientId: status.clientId,
      status: status.status,
      createdAt: status.createdAt,
      lastUsedAt: status.lastUsedAt,
      expiresAt: status.expiresAt,
      activity: activity
        ? {
            stage: activity.stage,
            receiptCount: activity.receiptCount,
            lastActivityAt: activity.lastActivityAt,
            uploadInitIssuedAt: activity.uploadInitIssuedAt,
            uploadConfirmedAt: activity.uploadConfirmedAt,
            uploadCompletedAt: activity.uploadCompletedAt,
            latestReceiptCreatedAt: activity.latestReceiptCreatedAt,
          }
        : null,
    });
  }),
);

module.exports = { publicRouter: router, adminRouter, kickSharedReceiptRecovery };
