const express = require("express");
const crypto = require("crypto");

const {
  createReceiptForPayment,
  getReceiptById,
  findReceiptByPaymentId,
  listReceipts,
  deleteGeneratedReceipt,
  findReceiptByTokenHash,
  rotateReceiptPublicToken,
  getPaymentById,
  getFullClientById,
} = require("../src/store");
const { asyncHandler, rateLimit } = require("../src/middleware");
const { serviceLabel } = require("../src/helpers");

const publicRouter = express.Router();
const protectedRouter = express.Router();

function renderReceiptPdf(res, receipt) {
  return require("../src/receiptPdf").renderReceiptPdf(res, receipt);
}

function receiptsAllowStaff() {
  return String(process.env.RECEIPTS_ALLOW_STAFF || "").trim() === "1";
}

function getSessionUser(req) {
  return req.session && req.session.user ? req.session.user : null;
}

function isAdmin(req) {
  const user = getSessionUser(req);
  return !!user && String(user.role) === "admin";
}

function canAccessReceipts(req) {
  const user = getSessionUser(req);
  if (!user) return false;
  const role = String(user.role || "");
  if (role === "admin") return true;
  if (role === "staff" && receiptsAllowStaff()) return true;
  return false;
}

function requireReceiptsAccess(req, res, next) {
  if (canAccessReceipts(req)) return next();
  if (req.flash) req.flash("error", "Non autorizzato.");
  return res.redirect(303, "/");
}

function safeReturnTo(v, fallback = "/quietanze") {
  const value = String(v || "").trim();
  if (/^\/quietanze(\?.*)?$/.test(value)) return value;
  if (/^\/quietanze\/\d+(\?.*)?$/.test(value)) return value;
  if (/^\/payments(\?.*)?$/.test(value)) return value;
  if (/^\/clients\/\d+(\?.*)?$/.test(value)) return value;
  return fallback;
}

function normalizeDate(value, fallback = "") {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (!raw && fallback) return normalizeDate(fallback, "");
  return "";
}

function normalizeMonth(value) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  return "";
}

function normalizeYear(value) {
  const raw = Number(value);
  if (Number.isFinite(raw) && raw >= 2000 && raw <= 2999) return Math.trunc(raw);
  return "";
}

function receiptDescriptionDefault(payment) {
  const serviceText = serviceLabel(payment && payment.service);
  if (!serviceText || serviceText === "-") {
    return "Corrispettivo specifico attivita istituzionale";
  }
  return `Corrispettivo specifico attivita istituzionale - ${serviceText}`;
}

function parseBolloRequired(value, fallback) {
  if (value === undefined || value === null || value === "") return !!fallback;
  const raw = String(value).trim().toLowerCase();
  return raw === "1" || raw === "on" || raw === "true" || raw === "yes";
}

function absoluteUrl(req, path) {
  const host = req.get("host");
  return `${req.protocol}://${host}${path}`;
}

const publicLinkRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: "Troppi accessi al link pubblico. Riprova tra poco.",
});

publicRouter.get(
  "/r/:token",
  publicLinkRateLimit,
  asyncHandler(async (req, res) => {
    const token = String(req.params.token || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(token)) {
      return res.status(404).render("404", { title: "Non trovato" });
    }

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const receipt = await findReceiptByTokenHash(tokenHash);
    if (!receipt) {
      return res.status(404).render("404", { title: "Non trovato" });
    }

    return renderReceiptPdf(res, receipt);
  }),
);

protectedRouter.use("/quietanze", requireReceiptsAccess);

protectedRouter.all("/quietanze", (req, res, next) => {
  if (req.method === "GET") return next();
  return res.redirect(303, "/quietanze");
});

protectedRouter.get(
  "/quietanze",
  asyncHandler(async (req, res) => {
    const filters = {
      year: normalizeYear(req.query.year),
      month: normalizeMonth(req.query.month),
      client: String(req.query.client || "").trim(),
    };

    const receipts = await listReceipts(filters);
    const flashLinks = req.flash ? req.flash("receiptPublicUrl") : [];
    const oneTimePublicUrl =
      isAdmin(req) && flashLinks.length ? String(flashLinks[0] || "") : "";

    return res.render("receipts/list", {
      title: "Quietanze",
      receipts,
      filters,
      isAdmin: isAdmin(req),
      oneTimePublicUrl,
    });
  }),
);

protectedRouter.get(
  "/quietanze/issue/:paymentId",
  asyncHandler(async (req, res) => {
    const paymentId = Number(req.params.paymentId);
    const payment = await getPaymentById(paymentId);

    if (!payment) {
      if (req.flash) req.flash("error", "Pagamento non trovato.");
      return res.status(404).render("404", { title: "Non trovato" });
    }

    const existing = await findReceiptByPaymentId(paymentId);
    if (existing) {
      if (req.flash) req.flash("success", "Quietanza gia presente per questo pagamento.");
      return res.redirect(`/quietanze/${existing.id}`);
    }

    const client = payment.clientId ? await getFullClientById(payment.clientId) : null;
    const amountCents = Number(payment.amountCents || 0);
    const defaultBolloRequired = amountCents > 7747;
    const returnTo = safeReturnTo(req.query.returnTo, "/payments");

    return res.render("receipts/issue", {
      title: "Crea quietanza",
      payment,
      client,
      error: null,
      returnTo,
      form: {
        description: receiptDescriptionDefault(payment),
        issuedAt: new Date().toISOString().slice(0, 10),
        bolloRequired: defaultBolloRequired,
        bolloCents: 200,
        notes: "",
      },
    });
  }),
);

