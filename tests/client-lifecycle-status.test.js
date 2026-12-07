const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

function setupEnv(dbPath) {
  process.env.NODE_ENV = "test";
  process.env.REALTIME_MONITOR = "0";
  process.env.SESSION_SECRET = "client-lifecycle-test-secret";
  process.env.ADMIN_USERNAME = "admin_lifecycle";
  process.env.STAFF_USERNAME = "staff_lifecycle";
  process.env.ADMIN_PASSWORD = "admin-lifecycle-password";
  process.env.STAFF_PASSWORD = "staff-lifecycle-password";
  process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
}

test("autoExpireClientsSql riattiva clienti paganti del mese e sospende scaduti da 2+ mesi", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-client-lifecycle-"));
  const dbPath = path.join(tmpDir, "cmc.sqlite");
  setupEnv(dbPath);

  clearModule("../src/store");
  const store = require("../src/store");
  await store.ensureDb();

  const now = new Date().toISOString();
  const today = "2026-03-05";

  const paidSuspendedId = await store.insertClient({
    fullName: "Pagante sospeso",
    phone: "",
    email: "",
    status: "suspended",
    trialType: "pilates",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2025-01-01",
    endDate: "2025-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  await store.insertPayment({
    clientId: Number(paidSuspendedId),
    date: "2026-03-02",
    amountCents: 6500,
    method: "cash",
    service: "matwork",
    instructor: "aurora",
    notes: "rinnovo mese",
    createdAt: now,
  });

  const oldExpiredId = await store.insertClient({
    fullName: "Scaduto vecchio",
    phone: "",
    email: "",
    status: "expired",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2025-01-01",
    endDate: "2026-01-05",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const recentExpiredId = await store.insertClient({
    fullName: "Scaduto recente",
    phone: "",
    email: "",
    status: "expired",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2025-01-01",
    endDate: "2026-01-06",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  await store.autoExpireClientsSql(today);

  const paidSuspended = await store.getFullClientById(Number(paidSuspendedId));
  assert.equal(paidSuspended.status, "active");
  assert.equal(paidSuspended.trialType, "none");
  assert.equal(paidSuspended.endDate, "2026-03-31");

  const oldExpired = await store.getFullClientById(Number(oldExpiredId));
  assert.equal(oldExpired.status, "suspended");

  const recentExpired = await store.getFullClientById(Number(recentExpiredId));
  assert.equal(recentExpired.status, "expired");

  store.closeDb();
  removeTestDirectory(tmpDir);
});
