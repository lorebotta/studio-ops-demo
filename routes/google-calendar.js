const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

const { readDb, writeDb, nextId, readCalendarRoster, applyCalendarRoster,
  listCalendarRosterArchive, restoreCalendarRosterArchive } = require("../src/store");
const { requireAuth, requireRole } = require("../src/auth");
const { asyncHandler } = require("../src/middleware");
const { activityDefaults } = require("../src/activityDefaults");
const { classifyGoogleEvent } = require("../src/googleLessonRules");
const { CalendarRosterError, parseCalendarRosterPlan, reviewCalendarRoster } =
  require("../src/calendarRosterImport");

dayjs.extend(utc);
dayjs.extend(timezone);

const router = express.Router();

// ✅ Protegge tutte le route Google: serve sessione (evita callback senza user e riduce edge-case)
router.use(requireAuth);

const TZ = "Europe/Rome";
const SCOPES = ["https://www.googleapis.com/auth/calendar.readonly"];
const ROSTER_ROUTE = "/integrations/google/roster";
const rosterFile = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 2 } });
let _google = null;

function getGoogle() {
  if (!_google) {
    _google = require("googleapis").google;
  }
  return _google;
}

function googleRedirectUri() {
  // ✅ Supporta sia GOOGLE_REDIRECT_URL che GOOGLE_REDIRECT_URI
  return String(
    (
      process.env.GOOGLE_REDIRECT_URL ||
      process.env.GOOGLE_REDIRECT_URI ||
      ""
    ).trim(),
  );
}

function googleConfigured() {
  return !!(
    (process.env.GOOGLE_CLIENT_ID || "").trim() &&
    (process.env.GOOGLE_CLIENT_SECRET || "").trim() &&
    googleRedirectUri()
  );
}

function oauthClient() {
  const google = getGoogle();
  return new google.auth.OAuth2(
    (process.env.GOOGLE_CLIENT_ID || "").trim(),
    (process.env.GOOGLE_CLIENT_SECRET || "").trim(),
    googleRedirectUri(),
  );
}

function addQuery(path, params) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    .map(
      ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
    )
    .join("&");
  if (!qs) return path;
  return path.includes("?") ? `${path}&${qs}` : `${path}?${qs}`;
}

function safeReturnTo(v) {
  const s = String(v || "").trim();
  if (!s) return "/calendar";
  if (!s.startsWith("/")) return "/calendar";
  if (s.startsWith("//")) return "/calendar";
  if (s.toLowerCase().includes("http:") || s.toLowerCase().includes("https:"))
    return "/calendar";
  return s;
}

function ensureArrays(db) {
  db.users = Array.isArray(db.users) ? db.users : [];
  db.clients = Array.isArray(db.clients) ? db.clients : [];
  db.sessions = Array.isArray(db.sessions) ? db.sessions : [];
  db.enrollments = Array.isArray(db.enrollments) ? db.enrollments : [];
  db.payments = Array.isArray(db.payments) ? db.payments : [];
  db.googleCalendarAuth = Array.isArray(db.googleCalendarAuth)
    ? db.googleCalendarAuth
    : [];
  return db;
}

function userIdFromReq(req) {
  const u = req.session && req.session.user ? req.session.user : null;
  return u ? Number(u.id) : null;
}

function tzStartISO(dateISO) {
  return dayjs.tz(`${dateISO} 00:00`, "YYYY-MM-DD HH:mm", TZ).toISOString();
}

// ✅ timeMax è EXCLUSIVE: uso inizio del giorno successivo
function tzEndISOExclusive(dateISO) {
  return dayjs
    .tz(`${dateISO} 00:00`, "YYYY-MM-DD HH:mm", TZ)
    .add(1, "day")
    .toISOString();
}

function sessionKeyLite(s) {
  return [
    String(s.date || ""),
    String(s.startTime || ""),
    String(s.endTime || ""),
    String(s.service || ""),
    String(s.instructor || ""),
  ].join("|");
}

// Le vecchie note tecniche ("Google: Mat") non servono a chi usa il calendario.
function isTechnicalGoogleNote(notes) {
  return /^google:/i.test(String(notes || "").trim());
}

