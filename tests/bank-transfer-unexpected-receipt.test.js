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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-unexpected-receipt-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "unexpected-receipt-test-secret";
process.env.ADMIN_USERNAME = "admin_unexpected_receipt";
process.env.STAFF_USERNAME = "staff_unexpected_receipt";
process.env.ADMIN_PASSWORD = "admin-unexpected-receipt-pass";
process.env.STAFF_PASSWORD = "staff-unexpected-receipt-pass";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

for (const mod of [
  "../src/store",
  "../src/auth",
  "../src/bankTransferService",
  "../src/duePaymentsService",
]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");
const { getBankTransferBoard } = require("../src/bankTransferService");
const {
  getDuePaymentsBoard,
  getDuePaymentsVisibleCount,
} = require("../src/duePaymentsService");

async function createExpiredMonthlyClient(fullName) {
  const now = new Date().toISOString();
  return store.insertClient({
    fullName: String(fullName),
    phone: "0000000001",
    email: "demo-trimestre@example.test",
    status: "expired",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-03-31",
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

async function createMonthlyClient(overrides = {}) {
  const now = new Date().toISOString();
  return store.insertClient({
    fullName: String(overrides.fullName || "Cliente Mensile"),
    phone: String(overrides.phone || "0000000001"),
    email: String(overrides.email || ""),
    status: String(overrides.status || "active"),
    trialType: String(overrides.trialType || "none"),
    service: String(overrides.service || "reformer"),
    instructor: String(overrides.instructor || "livia"),
    planKind: "monthly",
    startDate: String(overrides.startDate || "2026-01-01"),
    endDate: String(overrides.endDate || "2026-12-31"),
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: Number(overrides.weeklyFrequency || 1),
    notes: "",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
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

test("una ricevuta caricata da cliente scaduto senza storico resta visibile e gestibile", async () => {
  const month = "2026-04";
  const clientId = await createExpiredMonthlyClient("Cliente Demo Trimestre");
  const receiptId = await store.insertReceipt({
    clientId: Number(clientId),
    filename: "bonifico-aprile.jpg",
    mimeType: "image/jpeg",
    fileBase64: Buffer.from("fake-bank-transfer-image").toString("base64"),
    note: "bonifico aprile",
    createdAt: "2026-05-01T10:54:04.095Z",
    competenceMonth: month,
  });

  await store.updatePaymentReceiptFields(Number(receiptId), {
    reviewStatus: "parse_failed",
    reviewReason:
      "Impossibile estrarre in modo affidabile importo e data dal documento.",
    linkedPaymentId: null,
    transferDate: null,
    amountCentsExtracted: null,
    extractionConfidence: 0.8,
  });

  const bankBoard = await getBankTransferBoard({
    month,
    q: "Cliente Demo Trimestre",
    sort: "name_asc",
    boardStatus: "all",
  });
  assert.equal(bankBoard.rows.length, 1);
  assert.equal(bankBoard.rows[0].boardStatus, "uploaded");
  assert.equal(Number(bankBoard.rows[0].receipt.id), Number(receiptId));
  assert.equal(String(bankBoard.rows[0].receipt.reviewStatus), "parse_failed");
  assert.equal(bankBoard.rows[0].transferExpectationSource, "not_active_and_no_previous_month_payment");
  assert.equal(Number(bankBoard.counters.uploaded || 0), 1);
  assert.equal(Number(bankBoard.counters.missing || 0), 0);

  const uploadedBoard = await getBankTransferBoard({
    month,
    q: "Cliente Demo Trimestre",
    sort: "name_asc",
    boardStatus: "uploaded",
  });
  assert.deepEqual(
    uploadedBoard.rows.map((row) => String(row.client.fullName)),
    ["Cliente Demo Trimestre"],
  );

  const dueBoard = await getDuePaymentsBoard({
    month,
    q: "Cliente Demo Trimestre",
    showSnoozed: true,
    showRecent: true,
    sort: "name",
    dir: "asc",
    today: "2026-05-01",
  });
  assert.equal(dueBoard.dueRows.length, 1);
  assert.equal(dueBoard.paidMissingReceiptRows.length, 0);
  assert.equal(Number(dueBoard.dueRows[0].receipt.id), Number(receiptId));
  assert.equal(dueBoard.dueRows[0].receiptReviewLabel, "Errore estrazione");
  assert.equal(dueBoard.dueRows[0].paymentExpectation.expected, false);
  assert.equal(dueBoard.dueRows[0].paymentExpectation.shouldCollect, false);

  const visibleCount = await getDuePaymentsVisibleCount({
    month,
    today: "2026-05-01",
  });
  assert.equal(visibleCount, 1);
});

test("cliente partito a maggio non risulta mancante ad aprile", async () => {
  const clientId = await createMonthlyClient({
    fullName: "Cliente Demo Aprile",
    status: "active",
    startDate: "2026-05-01",
    endDate: "2026-05-31",
    weeklyFrequency: 2,
  });

  const aprilBankBoard = await getBankTransferBoard({
    month: "2026-04",
    q: "Cliente Demo Aprile",
    sort: "name_asc",
    boardStatus: "all",
  });
  assert.deepEqual(aprilBankBoard.rows, []);

  const aprilDueBoard = await getDuePaymentsBoard({
    month: "2026-04",
    q: "Cliente Demo Aprile",
    showSnoozed: true,
    showRecent: true,
    today: "2026-05-01",
  });
  assert.deepEqual(aprilDueBoard.dueRows, []);
  assert.deepEqual(aprilDueBoard.paidMissingReceiptRows, []);

  const receiptId = await store.insertReceipt({
    clientId: Number(clientId),
    filename: "bonifico-maggio.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("fake-may-transfer").toString("base64"),
    note: "bonifico maggio",
    createdAt: "2026-05-01T11:17:13.386Z",
    competenceMonth: "2026-05",
  });
  const paymentId = await store.insertPayment({
    clientId: Number(clientId),
    date: "2026-05-01",
    amountCents: 24000,
    method: "transfer",
    service: "reformer",
    instructor: "livia",
    notes: `Auto da ricevuta #${Number(receiptId)} (2026-05)`,
    priceItemKey: "abb_reformer_2",
    priceItemLabel: "Reformer 2 a settimana",
    createdAt: new Date().toISOString(),
  });
  await store.updatePaymentReceiptFields(Number(receiptId), {
    reviewStatus: "auto_paid",
    reviewReason: "Pagamento registrato automaticamente con confidenza alta.",
    linkedPaymentId: Number(paymentId),
    transferDate: "2026-04-29",
    amountCentsExtracted: 24000,
    extractionConfidence: 1,
  });

  const mayBankBoard = await getBankTransferBoard({
    month: "2026-05",
    q: "Cliente Demo Aprile",
    sort: "name_asc",
    boardStatus: "all",
  });
  assert.equal(mayBankBoard.rows.length, 1);
  assert.equal(mayBankBoard.rows[0].boardStatus, "uploaded");
  assert.equal(Number(mayBankBoard.rows[0].receipt.id), Number(receiptId));

  const mayDueBoard = await getDuePaymentsBoard({
    month: "2026-05",
    q: "Cliente Demo Aprile",
    showSnoozed: true,
    showRecent: true,
    today: "2026-05-01",
  });
  assert.deepEqual(mayDueBoard.dueRows, []);
  assert.deepEqual(mayDueBoard.paidMissingReceiptRows, []);
});

test("cliente scaduto oggi con pagamento e bonifico di aprile resta visibile in Bonifici", async () => {
  const clientId = await createMonthlyClient({
    fullName: "Cliente Demo Maggio",
    status: "expired",
    startDate: "2026-04-01",
    endDate: "2026-04-30",
    weeklyFrequency: 1,
  });
  const receiptId = await store.insertReceipt({
    clientId: Number(clientId),
    filename: "bonifico-demo-aprile.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("fake-april-transfer").toString("base64"),
    note: "bonifico aprile",
    createdAt: "2026-05-01T11:15:08.387Z",
    competenceMonth: "2026-04",
  });
  const paymentId = await store.insertPayment({
    clientId: Number(clientId),
    date: "2026-04-27",
    amountCents: 7000,
    method: "transfer",
    service: "reformer",
    instructor: "livia",
    notes: `Auto da ricevuta #${Number(receiptId)} (2026-04)`,
    priceItemKey: "abb_matwork_2",
    priceItemLabel: "Matwork 2 a settimana",
    createdAt: new Date().toISOString(),
  });
  await store.updatePaymentReceiptFields(Number(receiptId), {
    reviewStatus: "pending_review",
    reviewReason:
      "Pagamento registrato automaticamente ma da verificare. Importo diverso dalla quota attesa.",
    linkedPaymentId: Number(paymentId),
    transferDate: "2026-04-27",
    amountCentsExtracted: 7000,
    extractionConfidence: 0.95,
  });

  const bankBoard = await getBankTransferBoard({
    month: "2026-04",
    q: "Cliente Demo Maggio",
    sort: "name_asc",
    boardStatus: "all",
  });
  assert.equal(bankBoard.rows.length, 1);
  assert.equal(bankBoard.rows[0].boardStatus, "uploaded");
  assert.equal(Number(bankBoard.rows[0].receipt.id), Number(receiptId));
  assert.equal(String(bankBoard.rows[0].receipt.reviewStatus), "pending_review");
  assert.deepEqual(
    bankBoard.rows[0].paymentsThisMonth.map((payment) => String(payment.date)),
    ["2026-04-27"],
  );

  const dueBoard = await getDuePaymentsBoard({
    month: "2026-04",
    q: "Cliente Demo Maggio",
    showSnoozed: true,
    showRecent: true,
    today: "2026-05-01",
  });
  assert.deepEqual(dueBoard.dueRows, []);
  assert.deepEqual(dueBoard.paidMissingReceiptRows, []);
});
