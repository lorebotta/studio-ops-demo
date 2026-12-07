const express = require("express");
const dayjs = require("dayjs");
const { readDb, writeDb, nextId, exec, promotions } = require("../src/store");
const { sendToMany } = require("../src/pushService");
const {
  serviceLabel,
  instructorLabel,
  todayISO,
  normalizePhone,
  safeEnum,
} = require("../src/helpers");
const { defaultMonthlyEndDate } = require("../src/renewals");
const {
  ACTIVE_INSTRUCTOR_KEYS,
  ALL_INSTRUCTOR_KEYS,
} = require("../src/instructors");
const { asyncHandler } = require("../src/middleware");
const {
  MIN_CUSTOM_DURATION_MINUTES,
  MAX_CUSTOM_DURATION_MINUTES,
  MIN_CUSTOM_CAPACITY,
  MAX_CUSTOM_CAPACITY,
  activityDefaults,
  endTimeFromDuration,
  durationBetweenTimes,
} = require("../src/activityDefaults");

const router = express.Router();
const ALLOWED_SERVICES = ["counseling", "matwork", "reformer", "prepost"];
const ALLOWED_INSTRUCTORS = ACTIVE_INSTRUCTOR_KEYS;
const COURSE_DAY_LABELS = {
  1: "Lunedì",
  2: "Martedì",
  3: "Mercoledì",
  4: "Giovedì",
  5: "Venerdì",
  6: "Sabato",
  7: "Domenica",
};

// ----------------- PUSH (real-time) -----------------

function staffUserIds(db) {
  const users = Array.isArray(db.users) ? db.users : [];
  return users
    .filter((u) => ["admin", "staff"].includes(String(u.role || "staff")))
    .map((u) => Number(u.id))
    .filter((n) => Number.isFinite(n));
}

function adminUserIds(db) {
  const users = Array.isArray(db.users) ? db.users : [];
  return users
    .filter((u) => String(u.role) === "admin")
    .map((u) => Number(u.id))
    .filter((n) => Number.isFinite(n));
}

function subsForUserIds(db, userIds) {
  const set = new Set((userIds || []).map((x) => Number(x)));
  return (db.pushSubscriptions || []).filter((s) => set.has(Number(s.userId)));
}

function pushNow(db, userIds, payload) {
  try {
    const subs = subsForUserIds(db, userIds);
    if (!subs.length) return;
    void sendToMany(subs, payload).catch((e) =>
      console.error("[push] sessions:", e),
    );
  } catch (e) {
    console.error("[push] sessions:", e);
  }
}

function sessionShort(s) {
  if (!s) return "Lezione";
  const d = String(s.date || "");
  const st = String(s.startTime || "");
  const srv = serviceLabel(s.service);
  const ins = instructorLabel(s.instructor);
  return `${d} ${st} · ${srv} · ${ins}`;
}

// ----------------- Utils -----------------

function safeISODate(v) {
  const s = String(v || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = dayjs(s);
  if (!d.isValid()) return null;
  return d.format("YYYY-MM-DD");
}

function isValidTimeHHmm(v) {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(v || "").trim());
}

function mondayStart(dateISO) {
  const d = dayjs(dateISO);
  const dow = d.day(); // 0=dom ... 6=sab
  const diff = (dow + 6) % 7; // lunedì = 0
  return d.subtract(diff, "day").format("YYYY-MM-DD");
}

function itDayLabel(dateISO) {
  const d = dayjs(dateISO);
  const names = ["Dom", "Lun", "Mar", "Mer", "Gio", "Ven", "Sab"];
  return `${names[d.day()]} ${d.format("DD/MM")}`;
}

const englishWeekday = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" });
const englishMonth = new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" });

function calendarDateParts(dateISO, locale) {
  const d = dayjs(dateISO);
  const weekdays = [
    "Domenica",
    "Lunedì",
    "Martedì",
    "Mercoledì",
    "Giovedì",
    "Venerdì",
    "Sabato",
  ];
  const months = [
    "gennaio",
    "febbraio",
    "marzo",
    "aprile",
    "maggio",
    "giugno",
    "luglio",
    "agosto",
    "settembre",
    "ottobre",
    "novembre",
    "dicembre",
  ];

  const date = new Date(d.format("YYYY-MM-DD") + "T12:00:00Z");
  const weekday = locale === "en-GB" ? englishWeekday.format(date) : weekdays[d.day()];
  const month = locale === "en-GB" ? englishMonth.format(date) : months[d.month()];

  return {
    weekday,
    weekdayShort: weekday.slice(0, 3),
    dayNumber: d.format("D"),
    month,
    monthShort: month.slice(0, 3),
    year: d.format("YYYY"),
    human: `${weekday} ${d.format("D")} ${month}`,
  };
}

function calendarWeekLabel(weekStartISO, weekEndISO, locale) {
  const start = dayjs(weekStartISO);
  const end = dayjs(weekEndISO);
  const startParts = calendarDateParts(weekStartISO, locale);
  const endParts = calendarDateParts(weekEndISO, locale);

  if (start.year() !== end.year()) {
    return `${start.format("D")} ${startParts.month} ${startParts.year} – ${end.format("D")} ${endParts.month} ${endParts.year}`;
  }
  if (start.month() !== end.month()) {
    return `${start.format("D")} ${startParts.month} – ${end.format("D")} ${endParts.month} ${endParts.year}`;
  }
  return `${start.format("D")}–${end.format("D")} ${endParts.month} ${endParts.year}`;
}

function calendarMonthLabel(dateISO, locale) {
  const parts = calendarDateParts(dateISO, locale);
  return `${parts.month.charAt(0).toUpperCase()}${parts.month.slice(1)} ${parts.year}`;
}

function applyCalendarFilters(s, serviceFilter, instructorFilter) {
  const okService =
    serviceFilter === "all" ? true : s.service === serviceFilter;
  const okInstructor =
    instructorFilter === "all" ? true : s.instructor === instructorFilter;
  return okService && okInstructor;
}

function sessionKey(s) {
  return [
    String(s.date || ""),
    String(s.startTime || ""),
    String(s.endTime || ""),
    String(s.service || ""),
    String(s.instructor || ""),
  ].join("|");
}

function courseDayLabel(dayOfWeek) {
  return COURSE_DAY_LABELS[Number(dayOfWeek)] || "Giorno non valido";
}

function normalizeCoursePresetRow(row) {
  return {
    id: Number(row.id),
    service: String(row.service || ""),
    dayOfWeek: Number(row.dayOfWeek),
    startTime: String(row.startTime || ""),
    endTime: String(row.endTime || ""),
    instructor: String(row.instructor || ""),
    capacity: Math.max(1, Number(row.capacity || 1)),
    activeFrom: row.activeFrom ? String(row.activeFrom) : "",
    activeTo: row.activeTo ? String(row.activeTo) : "",
    isActive: Number(row.isActive) === 1,
    notes: String(row.notes || ""),
    createdAt: String(row.createdAt || ""),
    updatedAt: String(row.updatedAt || ""),
  };
}

async function listCoursePresets({ activeOnly = false } = {}) {
  const result = await exec(
    `SELECT *
     FROM calendar_course_presets
     ${activeOnly ? "WHERE isActive = 1" : ""}
     ORDER BY dayOfWeek ASC, startTime ASC, service ASC, id ASC`,
  );
  return (result.rows || []).map(normalizeCoursePresetRow);
}

function coursePresetAppliesToDate(preset, dateISO) {
  if (!preset || !preset.isActive) return false;
  if (preset.activeFrom && dateISO < preset.activeFrom) return false;
  if (preset.activeTo && dateISO > preset.activeTo) return false;
  return true;
}

function normalizeCourseDays(value) {
  const values = Array.isArray(value) ? value : [value];
  return Array.from(
    new Set(
      values
        .map((item) => Number(item))
        .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7),
    ),
  ).sort((a, b) => a - b);
}

function formFlag(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  const values = Array.isArray(value) ? value : [value];
  return values.some((item) =>
    ["1", "true", "on", "yes"].includes(String(item || "").toLowerCase()),
  );
}

