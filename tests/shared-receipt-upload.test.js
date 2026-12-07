const { removeTestDirectory } = require("./remove-test-directory");
const { mockGroq } = require("./helpers/groq");
const { samplePdf } = require("./helpers/receipt-pdf");
const { drainReceiptUploadTasks } = require("../src/receiptUploadTasks");
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "cmc-shared-receipt-upload-"),
);
const dbPath = path.join(tmpDir, "cmc.sqlite");
const originalEnv = {
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  RECEIPT_SHARED_UPLOAD_TOKEN: process.env.RECEIPT_SHARED_UPLOAD_TOKEN,
  SESSION_SECRET: process.env.SESSION_SECRET,
  ADMIN_USERNAME: process.env.ADMIN_USERNAME,
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  STAFF_USERNAME: process.env.STAFF_USERNAME,
  STAFF_PASSWORD: process.env.STAFF_PASSWORD,
};

process.env.BANK_TRANSFER_EXPECTED_BENEFICIARY_IBAN = "IT00Z0000000000000000000001";
process.env.BANK_TRANSFER_EXPECTED_BENEFICIARY_NAME = "ENTE DIMOSTRATIVO";
process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
process.env.GROQ_API_KEY = "shared-upload-test-key";
delete process.env.RECEIPT_SHARED_UPLOAD_TOKEN;
process.env.SESSION_SECRET = "shared-receipt-test-session";
process.env.ADMIN_USERNAME = "admin_shared_receipt";
process.env.ADMIN_PASSWORD = "admin-shared-password";
process.env.STAFF_USERNAME = "staff_shared_receipt";
process.env.STAFF_PASSWORD = "staff-shared-password";

const aiResponses = [];

function bankTransferJson({
  payerName,
  date = "2026-07-06",
  amount = 50,
  trn,
} = {}) {
  const reference =
    trn || `TRN-SHARED-${crypto.randomBytes(6).toString("hex")}`;
  return {
    document_type: "bank_transfer_receipt",
    is_bank_transfer_receipt: true,
    bank_name: "Banca Test",
    payer: {
      name: payerName || null,
      iban: "IT00Z0000000000000000123456",
      evidence_text: payerName ? `Ordinante ${payerName}` : null,
    },
    beneficiary: {
      name: "ENTE DIMOSTRATIVO",
      iban: "IT00Z0000000000000000000001",
      evidence_text: "Beneficiario ENTE DIMOSTRATIVO",
    },
    amount: {
      value: amount,
      currency: "EUR",
      evidence_text: `Importo EUR ${amount}`,
    },
    dates: {
      execution_date: date,
      value_date: null,
      booking_date: null,
      evidence_text: date,
    },
    transaction_refs: {
      cro: null,
      trn: reference,
      operation_id: null,
      evidence_text: reference,
    },
    reason: { text: "Quota mensile", evidence_text: "Quota mensile" },
    status: {
      raw_text: "Bonifico eseguito",
      normalized: "executed",
      is_executed: true,
      evidence_text: "Eseguito",
    },
    confidence: {
      overall: 0.97,
      amount: 0.97,
      payer_name: payerName ? 0.97 : 0,
      beneficiary_iban: 0.97,
      execution_date: 0.97,
      transaction_ref: 0.97,
    },
    warnings: [],
    requires_manual_review: false,
  };
}

const restoreAi = mockGroq(() => {
  const next = aiResponses.shift();
  if (!next) throw new Error("Risposta IA test mancante");
  return next;
});

for (const modulePath of [
  "../src/store",
  "../src/bankTransferAi",
  "../src/bankTransferExtraction",
  "../src/bankTransferService",
  "../src/sharedReceiptUploadService",
]) {
  try {
    delete require.cache[require.resolve(modulePath)];
  } catch (_) {}
}

const store = require("../src/store");
const shared = require("../src/sharedReceiptUploadService");

const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
]);
let httpServer = null;
let baseUrl = "";
let ambiguousSubmissionId = null;
let ambiguousClientId = null;

async function createClient(fullName, overrides = {}) {
  const marker = crypto.randomBytes(5).toString("hex");
  return store.insertClient({
    fullName,
    phone: `333${marker.slice(0, 7)}`,
    email: `${marker}@example.test`,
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
    ...overrides,
  });
}

async function createSubmission(overrides = {}) {
  return shared.createSharedReceiptSubmission({
    filename: overrides.filename || "bonifico.jpg",
    mimeType: "image/jpeg",
    fileBuffer: overrides.fileBuffer || JPEG,
    note: "",
    competenceMonth: overrides.competenceMonth || "2026-07",
    replaceExisting: overrides.replaceExisting === true,
    nameNotOnDocument: overrides.nameNotOnDocument === true,
    declaredClientName: overrides.declaredClientName || "",
    ip: "127.0.0.1",
    userAgent: "node-test",
  });
}

test.before(async () => {
  await store.ensureDb();
});