function normalizeISODate(v, fallback) {
  const s = String(v || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return fallback;
  const d = dayjs(s);
  return d.isValid() ? d.format("YYYY-MM-DD") : fallback;
}

function isSyncTokenGoneError(e) {
  const code =
    (e && (e.code || e.status)) ||
    (e && e.response && (e.response.status || e.response.statusCode)) ||
    null;

  if (Number(code) === 410) return true;

  const msg = String(e && e.message ? e.message : e || "").toLowerCase();
  return (
    msg.includes("410") || msg.includes("gone") || msg.includes("sync token")
  );
}

async function importGoogleIntoSessions({
  db,
  userId,
  fromISO,
  toISO,
  onlyChanges,
}) {
  const authRow =
    (db.googleCalendarAuth || []).find((r) => Number(r.userId) === userId) ||
    null;

  if (!authRow) {
    return {
      ok: false,
      error: "Collega Google Calendar prima di importare.",
      stats: null,
    };
  }

  const refreshToken = String(authRow.refreshToken || "").trim();
  if (!refreshToken) {
    return {
      ok: false,
      error:
        "Token Google mancante. Scollega e ricollega Google Calendar per rigenerarlo.",
      stats: null,
    };
  }

  const client = oauthClient();
  client.setCredentials({ refresh_token: refreshToken });

  const calendar = getGoogle().calendar({ version: "v3", auth: client });
  const calendarId = String(authRow.calendarId || "primary");

  const useSync = !!(onlyChanges && authRow.syncToken);

  const baseParams = {
    calendarId,
    maxResults: 2500,
    singleEvents: true,
    orderBy: "startTime",
    showDeleted: false,
  };

  const timeMin = tzStartISO(fromISO);
  const timeMax = tzEndISOExclusive(toISO);

  let nextSyncToken = null;
  let pageToken = null;

  const seenEventIds = new Set();

  const existingByGoogleId = new Map(
    (db.sessions || [])
      .filter((s) => s.googleEventId)
      .map((s) => [String(s.googleEventId), s]),
  );

  const keyToManualSession = new Map(
    (db.sessions || [])
      .filter((s) => !s.googleEventId)
      .map((s) => [sessionKeyLite(s), s]),
  );

  const enrolledSessionIds = new Set(
    (db.enrollments || []).map((enrollment) => Number(enrollment.sessionId)),
  );
  const removedSessionIds = new Set();
  // Toglie dal gestionale una lezione che in Google non c'è più (o non è una
  // lezione), ma solo se nessuno risulta iscritto: lo storico non si perde.
  function removeLinkedSession(gid) {
    const existing = existingByGoogleId.get(gid);
    if (!existing) return false;
    if (enrolledSessionIds.has(Number(existing.id))) return false;
    removedSessionIds.add(Number(existing.id));
    existingByGoogleId.delete(gid);
    return true;
  }

  let imported = 0;
  let updated = 0;
  let attached = 0;
  let skipped = 0;
  let removed = 0;
  let errors = 0;
  let err1 = "";

  const now = new Date().toISOString();

  async function listAll(params) {
    pageToken = null;
    nextSyncToken = null;

    do {
      const res = await calendar.events.list({
        ...params,
        pageToken: pageToken || undefined,
      });

      const data = res && res.data ? res.data : {};
      const items = Array.isArray(data.items) ? data.items : [];

      if (data.nextSyncToken) nextSyncToken = data.nextSyncToken;
      pageToken = data.nextPageToken || null;

      for (const ev of items) {
        const gid = String(ev.id || "").trim();
        if (!gid) continue;

        if (seenEventIds.has(gid)) {
          skipped++;
          continue;
        }
        seenEventIds.add(gid);

        if (String(ev.status || "") === "cancelled") {
          if (removeLinkedSession(gid)) removed++;
          else skipped++;
          continue;
        }

        // all-day o senza orari: ignora
        if (!ev.start || !ev.end || !ev.start.dateTime || !ev.end.dateTime) {
          skipped++;
          continue;
        }

        const start = dayjs(ev.start.dateTime).tz(TZ);
        const end = dayjs(ev.end.dateTime).tz(TZ);

        if (!start.isValid() || !end.isValid()) {
          errors++;
          if (!err1) err1 = "Evento con date non valide (Google).";
          continue;
        }

        const date = start.format("YYYY-MM-DD");
        const startTime = start.format("HH:mm");
        const endTime = end.format("HH:mm");

        if (date < fromISO || date > toISO) {
          skipped++;
          continue;
        }

        const rule = classifyGoogleEvent({
          summary: ev.summary,
          description: ev.description,
          colorId: ev.colorId,
        });
        if (!rule.lesson) {
          // Formazione di Aurora, compleanni, promemoria...: non sono lezioni.
          if (removeLinkedSession(gid)) removed++;
          else skipped++;
          continue;
        }
        const { service, instructor } = rule;

        const capacity = activityDefaults(service)?.capacity || 1;
        const googleUpdatedAt = ev.updated ? String(ev.updated) : null;

        const candidateKey = sessionKeyLite({
          date,
          startTime,
          endTime,
          service,
          instructor,
        });

        const existing = existingByGoogleId.get(gid) || null;

        if (existing) {
          existing.date = date;
          existing.startTime = startTime;
          existing.endTime = endTime;
          if (existing.service !== service) existing.capacity = capacity;
          existing.service = service;
          // Senza un colore o un'indicazione nel titolo, Google non dice chi
          // insegna: si tiene l'insegnante già registrata nel gestionale.
          if (rule.instructorSource !== "default" || !existing.instructor) {
            existing.instructor = instructor;
          }
          existing.capacity = Number(existing.capacity || capacity) || capacity;

          if (isTechnicalGoogleNote(existing.notes)) existing.notes = "";

          existing.googleCalendarId = calendarId;
          existing.googleUpdatedAt = googleUpdatedAt;

          updated++;
          continue;
        }

        const manual = keyToManualSession.get(candidateKey) || null;
        if (manual) {
          manual.googleEventId = gid;
          manual.googleCalendarId = calendarId;
          manual.googleUpdatedAt = googleUpdatedAt;

          existingByGoogleId.set(gid, manual);
          keyToManualSession.delete(candidateKey);

          attached++;
          continue;
        }

        const id = nextId(db, "sessions");
        const newSession = {
          id,
          date,
          startTime,
          endTime,
          service,
          instructor,
          capacity,
          notes: "",

          googleEventId: gid,
          googleCalendarId: calendarId,
          googleUpdatedAt,

          createdAt: now,
        };

        db.sessions = db.sessions || [];
        db.sessions.push(newSession);

        existingByGoogleId.set(gid, newSession);
        imported++;
      }
    } while (pageToken);
  }

  try {
    if (useSync) {
      try {
        await listAll({ ...baseParams, syncToken: authRow.syncToken });
      } catch (e) {
        if (isSyncTokenGoneError(e)) {
          authRow.syncToken = null;
          await listAll({ ...baseParams, timeMin, timeMax });
        } else {
          throw e;
        }
      }
    } else {
      await listAll({ ...baseParams, timeMin, timeMax });
    }
  } catch (e) {
    errors++;
    if (!err1) err1 = "Errore durante la lettura da Google Calendar.";
    console.error("[google-import] error:", e);
  }

  if (removedSessionIds.size) {
    db.sessions = (db.sessions || []).filter(
      (session) => !removedSessionIds.has(Number(session.id)),
    );
  }

  authRow.lastImportedAt = now;
  authRow.updatedAt = now;
  if (nextSyncToken) authRow.syncToken = nextSyncToken;

  await writeDb(db);

  return {
    ok: errors === 0,
    error: errors ? err1 : null,
    stats: {
      imported,
      updated,
      attached,
      skipped,
      removed,
      errors,
      err1: err1 ? err1.slice(0, 160) : "",
    },
  };
}

// ----------------- ROUTES -----------------

function renderRoster(req, res, details = {}) {
  if (!req.session.calendarRosterCsrf) {
    req.session.calendarRosterCsrf = crypto.randomBytes(24).toString("hex");
  }
  res.set("Cache-Control", "no-store");
  return res.render("sessions/calendar-roster", {
    title: "Allineamento con Google Calendar",
    rosterRoute: ROSTER_ROUTE,
    token: req.session.calendarRosterCsrf,
    review: null,
    applied: false,
    error: "",
    archives: [],
    ...details,
  });
}

router.get(ROSTER_ROUTE, requireRole("admin"), asyncHandler(async (req, res) =>
  renderRoster(req, res, { archives: await listCalendarRosterArchive() }),
));

router.get(`${ROSTER_ROUTE}/snapshot.json`, requireRole("admin"), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.attachment("studio-cmc-calendario.json");
  return res.json({ version: 1, ...await readCalendarRoster() });
}));

