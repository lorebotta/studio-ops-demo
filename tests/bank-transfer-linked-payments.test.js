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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-bank-transfer-links-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "bank-transfer-links-test-secret";
process.env.ADMIN_USERNAME = "admin_bt_links";
process.env.STAFF_USERNAME = "staff_bt_links";
process.env.ADMIN_PASSWORD = "admin-links-password";
process.env.STAFF_PASSWORD = "staff-links-password";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

for (const mod of ["../src/store", "../src/auth", "../src/bankTransferService"]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");
const {
  getReceiptReviewData,
  createLinkedPaymentFromReview,
} = require("../src/bankTransferService");

async function createClient(fullName) {
  const marker = crypto.randomBytes(6).toString("hex");
  const now = new Date().toISOString();
  return store.insertClient({
    fullName: `${fullName} ${marker}`,
    phone: `333${marker.slice(0, 7)}`,
    email: `${fullName.toLowerCase().replace(/\s+/g, "-")}-${marker}@example.test`,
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
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });
}

async function createPayment(clientId, date, amountCents, notes) {
  return store.insertPayment({
    clientId: Number(clientId),
    date,
    amountCents: Number(amountCents),
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: String(notes || ""),
    createdAt: new Date().toISOString(),
  });
}

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();
});

test.after(() => {
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("revisione bonifico: supporta piu pagamenti collegati con principale modificabile", async () => {
  const clientA = await createClient("Cliente Link A");
  const clientB = await createClient("Cliente Link B");

  const receiptId = await store.insertReceipt({
    clientId: Number(clientA),
    filename: "bonifico-link-test.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("%PDF-1.4 test", "utf8").toString("base64"),
    note: "test link multipli",
    createdAt: "2026-03-07T10:00:00.000Z",
    competenceMonth: "2026-03",
  });

  const paymentA1 = await createPayment(clientA, "2026-03-07", 3000, "Lezione singola");
  const paymentA2 = await createPayment(clientA, "2026-03-07", 5000, "Abbonamento");
  const paymentB1 = await createPayment(clientB, "2026-03-07", 4000, "Pagamento amico");

  const patched = await store.updatePaymentReceiptFields(Number(receiptId), {
    linkedPaymentId: Number(paymentA1),
    reviewStatus: "verified",
  });
  assert.equal(patched, true);

  const linksInitial = await store.getReceiptLinkedPayments(Number(receiptId));
  assert.equal(linksInitial && Array.isArray(linksInitial.payments), true);
  assert.equal(linksInitial.payments.length, 1);
  assert.equal(Number(linksInitial.payments[0].id), Number(paymentA1));
  assert.equal(linksInitial.payments[0].isPrimary, true);

  const linkA2 = await store.linkPaymentToReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(paymentA2),
    actor: { userId: 1, username: "admin" },
  });
  assert.equal(linkA2 && linkA2.ok, true);
  assert.equal(linkA2.createdLink, true);
  assert.equal(linkA2.primaryAssigned, false);

  const linkB1 = await store.linkPaymentToReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(paymentB1),
    actor: { userId: 1, username: "admin" },
  });
  assert.equal(linkB1 && linkB1.ok, true);
  assert.equal(linkB1.createdLink, true);

  const duplicateLink = await store.linkPaymentToReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(paymentA2),
    actor: { userId: 1, username: "admin" },
  });
  assert.equal(duplicateLink && duplicateLink.ok, true);
  assert.equal(duplicateLink.createdLink, false);

  const makePrimary = await store.setPrimaryPaymentForReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(paymentB1),
    actor: { userId: 1, username: "admin" },
  });
  assert.equal(makePrimary && makePrimary.ok, true);
  assert.equal(makePrimary.changed, true);

  const cannotUnlinkPrimary = await store.unlinkPaymentFromReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(paymentB1),
  });
  assert.equal(cannotUnlinkPrimary && cannotUnlinkPrimary.ok, false);
  assert.equal(cannotUnlinkPrimary.error, "primary_link_cannot_unlink");

  const unlinkA2 = await store.unlinkPaymentFromReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(paymentA2),
  });
  assert.equal(unlinkA2 && unlinkA2.ok, true);
  assert.equal(unlinkA2.removed, true);

  const linksAfter = await store.getReceiptLinkedPayments(Number(receiptId));
  assert.equal(linksAfter && Array.isArray(linksAfter.payments), true);
  assert.equal(linksAfter.payments.length, 2);
  assert.equal(Number(linksAfter.payments[0].id), Number(paymentB1));
  assert.equal(linksAfter.payments[0].isPrimary, true);

  const ids = linksAfter.payments.map((p) => Number(p.id));
  assert.equal(ids.includes(Number(paymentA1)), true);
  assert.equal(ids.includes(Number(paymentA2)), false);

  const review = await getReceiptReviewData(Number(receiptId));
  assert.equal(!!review, true);
  assert.equal(Array.isArray(review.linkedPayments), true);
  assert.equal(review.linkedPayments.length, 2);
  assert.equal(Number(review.payment.id), Number(paymentB1));
});

test("revisione bonifico: crea e collega pagamento direttamente dal bonifico", async () => {
  const uploaderClientId = await createClient("Cliente Create Link Uploader");
  const beneficiaryClientId = await createClient("Cliente Create Link Beneficiary");
  const receiptId = await store.insertReceipt({
    clientId: Number(uploaderClientId),
    filename: "bonifico-create-link.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("%PDF-1.4 create-link", "utf8").toString("base64"),
    note: "creazione rapida",
    createdAt: "2026-03-09T09:30:00.000Z",
    competenceMonth: "2026-03",
  });

  const created = await createLinkedPaymentFromReview({
    receiptId: Number(receiptId),
    clientIdInput: Number(beneficiaryClientId),
    amountInput: "75,00",
    dateInput: "2026-03-09",
    notesInput: "Quota marzo",
    actor: { userId: 1, username: "admin" },
  });
  assert.equal(created && created.ok, true);
  assert.ok(Number(created.paymentId || 0) > 0);
  assert.equal(created.linked && created.linked.ok, true);
  assert.equal(created.linked.primaryAssigned, true);

  const payment = await store.getPaymentById(Number(created.paymentId));
  assert.ok(payment);
  assert.equal(Number(payment.clientId || 0), Number(beneficiaryClientId));
  assert.equal(String(payment.method || ""), "transfer");
  assert.equal(String(payment.date || ""), "2026-03-09");
  assert.equal(Number(payment.amountCents || 0), 7500);
  assert.match(String(payment.notes || ""), /Creato da revisione bonifico/);
  assert.match(String(payment.notes || ""), /ricevuta cliente/);
  assert.match(String(payment.notes || ""), /pagamento cliente/);

  const review = await getReceiptReviewData(Number(receiptId));
  assert.ok(review);
  assert.equal(Number(review.linkedPaymentId || 0), Number(created.paymentId));
  assert.equal(Array.isArray(review.linkedPayments), true);
  assert.equal(review.linkedPayments.length, 1);
  assert.equal(Number(review.linkedPayments[0].id || 0), Number(created.paymentId));
  assert.equal(review.linkedPayments[0].isPrimary, true);
});
