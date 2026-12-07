const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dayjs = require("dayjs");

function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-payment-exempt-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.PAYMENT_EXEMPT_CLIENT_IDS = "9001";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "payment-exempt-test-secret";
process.env.ADMIN_USERNAME = "admin_payment_exempt";
process.env.STAFF_USERNAME = "staff_payment_exempt";
process.env.ADMIN_PASSWORD = "admin-payment-exempt-pass";
process.env.STAFF_PASSWORD = "staff-payment-exempt-pass";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

for (const mod of [
  "../src/store",
  "../src/auth",
  "../src/paymentExemptions",
  "../src/duePaymentsService",
  "../src/bankTransferService",
]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");
const { getDuePaymentsBoard } = require("../src/duePaymentsService");
const { getBankTransferBoard } = require("../src/bankTransferService");

async function createClientWithId(id, fullName) {
  const now = new Date().toISOString();
  await store.exec(
    `INSERT INTO clients(
      id, fullName, phone, email, status, trialType, service, instructor, planKind,
      startDate, endDate, packageTotal, packageRemaining, weeklyFrequency, notes,
      lastContactedAt, snoozedUntil, nextFollowupDate, uploadToken, createdAt, updatedAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(id),
      String(fullName || "Cliente Test"),
      "",
      "",
      "active",
      "none",
      "matwork",
      "aurora",
      "monthly",
      "2026-01-01",
      "2026-12-31",
      0,
      0,
      1,
      "",
      null,
      null,
      "",
      null,
      now,
      now,
    ],
  );
  return Number(id);
}

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();
});

test.after(() => {
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("clienti esenti pagamento non compaiono in Da incassare e Bonifici", async () => {
  const exemptClientId = await createClientWithId(9001, "Cliente Esente");
  const regularClientId = await createClientWithId(777, "Cliente Regolare");
  const month = dayjs().format("YYYY-MM");
  const previousMonth = dayjs().subtract(1, "month").format("YYYY-MM");

  assert.equal(Number(exemptClientId), 9001);
  assert.equal(Number(regularClientId), 777);

  for (const clientId of [exemptClientId, regularClientId]) {
    await store.insertPayment({
      clientId: Number(clientId),
      date: `${previousMonth}-05`,
      amountCents: 6000,
      method: "cash",
      service: "matwork",
      instructor: "aurora",
      notes: "pagamento mese precedente",
      createdAt: new Date().toISOString(),
    });
  }

  const dueBoard = await getDuePaymentsBoard({
    month,
    showSnoozed: true,
    showRecent: true,
    sort: "name",
    dir: "asc",
  });
  assert.equal(Number(dueBoard.counters.dueTotal || 0), 1);
  assert.deepEqual(
    dueBoard.dueRows.map((row) => String(row.client.fullName || "")),
    ["Cliente Regolare"],
  );

  const transferBoard = await getBankTransferBoard({
    month,
    q: "",
    sort: "name_asc",
    boardStatus: "all",
  });
  assert.equal(Number(transferBoard.counters.totalExpected || 0), 1);
  assert.equal(Number(transferBoard.counters.missing || 0), 1);
  assert.deepEqual(
    transferBoard.rows.map((row) => String(row.client.fullName || "")),
    ["Cliente Regolare"],
  );
});
