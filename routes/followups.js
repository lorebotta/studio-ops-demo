const express = require("express");
const dayjs = require("dayjs");

const { readDb, writeDb, insertClientRenewal } = require("../src/store");
const { broadcastToUserIds } = require("../src/realtimeHub");
const {
  normalizeMonth,
  normalizeDueSort,
  normalizeDueDir,
  normalizeServiceFilter,
  normalizeInstructorFilter,
  getDuePaymentsBoard,
} = require("../src/duePaymentsService");
const {
  renewalsV2Enabled,
  normalizeGapPolicy,
  buildMonthlyRenewal,
  toClientPatch,
} = require("../src/renewals");
const { todayISO } = require("../src/helpers");
const { asyncHandler } = require("../src/middleware");

const router = express.Router();

function sessionUser(req) {
  return req.session && req.session.user ? req.session.user : null;
}

function isAdmin(req) {
  const user = sessionUser(req);
  return !!user && String(user.role || "") === "admin";
}

function adminUserIds(db) {
  const users = Array.isArray(db.users) ? db.users : [];
  return users
    .filter((user) => String(user.role || "") === "admin")
    .map((user) => Number(user.id))
    .filter((id) => Number.isFinite(id) && id > 0);
}

function duePaymentsBody(board) {
  const counters = board && board.counters ? board.counters : {};
  const dueVisible = Number(counters.dueVisible || 0);
  const missingVisible = Number(counters.paidMissingReceiptVisible || 0);
  const parts = [];
  if (missingVisible > 0) {
    parts.push(`${missingVisible} pagati senza ricevuta`);
  }
  const detail = parts.length ? ` (${parts.join(" · ")})` : "";
  return `Da incassare: ${dueVisible}${detail}`;
}

async function broadcastDuePayments(opts = {}) {
  try {
    const db = await readDb({ includeReceiptFiles: false });
    const ids = adminUserIds(db);
    if (!ids.length) return;

    const month = normalizeMonth(opts.month);
    const board = await getDuePaymentsBoard({
      month,
      showSnoozed: false,
      showRecent: false,
      sort: "priority",
      dir: "asc",
    });

    broadcastToUserIds(ids, "duePayments", {
      month,
      total: board.counters.dueVisible,
      counts: board.counters,
      body: duePaymentsBody(board),
      url: `/due-payments?month=${encodeURIComponent(month)}`,
      notify: !!opts.notify,
      source: opts.source || "due_payments_action",
    });
  } catch (error) {
    console.error("[due-payments][broadcast]", error);
  }
}

function safeReturnTo(value, fallbackMonth) {
  const month = normalizeMonth(fallbackMonth);
  const fallback = `/due-payments?month=${encodeURIComponent(month)}`;
  const raw = String(value || "").trim();
  if (!raw) return fallback;
  if (/^\/due-payments(\?.*)?$/.test(raw)) return raw;
  if (/^\/followups(\?.*)?$/.test(raw)) return raw;
  if (/^\/clients\/\d+$/.test(raw)) return raw;
  if (/^\/bonifici(\?.*)?$/.test(raw)) return raw;
  return fallback;
}

function safeGapPolicy(value) {
  return normalizeGapPolicy(value);
}

router.get(
  "/followups",
  asyncHandler(async (req, res) => {
    const idx = String(req.originalUrl || "").indexOf("?");
    const query = idx >= 0 ? String(req.originalUrl).slice(idx) : "";
    return res.redirect(`/due-payments${query}`);
  }),
);

router.get(
  "/due-payments",
  asyncHandler(async (req, res) => {
    if (!isAdmin(req)) {
      if (req.flash) req.flash("error", "Non hai i permessi per questa sezione.");
      return res.redirect("/");
    }

    const month = normalizeMonth(req.query.month);
    const q = String(req.query.q || "").trim();
    const serviceFilter = normalizeServiceFilter(req.query.service);
    const instructorFilter = normalizeInstructorFilter(req.query.instructor);
    const sort = normalizeDueSort(req.query.sort);
    const dir = normalizeDueDir(req.query.dir);
    const showSnoozed = String(req.query.showSnoozed || "") === "1";
    const showRecent = String(req.query.showRecent || "") === "1";
    const onlyWithPhone = String(req.query.onlyWithPhone || "") === "1";

    const board = await getDuePaymentsBoard({
      month,
      q,
      service: serviceFilter,
      instructor: instructorFilter,
      sort,
      dir,
      showSnoozed,
      showRecent,
      onlyWithPhone,
    });

    return res.render("due-payments/index", {
      title: "Da incassare",
      month: board.month,
      q,
      serviceFilter,
      instructorFilter,
      sort,
      dir,
      showSnoozed,
      showRecent,
      onlyWithPhone,
      today: board.today,
      counters: board.counters,
      dueRows: board.dueRows,
      promotionInstallments: board.promotionInstallments || [],
      paidMissingReceiptRows: board.paidMissingReceiptRows,
    });
  }),
);