function resolveActivityDetails(body, service, startTime) {
  const defaults = activityDefaults(service);
  if (!defaults) return { error: "Tipo di attività non valido." };

  const hasCustomizationFlag = Object.prototype.hasOwnProperty.call(
    body || {},
    "customizeDetails",
  );
  const legacyCustomValues =
    String(body?.durationMinutes || "").trim() ||
    String(body?.endTime || "").trim() ||
    String(body?.capacity || "").trim();
  const customizeDetails = hasCustomizationFlag
    ? formFlag(body.customizeDetails)
    : Boolean(legacyCustomValues);

  let durationMinutes = defaults.durationMinutes;
  const durationRaw = String(body?.durationMinutes || "").trim();
  const legacyEndTime = String(body?.endTime || "").trim();

  if (customizeDetails && durationRaw) {
    const parsedDuration = Number(durationRaw);
    if (
      !Number.isInteger(parsedDuration) ||
      parsedDuration < MIN_CUSTOM_DURATION_MINUTES ||
      parsedDuration > MAX_CUSTOM_DURATION_MINUTES
    ) {
      return {
        error: `La durata deve essere compresa tra ${MIN_CUSTOM_DURATION_MINUTES} e ${MAX_CUSTOM_DURATION_MINUTES} minuti.`,
      };
    }
    durationMinutes = parsedDuration;
  } else if (customizeDetails && legacyEndTime) {
    const legacyDuration = durationBetweenTimes(startTime, legacyEndTime);
    if (
      legacyDuration === null ||
      legacyDuration < MIN_CUSTOM_DURATION_MINUTES ||
      legacyDuration > MAX_CUSTOM_DURATION_MINUTES
    ) {
      return { error: "L’orario di fine non è valido." };
    }
    durationMinutes = legacyDuration;
  }

  let capacity = defaults.capacity;
  const capacityRaw = String(body?.capacity || "").trim();
  if (customizeDetails && service !== "counseling" && capacityRaw) {
    const parsedCapacity = Number(capacityRaw);
    if (
      !Number.isInteger(parsedCapacity) ||
      parsedCapacity < MIN_CUSTOM_CAPACITY ||
      parsedCapacity > MAX_CUSTOM_CAPACITY
    ) {
      return {
        error: `I posti disponibili devono essere compresi tra ${MIN_CUSTOM_CAPACITY} e ${MAX_CUSTOM_CAPACITY}.`,
      };
    }
    capacity = parsedCapacity;
  }

  const endTime = endTimeFromDuration(startTime, durationMinutes);
  if (!endTime) {
    return {
      error:
        "La durata supera la fine della giornata: scegli un orario di inizio precedente o una durata più breve.",
    };
  }

  return {
    value: {
      capacity,
      durationMinutes,
      endTime,
      customizeDetails,
    },
  };
}

function normalizeCoursePresetRows(body) {
  const rawRows = body && body.rows;
  if (!rawRows) return [body || {}];
  if (Array.isArray(rawRows)) return rawRows.filter(Boolean);
  if (typeof rawRows === "object") {
    return Object.keys(rawRows)
      .sort((a, b) => Number(a) - Number(b))
      .map((key) => rawRows[key])
      .filter(Boolean);
  }
  return [];
}

function validateCoursePresetInput(body, dayOfWeek) {
  const service = safeEnum(body.service, ALLOWED_SERVICES, "");
  const instructorInput = safeEnum(
    body.instructor,
    ALLOWED_INSTRUCTORS,
    "",
  );
  const startTime = String(body.startTime || "").trim();
  const activeFromRaw = String(body.activeFrom || "").trim();
  const activeToRaw = String(body.activeTo || "").trim();
  const activeFrom = activeFromRaw ? safeISODate(activeFromRaw) : "";
  const activeTo = activeToRaw ? safeISODate(activeToRaw) : "";
  const notes = String(body.notes || "").trim().slice(0, 500);
  const activeValues = Array.isArray(body.isActive)
    ? body.isActive
    : [body.isActive ?? "1"];

  if (!service || (service !== "counseling" && !instructorInput)) {
    return { error: "Seleziona tipo di lezione e insegnante." };
  }
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 7) {
    return { error: "Seleziona almeno un giorno valido." };
  }
  if (!isValidTimeHHmm(startTime)) return { error: "Inserisci un orario valido." };
  const activityDetails = resolveActivityDetails(body, service, startTime);
  if (activityDetails.error) return activityDetails;
  if (activeFromRaw && !activeFrom) {
    return { error: "La data di inizio validità non è valida." };
  }
  if (activeToRaw && !activeTo) {
    return { error: "La data di fine validità non è valida." };
  }
  if (activeFrom && activeTo && activeTo < activeFrom) {
    return {
      error: "La fine validità non può essere precedente all’inizio.",
    };
  }

  return {
    value: {
      service,
      dayOfWeek,
      startTime,
      endTime: activityDetails.value.endTime,
      instructor: service === "counseling" ? "aurora" : instructorInput,
      capacity: activityDetails.value.capacity,
      durationMinutes: activityDetails.value.durationMinutes,
      customizeDetails: activityDetails.value.customizeDetails,
      activeFrom,
      activeTo,
      isActive: activeValues.some((value) => String(value) === "1"),
      notes,
    },
  };
}

function coursePresetIdentity(preset) {
  return [
    preset.service,
    preset.dayOfWeek,
    preset.startTime,
    preset.endTime,
    preset.instructor,
    preset.activeFrom || "",
    preset.activeTo || "",
  ].join("|");
}

function coursePresetDatesInRange(preset, rangeStartISO, rangeEndISO) {
  const rangeStart = dayjs(rangeStartISO);
  const startIsoWeekday = rangeStart.day() === 0 ? 7 : rangeStart.day();
  const offset =
    (Number(preset.dayOfWeek || 1) - startIsoWeekday + 7) % 7;
  const dates = [];

  for (
    let date = rangeStart.add(offset, "day");
    date.format("YYYY-MM-DD") <= rangeEndISO;
    date = date.add(7, "day")
  ) {
    const dateISO = date.format("YYYY-MM-DD");
    if (coursePresetAppliesToDate(preset, dateISO)) dates.push(dateISO);
  }
  return dates;
}

async function listCoursePresetExclusionKeys(rangeStartISO, rangeEndISO) {
  const result = await exec(
    `SELECT coursePresetId, date
     FROM calendar_course_exclusions
     WHERE date >= ? AND date <= ?`,
    [rangeStartISO, rangeEndISO],
  );
  return new Set(
    (result.rows || []).map(
      (row) => `${Number(row.coursePresetId)}|${String(row.date || "")}`,
    ),
  );
}

function ensureCoursePresetOccurrences(
  db,
  presets,
  rangeStartISO,
  rangeEndISO,
  exclusionKeys = new Set(),
) {
  const sessions = Array.isArray(db.sessions) ? db.sessions : [];
  db.sessions = sessions;
  const enrollments = Array.isArray(db.enrollments) ? db.enrollments : [];
  const enrolledSessionIds = new Set(
    enrollments.map((enrollment) => Number(enrollment.sessionId)),
  );
  const byPresetDate = new Map();
  const exactSessionKeys = new Set();

  for (const session of sessions) {
    exactSessionKeys.add(sessionKey(session));
    const presetId = Number(session.coursePresetId);
    if (Number.isInteger(presetId) && presetId > 0) {
      byPresetDate.set(`${presetId}|${session.date}`, session);
    }
  }

  const now = new Date().toISOString();
  const today = todayISO();
  const createdSessions = [];
  const updatedSessions = [];

  for (const preset of presets || []) {
    for (const date of coursePresetDatesInRange(
      preset,
      rangeStartISO,
      rangeEndISO,
    )) {
      const presetDateKey = `${preset.id}|${date}`;
      if (exclusionKeys.has(presetDateKey)) continue;

      const candidate = {
        date,
        startTime: preset.startTime,
        endTime: preset.endTime,
        service: preset.service,
        instructor: preset.instructor,
        capacity: preset.capacity,
        notes: preset.notes,
        coursePresetId: preset.id,
      };
      const existingOccurrence = byPresetDate.get(presetDateKey);

      if (existingOccurrence) {
        // Le occorrenze future senza prenotazioni seguono sempre la
        // programmazione corrente; quelle già utilizzate restano storicizzate.
        if (
          date >= today &&
          !enrolledSessionIds.has(Number(existingOccurrence.id))
        ) {
          const changed = [
            "startTime",
            "endTime",
            "service",
            "instructor",
            "capacity",
            "notes",
          ].some(
            (field) =>
              String(existingOccurrence[field] ?? "") !==
              String(candidate[field] ?? ""),
          );
          if (changed) {
            Object.assign(existingOccurrence, candidate);
            updatedSessions.push(existingOccurrence);
          }
        }
        exactSessionKeys.add(sessionKey(existingOccurrence));
        continue;
      }

      const exactKey = sessionKey(candidate);
      if (exactSessionKeys.has(exactKey)) continue;

      const occurrence = {
        id: null,
        ...candidate,
        createdAt: now,
      };
      sessions.push(occurrence);
      byPresetDate.set(presetDateKey, occurrence);
      exactSessionKeys.add(exactKey);
      createdSessions.push(occurrence);
    }
  }

  return {
    changed: createdSessions.length > 0 || updatedSessions.length > 0,
    created: createdSessions.length,
    updated: updatedSessions.length,
    createdSessions,
    updatedSessions,
  };
}

