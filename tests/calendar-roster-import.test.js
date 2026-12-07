const assert = require("node:assert/strict");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const calendarRosterStore = require("../src/calendarRosterStore");
const { CalendarRosterError, parseCalendarRosterPlan } = require("../src/calendarRosterImport");

function memoryDb() {
  const sqlite = new DatabaseSync(":memory:");
  const execute = (statement) => {
    const { sql, args = [] } = typeof statement === "string" ? { sql: statement } : statement;
    const prepared = sqlite.prepare(sql);
    if (/^\s*SELECT\b/i.test(sql)) return { rows: prepared.all(...args).map((row) => ({ ...row })) };
    return { rowsAffected: Number(prepared.run(...args).changes) };
  };
  const batch = (statements) => statements.map(execute);
  const client = {
    execute,
    batch,
    transaction() {
      sqlite.exec("BEGIN IMMEDIATE");
      return {
        execute, batch,
        rollback: () => sqlite.exec("ROLLBACK"),
        commit: () => sqlite.exec("COMMIT"),
        close: () => { if (sqlite.isTransaction) sqlite.exec("ROLLBACK"); },
      };
    },
  };
  sqlite.exec(`
    CREATE TABLE sessions(id INTEGER PRIMARY KEY, date TEXT, startTime TEXT, endTime TEXT,
      service TEXT, instructor TEXT, capacity INTEGER, notes TEXT, googleEventId TEXT, coursePresetId INTEGER,
      googleCalendarId TEXT, googleUpdatedAt TEXT, createdAt TEXT);
    CREATE TABLE calendar_roster_archive(id TEXT PRIMARY KEY, fromDate TEXT, throughDate TEXT, archivedAt TEXT, sessionsJson TEXT);
    CREATE TABLE calendar_course_presets(id INTEGER PRIMARY KEY, isActive INTEGER, updatedAt TEXT);
    CREATE TABLE clients(id INTEGER PRIMARY KEY, instructor TEXT, packageRemaining INTEGER, updatedAt TEXT);
    CREATE TABLE enrollments(id INTEGER PRIMARY KEY, sessionId INTEGER, clientId INTEGER,
      status TEXT, packageUsed INTEGER, needsCredit INTEGER, createdAt TEXT, updatedAt TEXT);
    CREATE TABLE meta_nextids(key TEXT PRIMARY KEY, nextId INTEGER);
    INSERT INTO clients(id, instructor, packageRemaining) VALUES(7, 'aurora', 5), (8, 'livia', 3), (9, 'aurora', 0);
    INSERT INTO calendar_course_presets VALUES(1, 1, 'x'), (2, 0, 'x');
    INSERT INTO sessions(id, date, startTime, endTime, service, instructor, capacity, notes, googleEventId, coursePresetId) VALUES
      (1, '2026-11-18', '10:00', '11:00', 'matwork', 'aurora', 2, 'Google: Reformer', 'one', 1),
      (2, '2026-11-18', '11:00', '12:00', 'reformer', 'aurora', 2, 'Google: FormazioneDemo', 'two', NULL),
      (3, '2026-11-18', '12:00', '13:00', 'matwork', 'aurora', 9, 'Google: Mat', 'three', NULL),
      (4, '2026-12-30', '12:00', '13:00', 'matwork', 'livia', 9, 'Fuori periodo', NULL, NULL);
    INSERT INTO meta_nextids VALUES('enrollments', 80), ('sessions', 5);
    INSERT INTO enrollments VALUES
      (1, 1, 7, 'booked', 0, 0, 'keep', 'keep'),
      (2, 3, 9, 'booked', 0, 0, 'keep', 'keep'),
      (3, 3, 7, 'attended', 1, 0, 'keep', 'keep');
  `);
  return { sqlite, client };
}

function buildPlan(baseline, overrides = {}) {
  const expected = (id) => {
    const { id: _id, coursePresetId, ...rest } = baseline.sessions.find((s) => s.id === id);
    return rest;
  };
  return {
    version: 2,
    title: "Prova",
    window: { from: "2026-11-01", through: "2026-11-30" },
    expectedSessionIds: [1, 2, 3],
    sessions: [
      // Reformer di Diana: tipo, insegnante e nota corretti; Ludovica (8) si aggiunge.
      { id: 1, expected: expected(1), set: { service: "reformer", instructor: "diana", notes: "" }, addClientIds: [8], removeClientIds: [] },
      // Matwork: il cliente 9 non è più nelle note di Google.
      { id: 3, expected: expected(3), set: { notes: "" }, addClientIds: [], removeClientIds: [9] },
    ],
    create: [
      { googleEventId: "new-one", date: "2026-11-24", startTime: "10:00", endTime: "11:00", service: "reformer",
        instructor: "diana", capacity: 2, notes: "", clientIds: [7] },
    ],
    remove: [{ id: 2, expected: expected(2), reason: "non-lezione: FormazioneDemo" }],
    clients: [{ id: 8, expected: { instructor: "livia" }, set: { instructor: "diana" } }],
    presets: { deactivateAll: true },
    ...overrides,
  };
}

