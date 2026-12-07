const express = require("express");
const multer = require("multer");

const {
  MAX_TEXT_LINES,
  MAX_FILES,
  MAX_FILE_BYTES,
  createAssistedImport,
  listAssistedImports,
  getAssistedImport,
  getItem,
  getImportCounters,
  buildImportDetail,
  scheduleImportProcessing,
  processImportQueue,
  updateItemDraft,
  applyItemDecision,
  confirmSafeItems,
  cancelAssistedImport,
  restartAssistedImportAnalysis,
  deleteAssistedImport,
  normalizeMethod,
  paymentMethodLabel,
} = require("../src/assistedPaymentImportService");
const { asyncHandler } = require("../src/middleware");
const { todayISO, fromCents, serviceLabel, instructorLabel } = require("../src/helpers");

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_BYTES,
    files: MAX_FILES,
  },
});

function actorFromReq(req) {
  const user = req.session && req.session.user ? req.session.user : null;
  return {
    userId: user && user.id != null ? Number(user.id) : null,
    username: user ? String(user.username || "") : "",
  };
}

function safeImportReturnTo(value, fallbackId) {
  const raw = String(value || "").trim();
  if (/^\/payments\/assistiti(?:\/\d+)?(?:\?.*)?$/.test(raw)) return raw;
  if (fallbackId) return `/payments/assistiti/${encodeURIComponent(Number(fallbackId))}`;
  return "/payments/assistiti";
}

function euroFromCents(cents) {
  if (cents == null || !Number.isFinite(Number(cents))) return "";
  return (Number(cents) / 100).toFixed(2).replace(".", ",");
}

function wantsJson(req) {
  return String(req.get("accept") || "").includes("application/json");
}

function handleUpload(req, res, next) {
  upload.array("files", MAX_FILES)(req, res, (err) => {
    if (!err) return next();
    const msg =
      err.code === "LIMIT_FILE_SIZE"
        ? `File troppo grande. Dimensione massima: ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB.`
        : err.code === "LIMIT_FILE_COUNT"
          ? `Troppi file. Massimo ${MAX_FILES} file per importazione.`
          : "Errore nel caricamento dei file.";
    if (wantsJson(req)) return res.status(400).json({ ok: false, error: msg });
    if (req.flash) req.flash("error", msg);
    return res.redirect("/payments/assistiti");
  });
}

router.get(
  "/payments/assistiti",
  asyncHandler(async (req, res) => {
    const imports = await listAssistedImports({ limit: 30 });
    return res.render("payments/assisted-imports/index", {
      title: "Inserimento pagamenti assistito",
      imports,
      today: todayISO(),
      maxTextLines: MAX_TEXT_LINES,
      maxFiles: MAX_FILES,
      maxFileBytes: MAX_FILE_BYTES,
      paymentMethodLabel,
    });
  }),
);

router.post(
  "/payments/assistiti",
  handleUpload,
  asyncHandler(async (req, res) => {
    const inputText = String(req.body.text || req.body.inputText || "").trim();
    const files = Array.isArray(req.files) ? req.files : [];
    const defaultDate = String(req.body.defaultDate || "").trim() || todayISO();
    const defaultMethod = normalizeMethod(req.body.defaultMethod);

    try {
      const importId = await createAssistedImport({
        inputText,
        files,
        defaultDate,
        defaultMethod,
        actor: actorFromReq(req),
      });
      if (wantsJson(req)) return res.json({ ok: true, redirect: `/payments/assistiti/${importId}` });
      if (req.flash) req.flash("success", "Bozza importazione salvata. Analisi avviata.");
      return res.redirect(`/payments/assistiti/${encodeURIComponent(importId)}`);
    } catch (err) {
      if (wantsJson(req)) return res.status(400).json({ ok: false, error: err.message || "Impossibile creare l’importazione." });
      if (req.flash) {
        req.flash(
          "error",
          err && err.message ? String(err.message) : "Impossibile creare l'importazione.",
        );
      }
      return res.redirect("/payments/assistiti");
    }
  }),
);

router.get(
  "/payments/assistiti/:id",
  asyncHandler(async (req, res) => {
    const importId = Number(req.params.id);
    const detail = await buildImportDetail(importId);
    if (!detail) {
      if (req.flash) req.flash("error", "Importazione assistita non trovata.");
      return res.redirect("/payments/assistiti");
    }

    if (
      !["completed", "cancelled"].includes(detail.import.status) &&
      (Number(detail.counters.pending || 0) > 0 ||
        Number(detail.counters.analyzing || 0) > 0)
    ) {
      scheduleImportProcessing(importId);
    }
    res.set("Cache-Control", "no-store");
    return res.render(req.query.fragment === "1" ? "payments/assisted-imports/_review" : "payments/assisted-imports/show", {
      title: "Inserimento pagamenti assistito",
      assistedImport: detail.import,
      items: detail.items,
      priceList: detail.priceList,
      counters: detail.counters,
      clients: detail.clients,
      recentImports: detail.recentImports,
      labels: detail.labels,
      fromCents,
      euroFromCents,
      paymentMethodLabel,
      serviceLabel,
      instructorLabel,
      returnTo: `/payments/assistiti/${encodeURIComponent(importId)}`,
    });
  }),
);

router.get(
  "/payments/assistiti/:id/status",
  asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const importId = Number(req.params.id);
    const imp = await getAssistedImport(importId);
    if (!imp) return res.status(404).json({ ok: false, error: "not_found" });
    const counters = await getImportCounters(importId);
    return res.json({
      ok: true,
      status: imp.status,
      statusLabel: imp.statusLabel,
      updatedAt: imp.updatedAt,
      counters,
      isWorking:
        !["completed", "cancelled"].includes(imp.status) &&
        (Number(counters.pending || 0) > 0 || Number(counters.analyzing || 0) > 0),
    });
  }),
);

