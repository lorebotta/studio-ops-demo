const { removeTestDirectory } = require("./remove-test-directory");
const { mockGroq } = require("./helpers/groq");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");


function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-receipt-links-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");
const originalGroqApiKey = process.env.GROQ_API_KEY;

process.env.BANK_TRANSFER_EXPECTED_BENEFICIARY_IBAN = "IT00Z0000000000000000000001";
process.env.BANK_TRANSFER_EXPECTED_BENEFICIARY_NAME = "ENTE DIMOSTRATIVO";
process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "receipt-link-tests-secret";
process.env.ADMIN_USERNAME = "admin_receipts";
process.env.STAFF_USERNAME = "staff_receipts";
process.env.ADMIN_PASSWORD = "admin-password-123";
process.env.STAFF_PASSWORD = "staff-password-123";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
process.env.RECEIPT_UPLOAD_POLICY = "multi";
delete process.env.GROQ_API_KEY;

for (const mod of ["../src/store", "../src/auth", "../server"]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");

let app = null;
let server = null;
let baseUrl = "";
let seededClientId = null;
let legacyToken = "";
let skipNetworkReason = "";

async function fetchText(pathname, opts = {}) {
  const response = await fetch(baseUrl + pathname, {
    method: opts.method || "GET",
    headers: opts.headers || {},
    body: opts.body,
    redirect: opts.redirect || "manual",
  });
  const text = await response.text();
  return { response, text };
}

async function fetchJson(pathname, payload) {
  const response = await fetch(baseUrl + pathname, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload || {}),
    redirect: "manual",
  });
  const json = await response.json().catch(() => ({}));
  return { response, json };
}

async function fetchMultipart(pathname, { fields = {}, file } = {}) {
  const form = new FormData();
  form.set("privacyAcknowledged", "1");
  for (const [key, value] of Object.entries(fields || {})) {
    form.set(String(key), String(value));
  }
  if (file) {
    const content = Buffer.isBuffer(file.content)
      ? file.content
      : Buffer.from(String(file.content || ""), "utf8");
    const blob = new Blob([content], {
      type: String(file.mimeType || "application/octet-stream"),
    });
    form.set(file.fieldName || "file", blob, file.filename || "upload.bin");
  }

  const response = await fetch(baseUrl + pathname, {
    method: "POST",
    body: form,
    redirect: "manual",
  });
  const text = await response.text();
  return { response, text };
}

