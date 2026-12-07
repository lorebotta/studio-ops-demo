const express = require("express");

const {
  normalizeMonth,
  normalizeSort,
  normalizeBoardStatus,
  BOARD_SORT_VALUES,
  euroFromCents,
  getBankTransferBoard,
  markReceiptVerified,
  requestTransferResendLink,
  getReceiptReviewData,
  applyManualReview,
  createLinkedPaymentFromReview,
  linkExistingPaymentFromReview,
} = require("../src/bankTransferService");
const {
  autoExpireClientsSql,
  getClientsList,
  unlinkPaymentFromReceipt,
  setPrimaryPaymentForReceipt,
} = require("../src/store");
const {
  todayISO,
  receiptLinkActivityLabel,
  receiptLinkActivityBadgeClass,
} = require("../src/helpers");
const { asyncHandler } = require("../src/middleware");
const {
  buildSharedReceiptUploadUrl,
  listPendingSharedReceiptSubmissions,
  getSharedReceiptSubmission,
  confirmSharedReceiptSubmissionClient,
  rejectSharedReceiptSubmission,
} = require("../src/sharedReceiptUploadService");

const { kickSharedReceiptRecovery } = require("./receipts");

const router = express.Router();
const BOARD_PAGE_SIZE = 50;
const sharedSubmissionTime = new Intl.DateTimeFormat("it-IT", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "Europe/Rome",
});

function getSessionUser(req) {
  return req.session && req.session.user ? req.session.user : null;
}

function isAdmin(req) {
  const u = getSessionUser(req);
  return !!u && String(u.role) === "admin";
}

function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  if (req.flash) req.flash("error", "Non autorizzato.");
  return res.redirect("/");
}

function safeReturnTo(value, fallbackMonth) {
  const raw = String(value || "").trim();
  if (/^\/bonifici(\?.*)?$/.test(raw)) return raw;
  return `/bonifici?month=${encodeURIComponent(normalizeMonth(fallbackMonth))}`;
}

function buildReviewUrl({ receiptId, month, returnTo }) {
  const safeMonth = normalizeMonth(month);
  const safeReturn = safeReturnTo(returnTo, safeMonth);
  return `/bonifici/receipts/${encodeURIComponent(
    Number(receiptId),
  )}/review?month=${encodeURIComponent(safeMonth)}&returnTo=${encodeURIComponent(
    safeReturn,
  )}`;
}

function normalizePage(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  const page = Math.trunc(n);
  return page > 0 ? page : 1;
}

function decorateReceiptLinkActivity(activity) {
  const base =
    activity && typeof activity === "object"
      ? { ...activity }
      : { stage: "never_used", linkStatus: "missing", receiptCount: 0 };
  const stage = String(base.stage || "never_used");
  const linkStatus = String(base.linkStatus || "missing");
  return {
    ...base,
    stage,
    badgeLabel: receiptLinkActivityLabel(stage),
    badgeClass: receiptLinkActivityBadgeClass(stage),
    linkStatusLabel:
      linkStatus === "active"
        ? "Attivo"
        : linkStatus === "disabled"
          ? "Disattivato"
          : "Non creato",
  };
}

router.use(requireAdmin);

