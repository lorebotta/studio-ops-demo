const { removeTestDirectory } = require("./remove-test-directory");
const { mockGroq } = require("./helpers/groq");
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-bank-transfer-flow-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");
const originalGroqApiKey = process.env.GROQ_API_KEY;

process.env.BANK_TRANSFER_EXPECTED_BENEFICIARY_IBAN = "IT00Z0000000000000000000001";
process.env.BANK_TRANSFER_EXPECTED_BENEFICIARY_NAME = "ENTE DIMOSTRATIVO";
process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "bank-transfer-flow-test-secret";
process.env.ADMIN_USERNAME = "admin_bt_flow";
process.env.STAFF_USERNAME = "staff_bt_flow";
process.env.ADMIN_PASSWORD = "admin-password-123";
process.env.STAFF_PASSWORD = "staff-password-123";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
delete process.env.GROQ_API_KEY;

for (const mod of ["../src/store", "../src/auth", "../src/bankTransferService"]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");
const { processReceiptAutomation, getBankTransferBoard } = require("../src/bankTransferService");
const { getDuePaymentsBoard } = require("../src/duePaymentsService");

function mockReceipt() {
  return mockGroq(() => ({
    document_type: "bank_transfer_receipt",
    is_bank_transfer_receipt: true,
    bank_name: "Banca Test",
    payer: {
      name: "Cliente Bonifico",
      iban: "IT00Z0000000000000000123456",
      evidence_text: "Ordinante Cliente Bonifico",
    },
    beneficiary: {
      name: "ENTE DIMOSTRATIVO",
      iban: "IT00Z0000000000000000000001",
      evidence_text: "Beneficiario ENTE DIMOSTRATIVO",
    },
    amount: {
      value: 50,
      currency: "EUR",
      evidence_text: "Importo EUR 50,00",
    },
    dates: {
      execution_date: "2026-11-23",
      value_date: null,
      booking_date: null,
      evidence_text: "Data esecuzione 23/11/2026",
    },
    transaction_refs: {
      cro: null,
      trn: "TRN-UPLOAD-FLOW-5000",
      operation_id: null,
      evidence_text: "TRN-UPLOAD-FLOW-5000",
    },
    reason: { text: "Quota dicembre", evidence_text: "Quota dicembre" },
    status: {
      raw_text: "Bonifico eseguito",
      normalized: "executed",
      is_executed: true,
      evidence_text: "Eseguito",
    },
    confidence: {
      overall: 0.96,
      amount: 0.96,
      beneficiary_iban: 0.96,
      execution_date: 0.96,
      transaction_ref: 0.96,
    },
    warnings: [],
    requires_manual_review: false,
  }));
}

function jpegBuffer() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
}

let clientId = null;

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();

  const marker = crypto.randomBytes(8).toString("hex");
  clientId = await store.insertClient({
    fullName: `Cliente Bonifico ${marker}`,
    phone: `333${marker.slice(0, 7)}`,
    email: `cliente-${marker}@example.test`,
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
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
});

test.after(async () => {
  if (originalGroqApiKey == null) delete process.env.GROQ_API_KEY;
  else process.env.GROQ_API_KEY = originalGroqApiKey;


  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("la ricevuta di un bonifico anticipato alimenta solo il mese di competenza", async () => {
  const restoreAi = mockReceipt();
  process.env.GROQ_API_KEY = "test-groq";

  const receiptId = await store.insertReceipt({
    clientId: Number(clientId),
    filename: "bonifico-dicembre.jpg",
    mimeType: "image/jpeg",
    fileBase64: jpegBuffer().toString("base64"),
    note: "bonifico dicembre",
    competenceMonth: "2026-12",
    createdAt: new Date().toISOString(),
  });

  let processed;
  try {
    processed = await processReceiptAutomation({
      receiptId: Number(receiptId),
      actor: { userId: null, username: "integration_test" },
      preferStoredManual: false,
    });
  } finally {
    restoreAi();
    delete process.env.GROQ_API_KEY;
  }

  assert.equal(processed && processed.ok, true);

  const receiptRows = (
    await store.exec(
      `SELECT *
       FROM payment_receipts
       WHERE id = ?
       LIMIT 1`,
      [Number(receiptId)],
    )
  ).rows;
  assert.equal(receiptRows.length, 1);

  const receipt = receiptRows[0];
  assert.equal(String(receipt.transferDate || ""), "2026-11-23");
  assert.equal(Number(receipt.amountCentsExtracted || 0), 5000);
  assert.ok(["auto_paid", "pending_review", "verified"].includes(String(receipt.reviewStatus || "")));
  assert.ok(Number(receipt.linkedPaymentId || 0) > 0);

  const paymentRows = (
    await store.exec("SELECT * FROM payments WHERE id = ? LIMIT 1", [Number(receipt.linkedPaymentId)])
  ).rows;
  assert.equal(paymentRows.length, 1);

  const payment = paymentRows[0];
  assert.equal(String(payment.method || ""), "transfer");
  assert.equal(Number(payment.amountCents || 0), 5000);
  assert.equal(String(payment.date || ""), "2026-11-23");
  assert.equal(Number(payment.clientId || 0), Number(clientId));
  assert.equal(payment.competenceMonth, "2026-12");
  assert.equal(receipt.competenceMonth, "2026-12");

  const paymentId = Number(payment.id);
  const [november, december, novemberTotal, decemberTotal, bankNovember, bankDecember, dueNovember, dueDecember, insights] =
    await Promise.all([
      store.getPaymentsByMonth("2026-11"),
      store.getPaymentsByMonth("2026-12"),
      store.getPaymentsTotalByMonth("2026-11"),
      store.getPaymentsTotalByMonth("2026-12"),
      getBankTransferBoard({ month: "2026-11" }),
      getBankTransferBoard({ month: "2026-12" }),
      getDuePaymentsBoard({ month: "2026-11", today: "2026-11-24" }),
      getDuePaymentsBoard({ month: "2026-12", today: "2026-12-01" }),
      store.getDashboardStudioInsights("2026-11-24"),
    ]);

  assert.deepEqual(november.map((p) => p.id), []);
  assert.deepEqual(december.map((p) => p.id), [paymentId]);
  assert.equal(novemberTotal, 0);
  assert.equal(decemberTotal, 5000);
  assert.ok(bankNovember.rows.every((row) => row.paymentsThisMonth.every((p) => p.id !== paymentId)));
  const bankRow = bankDecember.rows.find((row) => row.client.id === clientId);
  assert.equal(bankRow.boardStatus, "uploaded");
  assert.deepEqual(bankRow.paymentsThisMonth.map((p) => p.id), [paymentId]);
  assert.ok(dueNovember.dueRows.some((row) => Number(row.client.id) === Number(clientId)));
  assert.equal(dueDecember.counters.settledTotal, 1);
  assert.equal(dueDecember.counters.dueTotal, 0);
  assert.equal(insights.months.find((m) => m.month === "2026-11").cents, 0);
  assert.equal(insights.months.find((m) => m.month === "2026-12").cents, 5000);

  const renewal = await store.getClientRenewalByPaymentId(paymentId);
  assert.equal(renewal?.newEndDate, "2026-12-31");
  await store.updatePayment(paymentId, { ...payment, competenceMonth: "2027-01" });
  assert.equal((await store.getFullClientById(clientId)).endDate, "2027-01-31");
  assert.equal((await store.getPaymentById(paymentId)).date, "2026-11-23");
  assert.equal(await store.getPaymentsTotalByMonth("2026-12"), 0);
  assert.equal(await store.getPaymentsTotalByMonth("2027-01"), 5000);
});