test.after(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  restoreAi();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("Campagna Demo registra €180 a dicembre dal link unico e recupera gli invii precedenti", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-24T14:00:00.000Z") });
  const { promotions } = store;
  const campaignId = (await store.exec("SELECT id FROM promotion_campaigns WHERE code = 'campagna-demo-2026'")).rows[0].id;
  const campaign = await promotions.getPromotion(campaignId);
  const actor = { username: "test_portal" };

  async function submit(fullName, month, ref) {
    const clientId = await createClient(fullName, { service: "reformer", weeklyFrequency: 2 });
    const bankData = bankTransferJson({ payerName: fullName, date: "2026-11-24", amount: 180, trn: ref });
    bankData.payer.iban = "IT00Z0000000000000000" + String(clientId).padStart(7, "0");
    aiResponses.push(bankData);
    const submissionId = await createSubmission({
      competenceMonth: month, fileBuffer: Buffer.concat([JPEG, Buffer.from(ref)]),
    });
    const result = await shared.analyzeAndRouteSharedReceiptSubmission({ submissionId, actor });
    assert.equal(result.matched, true);
    const submission = await shared.getSharedReceiptSubmission(submissionId);
    assert.equal(Number(submission.matchedClientId), clientId);
    return { clientId, receiptId: Number(submission.receiptId), bankData };
  }

  const pending = await submit("Teresa Recupero Promozione", "2026-12", "TRN-PROMO-RECOVERY");
  assert.equal((await store.getPaymentReceiptById(pending.receiptId)).linkedPaymentId, null);
  await promotions.setPromotionStatus(campaignId, "active", campaign.revision, actor);
  const current = [
    await submit("Sofia Promozione Dicembre", "2026-12", "TRN-PROMO-EXPLICIT"),
    await submit("Ada Promozione Novembre", "2026-11", "TRN-PROMO-DEFAULT"),
  ];

  const { processReceiptAutomation, reconcileMissingReceiptRenewals } = require("../src/bankTransferService");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    aiResponses.push(pending.bankData);
    assert.equal((await processReceiptAutomation({ receiptId: pending.receiptId, actor })).ok, true);
  }

  for (const { clientId, receiptId } of [pending, ...current]) {
    const payments = await store.getPaymentsByClientId(clientId);
    const receipt = await store.getPaymentReceiptById(receiptId);
    assert.equal(payments.length, 1, receipt.reviewReason);
    const [payment] = payments;
    assert.equal(payment.amountCents, 18000);
    assert.equal(payment.date, "2026-11-24");
    assert.equal(payment.competenceMonth, "2026-12");
    assert.equal(receipt.linkedPaymentId, payment.id);
    assert.equal(receipt.competenceMonth, "2026-12");
    assert.equal(receipt.reviewStatus, "auto_paid");
    assert.equal((await promotions.findPaymentPromotion(payment.id)).offerCode, "reformer-dic-2");
  }
  assert.equal((await promotions.getPromotion(campaignId)).joins.length, 3);
  assert.equal((await reconcileMissingReceiptRenewals()).scanned, 0);
});

test("il reinvio della contabile eseguita conserva la finestra della promo per lo stesso riferimento", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-27T13:00:00Z") });
  const fullName = "Cliente Contabile Definitiva";
  const clientId = await createClient(fullName);
  const actor = { username: "test_portal" };
  const bankData = bankTransferJson({
    payerName: fullName, date: "2026-11-30", amount: 135, trn: "TRN-PROMO-REPLACE-BOOKED",
  });
  bankData.payer.iban = "IT00Z0000000000000000" + String(clientId).padStart(7, "0");
  bankData.reason.text = "Campagna Demo Combo gennaio";
  const submit = async (label, response, replaceExisting = false) => {
    aiResponses.push(response);
    const submissionId = await createSubmission({
      competenceMonth: "2027-01", fileBuffer: Buffer.concat([JPEG, Buffer.from(label)]), replaceExisting,
    });
    assert.equal((await shared.analyzeAndRouteSharedReceiptSubmission({ submissionId, actor })).matched, true);
    return Number((await shared.getSharedReceiptSubmission(submissionId)).receiptId);
  };
  const receiptId = await submit("promo-programmata", {
    ...bankData, status: { raw_text: "Inserito", is_executed: false },
  });
  assert.equal((await store.getPaymentsByClientId(clientId)).length, 0);

  t.mock.timers.setTime(Date.parse("2026-12-01T13:00:00Z"));
  assert.equal(await submit("promo-eseguita", bankData, true), receiptId);
  const [payment, ...extras] = await store.getPaymentsByClientId(clientId);
  assert.equal(extras.length, 0);
  assert.equal(payment.date, "2026-11-30");
  assert.equal(payment.competenceMonth, "2027-01");
  const installment = await store.promotions.findPaymentPromotion(payment.id);
  assert.equal(installment.offerCode, "combo-gen-11");
  assert.equal(installment.joinedOn, "2026-11-27");
});