async function createUploadClient({ legacy = false } = {}) {
  const marker = crypto.randomBytes(8).toString("hex");
  const clientId = await store.insertClient({
    fullName: `Cliente Upload ${marker}`,
    phone: `333${marker.slice(0, 7)}`,
    email: `upload-${marker}@example.test`,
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
  const token = `tok_${crypto.randomBytes(18).toString("base64url")}`;
  if (legacy) {
    await store.exec("UPDATE clients SET uploadToken = ? WHERE id = ?", [
      token,
      Number(clientId),
    ]);
    await store.exec("DELETE FROM receipt_upload_links WHERE client_id = ?", [
      Number(clientId),
    ]);
  } else {
    await store.setClientUploadToken(clientId, token);
  }
  return { clientId: Number(clientId), token };
}

const ONE_PIXEL_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a2f35d0000000049454e44ae426082",
  "hex",
);
const SMALL_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
const TRANSFER_PDF_50 = Buffer.from(
  "%PDF-1.4\nIMPORTO BONIFICO EUR 50,00\nDATA OPERAZIONE 06/03/2026\n%%EOF\n",
  "utf8",
);
const TRANSFER_PDF_60 = Buffer.from(
  "%PDF-1.4\nIMPORTO BONIFICO EUR 60,00\nDATA OPERAZIONE 07/03/2026\n%%EOF\n",
  "utf8",
);
const TRANSFER_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

function countFromRow(row) {
  return Number(row?.cnt || row?.CNT || 0);
}

function bankTransferAiJson({ amount = 50, date = "2026-03-06", trn, payer } = {}) {
  const suffix = trn || `TRN-UPLOAD-${crypto.randomBytes(6).toString("hex")}`;
  return {
    document_type: "bank_transfer_receipt",
    is_bank_transfer_receipt: true,
    bank_name: "Banca Test",
    payer: {
      name: payer || "Cliente Upload Test",
      iban: `IT00Z00000000000000${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
      evidence_text: "Ordinante Cliente Upload Test",
    },
    beneficiary: {
      name: "ENTE DIMOSTRATIVO",
      iban: "IT00Z0000000000000000000001",
      evidence_text: "Beneficiario ENTE DIMOSTRATIVO",
    },
    amount: {
      value: amount,
      currency: "EUR",
      evidence_text: `Importo EUR ${Number(amount).toFixed(2)}`,
    },
    dates: {
      execution_date: date,
      value_date: null,
      booking_date: null,
      evidence_text: date,
    },
    transaction_refs: {
      cro: null,
      trn: suffix,
      operation_id: null,
      evidence_text: suffix,
    },
    reason: { text: "Quota", evidence_text: "Quota" },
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
  };
}

function mockReceipt(responses) {
  const queue = [...responses];
  process.env.GROQ_API_KEY = "test-groq";
  const restore = mockGroq(() => queue.length > 1 ? queue.shift() : queue[0]);
  return () => { restore(); delete process.env.GROQ_API_KEY; };
}

function buildStoreReceiptPayload({
  clientId,
  competenceMonth,
  filename,
  createdAt,
  note = "",
} = {}) {
  return {
    clientId: Number(clientId),
    filename: String(filename || "receipt.pdf"),
    mimeType: "application/pdf",
    fileBase64: SMALL_PDF.toString("base64"),
    note: String(note || ""),
    createdAt: String(createdAt || new Date().toISOString()),
    competenceMonth: String(competenceMonth || "2026-03"),
  };
}

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();

  seededClientId = await store.insertClient({
    fullName: "Cliente Link Permanenti",
    phone: "0000000003",
    email: "cliente.link@example.test",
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

  legacyToken = `legacy_${crypto.randomBytes(20).toString("hex")}`;
  await store.exec("UPDATE clients SET uploadToken = ? WHERE id = ?", [
    legacyToken,
    Number(seededClientId),
  ]);

  await store.exec("DELETE FROM receipt_upload_links WHERE client_id = ?", [
    Number(seededClientId),
  ]);

  app = require("../server");
  server = http.createServer(app);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  } catch (err) {
    skipNetworkReason = `Server listen non consentito in questo ambiente: ${String(err && err.message ? err.message : err)}`;
  }
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(() => resolve()));
  }
  if (originalGroqApiKey == null) delete process.env.GROQ_API_KEY;
  else process.env.GROQ_API_KEY = originalGroqApiKey;


  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("link legacy /ricevuta resta valido e viene backfillato", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const legacyPath = `/ricevuta/${encodeURIComponent(legacyToken)}`;
  const first = await fetchText(legacyPath);
  assert.equal(first.response.status, 200);
  assert.match(first.text, /Invia ricevuta/i);

  const row = await store.exec(
    "SELECT COUNT(*) AS cnt FROM receipt_upload_links WHERE client_id = ?",
    [Number(seededClientId)],
  );
  assert.equal(countFromRow(row.rows[0]), 1);
});

test("link permanente /r non scade lato utente", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  await store.exec(
    `UPDATE receipt_upload_links
     SET created_at = ?, updated_at = ?, expires_at = NULL, status = 'active'
     WHERE client_id = ?`,
    ["2024-01-01T00:00:00.000Z", "2024-01-01T00:00:00.000Z", Number(seededClientId)],
  );

  const modernPath = `/r/${encodeURIComponent(legacyToken)}`;
  const res = await fetchText(modernPath);
  assert.equal(res.response.status, 200);
  assert.match(res.text, /Invia ricevuta/i);
});

test("token disabilitato ritorna 403", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  await store.exec(
    "UPDATE receipt_upload_links SET status = 'disabled' WHERE client_id = ?",
    [Number(seededClientId)],
  );

  const blockedPath = `/r/${encodeURIComponent(legacyToken)}`;
  const blocked = await fetchText(blockedPath);
  assert.equal(blocked.response.status, 403);
});

test("upload-init e confirm funzionano con link attivo", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  await store.exec(
    "UPDATE receipt_upload_links SET status = 'active' WHERE client_id = ?",
    [Number(seededClientId)],
  );

  const init = await fetchJson("/api/receipts/upload-init", {
    token: legacyToken,
    filename: "bonifico-marzo.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12345,
    checksum: "sha256:abc123",
  });
  assert.equal(init.response.status, 200);
  assert.equal(init.json.ok, true);
  assert.ok(init.json.uploadGrantToken);

  const confirm = await fetchJson("/api/receipts/confirm", {
    token: legacyToken,
    uploadGrantToken: init.json.uploadGrantToken,
    objectKey: "receipt/test/bonifico-marzo.pdf",
    checksum: "sha256:abc123",
    filename: "bonifico-marzo.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12345,
  });
  assert.equal(confirm.response.status, 200);
  assert.equal(confirm.json.ok, true);

  const grantRows = await store.exec(
    "SELECT status FROM receipt_upload_grants ORDER BY id DESC LIMIT 1",
  );
  assert.equal(String(grantRows.rows[0]?.status || ""), "confirmed");
});

test("link legacy con expires_at passato resta valido per retro-compatibilita", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const legacy = await createUploadClient({ legacy: true });
  await store.resolveReceiptUploadLinkByToken(legacy.token);
  await store.exec(
    `UPDATE receipt_upload_links
     SET status = 'active', expires_at = ?, updated_at = ?
     WHERE client_id = ?`,
    [
      "2024-01-01T00:00:00.000Z",
      "2026-03-01T00:00:00.000Z",
      Number(legacy.clientId),
    ],
  );

  const res = await fetchText(`/r/${encodeURIComponent(legacy.token)}`);
  assert.equal(res.response.status, 200);
  assert.match(res.text, /Invia ricevuta/i);
});

test("link nuovo resta valido", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const res = await fetchText(`/r/${encodeURIComponent(fresh.token)}`);
  assert.equal(res.response.status, 200);
  assert.match(res.text, /Invia ricevuta/i);
});

test("upload immagine funziona (regressione clientData)", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const post = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { note: "Bonifico marzo" },
    file: {
      filename: "ricevuta.png",
      mimeType: "image/png",
      content: ONE_PIXEL_PNG,
    },
  });
  assert.equal(post.response.status, 200);
  assert.match(post.text, /Ricevuta inviata/i);

  const rows = await store.exec(
    "SELECT COUNT(*) AS cnt FROM payment_receipts WHERE clientId = ?",
    [Number(fresh.clientId)],
  );
  assert.equal(countFromRow(rows.rows[0]), 1);
});

test("upload PDF funziona", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const post = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    file: {
      filename: "bonifico.pdf",
      mimeType: "application/pdf",
      content: SMALL_PDF,
    },
  });
  assert.equal(post.response.status, 200);
  assert.match(post.text, /Ricevuta inviata/i);

  const row = await store.exec(
    "SELECT mimeType FROM payment_receipts WHERE clientId = ? ORDER BY id DESC LIMIT 1",
    [Number(fresh.clientId)],
  );
  assert.equal(String(row.rows[0]?.mimeType || ""), "application/pdf");
});

test("insertReceipt concorrenti assegnano id unici senza collisioni", async () => {
  const fresh = await createUploadClient();
  const insertions = Array.from({ length: 10 }, (_, i) =>
    store.insertReceipt(
      buildStoreReceiptPayload({
        clientId: fresh.clientId,
        filename: `race-${i}.pdf`,
        competenceMonth: `2026-${String(i + 1).padStart(2, "0")}`,
        createdAt: new Date(Date.UTC(2026, i, 1, 0, 0, i)).toISOString(),
      }),
    ),
  );

  const results = await Promise.allSettled(insertions);
  assert.equal(
    results.filter((result) => result.status === "rejected").length,
    0,
  );

  const ids = results.map((result) => Number(result.value));
  assert.equal(new Set(ids).size, ids.length);

  const rows = await store.exec(
    `SELECT id
     FROM payment_receipts
     WHERE clientId = ?
     ORDER BY id ASC`,
    [Number(fresh.clientId)],
  );
  assert.equal(rows.rows.length, 10);
  assert.equal(
    new Set(rows.rows.map((row) => Number(row.id))).size,
    rows.rows.length,
  );
});

test("insertReceipt concorrenti sullo stesso mese producono un solo record e conflitti 409", async () => {
  const fresh = await createUploadClient();
  const attempts = Array.from({ length: 6 }, (_, i) =>
    store.insertReceipt(
      buildStoreReceiptPayload({
        clientId: fresh.clientId,
        filename: `dup-${i}.pdf`,
        competenceMonth: "2026-03",
        createdAt: new Date(Date.UTC(2026, 2, 10, 0, 0, i)).toISOString(),
      }),
    ),
  );

  const results = await Promise.allSettled(attempts);
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 5);
  for (const result of rejected) {
    assert.equal(result.reason?.statusCode, 409);
    assert.equal(result.reason?.code, "receipt_duplicate_month");
  }

  const rows = await store.exec(
    `SELECT COUNT(*) AS cnt
     FROM payment_receipts
     WHERE clientId = ?
       AND competenceMonth = ?`,
    [Number(fresh.clientId), "2026-03"],
  );
  assert.equal(countFromRow(rows.rows[0]), 1);
});

test("upload concorrente dello stesso mese restituisce un solo conflitto gestito", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const pathname = `/r/${encodeURIComponent(fresh.token)}`;
  const restoreAi = mockReceipt([
    bankTransferAiJson({ payer: `Upload Concurrente ${fresh.clientId}` }),
  ]);
  t.after(restoreAi);

  const responses = await Promise.all([
    fetchMultipart(pathname, {
      fields: { competenceMonth: "2026-03" },
      file: {
        filename: "bonifico-marzo-a.jpg",
        mimeType: "image/jpeg",
        content: TRANSFER_JPG,
      },
    }),
    fetchMultipart(pathname, {
      fields: { competenceMonth: "2026-03" },
      file: {
        filename: "bonifico-marzo-b.jpg",
        mimeType: "image/jpeg",
        content: TRANSFER_JPG,
      },
    }),
  ]);

  const statuses = responses
    .map((entry) => Number(entry.response.status))
    .sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  const conflict = responses.find((entry) => Number(entry.response.status) === 409);
  assert.ok(conflict);
  assert.match(String(conflict.text || ""), /<form[^>]+id="uploadForm"/i);
  assert.match(String(conflict.text || ""), /Hai gia inviato il bonifico per 2026-03/i);

  const receiptRows = await store.exec(
    `SELECT COUNT(*) AS cnt
     FROM payment_receipts
     WHERE clientId = ?
       AND competenceMonth = ?`,
    [Number(fresh.clientId), "2026-03"],
  );
  assert.equal(countFromRow(receiptRows.rows[0]), 1);

  const paymentRows = await store.exec(
    "SELECT COUNT(*) AS cnt FROM payments WHERE clientId = ?",
    [Number(fresh.clientId)],
  );
  assert.equal(countFromRow(paymentRows.rows[0]), 1);
});

test("stesso mese senza sostituzione viene bloccato e non duplica ricevuta o pagamento", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const restoreAi = mockReceipt([
    bankTransferAiJson({ payer: `Upload No Replace ${fresh.clientId}` }),
  ]);
  t.after(restoreAi);

  const first = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { competenceMonth: "2026-03" },
    file: {
      filename: "bonifico-marzo.jpg",
      mimeType: "image/jpeg",
      content: TRANSFER_JPG,
    },
  });
  assert.equal(first.response.status, 200);
  assert.match(first.text, /Ricevuta inviata/i);

  const second = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { competenceMonth: "2026-03" },
    file: {
      filename: "bonifico-marzo-dup.jpg",
      mimeType: "image/jpeg",
      content: TRANSFER_JPG,
    },
  });
  assert.equal(second.response.status, 409);
  assert.match(second.text, /Hai gia inviato il bonifico per 2026-03/i);

  const receiptRows = await store.exec(
    "SELECT COUNT(*) AS cnt FROM payment_receipts WHERE clientId = ?",
    [Number(fresh.clientId)],
  );
  assert.equal(countFromRow(receiptRows.rows[0]), 1);

  const paymentRows = await store.exec(
    "SELECT COUNT(*) AS cnt FROM payments WHERE clientId = ?",
    [Number(fresh.clientId)],
  );
  assert.equal(countFromRow(paymentRows.rows[0]), 1);
});

test("sostituzione stesso mese riusa ricevuta e aggiorna il pagamento collegato", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const restoreAi = mockReceipt([
    bankTransferAiJson({
      payer: `Upload Replace ${fresh.clientId}`,
      date: "2026-03-06",
    }),
    bankTransferAiJson({
      payer: `Upload Replace ${fresh.clientId}`,
      date: "2026-03-07",
    }),
  ]);
  t.after(restoreAi);

  const first = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { competenceMonth: "2026-03" },
    file: {
      filename: "bonifico-marzo.jpg",
      mimeType: "image/jpeg",
      content: TRANSFER_JPG,
    },
  });
  assert.equal(first.response.status, 200);

  const beforeRows = await store.exec(
    `SELECT id, linkedPaymentId, reviewStatus
     FROM payment_receipts
     WHERE clientId = ?
     ORDER BY id DESC
     LIMIT 1`,
    [Number(fresh.clientId)],
  );
  const before = beforeRows.rows[0];
  assert.ok(Number(before?.id || 0) > 0);
  assert.ok(Number(before?.linkedPaymentId || 0) > 0);

  await store.updatePaymentReceiptFields(Number(before.id), {
    reviewStatus: "verified",
    reviewReason: "Verificato in test prima della sostituzione.",
  });

  const second = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { competenceMonth: "2026-03", replaceExisting: "1" },
    file: {
      filename: "bonifico-marzo-corretto.jpg",
      mimeType: "image/jpeg",
      content: TRANSFER_JPG,
    },
  });
  assert.equal(second.response.status, 200);
  assert.match(second.text, /Ricevuta inviata/i);

  const receiptRows = await store.exec(
    `SELECT id, filename, competenceMonth, reviewStatus, linkedPaymentId, amountCentsExtracted, transferDate, replacedAt, replacementCount
     FROM payment_receipts
     WHERE clientId = ?
     ORDER BY id DESC`,
    [Number(fresh.clientId)],
  );
  assert.equal(receiptRows.rows.length, 1);

  const updatedReceipt = receiptRows.rows[0];
  assert.equal(Number(updatedReceipt.id), Number(before.id));
  assert.equal(String(updatedReceipt.filename || ""), "bonifico-marzo-corretto.jpg");
  assert.equal(String(updatedReceipt.competenceMonth || ""), "2026-03");
  assert.equal(Number(updatedReceipt.linkedPaymentId || 0), Number(before.linkedPaymentId || 0));
  assert.ok(
    ["auto_paid", "pending_review"].includes(String(updatedReceipt.reviewStatus || "")),
  );
  assert.equal(Number(updatedReceipt.amountCentsExtracted || 0), 5000);
  assert.equal(String(updatedReceipt.transferDate || ""), "2026-03-07");
  assert.ok(String(updatedReceipt.replacedAt || "").length > 0);
  assert.equal(Number(updatedReceipt.replacementCount || 0), 1);

  const paymentRows = await store.exec(
    `SELECT id, amountCents, date, notes
     FROM payments
     WHERE clientId = ?
     ORDER BY id ASC`,
    [Number(fresh.clientId)],
  );
  assert.equal(paymentRows.rows.length, 1);
  assert.equal(Number(paymentRows.rows[0]?.id || 0), Number(before.linkedPaymentId || 0));
  assert.equal(Number(paymentRows.rows[0]?.amountCents || 0), 5000);
  assert.equal(String(paymentRows.rows[0]?.date || ""), "2026-03-07");
  assert.match(String(paymentRows.rows[0]?.notes || ""), /ricevuta #/i);
});

test("sostituzione stesso mese riusa il pagamento gia collegato anche se linkedPaymentId legacy e' nullo", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const restoreAi = mockReceipt([
    bankTransferAiJson({
      payer: `Upload Legacy ${fresh.clientId}`,
      date: "2026-03-06",
    }),
    bankTransferAiJson({
      payer: `Upload Legacy ${fresh.clientId}`,
      date: "2026-03-07",
    }),
  ]);
  t.after(restoreAi);

  const first = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { competenceMonth: "2026-03" },
    file: {
      filename: "bonifico-marzo.jpg",
      mimeType: "image/jpeg",
      content: TRANSFER_JPG,
    },
  });
  assert.equal(first.response.status, 200);

  const beforeRows = await store.exec(
    `SELECT id, linkedPaymentId
     FROM payment_receipts
     WHERE clientId = ?
     ORDER BY id DESC
     LIMIT 1`,
    [Number(fresh.clientId)],
  );
  const before = beforeRows.rows[0];
  const originalPaymentId = Number(before?.linkedPaymentId || 0);
  assert.ok(Number(before?.id || 0) > 0);
  assert.ok(originalPaymentId > 0);

  await store.updatePaymentReceiptFields(Number(before.id), {
    linkedPaymentId: null,
    reviewStatus: "verified",
    reviewReason: "Simula ricevuta legacy con solo link tabellare.",
  });

  const second = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { competenceMonth: "2026-03", replaceExisting: "1" },
    file: {
      filename: "bonifico-marzo-corretto.jpg",
      mimeType: "image/jpeg",
      content: TRANSFER_JPG,
    },
  });
  assert.equal(second.response.status, 200);
  assert.match(second.text, /Ricevuta inviata/i);

  const receiptRows = await store.exec(
    `SELECT id, linkedPaymentId, amountCentsExtracted, transferDate, reviewStatus
     FROM payment_receipts
     WHERE clientId = ?
     ORDER BY id DESC`,
    [Number(fresh.clientId)],
  );
  assert.equal(receiptRows.rows.length, 1);
  assert.equal(Number(receiptRows.rows[0]?.linkedPaymentId || 0), originalPaymentId);
  assert.equal(Number(receiptRows.rows[0]?.amountCentsExtracted || 0), 5000);
  assert.equal(String(receiptRows.rows[0]?.transferDate || ""), "2026-03-07");
  assert.ok(
    ["auto_paid", "pending_review"].includes(String(receiptRows.rows[0]?.reviewStatus || "")),
  );

  const paymentRows = await store.exec(
    `SELECT id, amountCents, date
     FROM payments
     WHERE clientId = ?
     ORDER BY id ASC`,
    [Number(fresh.clientId)],
  );
  assert.equal(paymentRows.rows.length, 1);
  assert.equal(Number(paymentRows.rows[0]?.id || 0), originalPaymentId);
  assert.equal(Number(paymentRows.rows[0]?.amountCents || 0), 5000);
  assert.equal(String(paymentRows.rows[0]?.date || ""), "2026-03-07");
});

test("sostituzione con piu pagamenti collegati non crea nuovi pagamenti e va in revisione manuale", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const restoreAi = mockReceipt([
    bankTransferAiJson({
      payer: `Upload Multi ${fresh.clientId}`,
      date: "2026-03-06",
    }),
    bankTransferAiJson({
      payer: `Upload Multi ${fresh.clientId}`,
      date: "2026-03-07",
    }),
  ]);
  t.after(restoreAi);

  const first = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { competenceMonth: "2026-03" },
    file: {
      filename: "bonifico-marzo.jpg",
      mimeType: "image/jpeg",
      content: TRANSFER_JPG,
    },
  });
  assert.equal(first.response.status, 200);

  const beforeRows = await store.exec(
    `SELECT id, linkedPaymentId
     FROM payment_receipts
     WHERE clientId = ?
     ORDER BY id DESC
     LIMIT 1`,
    [Number(fresh.clientId)],
  );
  const before = beforeRows.rows[0];
  const primaryPaymentId = Number(before?.linkedPaymentId || 0);
  assert.ok(Number(before?.id || 0) > 0);
  assert.ok(primaryPaymentId > 0);

  const extraPaymentId = await store.insertPayment({
    clientId: Number(fresh.clientId),
    date: "2026-04-01",
    amountCents: 1500,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: "seconda quota collegata alla stessa ricevuta",
    createdAt: new Date().toISOString(),
  });
  await store.linkPaymentToReceipt({
    receiptId: Number(before.id),
    paymentId: Number(extraPaymentId),
    actor: { userId: 1, username: process.env.ADMIN_USERNAME },
  });

  const second = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { competenceMonth: "2026-03", replaceExisting: "1" },
    file: {
      filename: "bonifico-marzo-corretto.jpg",
      mimeType: "image/jpeg",
      content: TRANSFER_JPG,
    },
  });
  assert.equal(second.response.status, 200);
  assert.match(second.text, /Ricevuta inviata/i);

  const receiptRows = await store.exec(
    `SELECT linkedPaymentId, reviewStatus, reviewReason
     FROM payment_receipts
     WHERE id = ?
     LIMIT 1`,
    [Number(before.id)],
  );
  assert.equal(receiptRows.rows.length, 1);
  assert.equal(Number(receiptRows.rows[0]?.linkedPaymentId || 0), primaryPaymentId);
  assert.equal(String(receiptRows.rows[0]?.reviewStatus || ""), "pending_review");
  assert.match(
    String(receiptRows.rows[0]?.reviewReason || ""),
    /piu pagamenti|doppi conteggi/i,
  );

  const paymentRows = await store.exec(
    `SELECT id, amountCents, date
     FROM payments
     WHERE clientId = ?
     ORDER BY id ASC`,
    [Number(fresh.clientId)],
  );
  assert.equal(paymentRows.rows.length, 2);

  const paymentIds = paymentRows.rows.map((row) => Number(row.id || 0));
  assert.deepEqual(paymentIds, [primaryPaymentId, Number(extraPaymentId)]);
  const primaryPayment = paymentRows.rows.find(
    (row) => Number(row.id || 0) === primaryPaymentId,
  );
  assert.equal(Number(primaryPayment?.amountCents || 0), 5000);
  assert.equal(String(primaryPayment?.date || ""), "2026-03-06");
});

test("upload senza file ritorna 400", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const post = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    fields: { note: "nessun file" },
  });
  assert.equal(post.response.status, 400);
  assert.match(post.text, /Scegli una foto o il PDF del tuo bonifico/i);
});

test("upload file vuoto ritorna 400", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const post = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    file: {
      filename: "vuoto.png",
      mimeType: "image/png",
      content: Buffer.alloc(0),
    },
  });
  assert.equal(post.response.status, 400);
  assert.match(post.text, /file che hai scelto (?:è|&egrave;) vuoto/i);
});

test("upload mime errato ritorna 400", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const fresh = await createUploadClient();
  const post = await fetchMultipart(`/r/${encodeURIComponent(fresh.token)}`, {
    file: {
      filename: "malicious.txt",
      mimeType: "text/plain",
      content: Buffer.from("not allowed", "utf8"),
    },
  });
  assert.equal(post.response.status, 400);
  assert.match(post.text, /file che hai scelto non (?:è|&egrave;) supportato/i);
  assert.match(post.text, /<form[^>]+id="uploadForm"/i);
  assert.match(
    post.text,
    new RegExp(`action="${`/r/${encodeURIComponent(fresh.token)}`}"`),
  );
});

test("token malformato su upload-init ritorna 400", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }
  const bad = await fetchJson("/api/receipts/upload-init", {
    token: "token con spazio",
    filename: "doc.pdf",
    mimeType: "application/pdf",
    sizeBytes: 100,
  });
  assert.equal(bad.response.status, 400);
  assert.match(String(bad.json?.error || ""), /Formato token non valido/i);
});
