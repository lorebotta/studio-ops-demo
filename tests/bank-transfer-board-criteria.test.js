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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-bank-transfer-board-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "bank-transfer-board-test-secret";
process.env.ADMIN_USERNAME = "admin_bt_board";
process.env.STAFF_USERNAME = "staff_bt_board";
process.env.ADMIN_PASSWORD = "admin-password-123";
process.env.STAFF_PASSWORD = "staff-password-123";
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

async function addPayment(clientId, month, method = "transfer") {
  return store.insertPayment({
    clientId: Number(clientId),
    date: `${month}-05`,
    amountCents: 5000,
    method: String(method),
    service: "matwork",
    instructor: "aurora",
    notes: `pagamento-${method}-${month}`,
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

test("board monitora attivi insoluti e storici, ed esclude chi paga con altro metodo", async () => {
  const today = dayjs();
  const month = today.format("YYYY-MM");
  const previousMonth = today.subtract(1, "month").format("YYYY-MM");
  const activeEnd = today.add(20, "day").format("YYYY-MM-DD");
  const expiredAfterFourteenDaysEnd = today.subtract(21, "day").format("YYYY-MM-DD");
  const expiredOldEnd = today.subtract(20, "day").format("YYYY-MM-DD");

  const paidCurrentOtherId = await createClient({
    fullName: "Atteso Pagato Carta",
    status: "active",
    endDate: activeEnd,
  });
  const expiredPaidPreviousId = await createClient({
    fullName: "Atteso Expired Pagato Precedente",
    status: "expired",
    endDate: expiredAfterFourteenDaysEnd,
  });
  const duePaidPreviousId = await createClient({
    fullName: "Atteso Mancante Pagato Precedente",
    status: "active",
    endDate: activeEnd,
  });
  const noPreviousId = await createClient({
    fullName: "Non Atteso Senza Precedente",
    status: "active",
    endDate: activeEnd,
  });
  await createClient({
    fullName: "Non Atteso Expired Old",
    status: "expired",
    endDate: expiredOldEnd,
  });
  await createClient({
    fullName: "Non Atteso Trial",
    status: "trial",
    trialType: "pilates",
    endDate: activeEnd,
  });
  await createClient({
    fullName: "Non Atteso Suspended",
    status: "suspended",
    endDate: activeEnd,
  });

  await addPayment(paidCurrentOtherId, previousMonth, "transfer");
  await addPayment(expiredPaidPreviousId, previousMonth, "transfer");
  await addPayment(duePaidPreviousId, previousMonth, "transfer");
  await addPayment(paidCurrentOtherId, month, "card");

  const board = await getBankTransferBoard({ month, q: "", sort: "name_asc" });

  assert.equal(board.counters.totalExpected, 4);
  assert.equal(board.counters.uploaded, 0);
  assert.equal(board.counters.receiptMissing, 0);
  assert.equal(board.counters.excluded, 1);
  assert.equal(board.counters.missing, 3);

  const byName = new Map(board.rows.map((r) => [String(r.client.fullName), r]));
  assert.equal(byName.has("Atteso Pagato Carta"), true);
  assert.equal(byName.has("Atteso Expired Pagato Precedente"), true);
  assert.equal(byName.has("Atteso Mancante Pagato Precedente"), true);
  assert.equal(byName.has("Non Atteso Senza Precedente"), true);
  assert.equal(byName.has("Non Atteso Expired Old"), false);
  assert.equal(byName.has("Non Atteso Trial"), false);
  assert.equal(byName.has("Non Atteso Suspended"), false);

  assert.equal(byName.get("Atteso Pagato Carta").boardStatus, "excluded");
  assert.equal(byName.get("Atteso Expired Pagato Precedente").boardStatus, "missing");
  assert.equal(byName.get("Atteso Mancante Pagato Precedente").boardStatus, "missing");
  assert.equal(byName.get("Non Atteso Senza Precedente").boardStatus, "missing");

  assert.equal(Number(paidCurrentOtherId) > 0, true);
  assert.equal(Number(expiredPaidPreviousId) > 0, true);
  assert.equal(Number(duePaidPreviousId) > 0, true);
  assert.equal(Number(noPreviousId) > 0, true);
});

test("board uploaded: un pagamento del mese collegato a una ricevuta del mese precedente risulta coperto", async () => {
  const clientId = await createClient({
    fullName: "Atteso Coperto da Bonifico Split",
    status: "active",
    endDate: "2026-12-31",
  });

  const marchPaymentId = await store.insertPayment({
    clientId: Number(clientId),
    date: "2026-03-30",
    amountCents: 1500,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: "quota marzo split",
    createdAt: new Date().toISOString(),
  });
  const aprilPaymentId = await store.insertPayment({
    clientId: Number(clientId),
    date: "2026-04-01",
    amountCents: 5000,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: "quota aprile split",
    createdAt: new Date().toISOString(),
  });

  const receiptId = await store.insertReceipt({
    clientId: Number(clientId),
    filename: "split-marzo-aprile.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("fake-pdf-split-board").toString("base64"),
    note: "bonifico unico per due mesi",
    createdAt: "2026-03-30T08:00:00.000Z",
    competenceMonth: "2026-03",
  });

  await store.updatePaymentReceiptFields(Number(receiptId), {
    linkedPaymentId: Number(marchPaymentId),
    reviewStatus: "verified",
    reviewReason: "Split marzo aprile verificato.",
  });
  await store.linkPaymentToReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(aprilPaymentId),
    actor: { userId: 1, username: process.env.ADMIN_USERNAME },
  });

  const board = await getBankTransferBoard({
    month: "2026-04",
    q: "",
    sort: "name_asc",
  });

  const row = board.rows.find(
    (item) => String(item.client && item.client.fullName) === "Atteso Coperto da Bonifico Split",
  );
  assert.ok(row);
  assert.equal(String(row.boardStatus || ""), "uploaded");
  assert.equal(Number(row.receipt && row.receipt.id ? row.receipt.id : 0), Number(receiptId));
});