protectedRouter.post(
  "/quietanze/issue/:paymentId",
  asyncHandler(async (req, res) => {
    const paymentId = Number(req.params.paymentId);
    const payment = await getPaymentById(paymentId);

    if (!payment) {
      if (req.flash) req.flash("error", "Pagamento non trovato.");
      return res.status(404).render("404", { title: "Non trovato" });
    }

    const client = payment.clientId ? await getFullClientById(payment.clientId) : null;
    const amountCents = Number(payment.amountCents || 0);
    const defaultBolloRequired = amountCents > 7747;
    const returnTo = safeReturnTo(req.body.returnTo, "/payments");

    const description = String(req.body.description || "").trim();
    const issuedAt = normalizeDate(req.body.issuedAt);
    const bolloRequired = parseBolloRequired(
      req.body.bolloRequired,
      defaultBolloRequired,
    );
    const bolloCents = Math.max(0, Number(req.body.bolloCents || 0));
    const notes = String(req.body.notes || "").trim();

    const form = {
      description,
      issuedAt: issuedAt || new Date().toISOString().slice(0, 10),
      bolloRequired,
      bolloCents: Number.isFinite(bolloCents) ? Math.trunc(bolloCents) : 0,
      notes,
    };

    if (!description) {
      return res.render("receipts/issue", {
        title: "Crea quietanza",
        payment,
        client,
        error: "Inserisci la causale.",
        returnTo,
        form,
      });
    }
    if (description.length > 600) {
      return res.render("receipts/issue", {
        title: "Crea quietanza",
        payment,
        client,
        error: "Causale troppo lunga (max 600 caratteri).",
        returnTo,
        form,
      });
    }
    if (!issuedAt) {
      return res.render("receipts/issue", {
        title: "Crea quietanza",
        payment,
        client,
        error: "Data emissione non valida.",
        returnTo,
        form,
      });
    }
    if (!Number.isFinite(bolloCents) || bolloCents < 0 || bolloCents > 100000) {
      return res.render("receipts/issue", {
        title: "Crea quietanza",
        payment,
        client,
        error: "Importo bollo non valido.",
        returnTo,
        form,
      });
    }

    const result = await createReceiptForPayment(
      paymentId,
      {
        description,
        issuedAt,
        bolloRequired,
        bolloCents: form.bolloCents,
        notes,
      },
      getSessionUser(req),
    );

    if (result.created && isAdmin(req) && result.publicToken) {
      const publicUrl = absoluteUrl(req, `/r/${result.publicToken}`);
      if (req.flash) req.flash("receiptPublicUrl", publicUrl);
    }

    if (req.flash) {
      req.flash(
        "success",
        result.created
          ? `Quietanza ${result.receipt.number} creata.`
          : `Quietanza gia esistente: ${result.receipt.number}.`,
      );
    }

    return res.redirect(303, "/quietanze");
  }),
);

protectedRouter.get(
  "/quietanze/:receiptId",
  asyncHandler(async (req, res) => {
    const receipt = await getReceiptById(req.params.receiptId);
    if (!receipt) {
      return res.status(404).render("404", { title: "Non trovato" });
    }

    const flashLinks = req.flash ? req.flash("receiptPublicUrl") : [];
    const oneTimePublicUrl = isAdmin(req) && flashLinks.length
      ? String(flashLinks[0] || "")
      : "";

    return res.render("receipts/show", {
      title: `Quietanza ${receipt.number}`,
      receipt,
      oneTimePublicUrl,
      isAdmin: isAdmin(req),
      returnTo: safeReturnTo(req.query.returnTo, "/quietanze"),
    });
  }),
);

protectedRouter.get(
  "/quietanze/:receiptId/pdf",
  asyncHandler(async (req, res) => {
    const receipt = await getReceiptById(req.params.receiptId);
    if (!receipt) {
      return res.status(404).render("404", { title: "Non trovato" });
    }
    return renderReceiptPdf(res, receipt);
  }),
);

protectedRouter.post(
  "/quietanze/:receiptId/delete",
  asyncHandler(async (req, res) => {
    if (!isAdmin(req)) {
      if (req.flash) req.flash("error", "Solo admin puo eliminare quietanze.");
      return res.redirect(303, safeReturnTo(req.body.returnTo, "/quietanze"));
    }

    const receipt = await deleteGeneratedReceipt(req.params.receiptId);
    if (!receipt) {
      if (req.flash) req.flash("error", "Quietanza non trovata.");
      return res.redirect(303, safeReturnTo(req.body.returnTo, "/quietanze"));
    }

    if (req.flash) req.flash("success", `Quietanza ${receipt.number} eliminata.`);
    return res.redirect(303, "/quietanze");
  }),
);

protectedRouter.post(
  "/quietanze/:receiptId/public-link",
  asyncHandler(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");

    if (!isAdmin(req)) {
      return res.status(403).json({ error: "Non autorizzato." });
    }

    const existing = await getReceiptById(req.params.receiptId);
    if (!existing) {
      return res.status(404).json({ error: "Quietanza non trovata." });
    }

    const rotated = await rotateReceiptPublicToken(req.params.receiptId);
    if (!rotated || !rotated.publicToken) {
      return res.status(500).json({ error: "Impossibile generare link." });
    }

    return res.json({
      ok: true,
      url: absoluteUrl(req, `/r/${rotated.publicToken}`),
      receiptNumber: rotated.receipt ? rotated.receipt.number : "",
    });
  }),
);

module.exports = { publicRouter, protectedRouter };
