// Registro presenze per corso, in PDF A4 verticale, pensato per la stampa di
// casa e per essere compilato a penna. Ogni corso fisso (es. "Martedì 18:30
// Matwork con Aurora") compare una volta sola: iscritti in riga, date del
// periodo in colonna, una casella dove segnare la presenza. Due colonne di
// corsi per pagina: un mese intero sta in pochi fogli.
const PDFDocument = require("pdfkit");
const { instructorLabel } = require("./instructors");
const { safe, fit, put } = require("./pdfText");

const PAGE = { w: 595.28, h: 841.89 };
const M = 26;
const GAP = 12;
const COL_W = (PAGE.w - 2 * M - GAP) / 2;
const FOOTER = 22;
const R = { head: 25, dates: 13, row: 14.5, more: 10, gap: 9, dateW: 23 };
const C = {
  ink: "#102E38",
  muted: "#5C757F",
  faint: "#8FA3AA",
  line: "#D3DEE2",
  grid: "#E3EAED",
  notBooked: "#E9EEF0",
  writeLine: "#AFC0C6",
  holiday: "#8A4700",
  holidaySoft: "#FFF1D6",
};
const INSTRUCTOR_COLORS = {
  aurora: { color: "#C62828", soft: "#FDECEA" },
  diana: { color: "#01579B", soft: "#E3F2FB" },
  iris: { color: "#2E7D32", soft: "#E8F5E9" },
  livia: { color: "#5F6B72", soft: "#EEF1F2" },
};
const FALLBACK_COLOR = { color: "#5C757F", soft: "#F1F4F5" };
function colorsOf(instructor) {
  return INSTRUCTOR_COLORS[instructor] || FALLBACK_COLOR;
}

function box(doc, x, y, size, mark) {
  doc.save().lineWidth(0.8).strokeColor(C.ink).rect(x, y, size, size).stroke();
  if (mark === "check") {
    doc.lineWidth(1.3).moveTo(x + 1.6, y + size / 2).lineTo(x + size / 2 - 0.5, y + size - 1.6)
      .lineTo(x + size - 1.2, y + 1.4).stroke();
  }
  doc.restore();
}

// ------------------------------------------------------------- intestazione

function legendLine(doc, model, y, { full }) {
  let x = M;
  doc.font("Helvetica").fontSize(7.8).fillColor(C.muted);
  put(doc, "Insegnanti:", x, y);
  x += doc.widthOfString("Insegnanti:") + 5;
  const keys = model.instructors.length ? model.instructors : ["aurora", "diana", "iris"];
  for (const key of keys) {
    const { color } = colorsOf(key);
    doc.save().fillColor(color).rect(x, y + 0.5, 7, 7).fill().restore();
    doc.font("Helvetica-Bold").fontSize(7.8).fillColor(color);
    const label = safe(instructorLabel(key));
    put(doc, label, x + 9, y);
    x += 9 + doc.widthOfString(label) + 10;
  }
  if (!full) return 11;

  // Seconda riga: come si legge e come si compila.
  const y2 = y + 12;
  x = M;
  doc.font("Helvetica").fontSize(7.8).fillColor(C.ink);
  box(doc, x, y2, 7.5, "");
  put(doc, "= prenotato: fai una X se viene", x + 10, y2 + 0.3);
  x += 10 + doc.widthOfString("= prenotato: fai una X se viene") + 12;
  doc.save().fillColor(C.notBooked).rect(x, y2 - 0.5, 12, 8.5).fill().restore();
  put(doc, "= non prenotato quel giorno", x + 15, y2 + 0.3);
  x += 15 + doc.widthOfString("= non prenotato quel giorno") + 12;
  doc.fillColor(C.muted);
  put(doc, "disd. = disdetta   R = recupero   * = non in anagrafica", x, y2 + 0.3);
  return 24;
}

function firstPageHeader(doc, model) {
  const W = PAGE.w - 2 * M;
  doc.font("Helvetica").fontSize(8.5).fillColor(C.muted);
  put(doc, `Studio Demo · Registro presenze per corso${model.filterLabel ? ` · ${model.filterLabel}` : ""}`, M, M);
  doc.font("Helvetica-Bold").fontSize(18).fillColor(C.ink);
  const title = `Registro presenze · ${model.label}`;
  put(doc, fit(doc, title, W - 170), M, M + 11);
  doc.font("Helvetica-Bold").fontSize(9.5).fillColor(C.ink);
  put(doc, `${model.courses.length} corsi · ${model.lessons} lezioni`, M, M + 12, { width: W, align: "right" });
  doc.font("Helvetica").fontSize(8).fillColor(C.muted);
  put(doc, `${model.people} persone · ${model.bookings} prenotazioni`, M, M + 24, { width: W, align: "right" });
  let y = M + 36;
  y += legendLine(doc, model, y, { full: true });
  if (model.holidays.length) {
    const list = model.holidays.map((h) => `${Number(h.date.slice(8))}/${Number(h.date.slice(5, 7))} ${h.name}`).join(" · ");
    doc.save().fillColor(C.holidaySoft).rect(M, y, W, 13).fill().restore();
    doc.font("Helvetica-Bold").fontSize(7.8).fillColor(C.holiday);
    put(doc, fit(doc, `Festivi con lezioni in calendario: ${list} (colonna arancione) · controlla se si svolgono`, W - 8), M + 4, y + 3);
    y += 16;
  }
  doc.save().lineWidth(1).strokeColor(C.ink).moveTo(M, y + 1).lineTo(M + W, y + 1).stroke().restore();
  return y + 7;
}