router.get(
  "/bonifici",
  asyncHandler(async (req, res) => {
    await autoExpireClientsSql(todayISO());

    const month = normalizeMonth(req.query.month);
    const sort = normalizeSort(req.query.sort);
    const boardStatus = normalizeBoardStatus(req.query.boardStatus);
    const q = String(req.query.q || "").trim();
    const requestedPage = normalizePage(req.query.page);

    kickSharedReceiptRecovery();
    const [board, sharedUploadUrl, pendingSharedSubmissions] = await Promise.all([
      getBankTransferBoard({
        month,
        sort,
        q,
        boardStatus,
        uploadedReview: req.query.uploadedReview,
      }),
      buildSharedReceiptUploadUrl(req),
      listPendingSharedReceiptSubmissions(),
    ]);
    const totalRows = Array.isArray(board.rows) ? board.rows.length : 0;
    const totalPages = Math.max(1, Math.ceil(totalRows / BOARD_PAGE_SIZE));
    const page = Math.min(requestedPage, totalPages);
    const startIdx = (page - 1) * BOARD_PAGE_SIZE;
    const endIdx = startIdx + BOARD_PAGE_SIZE;
    const rows = (board.rows || []).slice(startIdx, endIdx).map((row) => ({
      ...row,
      receiptLinkActivity: decorateReceiptLinkActivity(row.receiptLinkActivity),
    }));
    const pageStart = totalRows > 0 ? startIdx + 1 : 0;
    const pageEnd = totalRows > 0 ? Math.min(endIdx, totalRows) : 0;

    const resendFlash = req.flash ? req.flash("bonificiResendLink") : [];
    const resendInfo = resendFlash.length ? String(resendFlash[0] || "") : "";

    return res.render("payments/bank-transfers", {
      title: "Bonifici",
      month: board.month,
      sort: board.sort,
      boardStatus: board.boardStatus,
      uploadedReview: board.uploadedReview,
      q,
      rows,
      counters: board.counters,
      sortValues: BOARD_SORT_VALUES,
      resendInfo,
      sharedUploadUrl,
      pendingSharedSubmissions,
      sharedSubmissionTime,
      euroFromCents,
      pagination: {
        pageSize: BOARD_PAGE_SIZE,
        currentPage: page,
        totalPages,
        totalRows,
        pageStart,
        pageEnd,
        hasPrev: page > 1,
        hasNext: page < totalPages,
      },
    });
  }),
);

router.post(
  "/bonifici/receipts/:id/verify",
  asyncHandler(async (req, res) => {
    const receiptId = Number(req.params.id);
    const month = normalizeMonth(req.body.month || req.query.month);
    const returnTo = safeReturnTo(req.body.returnTo || req.query.returnTo, month);

    const verified = await markReceiptVerified({
      receiptId,
      actor: {
        userId: req.session && req.session.user ? req.session.user.id : null,
        username: req.session && req.session.user ? req.session.user.username : "",
      },
    });

    if (req.flash) {
      if (verified) req.flash("success", "Ricevuta segnata come verificata.");
      else req.flash("error", "Ricevuta non trovata.");
    }

    return res.redirect(returnTo);
  }),
);

router.post(
  "/bonifici/clients/:id/request-resend",
  asyncHandler(async (req, res) => {
    const clientId = Number(req.params.id);
    const month = normalizeMonth(req.body.month || req.query.month);
    const returnTo = safeReturnTo(req.body.returnTo || req.query.returnTo, month);

    const info = await requestTransferResendLink(clientId);
    if (!info) {
      if (req.flash) req.flash("error", "Cliente non trovato.");
      return res.redirect(returnTo);
    }

    const link = await buildSharedReceiptUploadUrl(req);
    if (req.flash) {
      req.flash("success", `Link reinvio pronto per ${info.clientName}.`);
      req.flash("bonificiResendLink", `${info.clientName}|${link}`);
    }
    return res.redirect(returnTo);
  }),
);

