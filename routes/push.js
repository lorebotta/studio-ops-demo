const express = require("express");

const { readDb, writeDb, nextId } = require("../src/store");
const { requireAuth } = require("../src/auth");
const { todayISO } = require("../src/helpers");
const { isConfigured, publicKey, sendToMany } = require("../src/pushService");
const { getDuePaymentsBoard, normalizeMonth } = require("../src/duePaymentsService");

const { register, unregister } = require("../src/realtimeHub");

const { asyncHandler } = require("../src/middleware");

const router = express.Router();

function currentUserId(req) {
  const u = req.session && req.session.user ? req.session.user : null;
  return u ? Number(u.id) : null;
}

function isAdmin(user) {
  return !!user && String(user.role || "") === "admin";
}

async function computeDailyPriorities(db, today) {
  const month = normalizeMonth(String(today || "").slice(0, 7));
  const board = await getDuePaymentsBoard({
    month,
    showSnoozed: false,
    showRecent: false,
    sort: "priority",
    dir: "asc",
  });
  const dueVisible = Number(board.counters.dueVisible || 0);
  const paidMissingReceipt = Number(board.counters.paidMissingReceiptVisible || 0);
  const creditsToFix = (db.enrollments || []).filter(
    (e) => !!e.needsCredit,
  ).length;

  const sessionsToday = (db.sessions || []).filter(
    (s) => String(s.date) === String(today),
  ).length;

  const counts = {
    dueVisible,
    paidMissingReceipt,
    creditsToFix,
    sessionsToday,
  };

  const parts = [];
  if (dueVisible > 0) parts.push(`${dueVisible} da incassare`);
  if (paidMissingReceipt > 0) parts.push(`${paidMissingReceipt} senza ricevuta`);
  if (creditsToFix > 0) parts.push(`${creditsToFix} da regolare`);
  if (sessionsToday > 0) parts.push(`${sessionsToday} lezioni oggi`);

  const hasAnything = parts.length > 0;

  const body = hasAnything
    ? `Priorità: ${parts.join(" · ")}.`
    : "Nessuna priorità segnata oggi.";

  const url =
    dueVisible > 0 || paidMissingReceipt > 0
      ? `/due-payments?month=${encodeURIComponent(month)}`
      : sessionsToday > 0
        ? `/calendar?date=${today}`
        : "/";

  return { counts, hasAnything, body, url, month, board };
}

function duePaymentsBody(total, counts) {
  const parts = [];
  if (counts && counts.paidMissingReceiptVisible) {
    parts.push(`Senza ricevuta ${counts.paidMissingReceiptVisible}`);
  }
  const detail = parts.length ? ` (${parts.join(" · ")})` : "";
  return `Da incassare: ${total}${detail}`;
}

// --- REALTIME (SSE) -------------------------------------------------
router.get(
  "/realtime/status",
  requireAuth,
  asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    return res.json({
      enabled: !process.env.VERCEL,
      reason: process.env.VERCEL ? "vercel_serverless" : "",
    });
  }),
);

// Endpoint SSE: aggiorna badge e toast in-app (senza refresh).
router.get(
  "/realtime/stream",
  requireAuth,
  asyncHandler(async (req, res) => {
    // SSE non affidabile su serverless
    if (process.env.VERCEL) {
      return res.status(204).end();
    }

    const userId = currentUserId(req);
    if (!userId) return res.status(401).end();

    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    if (typeof res.flushHeaders === "function") res.flushHeaders();

    // Registra connessione
    const connId = register(userId, res);

    // Hello + stato iniziale da incassare (utile per badge appena apri pagina)
    try {
      const user = req.session && req.session.user ? req.session.user : null;
      const month = normalizeMonth(todayISO().slice(0, 7));
      let board = { counters: { dueVisible: 0, paidMissingReceiptVisible: 0 } };
      if (isAdmin(user)) {
        board = await getDuePaymentsBoard({
          month,
          showSnoozed: false,
          showRecent: false,
          sort: "priority",
          dir: "asc",
        });
      }
      const total = Number(board.counters.dueVisible || 0);

      res.write(`event: hello\n`);
      res.write(
        `data: ${JSON.stringify({
          now: new Date().toISOString(),
          userId,
        })}\n\n`,
      );

      res.write(`event: duePayments\n`);
      res.write(
        `data: ${JSON.stringify({
          month,
          total,
          counts: board.counters,
          body: duePaymentsBody(total, board.counters),
          url: `/due-payments?month=${encodeURIComponent(month)}`,
          notify: false,
          source: "initial",
        })}\n\n`,
      );
    } catch (_) {
      // best effort
    }

    // keep-alive (molti proxy chiudono connessioni “mute”)
    const keepAlive = setInterval(() => {
      try {
        res.write(`:keepalive ${Date.now()}\n\n`);
      } catch (_) {
        // se fallisce, chiudi
        clearInterval(keepAlive);
        unregister(connId);
      }
    }, 25000);

    req.on("close", () => {
      clearInterval(keepAlive);
      unregister(connId);
    });
  }),
);

// Test realtime “in-app” (non push): comodo su Replit per capire subito se SSE funziona
router.post(
  "/realtime/test",
  requireAuth,
  asyncHandler(async (req, res) => {
    const userId = currentUserId(req);
    if (!userId) return res.status(401).json({ ok: false });

    // Non importa che sia staff: è un test per l’utente loggato
    const { broadcastToUserIds } = require("../src/realtimeHub");
    broadcastToUserIds([userId], "toast", {
      title: "Studio Demo",
      body: "Realtime OK ✅ (SSE attivo)",
      url: "/",
    });

    res.json({ ok: true });
  }),
);

