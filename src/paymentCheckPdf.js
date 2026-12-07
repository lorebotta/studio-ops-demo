// PDF "Controllo pagamenti del mese": A4 verticale, da stampare e spuntare a
// penna. Prima pagina con riepilogo degli incassi e l'elenco "Da controllare";
// poi tutti i clienti dalla A alla Z, una riga ciascuno (una riga per ogni
// pagamento se nel mese ne ha fatti più di uno).
const PDFDocument = require("pdfkit");
const { safe, fit, put } = require("./pdfText");
const { euro, dateShort } = require("./paymentCheckModel");

const PAGE = { w: 595.28, h: 841.89 };
const M = 26;
const W = PAGE.w - 2 * M;
const BOTTOM = PAGE.h - M - 18;
const C = {
  ink: "#102E38",
  muted: "#5C757F",
  faint: "#8FA3AA",
  line: "#D3DEE2",
  zebra: "#F5F8F9",
  band: "#102E38",
  white: "#FFFFFF",
  check: "#8A4700",
  checkSoft: "#FFF1D6",
  ok: "#2E7D32",
};
const LINE_H = 13.5;

function box(doc, x, y, size = 8) {
  doc.save().lineWidth(0.8).strokeColor(C.ink).rect(x, y, size, size).stroke().restore();
}

function hr(doc, y, color = C.line, width = 0.5) {
  doc.save().lineWidth(width).strokeColor(color).moveTo(M, y).lineTo(M + W, y).stroke().restore();
}

// ------------------------------------------------------------- prima pagina

function header(doc, model, continued) {
  if (continued) {
    doc.font("Helvetica-Bold").fontSize(10).fillColor(C.ink);
    put(doc, `Pagamenti di ${model.label} (segue)`, M, M);
    hr(doc, M + 14, C.ink, 0.8);
    return M + 20;
  }
  doc.font("Helvetica").fontSize(8.5).fillColor(C.muted);
  put(doc, "Studio Demo · Controllo pagamenti del mese", M, M);
  doc.font("Helvetica-Bold").fontSize(19).fillColor(C.ink);
  put(doc, `Pagamenti di ${model.label}`, M, M + 11);
  doc.font("Helvetica").fontSize(8.5).fillColor(model.current ? C.check : C.muted);
  put(doc, model.asOfText, M, M + 17, { width: W, align: "right" });
  return M + 40;
}

function summary(doc, model, y) {
  const t = model.totals;
  const methods = t.byMethod.filter((m) => m.count || ["cash", "transfer"].includes(m.method));
  const tiles = [
    { label: "Incassato nel mese", value: euro(t.cents), sub: `${t.payments} pagamenti · ${t.peoplePaid} persone`, strong: true },
    ...methods.map((m) => ({
      label: m.method === "cash" ? "Contanti (confronta con la cassa)"
        : m.method === "transfer" ? "Bonifici (confronta con l'estratto conto)" : m.label,
      value: euro(m.cents),
      sub: `${m.count} ${m.count === 1 ? "pagamento" : "pagamenti"}`,
    })),
  ];
  const gap = 8;
  const tw = (W - gap * (tiles.length - 1)) / tiles.length;
  tiles.forEach((tile, i) => {
    const x = M + i * (tw + gap);
    doc.save().lineWidth(tile.strong ? 1.2 : 0.7).strokeColor(tile.strong ? C.ink : C.line).rect(x, y, tw, 46).stroke().restore();
    doc.font("Helvetica").fontSize(7.6).fillColor(C.muted);
    put(doc, fit(doc, tile.label, tw - 12), x + 6, y + 6);
    doc.font("Helvetica-Bold").fontSize(15).fillColor(C.ink);
    put(doc, tile.value, x + 6, y + 17);
    doc.font("Helvetica").fontSize(7.6).fillColor(C.muted);
    put(doc, tile.sub, x + 6, y + 35);
  });
  y += 54;
  doc.font("Helvetica-Bold").fontSize(9).fillColor(t.toCheck ? C.check : C.ok);
  put(doc, t.toCheck
    ? `Da controllare: ${t.toCheck} ${t.toCheck === 1 ? "cliente" : "clienti"}`
    : "Nessun cliente da controllare", M, y);
  doc.font("Helvetica").fontSize(9).fillColor(C.muted);
  put(doc, `Clienti in elenco: ${t.clients} (tutti quelli in anagrafica)`, M, y, { width: W, align: "right" });
  y += 14;
  doc.font("Helvetica").fontSize(8.3).fillColor(C.ink);
  const how = "Come si usa: 1) per ogni nome «Da controllare» verifica se ha pagato e scrivi l'esito; "
    + "2) nell'elenco completo spunta la casella di ogni pagamento quando lo trovi nella cassa (contanti) "
    + "o nell'estratto conto (bonifici). Se trovi un pagamento che qui non c'è, segnalo: va inserito nell'app.";
  doc.text(safe(how), M, y, { width: W, lineGap: 1 });
  return doc.y + 8;
}

