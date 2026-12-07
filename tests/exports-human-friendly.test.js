const test = require("node:test");
const assert = require("node:assert/strict");

const exportRoute = require("../routes/exports");

const {
  CSV_SEPARATOR,
  CSV_EOL,
  EXPORT_HEADERS,
  HUMAN_EXPORT_QA_CHECKLIST,
  buildCsvString,
  buildHumanExportQa,
  csvInfoRows,
  euroFromCents,
  formatDateIt,
} = exportRoute.__testables;

test("CSV pagamenti usa intestazioni umane e ordine leggibile", () => {
  const headers = EXPORT_HEADERS.payments;
  const joined = headers.join(" ");

  assert.equal(headers[0], "Data pagamento");
  assert.equal(headers[1], "Cliente");
  assert.equal(headers[6], "Importo (EUR)");
  assert.deepEqual(headers.slice(-2), ["Registrato il", "Mese di competenza"]);
  assert.ok(!/(clientId|amountCents|date\b|amount\b)/i.test(joined));
});

test("CSV include blocco riepilogo iniziale e riga totale finale", () => {
  const infoRows = csvInfoRows({
    reportName: "Ricavi - Pagamenti",
    period: { range: "month", month: "2026-02", year: 2026 },
    rowCount: 2,
    extraRows: [["Totale incassi (EUR)", "30,00"]],
  });
  const footerRows = [
    ["TOTALE INCASSI", "", "", "", "", "", "30,00", "", "", "", "", "", ""],
  ];
  const dataRows = [
    [
      "10/02/2026",
      "Anna Verdi",
      "Pilates Matwork",
      "Aurora",
      "Mensile",
      "Carta / POS",
      "20,00",
      "Q-2026-001",
      "",
      11,
      3,
      "10/02/2026 10:30",
      "2026-02",
    ],
    [
      "11/02/2026",
      "Maria Neri",
      "Pilates Reformer",
      "Livia",
      "Pacchetto",
      "Bonifico",
      "10,00",
      "Q-2026-002",
      "",
      12,
      4,
      "11/02/2026 09:10",
      "2026-02",
    ],
  ];

  const csv = buildCsvString(EXPORT_HEADERS.payments, dataRows, { infoRows, footerRows });
  const lines = csv.split(CSV_EOL);

  assert.ok(lines[0].startsWith(`Report${CSV_SEPARATOR}Ricavi - Pagamenti`));
  assert.equal(lines[infoRows.length], "");
  assert.ok(lines[infoRows.length + 1].startsWith("Data pagamento;Cliente;"));
  assert.ok(csv.includes(`${CSV_EOL}${CSV_EOL}TOTALE INCASSI;`));
});

test("Checklist QA leggibilita export completa e verificabile", () => {
  const infoRows = csvInfoRows({
    reportName: "Anagrafica clienti",
    period: { range: "all", month: "2026-02", year: 2026 },
    rowCount: 1,
  });
  const headers = EXPORT_HEADERS.clients;
  const rows = [
    [
      "Giulia Bianchi",
      "0000000002",
      "giulia@example.test",
      "Attivo",
      "Pilates Matwork",
      "Aurora",
      "Mensile",
      "Nessuna",
      "01/02/2026",
      "01/03/2026",
      8,
      6,
      2,
      "",
      21,
      "01/02/2026 11:00",
      "03/02/2026 12:15",
    ],
  ];
  const qa = buildHumanExportQa({ infoRows, headers, rows, footerRows: [] });

  assert.equal(qa.ok, true);
  assert.ok(Array.isArray(qa.checks));
  assert.equal(HUMAN_EXPORT_QA_CHECKLIST.length >= 6, true);
});

test("Formati italiani per importi e date", () => {
  assert.equal(euroFromCents(123456), "1.234,56");
  assert.equal(formatDateIt("2026-02-21"), "21/02/2026");
});