router.post(`${ROSTER_ROUTE}/restore`, requireRole("admin"), asyncHandler(async (req, res) => {
  if (!req.session.calendarRosterCsrf || req.body.token !== req.session.calendarRosterCsrf) {
    return renderRoster(req, res.status(403), { error: "Riapri questa pagina prima di ripristinare l’archivio." });
  }
  try {
    const count = await restoreCalendarRosterArchive(String(req.body.archiveId || ""));
    req.flash("success", `Lezioni ripristinate: ${count}.`);
    return res.redirect(ROSTER_ROUTE);
  } catch (error) {
    if (!(error instanceof CalendarRosterError)) throw error;
    return renderRoster(req, res.status(409), { error: error.message, archives: await listCalendarRosterArchive() });
  }
}));

router.post(ROSTER_ROUTE, requireRole("admin"), rosterFile.single("plan"), asyncHandler(async (req, res) => {
  if (!req.session.calendarRosterCsrf || req.body.token !== req.session.calendarRosterCsrf) {
    return renderRoster(req, res.status(403), { error: "Riapri questa pagina prima di inviare il piano." });
  }
  if (!req.file || !["preview", "apply"].includes(req.body.action)) {
    return renderRoster(req, res.status(400), { error: "Seleziona il file JSON del piano." });
  }

  let plan;
  try {
    plan = parseCalendarRosterPlan(req.file.buffer);
  } catch (error) {
    if (!(error instanceof CalendarRosterError)) throw error;
    return renderRoster(req, res.status(422), { error: error.message });
  }
  const digest = crypto.createHash("sha256").update(req.file.buffer).digest("hex");
  if (req.body.action === "preview") {
    const review = reviewCalendarRoster(plan, await readCalendarRoster());
    req.session.calendarRosterPreview = review.conflicts.length ? null : {
      digest, expiresAt: Date.now() + 10 * 60 * 1000,
    };
    return renderRoster(req, res, { review });
  }

  const preview = req.session.calendarRosterPreview;
  if (!preview || preview.digest !== digest || preview.expiresAt <= Date.now()) {
    return renderRoster(req, res.status(409), { error: "Controlla di nuovo lo stesso file prima di applicarlo." });
  }
  const review = await applyCalendarRoster(plan);
  req.session.calendarRosterPreview = null;
  if (review.conflicts.length) return renderRoster(req, res.status(409), { review });
  return renderRoster(req, res, { review, applied: true, archives: await listCalendarRosterArchive() });
}));