async function persistCoursePresetOccurrences(generation) {
  if (!generation || !generation.changed) return generation;

  for (const session of generation.updatedSessions || []) {
    await exec(
      `UPDATE sessions
       SET startTime = ?, endTime = ?, service = ?, instructor = ?,
           capacity = ?, notes = ?
       WHERE id = ? AND coursePresetId = ?`,
      [
        session.startTime,
        session.endTime,
        session.service,
        session.instructor,
        session.capacity,
        session.notes,
        Number(session.id),
        Number(session.coursePresetId),
      ],
    );
  }

  let highestInsertedId = 0;
  for (const session of generation.createdSessions || []) {
    await exec(
      `INSERT OR IGNORE INTO sessions(
        date, startTime, endTime, service, instructor, capacity, notes,
        coursePresetId, createdAt
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        session.date,
        session.startTime,
        session.endTime,
        session.service,
        session.instructor,
        session.capacity,
        session.notes,
        Number(session.coursePresetId),
        session.createdAt,
      ],
    );
    const inserted = await exec(
      `SELECT id
       FROM sessions
       WHERE coursePresetId = ? AND date = ?
       LIMIT 1`,
      [Number(session.coursePresetId), session.date],
    );
    if (!inserted.rows.length) {
      throw new Error("Impossibile creare l’attività ricorrente.");
    }
    session.id = Number(inserted.rows[0].id);
    highestInsertedId = Math.max(highestInsertedId, session.id);
  }

  if (highestInsertedId > 0) {
    await exec(
      `UPDATE meta_nextids
       SET nextId = CASE WHEN nextId <= ? THEN ? ELSE nextId END
       WHERE key = 'sessions'`,
      [highestInsertedId, highestInsertedId + 1],
    );
  }
  return generation;
}

function cleanupFuturePresetOccurrences(db, coursePresetId) {
  const presetId = Number(coursePresetId);
  const today = todayISO();
  const enrolledSessionIds = new Set(
    (db.enrollments || []).map((enrollment) => Number(enrollment.sessionId)),
  );
  let removed = 0;
  let detached = 0;

  db.sessions = (db.sessions || []).filter((session) => {
    if (
      Number(session.coursePresetId) !== presetId ||
      String(session.date || "") < today
    ) {
      return true;
    }
    if (enrolledSessionIds.has(Number(session.id))) {
      session.coursePresetId = null;
      detached += 1;
      return true;
    }
    removed += 1;
    return false;
  });

  return { changed: removed > 0 || detached > 0, removed, detached };
}

function flashAndRedirect(req, res, type, message, url) {
  if (req.flash) req.flash(type, message);
  return res.redirect(url);
}

function findClients(db, q) {
  const query = String(q || "")
    .trim()
    .toLowerCase();
  if (!query) return [];

  const qPhone = normalizePhone(query);

  return (db.clients || [])
    .filter((c) => {
      const name = String(c.fullName || "").toLowerCase();
      const phone = normalizePhone(c.phone || "");
      const email = String(c.email || "").toLowerCase();

      return (
        name.includes(query) ||
        (!!qPhone && phone.includes(qPhone)) ||
        email.includes(query)
      );
    })
    .sort((a, b) =>
      String(a.fullName || "").localeCompare(String(b.fullName || "")),
    )
    .slice(0, 30);
}

function buildSessionView(db, sessionId) {
  const session = (db.sessions || []).find((s) => s.id === sessionId);
  if (!session) return null;

  const enrollments = (db.enrollments || [])
    .filter((e) => e.sessionId === sessionId)
    .map((e) => ({
      ...e,
      client: (db.clients || []).find((c) => c.id === e.clientId),
    }))
    .sort((a, b) =>
      String(a.client?.fullName || "").localeCompare(
        String(b.client?.fullName || ""),
      ),
    );

  const stats = { booked: 0, attended: 0, no_show: 0, cancelled: 0 };
  let needsCreditCount = 0;

  for (const e of enrollments) {
    if (stats[e.status] != null) stats[e.status]++;
    if (e.needsCredit) needsCreditCount++;
  }

  const enrolledCount = enrollments.filter(
    (e) => e.status !== "cancelled",
  ).length;
  const enrolledIds = enrollments
    .filter((e) => e.status !== "cancelled")
    .map((e) => e.clientId);

  return {
    session,
    enrollments,
    enrolledCount,
    enrolledIds,
    stats,
    needsCreditCount,
  };
}

function buildFlashFromQuery(db, query) {
  const out = { notice: null, info: null, warning: null };

  if (query.full)
    out.warning = "Capienza piena: non è possibile iscrivere altri clienti.";
  if (query.already) out.info = "Questo cliente era già iscritto.";
  if (query.existing)
    out.info = "Questo numero esiste già: ho usato il cliente già presente.";

  if (query.added) {
    const cid = Number(query.added);
    const c = (db.clients || []).find((x) => x.id === cid);
    out.notice = c ? `Cliente iscritto: ${c.fullName}.` : "Cliente iscritto.";
  }

  if (query.created) {
    const cid = Number(query.created);
    const c = (db.clients || []).find((x) => x.id === cid);
    const msg = c ? `Cliente creato: ${c.fullName}.` : "Cliente creato.";
    out.notice = out.notice ? `${out.notice} ${msg}` : msg;
  }

  if (query.bulk) {
    out.notice = String(query.bulk);
  }

  return out;
}

function buildGoogleFlash(query) {
  const hasAny =
    query.gconnected ||
    query.gdisconnected ||
    query.gimported ||
    query.gupdated ||
    query.gattached ||
    query.gremoved ||
    query.gskipped ||
    query.gerrors ||
    query.gerr1;

  if (!hasAny) return null;

  const imported = Number(query.gimported || 0);
  const updated = Number(query.gupdated || 0);
  const attached = Number(query.gattached || 0);
  const removed = Number(query.gremoved || 0);
  const skipped = Number(query.gskipped || 0);
  const errors = Number(query.gerrors || 0);
  const err1 = String(query.gerr1 || "").trim();

  if (query.gconnected) {
    return { type: "success", text: "Google Calendar collegato." };
  }
  if (query.gdisconnected) {
    return { type: "success", text: "Google Calendar scollegato." };
  }

  const parts = [];
  parts.push(`Import Google: ${imported} create`);
  parts.push(`${updated} aggiornate`);
  if (attached) parts.push(`${attached} collegate a lezioni già presenti`);
  if (removed) parts.push(`${removed} tolte perché non più in Google`);
  parts.push(`${skipped} saltate`);
  parts.push(`${errors} errori`);

  const type = errors > 0 ? "warning" : "success";
  const text = parts.join(" · ") + (err1 ? `\nPrimo errore: ${err1}` : "");
  return { type, text };
}

function getGoogleStatus(db, req) {
  const u = req.session && req.session.user ? req.session.user : null;
  const userId = u ? Number(u.id) : null;

  const googleConfigured = !!(
    (process.env.GOOGLE_CLIENT_ID || "").trim() &&
    (process.env.GOOGLE_CLIENT_SECRET || "").trim() &&
    (process.env.GOOGLE_REDIRECT_URI || "").trim()
  );

  const authRow =
    userId && Array.isArray(db.googleCalendarAuth)
      ? db.googleCalendarAuth.find((r) => Number(r.userId) === userId) || null
      : null;

  return {
    googleConfigured,
    googleConnected: !!authRow,
    googleCalendarId: authRow ? authRow.calendarId || "primary" : "primary",
    googleLastImportedAt: authRow ? authRow.lastImportedAt || null : null,
    googleHasSyncToken: authRow ? !!authRow.syncToken : false,
    googleDefaultFrom: dayjs().subtract(365, "day").format("YYYY-MM-DD"),
    googleDefaultTo: dayjs().add(365, "day").format("YYYY-MM-DD"),
  };
}

function renderSessionShow(req, res, db, sessionId, extra = {}) {
  const view = buildSessionView(db, sessionId);
  if (!view) return res.status(404).render("404", { title: "Non trovato" });

  const q = typeof extra.q === "string" ? extra.q : req.query.q || "";
  const searchResults = findClients(db, q);

  const { notice, info, warning } = buildFlashFromQuery(db, req.query);

  res.render("sessions/show", {
    title: "Dettaglio sessione",
    session: view.session,
    enrollments: view.enrollments,
    enrolledCount: view.enrolledCount,
    enrolledIds: view.enrolledIds,
    stats: view.stats,
    needsCreditCount: view.needsCreditCount,

    q,
    searchResults,

    notice,
    info,
    warning,
    error: extra.error || null,
    phoneAttempt: extra.phoneAttempt || "",

    serviceLabel,
    instructorLabel,
  });
}

function redirectToSession(sessionId, params = {}) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    .map(
      ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
    )
    .join("&");
  return qs ? `/sessions/${sessionId}?${qs}` : `/sessions/${sessionId}`;
}

// ----------------- Pacchetti: consumo “intelligente” -----------------

const ALLOWED_ENROLLMENT_STATUSES = [
  "booked",
  "attended",
  "no_show",
  "cancelled",
];

function setEnrollmentStatus(db, enrollment, newStatus) {
  const status = safeEnum(
    newStatus,
    ALLOWED_ENROLLMENT_STATUSES,
    enrollment.status || "booked",
  );
  const oldStatus = enrollment.status || "booked";
  if (status === oldStatus)
    return { changed: false, note: null, needsCreditNow: false };

  const client =
    (db.clients || []).find((c) => c.id === enrollment.clientId) || null;

  enrollment.status = status;
  enrollment.updatedAt = new Date().toISOString();

  if (!client || client.planKind !== "package") {
    enrollment.packageUsed = false;
    enrollment.needsCredit = false;
    return { changed: true, note: null, needsCreditNow: false };
  }

  if (oldStatus === "attended" && enrollment.packageUsed) {
    client.packageRemaining = Number(client.packageRemaining || 0) + 1;
    client.updatedAt = new Date().toISOString();
    enrollment.packageUsed = false;
  }

  if (status === "attended") {
    const rem = Number(client.packageRemaining || 0);

    if (rem > 0) {
      client.packageRemaining = rem - 1;
      client.updatedAt = new Date().toISOString();
      enrollment.packageUsed = true;
      enrollment.needsCredit = false;
      return { changed: true, note: null, needsCreditNow: false };
    }

    enrollment.packageUsed = false;
    enrollment.needsCredit = true;
    return {
      changed: true,
      note: "Pacchetto esaurito: presenza segnata ma da regolare.",
      needsCreditNow: true,
    };
  }

  enrollment.needsCredit = false;
  return { changed: true, note: null, needsCreditNow: false };
}

async function saveEnrollmentStatuses(db, enrollments, status) {
  const ids = new Set(enrollments.map(enrollment => enrollment.id));
  let changed;
  let creditWarnings;
  await writeDb(db, { beforeWrite: async (tx, draft) => {
    changed = 0;
    creditWarnings = 0;
    for (const enrollment of draft.enrollments) {
      if (!ids.has(enrollment.id) || enrollment.status === status) continue;
      const coverage = await promotions.applyAttendance(tx, enrollment.id, enrollment.status, status);
      if (!coverage) {
        const result = setEnrollmentStatus(draft, enrollment, status);
        if (result.needsCreditNow) creditWarnings++;
      } else {
        enrollment.status = status;
        enrollment.updatedAt = new Date().toISOString();
        enrollment.packageUsed = false;
        enrollment.needsCredit = coverage === "unavailable";
        if (enrollment.needsCredit) creditWarnings++;
      }
      changed++;
    }
  } });
  return { changed, creditWarnings };
}

// ----------------- CORSI PREDEFINITI -----------------

router.get(
  "/calendar/course-presets",
  asyncHandler(async (req, res) => {
    const presets = await listCoursePresets();
    res.render("sessions/course-presets", {
      title: "Corsi predefiniti",
      presets,
      today: todayISO(),
      courseDayLabel,
      serviceLabel,
      instructorLabel,
      activityDefaults,
      durationBetweenTimes,
    });
  }),
);

router.post(
  "/calendar/course-presets",
  asyncHandler(async (req, res) => {
    const rows = normalizeCoursePresetRows(req.body);
    if (!rows.length) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Aggiungi almeno una fascia oraria.",
        "/calendar/course-presets",
      );
    }
    if (rows.length > 30) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Puoi salvare al massimo 30 fasce orarie per volta.",
        "/calendar/course-presets",
      );
    }

    const candidates = [];
    for (const row of rows) {
      const days = normalizeCourseDays(row.dayOfWeek);
      if (!days.length) {
        return flashAndRedirect(
          req,
          res,
          "error",
          "Ogni fascia deve avere almeno un giorno selezionato.",
          "/calendar/course-presets",
        );
      }
      for (const day of days) candidates.push({ row, day });
    }
    if (candidates.length > 100) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "La selezione crea più di 100 corsi: dividila in due salvataggi.",
        "/calendar/course-presets",
      );
    }

    const validated = candidates.map(({ row, day }) =>
      validateCoursePresetInput(row, day),
    );
    const firstError = validated.find((item) => item.error);
    if (firstError) {
      return flashAndRedirect(
        req,
        res,
        "error",
        firstError.error,
        "/calendar/course-presets",
      );
    }

    const existing = await listCoursePresets();
    const existingKeys = new Set(existing.map(coursePresetIdentity));
    const now = new Date().toISOString();
    let created = 0;
    let skipped = 0;

    for (const item of validated) {
      const preset = item.value;
      const key = coursePresetIdentity(preset);
      if (existingKeys.has(key)) {
        skipped += 1;
        continue;
      }

      await exec(
        `INSERT INTO calendar_course_presets(
          service, dayOfWeek, startTime, endTime, instructor, capacity,
          activeFrom, activeTo, isActive, notes, createdAt, updatedAt
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          preset.service,
          preset.dayOfWeek,
          preset.startTime,
          preset.endTime,
          preset.instructor,
          preset.capacity,
          preset.activeFrom || null,
          preset.activeTo || null,
          preset.isActive ? 1 : 0,
          preset.notes,
          now,
          now,
        ],
      );
      existingKeys.add(key);
      created += 1;
    }

    if (!created) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Questi corsi erano già presenti: non ho creato duplicati.",
        "/calendar/course-presets",
      );
    }

    const suffix = skipped
      ? ` ${skipped} configurazioni già presenti sono state ignorate.`
      : "";
    return flashAndRedirect(
      req,
      res,
      "success",
      `${created} ${created === 1 ? "corso predefinito aggiunto" : "corsi predefiniti aggiunti"}.${suffix}`,
      "/calendar/course-presets",
    );
  }),
);

