const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-bank-transfer-dedup-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");
const originalGroqApiKey = process.env.GROQ_API_KEY;

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "bank-transfer-dedup-secret";
process.env.ADMIN_USERNAME = "admin_bt_dedup";
process.env.STAFF_USERNAME = "staff_bt_dedup";
process.env.ADMIN_PASSWORD = "admin-dedup-password";
process.env.STAFF_PASSWORD = "staff-dedup-password";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
delete process.env.GROQ_API_KEY;

for (const mod of [
  "../src/store",
  "../src/auth",
  "../src/bankTransferService",
  "../src/bankTransferDuplicateCleanup",
]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");
const {
  processReceiptAutomation,
  markReceiptVerified,
} = require("../src/bankTransferService");
const {
  listDuplicateBankTransferGroups,
  applyDuplicateBankTransferCleanup,
} = require("../src/bankTransferDuplicateCleanup");

let clientId = null;

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();

  const marker = crypto.randomBytes(8).toString("hex");
  clientId = await store.insertClient({
    fullName: `Cliente Dedup ${marker}`,
    phone: `333${marker.slice(0, 7)}`,
    email: `dedup-${marker}@example.test`,
    status: "expired",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-02-28",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
});

test.after(() => {
  if (originalGroqApiKey == null) delete process.env.GROQ_API_KEY;
  else process.env.GROQ_API_KEY = originalGroqApiKey;


  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("cleanup duplicati storici tiene il verificato, elimina il doppio e riallinea il cliente", async () => {
  const imageBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);

  const receipt1 = await store.insertReceipt({
    clientId: Number(clientId),
    filename: "storico-1.jpg",
    mimeType: "image/jpeg",
    fileBase64: imageBytes.toString("base64"),
    note: "storico 1",
    createdAt: "2026-03-07T10:00:00.000Z",
    competenceMonth: "2026-03",
  });
  await processReceiptAutomation({
    receiptId: Number(receipt1),
    actor: { userId: 1, username: "admin" },
    manualOverride: { amountCents: 5000, transferDate: "2026-03-06" },
    preferStoredManual: false,
  });
  await markReceiptVerified({
    receiptId: Number(receipt1),
    actor: { userId: 1, username: "admin" },
  });

  const receipt2 = await store.insertReceipt({
    clientId: Number(clientId),
    filename: "storico-2.jpg",
    mimeType: "image/jpeg",
    fileBase64: imageBytes.toString("base64"),
    note: "storico 2",
    createdAt: "2026-03-08T10:00:00.000Z",
    competenceMonth: "2026-03",
  });
  await processReceiptAutomation({
    receiptId: Number(receipt2),
    actor: { userId: 1, username: "admin" },
    manualOverride: { amountCents: 5000, transferDate: "2026-03-06" },
    preferStoredManual: false,
  });

  const receiptRows = (
    await store.exec(
      `SELECT id, linkedPaymentId, reviewStatus
       FROM payment_receipts
       WHERE clientId = ?
       ORDER BY id ASC`,
      [Number(clientId)],
    )
  ).rows;
  assert.equal(receiptRows.length, 2);
  const duplicatePaymentId = Number(receiptRows[1].linkedPaymentId || 0);
  assert.ok(duplicatePaymentId > 0);

  const quietanza = await store.createReceiptForPayment(duplicatePaymentId, {}, null);
  assert.equal(!!quietanza && !!quietanza.receipt, true);

  const beforeClient = await store.getFullClientById(Number(clientId));
  assert.equal(String(beforeClient.endDate || ""), "2026-05-05");

  const listed = await listDuplicateBankTransferGroups({ month: "2026-03" });
  assert.equal(listed.groups.length, 1);
  assert.equal(Number(listed.groups[0].keeper.id || 0), Number(receipt1));
  assert.equal(Number(listed.groups[0].duplicates[0].id || 0), Number(receipt2));
  assert.equal(listed.groups[0].safeToApply, true);

  const applied = await applyDuplicateBankTransferCleanup({
    month: "2026-03",
    dryRun: false,
  });
  assert.equal(applied.stats.groupsApplied, 1);
  assert.equal(applied.stats.duplicateReceiptsDeleted, 1);
  assert.equal(applied.stats.duplicatePaymentsDeleted, 1);
  assert.equal(applied.stats.duplicateQuietanzeDeleted, 1);
  assert.equal(applied.stats.duplicateRenewalsDeleted, 1);

  const afterReceipts = (
    await store.exec(
      "SELECT id, reviewStatus FROM payment_receipts WHERE clientId = ? ORDER BY id ASC",
      [Number(clientId)],
    )
  ).rows;
  assert.equal(afterReceipts.length, 1);
  assert.equal(Number(afterReceipts[0].id || 0), Number(receipt1));
  assert.equal(String(afterReceipts[0].reviewStatus || ""), "verified");

  const afterPayments = (
    await store.exec("SELECT id FROM payments WHERE clientId = ? ORDER BY id ASC", [Number(clientId)])
  ).rows;
  assert.equal(afterPayments.length, 1);

  const afterRenewals = (
    await store.exec("SELECT id FROM client_renewals WHERE clientId = ? ORDER BY id ASC", [Number(clientId)])
  ).rows;
  assert.equal(afterRenewals.length, 1);

  const afterQuietanze = (
    await store.exec("SELECT id FROM receipts WHERE payment_id = ?", [duplicatePaymentId])
  ).rows;
  assert.equal(afterQuietanze.length, 0);

  const afterClient = await store.getFullClientById(Number(clientId));
  assert.equal(String(afterClient.endDate || ""), "2026-04-05");
  assert.equal(String(afterClient.status || ""), "active");
});