test("il token del link unico viene generato una volta e resta stabile", async () => {
  const first = await shared.getSharedReceiptUploadToken();
  const second = await shared.getSharedReceiptUploadToken();
  assert.equal(first, second);
  assert.match(first, /^[A-Za-z0-9_-]{24,}$/);
  assert.equal(await shared.isValidSharedReceiptUploadToken(first), true);
  assert.equal(
    await shared.isValidSharedReceiptUploadToken(`${first}alterato`),
    false,
  );
});

test("la pagina pubblica del link unico guida l'invio con testi rivolti alla persona", async () => {
  const app = require("../server");
  httpServer = await new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  const token = await shared.getSharedReceiptUploadToken();
  const response = await fetch(
    `${baseUrl}/invia-bonifico/${encodeURIComponent(token)}`,
  );
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /Invia la ricevuta del bonifico/);
  assert.match(html, /Conferma appena il documento è salvato/);
  assert.match(html, /Controlla il tuo nome/);
  assert.match(
    html,
    /Nel documento NON si vedono il mio nome e cognome/,
  );
  assert.match(html, /Tocca qui per scegliere la foto o il PDF/);
  assert.match(html, /Indica il mese del tuo pagamento/);
  assert.match(html, /name="manualClientName"/);
  assert.doesNotMatch(
    html,
    /Controlla che nel bonifico sia visibile il nome del cliente/,
  );
});

test("POST pubblico usa l'IA e associa il file senza un token cliente", async () => {
  const clientId = await createClient("Paolo Portale Unico");
  aiResponses.push(
    bankTransferJson({
      payerName: "PORTALE UNICO PAOLO",
      date: "2026-10-06",
      trn: "TRN-SHARED-HTTP-1",
    }),
  );
  const token = await shared.getSharedReceiptUploadToken();
  const form = new FormData();
  form.set("privacyAcknowledged", "1");
  form.set("competenceMonth", "2026-10");
  form.set("note", "Invio dal link unico");
  form.set(
    "file",
    new Blob([JPEG], { type: "image/jpeg" }),
    "bonifico-portale.jpg",
  );
  const response = await fetch(
    `${baseUrl}/invia-bonifico/${encodeURIComponent(token)}`,
    {
      method: "POST",
      body: form,
    },
  );
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /Ricevuta inviata/);

  const rows = await store.exec(
    `SELECT matchedClientId, receiptId, status
     FROM receipt_shared_submissions
     WHERE note = ?
     ORDER BY id DESC
     LIMIT 1`,
    ["Invio dal link unico"],
  );
  assert.equal(rows.rows.length, 1);
  assert.equal(Number(rows.rows[0].matchedClientId), Number(clientId));
  assert.ok(Number(rows.rows[0].receiptId) > 0);
  assert.equal(String(rows.rows[0].status), "matched");
});

test("la casella nome assente salva il nome manuale senza auto-associarlo", async () => {
  const clientId = await createClient("Lucia Nome Manuale Web");
  aiResponses.push(
    bankTransferJson({
      payerName: null,
      date: "2026-11-06",
      trn: "TRN-SHARED-HTTP-MANUAL-1",
    }),
  );
  const token = await shared.getSharedReceiptUploadToken();
  const form = new FormData();
  form.set("privacyAcknowledged", "1");
  form.set("competenceMonth", "2026-11");
  form.set("note", "Nome manuale via form pubblico");
  form.set("nameNotOnDocument", "1");
  form.set("manualClientName", "Lucia Nome Manuale Web");
  form.set(
    "file",
    new Blob([JPEG], { type: "image/jpeg" }),
    "bonifico-senza-nome.jpg",
  );
  const response = await fetch(
    `${baseUrl}/invia-bonifico/${encodeURIComponent(token)}`,
    {
      method: "POST",
      body: form,
    },
  );
  assert.equal(response.status, 200);

  const rows = await store.exec(
    `SELECT id, status, nameNotOnDocument, declaredClientName,
            matchedClientId, receiptId, candidateClients
     FROM receipt_shared_submissions
     WHERE note = ?
     ORDER BY id DESC
     LIMIT 1`,
    ["Nome manuale via form pubblico"],
  );
  assert.equal(rows.rows.length, 1);
  const row = rows.rows[0];
  assert.equal(String(row.status), "needs_review");
  assert.equal(Number(row.nameNotOnDocument), 1);
  assert.equal(String(row.declaredClientName), "Lucia Nome Manuale Web");
  assert.equal(row.matchedClientId, null);
  assert.equal(row.receiptId, null);
  const candidates = JSON.parse(String(row.candidateClients || "[]"));
  assert.equal(Number(candidates[0].id), Number(clientId));
});