router.put(
  "/calendar/course-presets/:id",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const day = normalizeCourseDays(req.body.dayOfWeek)[0];
    const validated = validateCoursePresetInput(req.body, day);

    if (!Number.isInteger(id) || id <= 0 || validated.error) {
      return flashAndRedirect(
        req,
        res,
        "error",
        validated.error || "Corso predefinito non valido.",
        "/calendar/course-presets",
      );
    }

    const preset = validated.value;
    const db = await readDb();
    const occurrenceCleanup = cleanupFuturePresetOccurrences(db, id);
    const now = new Date().toISOString();
    const result = await exec(
      `UPDATE calendar_course_presets
       SET service = ?, dayOfWeek = ?, startTime = ?, endTime = ?,
           instructor = ?, capacity = ?, activeFrom = ?, activeTo = ?,
           isActive = ?, notes = ?, updatedAt = ?
       WHERE id = ?`,
      [
        preset.service,
        preset.dayOfWeek,
        preset.startTime,
        preset.endTime,
        preset.instructor,
        preset.capacity,
        preset.activeFrom || null,
        preset.activeTo || null,
        preset.isActive ? 1 : 0,
        preset.notes,
        now,
        id,
      ],
    );

    if (!Number(result.rowsAffected || 0)) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Il corso da modificare non esiste più.",
        "/calendar/course-presets",
      );
    }
    if (occurrenceCleanup.changed) await writeDb(db);
    return flashAndRedirect(
      req,
      res,
      "success",
      "Corso predefinito aggiornato.",
      "/calendar/course-presets",
    );
  }),
);