router.get(
  "/integrations/google/start",
  asyncHandler(async (req, res) => {
    const returnTo = safeReturnTo(req.query.returnTo);

    if (!googleConfigured()) {
      return res.redirect(
        addQuery(returnTo, {
          gerrors: 1,
          gerr1:
            "Configura GOOGLE_CLIENT_ID/SECRET e GOOGLE_REDIRECT_URL (o GOOGLE_REDIRECT_URI).",
        }),
      );
    }

    const state = crypto.randomBytes(16).toString("hex");
    req.session.google_oauth_state = state;
    req.session.google_returnTo = returnTo;

    const client = oauthClient();
    const url = client.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      scope: SCOPES,
      include_granted_scopes: true,
      state,
    });

    return res.redirect(url);
  }),
);

router.get(
  "/integrations/google/callback",
  asyncHandler(async (req, res) => {
    const returnTo = safeReturnTo(req.session.google_returnTo || "/calendar");

    if (!googleConfigured()) {
      return res.redirect(
        addQuery(returnTo, {
          gerrors: 1,
          gerr1:
            "Configura GOOGLE_CLIENT_ID/SECRET e GOOGLE_REDIRECT_URL (o GOOGLE_REDIRECT_URI).",
        }),
      );
    }

    const code = String(req.query.code || "").trim();
    const state = String(req.query.state || "").trim();
    const expectedState = String(req.session.google_oauth_state || "").trim();

    req.session.google_oauth_state = null;
    req.session.google_returnTo = null;

    if (!code) {
      return res.redirect(
        addQuery(returnTo, {
          gerrors: 1,
          gerr1: "Autorizzazione annullata o incompleta.",
        }),
      );
    }

    if (!state || !expectedState || state !== expectedState) {
      return res.redirect(
        addQuery(returnTo, {
          gerrors: 1,
          gerr1: "Stato OAuth non valido. Riprova.",
        }),
      );
    }

    const userId = userIdFromReq(req);
    if (!userId) return res.redirect("/login");

    const client = oauthClient();

    let tokens;
    try {
      const r = await client.getToken(code);
      tokens = r && r.tokens ? r.tokens : null;
    } catch (e) {
      console.error("[google-oauth] getToken error:", e);
      return res.redirect(
        addQuery(returnTo, {
          gerrors: 1,
          gerr1: "Errore durante il login Google. Riprova.",
        }),
      );
    }

    const db = ensureArrays(await readDb());

    const existing =
      (db.googleCalendarAuth || []).find((x) => Number(x.userId) === userId) ||
      null;

    const refreshToken =
      tokens && tokens.refresh_token
        ? String(tokens.refresh_token)
        : existing
          ? String(existing.refreshToken || "")
          : "";

    if (!refreshToken) {
      return res.redirect(
        addQuery(returnTo, {
          gerrors: 1,
          gerr1:
            "Google non ha inviato il refresh token. Scollega l’app da Google (Sicurezza → Accesso di terze parti) e riprova.",
        }),
      );
    }

    const now = new Date().toISOString();

    const row = existing || {
      userId,
      refreshToken: "",
      scope: "",
      tokenType: "",
      calendarId: "primary",
      syncToken: null,
      lastImportedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    row.refreshToken = refreshToken;
    row.scope = tokens && tokens.scope ? String(tokens.scope) : row.scope || "";
    row.tokenType =
      tokens && tokens.token_type
        ? String(tokens.token_type)
        : row.tokenType || "";
    row.calendarId = row.calendarId || "primary";
    row.updatedAt = now;

    if (!existing) db.googleCalendarAuth.push(row);

    await writeDb(db);

    return res.redirect(addQuery(returnTo, { gconnected: 1 }));
  }),
);

router.post(
  "/integrations/google/disconnect",
  asyncHandler(async (req, res) => {
    const returnTo = safeReturnTo(req.body.returnTo || "/calendar");
    const userId = userIdFromReq(req);
    if (!userId) return res.redirect("/login");

    const db = ensureArrays(await readDb());
    db.googleCalendarAuth = (db.googleCalendarAuth || []).filter(
      (r) => Number(r.userId) !== userId,
    );

    await writeDb(db);
    return res.redirect(addQuery(returnTo, { gdisconnected: 1 }));
  }),
);

router.post(
  "/integrations/google/import",
  asyncHandler(async (req, res) => {
    const returnTo = safeReturnTo(req.body.returnTo || "/calendar");

    if (!googleConfigured()) {
      return res.redirect(
        addQuery(returnTo, {
          gerrors: 1,
          gerr1:
            "Configura GOOGLE_CLIENT_ID/SECRET e GOOGLE_REDIRECT_URL (o GOOGLE_REDIRECT_URI).",
        }),
      );
    }

    const userId = userIdFromReq(req);
    if (!userId) return res.redirect("/login");

    const today = dayjs().format("YYYY-MM-DD");
    let fromISO = normalizeISODate(
      req.body.from,
      dayjs(today).subtract(365, "day").format("YYYY-MM-DD"),
    );
    let toISO = normalizeISODate(
      req.body.to,
      dayjs(today).add(365, "day").format("YYYY-MM-DD"),
    );

    if (fromISO > toISO) {
      const tmp = fromISO;
      fromISO = toISO;
      toISO = tmp;
    }

    const onlyChanges = String(req.body.onlyChanges || "").trim() === "1";

    const db = ensureArrays(await readDb());

    const result = await importGoogleIntoSessions({
      db,
      userId,
      fromISO,
      toISO,
      onlyChanges,
    });

    if (!result.stats) {
      return res.redirect(
        addQuery(returnTo, {
          gerrors: 1,
          gerr1: result.error || "Import fallito.",
        }),
      );
    }

    return res.redirect(
      addQuery(returnTo, {
        gimported: result.stats.imported,
        gupdated: result.stats.updated,
        gattached: result.stats.attached,
        gremoved: result.stats.removed,
        gskipped: result.stats.skipped,
        gerrors: result.stats.errors,
        gerr1: result.stats.err1,
      }),
    );
  }),
);

module.exports = router;