// --- Config ---
router.get(
  "/push/vapidPublicKey",
  requireAuth,
  asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ configured: isConfigured(), publicKey: publicKey() || "" });
  }),
);

// --- Subscribe ---
router.post(
  "/push/subscribe",
  requireAuth,
  express.json({ limit: "200kb" }),
  asyncHandler(async (req, res) => {
    if (!isConfigured()) {
      return res.status(503).json({
        ok: false,
        error: "Notifiche non configurate sul server (VAPID mancante).",
      });
    }

    const userId = currentUserId(req);
    if (!userId) return res.status(401).json({ ok: false });

    const sub = req.body || {};
    const endpoint = String(sub.endpoint || "").trim();
    const p256dh = String(
      sub.keys && sub.keys.p256dh ? sub.keys.p256dh : "",
    ).trim();
    const auth = String(sub.keys && sub.keys.auth ? sub.keys.auth : "").trim();

    if (!endpoint || !p256dh || !auth) {
      return res
        .status(400)
        .json({ ok: false, error: "Subscription non valida." });
    }

    const db = await readDb();
    db.pushSubscriptions = db.pushSubscriptions || [];

    const now = new Date().toISOString();
    const ua = String(req.headers["user-agent"] || "").slice(0, 300);

    const existing =
      db.pushSubscriptions.find((x) => String(x.endpoint) === endpoint) || null;

    if (existing) {
      existing.userId = userId;
      existing.p256dh = p256dh;
      existing.auth = auth;
      existing.userAgent = ua;
      existing.updatedAt = now;
    } else {
      db.pushSubscriptions.push({
        id: nextId(db, "push_subscriptions"),
        userId,
        endpoint,
        p256dh,
        auth,
        userAgent: ua,
        createdAt: now,
        updatedAt: now,
      });
    }

    await writeDb(db);
    res.json({ ok: true });
  }),
);

// --- Unsubscribe ---
router.post(
  "/push/unsubscribe",
  requireAuth,
  express.json({ limit: "50kb" }),
  asyncHandler(async (req, res) => {
    const userId = currentUserId(req);
    if (!userId) return res.status(401).json({ ok: false });

    const endpoint = String(
      req.body && req.body.endpoint ? req.body.endpoint : "",
    ).trim();
    if (!endpoint) return res.status(400).json({ ok: false });

    const db = await readDb();
    db.pushSubscriptions = (db.pushSubscriptions || []).filter(
      (x) => !(Number(x.userId) === userId && String(x.endpoint) === endpoint),
    );
    await writeDb(db);

    res.json({ ok: true });
  }),
);

// --- Test (push) ---
router.post(
  "/push/test",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!isConfigured()) {
      return res.status(503).json({
        ok: false,
        error: "Notifiche non configurate sul server (VAPID mancante).",
      });
    }

    const userId = currentUserId(req);
    const db = await readDb();

    const subs = (db.pushSubscriptions || []).filter(
      (s) => Number(s.userId) === userId,
    );

    const payload = {
      title: "Studio Demo",
      body: "Notifiche attive ✅",
      url: "/",
      tag: "cmc-test",
      requireInteraction: false,
    };

    const r = await sendToMany(subs, payload);

    if (r.goneEndpoints && r.goneEndpoints.length) {
      db.pushSubscriptions = (db.pushSubscriptions || []).filter(
        (s) => !r.goneEndpoints.includes(String(s.endpoint)),
      );
      await writeDb(db);
    }

    res.json({ ok: true, sent: r.sent });
  }),
);

// --- Cron giornaliero (protetto) ---
router.get(
  "/cron/push-daily",
  asyncHandler(async (req, res) => {
    const secret = (process.env.CRON_SECRET || "").trim();
    const isProd =
      String(process.env.NODE_ENV || "") === "production" || !!process.env.VERCEL;
    if (isProd && !secret) {
      return res.status(503).json({
        ok: false,
        error: "CRON_SECRET mancante in produzione.",
      });
    }
    if (secret) {
      const auth = String(req.headers.authorization || "");
      if (auth !== `Bearer ${secret}`)
        return res.status(401).send("Unauthorized");
    }

    if (!isConfigured()) {
      return res.json({
        ok: true,
        configured: false,
        sent: 0,
        reason: "not_configured",
      });
    }

    const db = await readDb();
    const adminIds = new Set(
      (db.users || [])
        .filter((user) => String(user.role || "") === "admin")
        .map((user) => Number(user.id))
        .filter((id) => Number.isFinite(id) && id > 0),
    );
    const allSubs = (db.pushSubscriptions || []).filter((sub) =>
      adminIds.has(Number(sub.userId)),
    );

    if (!allSubs.length) {
      return res.json({
        ok: true,
        configured: true,
        sent: 0,
        reason: "no_subscriptions",
      });
    }

    const today = todayISO();
    const prio = await computeDailyPriorities(db, today);

    const sendEvenIfEmpty = true;

    if (!prio.hasAnything && !sendEvenIfEmpty) {
      return res.json({
        ok: true,
        configured: true,
        sent: 0,
        reason: "nothing_to_report",
        ...prio.counts,
      });
    }

    const payload = {
      title: "Studio Demo",
      body: prio.body,
      url: prio.url,
      tag: `cmc-daily-${today}`,
      requireInteraction: prio.hasAnything,
    };

    const r = await sendToMany(allSubs, payload);

    if (r.goneEndpoints && r.goneEndpoints.length) {
      db.pushSubscriptions = (db.pushSubscriptions || []).filter(
        (s) => !r.goneEndpoints.includes(String(s.endpoint)),
      );
      await writeDb(db);
    }

    res.json({ ok: true, configured: true, sent: r.sent, ...prio.counts });
  }),
);

module.exports = router;
