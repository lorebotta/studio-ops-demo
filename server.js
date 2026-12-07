// server.js
require("dotenv").config();

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const bodyParser = require("body-parser");
const methodOverride = require("method-override");
const cookieSession = require("cookie-session");
const flash = require("connect-flash");
const ejs = require("ejs");
const { localizePages } = require("./src/localization");
const dayjs = require("dayjs");

const pushRoutes = require("./routes/push");
const googleCalendarRoutes = require("./routes/google-calendar");
const {
  publicRouter: receiptPublicRoutes,
  adminRouter: receiptAdminRoutes,
} = require("./routes/receipts");
const quietanzeRoutes = require("./routes/quietanze");

const {
  ensureDb,
  reconcileAllClientRenewals,
  ensurePaymentAuditTable,
} = require("./src/store");
const {
  getDuePaymentsVisibleCount,
  normalizeMonth,
} = require("./src/duePaymentsService");
const {
  ensureDefaultUsers,
  requireAuth,
  requireRole,
  getCurrentUser,
} = require("./src/auth");

const {
  todayISO,
  clientEffectiveStatus,
  notContactedRecently,
  notSnoozed,
} = require("./src/helpers");
const {
  reconcileMissingReceiptRenewals,
} = require("./src/bankTransferService");

const authRoutes = require("./routes/auth");
const dashboardRoutes = require("./routes/dashboard");
const clientsRoutes = require("./routes/clients");
const sessionsRoutes = require("./routes/sessions");
const paymentsRoutes = require("./routes/payments");
const promotionsRoutes = require("./routes/promotions");
const instructorRealignmentRoutes = require("./routes/instructor-realignment");
const exportsRoutes = require("./routes/exports");
const followupsRoutes = require("./routes/followups");
const usersRoutes = require("./routes/users");

const IS_VERCEL = !!process.env.VERCEL;
const IS_PROD = process.env.NODE_ENV === "production" || IS_VERCEL;

/**
 * Gli asset hanno cache immutable di un anno: la versione nell'URL deve quindi
 * cambiare ogni volta che cambia il loro contenuto. REPL_SLUG e package.version
 * restano invariati tra molti deploy e possono lasciare HTML nuovo + CSS vecchio.
 */
function buildAssetVersion() {
  const hash = crypto.createHash("sha256");
  const assetFiles = [
    "public/css/styles.css",
    "public/js/main.js",
    "public/js/assisted-payments.js",
    "public/js/promotions.js",
    "public/img/logo.png",
  ];
  let includedFiles = 0;

  for (const relativePath of assetFiles) {
    try {
      hash.update(relativePath);
      hash.update(fs.readFileSync(path.join(__dirname, relativePath)));
      includedFiles += 1;
    } catch (_) {
      // Il fallback sotto mantiene avviabile un bundle privo di un asset opzionale.
    }
  }

  if (includedFiles > 0) return hash.digest("hex").slice(0, 16);

  return String(
    process.env.VERCEL_GIT_COMMIT_SHA ||
      require("./package.json").version ||
      "dev",
  )
    .trim()
    .slice(0, 40);
}

const ASSET_VERSION = buildAssetVersion();
const RAW_DUE_PAYMENTS_BADGE_CACHE_MS = Number(
  process.env.DUE_PAYMENTS_BADGE_CACHE_MS ?? 30000,
);
const DUE_PAYMENTS_BADGE_CACHE_MS =
  process.env.NODE_ENV === "test"
    ? 0
    : Math.max(
        0,
        Number.isFinite(RAW_DUE_PAYMENTS_BADGE_CACHE_MS)
          ? RAW_DUE_PAYMENTS_BADGE_CACHE_MS
          : 30000,
      );

const RAW_SESSION_SECRET = (process.env.SESSION_SECRET || "").trim();
if (IS_PROD && !RAW_SESSION_SECRET) {
  throw new Error("SESSION_SECRET obbligatorio in produzione");
}
const SESSION_SECRET = RAW_SESSION_SECRET || crypto.randomBytes(32).toString("hex");

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const RECEIPTS_ALLOW_STAFF =
  String(process.env.RECEIPTS_ALLOW_STAFF || "").trim() === "1";