router.delete(
  "/calendar/course-presets/:id",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Corso predefinito non valido.",
        "/calendar/course-presets",
      );
    }

    const db = await readDb();
    const occurrenceCleanup = cleanupFuturePresetOccurrences(db, id);
    if (occurrenceCleanup.changed) await writeDb(db);

    const result = await exec("DELETE FROM calendar_course_presets WHERE id = ?", [
      id,
    ]);
    await exec(
      "DELETE FROM calendar_course_exclusions WHERE coursePresetId = ?",
      [id],
    );
    const deleted = Number(result.rowsAffected || 0);
    return flashAndRedirect(
      req,
      res,
      deleted ? "success" : "error",
      deleted
        ? "Corso predefinito eliminato."
        : "Il corso era già stato eliminato.",
      "/calendar/course-presets",
    );
  }),
);

router.post(
  "/calendar/course-presets/apply-week",
  asyncHandler(async (req, res) => {
    const baseDate = safeISODate(req.body.date) || todayISO();
    const weekStartISO = mondayStart(baseDate);
    const serviceFilter = safeEnum(
      req.body.service,
      ["all", ...ALLOWED_SERVICES],
      "all",
    );
    const instructorFilter = safeEnum(
      req.body.instructor,
      ["all", ...ALL_INSTRUCTOR_KEYS],
      "all",
    );
    const redirectUrl =
      `/calendar?date=${encodeURIComponent(weekStartISO)}` +
      `&service=${encodeURIComponent(serviceFilter)}` +
      `&instructor=${encodeURIComponent(instructorFilter)}`;

    const presets = await listCoursePresets({ activeOnly: true });
    const applicable = presets.filter((preset) =>
      coursePresetDatesInRange(
        preset,
        weekStartISO,
        dayjs(weekStartISO).add(6, "day").format("YYYY-MM-DD"),
      ).length,
    );

    if (!applicable.length) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Nessun corso predefinito è valido per questa settimana.",
        redirectUrl,
      );
    }

    const db = await readDb({ includeReceiptFiles: false });
    const weekEndISO = dayjs(weekStartISO).add(6, "day").format("YYYY-MM-DD");
    const exclusionKeys = await listCoursePresetExclusionKeys(
      weekStartISO,
      weekEndISO,
    );
    const generation = ensureCoursePresetOccurrences(
      db,
      applicable,
      weekStartISO,
      weekEndISO,
      exclusionKeys,
    );

    if (generation.changed) {
      await persistCoursePresetOccurrences(generation);
      pushNow(db, staffUserIds(db), {
        title: "Studio Demo",
        body: `Calendario aggiornato: aggiunte ${generation.created} attività programmate.`,
        url: redirectUrl,
        tag: "cmc-calendar-presets-applied",
      });
    }

    const message = generation.created
      ? `${generation.created} ${generation.created === 1 ? "attività aggiunta" : "attività aggiunte"} alla settimana.`
      : "La settimana mostra già tutta la programmazione abituale.";

    return flashAndRedirect(
      req,
      res,
      "success",
      message,
      redirectUrl,
    );
  }),
);

// ----------------- CALENDARIO SETTIMANALE / MENSILE -----------------

