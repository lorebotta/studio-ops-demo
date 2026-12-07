const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-dashboard-insights-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "dashboard-insights-test-secret";
process.env.ADMIN_USERNAME = "admin_dashboard_insights";
process.env.STAFF_USERNAME = "staff_dashboard_insights";
process.env.ADMIN_PASSWORD = "dashboard-insights-admin-pass";
process.env.STAFF_PASSWORD = "dashboard-insights-staff-pass";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

try {
  delete require.cache[require.resolve("../src/store")];
} catch (_) {}

const store = require("../src/store");

async function createClient(fullName) {
  const now = new Date().toISOString();
  return store.insertClient({
    fullName,
    phone: "",
    email: "",
    status: "active",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "",
    statusReason: null,
    statusChangedAt: null,
    statusChangedByUserId: null,
    statusChangedByUsername: null,
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });
}

async function addPayment(clientId, date, amountCents) {
  return store.insertPayment({
    clientId,
    date,
    amountCents,
    method: "card",
    service: "matwork",
    instructor: "aurora",
    notes: `dashboard-insights-${date}-${amountCents}`,
    createdAt: new Date().toISOString(),
  });
}

test.after(async () => {
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("dashboard studio insights aggrega ricavi annuali, top clienti e continuita", async () => {
  await store.ensureDb();

  const adaId = await createClient("Ada Costante");
  const brunoId = await createClient("Bruno Alto Valore");
  const carlaId = await createClient("Carla Spot");

  await addPayment(adaId, "2026-01-05", 7000);
  await addPayment(adaId, "2026-02-05", 7000);
  await addPayment(adaId, "2026-03-05", 7000);
  await addPayment(adaId, "2026-04-05", 7000);
  await addPayment(brunoId, "2026-01-10", 12000);
  await addPayment(brunoId, "2026-03-10", 12000);
  await addPayment(carlaId, "2026-02-12", 9000);
  await addPayment(null, "2026-04-20", 50000);
  await addPayment(adaId, "2025-12-20", 99000);

  const insights = await store.getDashboardStudioInsights("2026-05-01");

  assert.equal(insights.year, 2026);
  assert.equal(insights.monthsElapsed, 5);
  assert.equal(insights.totalYearCents, 111000);
  assert.equal(insights.averageMonthlyCents, 22200);
  assert.equal(insights.bestMonth.month, "2026-04");
  assert.equal(
    insights.months.find((m) => m.month === "2026-04").cents,
    57000,
  );

  assert.equal(insights.topPayers[0].fullName, "Ada Costante");
  assert.equal(insights.topPayers[0].totalCents, 28000);
  assert.equal(
    insights.topPayers.some((row) => row.fullName === "Cliente senza scheda"),
    false,
  );

  assert.equal(insights.consistentClients[0].fullName, "Ada Costante");
  assert.equal(insights.consistentClients[0].activeMonths, 4);
  assert.deepEqual(insights.consistentClients[0].monthsPaid, [
    "2026-01",
    "2026-02",
    "2026-03",
    "2026-04",
  ]);
});
