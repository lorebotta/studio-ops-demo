const assert = require("node:assert/strict");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const {
  InstructorRealignmentError,
  parseInstructorRealignmentPlan,
  reviewInstructorRealignment,
  instructorRealignmentStore,
} = require("../src/instructorRealignment");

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
        execute,
        batch,
        rollback: () => sqlite.exec("ROLLBACK"),
        commit: () => sqlite.exec("COMMIT"),
        close: () => { if (sqlite.isTransaction) sqlite.exec("ROLLBACK"); },
      };
    },
  };
  sqlite.exec(`
    CREATE TABLE clients(id INTEGER PRIMARY KEY, fullName TEXT, status TEXT, service TEXT, instructor TEXT, updatedAt TEXT);
    CREATE TABLE payments(id INTEGER PRIMARY KEY, clientId INTEGER, date TEXT, amountCents INTEGER, method TEXT,
      service TEXT, instructor TEXT, notes TEXT, priceItemKey TEXT, priceItemLabel TEXT, createdAt TEXT);
    CREATE TABLE payment_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, paymentId INTEGER NOT NULL, userId INTEGER,
      username TEXT, action TEXT NOT NULL, changesSummary TEXT, oldData TEXT, newData TEXT, createdAt TEXT NOT NULL);
    INSERT INTO clients VALUES
      (1, 'Tania', 'active', 'reformer', 'livia', 'old'),
      (2, 'Stella', 'active', 'prepost', 'aurora', 'old'),
      (3, 'Valeria', 'suspended', 'reformer', 'livia', 'old');
    INSERT INTO payments VALUES
      (10, 1, '2026-10-01', 24000, 'transfer', 'reformer', 'livia', 'nota', 'abb_reformer_2', 'Reformer 2 a settimana', 'x'),
      (11, 2, '2026-10-19', 6000, 'cash', 'prepost', 'aurora', '', 'abb_prepost_1', 'Pre/Post Parto 1 a settimana', 'x'),
      (12, 1, '2026-06-01', 24000, 'cash', 'reformer', 'livia', '', 'abb_reformer_2', 'Reformer 2 a settimana', 'x'),
      (13, 1, '2026-09-28', 7000, 'cash', 'matwork', 'livia', '', 'abb_matwork_2', 'Matwork 2 a settimana', 'x');
  `);
  return { sqlite, client };
}

function storeFor(client) {
  return instructorRealignmentStore({ getClient: () => client, ensureDb: async () => {} });
}

const basePlan = () => ({
  version: 1,
  title: "Da agosto 2026",
  payments: [
    { id: 10, from: { service: "reformer", instructor: "livia" }, to: { service: "reformer", instructor: "diana" }, reason: "lezioni 2026-10" },
    { id: 11, from: { service: "prepost", instructor: "aurora" }, to: { service: "prepost", instructor: "iris" } },
    { id: 13, from: { service: "matwork", instructor: "livia" }, to: { service: "reformer", instructor: "diana" } },
  ],
  clients: [
    { id: 1, from: { service: "reformer", instructor: "livia" }, to: { service: "reformer", instructor: "diana" } },
    { id: 2, from: { service: "prepost", instructor: "aurora" }, to: { service: "prepost", instructor: "iris" } },
  ],
});

test("il piano rifiuta insegnanti non più allo studio e counseling non di Aurora", () => {
  const plan = basePlan();
  plan.payments[0].to.instructor = "livia";
  assert.throws(() => parseInstructorRealignmentPlan(JSON.stringify(plan)), /non insegna più/);
  const counseling = basePlan();
  counseling.payments[0].to = { service: "counseling", instructor: "iris" };
  assert.throws(() => parseInstructorRealignmentPlan(counseling), /counseling/);
  const dup = basePlan();
  dup.payments.push(dup.payments[0]);
  assert.throws(() => parseInstructorRealignmentPlan(dup), InstructorRealignmentError);
  assert.throws(() => parseInstructorRealignmentPlan("{"), /JSON/);
  assert.throws(() => parseInstructorRealignmentPlan({ version: 1 }), /non contiene/);
});

test("anteprima: conta i cambi e riassume gli incassi spostati", async () => {
  const { client } = memoryDb();
  const store = storeFor(client);
  const review = reviewInstructorRealignment(parseInstructorRealignmentPlan(basePlan()), await store.readInstructorRealignmentSnapshot());
  assert.equal(review.conflicts.length, 0);
  assert.equal(review.counts.paymentsUpdated, 3);
  assert.equal(review.counts.paymentsService, 1);
  assert.equal(review.counts.clientsUpdated, 2);
  assert.deepEqual(review.moves.map((m) => [m.from, m.to, m.count, m.amountCents]), [
    ["livia", "diana", 2, 31000],
    ["aurora", "iris", 1, 6000],
  ]);
  assert.equal(review.changes.payments[0].clientName, "Tania");
});

test("applica tutto insieme, lascia intatti importi e storico, scrive l'audit", async () => {
  const { client, sqlite } = memoryDb();
  const store = storeFor(client);
  const review = await store.applyInstructorRealignment(parseInstructorRealignmentPlan(basePlan()), {
    user: { id: 1, username: "admin" },
    now: new Date("2026-11-19T10:00:00Z"),
  });
  assert.equal(review.conflicts.length, 0);
  const payments = sqlite.prepare("SELECT id, service, instructor, amountCents, date, notes, priceItemKey FROM payments ORDER BY id").all();
  assert.deepEqual(payments.map((p) => [p.id, p.service, p.instructor, p.amountCents]), [
    [10, "reformer", "diana", 24000],
    [11, "prepost", "iris", 6000],
    [12, "reformer", "livia", 24000],
    [13, "reformer", "diana", 7000],
  ]);
  assert.equal(payments[0].notes, "nota");
  assert.equal(payments[0].priceItemKey, "abb_reformer_2");
  const clients = sqlite.prepare("SELECT id, instructor, updatedAt FROM clients ORDER BY id").all();
  assert.deepEqual(clients.map((c) => [c.id, c.instructor, c.updatedAt]), [
    [1, "diana", "2026-11-19T10:00:00.000Z"],
    [2, "iris", "2026-11-19T10:00:00.000Z"],
    [3, "livia", "old"],
  ]);
  const audit = sqlite.prepare("SELECT paymentId, username, changesSummary FROM payment_audit ORDER BY paymentId").all();
  assert.equal(audit.length, 3);
  assert.match(audit[0].changesSummary, /Livia -> Diana.*lezioni 2026-10/);
  assert.match(audit[2].changesSummary, /servizio Pilates Matwork -> Pilates Reformer/);

  // Riapplicare lo stesso piano non è più possibile: i valori "from" non tornano.
  const again = await store.applyInstructorRealignment(parseInstructorRealignmentPlan(basePlan()));
  assert.equal(again.conflicts.length, 5);
});

test("se un record è cambiato non applica nulla", async () => {
  const { client, sqlite } = memoryDb();
  sqlite.exec("UPDATE payments SET instructor = 'aurora' WHERE id = 11");
  sqlite.exec("DELETE FROM clients WHERE id = 2");
  const review = await storeFor(client).applyInstructorRealignment(parseInstructorRealignmentPlan(basePlan()));
  assert.equal(review.conflicts.length, 1);
  assert.match(review.conflicts[0].reason, /Cliente 2 non esiste/);
  assert.equal(sqlite.prepare("SELECT instructor FROM payments WHERE id = 10").get().instructor, "livia");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM payment_audit").get().n, 0);
});