router.get(
  "/calendar",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });

    const dateParam = safeISODate(req.query.date) || todayISO();
    const calendarView = safeEnum(req.query.view, ["week", "month"], "week");
    const weekStartISO = mondayStart(dateParam);
    const weekEndISO = dayjs(weekStartISO).add(6, "day").format("YYYY-MM-DD");
    const locale = res.locals?.formatLocale;
    const monthStartISO = dayjs(dateParam).startOf("month").format("YYYY-MM-DD");
    const monthEndISO = dayjs(dateParam).endOf("month").format("YYYY-MM-DD");
    const monthGridStartISO = mondayStart(monthStartISO);
    const monthGridEndISO = dayjs(mondayStart(monthEndISO))
      .add(6, "day")
      .format("YYYY-MM-DD");
    const rangeStartISO =
      calendarView === "month" ? monthGridStartISO : weekStartISO;
    const rangeEndISO =
      calendarView === "month" ? monthGridEndISO : weekEndISO;
    const periodStartISO =
      calendarView === "month" ? monthStartISO : weekStartISO;
    const periodEndISO =
      calendarView === "month" ? monthEndISO : weekEndISO;

    const activeCoursePresets = await listCoursePresets({ activeOnly: true });
    const exclusionKeys = await listCoursePresetExclusionKeys(
      periodStartISO,
      periodEndISO,
    );
    const generatedOccurrences = ensureCoursePresetOccurrences(
      db,
      activeCoursePresets,
      periodStartISO,
      periodEndISO,
      exclusionKeys,
    );
    if (generatedOccurrences.changed) {
      await persistCoursePresetOccurrences(generatedOccurrences);
    }

    const serviceFilter = safeEnum(
      req.query.service,
      ["all", "counseling", "matwork", "reformer", "prepost"],
      "all",
    );
    const instructorFilter = safeEnum(
      req.query.instructor,
      ["all", ...ALL_INSTRUCTOR_KEYS],
      "all",
    );

    const clientsById = new Map(
      (db.clients || []).map((client) => [Number(client.id), client]),
    );
    const enrollmentsBySessionId = new Map();
    for (const enrollment of db.enrollments || []) {
      if (enrollment.status === "cancelled") continue;
      const sessionId = Number(enrollment.sessionId);
      if (!enrollmentsBySessionId.has(sessionId)) {
        enrollmentsBySessionId.set(sessionId, []);
      }
      enrollmentsBySessionId.get(sessionId).push(enrollment);
    }

    const nowDate = todayISO();
    const nowTime = dayjs().format("HH:mm");
    const sessionsInRange = (db.sessions || [])
      .filter((s) => s.id != null && s.date >= rangeStartISO && s.date <= rangeEndISO)
      .filter((s) => applyCalendarFilters(s, serviceFilter, instructorFilter))
      .map((s) => {
        const activeEnrollments =
          enrollmentsBySessionId.get(Number(s.id)) || [];
        const enrolled = activeEnrollments.length;
        const capacity = Math.max(1, Number(s.capacity || 1));
        const spotsLeft = Math.max(0, capacity - enrolled);
        const participantNames = activeEnrollments
          .map((enrollment) => {
            const client = clientsById.get(Number(enrollment.clientId));
            return client ? String(client.fullName || "").trim() : "";
          })
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b, "it"));
        const sessionMoment = `${s.date} ${s.startTime}`;
        const nowMoment = `${nowDate} ${nowTime}`;

        return {
          ...s,
          capacity,
          enrolled,
          spotsLeft,
          isFull: enrolled >= capacity,
          isEmpty: enrolled === 0,
          isPast: sessionMoment < nowMoment,
          participantNames,
          needsCreditCount: activeEnrollments.filter((e) => e.needsCredit)
            .length,
        };
      })
      .sort((a, b) =>
        (a.date + " " + a.startTime).localeCompare(b.date + " " + b.startTime),
      );

    const byDate = new Map();
    for (const s of sessionsInRange) {
      const key = s.date;
      if (!byDate.has(key)) byDate.set(key, []);
      byDate.get(key).push(s);
    }

    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = dayjs(weekStartISO).add(i, "day").format("YYYY-MM-DD");
      const daySessions = byDate.get(d) || [];
      days.push({
        date: d,
        label: itDayLabel(d),
        ...calendarDateParts(d, locale),
        isToday: d === nowDate,
        isSelected: d === dateParam,
        sessions: daySessions,
        bookings: daySessions.reduce(
          (total, session) => total + session.enrolled,
          0,
        ),
        availableSpots: daySessions.reduce(
          (total, session) => total + session.spotsLeft,
          0,
        ),
      });
    }

    const monthDays = [];
    const monthGridLength =
      dayjs(monthGridEndISO).diff(dayjs(monthGridStartISO), "day") + 1;
    for (let i = 0; i < monthGridLength; i++) {
      const d = dayjs(monthGridStartISO).add(i, "day").format("YYYY-MM-DD");
      const isCurrentMonth = d >= monthStartISO && d <= monthEndISO;
      const daySessions = isCurrentMonth ? byDate.get(d) || [] : [];
      monthDays.push({
        date: d,
        label: itDayLabel(d),
        ...calendarDateParts(d, locale),
        isToday: d === nowDate,
        isSelected: d === dateParam,
        isCurrentMonth,
        sessions: daySessions,
        bookings: daySessions.reduce(
          (total, session) => total + session.enrolled,
          0,
        ),
        availableSpots: daySessions.reduce(
          (total, session) => total + session.spotsLeft,
          0,
        ),
      });
    }

    const sessionsInPeriod = sessionsInRange.filter(
      (session) =>
        session.date >= periodStartISO && session.date <= periodEndISO,
    );

    const calendarStats = sessionsInPeriod.reduce(
      (stats, session) => {
        stats.sessions += 1;
        stats.bookings += session.enrolled;
        stats.availableSpots += session.spotsLeft;
        if (session.isFull) stats.fullSessions += 1;
        if (session.isEmpty) stats.emptySessions += 1;
        if (session.needsCreditCount) {
          stats.needsCredit += session.needsCreditCount;
        }
        return stats;
      },
      {
        sessions: 0,
        bookings: 0,
        availableSpots: 0,
        fullSessions: 0,
        emptySessions: 0,
        needsCredit: 0,
      },
    );

    const nextSession =
      sessionsInPeriod.find((session) => !session.isPast) || null;

    let copyFlash = null;
    const copied = Number(req.query.copied || 0);
    const skipped = Number(req.query.skipped || 0);

    if (req.query.copyerr) {
      copyFlash = {
        type: "danger",
        text: "Non sono riuscito a copiare la settimana. Riprova.",
      };
    } else if (req.query.none) {
      copyFlash = {
        type: "warning",
        text: "Nessuna lezione da copiare nella settimana selezionata.",
      };
    } else if (req.query.copied) {
      const extra = skipped ? ` (saltate ${skipped} perché già presenti)` : "";
      copyFlash = {
        type: "success",
        text: `Copiate ${copied} lezioni${extra}.`,
      };
    }

    const g = getGoogleStatus(db, req);
    const googleFlash = buildGoogleFlash(req.query);
    const applicableCoursePresets = activeCoursePresets.filter((preset) => {
      return coursePresetDatesInRange(
        preset,
        periodStartISO,
        periodEndISO,
      ).length;
    });

    res.render("sessions/calendar", {
      title: "Calendario",
      calendarView,
      days,
      monthDays,
      weekStart: weekStartISO,
      weekEnd: weekEndISO,
      weekLabel: calendarWeekLabel(weekStartISO, weekEndISO, locale),
      monthStart: monthStartISO,
      monthEnd: monthEndISO,
      monthLabel: calendarMonthLabel(monthStartISO, locale),
      periodStart: periodStartISO,
      periodEnd: periodEndISO,
      prevDate:
        calendarView === "month"
          ? dayjs(monthStartISO).subtract(1, "month").format("YYYY-MM-DD")
          : dayjs(weekStartISO).subtract(7, "day").format("YYYY-MM-DD"),
      nextDate:
        calendarView === "month"
          ? dayjs(monthStartISO).add(1, "month").format("YYYY-MM-DD")
          : dayjs(weekStartISO).add(7, "day").format("YYYY-MM-DD"),
      today: nowDate,
      selectedDate: dateParam,
      isCurrentPeriod:
        nowDate >= periodStartISO && nowDate <= periodEndISO,
      calendarStats,
      nextSession,
      coursePresetSummary: {
        active: activeCoursePresets.length,
        applicable: applicableCoursePresets.length,
      },
      serviceFilter,
      instructorFilter,
      copyFlash,

      googleConfigured: g.googleConfigured,
      googleConnected: g.googleConnected,
      googleCalendarId: g.googleCalendarId,
      googleLastImportedAt: g.googleLastImportedAt,
      googleHasSyncToken: g.googleHasSyncToken,
      googleDefaultFrom: g.googleDefaultFrom,
      googleDefaultTo: g.googleDefaultTo,
      googleFlash,

      serviceLabel,
      instructorLabel,
      activityDefaults,
      durationBetweenTimes,
    });
  }),
);

router.post(
  "/calendar/copy-week",
  asyncHandler(async (req, res) => {
    try {
      const db = await readDb();

      const baseDate = safeISODate(req.body.date) || todayISO();
      const baseWeekStart = mondayStart(baseDate);

      const serviceFilter = safeEnum(
        req.body.service,
        ["all", "counseling", "matwork", "reformer", "prepost"],
        "all",
      );
      const instructorFilter = safeEnum(
        req.body.instructor,
        ["all", ...ALL_INSTRUCTOR_KEYS],
        "all",
      );

      const action = safeEnum(
        req.body.action,
        ["prev_to_current", "current_to_next"],
        "prev_to_current",
      );

      let sourceWeekStart = baseWeekStart;
      let destWeekStart = baseWeekStart;

      if (action === "prev_to_current") {
        sourceWeekStart = dayjs(baseWeekStart)
          .subtract(7, "day")
          .format("YYYY-MM-DD");
        destWeekStart = baseWeekStart;
      } else {
        sourceWeekStart = baseWeekStart;
        destWeekStart = dayjs(baseWeekStart).add(7, "day").format("YYYY-MM-DD");
      }

      const sourceWeekEnd = dayjs(sourceWeekStart)
        .add(6, "day")
        .format("YYYY-MM-DD");
      const deltaDays = dayjs(destWeekStart).diff(
        dayjs(sourceWeekStart),
        "day",
      );

      const sourceSessions = (db.sessions || [])
        .filter((s) => s.date >= sourceWeekStart && s.date <= sourceWeekEnd)
        .filter((s) => applyCalendarFilters(s, serviceFilter, instructorFilter))
        .sort((a, b) =>
          (a.date + " " + a.startTime).localeCompare(
            b.date + " " + b.startTime,
          ),
        );

      if (!sourceSessions.length) {
        return res.redirect(
          `/calendar?date=${destWeekStart}&service=${serviceFilter}&instructor=${instructorFilter}&none=1`,
        );
      }

      const keys = new Set((db.sessions || []).map(sessionKey));

      let created = 0;
      let skipped = 0;

      for (const s of sourceSessions) {
        const newDate = dayjs(s.date)
          .add(deltaDays, "day")
          .format("YYYY-MM-DD");

        const candidate = {
          date: newDate,
          startTime: s.startTime,
          endTime: s.endTime,
          service: s.service,
          instructor: s.instructor,
        };

        const key = sessionKey(candidate);
        if (keys.has(key)) {
          skipped++;
          continue;
        }

        const id = nextId(db, "sessions");
        db.sessions = db.sessions || [];
        db.sessions.push({
          id,
          date: newDate,
          startTime: s.startTime,
          endTime: s.endTime,
          service: s.service,
          instructor: s.instructor,
          capacity: Number(
            s.capacity || activityDefaults(s.service)?.capacity || 1,
          ),
          notes: String(s.notes || "").trim(),
          createdAt: new Date().toISOString(),
        });

        keys.add(key);
        created++;
      }

      await writeDb(db);

      // Push riepilogo (real-time) solo se ha creato qualcosa
      if (created > 0) {
        pushNow(db, staffUserIds(db), {
          title: "Studio Demo",
          body: `Calendario aggiornato: copiate ${created} lezioni.`,
          url: `/calendar?date=${encodeURIComponent(destWeekStart)}`,
          tag: "cmc-calendar-copied",
        });
      }

      return res.redirect(
        `/calendar?date=${destWeekStart}&service=${serviceFilter}&instructor=${instructorFilter}&copied=${created}&skipped=${skipped}`,
      );
    } catch (e) {
      console.error(e);
      const date = safeISODate(req.body.date) || todayISO();
      return res.redirect(`/calendar?date=${date}&copyerr=1`);
    }
  }),
);