test("nome letto con alta confidenza associa automaticamente il cliente", async () => {
  const clientId = await createClient("Mario Rossi Condiviso");
  const submissionId = await createSubmission();
  aiResponses.push(
    bankTransferJson({
      payerName: "ROSSI CONDIVISO MARIO",
      date: "2026-07-06",
    }),
  );

  const result = await shared.analyzeAndRouteSharedReceiptSubmission({
    submissionId,
    actor: { userId: null, username: "test_portal" },
  });
  assert.equal(result.ok, true);
  assert.equal(result.matched, true);

  const submission = await shared.getSharedReceiptSubmission(submissionId);
  assert.equal(submission.status, "matched");
  assert.equal(submission.matchStatus, "auto_matched");
  assert.equal(Number(submission.matchedClientId), Number(clientId));
  assert.ok(Number(submission.receiptId) > 0);

  const receipt = await store.getPaymentReceiptById(submission.receiptId, {
    includeFile: false,
  });
  assert.equal(Number(receipt.clientId), Number(clientId));
  assert.equal(receipt.competenceMonth, "2026-07");
  assert.equal(
    Number(
      receipt.extractionMetadata &&
        receipt.extractionMetadata.clientAssociation &&
        receipt.extractionMetadata.clientAssociation.sharedSubmissionId,
    ),
    Number(submissionId),
  );
});

test("nome dichiarato dal cliente resta in attesa finché lo studio non conferma", async () => {
  const clientId = await createClient("Giulia Manuale");
  const submissionId = await createSubmission({
    competenceMonth: "2026-08",
    nameNotOnDocument: true,
    declaredClientName: "Giulia Manuale",
  });
  aiResponses.push(
    bankTransferJson({
      payerName: null,
      date: "2026-08-06",
      trn: "TRN-SHARED-MANUAL-1",
    }),
  );

  const analyzed = await shared.analyzeAndRouteSharedReceiptSubmission({
    submissionId,
    actor: { userId: null, username: "test_portal" },
  });
  assert.equal(analyzed.ok, true);
  assert.equal(analyzed.matched, false);

  const pending = await shared.getSharedReceiptSubmission(submissionId);
  assert.equal(pending.status, "needs_review");
  assert.equal(pending.matchStatus, "manual_confirmation_required");
  assert.equal(pending.receiptId, null);
  assert.equal(Number(pending.candidateClients[0].id), Number(clientId));

  const confirmed = await shared.confirmSharedReceiptSubmissionClient({
    submissionId,
    clientId,
    replaceExisting: false,
    actor: { userId: null, username: "admin_test" },
  });
  assert.equal(confirmed.ok, true);

  const completed = await shared.getSharedReceiptSubmission(submissionId);
  assert.equal(completed.status, "matched");
  assert.equal(completed.matchStatus, "admin_confirmed");
  assert.equal(Number(completed.matchedClientId), Number(clientId));
  assert.ok(Number(completed.receiptId) > 0);
  assert.equal(completed.reviewedByUsername, "admin_test");
});

test("una ricevuta dello stesso mese richiede una sostituzione esplicita", async () => {
  const clientId = await createClient("Cliente Sostituzione Condivisa");
  const firstSubmissionId = await createSubmission({
    competenceMonth: "2026-12",
  });
  aiResponses.push(
    bankTransferJson({
      payerName: "CLIENTE SOSTITUZIONE CONDIVISA",
      date: "2026-11-23",
      trn: "TRN-SHARED-REPLACE-1",
    }),
  );
  const firstResult = await shared.analyzeAndRouteSharedReceiptSubmission({
    submissionId: firstSubmissionId,
    actor: { userId: null, username: "test_portal" },
  });
  assert.equal(firstResult.matched, true);
  const first = await shared.getSharedReceiptSubmission(firstSubmissionId);
  const firstPayments = await store.getPaymentsByMonth("2026-12");
  const payment = firstPayments.find((row) => Number(row.clientId) === Number(clientId));
  assert.equal(payment?.date, "2026-11-23");

  const secondSubmissionId = await createSubmission({
    competenceMonth: "2026-12",
    nameNotOnDocument: true,
    declaredClientName: "Cliente Sostituzione Condivisa",
  });
  aiResponses.push(
    bankTransferJson({
      payerName: null,
      date: "2026-11-24",
      trn: "TRN-SHARED-REPLACE-2",
    }),
  );
  await shared.analyzeAndRouteSharedReceiptSubmission({
    submissionId: secondSubmissionId,
    actor: { userId: null, username: "test_portal" },
  });

  const blocked = await shared.confirmSharedReceiptSubmissionClient({
    submissionId: secondSubmissionId,
    clientId,
    replaceExisting: false,
    actor: { userId: null, username: "admin_test" },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "receipt_duplicate_month");
  assert.equal(blocked.requiresReplace, true);

  const replaced = await shared.confirmSharedReceiptSubmissionClient({
    submissionId: secondSubmissionId,
    clientId,
    replaceExisting: true,
    actor: { userId: null, username: "admin_test" },
  });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.replaced, true);
  assert.equal(Number(replaced.receiptId), Number(first.receiptId));
  const novemberPayments = await store.getPaymentsByMonth("2026-11");
  const decemberPayments = await store.getPaymentsByMonth("2026-12");
  assert.equal(novemberPayments.some((row) => Number(row.clientId) === Number(clientId)), false);
  const movements = decemberPayments.filter((row) => Number(row.clientId) === Number(clientId));
  assert.equal(movements.length, 1);
  assert.equal(movements[0].id, payment.id);
  assert.equal(movements[0].date, "2026-11-24");
});

