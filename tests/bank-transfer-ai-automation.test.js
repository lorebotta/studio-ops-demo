const { removeTestDirectory } = require("./remove-test-directory");
const { mockGroq } = require("./helpers/groq");
const { samplePdf } = require("./helpers/receipt-pdf");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const {
  normalizeAmountToCents,
  normalizeDateToIso,
  extractJsonObjectFromText,
} = require("../src/bankTransferAiUtils");

const originalEnv = {
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  NODE_ENV: process.env.NODE_ENV,
  REALTIME_MONITOR: process.env.REALTIME_MONITOR,
  SESSION_SECRET: process.env.SESSION_SECRET,
  ADMIN_USERNAME: process.env.ADMIN_USERNAME,
  STAFF_USERNAME: process.env.STAFF_USERNAME,
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  STAFF_PASSWORD: process.env.STAFF_PASSWORD,
};

delete process.env.GROQ_API_KEY;

function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
}

function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

function clearBankTransferModules() {
  for (const mod of [
    "../src/bankTransferAi",
    "../src/bankTransferExtraction",
    "../src/bankTransferService",
  ]) {
    clearModule(mod);
  }
}


function bankTransferJson(overrides = {}) {
  return {
    document_type: "bank_transfer_receipt",
    is_bank_transfer_receipt: true,
    bank_name: "Banca Test",
    payer: {
      name: "Mario Rossi",
      iban: "IT00Z0000000000000000123456",
      evidence_text: "Ordinante Mario Rossi",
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
      execution_date: "2026-03-06",
      value_date: null,
      booking_date: null,
      evidence_text: "Data esecuzione 06/03/2026",
    },
    transaction_refs: {
      cro: null,
      trn: "TRN-TEST-5000",
      operation_id: null,
      evidence_text: "TRN TRN-TEST-5000",
    },
    reason: {
      text: "Quota marzo",
      evidence_text: "Causale Quota marzo",
    },
    status: {
      raw_text: "Bonifico eseguito",
      normalized: "executed",
      is_executed: true,
      evidence_text: "Eseguito",
    },
    confidence: {
      overall: 0.96,
      amount: 0.97,
      beneficiary_iban: 0.95,
      execution_date: 0.96,
      transaction_ref: 0.94,
    },
    warnings: [],
    requires_manual_review: false,
    ...overrides,
  };
}

function mockReceipt({ responseJson }) {
  const state = {};
  const restore = mockGroq(request => {
    state.request = request;
    return responseJson;
  });
  return { restore, state };
}

function jpegBuffer(label = "jpg") {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from(`JPEG-${label}`, "utf8"),
    Buffer.from([0xff, 0xd9]),
  ]);
}

test("normalizzazione importo, data e JSON IA", () => {
  assert.equal(normalizeAmountToCents("EUR 1.234,56"), 123456);
  assert.equal(normalizeDateToIso("06/03/2026"), "2026-03-06");
  assert.equal(
    extractJsonObjectFromText(`test\n${JSON.stringify({ ok: true })}`)?.ok,
    true,
  );
});

test("Qwen legge tutte le pagine del PDF locale e restituisce il pagamento in centesimi", async t => {
  process.env.GROQ_API_KEY = "test-groq";
  t.after(() => { delete process.env.GROQ_API_KEY; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    const request = JSON.parse(options.body);
    assert.equal(request.model, "qwen/qwen3.8-27b");
    const pages = request.messages[0].content.filter(part => part.type === "image_url");
    assert.equal(pages.length, 2);
    assert.ok(pages.every(part => part.image_url.url.startsWith("data:image/jpeg;base64,/9j/")));
    calls++;
    return Response.json({ choices: [{ message: { content: JSON.stringify(bankTransferJson()) } }] });
  });
  const result = await require("../src/bankTransferExtraction").extractBankTransferEvidence({
    fileBuffer: await samplePdf(2), mimeType: "application/pdf",
  });
  assert.equal(calls, 1);
  assert.equal(result.amountCents, 5000);
  assert.equal(result.metadata.provider, "groq");
  assert.equal(result.metadata.conversionProvider, "pdfium");
});