function sectionTitle(doc, title, y, color = C.ink) {
  doc.font("Helvetica-Bold").fontSize(11).fillColor(color);
  put(doc, title, M, y);
  return y + 15;
}

// ------------------------------------------------------------- da controllare

const CHECK_COLS = { box: 14, name: 150, why: 0, last: 112, esito: 70 };
CHECK_COLS.why = W - CHECK_COLS.box - CHECK_COLS.name - CHECK_COLS.last - CHECK_COLS.esito;

function checkRowHeight(doc, row) {
  doc.font("Helvetica").fontSize(8.2);
  const why = doc.heightOfString(safe(row.reasons.join("; ")), { width: CHECK_COLS.why - 8 });
  return Math.max(row.phone ? 24 : 18, why + 8);
}

function checkTableHeader(doc, y) {
  doc.save().fillColor(C.check).rect(M, y, W, 15).fill().restore();
  doc.font("Helvetica-Bold").fontSize(7.8).fillColor(C.white);
  let x = M + CHECK_COLS.box;
  put(doc, "Cliente", x + 2, y + 4.5); x += CHECK_COLS.name;
  put(doc, "Perché è da controllare", x + 2, y + 4.5); x += CHECK_COLS.why;
  put(doc, "Ultimo pagamento registrato", x + 2, y + 4.5); x += CHECK_COLS.last;
  put(doc, "Esito (a penna)", x + 2, y + 4.5);
  return y + 15;
}

function drawCheckRow(doc, row, y) {
  const h = checkRowHeight(doc, row);
  box(doc, M + 2, y + 5);
  let x = M + CHECK_COLS.box;
  doc.font("Helvetica-Bold").fontSize(9).fillColor(C.ink);
  put(doc, fit(doc, row.name, CHECK_COLS.name - 6), x + 2, y + 4);
  doc.font("Helvetica").fontSize(7.2).fillColor(C.muted);
  put(doc, fit(doc, [row.statusLabel, row.phone ? `tel. ${row.phone}` : ""].filter(Boolean).join(" · "), CHECK_COLS.name - 6), x + 2, y + 14.5);
  x += CHECK_COLS.name;
  doc.font("Helvetica").fontSize(8.2).fillColor(C.ink);
  doc.text(safe(row.reasons.join("; ")), x + 2, y + 4, { width: CHECK_COLS.why - 8 });
  x += CHECK_COLS.why;
  doc.font("Helvetica").fontSize(7.8).fillColor(C.muted);
  const last = row.lastBefore
    ? `${dateShort(row.lastBefore.date)}/${row.lastBefore.date.slice(2, 4)} · ${euro(row.lastBefore.cents)}`
    : "mai pagato";
  put(doc, last, x + 2, y + 4);
  if (row.lastBefore) put(doc, row.lastBefore.methodLabel.toLowerCase(), x + 2, y + 13.5);
  x += CHECK_COLS.last;
  doc.save().lineWidth(0.6).strokeColor(C.line).moveTo(x + 4, y + h - 4).lineTo(M + W - 2, y + h - 4).stroke().restore();
  hr(doc, y + h);
  return h;
}

// ------------------------------------------------------------- elenco completo

const ALL_COLS = { box: 14, name: 150, status: 50, amount: 58, method: 54, day: 34, detail: 0 };
ALL_COLS.detail = W - ALL_COLS.box - ALL_COLS.name - ALL_COLS.status - ALL_COLS.amount - ALL_COLS.method - ALL_COLS.day;