test("il piano di allineamento è atomico, ripetibile e conserva presenze e crediti", async () => {
  const { sqlite, client } = memoryDb();
  try {
    const store = calendarRosterStore({ getClient: () => client, ensureDb: async () => {} });
    const baseline = await store.readCalendarRoster();
    const plan = parseCalendarRosterPlan(Buffer.from(JSON.stringify(buildPlan(baseline))));

    // Un conflitto (cliente inesistente) non deve scrivere nulla.
    const broken = buildPlan(baseline);
    broken.sessions[0].addClientIds = [999];
    const conflict = await store.applyCalendarRoster(parseCalendarRosterPlan(Buffer.from(JSON.stringify(broken))));
    assert.equal(conflict.conflicts.length, 1);
    assert.deepEqual(await store.readCalendarRoster(), baseline);

    // Un'iscrizione con presenza registrata non si può togliere.
    const attended = buildPlan(baseline);
    attended.sessions[1].removeClientIds = [7];
    const blocked = await store.applyCalendarRoster(parseCalendarRosterPlan(Buffer.from(JSON.stringify(attended))));
    assert.match(blocked.conflicts[0].reason, /presenze o crediti/);
    assert.deepEqual(await store.readCalendarRoster(), baseline);

    // Il periodo è cambiato (una lezione in più): niente da fare.
    const stale = await store.applyCalendarRoster({ ...plan, expectedSessionIds: [1, 3] });
    assert.match(stale.conflicts[0].reason, /cambiate/);

    const applied = await store.applyCalendarRoster(plan);
    assert.deepEqual(applied.conflicts, []);
    assert.equal(applied.counts.lessonsUpdated, 2);
    assert.equal(applied.counts.instructorChanged, 1);
    assert.equal(applied.counts.lessonsCreated, 1);
    assert.equal(applied.counts.lessonsRemoved, 1);
    assert.equal(applied.counts.enrollmentsAdded, 2);
    assert.equal(applied.counts.enrollmentsRemoved, 1);
    assert.equal(applied.counts.clientsUpdated, 1);
    assert.equal(applied.counts.presetsDeactivated, 1);
    assert.equal(applied.counts.lessonsAfter, 3);

    const after = await store.readCalendarRoster();
    const byId = new Map(after.sessions.map((s) => [s.id, s]));
    assert.deepEqual(
      { service: byId.get(1).service, instructor: byId.get(1).instructor, notes: byId.get(1).notes, coursePresetId: byId.get(1).coursePresetId },
      { service: "reformer", instructor: "diana", notes: "", coursePresetId: null },
    );
    assert.equal(byId.has(2), false);
    assert.equal(byId.get(3).notes, "");
    assert.equal(byId.get(4).notes, "Fuori periodo");
    const created = after.sessions.find((s) => s.googleEventId === "new-one");
    assert.equal(created.id, 5);
    assert.equal(created.instructor, "diana");

    const rows = (sql) => client.execute(sql).rows;
    assert.deepEqual(rows("SELECT sessionId, clientId, status FROM enrollments ORDER BY sessionId, clientId"), [
      { sessionId: 1, clientId: 7, status: "booked" },
      { sessionId: 1, clientId: 8, status: "booked" },
      { sessionId: 3, clientId: 7, status: "attended" },
      { sessionId: 5, clientId: 7, status: "booked" },
    ]);
    assert.equal(rows("SELECT packageRemaining FROM clients WHERE id = 7")[0].packageRemaining, 5);
    assert.equal(rows("SELECT instructor FROM clients WHERE id = 8")[0].instructor, "diana");
    assert.deepEqual(rows("SELECT id, isActive FROM calendar_course_presets ORDER BY id"), [
      { id: 1, isActive: 0 }, { id: 2, isActive: 0 },
    ]);
    assert.equal(rows("SELECT nextId FROM meta_nextids WHERE key = 'sessions'")[0].nextId, 6);
    assert.equal(rows("SELECT nextId FROM meta_nextids WHERE key = 'enrollments'")[0].nextId, 82);

    // Ripetere lo stesso piano dopo l'applicazione viene rifiutato: il calendario è cambiato.
    const repeated = await store.applyCalendarRoster(plan);
    assert.ok(repeated.conflicts.length > 0);
    assert.deepEqual(await store.readCalendarRoster(), after);

    // Le voci tolte sono archiviate e si possono ripristinare.
    const [archive] = await store.listCalendarRosterArchive();
    assert.equal(archive.lessonCount, 1);
    assert.equal(await store.restoreCalendarRosterArchive(archive.id), 1);
    const restored = (await store.readCalendarRoster()).sessions.find((s) => s.id === 2);
    assert.equal(restored.notes, "Google: FormazioneDemo");
  } finally {
    sqlite.close();
  }
});

test("il piano rifiuta valori non validi", () => {
  const base = {
    version: 2, window: { from: "2026-11-01", through: "2026-11-30" }, expectedSessionIds: [1],
    sessions: [], create: [], remove: [], clients: [],
  };
  const parse = (plan) => parseCalendarRosterPlan(Buffer.from(JSON.stringify(plan)));
  assert.doesNotThrow(() => parse(base));
  assert.throws(() => parse({ ...base, version: 1 }), CalendarRosterError);
  assert.throws(() => parse({ ...base, create: [{ googleEventId: "x", date: "2026-11-02", startTime: "10:00", endTime: "11:00",
    service: "matwork", instructor: "livia", capacity: 9, notes: "", clientIds: [] }] }), /da creare/);
  assert.throws(() => parse({ ...base, create: [{ googleEventId: "x", date: "2027-01-02", startTime: "10:00", endTime: "11:00",
    service: "matwork", instructor: "iris", capacity: 9, notes: "", clientIds: [] }] }), /da creare/);
  const expected = { date: "2026-11-02", startTime: "10:00", endTime: "11:00", service: "matwork", instructor: "aurora",
    capacity: 9, notes: "", googleEventId: "a" };
  assert.throws(() => parse({ ...base, sessions: [{ id: 1, expected, set: { capacity: 0 }, addClientIds: [], removeClientIds: [] }] }), /aggiornare/);
  assert.throws(() => parse({ ...base, sessions: [
    { id: 1, expected, set: {}, addClientIds: [], removeClientIds: [] },
    { id: 1, expected, set: {}, addClientIds: [], removeClientIds: [] },
  ] }), /più volte/);
});