test("il link unico registra quota ordinaria e rata promozionale senza sostituire ricevute", async () => {
  const clientId = await createClient("Cliente Quota Promozionale");
  const actor = { username: "test_portal" };
  const campaign = (await store.promotions.listPromotions()).find(row => row.code === "campagna-demo-2026");
  if (campaign.status === "draft") await store.promotions.setPromotionStatus(campaign.id, "active", campaign.revision, actor);
  const detail = await store.promotions.getPromotion(campaign.id);
  const offer = detail.offers.find(row => row.terms.audience === "matwork" && row.terms.priceCents === 13500);
  const registration = await store.promotions.registerPromotion({
    offerId: offer.id, clientId, planCode: offer.terms.plans[0].code,
    joinedOn: "2026-11-24", exceptionReason: "Fixture Campagna Demo",
  }, actor);
  const submit = async (filename, amount, trn) => {
    const submissionId = await createSubmission({
      filename, competenceMonth: "2027-01", fileBuffer: Buffer.concat([JPEG, Buffer.from(filename)]),
    });
    const analysis = bankTransferJson({ payerName: "CLIENTE QUOTA PROMOZIONALE", date: "2026-11-24", amount, trn });
    analysis.payer.iban = "IT00Z0000000000000000999999";
    aiResponses.push(analysis);
    const result = await shared.analyzeAndRouteSharedReceiptSubmission({ submissionId, actor });
    assert.equal(result.matched, true, JSON.stringify(result));
    return shared.getSharedReceiptSubmission(submissionId);
  };

  const standard = await submit("quota-ordinaria.jpg", 50, "TRN-REGULAR-PROMO-1");
  const standardReceipt = await store.getPaymentReceiptById(standard.receiptId);
  assert.ok(standardReceipt?.linkedPaymentId, standardReceipt?.reviewReason);
  const promo = await submit("rata-distinta.jpg", 135, "TRN-REGULAR-PROMO-2");
  assert.notEqual(standard.receiptId, promo.receiptId);
  assert.equal((await store.findLatestPaymentReceiptByClientMonth(clientId, "2027-01")).id, standard.receiptId);
  const join = (await store.promotions.getPromotion(campaign.id)).joins.find(row => row.id === registration.id);
  assert.equal(join.installments[0].receiptId, promo.receiptId);
  const payments = (await store.getPaymentsByMonth("2027-01")).filter(row => row.clientId === clientId);
  assert.deepEqual(payments.map(row => row.amountCents).sort((a, b) => a - b), [5000, 13500]);
  assert.ok(payments.some(row => row.id === join.installments[0].paymentId && row.promotionName === offer.terms.name));
});

test("nomi anagrafici duplicati non vengono mai associati automaticamente", async () => {
  ambiguousClientId = await createClient("Anna Verdi Duplicata");
  await createClient("Anna Verdi Duplicata");
  const submissionId = await createSubmission({
    competenceMonth: "2026-09",
  });
  ambiguousSubmissionId = Number(submissionId);
  aiResponses.push(
    bankTransferJson({
      payerName: "ANNA VERDI DUPLICATA",
      date: "2026-09-06",
      trn: "TRN-SHARED-AMBIGUOUS-1",
    }),
  );

  const result = await shared.analyzeAndRouteSharedReceiptSubmission({
    submissionId,
    actor: { userId: null, username: "test_portal" },
  });
  assert.equal(result.ok, true);
  assert.equal(result.matched, false);

  const submission = await shared.getSharedReceiptSubmission(submissionId);
  assert.equal(submission.status, "needs_review");
  assert.equal(submission.matchStatus, "ambiguous_or_low_confidence");
  assert.equal(submission.receiptId, null);
  assert.equal(submission.candidateClients.length >= 2, true);
});

async function loginAsAdmin() {
  const loginBody = new URLSearchParams({
    username: "admin_shared_receipt",
    password: "admin-shared-password",
  });
  const login = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: loginBody,
    redirect: "manual",
  });
  assert.equal(login.status, 302);
  const setCookies =
    typeof login.headers.getSetCookie === "function"
      ? login.headers.getSetCookie()
      : [login.headers.get("set-cookie")].filter(Boolean);
  const cookie = setCookies
    .flatMap((value) => String(value || "").split(/,(?=\s*session(?:\.sig)?=)/))
    .map((value) => value.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
  assert.ok(cookie);
  return cookie;
}