function allTableHeader(doc, y, model) {
  doc.save().fillColor(C.band).rect(M, y, W, 15).fill().restore();
  doc.font("Helvetica-Bold").fontSize(7.8).fillColor(C.white);
  let x = M + ALL_COLS.box;
  put(doc, "Cliente", x + 2, y + 4.5); x += ALL_COLS.name;
  put(doc, "Stato", x + 2, y + 4.5); x += ALL_COLS.status;
  put(doc, "Pagato", x, y + 4.5, { width: ALL_COLS.amount - 4, align: "right" }); x += ALL_COLS.amount;
  put(doc, "Come", x + 4, y + 4.5); x += ALL_COLS.method;
  put(doc, "Giorno", x + 2, y + 4.5); x += ALL_COLS.day;
  put(doc, "Per cosa / ultimo pagamento", x + 2, y + 4.5);
  return y + 15;
}

// Una riga per pagamento; chi non ha pagato sta su una riga sola. Il motivo
// completo dei "da controllare" è nella prima pagina: qui solo il segnale, salvo
// il caso raro di chi ha pagato ma è da sistemare in anagrafica.
function allRowLines(row) {
  if (row.paid.length) return row.paid.length + (row.check ? 1 : 0);
  return 1;
}

function drawAllRow(doc, row, y, index) {
  const lines = allRowLines(row);
  const h = lines * LINE_H + 3;
  if (row.check) doc.save().fillColor(C.checkSoft).rect(M, y, W, h).fill().restore();
  else if (index % 2) doc.save().fillColor(C.zebra).rect(M, y, W, h).fill().restore();
  const quiet = !row.paid.length && !row.check && ["suspended", "expired"].includes(row.status);
  const textColor = quiet ? C.muted : C.ink;
  let x = M + ALL_COLS.box;
  doc.font(row.check ? "Helvetica-Bold" : "Helvetica").fontSize(8.8).fillColor(textColor);
  put(doc, fit(doc, row.name, ALL_COLS.name - 6), x + 2, y + 3.5);
  x += ALL_COLS.name;
  doc.font("Helvetica").fontSize(7.8).fillColor(row.status === "active" ? C.ink : C.muted);
  put(doc, row.statusLabel, x + 2, y + 4.2);
  x += ALL_COLS.status;
  const amountX = x;
  const methodX = amountX + ALL_COLS.amount;
  const dayX = methodX + ALL_COLS.method;
  const detailX = dayX + ALL_COLS.day;

  if (row.paid.length) {
    row.paid.forEach((p, i) => {
      const ly = y + 3.5 + i * LINE_H;
      box(doc, M + 2, ly + 0.5);
      doc.font("Helvetica-Bold").fontSize(8.8).fillColor(C.ink);
      put(doc, euro(p.cents), amountX, ly, { width: ALL_COLS.amount - 4, align: "right" });
      doc.font("Helvetica").fontSize(8.2);
      put(doc, p.methodLabel, methodX + 4, ly + 0.4);
      put(doc, dateShort(p.date), dayX + 2, ly + 0.4);
      doc.font("Helvetica").fontSize(7.6).fillColor(C.muted);
      const detail = [p.purpose, i === 0 ? row.notes.join(" · ") : ""].filter(Boolean).join(" · ");
      put(doc, fit(doc, detail, ALL_COLS.detail - 4), detailX + 2, ly + 0.8);
    });
  } else {
    box(doc, M + 2, y + 4);
    doc.font("Helvetica").fontSize(8.8).fillColor(C.faint);
    put(doc, "—", amountX, y + 3.5, { width: ALL_COLS.amount - 4, align: "right" });
    if (row.check) {
      doc.font("Helvetica-Bold").fontSize(7.6).fillColor(C.check);
      put(doc, "DA CONTROLLARE", methodX + 4, y + 4.3);
    }
    doc.font("Helvetica").fontSize(7.6).fillColor(C.muted);
    put(doc, fit(doc, row.lastBeforeText, ALL_COLS.detail - 4), detailX + 2, y + 4.3);
  }
  if (row.check && row.paid.length) {
    const ly = y + 3.5 + (lines - 1) * LINE_H;
    doc.font("Helvetica-Bold").fontSize(7.6).fillColor(C.check);
    put(doc, fit(doc, `Da controllare: ${row.reasons.join("; ")}`, W - ALL_COLS.box - 8), M + ALL_COLS.box + 2, ly + 0.8);
  }
  hr(doc, y + h, C.line, 0.4);
  return h;
}