router.post(
  ["/due-payments/:id/contacted", "/followups/:id/contacted"],
  asyncHandler(async (req, res) => {
    const db = await readDb({ tables: ['clients', 'users', 'push_subscriptions'] });
    const id = Number(req.params.id);
    const client = (db.clients || []).find((candidate) => Number(candidate.id) === id);
    const month = normalizeMonth(req.body.month || req.query.month);

    if (!client) return res.redirect(safeReturnTo(req.body.returnTo, month));

    const nextDays = Math.max(0, Number.parseInt(req.body.nextDays, 10) || 0);
    const now = new Date().toISOString();
    const today = todayISO();

    client.lastContactedAt = now;
    client.updatedAt = now;
    if (nextDays > 0) {
      client.snoozedUntil = dayjs(today).add(nextDays, "day").format("YYYY-MM-DD");
    } else {
      client.snoozedUntil = null;
    }
    if ("nextFollowupDate" in client) {
      client.nextFollowupDate = client.snoozedUntil || "";
    }

    await writeDb(db);
    await broadcastDuePayments({
      month,
      notify: false,
      source: "due_payments_contacted",
    });

    return res.redirect(safeReturnTo(req.body.returnTo, month));
  }),
);

router.post(
  ["/due-payments/:id/suspend", "/followups/:id/suspend"],
  asyncHandler(async (req, res) => {
    if (!isAdmin(req)) {
      if (req.flash) req.flash("error", "Non hai i permessi per questa sezione.");
      return res.redirect("/");
    }

    const db = await readDb({ tables: ['clients', 'users', 'push_subscriptions'] });
    const id = Number(req.params.id);
    const client = (db.clients || []).find((candidate) => Number(candidate.id) === id);
    const month = normalizeMonth(req.body.month || req.query.month);
    const reason = String(req.body.reason || "").trim();

    if (!client) return res.redirect(safeReturnTo(req.body.returnTo, month));

    if (!reason) {
      if (req.flash) req.flash("error", "Inserisci un motivo prima di sospendere.");
      return res.redirect(safeReturnTo(req.body.returnTo, month));
    }

    const user = sessionUser(req);
    const now = new Date().toISOString();

    client.status = "suspended";
    client.trialType = "none";
    client.updatedAt = now;
    client.snoozedUntil = null;
    if ("nextFollowupDate" in client) client.nextFollowupDate = "";

    client.statusReason = reason.slice(0, 500);
    client.statusChangedAt = now;
    client.statusChangedByUserId = user ? Number(user.id) : null;
    client.statusChangedByUsername = user ? String(user.username || "") : "";

    await writeDb(db);
    await broadcastDuePayments({
      month,
      notify: true,
      source: "due_payments_suspend",
    });

    if (req.flash) req.flash("success", "Cliente segnato come sospeso.");
    return res.redirect(safeReturnTo(req.body.returnTo, month));
  }),
);

router.post(
  ["/due-payments/:id/contacted-renew", "/followups/:id/contacted-renew"],
  asyncHandler(async (req, res) => {
    const db = await readDb({ tables: ['clients', 'users', 'push_subscriptions'] });
    const id = Number(req.params.id);
    const client = (db.clients || []).find((candidate) => Number(candidate.id) === id);
    const month = normalizeMonth(req.body.month || req.query.month);
    if (!client) return res.redirect(safeReturnTo(req.body.returnTo, month));

    const now = new Date().toISOString();
    const today = todayISO();
    const gapPolicy = safeGapPolicy(req.body.gapPolicy);

    client.lastContactedAt = now;
    client.snoozedUntil = null;
    if ("nextFollowupDate" in client) client.nextFollowupDate = "";
    client.updatedAt = now;

    if (renewalsV2Enabled()) {
      try {
        const renewal = buildMonthlyRenewal({
          client,
          months: 1,
          paymentDate: today,
          referenceDate: today,
          gapPolicy,
        });
        Object.assign(client, toClientPatch(renewal, now));
        await writeDb(db);

        const user = sessionUser(req);
        await insertClientRenewal({
          clientId: id,
          source: "due_payments_quick",
          paymentId: null,
          months: 1,
          gapPolicy: renewal.gapPolicy || null,
          oldEndDate: renewal.oldEndDate || "",
          newEndDate: renewal.newEndDate || "",
          oldStatus: renewal.oldStatus || "",
          newStatus: renewal.newStatus || "active",
          oldTrialType: renewal.oldTrialType || "",
          newTrialType: renewal.newTrialType || "none",
          userId: user ? user.id : null,
          username: user ? user.username : "",
          note: "Da incassare: contattato + rinnova 1 mese",
          createdAt: now,
        });
      } catch (error) {
        if (req.flash) {
          if (error && error.code === "gap_policy_required") {
            req.flash(
              "error",
              "Cliente scaduto: seleziona la gap policy per completare contatto + rinnovo.",
            );
          } else {
            req.flash(
              "error",
              error && error.message
                ? error.message
                : "Impossibile completare il rinnovo rapido.",
            );
          }
        }
        return res.redirect(safeReturnTo(req.body.returnTo, month));
      }
    } else {
      await writeDb(db);
    }

    await broadcastDuePayments({
      month,
      notify: false,
      source: "due_payments_contacted_renew",
    });
    if (req.flash) req.flash("success", "Cliente contattato e rinnovo registrato.");
    return res.redirect(safeReturnTo(req.body.returnTo, month));
  }),
);

module.exports = router;
