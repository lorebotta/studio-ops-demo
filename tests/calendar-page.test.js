const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dayjs = require("dayjs");
const ejs = require("ejs");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-calendar-page-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "calendar-page-test-secret";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

for (const mod of ["../src/store", "../routes/sessions"]) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

const store = require("../src/store");
const sessionsRouter = require("../routes/sessions");

function findRouteHandler(router, method, routePath) {
  const targetMethod = String(method).toLowerCase();
  for (const layer of router.stack || []) {
    if (!layer?.route?.methods?.[targetMethod]) continue;
    if (layer.route.path !== routePath) continue;
    return layer.route.stack[0]?.handle || null;
  }
  return null;
}

function makeResponse() {
  return {
    rendered: null,
    redirectedTo: null,
    render(view, locals) {
      this.rendered = { view, locals };
      return this;
    },
    redirect(url) {
      this.redirectedTo = String(url || "");
      return this;
    },
  };
}

async function invokeRoute(handler, req) {
  const res = makeResponse();
  let nextError = null;
  await handler(req, res, (err) => {
    if (err) nextError = err;
  });
  if (nextError) throw nextError;
  return res;
}

function futureMonday() {
  const base = dayjs().add(20, "day");
  const diff = (base.day() + 6) % 7;
  return base.subtract(diff, "day").format("YYYY-MM-DD");
}

function makeRequest(overrides = {}) {
  const flashes = [];
  return {
    query: {},
    body: {},
    params: {},
    session: { user: { id: 1, role: "admin" } },
    flash(type, message) {
      flashes.push({ type, message });
      return [];
    },
    _flashes: flashes,
    ...overrides,
  };
}

test.before(async () => {
  await store.ensureDb();
});