function nextPageHeader(doc, model) {
  const W = PAGE.w - 2 * M;
  doc.font("Helvetica-Bold").fontSize(10).fillColor(C.ink);
  put(doc, `Registro presenze · ${model.label}${model.filterLabel ? ` · ${model.filterLabel}` : ""} (segue)`, M, M);
  const y = M + 14;
  legendLine(doc, model, y, { full: false });
  doc.save().lineWidth(0.8).strokeColor(C.ink).moveTo(M, y + 12).lineTo(M + W, y + 12).stroke().restore();
  return y + 18;
}

// ------------------------------------------------------------- blocco corso

function notesText(course) {
  return course.notes.length ? `Nota: ${course.notes.join(" · ")}` : "";
}

function courseHeight(doc, course) {
  let h = R.head + R.dates + (course.rows.length + course.blankRows) * R.row;
  if (!course.rows.length && !course.blankRows) h += R.row;
  if (course.moreFree) h += R.more;
  const note = notesText(course);
  if (note) {
    doc.font("Helvetica-Oblique").fontSize(7);
    h += doc.heightOfString(safe(note), { width: COL_W - 6 }) + 3;
  }
  return h + R.gap;
}

function drawCourse(doc, course, x, y) {
  const { color, soft } = colorsOf(course.instructor);
  const n = course.dates.length;
  const nameW = COL_W - n * R.dateW;
  const gridX = x + nameW;

  // Testata: giorno e orario, tipo e insegnante, iscritti/posti.
  doc.save().fillColor(soft).rect(x, y, COL_W, R.head).fill().fillColor(color).rect(x, y, 3, R.head).fill().restore();
  doc.font("Helvetica-Bold").fontSize(9.6).fillColor(C.ink);
  put(doc, `${course.dayName} ${course.start}${course.end ? `–${course.end}` : ""}`, x + 7, y + 3.5);
  doc.font("Helvetica-Bold").fontSize(8.4).fillColor(color);
  put(doc, `${course.serviceShort} · ${course.instructorLabel}`, x + 7, y + 14.5);
  doc.font("Helvetica").fontSize(7.6).fillColor(C.muted);
  put(doc, `${course.rows.length} iscritti`, x, y + 4, { width: COL_W - 6, align: "right" });
  put(doc, `${course.capacity} posti`, x, y + 14.5, { width: COL_W - 6, align: "right" });
  let cy = y + R.head;

  // Riga delle date.
  doc.font("Helvetica").fontSize(6.8).fillColor(C.faint);
  put(doc, n > 1 ? `${n} lezioni` : "1 lezione", x + 3, cy + 3.5);
  course.dates.forEach((d, i) => {
    const cx = gridX + i * R.dateW;
    if (d.holiday) doc.save().fillColor(C.holidaySoft).rect(cx, cy, R.dateW, R.dates).fill().restore();
    doc.font("Helvetica-Bold").fontSize(7.4).fillColor(d.holiday || d.duplicate ? C.holiday : C.ink);
    put(doc, `${d.day}/${d.month}`, cx, cy + 3.2, { width: R.dateW, align: "center" });
  });
  cy += R.dates;
  doc.save().lineWidth(0.6).strokeColor(C.line).moveTo(x, cy).lineTo(x + COL_W, cy).stroke().restore();

  const drawRow = (row) => {
    if (row) {
      const label = row.clientId ? row.name : `${row.name}*`;
      doc.font("Helvetica").fontSize(8.6).fillColor(C.ink);
      const tagText = row.tags.join(" · ");
      doc.font("Helvetica").fontSize(6.4);
      const tagW = tagText ? doc.widthOfString(safe(tagText)) + 4 : 0;
      doc.font("Helvetica").fontSize(8.6);
      const nameRoom = nameW - 6 - (tagW && tagW < nameW * 0.45 ? tagW : 0);
      const name = fit(doc, label, nameRoom);
      put(doc, name, x + 3, cy + 3.6);
      const nameWidth = doc.widthOfString(name);
      if (tagW && tagW < nameW * 0.45) {
        doc.font("Helvetica").fontSize(6.4).fillColor(C.muted);
        put(doc, tagText, x + 3 + nameWidth + 4, cy + 5.4);
      }
    } else {
      doc.save().lineWidth(0.6).strokeColor(C.writeLine)
        .moveTo(x + 3, cy + R.row - 3).lineTo(gridX - 4, cy + R.row - 3).stroke().restore();
    }
    course.dates.forEach((d, i) => {
      const cx = gridX + i * R.dateW;
      const state = row ? row.cells[d.key] : "booked";
      if (d.holiday) doc.save().fillColor(C.holidaySoft).rect(cx, cy, R.dateW, R.row).fill().restore();
      if (!state) {
        doc.save().fillColor(C.notBooked).rect(cx + 1, cy + 1, R.dateW - 2, R.row - 2).fill().restore();
        return;
      }
      if (state === "cancelled") {
        doc.font("Helvetica").fontSize(6.4).fillColor(C.faint);
        put(doc, "disd.", cx, cy + 4.6, { width: R.dateW, align: "center" });
        return;
      }
      const size = 8;
      const bx = cx + (R.dateW - size) / 2;
      box(doc, bx, cy + (R.row - size) / 2, size, state === "attended" ? "check" : "");
      if (state === "credit" || state === "no_show") {
        doc.font("Helvetica-Bold").fontSize(5.6).fillColor(C.muted);
        put(doc, state === "credit" ? "R" : "A", bx + size + 1, cy + 2);
      }
    });
    cy += R.row;
    doc.save().lineWidth(0.4).strokeColor(C.grid).moveTo(x, cy).lineTo(x + COL_W, cy).stroke().restore();
  };

  for (const row of course.rows) drawRow(row);
  for (let i = 0; i < course.blankRows; i += 1) drawRow(null);
  if (!course.rows.length && !course.blankRows) {
    doc.font("Helvetica-Oblique").fontSize(7.6).fillColor(C.faint);
    put(doc, "Nessun iscritto", x + 3, cy + 4);
    cy += R.row;
  }
  if (course.moreFree) {
    doc.font("Helvetica-Oblique").fontSize(6.8).fillColor(C.muted);
    put(doc, `+ altri ${course.moreFree} posti liberi`, x + 3, cy + 2);
    cy += R.more;
  }
  // Linee verticali tra le date, dalla riga delle date in giù.
  const top = y + R.head;
  doc.save().lineWidth(0.4).strokeColor(C.grid);
  for (let i = 0; i <= n; i += 1) {
    const lx = gridX + i * R.dateW;
    doc.moveTo(lx, top).lineTo(lx, cy);
  }
  doc.stroke().restore();
  const note = notesText(course);
  if (note) {
    doc.font("Helvetica-Oblique").fontSize(7).fillColor(C.muted);
    doc.text(safe(note), x + 3, cy + 2, { width: COL_W - 6 });
  }
}

