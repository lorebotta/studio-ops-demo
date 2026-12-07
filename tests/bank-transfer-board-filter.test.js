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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-bank-transfer-filter-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "bank-transfer-filter-secret";
process.env.ADMIN_USERNAME = "admin_bt_filter";
process.env.STAFF_USERNAME = "staff_bt_filter";
process.env.ADMIN_PASSWORD = "admin-filter-password";
process.env.STAFF_PASSWORD = "staff-filter-password";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

for (const mod of ["../src/store", "../src/auth", "../src/bankTransferService"]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");
const { getBankTransferBoard } = require("../src/bankTransferService");

async function createClient(overrides = {}) {
  const now = new Date().toISOString();
  return store.insertClient({
    fullName: String(overrides.fullName || "Cliente"),
    phone: String(overrides.phone || ""),
    email: String(overrides.email || ""),
    status: String(overrides.status || "active"),
    trialType: String(overrides.trialType || "none"),
    service: String(overrides.service || "matwork"),
    instructor: String(overrides.instructor || "aurora"),
    planKind: String(overrides.planKind || "monthly"),
    startDate: String(overrides.startDate || "2026-01-01"),
    endDate: String(overrides.endDate || ""),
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

async function addPreviousMonthPayment(clientId, month, method = "transfer") {
  const previousMonth = dayjs(`${month}-01`).subtract(1, "month").format("YYYY-MM");
  return store.insertPayment({
    clientId: Number(clientId),
    date: `${previousMonth}-05`,
    amountCents: 5500,
    method: String(method),
    service: "matwork",
    instructor: "aurora",
    notes: `pagamento-precedente-${method}-${previousMonth}`,
    createdAt: new Date().toISOString(),
  });
}

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();
});

test.after(async () => {
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("board filtra correttamente uploaded/missing/receipt_missing/excluded", async () => {
  const today = dayjs();
  const month = today.format("YYYY-MM");
  const endDate = today.add(20, "day").format("YYYY-MM-DD");

  const uploadedId = await createClient({
    fullName: "Filtro Upload",
    status: "active",
    endDate,
  });
  const missingId = await createClient({
    fullName: "Filtro Missing",
    status: "active",
    endDate,
  });
  const receiptMissingId = await createClient({
    fullName: "Filtro Receipt Missing",
    status: "active",
    endDate,
  });
  const excludedId = await createClient({
    fullName: "Filtro Excluded",
    status: "active",
    endDate,
  });

  await store.insertPayment({
    clientId: Number(uploadedId),
    date: `${month}-08`,
    amountCents: 5500,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: "pagamento con bonifico e ricevuta",
    createdAt: new Date().toISOString(),
  });

  await store.insertReceipt({
    clientId: Number(uploadedId),
    filename: "ricevuta.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("dummy-pdf-content").toString("base64"),
    note: "",
    createdAt: `${month}-08T10:30:00.000Z`,
  });

  await store.insertPayment({
    clientId: Number(receiptMissingId),
    date: `${month}-10`,
    amountCents: 5500,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: "pagamento bonifico senza ricevuta",
    createdAt: new Date().toISOString(),
  });

  await store.insertPayment({
    clientId: Number(excludedId),
    date: `${month}-12`,
    amountCents: 5500,
    method: "card",
    service: "matwork",
    instructor: "aurora",
    notes: "pagamento non bonifico",
    createdAt: new Date().toISOString(),
  });

  const uploadedBoard = await getBankTransferBoard({
    month,
    q: "",
    sort: "name_asc",
    boardStatus: "uploaded",
  });
  assert.equal(uploadedBoard.counters.totalExpected, 4);
  assert.equal(uploadedBoard.counters.uploaded, 1);
  assert.equal(uploadedBoard.counters.missing, 1);
  assert.equal(uploadedBoard.counters.receiptMissing, 1);
  assert.equal(uploadedBoard.counters.excluded, 1);
  assert.deepEqual(
    uploadedBoard.rows.map((r) => String(r.client.fullName)),
    ["Filtro Upload"],
  );
  assert.equal(uploadedBoard.rows[0].boardStatus, "uploaded");

  const missingBoard = await getBankTransferBoard({
    month,
    q: "",
    sort: "name_asc",
    boardStatus: "missing",
  });
  assert.deepEqual(
    missingBoard.rows.map((r) => String(r.client.fullName)),
    ["Filtro Missing"],
  );
  assert.equal(missingBoard.rows[0].boardStatus, "missing");

  const receiptMissingBoard = await getBankTransferBoard({
    month,
    q: "",
    sort: "name_asc",
    boardStatus: "receipt_missing",
  });
  assert.deepEqual(
    receiptMissingBoard.rows.map((r) => String(r.client.fullName)),
    ["Filtro Receipt Missing"],
  );
  assert.equal(receiptMissingBoard.rows[0].boardStatus, "receipt_missing");

  assert.equal(Number(missingId) > 0, true);
});

test("board considera caricato anche il cliente con bonifico condiviso collegato", async () => {
  const today = dayjs();
  const month = today.format("YYYY-MM");
  const endDate = today.add(20, "day").format("YYYY-MM-DD");

  const uploaderId = await createClient({
    fullName: "Filtro Condiviso Uploader",
    status: "active",
    endDate,
  });
  const beneficiaryId = await createClient({
    fullName: "Filtro Condiviso Beneficiario",
    status: "active",
    endDate,
  });
  await addPreviousMonthPayment(uploaderId, month);
  await addPreviousMonthPayment(beneficiaryId, month);

  const receiptId = await store.insertReceipt({
    clientId: Number(uploaderId),
    filename: "bonifico-condiviso.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("dummy-shared-transfer").toString("base64"),
    note: "",
    createdAt: `${month}-13T10:15:00.000Z`,
  });

  const paymentId = await store.insertPayment({
    clientId: Number(beneficiaryId),
    date: `${month}-13`,
    amountCents: 6000,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: "bonifico condiviso",
    createdAt: new Date().toISOString(),
  });

  const linked = await store.linkPaymentToReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(paymentId),
    actor: { userId: 1, username: "admin" },
  });
  assert.equal(linked && linked.ok, true);

  const board = await getBankTransferBoard({
    month,
    q: "Filtro Condiviso",
    sort: "name_asc",
    boardStatus: "all",
  });

  const byName = new Map(board.rows.map((r) => [String(r.client.fullName), r]));
  assert.equal(byName.has("Filtro Condiviso Uploader"), true);
  assert.equal(byName.has("Filtro Condiviso Beneficiario"), true);

  const beneficiaryRow = byName.get("Filtro Condiviso Beneficiario");
  assert.equal(beneficiaryRow.boardStatus, "uploaded");
  assert.equal(beneficiaryRow.receiptCoverageSource, "linked_payment_shared");
  assert.equal(Number(beneficiaryRow.receipt && beneficiaryRow.receipt.id), Number(receiptId));
  assert.equal(
    Number(beneficiaryRow.receipt && beneficiaryRow.receipt.sourceClientId),
    Number(uploaderId),
  );
});

test("board caricati filtra per stato verifica", async () => {
  const today = dayjs();
  const month = today.format("YYYY-MM");
  const endDate = today.add(20, "day").format("YYYY-MM-DD");

  const verifiedClientId = await createClient({
    fullName: "Filtro Review Verificato",
    status: "active",
    endDate,
  });
  const toReviewClientId = await createClient({
    fullName: "Filtro Review Da Verificare",
    status: "active",
    endDate,
  });
  await addPreviousMonthPayment(verifiedClientId, month);
  await addPreviousMonthPayment(toReviewClientId, month);
  for (const clientId of [verifiedClientId, toReviewClientId]) {
    await store.insertPayment({
      clientId: Number(clientId),
      date: `${month}-10`,
      amountCents: 5500,
      method: "transfer",
      service: "matwork",
      instructor: "aurora",
      notes: "pagamento caricato per revisione",
      createdAt: new Date().toISOString(),
    });
  }

  const verifiedReceiptId = await store.insertReceipt({
    clientId: Number(verifiedClientId),
    filename: "verified.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("verified-content").toString("base64"),
    note: "",
    createdAt: `${month}-10T08:30:00.000Z`,
  });
  await store.updatePaymentReceiptFields(Number(verifiedReceiptId), {
    reviewStatus: "verified",
    reviewReason: "Verificato manualmente in test.",
  });

  await store.insertReceipt({
    clientId: Number(toReviewClientId),
    filename: "to-review.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("to-review-content").toString("base64"),
    note: "",
    createdAt: `${month}-10T09:30:00.000Z`,
  });

  const verifiedBoard = await getBankTransferBoard({
    month,
    q: "Filtro Review",
    sort: "name_asc",
    boardStatus: "uploaded",
    uploadedReview: "verified",
  });
  assert.equal(verifiedBoard.boardStatus, "uploaded");
  assert.equal(verifiedBoard.uploadedReview, "verified");
  assert.equal(verifiedBoard.counters.uploaded, 2);
  assert.equal(verifiedBoard.counters.uploadedVerified, 1);
  assert.equal(verifiedBoard.counters.uploadedToReview, 1);
  assert.deepEqual(
    verifiedBoard.rows.map((r) => String(r.client.fullName)),
    ["Filtro Review Verificato"],
  );

  const toReviewBoard = await getBankTransferBoard({
    month,
    q: "Filtro Review",
    sort: "name_asc",
    boardStatus: "uploaded",
    uploadedReview: "to_review",
  });
  assert.equal(toReviewBoard.boardStatus, "uploaded");
  assert.equal(toReviewBoard.uploadedReview, "to_review");
  assert.deepEqual(
    toReviewBoard.rows.map((r) => String(r.client.fullName)),
    ["Filtro Review Da Verificare"],
  );
});

test("board caricati filtra le ricevute sostituite dal cliente", async () => {
  const today = dayjs();
  const month = today.format("YYYY-MM");
  const endDate = today.add(20, "day").format("YYYY-MM-DD");

  const replacedClientId = await createClient({
    fullName: "Filtro Review Sostituito",
    status: "active",
    endDate,
  });
  const normalClientId = await createClient({
    fullName: "Filtro Review Normale",
    status: "active",
    endDate,
  });
  await addPreviousMonthPayment(replacedClientId, month);
  await addPreviousMonthPayment(normalClientId, month);
  for (const clientId of [replacedClientId, normalClientId]) {
    await store.insertPayment({
      clientId: Number(clientId),
      date: `${month}-11`,
      amountCents: 5500,
      method: "transfer",
      service: "matwork",
      instructor: "aurora",
      notes: "pagamento caricato per test ricevuta sostituita",
      createdAt: new Date().toISOString(),
    });
  }

  const replacedReceiptId = await store.insertReceipt({
    clientId: Number(replacedClientId),
    filename: "replaced.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("replaced-content").toString("base64"),
    note: "",
    createdAt: `${month}-11T08:30:00.000Z`,
  });
  await store.updatePaymentReceiptFields(Number(replacedReceiptId), {
    replacedAt: `${month}-11T09:00:00.000Z`,
    replacementCount: 1,
  });

  await store.insertReceipt({
    clientId: Number(normalClientId),
    filename: "normal.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("normal-content").toString("base64"),
    note: "",
    createdAt: `${month}-11T09:30:00.000Z`,
  });

  const replacedBoard = await getBankTransferBoard({
    month,
    q: "Filtro Review",
    sort: "name_asc",
    boardStatus: "uploaded",
    uploadedReview: "replaced",
  });
  assert.equal(replacedBoard.boardStatus, "uploaded");
  assert.equal(replacedBoard.uploadedReview, "replaced");
  assert.equal(replacedBoard.counters.uploadedReplaced, 1);
  assert.deepEqual(
    replacedBoard.rows.map((r) => String(r.client.fullName)),
    ["Filtro Review Sostituito"],
  );
});

test("board missing espone activity storico del link ricevute", async () => {
  const today = dayjs();
  const month = today.format("YYYY-MM");
  const endDate = today.add(20, "day").format("YYYY-MM-DD");

  const openedId = await createClient({
    fullName: "Filtro Activity Aperto",
    status: "active",
    endDate,
  });
  const startedId = await createClient({
    fullName: "Filtro Activity Avviato",
    status: "active",
    endDate,
  });
  await addPreviousMonthPayment(openedId, month);
  await addPreviousMonthPayment(startedId, month);

  await store.setClientUploadToken(Number(openedId), "tok_board_opened");
  await store.setClientUploadToken(Number(startedId), "tok_board_started");

  const openedLink = await store.getReceiptUploadLinkByClientId(Number(openedId));
  const startedLink = await store.getReceiptUploadLinkByClientId(Number(startedId));

  await store.touchReceiptUploadLinkLastUsed(Number(openedLink.id));
  await store.insertReceiptUploadAudit({
    linkId: Number(startedLink.id),
    clientId: Number(startedId),
    eventType: "upload_init_issued",
    filename: "started.pdf",
    mimeType: "application/pdf",
    sizeBytes: 321,
    objectKey: "",
    checksum: "",
    ip: "127.0.0.1",
    userAgent: "test",
    metadata: { source: "board-filter-test" },
  });

  const board = await getBankTransferBoard({
    month,
    q: "Filtro Activity",
    sort: "name_asc",
    boardStatus: "missing",
  });

  const byName = new Map(board.rows.map((row) => [String(row.client.fullName), row]));
  assert.equal(byName.get("Filtro Activity Aperto").receiptLinkActivity.stage, "opened");
  assert.equal(
    byName.get("Filtro Activity Avviato").receiptLinkActivity.stage,
    "upload_started",
  );
});