test.after(async () => {
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("il calendario espone un quadro settimanale completo e leggibile", async () => {
  const monday = futureMonday();
  const tuesday = dayjs(monday).add(1, "day").format("YYYY-MM-DD");
  const now = new Date().toISOString();

  await store.exec(
    "INSERT INTO clients(id, fullName, createdAt, updatedAt) VALUES(?, ?, ?, ?)",
    [901, "Anna Verdi", now, now],
  );
  await store.exec(
    "INSERT INTO clients(id, fullName, createdAt, updatedAt) VALUES(?, ?, ?, ?)",
    [902, "Maria Rossi", now, now],
  );
  await store.exec(
    `INSERT INTO sessions(
      id, date, startTime, endTime, service, instructor, capacity, notes, createdAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [801, monday, "09:00", "10:00", "matwork", "aurora", 3, "Portare il tappetino", now],
  );
  await store.exec(
    `INSERT INTO sessions(
      id, date, startTime, endTime, service, instructor, capacity, notes, createdAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [802, tuesday, "18:00", "19:00", "reformer", "livia", 1, "", now],
  );
  await store.exec(
    `INSERT INTO enrollments(
      id, sessionId, clientId, status, packageUsed, needsCredit, createdAt, updatedAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    [701, 801, 901, "booked", 0, 0, now, now],
  );
  await store.exec(
    `INSERT INTO enrollments(
      id, sessionId, clientId, status, packageUsed, needsCredit, createdAt, updatedAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    [702, 801, 902, "booked", 0, 1, now, now],
  );
  await store.exec(
    `INSERT INTO enrollments(
      id, sessionId, clientId, status, packageUsed, needsCredit, createdAt, updatedAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    [703, 802, 902, "cancelled", 0, 0, now, now],
  );

  const handler = findRouteHandler(sessionsRouter, "get", "/calendar");
  assert.ok(handler, "route GET /calendar non trovata");

  const res = await invokeRoute(handler, {
    query: { date: monday },
    session: { user: { id: 1, role: "admin" } },
  });
  assert.equal(res.rendered.view, "sessions/calendar");

  const locals = res.rendered.locals;
  assert.equal(locals.days.length, 7);
  assert.equal(locals.calendarStats.sessions, 2);
  assert.equal(locals.calendarStats.bookings, 2);
  assert.equal(locals.calendarStats.availableSpots, 2);
  assert.equal(locals.calendarStats.emptySessions, 1);
  assert.equal(locals.calendarStats.needsCredit, 1);
  assert.deepEqual(locals.days[0].sessions[0].participantNames, [
    "Anna Verdi",
    "Maria Rossi",
  ]);
  assert.equal(locals.days[0].sessions[0].spotsLeft, 1);
  assert.equal(locals.days[1].sessions[0].isEmpty, true);

  const html = await ejs.renderFile(
    path.join(__dirname, "../views/sessions/calendar.ejs"),
    {
      ...locals,
      user: { id: 1, username: "admin", role: "admin" },
      canSeeMoney: true,
      canManageReceiptsPdf: true,
      duePaymentsCount: 0,
      flashSuccess: [],
      flashError: [],
      asset: (value) => value,
    },
    { views: [path.join(__dirname, "../views")] },
  );

  assert.match(html, /Il quadro della settimana/);
  assert.match(html, /Anna Verdi, Maria Rossi/);
  assert.match(html, /1 posto libero/);
  assert.match(html, /1 da regolare/);
  assert.match(html, /Strumenti calendario/);
  assert.match(html, /Corsi predefiniti/);
  assert.match(html, /Visualizzazione calendario/);
  assert.match(html, /\bSettimana\b/);
  assert.match(html, /\bMese\b/);
  assert.doesNotMatch(html, /data-calendar-async/);
  assert.match(html, /aria-label="Giorni della settimana"/);
  assert.equal((html.match(/id="day-/g) || []).length, 7);
});

test("il cambio settimana usa nuovamente la navigazione tradizionale", () => {
  const frontendSource = fs.readFileSync(
    path.join(__dirname, "../public/js/main.js"),
    "utf8",
  );
  const stylesheet = fs.readFileSync(
    path.join(__dirname, "../public/css/styles.css"),
    "utf8",
  );

  assert.doesNotMatch(frontendSource, /setupCalendarAsyncNavigation/);
  assert.doesNotMatch(frontendSource, /X-CMC-Calendar-Navigation/);
  assert.doesNotMatch(stylesheet, /\.calendar-page\.is-calendar-loading/);
  assert.doesNotMatch(stylesheet, /calendar-week-enter-forward/);
});

test("la vista mensile copre tutto il mese in una griglia lunedì-domenica", async () => {
  const monday = futureMonday();
  const handler = findRouteHandler(sessionsRouter, "get", "/calendar");
  const res = await invokeRoute(handler, {
    query: { date: monday, view: "month" },
    session: { user: { id: 1, role: "admin" } },
  });

  const locals = res.rendered.locals;
  assert.equal(locals.calendarView, "month");
  assert.ok([35, 42].includes(locals.monthDays.length));
  assert.equal(
    locals.monthDays.filter((day) => day.isCurrentMonth).length,
    dayjs(monday).daysInMonth(),
  );
  assert.equal(locals.monthDays[0].weekday, "Lunedì");
  assert.equal(locals.monthDays.at(-1).weekday, "Domenica");

  const html = await ejs.renderFile(
    path.join(__dirname, "../views/sessions/calendar.ejs"),
    {
      ...locals,
      user: { id: 1, username: "admin", role: "admin" },
      canSeeMoney: true,
      canManageReceiptsPdf: true,
      duePaymentsCount: 0,
      flashSuccess: [],
      flashError: [],
      asset: (value) => value,
    },
    { views: [path.join(__dirname, "../views")] },
  );

  assert.match(html, /Tutto il mese/);
  assert.match(html, /calendar-month-grid/);
  assert.match(
    html,
    /class="is-active"\s+aria-current="page"[^>]*>[\s\S]*?Mese/,
  );
  assert.doesNotMatch(html, /Le lezioni della settimana/);
  assert.doesNotMatch(html, /data-calendar-async/);
});

test("i filtri aggiornano sia agenda sia riepilogo", async () => {
  const monday = futureMonday();
  const handler = findRouteHandler(sessionsRouter, "get", "/calendar");
  const res = await invokeRoute(handler, {
    query: { date: monday, service: "reformer", instructor: "livia" },
    session: { user: { id: 1, role: "admin" } },
  });

  const locals = res.rendered.locals;
  assert.equal(locals.calendarStats.sessions, 1);
  assert.equal(locals.calendarStats.bookings, 0);
  assert.equal(locals.calendarStats.availableSpots, 1);
  assert.equal(locals.serviceFilter, "reformer");
  assert.equal(locals.instructorFilter, "livia");
});

test("le nuove attività usano durata 60 minuti e capienze Matwork 9 / Reformer 2", async () => {
  const monday = futureMonday();
  const createSession = findRouteHandler(sessionsRouter, "post", "/sessions");
  assert.ok(createSession, "route POST /sessions non trovata");

  const matworkReq = makeRequest({
    body: {
      date: monday,
      startTime: "10:15",
      service: "matwork",
      instructor: "aurora",
      customizeDetails: "0",
      durationMinutes: "120",
      capacity: "1",
      notes: "Default Matwork",
    },
  });
  await invokeRoute(createSession, matworkReq);

  const reformerDate = dayjs(monday).add(1, "day").format("YYYY-MM-DD");
  const reformerReq = makeRequest({
    body: {
      date: reformerDate,
      startTime: "14:00",
      service: "reformer",
      instructor: "diana",
      customizeDetails: "0",
      durationMinutes: "30",
      capacity: "9",
      notes: "Default Reformer",
    },
  });
  await invokeRoute(createSession, reformerReq);

  const customDate = dayjs(monday).add(2, "day").format("YYYY-MM-DD");
  const customReq = makeRequest({
    body: {
      date: customDate,
      startTime: "16:30",
      service: "reformer",
      instructor: "aurora",
      customizeDetails: ["0", "1"],
      durationMinutes: "75",
      capacity: "4",
      notes: "Reformer personalizzato",
    },
  });
  await invokeRoute(createSession, customReq);

  const counselingDate = dayjs(monday).add(3, "day").format("YYYY-MM-DD");
  const counselingReq = makeRequest({
    body: {
      date: counselingDate,
      startTime: "09:30",
      service: "counseling",
      instructor: "diana",
      customizeDetails: "0",
      durationMinutes: "20",
      capacity: "12",
      notes: "Default Counseling",
    },
  });
  await invokeRoute(createSession, counselingReq);

  const rows = await store.exec(
    `SELECT date, startTime, endTime, service, capacity
     FROM sessions
     WHERE notes IN (?, ?, ?, ?)
     ORDER BY date ASC`,
    [
      "Default Matwork",
      "Default Reformer",
      "Reformer personalizzato",
      "Default Counseling",
    ],
  );
  assert.deepEqual(
    rows.rows.map((row) => ({
      date: row.date,
      startTime: row.startTime,
      endTime: row.endTime,
      service: row.service,
      capacity: Number(row.capacity),
    })),
    [
      {
        date: monday,
        startTime: "10:15",
        endTime: "11:15",
        service: "matwork",
        capacity: 9,
      },
      {
        date: reformerDate,
        startTime: "14:00",
        endTime: "15:00",
        service: "reformer",
        capacity: 2,
      },
      {
        date: customDate,
        startTime: "16:30",
        endTime: "17:45",
        service: "reformer",
        capacity: 4,
      },
      {
        date: counselingDate,
        startTime: "09:30",
        endTime: "10:30",
        service: "counseling",
        capacity: 1,
      },
    ],
  );

  const newHandler = findRouteHandler(sessionsRouter, "get", "/sessions/new");
  const pageRes = await invokeRoute(
    newHandler,
    makeRequest({ query: { date: monday, service: "matwork" } }),
  );
  const html = await ejs.renderFile(
    path.join(__dirname, "../views/sessions/new.ejs"),
    {
      ...pageRes.rendered.locals,
      user: { id: 1, username: "admin", role: "admin" },
      canSeeMoney: true,
      canManageReceiptsPdf: true,
      duePaymentsCount: 0,
      flashSuccess: [],
      flashError: [],
      asset: (value) => value,
    },
    { views: [path.join(__dirname, "../views")] },
  );
  assert.match(html, /Impostazioni automatiche/);
  assert.match(html, /60 minuti · 9/);
  assert.match(html, /Personalizza durata o posti/);
  assert.match(html, /name="customizeDetails"/);
});

test("il planner salva più fasce e il calendario le tratta come normali attività", async () => {
  const monday = futureMonday();
  const createHandler = findRouteHandler(
    sessionsRouter,
    "post",
    "/calendar/course-presets",
  );
  assert.ok(createHandler, "route creazione corsi predefiniti non trovata");

  const createReq = makeRequest({
    body: {
      rows: [
        {
          service: "matwork",
          dayOfWeek: ["1", "3"],
          startTime: "07:30",
          instructor: "diana",
          customizeDetails: "0",
          activeFrom: monday,
          activeTo: dayjs(monday).add(30, "day").format("YYYY-MM-DD"),
          isActive: "1",
          notes: "Matwork mattino",
        },
        {
          service: "reformer",
          dayOfWeek: ["2", "4"],
          startTime: "18:00",
          instructor: "aurora",
          customizeDetails: "0",
          activeFrom: monday,
          activeTo: dayjs(monday).add(30, "day").format("YYYY-MM-DD"),
          isActive: "1",
          notes: "Reformer sera",
        },
        {
          service: "matwork",
          dayOfWeek: "5",
          startTime: "12:00",
          instructor: "aurora",
          customizeDetails: ["0", "1"],
          durationMinutes: "90",
          capacity: "6",
          activeFrom: monday,
          activeTo: dayjs(monday).add(30, "day").format("YYYY-MM-DD"),
          isActive: "1",
          notes: "Matwork speciale",
        },
      ],
    },
  });
  const createRes = await invokeRoute(createHandler, createReq);
  assert.equal(createRes.redirectedTo, "/calendar/course-presets");
  assert.match(createReq._flashes[0].message, /5 corsi predefiniti aggiunti/);

  const rowsAfterCreate = await store.exec(
    "SELECT * FROM calendar_course_presets ORDER BY dayOfWeek ASC",
  );
  assert.equal(rowsAfterCreate.rows.length, 5);
  assert.deepEqual(
    rowsAfterCreate.rows.map((row) => [
      Number(row.dayOfWeek),
      row.service,
      row.startTime,
      row.endTime,
      Number(row.capacity),
    ]),
    [
      [1, "matwork", "07:30", "08:30", 9],
      [2, "reformer", "18:00", "19:00", 2],
      [3, "matwork", "07:30", "08:30", 9],
      [4, "reformer", "18:00", "19:00", 2],
      [5, "matwork", "12:00", "13:30", 6],
    ],
  );

  const firstPresetId = Number(rowsAfterCreate.rows[0].id);
  const updateHandler = findRouteHandler(
    sessionsRouter,
    "put",
    "/calendar/course-presets/:id",
  );
  const updateRes = await invokeRoute(
    updateHandler,
    makeRequest({
      params: { id: String(firstPresetId) },
      body: {
        service: "matwork",
        dayOfWeek: "1",
        startTime: "07:30",
        instructor: "aurora",
        customizeDetails: ["0", "1"],
        durationMinutes: "75",
        capacity: "8",
        activeFrom: monday,
        activeTo: dayjs(monday).add(30, "day").format("YYYY-MM-DD"),
        isActive: ["0", "1"],
        notes: "Corso aggiornato",
      },
    }),
  );
  assert.equal(updateRes.redirectedTo, "/calendar/course-presets");
  const updated = await store.exec(
    "SELECT endTime, capacity, instructor, notes FROM calendar_course_presets WHERE id = ?",
    [firstPresetId],
  );
  assert.equal(updated.rows[0].endTime, "08:45");
  assert.equal(Number(updated.rows[0].capacity), 8);
  assert.equal(updated.rows[0].instructor, "aurora");
  assert.equal(updated.rows[0].notes, "Corso aggiornato");

  const getHandler = findRouteHandler(
    sessionsRouter,
    "get",
    "/calendar/course-presets",
  );
  const pageRes = await invokeRoute(getHandler, makeRequest());
  assert.equal(pageRes.rendered.locals.presets.length, 5);
  const pageHtml = await ejs.renderFile(
    path.join(__dirname, "../views/sessions/course-presets.ejs"),
    {
      ...pageRes.rendered.locals,
      user: { id: 1, username: "admin", role: "admin" },
      canSeeMoney: true,
      canManageReceiptsPdf: true,
      duePaymentsCount: 0,
      flashSuccess: [],
      flashError: [],
      asset: (value) => value,
    },
    { views: [path.join(__dirname, "../views")] },
  );
  assert.match(pageHtml, /Crea la programmazione in blocco/);
  assert.match(pageHtml, /Aggiungi un’altra fascia/);
  assert.match(pageHtml, /Salva tutta la programmazione/);
  assert.match(pageHtml, /Personalizza durata o posti/);
  assert.match(pageHtml, /60 minuti · 9 partecipanti/);
  assert.match(pageHtml, /Corso aggiornato/);
  assert.match(pageHtml, /Programmazione attuale/);
  assert.match(pageHtml, /class="course-preset-week-overview"/);
  assert.equal(
    (pageHtml.match(/class="course-preset-day-group"/g) || []).length,
    5,
  );
  assert.match(
    pageHtml,
    /id="configured-day-1"[\s\S]*?Lunedì[\s\S]*?07:30[\s\S]*?fino alle 08:45/,
  );
  assert.match(
    pageHtml,
    /id="configured-day-5"[\s\S]*?Venerdì[\s\S]*?12:00[\s\S]*?fino alle 13:30/,
  );
  assert.doesNotMatch(pageHtml, /class="course-preset-cards"/);

  const receiptPayload = Buffer.from("allegato-da-preservare").toString(
    "base64",
  );
  const receiptId = await store.insertReceipt({
    clientId: 901,
    filename: "prova-calendario.png",
    mimeType: "image/png",
    fileBase64: receiptPayload,
    note: "Verifica integrità calendario",
    createdAt: new Date().toISOString(),
  });

  const calendarHandler = findRouteHandler(sessionsRouter, "get", "/calendar");
  const weekRes = await invokeRoute(calendarHandler, {
    query: { date: monday, view: "week" },
    session: { user: { id: 1, role: "admin" } },
  });
  const recurringWeekSessions = weekRes.rendered.locals.days
    .flatMap((day) => day.sessions)
    .filter((session) => Number(session.coursePresetId) > 0);
  assert.equal(recurringWeekSessions.length, 5);
  assert.deepEqual(
    recurringWeekSessions.map((session) => Number(session.capacity)),
    [8, 2, 9, 2, 6],
  );

  const generatedAfterFirstView = await store.exec(
    "SELECT COUNT(*) AS total FROM sessions WHERE coursePresetId IS NOT NULL",
  );
  await invokeRoute(calendarHandler, {
    query: { date: monday, view: "week" },
    session: { user: { id: 1, role: "admin" } },
  });
  const generatedAfterSecondView = await store.exec(
    "SELECT COUNT(*) AS total FROM sessions WHERE coursePresetId IS NOT NULL",
  );
  assert.equal(
    Number(generatedAfterSecondView.rows[0].total),
    Number(generatedAfterFirstView.rows[0].total),
  );

  const monthRes = await invokeRoute(calendarHandler, {
    query: { date: monday, view: "month" },
    session: { user: { id: 1, role: "admin" } },
  });
  const recurringMonthSessions = monthRes.rendered.locals.monthDays
    .flatMap((day) => day.sessions)
    .filter((session) => Number(session.coursePresetId) > 0);
  // A future Monday can be the 28th: that month then contains only part of
  // the first week. Check those actual occurrences instead of assuming five.
  const firstWeekInMonth = recurringWeekSessions.filter((session) =>
    String(session.date).startsWith(dayjs(monday).format("YYYY-MM")),
  );
  assert.ok(firstWeekInMonth.length > 0);
  const monthSessionIds = new Set(recurringMonthSessions.map((session) => Number(session.id)));
  assert.ok(firstWeekInMonth.every((session) => monthSessionIds.has(Number(session.id))));
  assert.ok(
    recurringMonthSessions.every((session) =>
      Number.isInteger(Number(session.id)),
    ),
  );
  const receiptAfterCalendarGeneration = await store.getReceiptFile(receiptId);
  assert.equal(receiptAfterCalendarGeneration.fileBase64, receiptPayload);

  const calendarHtml = await ejs.renderFile(
    path.join(__dirname, "../views/sessions/calendar.ejs"),
    {
      ...weekRes.rendered.locals,
      user: { id: 1, username: "admin", role: "admin" },
      canSeeMoney: true,
      canManageReceiptsPdf: true,
      duePaymentsCount: 0,
      flashSuccess: [],
      flashError: [],
      asset: (value) => value,
    },
    { views: [path.join(__dirname, "../views")] },
  );
  assert.match(calendarHtml, /Insegnanti, iscritti e posti disponibili per ogni lezione dello studio/);
  assert.match(calendarHtml, /programmazione valida è già inclusa/);
  assert.doesNotMatch(calendarHtml, /Aggiungi alla settimana/);
  for (const session of recurringWeekSessions) {
    assert.match(calendarHtml, new RegExp(`/sessions/${session.id}`));
  }
});

test("eliminare una singola ricorrenza non la fa ricomparire", async () => {
  const monday = futureMonday();
  const calendarHandler = findRouteHandler(sessionsRouter, "get", "/calendar");
  const before = await invokeRoute(calendarHandler, {
    query: { date: monday, view: "week" },
    session: { user: { id: 1, role: "admin" } },
  });
  const occurrence = before.rendered.locals.days
    .flatMap((day) => day.sessions)
    .find((session) => Number(session.coursePresetId) > 0);
  assert.ok(occurrence, "nessuna ricorrenza disponibile da eliminare");

  const deleteHandler = findRouteHandler(
    sessionsRouter,
    "delete",
    "/sessions/:id",
  );
  const deleteRes = await invokeRoute(
    deleteHandler,
    makeRequest({ params: { id: String(occurrence.id) } }),
  );
  assert.match(deleteRes.redirectedTo, /^\/calendar\?date=/);

  const after = await invokeRoute(calendarHandler, {
    query: { date: monday, view: "week" },
    session: { user: { id: 1, role: "admin" } },
  });
  assert.equal(
    after.rendered.locals.days
      .flatMap((day) => day.sessions)
      .some((session) => Number(session.id) === Number(occurrence.id)),
    false,
  );
  const exclusion = await store.exec(
    `SELECT COUNT(*) AS total
     FROM calendar_course_exclusions
     WHERE coursePresetId = ? AND date = ?`,
    [Number(occurrence.coursePresetId), occurrence.date],
  );
  assert.equal(Number(exclusion.rows[0].total), 1);
});
