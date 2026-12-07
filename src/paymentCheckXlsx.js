// Excel del controllo pagamenti: stesso contenuto del PDF, comodo da filtrare
// al computer. Foglio 1 "Tutti i clienti" (una riga per pagamento, nome sempre
// ripetuto per poter filtrare), foglio 2 "Da controllare".
const { createXlsxBuffer, columnName } = require("./xlsxWriter");
const { euro, dateLong } = require("./paymentCheckModel");

// Excel non ricalcola da solo l'altezza delle righe con testo a capo: la stimiamo.
function wrapHeight(text, colWidth) {
  const lines = Math.max(1, Math.ceil(String(text || "").length / Math.max(10, colWidth - 2)));
  return lines > 1 ? lines * 14 + 2 : undefined;
}

function methodsSummary(model) {
  return model.totals.byMethod
    .filter((m) => m.count || ["cash", "transfer"].includes(m.method))
    .map((m) => `${m.label} ${euro(m.cents)} (${m.count})`)
    .join(" · ");
}

function allClientsSheet(model) {
  const headers = ["Controllato", "Cliente", "Stato", "Pagato", "Come", "Giorno", "Per cosa / ultimo pagamento", "Da controllare"];
  const width = headers.length;
  const last = columnName(width - 1);
  const rows = [
    { height: 22, cells: [{ v: `Pagamenti di ${model.label}`, s: "title" }] },
    { cells: [{ v: model.asOfText, s: "muted" }] },
    { cells: [{ v: `Incassato: ${euro(model.totals.cents)} (${model.totals.payments} pagamenti, ${model.totals.peoplePaid} persone) · ${methodsSummary(model)}`, s: "bold" }] },
    { cells: [{ v: "Scrivi una x in «Controllato» quando trovi il pagamento nella cassa (contanti) o nell'estratto conto (bonifici).", s: "muted" }] },
    { height: 20, cells: headers.map((h) => ({ v: h, s: "header" })) },
  ];
  const firstData = rows.length + 1;
  for (const row of model.rows) {
    const flag = row.check ? row.reasons.join("; ") : "";
    const nameStyle = !row.paid.length && !row.check && ["suspended", "expired"].includes(row.status) ? "cellMuted" : "cell";
    if (row.paid.length) {
      row.paid.forEach((p, i) => {
        rows.push({ height: i === 0 ? wrapHeight(flag, 60) : undefined, cells: [
          { v: "", s: "box" },
          { v: row.name, s: nameStyle },
          { v: row.statusLabel, s: "cell" },
          { v: p.cents / 100, s: "money" },
          { v: p.methodLabel, s: "cell" },
          { v: p.date, t: "date", s: "date" },
          { v: [p.purpose, i === 0 ? row.notes.join(" · ") : ""].filter(Boolean).join(" · "), s: "cell" },
          flag && i === 0 ? { v: flag, s: "flag" } : { v: "", s: "cell" },
        ] });
      });
    } else {
      rows.push({ height: wrapHeight(flag, 60), cells: [
        { v: "", s: "box" },
        { v: row.name, s: nameStyle },
        { v: row.statusLabel, s: nameStyle },
        { v: "", s: "cell" },
        { v: "", s: "cell" },
        { v: "", s: "cell" },
        { v: row.lastBeforeText, s: "cellMuted" },
        flag ? { v: flag, s: "flag" } : { v: "", s: "cell" },
      ] });
    }
  }
  const lastData = rows.length;
  rows.push(null);
  rows.push({ cells: [
    null,
    { v: `Totale incassato a ${model.monthName}`, s: "bold" },
    null,
    { v: model.totals.cents / 100, f: lastData >= firstData ? `SUM(D${firstData}:D${lastData})` : "0", s: "moneyBold" },
  ] });
  return {
    name: "Tutti i clienti",
    tabSelected: true,
    landscape: true,
    cols: [11, 30, 11, 12, 12, 12, 46, 60],
    rows,
    merges: [`A1:${last}1`, `A2:${last}2`, `A3:${last}3`, `A4:${last}4`],
    freezeRows: 5,
    autoFilter: `A5:${last}${Math.max(lastData, 5)}`,
    printTitleRows: [5, 5],
    footerLeft: `Studio Demo · Pagamenti di ${model.label}`,
  };
}

function toCheckSheet(model) {
  const headers = ["Fatto", "Cliente", "Telefono", "Stato", "Perché è da controllare", "Ultimo pagamento", "Esito"];
  const last = columnName(headers.length - 1);
  const rows = [
    { height: 22, cells: [{ v: `Da controllare · ${model.label} (${model.toCheck.length})`, s: "title" }] },
    { cells: [{ v: model.asOfText, s: "muted" }] },
    { height: 20, cells: headers.map((h) => ({ v: h, s: "header" })) },
  ];
  for (const row of model.toCheck) {
    const prev = row.lastBefore;
    rows.push({ height: wrapHeight(row.reasons.join("; "), 70), cells: [
      { v: "", s: "box" },
      { v: row.name, s: "cell" },
      { v: row.phone, s: "cell" },
      { v: row.statusLabel, s: "cell" },
      { v: row.reasons.join("; "), s: "flag" },
      { v: prev ? `${dateLong(prev.date)} · ${euro(prev.cents)} · ${prev.methodLabel.toLowerCase()}` : "mai pagato", s: "cell" },
      { v: "", s: "cell" },
    ] });
  }
  const extras = [
    ...model.pendingSubmissions.map((s) => `Bonifico inviato col link unico il ${dateLong(s.uploaded)} da «${s.name}»: da associare a un cliente.`),
    ...model.orphanPayments.map((p) => `Pagamento del ${dateLong(p.date)} di ${euro(p.cents)} (${p.methodLabel.toLowerCase()}) senza cliente collegato.`),
  ];
  if (extras.length) {
    rows.push(null);
    rows.push({ cells: [null, { v: "Altro da sistemare nell'app", s: "bold" }] });
    for (const line of extras) rows.push({ cells: [{ v: "", s: "box" }, { v: line, s: "flag" }] });
  }
  if (!model.toCheck.length && !extras.length) {
    rows.push({ cells: [null, { v: "Nessuno: tutti i clienti attesi hanno un pagamento registrato.", s: "muted" }] });
  }
  return {
    name: "Da controllare",
    landscape: true,
    cols: [8, 30, 16, 11, 70, 34, 30],
    rows,
    merges: [`A1:${last}1`, `A2:${last}2`],
    freezeRows: 3,
    printTitleRows: [3, 3],
    footerLeft: `Studio Demo · Da controllare ${model.label}`,
  };
}

function createPaymentCheckXlsx(model) {
  return createXlsxBuffer({
    title: `Controllo pagamenti ${model.label}`,
    sheets: [allClientsSheet(model), toCheckSheet(model)],
  });
}

module.exports = { createPaymentCheckXlsx };
