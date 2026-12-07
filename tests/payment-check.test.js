const assert = require("node:assert/strict");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { promotionSchema } = require("../src/promotionSchema");
const {
  PaymentCheckError,
  buildPaymentCheckModel,
  euro,
  parseMonth,
  paymentPurpose,
} = require("../src/paymentCheckModel");
const { readPaymentCheckData } = require("../src/paymentCheckData");
const { createPaymentCheckPdf } = require("../src/paymentCheckPdf");
const { createPaymentCheckXlsx } = require("../src/paymentCheckXlsx");
const { columnName, excelDate } = require("../src/xlsxWriter");

function memoryDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE clients(id INTEGER PRIMARY KEY, fullName TEXT, phone TEXT, status TEXT, trialType TEXT,
      planKind TEXT, startDate TEXT, endDate TEXT, service TEXT);
    CREATE TABLE payments(id INTEGER PRIMARY KEY, clientId INTEGER, date TEXT, competenceMonth TEXT, amountCents INTEGER, method TEXT,
      service TEXT, priceItemKey TEXT, priceItemLabel TEXT, instructor TEXT, notes TEXT, idempotencyToken TEXT, createdAt TEXT);
    CREATE TABLE sessions(id INTEGER PRIMARY KEY, date TEXT);
    CREATE TABLE enrollments(id INTEGER PRIMARY KEY, sessionId INTEGER, clientId INTEGER, status TEXT);
    CREATE TABLE payment_receipts(id INTEGER PRIMARY KEY, clientId INTEGER, createdAt TEXT, competenceMonth TEXT,
      reviewStatus TEXT, linkedPaymentId INTEGER, transferDate TEXT, manualTransferDate TEXT,
      amountCentsExtracted INTEGER, manualAmountCents INTEGER, fileBase64 TEXT);
    CREATE TABLE payment_receipt_links(id INTEGER PRIMARY KEY, receiptId INTEGER, paymentId INTEGER);
    CREATE TABLE receipt_shared_submissions(id INTEGER PRIMARY KEY, createdAt TEXT, competenceMonth TEXT,
      declaredClientName TEXT, detectedPayerName TEXT, status TEXT);

    INSERT INTO clients VALUES
      (1, 'Zoe Rossi', '333 1', 'active', 'none', 'monthly', '2026-01-01', '2026-10-31', 'matwork'),
      (2, 'anna Bianchi', '', 'suspended', 'none', 'monthly', '2026-01-01', '2026-06-30', 'matwork'),
      (3, 'Carla Verdi', '', 'active', 'none', 'monthly', '2026-01-01', '2026-11-30', 'reformer'),
      (4, 'Dora Esente', '', 'active', 'none', 'monthly', '2026-01-01', '', 'matwork'),
      (5, 'Elsa Sospesa', '', 'suspended', 'none', 'monthly', '2026-01-01', '2026-10-31', 'matwork'),
      (6, 'Fabio Prova', '', 'trial', 'reformer', 'monthly', '2026-11-01', '2026-11-30', 'reformer'),
      (7, 'Gino Bonifico', '', 'active', 'none', 'monthly', '2026-01-01', '2026-11-30', 'matwork');
    INSERT INTO payments (id, clientId, date, amountCents, method, service, priceItemKey, priceItemLabel) VALUES
      (10, 1, '2026-10-02', 7000, 'cash', 'matwork', 'abb_matwork_2', 'Matwork 2 a settimana'),
      (11, 3, '2026-10-01', 13000, 'transfer', 'reformer', 'abb_reformer_1', 'Reformer 1 a settimana'),
      (12, 3, '2026-11-03', 13000, 'transfer', 'reformer', 'abb_reformer_1', 'Reformer 1 a settimana'),
      (13, 3, '2026-11-20', 3500, 'cash', 'reformer', 'lez_reformer', '1 Lezione con Reformer'),
      (14, 5, '2026-11-05', 5000, 'cash', 'matwork', 'custom', 'Importo personalizzato'),
      (15, NULL, '2026-11-07', 2500, 'card', 'reformer', 'prova_reformer_coppia', 'Reformer (x persona in coppia)'),
      (16, 7, '2026-10-04', 5000, 'transfer', 'matwork', 'abb_matwork_1', 'Matwork 1 a settimana'),
      (17, 2, '2026-06-01', 5000, 'cash', 'matwork', 'abb_matwork_1', 'Matwork 1 a settimana'),
      (18, 7, '2026-11-23', 5000, 'transfer', 'matwork', 'abb_matwork_1', 'Matwork 1 a settimana');
    UPDATE payments SET competenceMonth = '2026-12' WHERE id = 18;
    INSERT INTO sessions VALUES (100, '2026-11-02'), (101, '2026-11-09'), (102, '2026-10-26'), (103, '2026-12-01');
    INSERT INTO enrollments VALUES
      (1, 100, 2, 'booked'), (2, 101, 2, 'attended'), (3, 102, 2, 'booked'), (4, 103, 2, 'booked'),
      (5, 100, 1, 'booked'), (6, 101, 1, 'cancelled'), (7, 100, 6, 'booked'), (8, 100, 4, 'booked');
    INSERT INTO payment_receipts VALUES
      (50, 7, '2026-11-06T10:00:00Z', '2026-11', 'pending_review', NULL, '2026-11-05', NULL, 5000, NULL, 'x'),
      (51, 3, '2026-11-03T10:00:00Z', '2026-11', 'auto_paid', 12, NULL, NULL, 13000, NULL, 'x'),
      (52, 1, '2026-11-04T10:00:00Z', '2026-11', 'rejected', NULL, NULL, NULL, 7000, NULL, 'x'),
      (53, 7, '2026-11-07T10:00:00Z', '', 'pending_review', NULL, NULL, NULL, NULL, NULL, 'x'),
      (54, 1, '2026-10-30T10:00:00Z', '2026-10', 'pending_review', NULL, NULL, NULL, 7000, NULL, 'x'),
      (55, 3, '2026-11-08T10:00:00Z', '2026-11', 'verified', NULL, NULL, NULL, 3500, NULL, 'x');
    INSERT INTO payment_receipt_links VALUES (1, 55, 13);
    INSERT INTO receipt_shared_submissions VALUES
      (1, '2026-11-10T08:00:00Z', '2026-11', 'Mario Rossi', NULL, 'needs_review'),
      (2, '2026-11-11T08:00:00Z', '2026-11', NULL, 'Luca', 'matched');
  `);
  for (const sql of promotionSchema) sqlite.exec(sql);
  const execute = ({ sql, args = [] }) => ({ rows: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) });
  return { batchRead: async (statements) => statements.map(execute) };
}

async function model(month = "2026-11", today = "2026-11-19") {
  const { batchRead } = memoryDb();
  const data = await readPaymentCheckData(batchRead, month);
  return buildPaymentCheckModel(data, { month, today, exemptIds: [4], printedAt: "19/11/2026 alle 10:00" });
}

test("formati: euro con punto delle migliaia, mese valido, voce per cosa", () => {
  assert.equal(euro(721000), "7.210,00 €");
  assert.equal(euro(5), "0,05 €");
  assert.equal(euro(123456789), "1.234.567,89 €");
  assert.equal(parseMonth("", "2026-11-19"), "2026-11");
  assert.equal(parseMonth("2026-02", "2026-11-19"), "2026-02");
  assert.throws(() => parseMonth("2026-13", "2026-11-19"), PaymentCheckError);
  assert.equal(paymentPurpose({ priceItemKey: "custom", priceItemLabel: "Bonifico manuale", service: "reformer" }), "Reformer (importo libero)");
  assert.equal(paymentPurpose({ priceItemKey: "abb_matwork_2", priceItemLabel: "Matwork 2 a settimana" }), "Matwork 2 a settimana");
});

test("letture: solo il mese scelto, bonifici non collegati, coda link unico", async () => {
  const { batchRead } = memoryDb();
  const data = await readPaymentCheckData(batchRead, "2026-11");
  assert.deepEqual(data.monthPayments.map((p) => p.id), [12, 14, 15, 13]);
  assert.deepEqual(data.previousPayments.map((p) => p.id).sort(), [10, 11, 16]);
  assert.deepEqual(data.lastPaymentsBefore.map((p) => `${p.clientId}:${p.id}`).sort(), ["1:10", "2:17", "3:11", "7:16"]);
  assert.deepEqual(data.lessonCounts.map((r) => `${r.clientId}:${r.lessons}`).sort(), ["1:1", "2:2", "4:1", "6:1"]);
  // 50: da registrare; 53: mese ricavato dalla data di caricamento; 51/55 collegati; 52 respinto; 54 di ottobre.
  assert.deepEqual(data.pendingReceipts.map((r) => r.id), [50, 53]);
  assert.ok(data.pendingReceipts.every((r) => !("fileBase64" in r)));
  assert.deepEqual(data.pendingSubmissions.map((s) => s.id), [1]);
});

test("modello: tutti i clienti in ordine, chi ha pagato e chi è da controllare", async () => {
  const m = await model();
  assert.equal(m.label, "novembre 2026");
  assert.equal(m.current, true);
  assert.deepEqual(m.rows.map((r) => r.name), [
    "anna Bianchi", "Carla Verdi", "Dora Esente", "Elsa Sospesa", "Fabio Prova", "Gino Bonifico", "Zoe Rossi",
  ]);
  const by = Object.fromEntries(m.rows.map((r) => [r.name, r]));

  // Pagato con due pagamenti: entrambi elencati, nota sul mese prima.
  assert.deepEqual(by["Carla Verdi"].paid.map((p) => [p.cents, p.methodLabel, p.date]), [
    [13000, "Bonifico", "2026-11-03"],
    [3500, "Contanti", "2026-11-20"],
  ]);
  assert.deepEqual(by["Carla Verdi"].notes, ["mese prima: 130,00 €"]);
  assert.equal(by["Carla Verdi"].check, false);

  // Abbonamento attivo, pagato a ottobre, nessun pagamento a novembre (stessa regola di "Da incassare").
  assert.equal(by["Zoe Rossi"].check, true);
  assert.deepEqual(by["Zoe Rossi"].reasons, ["abbonamento attivo, non ancora pagato (1 lezione a novembre in calendario)"]);
  assert.equal(by["Zoe Rossi"].lastBeforeText, "ultimo: 02/10/2026 · 70,00 € · contanti");

  // Sospesa ma in calendario: la pagina "Da incassare" non la vede, qui sì.
  assert.deepEqual(by["anna Bianchi"].reasons, ["in anagrafica è «Sospeso» ma ha 2 lezioni a novembre in calendario"]);
  assert.equal(by["anna Bianchi"].statusLabel, "Sospeso");

  // Ha pagato ma risulta sospesa.
  assert.deepEqual(by["Elsa Sospesa"].reasons, ["ha pagato ma in anagrafica è «Sospeso»: va riattivato"]);
  assert.equal(by["Elsa Sospesa"].paid[0].purpose, "Matwork (importo libero)");

  // Esente: mai da controllare anche se viene a lezione.
  assert.equal(by["Dora Esente"].statusLabel, "Esente");
  assert.equal(by["Dora Esente"].check, false);

  // In prova con lezioni.
  assert.match(by["Fabio Prova"].reasons[0], /^in prova, ha 1 lezione a novembre/);

  // Bonifici caricati ma non registrati (anche se il pagamento di dicembre esiste).
  assert.equal(by["Gino Bonifico"].reasons.length, 3);
  assert.match(by["Gino Bonifico"].reasons[1], /bonifico caricato il 06\/11 \(50,00 €\) ma non registrato/);

  assert.deepEqual(m.orphanPayments.map((p) => p.id), [15]);
  assert.deepEqual(m.pendingSubmissions.map((s) => s.name), ["Mario Rossi"]);
  assert.equal(m.totals.cents, 13000 + 3500 + 5000 + 2500);
  assert.deepEqual(m.totals.byMethod.filter((x) => x.count).map((x) => [x.method, x.count, x.cents]), [
    ["cash", 2, 8500], ["transfer", 1, 13000], ["card", 1, 2500],
  ]);
  assert.equal(m.totals.peoplePaid, 2);
  assert.equal(m.totals.toCheck, 5);
});

test("un pagamento anticipato compare soltanto nel mese di competenza", async () => {
  const november = await model();
  const december = await model("2026-12", "2026-12-01");
  assert.equal(november.rows.find((r) => r.name === "Gino Bonifico").paid.length, 0);
  const [payment] = december.rows.find((r) => r.name === "Gino Bonifico").paid;
  assert.equal(payment.date, "2026-11-23");
  assert.equal(payment.competenceMonth, "2026-12");
});

test("mese concluso: testo diverso e nessun riferimento al mese in corso", async () => {
  const m = await model("2026-10", "2026-11-19");
  assert.equal(m.current, false);
  assert.match(m.asOfText, /^Mese concluso/);
  const zoe = m.rows.find((r) => r.name === "Zoe Rossi");
  assert.equal(zoe.paid.length, 1);
});

test("pdf ed excel: si generano e l'excel contiene fogli, totale e testi sicuri", async () => {
  const m = await model();
  m.rows[0].name = "Anna & <Bianchi>";
  const pdf = await createPaymentCheckPdf(m);
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  const xlsx = createPaymentCheckXlsx(m);
  assert.equal(xlsx.subarray(0, 2).toString(), "PK");
  const text = xlsx.toString("utf8");
  assert.match(text, /<sheet name="Tutti i clienti" sheetId="1" r:id="rId1"\/>/);
  assert.match(text, /<sheet name="Da controllare" sheetId="2" r:id="rId2"\/>/);
  assert.match(text, /Anna &amp; &lt;Bianchi&gt;/);
  assert.match(text, /<f>SUM\(D6:D\d+\)<\/f><v>240<\/v>/);
  assert.match(text, /_xlnm.Print_Titles/);
});

test("excel: colonne e date", () => {
  assert.equal(columnName(0), "A");
  assert.equal(columnName(25), "Z");
  assert.equal(columnName(26), "AA");
  assert.equal(excelDate("2026-11-03"), 46329);
  assert.equal(excelDate("x"), null);
});
