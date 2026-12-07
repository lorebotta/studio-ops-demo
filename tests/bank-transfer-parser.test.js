const test = require("node:test");
const assert = require("node:assert/strict");

const { parseBankTransferText, parseAmountToken } = require("../src/bankTransferParser");

test("parsing base italiano con euro e data dd/mm/yyyy", () => {
  const parsed = parseBankTransferText("Importo bonifico EUR 50,00\nData operazione 01/03/2026");
  assert.equal(parsed.amount && parsed.amount.valueCents, 5000);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-01");
});

test("parsing separatori migliaia italiani", () => {
  const parsed = parseBankTransferText("Totale € 1.234,56 eseguito il 2026-03-02");
  assert.equal(parsed.amount && parsed.amount.valueCents, 123456);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-02");
});

test("parsing formato inglese con punto decimale", () => {
  const parsed = parseBankTransferText("Bank transfer amount 40.50 EUR on 2 Mar 2026");
  assert.equal(parsed.amount && parsed.amount.valueCents, 4050);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-02");
});

test("parsing data con anno a due cifre", () => {
  const parsed = parseBankTransferText("Bonifico disposto il 02-03-26 importo 75,00");
  assert.equal(parsed.amount && parsed.amount.valueCents, 7500);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-02");
});

test("parsing importo con spazi come separatori", () => {
  const parsed = parseBankTransferText("IMPORTO 4 500,00 - DATA VALUTA 03.03.2026");
  assert.equal(parsed.amount && parsed.amount.valueCents, 450000);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-03");
});

test("parsing importo con apostrofo e punto", () => {
  const cents = parseAmountToken("1'250.00");
  assert.equal(cents, 125000);

  const parsed = parseBankTransferText("PAGAMENTO: 1'250.00 EUR\nDATA 2026-03-04");
  assert.equal(parsed.amount && parsed.amount.valueCents, 125000);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-04");
});

test("scelta importo corretta vicino keyword importo", () => {
  const parsed = parseBankTransferText(
    "Riferimento CRO 202603050001\nSaldo disponibile 9999,99\nImporto bonifico 40,00\nData 05/03/2026",
  );
  assert.equal(parsed.amount && parsed.amount.valueCents, 4000);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-05");
});

test("preferisce importo bonifico rispetto a commissioni", () => {
  const parsed = parseBankTransferText(
    "Importo commissione 12,00\nImporto bonifico 180\nData operazione 05/03/2026",
  );
  assert.equal(parsed.amount && parsed.amount.valueCents, 18000);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-05");
});

test("calcola importo netto da totale meno commissione", () => {
  const parsed = parseBankTransferText(
    "Totale operazione 71,00 EUR\nCommissione bonifico 1,00 EUR\nData operazione 05/03/2026",
  );
  assert.equal(parsed.amount && parsed.amount.valueCents, 7000);
  assert.equal(String((parsed.amount && parsed.amount.source) || ""), "total_minus_fee");
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-05");
});

test("mantiene importo bonifico quando presente insieme a totale e spese", () => {
  const parsed = parseBankTransferText(
    "Importo bonifico 70,00 EUR\nTotale addebitato 71,00 EUR\nSpese operazione 1,00 EUR\nData operazione 05/03/2026",
  );
  assert.equal(parsed.amount && parsed.amount.valueCents, 7000);
  assert.equal(String((parsed.amount && parsed.amount.source) || "").includes("transfer_keyword"), true);
  assert.equal(parsed.transferDate && parsed.transferDate.value, "2026-03-05");
});

test("testo senza dati utili produce nessun importo/data", () => {
  const parsed = parseBankTransferText("Documento illeggibile senza importo e senza date riconoscibili");
  assert.equal(parsed.amount, null);
  assert.equal(parsed.transferDate, null);
  assert.ok(parsed.overallConfidence < 0.4);
});