test("la dashboard admin espone il link unico e la coda manuale", async () => {
  const cookie = await loginAsAdmin();
  const response = await fetch(`${baseUrl}/bonifici`, {
    headers: { cookie },
    redirect: "manual",
  });
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /Link unico per inviare i bonifici/);
  assert.match(html, /Copia link unico/);
  assert.match(html, /Bonifici in analisi o da verificare/);
  assert.match(html, /Verifica e associa/);
  assert.doesNotMatch(html, /Ricevute dal link unico|bonifico-portale\.jpg/);

  const filePath = `/bonifici/submissions/${ambiguousSubmissionId}/file`;
  assert.ok(html.includes(filePath));
  const privateFile = await fetch(baseUrl + filePath, { redirect: "manual" });
  assert.equal(privateFile.status, 302);
  const file = await fetch(baseUrl + filePath, { headers: { cookie } });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), JPEG);

  const reviewResponse = await fetch(
    `${baseUrl}/bonifici/submissions/${ambiguousSubmissionId}/review`,
    {
      headers: { cookie },
      redirect: "manual",
    },
  );
  const reviewHtml = await reviewResponse.text();
  assert.equal(reviewResponse.status, 200);
  assert.match(reviewHtml, /Associa bonifico a un cliente/);
  assert.match(reviewHtml, /ANNA VERDI DUPLICATA/);
  assert.match(reviewHtml, /Piu clienti hanno una corrispondenza simile/);

  const assignBody = new URLSearchParams({
    clientId: String(ambiguousClientId),
    month: "2026-09",
    returnTo: "/bonifici",
  });
  const assignResponse = await fetch(
    `${baseUrl}/bonifici/submissions/${ambiguousSubmissionId}/assign`,
    {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: assignBody,
      redirect: "manual",
    },
  );
  assert.equal(assignResponse.status, 302);
  const assigned = await shared.getSharedReceiptSubmission(
    ambiguousSubmissionId,
  );
  assert.equal(assigned.status, "matched");
  assert.equal(Number(assigned.matchedClientId), Number(ambiguousClientId));
  assert.ok(Number(assigned.receiptId) > 0);

  const filtered = await fetch(
    `${baseUrl}/bonifici?month=2025-01&boardStatus=missing&q=nessun-risultato`,
    { headers: { cookie } },
  );
  const filteredHtml = await filtered.text();
  assert.equal(filtered.status, 200);
  assert.ok(!filteredHtml.includes(filePath));
});