app.disable("x-powered-by");

/**
 * Copia SOLO le chiavi enumerable proprie (Object.keys) in un oggetto a prototipo nullo.
 * Così non entrano proprietà ereditate / non-enumerable che possono rompere EJS (es. include).
 */
function copySafe(target, source, skipKeys = new Set()) {
  if (!source || typeof source !== "object") return;
  for (const k of Object.keys(source)) {
    if (k === "include") continue;
    if (skipKeys.has(k)) continue;
    target[k] = source[k];
  }
}

const SKIP_FROM_OPTIONS = new Set([
  "_locals",
  "cache",
  "settings",
  "_events",
  "_eventsCount",
  "_maxListeners",
]);

app.engine("ejs", (filePath, options, callback) => {
  const data = Object.create(null);

  copySafe(data, options && options._locals);
  copySafe(data, options, SKIP_FROM_OPTIONS);

  const ejsOptions = {
    filename: filePath,
    cache: !!(options && options.cache),
    views: options && options.settings && options.settings.views,
  };

  return ejs.renderFile(filePath, data, ejsOptions, callback);
});

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.set("view cache", IS_PROD);

// Dietro proxy solo in ambienti proxy-aware (Vercel).
app.set("trust proxy", IS_VERCEL ? 1 : false);

// Health check (no auth, no session, no DB – diagnostica Vercel)
app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, ts: Date.now() });
});

function sendHiddenAsset(req, res) {
  res.status(404).type("text/plain; charset=utf-8").send("Not found");
}

function requireAuthenticatedAsset(req, res, next) {
  if (req.session && req.session.user) return next();
  return sendHiddenAsset(req, res);
}

function privateAssetHeaders(res) {
  res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
}

function publicAssetHeaders(res) {
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
}

function serviceWorkerHeaders(res) {
  res.setHeader("Cache-Control", "no-cache");
}

const STATIC_OPTIONS = {
  dotfiles: "deny",
  etag: true,
  fallthrough: true,
  index: false,
};

const PRIVATE_STATIC_OPTIONS = {
  ...STATIC_OPTIONS,
  setHeaders: privateAssetHeaders,
};

const PUBLIC_STATIC_OPTIONS = {
  ...STATIC_OPTIONS,
  setHeaders: publicAssetHeaders,
};

// Security headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

// Static pubblici espliciti. Non montare mai tutta /public a root:
// Vercel deve esporre solo gli URL scelti, non anche /public/<file>.
app.use("/public", sendHiddenAsset);
app.use("/css", express.static(path.join(PUBLIC_DIR, "css"), PUBLIC_STATIC_OPTIONS));
app.use("/img", express.static(path.join(PUBLIC_DIR, "img"), PUBLIC_STATIC_OPTIONS));
app.get("/manifest.webmanifest", (req, res, next) => {
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.sendFile(path.join(PUBLIC_DIR, "manifest.webmanifest"), (err) => {
    if (err) next(err);
  });
});
app.use("/css", sendHiddenAsset);
app.use("/img", sendHiddenAsset);

// Parsing
app.use(bodyParser.urlencoded({ extended: true }));
app.use(methodOverride("_method"));

// In Vercel forziamo POST/PUT/DELETE redirect -> GET (303),
// evitando 404 quando il client riusa il metodo originale su route solo GET.
app.use((req, res, next) => {
  const originalRedirect = res.redirect.bind(res);
  res.redirect = function patchedRedirect(statusOrUrl, maybeUrl) {
    const isWriteMethod = req.method !== "GET" && req.method !== "HEAD";

    if (typeof statusOrUrl === "number") {
      if (IS_VERCEL && isWriteMethod && statusOrUrl === 302) {
        return originalRedirect(303, maybeUrl);
      }
      return originalRedirect(statusOrUrl, maybeUrl);
    }

    if (IS_VERCEL && isWriteMethod) {
      return originalRedirect(303, statusOrUrl);
    }
    return originalRedirect(statusOrUrl);
  };
  next();
});