test("PDF di quattro pagine: tutte le pagine vengono raggruppate per Qwen", async t => {
  process.env.GROQ_API_KEY = "test-groq";
  t.after(() => { delete process.env.GROQ_API_KEY; });
  const result = await require("../src/bankTransferMedia").renderReceiptMedia(await samplePdf(4), "application/pdf");
  assert.equal(result.pageCount, 4);
  assert.equal(result.images.length, 2);
  for (const image of result.images) {
    const { width, height } = require("jpeg-js").decode(image.buffer);
    assert.ok(height > 2 * width);
  }
  await assert.rejects(require("../src/bankTransferMedia").renderReceiptMedia(await samplePdf(10), "application/pdf"), /nove pagine/);
});

test("una foto HEIC viene convertita in JPEG", async () => {
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures", "receipt-sample.heic"));
  const rendered = await require("../src/bankTransferMedia").renderReceiptMedia(bytes, "image/heic");
  assert.equal(rendered.images.length, 1);
  const photo = require("jpeg-js").decode(rendered.images[0].buffer);
  assert.deepEqual([photo.width, photo.height], [48, 32]);
});

test("Groq comunica la quota e il tempo di attesa; una risposta incompleta è ritentabile", async t => {
  process.env.GROQ_API_KEY = "test-groq";
  t.after(() => { delete process.env.GROQ_API_KEY; });
  const replies = [new Response("", { status: 429, headers: { "Retry-After": "91" } }), Response.json({ choices: [] })];
  t.mock.method(globalThis, "fetch", () => replies.shift());
  const run = () => require("../src/bankTransferExtraction").extractBankTransferEvidence({ fileBuffer: jpegBuffer(), mimeType: "image/jpeg" });
  const limited = await run();
  assert.equal(limited.ai.retryable, true);
  assert.equal(limited.ai.retryAfterSeconds, 91);
  assert.equal((await run()).ai.retryable, true);
});