async function postPublicPdf(pdf, filename, month) {
  const token = await shared.getSharedReceiptUploadToken();
  const form = new FormData();
  form.set("privacyAcknowledged", "1");
  form.set("competenceMonth", month);
  form.set("file", new Blob([pdf], { type: "application/pdf" }), filename);
  const response = await fetch(`${baseUrl}/invia-bonifico/${token}`, {
    method: "POST",
    headers: { accept: "application/json" },
    body: form,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
}

async function getBoard(cookie, query) {
  const response = await fetch(`${baseUrl}/bonifici?${new URLSearchParams(query)}`, { headers: { cookie } });
  assert.equal(response.status, 200);
  return response.text();
}

test("il primo PDF dal link appare durante l'analisi e poi genera il pagamento", async () => {
  const clientId = await createClient("Irene Primo Invio");
  const month = "2026-09";
  const filename = "primo-invio-inedito.pdf";
  const pdf = await samplePdf();
  const cookie = await loginAsAdmin();
  const model = Promise.withResolvers();
  aiResponses.push(model.promise);
  let filePath;
  try {
    await postPublicPdf(pdf, filename, month);
    const submission = (await shared.listPendingSharedReceiptSubmissions()).find(row => row.filename === filename);
    assert.equal(submission.status, "processing");
    filePath = `/bonifici/submissions/${submission.id}/file`;
    const board = await getBoard(cookie, { month: "2024-01", q: "nessun-risultato" });
    assert.match(board, /primo-invio-inedito\.pdf[\s\S]*?In analisi/);
    assert.ok(board.includes(filePath));
    const file = await fetch(baseUrl + filePath, { headers: { cookie } });
    assert.equal(file.status, 200);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
  } finally {
    model.resolve(bankTransferJson({ payerName: "Irene Primo Invio", date: "2026-09-19" }));
    await drainReceiptUploadTasks();
  }
  const receipt = await store.findLatestPaymentReceiptByClientMonth(clientId, month);
  assert.ok(receipt?.linkedPaymentId, receipt?.reviewReason);
  const payments = await store.getPaymentsByClientId(clientId);
  assert.equal(payments.length, 1);
  assert.equal(Number(payments[0].id), receipt.linkedPaymentId);
  assert.equal(Number(payments[0].amountCents), 5000);
  const board = await getBoard(cookie, { month, q: "Irene Primo Invio", boardStatus: "uploaded" });
  assert.match(board, /Irene Primo Invio/);
  assert.ok(board.includes(`/bonifici/receipts/${receipt.id}/review`));
  assert.ok(!board.includes(filePath));
  const paymentList = await fetch(`${baseUrl}/payments?month=${month}`, { headers: { cookie } });
  assert.equal(paymentList.status, 200);
  assert.match(await paymentList.text(), /Irene Primo Invio/);
});

test("il primo PDF non analizzabile resta in Bonifici da verificare", async () => {
  const pdf = await samplePdf(10);
  const filename = "primo-invio-da-verificare.pdf";
  await postPublicPdf(pdf, filename, "2026-09");
  await drainReceiptUploadTasks();
  const submission = (await shared.listPendingSharedReceiptSubmissions()).find(row => row.filename === filename);
  assert.equal(submission.status, "needs_review");
  const cookie = await loginAsAdmin();
  const board = await getBoard(cookie, { month: "2024-01", q: "nessun-risultato" });
  assert.match(board, /primo-invio-da-verificare\.pdf[\s\S]*?Da verificare/);
  assert.ok(board.includes(`/bonifici/submissions/${submission.id}/review`));
  const file = await fetch(`${baseUrl}/bonifici/submissions/${submission.id}/file`, { headers: { cookie } });
  assert.equal(file.status, 200);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
});

test("il PDF sostituito resta disponibile in Bonifici dopo il reinvio", async () => {
  const clientId = await createClient("Paolo Invio PDF");
  const pdf = await samplePdf();
  const filename = "bonifico-portale.pdf";
  aiResponses.push(bankTransferJson({ payerName: "Paolo Invio PDF", date: "2026-08-06" }));
  await postPublicPdf(pdf, filename, "2026-08");
  await drainReceiptUploadTasks();

  const receipt = await store.findLatestPaymentReceiptByClientMonth(clientId, "2026-08");
  assert.ok(receipt);

  const replacement = await samplePdf(1, ["PDF sostitutivo"]);
  assert.equal(await store.replacePaymentReceiptUpload(receipt.id, {
    filename: "bonifico-sostitutivo.pdf",
    mimeType: "application/pdf",
    fileBase64: replacement.toString("base64"),
    competenceMonth: "2026-08",
  }), true);
  await postPublicPdf(pdf, filename, "2026-08");
  await drainReceiptUploadTasks();

  const replay = (await shared.listPendingSharedReceiptSubmissions()).find(row => row.filename === filename);
  assert.equal(replay.status, "needs_review");
  assert.equal((await shared.getSharedReceiptSubmission(replay.id)).receiptId, null);
  const cookie = await loginAsAdmin();
  const filePath = `/bonifici/submissions/${replay.id}/file`;
  assert.ok((await getBoard(cookie, { month: "2025-01", boardStatus: "missing" })).includes(`/bonifici/submissions/${replay.id}/review`));
  const file = await fetch(baseUrl + filePath, { headers: { cookie } });
  assert.equal(file.status, 200);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
  const current = await store.getPaymentReceiptById(receipt.id, { includeFile: true });
  assert.deepEqual(Buffer.from(current.fileBase64, "base64"), replacement);
});

test("il portale mostra un percorso leggibile e il campo nome condizionale", () => {
  const view = fs.readFileSync(
    path.join(__dirname, "../views/receipts/upload.ejs"),
    "utf8",
  );
  assert.match(view, /Segui i passaggi qui sotto/);
  assert.match(view, /Controlla il tuo nome/);
  assert.match(
    view,
    /Nel documento NON si vedono il mio nome e cognome/,
  );
  assert.match(view, /name="manualClientName"/);
  assert.match(view, /Useremo il nome che scrivi per riconoscere correttamente il tuo bonifico/);
  assert.match(view, /Prima scegli la foto o il PDF/);
});

test("24 invii simultanei dello stesso documento producono una sola analisi", async () => {
  const payload = {
    fileBuffer: Buffer.from("ricevuta sintetica concorrenza"),
    mimeType: "image/jpeg", competenceMonth: "2026-01",
  };
  const ids = await Promise.all(Array.from({ length: 24 }, () => shared.createSharedReceiptSubmission(payload)));
  assert.equal(new Set(ids).size, 1);
  aiResponses.push(bankTransferJson({ payerName: "Senza Associazione", date: "2026-01-03" }));
  const runs = await Promise.all(ids.map(submissionId => shared.analyzeAndRouteSharedReceiptSubmission({ submissionId })));
  assert.equal(runs.filter(run => !run.skipped).length, 1);
});

test("un reinvio riporta in revisione l'originale se la ricevuta associata è stata rimossa", async () => {
  const clientId = await createClient("Cliente Reinvio Dopo Rimozione");
  const payload = {
    filename: "reinvio.pdf",
    mimeType: "application/pdf",
    fileBuffer: Buffer.from("%PDF-1.4\nTest reinvio"),
    competenceMonth: "2026-02",
  };
  const submissionId = await shared.createSharedReceiptSubmission(payload);
  const assigned = await shared.confirmSharedReceiptSubmissionClient({ submissionId, clientId });
  assert.equal(assigned.ok, true);
  assert.equal(await shared.createSharedReceiptSubmission(payload), submissionId);
  assert.equal((await shared.getSharedReceiptSubmission(submissionId)).status, "matched");

  await store.deleteReceipt(assigned.receiptId);
  const removed = await shared.getSharedReceiptSubmission(submissionId);
  assert.equal(removed.receiptId, null);
  assert.equal(removed.status, "matched");
  const ids = await Promise.all(Array.from({ length: 4 }, () => shared.createSharedReceiptSubmission(payload)));
  assert.deepEqual(ids, Array(4).fill(submissionId));
  const replay = await shared.getSharedReceiptSubmission(submissionId, { includeFile: true });
  assert.equal(replay.status, "needs_review");
  assert.equal(replay.createdAt, removed.createdAt);
  assert.match(replay.matchReason, /reinviato dopo la rimozione/);
  assert.deepEqual(Buffer.from(replay.fileBase64, "base64"), payload.fileBuffer);
  assert.equal((await shared.analyzeAndRouteSharedReceiptSubmission({ submissionId })).skipped, true);
  assert.equal(await store.findLatestPaymentReceiptByClientMonth(clientId, payload.competenceMonth), null);
});

test("un reinvio identico di un bonifico scartato non riceve una conferma", async () => {
  const form = new FormData();
  form.set("privacyAcknowledged", "1");
  form.set("competenceMonth", "2026-04");
  const payload = {
    mimeType: "application/pdf",
    fileBuffer: Buffer.from("%PDF-1.4\nTest scartato"),
    competenceMonth: "2026-04",
  };
  const submissionId = await shared.createSharedReceiptSubmission(payload);
  await shared.rejectSharedReceiptSubmission({ submissionId, reason: "Scartato nel test" });
  form.set("file", new Blob([payload.fileBuffer], { type: payload.mimeType }), "scartato.pdf");
  const token = await shared.getSharedReceiptUploadToken();
  const response = await fetch(`${baseUrl}/invia-bonifico/${token}`, {
    method: "POST",
    headers: { accept: "application/json" },
    body: form,
  });
  assert.equal(response.status, 409);
  assert.match(await response.text(), /Lo studio ha già scartato questo invio/);
  assert.equal((await shared.getSharedReceiptSubmission(submissionId)).status, "rejected");
});

test("il recupero svuota più lotti e rispetta il rinvio dopo un errore temporaneo", async () => {
  const ids = await Promise.all(Array.from({ length: 11 }, (_, i) =>
    shared.createSharedReceiptSubmission({
      fileBuffer: Buffer.from("lotto sintetico " + i),
      mimeType: "image/jpeg", competenceMonth: "2026-03",
    })));
  const retryId = ids.pop();
  // No response in the fake provider simulates a transient transport failure.
  const failed = await shared.analyzeAndRouteSharedReceiptSubmission({ submissionId: retryId });
  assert.equal(failed.deferred, true);
  assert.equal((await shared.analyzeAndRouteSharedReceiptSubmission({ submissionId: retryId })).skipped, true);
  for (const id of ids) aiResponses.push(bankTransferJson({ payerName: "Assente " + id }));
  const processed = [];
  await shared.recoverSharedReceipts({ onProcessed: ({ submissionId }) => processed.push(submissionId) });
  assert.deepEqual(processed.sort((a,b) => a-b), ids.sort((a,b) => a-b));
  await store.exec("UPDATE receipt_shared_submissions SET retryAt = NULL WHERE id = ?", [retryId]);
  aiResponses.push(bankTransferJson({ payerName: "Assente" }));
  assert.equal(await shared.recoverSharedReceipts(), 1);
  assert.equal((await shared.getSharedReceiptSubmission(retryId)).status, "needs_review");
});

test("dopo un caricamento la ripresa attende il tentativo rinviato senza aspettare il cron", async () => {
  const submissionId = await createSubmission({ fileBuffer: Buffer.from("ripresa rinviata " + Date.now()) });
  await store.exec("UPDATE receipt_shared_submissions SET retryAt = ? WHERE id = ?",
    [new Date(Date.now() + 300).toISOString(), submissionId]);
  assert.equal(await shared.recoverSharedReceipts(), 0);
  aiResponses.push(bankTransferJson({ payerName: "Assente ripresa" }));
  assert.equal(await shared.recoverSharedReceipts({ budgetMs: 40_000, waitForRetries: true }), 1);
  assert.equal((await shared.getSharedReceiptSubmission(submissionId)).status, "needs_review");
});

test("IP e browser degli invii vengono cancellati dopo 6 mesi", async () => {
  const submissionId = await createSubmission({ fileBuffer: Buffer.from("vecchio invio " + Date.now()) });
  const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
  await store.exec("UPDATE receipt_shared_submissions SET createdAt = ?, updatedAt = ?, status = 'rejected' WHERE id = ?",
    [old, old, submissionId]);
  const recent = await createSubmission({ fileBuffer: Buffer.from("invio recente " + Date.now()) });
  assert.ok(await shared.purgeUploadNetworkData() >= 2);
  const purged = await shared.getSharedReceiptSubmission(submissionId, { includeFile: true });
  assert.equal(purged.ip, "");
  assert.equal(purged.userAgent, "");
  assert.equal(purged.fileBase64, "");
  assert.ok(purged.fileSha256);
  const kept = await shared.getSharedReceiptSubmission(recent, { includeFile: true });
  assert.equal(kept.ip, "127.0.0.1");
  assert.ok(kept.fileBase64);
});