// Request ID + structured logging
const { requestId, requestLogger, requestPathForLog } = require("./src/middleware");
const { instructorOptions } = require("./src/instructors");
app.use(requestId);
app.use(requestLogger);

// Sessione in cookie (compatibile Vercel)
app.use(
  cookieSession({
    name: "cmc_session",
    keys: [SESSION_SECRET],
    maxAge: 1000 * 60 * 60 * 24 * 30, // 30 giorni
    sameSite: "lax",
    secure: IS_PROD,
    httpOnly: true,
    path: "/",
  }),
);

app.use(flash());

// ✅ Default locals "anti-ReferenceError"
app.use((req, res, next) => {
  res.locals.user = null;
  res.locals.canSeeMoney = false;
  res.locals.isAdmin = false;
  res.locals.canManageReceiptsPdf = false;
  res.locals.duePaymentsCount = 0;
  res.locals.originalUrl = req.originalUrl || "/";
  res.locals.assetVersion = ASSET_VERSION;
  res.locals.asset = (assetPath) => {
    const raw = String(assetPath || "");
    if (!raw) return "";
    const sep = raw.includes("?") ? "&" : "?";
    return `${raw}${sep}v=${encodeURIComponent(ASSET_VERSION || "dev")}`;
  };
  // Insegnanti disponibili nei menu a tendina di tutte le pagine.
  res.locals.instructorOptions = instructorOptions;
  // Flash messages for toast rendering in nav.ejs
  res.locals.flashSuccess = req.flash ? req.flash("success") : [];
  res.locals.flashError = req.flash ? req.flash("error") : [];
  next();
});

// JavaScript applicativo: serve solo dopo login.
app.use(
  "/js",
  requireAuthenticatedAsset,
  express.static(path.join(PUBLIC_DIR, "js"), PRIVATE_STATIC_OPTIONS),
);
app.get("/sw.js", requireAuthenticatedAsset, (req, res, next) => {
  serviceWorkerHeaders(res);
  res.sendFile(path.join(PUBLIC_DIR, "sw.js"), (err) => {
    if (err) next(err);
  });
});
app.use("/js", sendHiddenAsset);
app.use(localizePages(IS_PROD));

// init DB + utenti default (ritentabile su errore)
let _initDone = false;
let _initPromise = null;

async function tryInit() {
  if (_initDone) return;
  if (_initPromise) return _initPromise;

  _initPromise = (async () => {
    const t0 = Date.now();
    let tAfterEnsureDb = t0;
    let tAfterPaymentAudit = t0;
    let tAfterDefaultUsers = t0;
    let tAfterBackfill = t0;
    try {
      await ensureDb();
      await reconcileAllClientRenewals();
      tAfterEnsureDb = Date.now();
      await ensurePaymentAuditTable();
      tAfterPaymentAudit = Date.now();
      await ensureDefaultUsers();
      tAfterDefaultUsers = Date.now();
      const backfillDefault = IS_VERCEL ? "0" : "1";
      const shouldRunBackfill =
        String(
          process.env.BANK_TRANSFER_RENEWAL_BACKFILL_ON_INIT || backfillDefault,
        ).trim() !== "0";
      if (shouldRunBackfill) {
        try {
          const limit = Number(
            process.env.BANK_TRANSFER_RENEWAL_BACKFILL_LIMIT || 1000,
          );
          const backfill = await reconcileMissingReceiptRenewals({
            actor: { userId: null, username: "system_init_backfill" },
            limit,
          });
          if (backfill && Number(backfill.applied || 0) > 0) {
            console.log(
              "[cmc] Backfill rinnovi bonifici: applied=%d scanned=%d skipped=%d errors=%d",
              Number(backfill.applied || 0),
              Number(backfill.scanned || 0),
              Number(backfill.skipped || 0),
              Number(backfill.errors || 0),
            );
          }
        } catch (e) {
          console.error("[cmc] Backfill rinnovi bonifici fallito:", e);
        }
      }
      tAfterBackfill = Date.now();
      _initDone = true;
      console.log(
        "[cmc] Init completato. total=%dms ensureDb=%dms paymentAudit=%dms defaultUsers=%dms backfill=%dms",
        tAfterBackfill - t0,
        tAfterEnsureDb - t0,
        tAfterPaymentAudit - tAfterEnsureDb,
        tAfterDefaultUsers - tAfterPaymentAudit,
        tAfterBackfill - tAfterDefaultUsers,
      );
    } catch (e) {
      console.error(
        "[cmc] Init FALLITO. total=%dms ensureDb=%dms paymentAudit=%dms defaultUsers=%dms backfill=%dms",
        Date.now() - t0,
        tAfterEnsureDb - t0,
        tAfterPaymentAudit - tAfterEnsureDb,
        tAfterDefaultUsers - tAfterPaymentAudit,
        tAfterBackfill - tAfterDefaultUsers,
      );
      console.error("[cmc] Init FALLITO:", e);
      _initPromise = null;
      throw e;
    }
  })();

  return _initPromise;
}