// ----------------- ELENCO “classico” -----------------

router.get(
  "/sessions",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });
    const from =
      req.query.from || dayjs().subtract(7, "day").format("YYYY-MM-DD");
    const to = req.query.to || dayjs().add(14, "day").format("YYYY-MM-DD");

    const sessions = (db.sessions || [])
      .filter((s) => s.date >= from && s.date <= to)
      .sort((a, b) =>
        (a.date + " " + a.startTime).localeCompare(b.date + " " + b.startTime),
      )
      .map((s) => {
        const enrolled = (db.enrollments || []).filter(
          (e) => e.sessionId === s.id && e.status !== "cancelled",
        ).length;
        return { ...s, enrolled };
      });

    res.render("sessions/index", {
      title: "Prenotazioni",
      sessions,
      from,
      to,
      serviceLabel,
      instructorLabel,
    });
  }),
);

router.get("/sessions/new", (req, res) => {
  const dateDefault = safeISODate(req.query.date) || todayISO();
  const serviceDefault = safeEnum(
    req.query.service,
    ["counseling", "matwork", "reformer", "prepost"],
    "matwork",
  );
  const instructorDefault = safeEnum(
    req.query.instructor,
    ACTIVE_INSTRUCTOR_KEYS,
    "aurora",
  );
  const startTimeDefault = isValidTimeHHmm(req.query.startTime)
    ? String(req.query.startTime)
    : "";

  res.render("sessions/new", {
    title: "Nuova sessione",
    today: todayISO(),
    error: null,
    dateDefault,
    serviceDefault,
    instructorDefault,
    formValues: {
      date: dateDefault,
      startTime: startTimeDefault,
      service: serviceDefault,
      instructor: instructorDefault,
      customizeDetails: false,
      durationMinutes: activityDefaults(serviceDefault).durationMinutes,
      capacity: activityDefaults(serviceDefault).capacity,
      notes: "",
    },
    activityDefaults,
  });
});

router.post(
  "/sessions",
  asyncHandler(async (req, res) => {
    const db = await readDb();
    const date = String(req.body.date || "").trim();
    const startTime = String(req.body.startTime || "").trim();
    const service = String(req.body.service || "").trim();
    const instructor = String(req.body.instructor || "").trim();
    const notes = req.body.notes;

    const safeDate = safeISODate(date);
    const safeService = safeEnum(service, ALLOWED_SERVICES, "");
    const safeInstructorInput = safeEnum(instructor, ALLOWED_INSTRUCTORS, "");

    function renderSessionError(error) {
      return res.render("sessions/new", {
        title: "Nuova sessione",
        today: todayISO(),
        error,
        dateDefault: safeDate || todayISO(),
        serviceDefault: safeService || "matwork",
        instructorDefault: safeInstructorInput || "aurora",
        formValues: {
          ...req.body,
          date: safeDate || date || todayISO(),
          startTime,
          service: safeService || service || "matwork",
          instructor: safeInstructorInput || instructor || "aurora",
          customizeDetails: formFlag(req.body.customizeDetails),
        },
        activityDefaults,
      });
    }

    if (
      !safeDate ||
      !startTime ||
      !safeService ||
      (safeService !== "counseling" && !safeInstructorInput)
    ) {
      return renderSessionError(
        "Compila data, orario, tipo di attività e insegnante.",
      );
    }

    if (!isValidTimeHHmm(startTime)) {
      return renderSessionError("Formato orario non valido.");
    }

    const safeInstructor =
      safeService === "counseling" ? "aurora" : safeInstructorInput;
    const activityDetails = resolveActivityDetails(
      req.body,
      safeService,
      startTime,
    );
    if (activityDetails.error) return renderSessionError(activityDetails.error);

    const id = nextId(db, "sessions");
    db.sessions = db.sessions || [];
    const session = {
      id,
      date: safeDate,
      startTime,
      endTime: activityDetails.value.endTime,
      service: safeService,
      instructor: safeInstructor,
      capacity: activityDetails.value.capacity,
      notes: String(notes || "").trim(),
      createdAt: new Date().toISOString(),
    };
    db.sessions.push(session);

    await writeDb(db);

    // Push: nuova lezione (staff+admin)
    pushNow(db, staffUserIds(db), {
      title: "Studio Demo",
      body: `Nuova lezione: ${sessionShort(session)}`,
      url: `/sessions/${id}`,
      tag: `cmc-session-new-${id}`,
    });

    if (req.flash) req.flash("success", "Sessione creata.");
    return res.redirect(`/calendar?date=${safeDate}`);
  }),
);

router.get(
  "/sessions/:id",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });
    const id = Number(req.params.id);
    return renderSessionShow(req, res, db, id);
  }),
);

router.post(
  "/sessions/:id/enroll",
  asyncHandler(async (req, res) => {
    const db = await readDb();
    const id = Number(req.params.id);
    const session = (db.sessions || []).find((s) => s.id === id);
    if (!session) return res.status(404).render("404", { title: "Non trovato" });

    const cid = req.body.clientId ? Number(req.body.clientId) : null;
    const phoneRaw = String(req.body.phone || "").trim();
    const phoneNorm = normalizePhone(phoneRaw);

    let client = null;
    if (cid) client = (db.clients || []).find((c) => c.id === cid) || null;
    else if (phoneNorm)
      client =
        (db.clients || []).find(
          (c) => normalizePhone(c.phone || "") === phoneNorm,
        ) || null;

    if (!client) {
      return renderSessionShow(req, res, db, id, {
        error:
          "Cliente non trovato. Prova con la ricerca (nome/telefono) oppure crea il cliente qui sotto.",
        phoneAttempt: phoneRaw,
        q: phoneRaw,
      });
    }

    const already = (db.enrollments || []).some(
      (e) =>
        e.sessionId === id &&
        e.clientId === client.id &&
        e.status !== "cancelled",
    );
    if (already) return res.redirect(redirectToSession(id, { already: 1 }));

    const activeEnrollments = (db.enrollments || []).filter(
      (e) => e.sessionId === id && e.status !== "cancelled",
    ).length;
    if (activeEnrollments >= Number(session.capacity || 0)) {
      return res.redirect(redirectToSession(id, { full: 1 }));
    }

    const now = new Date().toISOString();
    const enrollmentId = nextId(db, "enrollments");
    db.enrollments = db.enrollments || [];
    db.enrollments.push({
      id: enrollmentId,
      sessionId: id,
      clientId: client.id,
      status: "booked",
      packageUsed: false,
      needsCredit: false,
      createdAt: now,
      updatedAt: now,
    });

    await writeDb(db);

    // Push: se con questo inserimento la lezione diventa piena
    const capacity = Number(session.capacity || 0);
    const afterCount = activeEnrollments + 1;
    if (capacity > 0 && afterCount === capacity) {
      pushNow(db, staffUserIds(db), {
        title: "Studio Demo",
        body: `Lezione piena: ${sessionShort(session)}`,
        url: `/sessions/${id}`,
        tag: `cmc-session-full-${id}`,
      });
    }

    res.redirect(redirectToSession(id, { added: client.id }));
  }),
);