router.post(
  "/payments/assistiti/:id/process",
  asyncHandler(async (req, res) => {
    const importId = Number(req.params.id);
    const imp = await getAssistedImport(importId);
    if (!imp) {
      if (req.flash) req.flash("error", "Importazione assistita non trovata.");
      return res.redirect("/payments/assistiti");
    }
    if (imp.status === "cancelled" || String(req.body.retry || "") === "1") {
      const result = await restartAssistedImportAnalysis(importId);
      if (req.accepts("json") && !req.accepts("html")) {
        return res.status(result.ok ? 200 : 400).json(result);
      }
      if (req.flash) {
        if (result.ok) {
          req.flash("success", `Analisi riavviata. Righe rimesse in coda: ${result.changedItems}.`);
        } else {
          req.flash("error", "Non ci sono righe riavviabili in questa importazione.");
        }
      }
      return res.redirect(safeImportReturnTo(req.body.returnTo, importId));
    }
    await processImportQueue(importId);
    if (req.accepts("json") && !req.accepts("html")) {
      return res.json({ ok: true });
    }
    return res.redirect(safeImportReturnTo(req.body.returnTo, importId));
  }),
);

router.post(
  "/payments/assistiti/:id/confirm-safe",
  asyncHandler(async (req, res) => {
    const importId = Number(req.params.id);
    const result = await confirmSafeItems(importId, actorFromReq(req));
    if (wantsJson(req)) return res.json({ ok: result.errors === 0, ...result, error: result.firstError, message: `${result.created} pagamenti registrati, ${result.skipped} righe escluse, ${result.errors} errori.` });
    if (req.flash) {
      const msg = `Conferma righe sicure: ${result.created} create, ${result.skipped} saltate, ${result.errors} errori.`;
      if (result.errors > 0) req.flash("error", `${msg} ${result.firstError || ""}`.trim());
      else req.flash("success", msg);
    }
    return res.redirect(safeImportReturnTo(req.body.returnTo, importId));
  }),
);

router.post(
  "/payments/assistiti/:id/cancel",
  asyncHandler(async (req, res) => {
    const importId = Number(req.params.id);
    const result = await cancelAssistedImport(importId, actorFromReq(req));
    if (req.accepts("json") && !req.accepts("html")) {
      return res.status(result.ok ? 200 : 400).json(result);
    }
    if (req.flash) {
      if (result.ok) {
        req.flash(
          "success",
          result.changedItems > 0
            ? `Analisi interrotta. Righe non ancora analizzate: ${result.changedItems}.`
            : "Analisi interrotta.",
        );
      } else if (result.error === "import_already_completed") {
        req.flash("error", "Importazione gia completata: non puo essere interrotta.");
      } else {
        req.flash("error", "Impossibile interrompere l'importazione.");
      }
    }
    return res.redirect(safeImportReturnTo(req.body.returnTo, importId));
  }),
);

router.post(
  "/payments/assistiti/:id/delete",
  asyncHandler(async (req, res) => {
    const importId = Number(req.params.id);
    const result = await deleteAssistedImport(importId);
    if (req.accepts("json") && !req.accepts("html")) {
      return res.status(result.ok ? 200 : 404).json(result);
    }
    if (req.flash) {
      if (result.ok) req.flash("success", `Importazione #${importId} eliminata dalla cronologia.`);
      else req.flash("error", "Importazione assistita non trovata.");
    }
    return res.redirect("/payments/assistiti");
  }),
);

router.get("/payments/assistiti/:id/items/:itemId/file", asyncHandler(async (req, res) => {
  const item = await getItem(Number(req.params.itemId), { includeFile: true });
  if (!item || item.importId !== Number(req.params.id) || !item.fileBase64) return res.sendStatus(404);
  res.set({ "Content-Type": item.mimeType, "Cache-Control": "private, no-store",
    "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox" });
  return res.send(Buffer.from(item.fileBase64, "base64"));
}));

router.post(
  "/payments/assistiti/items/:itemId/update",
  asyncHandler(async (req, res) => {
    const itemId = Number(req.params.itemId);
    const result = await updateItemDraft({
      itemId,
      form: req.body || {},
    });
    if (wantsJson(req)) return res.status(result.ok ? 200 : 400).json(result);
    if (req.flash) {
      if (result.ok) req.flash("success", "Riga aggiornata.");
      else req.flash("error", result.error || "Impossibile aggiornare la riga.");
    }
    return res.redirect(safeImportReturnTo(req.body.returnTo, req.body.importId));
  }),
);

router.post(
  "/payments/assistiti/items/:itemId/decision",
  asyncHandler(async (req, res) => {
    const itemId = Number(req.params.itemId);
    const result = await applyItemDecision({
      itemId,
      form: req.body || {},
      actor: actorFromReq(req),
    });
    if (wantsJson(req)) return res.status(result.ok ? 200 : 400).json(result);
    if (req.flash) {
      if (result.ok) {
        if (result.status === "created") {
          req.flash("success", `Pagamento #${result.paymentId} creato.`);
        } else if (result.status === "linked") {
          req.flash("success", `Riga collegata al pagamento #${result.paymentId}.`);
        } else {
          req.flash("success", "Decisione salvata.");
        }
      } else {
        req.flash("error", result.error || "Impossibile confermare la riga.");
      }
    }
    return res.redirect(safeImportReturnTo(req.body.returnTo, req.body.importId));
  }),
);

module.exports = router;