function canSkipInitForRequest(req) {
  const method = String(req.method || "").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  const p = req.path || String(req.url || "").split("?")[0] || "/";

  if (p === "/login") return true;
  if (p === "/" && !(req.session && req.session.user)) return true;
  return false;
}

// In ambienti long-running inizializziamo appena possibile; su Vercel evitiamo
// lavoro DB durante cold start di asset, health check e login GET anonimo.
const _firstInit = IS_VERCEL ? Promise.resolve() : tryInit().catch(() => {});

app.use(async (req, res, next) => {
  try {
    if (!_initDone && !canSkipInitForRequest(req)) {
      await tryInit();
    }
    next();
  } catch (e) {
    console.error(
      `[cmc][init-fail] ${req.method} ${requestPathForLog(req)}`,
      e.message,
    );
    if (!res.headersSent) {
      res
        .status(503)
        .send(
          '<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Servizio non disponibile</title>' +
            "<style>body{font-family:system-ui,sans-serif;text-align:center;padding:60px 20px;background:#F7F3EC;color:#0F262B}" +
            "h1{color:#1D4D56}a{color:#00797E}</style></head>" +
            "<body><h1>503 &ndash; Servizio temporaneamente non disponibile</h1>" +
            "<p>Il database non risponde. Riprova tra qualche secondo.</p>" +
            '<a href="/">Riprova</a></body></html>',
        );
    }
  }
});

// user + permessi in views
app.use((req, res, next) => {
  const u = getCurrentUser(req);
  const role = u ? String(u.role || "") : "";
  res.locals.user = u;
  res.locals.canSeeMoney = role === "admin";
  res.locals.isAdmin = role === "admin";
  res.locals.canManageReceiptsPdf =
    role === "admin" || (role === "staff" && RECEIPTS_ALLOW_STAFF);
  next();
});

// URL corrente in views
app.use((req, res, next) => {
  res.locals.originalUrl = req.originalUrl || "/";
  next();
});

// Public
app.use(authRoutes);

// ✅ Portale ricevute (pubblico, no auth)
app.use(receiptPublicRoutes);
app.use(quietanzeRoutes.publicRouter);

// ✅ Google Calendar integration
app.use(googleCalendarRoutes);

// Push
app.use(pushRoutes);

// Badge navbar admin: conteggio "Da incassare" mese corrente
let _duePaymentsBadgeCache = null;

