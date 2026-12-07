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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-assisted-import-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "assisted-import-test-secret";
process.env.ADMIN_USERNAME = "admin_assisted_import";
process.env.STAFF_USERNAME = "staff_assisted_import";
process.env.ADMIN_PASSWORD = "admin-password-123";
process.env.STAFF_PASSWORD = "staff-password-123";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
delete process.env.GROQ_API_KEY;

for (const mod of [
  "../src/store",
  "../src/assistedPaymentImportService",
  "../src/bankTransferExtraction",
]) {
  clearModule(mod);
}

const store = require("../src/store");
const assisted = require("../src/assistedPaymentImportService");

async function waitForImport(importId, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const detail = await assisted.buildImportDetail(importId);
    if (
      detail &&
      Number(detail.counters.pending || 0) === 0 &&
      Number(detail.counters.analyzing || 0) === 0
    ) {
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error("timeout attesa analisi importazione assistita");
}

async function insertClient(fullName, overrides = {}) {
  return store.insertClient({
    fullName,
    phone: overrides.phone || "",
    email: "",
    status: "active",
    trialType: "none",
    service: overrides.service || "matwork",
    instructor: overrides.instructor || "aurora",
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
}

test.before(async () => {
  await store.ensureDb();
});

test.after(() => {
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("testo libero crea righe strutturate e conferma solo quelle sicure", async () => {
  const adaId = await insertClient("Ada Dimostrazione", {
    phone: "3331001",
    service: "reformer",
    instructor: "diana",
  });
  const beaId = await insertClient("Bea Esempio", {
    phone: "3331002",
  });

  const importId = await assisted.createAssistedImport({
    inputText: [
      "Ada Dimostrazione 70 contanti",
      "Bea esempo 70 contabti",
      "QUESTI TUTTI IN CONTANTI",
    ].join("\n"),
    files: [],
    defaultDate: "2026-06-13",
    actor: { userId: null, username: "test" },
  });

  const detail = await waitForImport(importId);
  assert.equal(detail.counters.ready, 2);

  const rowsByClient = new Map(detail.items.map((item) => [item.clientId, item]));
  assert.equal(rowsByClient.get(Number(adaId)).amountCents, 7000);
  assert.equal(rowsByClient.get(Number(adaId)).method, "cash");
  assert.equal(rowsByClient.get(Number(beaId)).amountCents, 7000);
  assert.equal(rowsByClient.get(Number(beaId)).method, "cash");

  const committed = await assisted.confirmSafeItems(importId, {
    userId: null,
    username: "test",
  });
  assert.equal(committed.created, 2);
  assert.equal(committed.errors, 0);

  const payments = (
    await store.exec(
      "SELECT clientId, amountCents, method, service, instructor FROM payments WHERE clientId IN (?, ?) ORDER BY clientId",
      [Number(adaId), Number(beaId)],
    )
  ).rows;
  assert.equal(payments.length, 2);
  assert.equal(Number(payments[0].amountCents), 7000);
  assert.equal(String(payments[0].method), "cash");
  assert.equal(String(payments[0].service), "matwork"); // tariffa riconosciuta: Matwork 2/settimana
  assert.equal(String(payments[0].instructor), "diana");
});

test("file gia presente viene bloccato come possibile duplicato senza nuova analisi", async () => {
  const clientId = await insertClient("Cliente Ricevuta Doppia", {
    phone: "3332001",
  });
  const fileBuffer = Buffer.from(
    "%PDF-1.4\nIMPORTO BONIFICO EUR 50,00\nDATA OPERAZIONE 06/03/2026\n%%EOF\n",
    "utf8",
  );
  const receiptId = await store.insertReceipt({
    clientId,
    filename: "bonifico-presente.pdf",
    mimeType: "application/pdf",
    fileBase64: fileBuffer.toString("base64"),
    note: "ricevuta gia presente",
    createdAt: new Date().toISOString(),
    competenceMonth: "2026-03",
  });

  const importId = await assisted.createAssistedImport({
    inputText: "",
    files: [
      {
        originalname: "bonifico-presente.pdf",
        mimetype: "application/pdf",
        buffer: fileBuffer,
      },
    ],
    defaultDate: "2026-06-13",
    actor: { userId: null, username: "test" },
  });

  const detail = await waitForImport(importId);
  assert.equal(detail.counters.duplicate, 1);
  assert.equal(detail.items[0].status, "possible_duplicate");
  assert.equal(detail.items[0].receiptId, Number(receiptId));
  assert.ok(
    detail.items[0].duplicates.some(
      (dup) => dup.type === "same_file" && Number(dup.receiptId) === Number(receiptId),
    ),
  );
});

test("interruzione importazione blocca le righe non ancora analizzate", async () => {
  const importId = await assisted.createAssistedImport({
    inputText: ["Cliente Stop 70 contanti", "Cliente Stop Due 80 contanti"].join("\n"),
    files: [],
    defaultDate: "2026-06-13",
    actor: { userId: null, username: "test" },
  });

  const cancelled = await assisted.cancelAssistedImport(importId, {
    userId: null,
    username: "test",
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.status, "cancelled");

  await new Promise((resolve) => setTimeout(resolve, 80));

  const detail = await assisted.buildImportDetail(importId);
  assert.equal(detail.import.status, "cancelled");
  assert.equal(detail.counters.pending, 0);
  assert.equal(detail.counters.analyzing, 0);
  assert.equal(detail.counters.cancelled, 2);
  assert.deepEqual(
    detail.items.map((item) => item.status),
    ["cancelled", "cancelled"],
  );

  const restarted = await assisted.restartAssistedImportAnalysis(importId);
  assert.equal(restarted.ok, true);
  assert.equal(restarted.status, "in_analysis");
  assert.equal(restarted.changedItems, 2);

  const restartedDetail = await waitForImport(importId);
  assert.equal(restartedDetail.import.status, "ready_for_review");
  assert.equal(restartedDetail.counters.cancelled, 0);
  assert.equal(restartedDetail.counters.pending, 0);
  assert.equal(restartedDetail.counters.analyzing, 0);
  assert.equal(restartedDetail.counters.review, 2);
  assert.deepEqual(
    restartedDetail.items.map((item) => item.status),
    ["needs_review", "needs_review"],
  );
});

test("eliminazione importazione rimuove cronologia e righe", async () => {
  const importId = await assisted.createAssistedImport({
    inputText: "Cliente Cronologia 45 contanti",
    files: [],
    defaultDate: "2026-06-13",
    actor: { userId: null, username: "test" },
  });

  await waitForImport(importId);

  const deleted = await assisted.deleteAssistedImport(importId);
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deleted, 1);
  assert.equal(await assisted.buildImportDetail(importId), null);

  const items = (
    await store.exec(
      "SELECT COUNT(*) AS cnt FROM payment_assisted_import_items WHERE importId = ?",
      [Number(importId)],
    )
  ).rows;
  assert.equal(Number(items[0].cnt), 0);

  const imports = await assisted.listAssistedImports({ limit: 50 });
  assert.equal(imports.some((imp) => Number(imp.id) === Number(importId)), false);
});

test('omonimi richiedono una scelta esplicita e non sono pronti in automatico', async () => {
  await insertClient('Gianni Omonimo', { phone: '123400' });
  await insertClient('Gianni Omonimo', { phone: '123401' });
  const id = await assisted.createAssistedImport({ inputText: 'Gianni Omonimo 70 contanti', files: [], defaultDate: '2026-06-13' });
  const detail = await waitForImport(id);
  assert.equal(detail.items[0].status, 'needs_review');
  assert.ok(detail.items[0].warnings.includes('cliente_da_verificare'));
});

test('importi italiani, importi multipli e date impossibili', async () => {
  await insertClient('Carlo Importi');
  const id = await assisted.createAssistedImport({ inputText: 'Carlo Importi 1.250,50 contanti\nCarlo Importi 70 90 contanti\nCarlo Importi -70 contanti\nCarlo Importi 70 contanti 31/02/2026', files: [], defaultDate: '2026-06-13' });
  const { items } = await waitForImport(id);
  assert.equal(items[0].amountCents, 125050);
  assert.equal(items[0].status, 'ready');
  for (const item of items.slice(1)) assert.equal(item.status, 'needs_review');
});

test('nessuna riga viene troncata silenziosamente oltre il limite', async () => {
  const before = (await store.exec('SELECT COUNT(*) AS n FROM payment_assisted_imports')).rows[0].n;
  await assert.rejects(assisted.createAssistedImport({ inputText: Array(assisted.MAX_TEXT_LINES + 1).fill('Nome 70 contanti').join('\n'), files: [] }), /Troppe righe/);
  assert.equal((await store.exec('SELECT COUNT(*) AS n FROM payment_assisted_imports')).rows[0].n, before);
});

test('campi svuotati o non validi non registrano i valori precedenti', async () => {
  await insertClient('Elena Validazione');
  const id = await assisted.createAssistedImport({ inputText: 'Elena Validazione 70 contanti', files: [], defaultDate: '2026-06-13' });
  const { items } = await waitForImport(id);
  for (const patch of [{ amount: '' }, { amount: '-70' }, { amount: 'abc70' }, { paymentDate: '' }, { paymentDate: '2026-02-31' }, { method: '' }, { clientId: '' }, { clientId: '999999' }]) {
    const result = await assisted.applyItemDecision({ itemId: items[0].id, form: { action: 'create_payment', ...patch } });
    assert.equal(result.ok, false, JSON.stringify(patch));
  }
  assert.equal((await assisted.buildImportDetail(id)).counters.inserted, 0);
});

test('due conferme concorrenti creano un solo pagamento', async () => {
  const cid = await insertClient('Paolo Concorrenza');
  const id = await assisted.createAssistedImport({ inputText: 'Paolo Concorrenza 70 contanti', files: [], defaultDate: '2026-06-13' });
  const { items } = await waitForImport(id);
  const results = await Promise.all([70, 80].map(amount => assisted.applyItemDecision({ itemId: items[0].id, form: { action: 'create_payment', amount: String(amount) } })));
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal((await store.exec('SELECT COUNT(*) AS n FROM payments WHERE clientId = ?', [cid])).rows[0].n, 1);
});

test('una ricevuta non si collega al pagamento di un altro cliente', async () => {
  const cid = await insertClient('Sara Collegamento');
  const other = await insertClient('Altro Collegamento');
  const pid = await store.insertPayment({ clientId: other, amountCents: 7000, date: '2026-06-13', method: 'cash' });
  const id = await assisted.createAssistedImport({ inputText: 'Sara Collegamento 70 contanti', files: [], defaultDate: '2026-06-13' });
  const { items } = await waitForImport(id);
  assert.equal(items[0].clientId, cid);
  const result = await assisted.applyItemDecision({ itemId: items[0].id, form: { action: 'link_existing', existingPaymentId: pid } });
  assert.equal(result.ok, false);
  assert.match(result.error, /corrispondere/);
});

test('richiesta HTTP puo riprendere una lease scaduta senza worker in memoria', async () => {
  process.env.VERCEL = '1';
  try {
    await insertClient('Rita Ripresa');
    const id = await assisted.createAssistedImport({ inputText: 'Rita Ripresa 70 contanti', files: [], defaultDate: '2026-06-13' });
    await store.exec("UPDATE payment_assisted_import_items SET status = 'analyzing', attempts = 1, lockedAt = '2020-01-01T00:00:00.000Z' WHERE importId = ?", [id]);
    await assisted.processImportQueue(id);
    const detail = await assisted.buildImportDetail(id);
    assert.equal(detail.counters.ready, 1);
    assert.equal(detail.items[0].lockedAt, null);
  } finally { delete process.env.VERCEL; }
});

test('lease ancora valida non viene rubata da una seconda richiesta', async () => {
  process.env.VERCEL = '1';
  try {
    const id = await assisted.createAssistedImport({ inputText: 'Rita Ripresa 70 contanti', files: [], defaultDate: '2026-06-13' });
    await store.exec("UPDATE payment_assisted_import_items SET status = 'analyzing', attempts = 1, lockedAt = ? WHERE importId = ?", [new Date().toISOString(), id]);
    await assisted.processImportQueue(id);
    const detail = await assisted.buildImportDetail(id);
    assert.equal(detail.counters.analyzing, 1);
    assert.equal(detail.items[0].attempts, 1);
    await assisted.cancelAssistedImport(id);
  } finally { delete process.env.VERCEL; }
});

test('errore tecnico file visibile e riprovabile senza azzerare le righe pronte', async () => {
  const id = await assisted.createAssistedImport({ inputText: 'Rita Ripresa 99 contanti', files: [{ originalname: 'unreadable.png', mimetype: 'image/png', buffer: Buffer.from('not-an-image') }], defaultDate: '2026-06-13' });
  const detail = await waitForImport(id);
  assert.equal(detail.counters.failed, 1);
  assert.equal(detail.counters.ready, 1);
  assert.match(detail.items[1].error, /configurat|API/i);
  const result = await assisted.restartAssistedImportAnalysis(id);
  assert.equal(result.changedItems, 1);
  const retried = await waitForImport(id);
  assert.equal(retried.items[0].status, 'ready');
  assert.equal(retried.items[0].attempts, 1);
});

test('pagamento assistito collega importo e voce listino e aggiorna il profilo', async () => {
  const cid = await insertClient('Listino Automatico');
  const id = await assisted.createAssistedImport({ inputText: 'Listino Automatico 70 contanti', files: [], defaultDate: '2026-06-13' });
  const detail = await waitForImport(id);
  assert.equal(detail.items[0].pricing.key, 'abb_matwork_2');
  assert.equal((await assisted.confirmSafeItems(id, { username: 'test' })).created, 1);
  const payment = (await store.getPaymentsByClientId(cid))[0];
  assert.equal(payment.priceItemKey, 'abb_matwork_2');
  assert.equal(payment.priceItemLabel, 'Matwork 2 a settimana');
  assert.equal(payment.amountCents, 7000);
  assert.equal((await store.getFullClientById(cid)).weeklyFrequency, 2);
});

test('scelta listino manuale sopravvive al salvataggio e alla conferma multipla', async () => {
  const cid = await insertClient('Listino Manuale');
  const id = await assisted.createAssistedImport({ inputText: 'Listino Manuale 50 contanti', files: [], defaultDate: '2026-06-13' });
  const { items } = await waitForImport(id);
  assert.equal(items[0].pricing.key, 'abb_matwork_1');
  assert.equal((await assisted.updateItemDraft({ itemId: items[0].id, form: { clientId: cid, priceItemKey: 'priv_reformer', amount: '50' } })).ok, true);
  assert.equal((await assisted.buildImportDetail(id)).items[0].pricing.key, 'priv_reformer');
  assert.equal((await assisted.confirmSafeItems(id, { username: 'test' })).created, 1);
  const payment = (await store.getPaymentsByClientId(cid))[0];
  assert.equal(payment.priceItemKey, 'priv_reformer');
  assert.equal(payment.priceItemLabel, 'Reformer');
  assert.equal(payment.service, 'reformer');
});

test('importi fuori listino e scelta personalizzata esplicita restano tali', async () => {
  const cid = await insertClient('Listino Fuori');
  const id = await assisted.createAssistedImport({ inputText: 'Listino Fuori 73,25 contanti\nListino Fuori 70 carta', files: [], defaultDate: '2026-06-13' });
  const { items } = await waitForImport(id);
  assert.equal(items[0].pricing.key, 'custom');
  await assisted.updateItemDraft({ itemId: items[1].id, form: { clientId: cid, priceItemKey: 'custom' } });
  assert.equal((await assisted.confirmSafeItems(id, { username: 'test' })).created, 2);
  for (const payment of await store.getPaymentsByClientId(cid)) {
    assert.equal(payment.priceItemKey, 'custom');
    assert.equal(payment.priceItemLabel, 'Importo personalizzato');
  }
});

test('voce listino incoerente non cambia in silenzio l’importo pagato', async () => {
  await insertClient('Listino Coerente');
  const id = await assisted.createAssistedImport({ inputText: 'Listino Coerente 70 contanti', files: [], defaultDate: '2026-06-13' });
  const { items } = await waitForImport(id);
  for (const priceItemKey of ['abb_reformer_1', 'voce_inesistente']) {
    const result = await assisted.applyItemDecision({ itemId: items[0].id, form: { action: 'create_payment', priceItemKey } });
    assert.equal(result.ok, false);
  }
  assert.equal((await assisted.buildImportDetail(id)).counters.inserted, 0);
});

test('combo mantiene la voce listino e la ripartizione fra servizi', async () => {
  const cid = await insertClient('Listino Combo');
  const id = await assisted.createAssistedImport({ inputText: 'Listino Combo 160 bonifico', files: [], defaultDate: '2026-06-13' });
  await waitForImport(id); await assisted.confirmSafeItems(id, { username: 'test' });
  const payment = (await store.getPaymentsByClientId(cid))[0];
  assert.equal(payment.priceItemKey, 'combo_1m_1r');
  assert.deepEqual(require('../src/paymentServiceSplit').getPaymentServiceBreakdown(payment), [
    { service: 'matwork', amountCents: 4444 }, { service: 'reformer', amountCents: 11556 },
  ]);
});

test('counseling non viene convertito in Pilates per coincidenza del prezzo', () => {
  const resolve = require('../src/assistedPaymentPricing').resolveAssistedPaymentPricing;
  assert.equal(resolve({ amountCents: 7000, client: { service: 'counseling' } }).key, 'custom');
  assert.equal(resolve({ amountCents: 5000, client: { service: 'reformer' } }).key, 'priv_reformer');
  assert.equal(resolve({ amountCents: 5000, client: {} }).source, 'ambiguous');
});

test('ripresa dopo un errore successivo all’inserimento riusa pagamento e audit', async () => {
  const cid = await insertClient('Ripresa Conferma');
  const id = await assisted.createAssistedImport({ inputText: 'Ripresa Conferma 70 contanti', files: [], defaultDate: '2026-06-13' });
  const { items } = await waitForImport(id);
  await store.ensurePaymentAuditTable();
  await store.exec("CREATE TRIGGER qa_fail_audit BEFORE INSERT ON payment_audit WHEN NEW.username = 'qa-failure' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
  try {
    const result = await assisted.confirmSafeItems(id, { username: 'qa-failure' });
    assert.equal(result.errors, 1);
    assert.equal((await store.getPaymentsByClientId(cid)).length, 1);
  } finally { await store.exec('DROP TRIGGER qa_fail_audit'); }
  const result = await assisted.applyItemDecision({ itemId: items[0].id, form: { action: 'create_payment' }, actor: { username: 'test' } });
  assert.equal(result.ok, true);
  assert.equal((await store.getPaymentsByClientId(cid)).length, 1);
  assert.equal((await store.getPaymentAuditLog(result.paymentId)).length, 1);
  assert.equal((await assisted.buildImportDetail(id)).counters.inserted, 1);
});

test('riaprire un’importazione annullata conserva le righe già analizzate', async () => {
  const id = await assisted.createAssistedImport({ inputText: 'Ripresa Conferma 80 contanti', files: [], defaultDate: '2026-06-14' });
  await waitForImport(id);
  await assisted.cancelAssistedImport(id);
  const restarted = await assisted.restartAssistedImportAnalysis(id);
  assert.equal(restarted.ok, true);
  const detail = await assisted.buildImportDetail(id);
  assert.equal(detail.import.status, 'ready_for_review');
  assert.equal(detail.items[0].amountCents, 8000);
  assert.equal(detail.items[0].attempts, 1);
});