test("validazione deterministica: IBAN, importo, stato, ref e duplicati", () => {
  const { validateBankTransferAnalysis } = require("../src/bankTransferAi");
  const base = bankTransferJson();

  assert.equal(
    validateBankTransferAnalysis({
      normalizedJson: base,
      expectedBeneficiaryIban: "IT00Z0000000000000000000001",
      expectedBeneficiaryName: "ENTE DIMOSTRATIVO",
      expectedAmountCents: 5000,
      today: "2026-03-07",
    }).outcome,
    "approved",
  );

  const unconfigured = validateBankTransferAnalysis({
    normalizedJson: base,
    expectedAmountCents: 5000,
    today: "2026-03-07",
  });
  assert.equal(unconfigured.requiresManualReview, true);
  assert.ok(unconfigured.reasons.includes("beneficiary_config_missing"));

  assert.equal(
    validateBankTransferAnalysis({
      normalizedJson: {
        ...base,
        beneficiary: { ...base.beneficiary, iban: "IT00Z0000000000000000123456" },
      },
      expectedBeneficiaryIban: "IT00Z0000000000000000000001",
    }).outcome,
    "rejected",
  );

  assert.equal(
    validateBankTransferAnalysis({
      normalizedJson: base,
      expectedAmountCents: 7000,
    }).outcome,
    "needs_review",
  );

  assert.equal(
    validateBankTransferAnalysis({
      normalizedJson: {
        ...base,
        status: {
          raw_text: "Bonifico revocabile",
          normalized: "scheduled",
          is_executed: false,
          evidence_text: "revocabile",
        },
      },
    }).outcome,
    "needs_review",
  );

  assert.equal(
    validateBankTransferAnalysis({
      normalizedJson: {
        ...base,
        transaction_refs: { cro: null, trn: null, operation_id: null, evidence_text: null },
      },
    }).outcome,
    "needs_review",
  );

  assert.equal(
    validateBankTransferAnalysis({
      normalizedJson: base,
      duplicateEvidence: [{ type: "same_transaction_ref", receiptId: 99 }],
    }).outcome,
    "needs_review",
  );
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-bank-transfer-ai-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.BANK_TRANSFER_EXPECTED_BENEFICIARY_IBAN = "IT00Z0000000000000000000001";
process.env.BANK_TRANSFER_EXPECTED_BENEFICIARY_NAME = "ENTE DIMOSTRATIVO";
process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "bank-transfer-ai-test-secret";
process.env.ADMIN_USERNAME = "admin_bt_ai";
process.env.STAFF_USERNAME = "staff_bt_ai";
process.env.ADMIN_PASSWORD = "admin-password-123";
process.env.STAFF_PASSWORD = "staff-password-123";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

for (const mod of ["../src/store", "../src/auth", "../src/bankTransferService"]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");

let clientId = null;

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();
  const marker = crypto.randomBytes(6).toString("hex");
  clientId = await store.insertClient({
    fullName: `Cliente AI ${marker}`,
    phone: `333${marker.slice(0, 7)}`,
    email: `cliente-ai-${marker}@example.test`,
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

test.after(() => {
  restoreEnv();
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("PDF ricevuta: Qwen legge il documento e registra il pagamento", async () => {
  const mock = mockReceipt({
    responseJson: bankTransferJson({
      transaction_refs: {
        cro: null,
        trn: `TRN-AUTO-${crypto.randomBytes(4).toString("hex")}`,
        operation_id: null,
        evidence_text: "TRN",
      },
    }),
  });
  process.env.GROQ_API_KEY = "test-groq";

  try {
    clearBankTransferModules();
    const { processReceiptAutomation } = require("../src/bankTransferService");
    const receiptId = await store.insertReceipt({
      clientId: Number(clientId),
      filename: "bonifico-approvato.pdf",
      mimeType: "application/pdf",
      fileBase64: (await samplePdf()).toString("base64"),
      note: "bonifico marzo",
      createdAt: new Date().toISOString(),
      competenceMonth: "2026-03",
    });

    const processed = await processReceiptAutomation({
      receiptId,
      actor: { userId: null, username: "test" },
      preferStoredManual: false,
    });
    assert.equal(processed.ok, true);
    assert.equal(processed.reviewStatus, "auto_paid");

    const rows = (
      await store.exec(
        `SELECT linkedPaymentId, aiExtractionJson, extractionMetadata
         FROM payment_receipts
         WHERE id = ?`,
        [receiptId],
      )
    ).rows;
    assert.equal(rows.length, 1);
    assert.ok(Number(rows[0].linkedPaymentId || 0) > 0);
    const aiJson = JSON.parse(String(rows[0].aiExtractionJson || "{}"));
    assert.equal(aiJson.document_type, "bank_transfer_receipt");
    assert.equal(aiJson.requires_manual_review, false);
    const metadata = JSON.parse(String(rows[0].extractionMetadata || "{}"));
    assert.equal(metadata.conversionProvider, "pdfium");
    assert.equal(metadata.validation.outcome, "approved");
    assert.equal(metadata.pdfConversion.pageCount, 1);

    const imageParts = mock.state.request.messages[0].content.filter(part => part.type === "image_url");
    assert.equal(imageParts.length, 1);
    assert.match(imageParts[0].image_url.url, /^data:image\/jpeg;base64,/);
  } finally {
    delete process.env.GROQ_API_KEY;
    mock.restore();
    clearBankTransferModules();
  }
});

test("Campagna Demo: un bonifico programmato emerge in campagna e viene registrato solo dopo l’esecuzione", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-28T10:00:00Z") });
  const { promotions } = store;
  const { rows } = await store.exec("SELECT id FROM promotion_campaigns WHERE code = 'campagna-demo-2026'");
  const campaign = await promotions.getPromotion(rows[0].id);
  const actor = { username: "test" };
  await promotions.setPromotionStatus(campaign.id, "active", campaign.revision, actor);
  const reformer = await store.insertClient({
    fullName: "Cliente Reformer Campagna Demo", status: "active", service: "reformer",
    weeklyFrequency: 1, startDate: "2026-10-01", planKind: "monthly",
  });
  const response = bankTransferJson({
    amount: { value: 100, currency: "EUR" },
    dates: { execution_date: "2026-11-30", booking_date: "2026-11-27" },
    transaction_refs: { trn: "TRN-campagna-demo-2026-REFORMER" },
    reason: { text: "Reformer dicembre promo Campagna Demo" },
    status: { raw_text: "Inserito", is_executed: false },
  });
  const mock = mockReceipt({ responseJson: response });
  process.env.GROQ_API_KEY = "test-groq";
  try {
    clearBankTransferModules();
    const { processReceiptAutomation, getCampaignReceiptCandidates, applyManualReview } = require("../src/bankTransferService");
    const receiptId = await store.insertReceipt({
      clientId: reformer, createdAt: "2026-11-27T15:00:00.000Z", competenceMonth: "2026-12",
      filename: "reformer.jpg", mimeType: "image/jpeg", fileBase64: jpegBuffer("reformer").toString("base64"),
    });
    const run = () => processReceiptAutomation({ receiptId, actor });
    const pending = await run();
    assert.equal(pending.reviewStatus, "pending_review");
    let receipt = await store.getPaymentReceiptById(receiptId);
    assert.match(receipt.reviewReason, /non eseguito|ambiguo/);
    assert.match(receipt.reviewReason, /futura/);
    assert.doesNotMatch(receipt.reviewReason, /importo diverso|modello richiede/);
    assert.equal((await store.getPaymentsByClientId(reformer)).length, 0);
    assert.equal((await applyManualReview({
      receiptId, amountInput: "100", dateInput: "2026-11-30", competenceMonthInput: "2026-12", actor,
    })).ok, false);
    const legacyReason = "Analisi completata ma non confermabile automaticamente: importo diverso da quello atteso.";
    await store.updatePaymentReceiptFields(receiptId, { reviewReason: legacyReason });
    const candidate = (await getCampaignReceiptCandidates(campaign)).find(row => row.id === receiptId);
    assert.equal(candidate?.offerName, "Reformer · 1 a settimana");
    assert.match(candidate.reviewReason, /non eseguito|ambiguo/);
    assert.match(candidate.reviewReason, /futura/);
    assert.doesNotMatch(candidate.reviewReason, /importo diverso/);
    assert.equal((await store.getPaymentReceiptById(receiptId)).reviewReason, legacyReason);

    t.mock.timers.setTime(Date.parse("2026-12-01T10:00:00Z"));
    const executed = { raw_text: "Bonifico eseguito", is_executed: true };
    assert.equal((await run()).reviewStatus, "pending_review");
    response.status = executed;
    const correctBeneficiary = response.beneficiary;
    response.beneficiary = { ...correctBeneficiary, iban: "IT00Z0000000000000000123456" };
    assert.equal((await run()).reviewStatus, "rejected");
    assert.equal((await store.getPaymentsByClientId(reformer)).length, 0);
    response.beneficiary = correctBeneficiary;
    assert.equal((await run()).reviewStatus, "auto_paid");
    assert.equal((await run()).reviewStatus, "auto_paid");
    const [payment, ...extras] = await store.getPaymentsByClientId(reformer);
    assert.equal(extras.length, 0);
    assert.equal(payment.date, "2026-11-30");
    assert.equal(payment.competenceMonth, "2026-12");
    receipt = await store.getPaymentReceiptById(receiptId);
    assert.equal(receipt.linkedPaymentId, payment.id);
    assert.equal((await promotions.findPaymentPromotion(payment.id)).joinedOn, "2026-11-27");
    assert.equal((await getCampaignReceiptCandidates(campaign)).some(row => row.id === receiptId), false);
  } finally {
    delete process.env.GROQ_API_KEY;
    mock.restore();
    clearBankTransferModules();
  }
});

test("duplicato con stesso TRN resta in revisione e non duplica pagamento", async () => {
  const trn = `TRN-DUP-${crypto.randomBytes(4).toString("hex")}`;
  const payerIban = `IT00Z00000000000000${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const mock = mockReceipt({
    responseJson: bankTransferJson({
      payer: {
        name: "Cliente Duplicato",
        iban: payerIban,
        evidence_text: "Ordinante Cliente Duplicato",
      },
      dates: {
        execution_date: "2026-03-08",
        value_date: null,
        booking_date: null,
        evidence_text: "08/03/2026",
      },
      transaction_refs: { cro: null, trn, operation_id: null, evidence_text: "TRN" },
    }),
  });
  process.env.GROQ_API_KEY = "test-groq";

  try {
    clearBankTransferModules();
    const { processReceiptAutomation } = require("../src/bankTransferService");
    const createReceipt = () =>
      store.insertReceipt({
        clientId: Number(clientId),
        filename: `bonifico-${crypto.randomBytes(3).toString("hex")}.jpg`,
        mimeType: "image/jpeg",
        fileBase64: jpegBuffer("dup").toString("base64"),
        note: "duplicato",
        createdAt: new Date().toISOString(),
        competenceMonth: "2026-03",
      });

    const firstId = await createReceipt();
    const first = await processReceiptAutomation({
      receiptId: firstId,
      actor: { userId: null, username: "test" },
      preferStoredManual: false,
    });
    assert.equal(first.reviewStatus, "auto_paid");

    const secondId = await createReceipt();
    const second = await processReceiptAutomation({
      receiptId: secondId,
      actor: { userId: null, username: "test" },
      preferStoredManual: false,
    });
    assert.equal(second.reviewStatus, "pending_review");

    const secondRows = (
      await store.exec(
        "SELECT linkedPaymentId, extractionMetadata FROM payment_receipts WHERE id = ?",
        [secondId],
      )
    ).rows;
    assert.equal(secondRows[0].linkedPaymentId == null, true);
    const metadata = JSON.parse(String(secondRows[0].extractionMetadata || "{}"));
    assert.equal(metadata.validation.outcome, "needs_review");
    assert.equal(
      metadata.duplicateEvidence.some((dup) => dup.type === "same_transaction_ref"),
      true,
    );
  } finally {
    delete process.env.GROQ_API_KEY;
    mock.restore();
    clearBankTransferModules();
  }
});

test("cliente scaduto: bonifico approvato auto-applica rinnovo da data pagamento", async () => {
  const marker = crypto.randomBytes(6).toString("hex");
  const expiredClientId = await store.insertClient({
    fullName: `Cliente Scaduto ${marker}`,
    phone: `334${marker.slice(0, 7)}`,
    email: `cliente-scaduto-${marker}@example.test`,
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

  const mock = mockReceipt({
    responseJson: bankTransferJson({
      payer: {
        name: "Cliente Scaduto",
        iban: `IT00Z00000000000000${marker.toUpperCase().slice(0, 8)}`,
        evidence_text: "Ordinante Cliente Scaduto",
      },
      dates: {
        execution_date: "2026-03-10",
        value_date: null,
        booking_date: null,
        evidence_text: "10/03/2026",
      },
      transaction_refs: {
        cro: null,
        trn: `TRN-RENEW-${marker}`,
        operation_id: null,
        evidence_text: "TRN",
      },
    }),
  });
  process.env.GROQ_API_KEY = "test-groq";

  try {
    clearBankTransferModules();
    const { processReceiptAutomation } = require("../src/bankTransferService");
    const receiptId = await store.insertReceipt({
      clientId: Number(expiredClientId),
      filename: "bonifico-rinnovo.jpg",
      mimeType: "image/jpeg",
      fileBase64: jpegBuffer("renew").toString("base64"),
      note: "rinnovo",
      createdAt: new Date().toISOString(),
      competenceMonth: "2026-03",
    });

    const processed = await processReceiptAutomation({
      receiptId,
      actor: { userId: null, username: "test-renew" },
      preferStoredManual: false,
    });
    assert.equal(processed.reviewStatus, "auto_paid");

    const receiptRows = (
      await store.exec("SELECT linkedPaymentId FROM payment_receipts WHERE id = ?", [receiptId])
    ).rows;
    const linkedPaymentId = Number(receiptRows[0].linkedPaymentId || 0);
    assert.ok(linkedPaymentId > 0);

    const clientRows = (
      await store.exec("SELECT status, endDate FROM clients WHERE id = ?", [expiredClientId])
    ).rows;
    assert.equal(String(clientRows[0].status || ""), "active");
    assert.equal(String(clientRows[0].endDate || ""), "2026-04-09");

    const renewalRows = (
      await store.exec("SELECT source, gapPolicy FROM client_renewals WHERE paymentId = ?", [
        linkedPaymentId,
      ])
    ).rows;
    assert.equal(renewalRows.length, 1);
    assert.equal(String(renewalRows[0].source || ""), "receipt_auto");
    assert.equal(String(renewalRows[0].gapPolicy || ""), "from_payment");
  } finally {
    delete process.env.GROQ_API_KEY;
    mock.restore();
    clearBankTransferModules();
  }
});

test('date bonifico impossibili non vengono normalizzate al mese successivo', () => {
  assert.equal(normalizeDateToIso('2026-02-31'), null);
  assert.equal(normalizeDateToIso('31/02/2026'), null);
  assert.equal(normalizeDateToIso('29/02/2024'), '2024-02-29');
});