router.post(
  "/sessions/:id/quick-client",
  asyncHandler(async (req, res) => {
    const db = await readDb();
    const id = Number(req.params.id);
    const session = (db.sessions || []).find((s) => s.id === id);
    if (!session) return res.status(404).render("404", { title: "Non trovato" });

    const fullName = String(req.body.fullName || "").trim();
    const phoneRaw = String(req.body.phone || "").trim();
    const phone = normalizePhone(phoneRaw);
    const email = String(req.body.email || "").trim();

    if (!fullName || !phone) {
      return renderSessionShow(req, res, db, id, {
        error: "Per creare un cliente servono Nome e Telefono.",
        phoneAttempt: phoneRaw,
        q: fullName || phoneRaw,
      });
    }

    let client =
      (db.clients || []).find((c) => normalizePhone(c.phone || "") === phone) ||
      null;
    const usedExisting = !!client;

    if (!client) {
      const newId = nextId(db, "clients");
      const now = new Date().toISOString();

      const service = session.service;
      const instructor =
        service === "counseling" ? "aurora" : session.instructor;

      client = {
        id: newId,
        fullName,
        phone,
        email,
        status: "trial",
        trialType: "free",
        service,
        instructor,
        planKind: "monthly",
        startDate: todayISO(),
        endDate: defaultMonthlyEndDate(todayISO()),
        packageTotal: 0,
        packageRemaining: 0,
        weeklyFrequency: 1,
        notes: "",
        lastContactedAt: null,
        snoozedUntil: null,
        createdAt: now,
        updatedAt: now,
      };

      db.clients = db.clients || [];
      db.clients.push(client);
    }

    const already = (db.enrollments || []).some(
      (e) =>
        e.sessionId === id &&
        e.clientId === client.id &&
        e.status !== "cancelled",
    );
    if (already) {
      await writeDb(db);

      // Push: cliente nuovo creato (solo se non esisteva)
      if (!usedExisting) {
        pushNow(db, staffUserIds(db), {
          title: "Studio Demo",
          body: "Nuovo cliente creato dal calendario.",
          url: `/clients/${client.id}`,
          tag: `cmc-client-new-${client.id}`,
        });
      }

      return res.redirect(
        redirectToSession(id, {
          already: 1,
          existing: usedExisting ? 1 : undefined,
          created: usedExisting ? undefined : client.id,
        }),
      );
    }

    const activeEnrollments = (db.enrollments || []).filter(
      (e) => e.sessionId === id && e.status !== "cancelled",
    ).length;
    if (activeEnrollments >= Number(session.capacity || 0)) {
      await writeDb(db);

      if (!usedExisting) {
        pushNow(db, staffUserIds(db), {
          title: "Studio Demo",
          body: "Nuovo cliente creato dal calendario.",
          url: `/clients/${client.id}`,
          tag: `cmc-client-new-${client.id}`,
        });
      }

      return res.redirect(
        redirectToSession(id, {
          full: 1,
          existing: usedExisting ? 1 : undefined,
          created: usedExisting ? undefined : client.id,
        }),
      );
    }

    const now = new Date().toISOString();
    const enrollmentId = nextId(db, "enrollments");
    db.enrollments = db.enrollments || [];
    db.enrollments.push({
      id: enrollmentId,
      sessionId: id,
      clientId: client.id,
      status: "booked",
      packageUsed: false,
      needsCredit: false,
      createdAt: now,
      updatedAt: now,
    });

    await writeDb(db);

    // Push: nuovo cliente creato (se non esisteva)
    if (!usedExisting) {
      pushNow(db, staffUserIds(db), {
        title: "Studio Demo",
        body: "Nuovo cliente creato dal calendario.",
        url: `/clients/${client.id}`,
        tag: `cmc-client-new-${client.id}`,
      });
    }

    // Push: se diventa piena con questo inserimento
    const capacity = Number(session.capacity || 0);
    const afterCount = activeEnrollments + 1;
    if (capacity > 0 && afterCount === capacity) {
      pushNow(db, staffUserIds(db), {
        title: "Studio Demo",
        body: `Lezione piena: ${sessionShort(session)}`,
        url: `/sessions/${id}`,
        tag: `cmc-session-full-${id}`,
      });
    }

    return res.redirect(
      redirectToSession(id, {
        added: client.id,
        existing: usedExisting ? 1 : undefined,
        created: usedExisting ? undefined : client.id,
      }),
    );
  }),
);

router.post(
  "/sessions/:id/bulk-status",
  asyncHandler(async (req, res) => {
    const db = await readDb();
    const sessionId = Number(req.params.id);
    const session = (db.sessions || []).find((s) => s.id === sessionId);
    if (!session) return res.status(404).render("404", { title: "Non trovato" });

    const status = safeEnum(
      req.body.status,
      ALLOWED_ENROLLMENT_STATUSES,
      "booked",
    );

    const list = (db.enrollments || []).filter(
      (e) => e.sessionId === sessionId && e.status !== "cancelled",
    );

    const result = await saveEnrollmentStatuses(db, list, status).catch(error => {
      if (error.status === 409) return { error: error.message };
      throw error;
    });
    if (result.error) return res.redirect(redirectToSession(sessionId, { bulk: result.error }));
    const { changed, creditWarnings } = result;

    if (creditWarnings > 0) {
      // Push “forte”: admin only
      pushNow(db, adminUserIds(db), {
        title: "Studio Demo",
        body: `Da regolare: ${creditWarnings} presenze con pacchetto esaurito · ${sessionShort(session)}`,
        url: `/sessions/${sessionId}`,
        tag: `cmc-needs-credit-${sessionId}`,
        renotify: true,
        requireInteraction: true,
      });
    }

    const msg =
      creditWarnings > 0
        ? `Aggiornate ${changed} presenze. Attenzione: ${creditWarnings} clienti hanno pacchetto esaurito (marcati “Da regolare”).`
        : `Aggiornate ${changed} presenze.`;

    return res.redirect(redirectToSession(sessionId, { bulk: msg }));
  }),
);

router.post(
  "/enrollments/:id/status",
  asyncHandler(async (req, res) => {
    const db = await readDb();
    const id = Number(req.params.id);
    const enrollment = (db.enrollments || []).find((e) => e.id === id);
    if (!enrollment) return res.status(404).render("404", { title: "Non trovato" });

    const session =
      (db.sessions || []).find((s) => s.id === enrollment.sessionId) || null;

    const status = safeEnum(
      req.body.status,
      ALLOWED_ENROLLMENT_STATUSES,
      enrollment.status || "booked",
    );

    const result = await saveEnrollmentStatuses(db, [enrollment], status).catch(error => {
      if (error.status === 409) return { error: error.message };
      throw error;
    });
    if (result.error) return res.redirect(redirectToSession(enrollment.sessionId, { bulk: result.error }));

    if (result.creditWarnings && session) {
      pushNow(db, adminUserIds(db), {
        title: "Studio Demo",
        body: `Da regolare: 1 presenza con pacchetto esaurito · ${sessionShort(session)}`,
        url: `/sessions/${enrollment.sessionId}`,
        tag: `cmc-needs-credit-${enrollment.sessionId}`,
        renotify: true,
        requireInteraction: true,
      });
    }

    res.redirect(`/sessions/${enrollment.sessionId}`);
  }),
);

router.delete(
  "/sessions/:id",
  asyncHandler(async (req, res) => {
    const db = await readDb();
    const id = Number(req.params.id);

    const session = (db.sessions || []).find((s) => s.id === id) || null;
    const hadEnrollments = (db.enrollments || []).some(
      (e) => e.sessionId === id && e.status !== "cancelled",
    );

    if (session && Number(session.coursePresetId) > 0) {
      await exec(
        `INSERT OR IGNORE INTO calendar_course_exclusions(
          coursePresetId, date, createdAt
        ) VALUES(?, ?, ?)`,
        [
          Number(session.coursePresetId),
          String(session.date || ""),
          new Date().toISOString(),
        ],
      );
    }

    db.sessions = (db.sessions || []).filter((s) => s.id !== id);
    db.enrollments = (db.enrollments || []).filter((e) => e.sessionId !== id);

    await writeDb(db);

    if (session) {
      pushNow(db, staffUserIds(db), {
        title: "Studio Demo",
        body: hadEnrollments
          ? `Lezione eliminata (c'erano iscritti): ${sessionShort(session)}`
          : `Lezione eliminata: ${sessionShort(session)}`,
        url: `/calendar?date=${encodeURIComponent(session.date || todayISO())}`,
        tag: `cmc-session-del-${id}`,
      });
    }

    if (req.flash) req.flash("success", "Sessione eliminata.");
    res.redirect(
      session
        ? `/calendar?date=${encodeURIComponent(session.date || todayISO())}`
        : "/sessions",
    );
  }),
);

module.exports = router;