// ------------------------------------------------------------- documento

function drawFooters(doc, model) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const y = PAGE.h - M + 6;
    doc.save().lineWidth(0.4).strokeColor(C.line).moveTo(M, y - 5).lineTo(PAGE.w - M, y - 5).stroke().restore();
    doc.font("Helvetica").fontSize(7.3).fillColor(C.muted);
    put(doc, `Studio Demo · Registro presenze ${model.label}${model.filterLabel ? ` · ${model.filterLabel}` : ""}`, M, y);
    put(doc, `Stampato il ${model.printedAt} · Pagina ${i - range.start + 1} di ${range.count}`, M, y,
      { width: PAGE.w - 2 * M, align: "right" });
  }
}

function createCalendarPrintPdf(model) {
  const doc = new PDFDocument({
    autoFirstPage: false,
    bufferPages: true,
    margin: 0,
    size: "A4",
    info: { Title: safe(`Registro presenze Studio Demo ${model.label}`), Author: "Studio Demo" },
  });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  doc.addPage({ size: "A4", layout: "portrait", margin: 0 });
  let top = firstPageHeader(doc, model);
  if (!model.courses.length) {
    doc.font("Helvetica").fontSize(11).fillColor(C.muted);
    doc.text(safe(`Nessuna lezione in calendario in questo periodo${model.filterLabel ? ` (${model.filterLabel})` : ""}.`), M, top + 10);
  }
  const bottom = PAGE.h - M - FOOTER + 8;
  let col = 0;
  let y = top;
  // Impaginazione a giornale: prima colonna dall'alto in basso, poi la seconda.
  for (const course of model.courses) {
    const h = courseHeight(doc, course);
    if (y + h > bottom && y > top) {
      if (col === 0) {
        col = 1;
      } else {
        doc.addPage({ size: "A4", layout: "portrait", margin: 0 });
        top = nextPageHeader(doc, model);
        col = 0;
      }
      y = top;
    }
    drawCourse(doc, course, M + col * (COL_W + GAP), y);
    y += h;
  }
  drawFooters(doc, model);
  doc.end();
  return done;
}

module.exports = { createCalendarPrintPdf, safe };