async function getCachedDuePaymentsBadgeCount(month) {
  const key = String(month || "");
  const now = Date.now();
  if (
    DUE_PAYMENTS_BADGE_CACHE_MS > 0 &&
    _duePaymentsBadgeCache &&
    _duePaymentsBadgeCache.key === key &&
    _duePaymentsBadgeCache.expiresAt > now
  ) {
    return _duePaymentsBadgeCache.count;
  }

  const count = await getDuePaymentsVisibleCount({ month });
  _duePaymentsBadgeCache = {
    key,
    count: Number(count || 0),
    expiresAt: now + DUE_PAYMENTS_BADGE_CACHE_MS,
  };
  return _duePaymentsBadgeCache.count;
}

app.use(requireAuth, async (req, res, next) => {
  try {
    if (!res.locals.isAdmin || !["GET", "HEAD"].includes(req.method)) {
      res.locals.duePaymentsCount = 0;
      return next();
    }

    if ((req.path || "/") === "/") {
      return next();
    }

    const month = normalizeMonth(dayjs().format("YYYY-MM"));
    res.locals.duePaymentsCount = await getCachedDuePaymentsBadgeCount(month);
  } catch (_) {
    res.locals.duePaymentsCount = 0;
  }
  next();
});

// Protected
app.use(requireAuth, dashboardRoutes);
app.use(requireAuth, clientsRoutes);
app.use(requireAuth, sessionsRoutes);
app.use(requireAuth, followupsRoutes);
app.use(requireAuth, quietanzeRoutes.protectedRouter);

// Admin only
app.use(requireAuth, requireRole("admin"), instructorRealignmentRoutes);
app.use(requireAuth, requireRole("admin"), paymentsRoutes, promotionsRoutes);
app.use(requireAuth, requireRole("admin"), receiptAdminRoutes);
app.use(requireAuth, requireRole("admin"), exportsRoutes);
app.use(requireAuth, requireRole("admin"), usersRoutes);

// 404
app.use((req, res) => {
  res.status(404).render("404", { title: "Pagina non trovata" });
});

// Multer error handler (safety net for file upload errors)
app.use((err, req, res, next) => {
  if (err && err.name === "MulterError") {
    console.error("[multer]", err.code, err.message);
    if (!res.headersSent) {
      return res.status(400).render("500", { title: "Errore upload" });
    }
    return;
  }
  next(err);
});

// 500 (structured logging)
app.use((err, req, res, next) => {
  const user =
    req.session && req.session.user ? req.session.user.username : "anon";
  console.error(
    `[cmc][500] ${req.method} ${requestPathForLog(req)} user=${user}`,
    err,
  );
  if (res.headersSent) return;
  res.status(500).render("500", { title: "Errore interno" });
});

// ✅ Monitor "quasi real-time" (solo processi long-running: locale/Replit, NON Vercel)
(function startRealtimeMonitorIfPossible() {
  if (IS_VERCEL) return;

  const enabled = String(process.env.REALTIME_MONITOR || "1").trim() !== "0";
  if (!enabled) return;

  let realtimeMonitor = null;
  try {
    realtimeMonitor = require("./src/realtimeMonitor");
  } catch (e) {
    console.warn(
      "[cmc] realtimeMonitor non trovato (ok se non lo usi):",
      e.message,
    );
    return;
  }

  const minutes = Number(process.env.REALTIME_MONITOR_INTERVAL_MINUTES || 15);
  const intervalMs =
    Number.isFinite(minutes) && minutes > 0
      ? minutes * 60 * 1000
      : 15 * 60 * 1000;

  _firstInit
    .then(() => {
      realtimeMonitor.start({ intervalMs });
      console.log(
        `[cmc] Realtime monitor attivo ogni ${Math.round(intervalMs / 60000)} min`,
      );
    })
    .catch((e) =>
      console.warn("[cmc] Realtime monitor non avviato:", e.message),
    );
})();

// Local dev: ascolta su porta
if (require.main === module) {
  app.listen(PORT, "127.0.0.1", () => {
    console.log(`[cmc] App avviata su http://127.0.0.1:${PORT}`);
  });
}

// Vercel: esporta l'app (senza listen)
module.exports = app;