// ------------------------------------------------------------- documento

function drawFooters(doc, model) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const y = PAGE.h - M + 6;
    hr(doc, y - 5);
    doc.font("Helvetica").fontSize(7.3).fillColor(C.muted);
    put(doc, `Studio Demo · Controllo pagamenti di ${model.label}`, M, y);
    put(doc, `Stampato il ${model.printedAt} · Pagina ${i - range.start + 1} di ${range.count}`, M, y, { width: W, align: "right" });
  }
}

function createPaymentCheckPdf(model) {
  const doc = new PDFDocument({
    autoFirstPage: false,
    bufferPages: true,
    margin: 0,
    size: "A4",
    info: { Title: safe(`Controllo pagamenti ${model.label}`), Author: "Studio Demo" },
  });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const newPage = () => {
    doc.addPage({ size: "A4", layout: "portrait", margin: 0 });
    return header(doc, model, true);
  };

  doc.addPage({ size: "A4", layout: "portrait", margin: 0 });
  let y = header(doc, model, false);
  y = summary(doc, model, y);

  // 1. Da controllare
  y = sectionTitle(doc, `Da controllare (${model.toCheck.length})`, y + 4, model.toCheck.length ? C.check : C.ok);
  if (!model.toCheck.length) {
    doc.font("Helvetica").fontSize(9).fillColor(C.muted);
    put(doc, "Tutti i clienti attesi hanno un pagamento registrato e non ci sono bonifici in sospeso.", M, y);
    y += 16;
  } else {
    y = checkTableHeader(doc, y);
    for (const row of model.toCheck) {
      const h = checkRowHeight(doc, row);
      if (y + h > BOTTOM) { y = newPage(); y = checkTableHeader(doc, y); }
      y += drawCheckRow(doc, row, y);
    }
    y += 6;
  }

  // 2. Bonifici dal link unico ancora da associare e pagamenti senza cliente.
  const extras = [
    ...model.pendingSubmissions.map((s) => `Bonifico inviato col link unico il ${dateShort(s.uploaded)} da «${s.name}»: da associare a un cliente (pagina Bonifici).`),
    ...model.orphanPayments.map((p) => `Pagamento del ${dateShort(p.date)} di ${euro(p.cents)} (${p.methodLabel.toLowerCase()}) senza cliente collegato.`),
  ];
  if (extras.length) {
    if (y + 30 > BOTTOM) y = newPage();
    y = sectionTitle(doc, `Altro da sistemare nell'app (${extras.length})`, y + 2, C.check);
    doc.font("Helvetica").fontSize(8.4).fillColor(C.ink);
    for (const line of extras) {
      if (y + 13 > BOTTOM) y = newPage();
      box(doc, M + 2, y + 1);
      put(doc, fit(doc, line, W - 18), M + 16, y + 0.5);
      y += 13;
    }
    y += 6;
  }

  // 3. Tutti i clienti dalla A alla Z.
  if (y + 60 > BOTTOM) y = newPage();
  y = sectionTitle(doc, `Tutti i clienti dalla A alla Z (${model.rows.length})`, y + 2);
  y = allTableHeader(doc, y, model);
  model.rows.forEach((row, index) => {
    const h = allRowLines(row) * LINE_H + 3;
    if (y + h > BOTTOM) { y = newPage(); y = allTableHeader(doc, y, model); }
    y += drawAllRow(doc, row, y, index);
  });
  if (y + 20 > BOTTOM) y = newPage();
  doc.font("Helvetica-Bold").fontSize(9.5).fillColor(C.ink);
  put(doc, `Totale incassato a ${model.monthName}: ${euro(model.totals.cents)} (${model.totals.payments} pagamenti)`, M, y + 6, { width: W, align: "right" });

  drawFooters(doc, model);
  doc.end();
  return done;
}

module.exports = { createPaymentCheckPdf };