router.get(
  "/bonifici/submissions/:id/file",
  asyncHandler(async (req, res) => {
    const submission = await getSharedReceiptSubmission(
      Number(req.params.id),
      { includeFile: true },
    );
    if (!submission || !submission.fileBase64) {
      return res.status(404).render("404", { title: "Non trovato" });
    }
    const buffer = Buffer.from(submission.fileBase64, "base64");
    const safeFilename =
      String(submission.filename || "bonifico")
        .replace(/[^\x20-\x7e]|["\\]/g, "_")
        .slice(0, 180) || "bonifico";
    res.setHeader(
      "Content-Type",
      submission.mimeType || "application/octet-stream",
    );
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${safeFilename}"`,
    );
    res.setHeader("Content-Length", buffer.length);
    return res.send(buffer);
  }),
);

router.get(
  "/bonifici/submissions/:id/review",
  asyncHandler(async (req, res) => {
    const submission = await getSharedReceiptSubmission(
      Number(req.params.id),
      { includeFile: false },
    );
    if (!submission) {
      if (req.flash) req.flash("error", "Invio non trovato.");
      return res.redirect("/bonifici");
    }
    const clients = await getClientsList({ sort: "name_asc" });
    const returnTo = safeReturnTo(req.query.returnTo, submission.competenceMonth);
    return res.render("payments/bank-transfer-submission-review", {
      title: "Associa bonifico",
      submission,
      clients,
      returnTo,
      error: null,
    });
  }),
);

router.post(
  "/bonifici/submissions/:id/assign",
  asyncHandler(async (req, res) => {
    const submissionId = Number(req.params.id);
    const clientId = Number(req.body.clientId);
    const returnTo = safeReturnTo(req.body.returnTo, req.body.month);
    const reviewUrl = `/bonifici/submissions/${encodeURIComponent(
      submissionId,
    )}/review?returnTo=${encodeURIComponent(returnTo)}`;

    if (!Number.isFinite(clientId) || clientId <= 0) {
      if (req.flash) req.flash("error", "Seleziona un cliente valido.");
      return res.redirect(reviewUrl);
    }

    const assigned = await confirmSharedReceiptSubmissionClient({
      submissionId,
      clientId,
      replaceExisting: ["1", "true", "on", "yes"].includes(
        String(req.body.replaceExisting || "").trim().toLowerCase(),
      ),
      actor: {
        userId: req.session && req.session.user ? req.session.user.id : null,
        username:
          req.session && req.session.user
            ? req.session.user.username
            : "",
      },
    });

    if (!assigned || !assigned.ok) {
      const code = assigned && assigned.error ? String(assigned.error) : "";
      if (req.flash) {
        if (code === "receipt_duplicate_month") {
          req.flash(
            "error",
            "Esiste già una ricevuta per questo cliente e mese. Controlla il file e spunta la sostituzione solo se deve rimpiazzarla.",
          );
        } else if (code === "client_not_found") {
          req.flash("error", "Cliente non trovato.");
        } else {
          req.flash("error", "Impossibile associare il bonifico.");
        }
      }
      return res.redirect(reviewUrl);
    }

    if (req.flash) {
      const message = assigned.alreadyPromoted
        ? "Questo invio è già stato associato."
        : `Bonifico associato a ${assigned.client.fullName}${assigned.replaced ? " e ricevuta precedente sostituita" : ""}.`;
      req.flash("success", message);
      if (assigned.automationError) {
        req.flash(
          "error",
          "Il file è associato, ma l'elaborazione automatica va rilanciata dalla ricevuta.",
        );
      }
    }
    return res.redirect(returnTo);
  }),
);

router.post(
  "/bonifici/submissions/:id/reject",
  asyncHandler(async (req, res) => {
    const submissionId = Number(req.params.id);
    const returnTo = safeReturnTo(req.body.returnTo, req.body.month);
    const rejected = await rejectSharedReceiptSubmission({
      submissionId,
      reason: String(req.body.reason || "").trim(),
      actor: {
        userId: req.session && req.session.user ? req.session.user.id : null,
        username:
          req.session && req.session.user
            ? req.session.user.username
            : "",
      },
    });
    if (req.flash) {
      if (rejected && rejected.ok) {
        req.flash("success", "Invio scartato dalla coda di associazione.");
      } else {
        req.flash("error", "Impossibile scartare questo invio.");
      }
    }
    return res.redirect(returnTo);
  }),
);

router.get(
  "/bonifici/receipts/:id/review",
  asyncHandler(async (req, res) => {
    const receiptId = Number(req.params.id);
    const month = normalizeMonth(req.query.month);
    const review = await getReceiptReviewData(receiptId);
    if (!review) {
      if (req.flash) req.flash("error", "Ricevuta non trovata.");
      return res.redirect(`/bonifici?month=${encodeURIComponent(month)}`);
    }
    const paymentClients = await getClientsList({ sort: "name_asc" });

    const returnTo = safeReturnTo(req.query.returnTo, month);

    return res.render("payments/bank-transfer-review", {
      title: "Revisione bonifico",
      review,
      paymentClients,
      returnTo,
      euroFromCents,
      form: {
        amount: review.manualAmountCents != null
          ? euroFromCents(review.manualAmountCents)
          : review.amountCentsExtracted != null
            ? euroFromCents(review.amountCentsExtracted)
            : "",
        transferDate: review.manualTransferDate || review.transferDate || "",
        competenceMonth: review.competenceMonth || "",
      },
      error: null,
    });
  }),
);

router.post(
  "/bonifici/receipts/:id/linked-payments",
  asyncHandler(async (req, res) => {
    const receiptId = Number(req.params.id);
    const month = normalizeMonth(req.body.month || req.query.month);
    const returnTo = safeReturnTo(req.body.returnTo || req.query.returnTo, month);
    const reviewUrl = buildReviewUrl({ receiptId, month, returnTo });
    const paymentId = Number(req.body.paymentId);

    if (!Number.isFinite(paymentId) || paymentId <= 0) {
      if (req.flash) req.flash("error", "Inserisci un ID pagamento valido.");
      return res.redirect(reviewUrl);
    }

    const linked = await linkExistingPaymentFromReview({
      receiptId,
      paymentId,
      actor: {
        userId: req.session && req.session.user ? req.session.user.id : null,
        username: req.session && req.session.user ? req.session.user.username : "",
      },
    });

    if (!linked || !linked.ok) {
      const code = linked && linked.error ? String(linked.error) : "";
      if (req.flash) {
        if (code === "receipt_not_found") req.flash("error", "Ricevuta non trovata.");
        else if (code === "payment_not_found")
          req.flash("error", "Pagamento non trovato.");
        else req.flash("error", linked?.message || "Impossibile collegare il pagamento.");
      }
      return res.redirect(reviewUrl);
    }

    if (req.flash) {
      if (linked.promotion) {
        req.flash("success", "Pagamento collegato alla rata e ricevuta verificata.");
      } else if (linked.primaryAssigned) {
        req.flash("success", "Pagamento collegato e impostato come principale.");
      } else if (linked.createdLink) {
        req.flash("success", "Pagamento collegato al bonifico.");
      } else {
        req.flash("success", "Pagamento gia collegato al bonifico.");
      }
    }

    return res.redirect(reviewUrl);
  }),
);

router.post(
  "/bonifici/receipts/:id/linked-payments/create",
  asyncHandler(async (req, res) => {
    const receiptId = Number(req.params.id);
    const month = normalizeMonth(req.body.month || req.query.month);
    const returnTo = safeReturnTo(req.body.returnTo || req.query.returnTo, month);
    const reviewUrl = buildReviewUrl({ receiptId, month, returnTo });

    const created = await createLinkedPaymentFromReview({
      receiptId,
      clientIdInput: req.body.clientId,
      amountInput: req.body.amount,
      dateInput: req.body.transferDate,
      competenceMonthInput: req.body.competenceMonth,
      promotionInstallmentId: req.body.promotionInstallmentId,
      ordinaryPayment: req.body.ordinaryPayment === "1",
      notesInput: req.body.notes,
      actor: {
        userId: req.session && req.session.user ? req.session.user.id : null,
        username: req.session && req.session.user ? req.session.user.username : "",
      },
    });

    if (!created || !created.ok) {
      const code = created && created.error ? String(created.error) : "";
      if (req.flash) {
        if (code === "receipt_not_found") req.flash("error", "Ricevuta non trovata.");
        else if (code === "client_not_found") req.flash("error", "Cliente non trovato.");
        else if (created && created.message) req.flash("error", String(created.message));
        else req.flash("error", "Impossibile creare il pagamento da questa ricevuta.");
      }
      return res.redirect(reviewUrl);
    }

    if (req.flash) {
      const paymentId = Number(created.paymentId || 0);
      if (created.promotion) {
        req.flash("success", "Pagamento collegato alla rata e ricevuta verificata.");
      } else if (created.linked && created.linked.primaryAssigned) {
        req.flash(
          "success",
          `Pagamento #${paymentId} creato, collegato e impostato come principale.`,
        );
      } else {
        req.flash("success", `Pagamento #${paymentId} creato e collegato al bonifico.`);
      }
    }

    return res.redirect(reviewUrl);
  }),
);

router.post(
  "/bonifici/receipts/:id/linked-payments/:paymentId/primary",
  asyncHandler(async (req, res) => {
    const receiptId = Number(req.params.id);
    const paymentId = Number(req.params.paymentId);
    const month = normalizeMonth(req.body.month || req.query.month);
    const returnTo = safeReturnTo(req.body.returnTo || req.query.returnTo, month);
    const reviewUrl = buildReviewUrl({ receiptId, month, returnTo });

    const updated = await setPrimaryPaymentForReceipt({
      receiptId,
      paymentId,
      actor: {
        userId: req.session && req.session.user ? req.session.user.id : null,
        username: req.session && req.session.user ? req.session.user.username : "",
      },
    });

    if (!updated || !updated.ok) {
      const code = updated && updated.error ? String(updated.error) : "";
      if (req.flash) {
        if (code === "receipt_not_found") req.flash("error", "Ricevuta non trovata.");
        else if (code === "payment_not_found")
          req.flash("error", "Pagamento non trovato.");
        else req.flash("error", "Impossibile aggiornare il pagamento principale.");
      }
      return res.redirect(reviewUrl);
    }

    if (req.flash) {
      if (updated.changed) req.flash("success", "Pagamento principale aggiornato.");
      else req.flash("success", "Questo pagamento era gia principale.");
    }
    return res.redirect(reviewUrl);
  }),
);

router.post(
  "/bonifici/receipts/:id/linked-payments/:paymentId/unlink",
  asyncHandler(async (req, res) => {
    const receiptId = Number(req.params.id);
    const paymentId = Number(req.params.paymentId);
    const month = normalizeMonth(req.body.month || req.query.month);
    const returnTo = safeReturnTo(req.body.returnTo || req.query.returnTo, month);
    const reviewUrl = buildReviewUrl({ receiptId, month, returnTo });

    const removed = await unlinkPaymentFromReceipt({ receiptId, paymentId });
    if (!removed || !removed.ok) {
      const code = removed && removed.error ? String(removed.error) : "";
      if (req.flash) {
        if (code === "receipt_not_found") req.flash("error", "Ricevuta non trovata.");
        else if (code === "primary_link_cannot_unlink") {
          req.flash(
            "error",
            "Non puoi scollegare il pagamento principale. Imposta prima un altro pagamento come principale.",
          );
        } else req.flash("error", "Impossibile scollegare il pagamento.");
      }
      return res.redirect(reviewUrl);
    }

    if (req.flash) {
      if (removed.removed) req.flash("success", "Pagamento scollegato dal bonifico.");
      else req.flash("error", "Il pagamento non era collegato a questo bonifico.");
    }
    return res.redirect(reviewUrl);
  }),
);

router.post(
  "/bonifici/receipts/:id/review",
  asyncHandler(async (req, res) => {
    const receiptId = Number(req.params.id);
    const returnTo = safeReturnTo(req.body.returnTo, req.body.month);
    const amount = String(req.body.amount || "").trim();
    const transferDate = String(req.body.transferDate || "").trim();
    const competenceMonth = String(req.body.competenceMonth || "").trim();

    const applied = await applyManualReview({
      receiptId,
      amountInput: amount,
      dateInput: transferDate,
      competenceMonthInput: competenceMonth,
      actor: {
        userId: req.session && req.session.user ? req.session.user.id : null,
        username: req.session && req.session.user ? req.session.user.username : "",
      },
    });

    if (!applied || !applied.ok) {
      const review = await getReceiptReviewData(receiptId);
      if (!review) {
        if (req.flash) req.flash("error", "Ricevuta non trovata.");
        return res.redirect(returnTo);
      }
      const paymentClients = await getClientsList({ sort: "name_asc" });

      return res.render("payments/bank-transfer-review", {
        title: "Revisione bonifico",
        review,
        paymentClients,
        returnTo,
        euroFromCents,
        form: {
          amount,
          transferDate,
          competenceMonth,
        },
        error:
          applied && applied.message
            ? applied.message
            : "Dati manuali non validi. Inserisci importo e data.",
      });
    }

    if (req.flash) {
      req.flash("success", "Correzione manuale salvata e rielaborazione completata.");
    }

    return res.redirect(returnTo);
  }),
);

module.exports = router;
