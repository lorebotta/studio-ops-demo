const express = require("express");
const dayjs = require("dayjs");
const { paymentMonth } = require("../src/paymentCompetence");

const { readDb, batchRead, getPaymentMonthEntries, promotions } = require("../src/store");
const {
  CalendarPrintError,
  buildCalendarPrintModel,
  parseFilters: parseCalendarPrintFilters,
} = require("../src/calendarPrintModel");
const { createCalendarPrintPdf } = require("../src/calendarPrintPdf");
const { INSTRUCTORS } = require("../src/instructors");
const {
  PaymentCheckError,
  buildPaymentCheckModel,
  parseMonth: parsePaymentCheckMonth,
} = require("../src/paymentCheckModel");
const { readPaymentCheckData } = require("../src/paymentCheckData");
const { createPaymentCheckPdf } = require("../src/paymentCheckPdf");
const { createPaymentCheckXlsx } = require("../src/paymentCheckXlsx");
const { PAYMENT_EXEMPT_CLIENT_IDS } = require("../src/paymentExemptions");
const { serviceLabel, instructorLabel, todayISO } = require("../src/helpers");
const { sumPaymentsByService } = require("../src/paymentServiceSplit");
const { asyncHandler } = require("../src/middleware");
const { createZipBuffer } = require("../src/zip");

const router = express.Router();
const { CSV_SEPARATOR, CSV_EOL, CSV_BOM, buildCsvString, sendCsv } = require("../src/csvExport");
const EURO_FORMATTER = new Intl.NumberFormat("it-IT", {
  style: "currency",
  currency: "EUR",
});
const DECIMAL_IT_FORMATTER = new Intl.NumberFormat("it-IT", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  useGrouping: true,
});
const INTEGER_IT_FORMATTER = new Intl.NumberFormat("it-IT");

function getPDFDocument() {
  return require("pdfkit");
}

function createReceiptPdfBuffer(receipt) {
  return require("../src/receiptPdf").createReceiptPdfBuffer(receipt);
}

const EXPORT_HEADERS = Object.freeze({
  clients: [
    "Nome e cognome",
    "Telefono",
    "Email",
    "Stato cliente",
    "Servizio",
    "Insegnante",
    "Tipo piano",
    "Tipo prova",
    "Data inizio piano",
    "Data fine piano",
    "Lezioni pacchetto",
    "Lezioni rimaste",
    "Frequenza settimanale",
    "Note",
    "Codice cliente",
    "Creato il",
    "Aggiornato il",
  ],
  sessions: [
    "Data lezione",
    "Orario",
    "Servizio",
    "Insegnante",
    "Capienza",
    "Prenotati",
    "Presenti",
    "Assenti",
    "Cancellati",
    "Posti liberi",
    "Note",
    "Codice sessione",
    "Creata il",
  ],
  enrollments: [
    "Data lezione",
    "Orario",
    "Cliente",
    "Stato prenotazione",
    "Servizio",
    "Insegnante",
    "Usa pacchetto",
    "Da recuperare",
    "Codice prenotazione",
    "Codice sessione",
    "Codice cliente",
    "Creata il",
    "Aggiornata il",
  ],
  payments: [
    "Data pagamento",
    "Cliente",
    "Servizio",
    "Insegnante",
    "Voce listino",
    "Metodo pagamento",
    "Importo (EUR)",
    "Quietanza",
    "Note",
    "Codice pagamento",
    "Codice cliente",
    "Registrato il",
    "Mese di competenza",
  ],
  receiptsSummary: [
    "Numero quietanza",
    "Data emissione",
    "Cliente",
    "Importo (EUR)",
    "Metodo pagamento",
    "Codice pagamento",
    "Revocata",
  ],
});

const HUMAN_EXPORT_QA_CHECKLIST = Object.freeze([
  "Titolo report e periodo sono visibili nelle prime righe del file.",
  "Il totale e il numero di righe sono leggibili entro i primi 10 secondi.",
  "Le intestazioni usano parole semplici in italiano, senza nomi tecnici.",
  "Date in formato GG/MM/AAAA e importi in formato italiano con 2 decimali.",
  "Ordine colonne: prima contesto utile, poi codici interni.",
  "File CSV apribile direttamente in Excel italiano (separatore ';' + BOM UTF-8).",
]);

const IT_MONTHS = [
  "Gennaio",
  "Febbraio",
  "Marzo",
  "Aprile",
  "Maggio",
  "Giugno",
  "Luglio",
  "Agosto",
  "Settembre",
  "Ottobre",
  "Novembre",
  "Dicembre",
];

function isAdmin(req) {
  const u = req.session && req.session.user ? req.session.user : null;
  return !!u && String(u.role) === "admin";
}

function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  if (req.flash) req.flash("error", "Non autorizzato.");
  return res.redirect("/");
}

router.use(requireAdmin);

function normalizeRange(value, fallback = "all") {
  const raw = String(value || "")
    .trim()
    .toLowerCase();
  if (raw === "month" || raw === "year" || raw === "all") return raw;
  return fallback;
}

function normalizeMonth(value, fallback) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  return fallback;
}

function normalizeYear(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n) && n >= 2000 && n <= 2999) return Math.trunc(n);
  return fallback;
}

function toIsoDate(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) return raw.slice(0, 10);
  const d = dayjs(raw);
  if (d.isValid()) return d.format("YYYY-MM-DD");
  return "";
}

function firstDate(...values) {
  for (const v of values) {
    const d = toIsoDate(v);
    if (d) return d;
  }
  return "";
}

function resolvePeriod(query, defaultRange = "all") {
  const now = dayjs();
  const month = normalizeMonth(query && query.month, now.format("YYYY-MM"));
  const year = normalizeYear(query && query.year, Number(now.format("YYYY")));
  const range = normalizeRange(query && query.range, defaultRange);
  return { range, month, year };
}

function periodTag(period) {
  if (period.range === "month") return `mese_${period.month}`;
  if (period.range === "year") return `anno_${period.year}`;
  return "totale";
}

function periodLabel(period) {
  if (period.range === "month") {
    const [yyyy, mm] = String(period.month).split("-");
    const idx = Number(mm) - 1;
    const monthText = IT_MONTHS[idx] || mm;
    return `${monthText} ${yyyy}`;
  }
  if (period.range === "year") return `Anno ${period.year}`;
  return "Totale storico";
}

function inPeriod(dateLike, period) {
  if (!period || period.range === "all") return true;
  const iso = toIsoDate(dateLike);
  if (!iso) return false;
  if (period.range === "month") return iso.slice(0, 7) === period.month;
  return iso.slice(0, 4) === String(period.year);
}

function paymentsInPeriod(payments, period) {
  return (payments || [])
    .filter((payment) => inPeriod(`${paymentMonth(payment)}-01`, period))
    .sort((a, b) =>
      String(b.date || "").localeCompare(String(a.date || "")) ||
      Number(b.id || 0) - Number(a.id || 0),
    );
}

function euroFromCents(cents) {
  const n = Number(cents || 0) / 100;
  return DECIMAL_IT_FORMATTER.format(n);
}

function euroWithSymbolFromCents(cents) {
  const n = Number(cents || 0) / 100;
  return EURO_FORMATTER.format(n);
}

function integerIt(value) {
  return INTEGER_IT_FORMATTER.format(Number(value || 0));
}

function percentFromAmount(partCents, totalCents) {
  const total = Number(totalCents || 0);
  if (total <= 0) return "0,0%";
  const pct = (Number(partCents || 0) / total) * 100;
  return `${pct.toFixed(1).replace(".", ",")}%`;
}

function formatDateIt(value) {
  const iso = toIsoDate(value);
  if (!iso) return "";
  const [yyyy, mm, dd] = iso.split("-");
  return `${dd}/${mm}/${yyyy}`;
}

function formatDateTimeIt(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const d = dayjs(raw);
  if (!d.isValid()) return formatDateIt(raw);
  return d.format("DD/MM/YYYY HH:mm");
}

function statusLabel(status) {
  return (
    {
      trial: "In prova",
      active: "Attivo",
      expired: "Scaduto",
      suspended: "Sospeso",
    }[String(status || "").trim().toLowerCase()] || status || ""
  );
}

function trialTypeLabel(type) {
  return (
    {
      free: "Gratuita",
      paid: "A pagamento",
      none: "Nessuna",
    }[String(type || "").trim().toLowerCase()] || type || ""
  );
}

function planKindLabel(kind) {
  return (
    {
      monthly: "Mensile",
      package: "Pacchetto",
    }[String(kind || "").trim().toLowerCase()] || kind || ""
  );
}

function enrollmentStatusLabel(status) {
  return (
    {
      booked: "Prenotato",
      attended: "Presente",
      no_show: "Assente",
      cancelled: "Cancellato",
    }[String(status || "").trim().toLowerCase()] || status || ""
  );
}

function paymentMethodLabel(method) {
  return (
    {
      cash: "Contanti",
      card: "Carta / POS",
      transfer: "Bonifico",
      other: "Altro",
    }[String(method || "").trim().toLowerCase()] || method || ""
  );
}

function yesNo(value) {
  return value ? "Si" : "No";
}

function csvInfoRows({ reportName, period, rowCount, extraRows = [] }) {
  const rows = [
    ["Report", reportName],
    ["Periodo", periodLabel(period)],
    ["Data export", formatDateIt(todayISO())],
    ["Righe esportate", integerIt(rowCount)],
  ];

  for (const row of extraRows) {
    rows.push(Array.isArray(row) ? row : []);
  }

  return rows;
}

function buildHumanExportQa({ infoRows, headers, rows, footerRows }) {
  const headerText = Array.isArray(headers) ? headers.join(" ").toLowerCase() : "";
  const checks = [
    {
      id: "info_rows",
      ok: Array.isArray(infoRows) && infoRows.length >= 4,
      detail: "Riepilogo iniziale presente",
    },
    {
      id: "row_count",
      ok: Array.isArray(rows),
      detail: "Righe dati valide",
    },
    {
      id: "plain_headers",
      ok: !/(amountcents|clientid|sessionid|enrollmentid|date\b)/i.test(headerText),
      detail: "Intestazioni senza nomi tecnici",
    },
    {
      id: "order_human_first",
      ok:
        !headers.length ||
        !String(headers[0] || "")
          .toLowerCase()
          .includes("codice"),
      detail: "Colonne leggibili prima dei codici interni",
    },
    {
      id: "totals_visible",
      ok:
        !Array.isArray(footerRows) ||
        !footerRows.length ||
        footerRows.some((row) =>
          Array.isArray(row)
            ? row.some((cell) => String(cell || "").toUpperCase().includes("TOTALE"))
            : false,
        ),
      detail: "Totale presente quando previsto",
    },
  ];
  return {
    ok: checks.every((c) => c.ok),
    checks,
    checklist: HUMAN_EXPORT_QA_CHECKLIST,
  };
}

function logHumanExportQa(reportName, qa) {
  if (!qa || qa.ok) return;
  const failed = (qa.checks || [])
    .filter((c) => !c.ok)
    .map((c) => c.id)
    .join(", ");
  console.warn(`[exports][qa] "${reportName}" non supera i controlli: ${failed}`);
}

function csvFilename(baseName, period) {
  return `${baseName}_${periodTag(period)}_${todayISO()}.csv`;
}

function safeFilenamePart(value, fallback = "file") {
  const cleaned = String(value || "")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/ /g, "-")
    .replace(/\.+/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned || fallback;
}

function sumBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = String(keyFn(item) || "");
    const amount = Number(item && item.amountCents ? item.amountCents : 0);
    map.set(key, (map.get(key) || 0) + amount);
  }
  return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
}

function ensureRoom(doc, needed = 70) {
  const bottom = doc.page.height - doc.page.margins.bottom;
  if (doc.y + needed > bottom) doc.addPage();
}

function drawReportCard(doc, x, y, w, h, title, value, note) {
  doc
    .roundedRect(x, y, w, h, 8)
    .fillAndStroke("#F2F7F9", "#D3E2E7");
  doc.font("Helvetica-Bold").fontSize(9).fillColor("#315A63").text(title, x + 10, y + 9, {
    width: w - 20,
  });
  doc.font("Helvetica-Bold").fontSize(16).fillColor("#123842").text(value, x + 10, y + 24, {
    width: w - 20,
  });
  if (note) {
    doc.font("Helvetica").fontSize(8.6).fillColor("#4C6B73").text(note, x + 10, y + h - 18, {
      width: w - 20,
    });
  }
}

function drawInfoBox(doc, title, lines) {
  const x = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const lineCount = Math.max(1, (lines || []).length);
  const height = 30 + lineCount * 14;
  ensureRoom(doc, height + 12);
  const y = doc.y;

  doc
    .roundedRect(x, y, width, height, 8)
    .fillAndStroke("#F7FBFC", "#D7E7EC");

  doc
    .font("Helvetica-Bold")
    .fontSize(10.2)
    .fillColor("#17444E")
    .text(title, x + 10, y + 10, { width: width - 20 });

  let cy = y + 26;
  for (const line of lines || []) {
    doc
      .font("Helvetica")
      .fontSize(9.4)
      .fillColor("#3D5E67")
      .text(`- ${line}`, x + 12, cy, { width: width - 24 });
    cy += 13;
  }

  doc.y = y + height + 6;
}

function drawBreakdownTable(doc, title, rows, labelFn, totalCents) {
  const shown = rows.length ? Math.min(rows.length, 8) : 1;
  const extra = rows.length > 8 ? 1 : 0;
  const needed = 48 + (shown + extra + 1) * 20;
  ensureRoom(doc, needed);
  doc.moveDown(0.55);
  doc.font("Helvetica-Bold").fontSize(12).fillColor("#123842").text(title);
  doc.moveDown(0.2);

  const x = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const colLabel = 300;
  const colAmount = 130;
  const colPct = Math.max(80, width - colLabel - colAmount);
  const rowH = 20;

  const drawRow = (y, label, amount, pct, isHeader, isAlt) => {
    const bg = isHeader ? "#E5EEF1" : isAlt ? "#F7FBFC" : "#FFFFFF";
    doc.rect(x, y, width, rowH).fill(bg);
    doc.strokeColor("#D5E2E7").lineWidth(0.6).rect(x, y, width, rowH).stroke();

    const font = isHeader ? "Helvetica-Bold" : "Helvetica";
    const color = isHeader ? "#2B4F57" : "#17414A";
    doc.font(font).fontSize(9.5).fillColor(color).text(label, x + 8, y + 6, {
      width: colLabel - 10,
      ellipsis: true,
    });
    doc.font(font).fontSize(9.5).fillColor(color).text(amount, x + colLabel, y + 6, {
      width: colAmount - 8,
      align: "right",
    });
    doc.font(font).fontSize(9.5).fillColor(color).text(pct, x + colLabel + colAmount, y + 6, {
      width: colPct - 8,
      align: "right",
    });
  };

  let y = doc.y;
  drawRow(y, "Voce", "Importo", "Peso", true, false);
  y += rowH;

  if (!rows.length) {
    drawRow(y, "Nessun dato nel periodo selezionato.", "-", "-", false, false);
    y += rowH;
  } else {
    const shownRows = rows.slice(0, 8);
    shownRows.forEach(([key, cents], idx) => {
      const label = labelFn(key) || "-";
      drawRow(
        y,
        `${idx + 1}. ${label}`,
        euroWithSymbolFromCents(cents),
        percentFromAmount(cents, totalCents),
        false,
        idx % 2 === 0,
      );
      y += rowH;
    });

    if (rows.length > shownRows.length) {
      drawRow(
        y,
        `Altre ${rows.length - shownRows.length} voci non mostrate`,
        "-",
        "-",
        false,
        shownRows.length % 2 === 0,
      );
      y += rowH;
    }
  }

  doc.y = y + 4;
}

function drawRecentPaymentsTable(doc, rows) {
  const shown = rows.length ? Math.min(rows.length, 12) : 1;
  const needed = 48 + (shown + 1) * 20;
  ensureRoom(doc, needed);
  doc.moveDown(0.6);
  doc.font("Helvetica-Bold").fontSize(12).fillColor("#123842").text("Ultimi pagamenti registrati");
  doc.moveDown(0.2);

  const x = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const colDate = 65;
  const colCompetence = 75;
  const colClient = 175;
  const colMethod = 105;
  const colAmount = width - colDate - colCompetence - colClient - colMethod;
  const rowH = 20;

  const drawRow = (y, date, competenceMonth, client, method, amount, isHeader, isAlt) => {
    const bg = isHeader ? "#E5EEF1" : isAlt ? "#F7FBFC" : "#FFFFFF";
    doc.rect(x, y, width, rowH).fill(bg);
    doc.strokeColor("#D5E2E7").lineWidth(0.6).rect(x, y, width, rowH).stroke();
    const font = isHeader ? "Helvetica-Bold" : "Helvetica";
    const color = isHeader ? "#2B4F57" : "#17414A";
    doc.font(font).fontSize(9.4).fillColor(color).text(date, x + 8, y + 6, {
      width: colDate - 10,
      ellipsis: true,
    });
    doc.font(font).fontSize(9.4).fillColor(color).text(competenceMonth, x + colDate, y + 6, {
      width: colCompetence - 8,
      ellipsis: true,
    });
    doc.font(font).fontSize(9.4).fillColor(color).text(client, x + colDate + colCompetence, y + 6, {
      width: colClient - 8,
      ellipsis: true,
    });
    doc.font(font).fontSize(9.4).fillColor(color).text(method, x + colDate + colCompetence + colClient, y + 6, {
      width: colMethod - 8,
      ellipsis: true,
    });
    doc.font(font).fontSize(9.4).fillColor(color).text(amount, x + colDate + colCompetence + colClient + colMethod, y + 6, {
      width: colAmount - 8,
      align: "right",
    });
  };

  let y = doc.y;
  drawRow(y, "Data", "Competenza", "Cliente", "Metodo", "Importo", true, false);
  y += rowH;

  if (!rows.length) {
    drawRow(y, "-", "-", "Nessun pagamento nel periodo selezionato", "-", "-", false, false);
    y += rowH;
  } else {
    rows.slice(0, 12).forEach((row, idx) => {
      drawRow(
        y,
        row.date,
        row.competenceMonth,
        row.client,
        row.method,
        row.amount,
        false,
        idx % 2 === 0,
      );
      y += rowH;
    });
  }

  doc.y = y + 4;
}

router.get(
  "/exports",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });
    const period = resolvePeriod(req.query, "month");
    const receipts = (db.receipts || []).filter((r) => !r.revokedAt);

    const todayRome = ROME_DATE.format(new Date());
    const printMonth = parseCalendarPrintFilters({ preset: "month" }, todayRome);
    res.render("exports/index", {
      title: "Export",
      period,
      periodLabel: periodLabel(period),
      calendarPrint: {
        from: printMonth.from,
        to: printMonth.to,
        instructors: INSTRUCTORS.filter((i) => i.active),
      },
      paymentCheck: {
        month: todayRome.slice(0, 7),
        previousMonth: dayjs(`${todayRome.slice(0, 7)}-01`).subtract(1, "month").format("YYYY-MM"),
      },
      counts: {
        clients: (db.clients || []).length,
        sessions: (db.sessions || []).length,
        enrollments: (db.enrollments || []).length,
        payments: (db.payments || []).length,
        receipts: receipts.length,
      },
    });
  }),
);

router.get(
  "/exports/clients.csv",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });
    const period = resolvePeriod(req.query, "all");

    const clients = (db.clients || [])
      .filter((c) => inPeriod(firstDate(c.createdAt, c.startDate, c.updatedAt), period))
      .sort((a, b) =>
        String(a.fullName || "").localeCompare(String(b.fullName || ""), "it", {
          sensitivity: "base",
        }),
      );

    const headers = EXPORT_HEADERS.clients;

    const rows = clients.map((c) => [
      c.fullName || "",
      c.phone || "",
      c.email || "",
      statusLabel(c.status) || "-",
      serviceLabel(c.service) || "-",
      instructorLabel(c.instructor) || "-",
      planKindLabel(c.planKind) || "-",
      trialTypeLabel(c.trialType) || "-",
      formatDateIt(c.startDate),
      formatDateIt(c.endDate),
      Number(c.packageTotal || 0),
      Number(c.packageRemaining || 0),
      Number(c.weeklyFrequency || 0),
      c.notes || "",
      c.id,
      formatDateTimeIt(c.createdAt),
      formatDateTimeIt(c.updatedAt),
    ]);

    const infoRows = csvInfoRows({
      reportName: "Anagrafica clienti",
      period,
      rowCount: rows.length,
      extraRows: [["Filtro periodo", "Data creazione cliente"]],
    });
    const qa = buildHumanExportQa({ infoRows, headers, rows, footerRows: [] });
    logHumanExportQa("Anagrafica clienti", qa);

    sendCsv(res, csvFilename("clienti", period), headers, rows, { infoRows });
  }),
);

router.get(
  "/exports/sessions.csv",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });
    const period = resolvePeriod(req.query, "all");

    const enrollBySessionId = new Map();
    for (const e of db.enrollments || []) {
      const sid = Number(e.sessionId);
      if (!enrollBySessionId.has(sid)) enrollBySessionId.set(sid, []);
      enrollBySessionId.get(sid).push(e);
    }

    const sessions = (db.sessions || [])
      .filter((s) => inPeriod(s.date, period))
      .sort((a, b) => {
        const aDate = toIsoDate(a.date);
        const bDate = toIsoDate(b.date);
        const byDate = bDate.localeCompare(aDate);
        if (byDate !== 0) return byDate;
        return String(a.startTime || "").localeCompare(String(b.startTime || ""));
      });

    const headers = EXPORT_HEADERS.sessions;

    const rows = sessions.map((s) => {
      const items = enrollBySessionId.get(Number(s.id)) || [];
      const stats = { booked: 0, attended: 0, no_show: 0, cancelled: 0 };
      for (const e of items) {
        const key = String(e.status || "");
        if (Object.prototype.hasOwnProperty.call(stats, key)) stats[key] += 1;
      }
      const occupied = stats.booked + stats.attended + stats.no_show;
      const freeSeats = Math.max(0, Number(s.capacity || 0) - occupied);

      return [
        formatDateIt(s.date),
        `${s.startTime || ""} - ${s.endTime || ""}`.trim(),
        serviceLabel(s.service) || "-",
        instructorLabel(s.instructor) || "-",
        Number(s.capacity || 0),
        stats.booked,
        stats.attended,
        stats.no_show,
        stats.cancelled,
        freeSeats,
        s.notes || "",
        s.id,
        formatDateTimeIt(s.createdAt),
      ];
    });

    const infoRows = csvInfoRows({
      reportName: "Sessioni",
      period,
      rowCount: rows.length,
      extraRows: [["Filtro periodo", "Data lezione"]],
    });
    const qa = buildHumanExportQa({ infoRows, headers, rows, footerRows: [] });
    logHumanExportQa("Sessioni", qa);

    sendCsv(res, csvFilename("sessioni", period), headers, rows, { infoRows });
  }),
);

router.get(
  "/exports/enrollments.csv",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });
    const period = resolvePeriod(req.query, "all");

    const clientById = new Map((db.clients || []).map((c) => [Number(c.id), c]));
    const sessionById = new Map((db.sessions || []).map((s) => [Number(s.id), s]));

    const enrollments = (db.enrollments || [])
      .map((e) => {
        const session = sessionById.get(Number(e.sessionId)) || null;
        const client = clientById.get(Number(e.clientId)) || null;
        const dateRef = firstDate(session && session.date, e.createdAt, e.updatedAt);
        return { e, session, client, dateRef };
      })
      .filter((row) => inPeriod(row.dateRef, period))
      .sort((a, b) => {
        const byDate = String(b.dateRef || "").localeCompare(String(a.dateRef || ""));
        if (byDate !== 0) return byDate;
        return String(a.client && a.client.fullName ? a.client.fullName : "").localeCompare(
          String(b.client && b.client.fullName ? b.client.fullName : ""),
          "it",
          { sensitivity: "base" },
        );
      });

    const headers = EXPORT_HEADERS.enrollments;

    const rows = enrollments.map(({ e, session, client }) => [
      formatDateIt(session && session.date),
      session ? `${session.startTime || ""} - ${session.endTime || ""}` : "",
      client && client.fullName ? client.fullName : `Cliente #${e.clientId || ""}`,
      enrollmentStatusLabel(e.status) || "-",
      serviceLabel(session && session.service) || "-",
      instructorLabel(session && session.instructor) || "-",
      yesNo(!!e.packageUsed),
      yesNo(!!e.needsCredit),
      e.id,
      e.sessionId,
      e.clientId,
      formatDateTimeIt(e.createdAt),
      formatDateTimeIt(e.updatedAt),
    ]);

    const infoRows = csvInfoRows({
      reportName: "Prenotazioni",
      period,
      rowCount: rows.length,
      extraRows: [["Filtro periodo", "Data lezione (o data prenotazione se assente)"]],
    });
    const qa = buildHumanExportQa({ infoRows, headers, rows, footerRows: [] });
    logHumanExportQa("Prenotazioni", qa);

    sendCsv(res, csvFilename("prenotazioni", period), headers, rows, { infoRows });
  }),
);

router.get(
  "/exports/payments.csv",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });
    const period = resolvePeriod(req.query, "all");

    const clientById = new Map((db.clients || []).map((c) => [Number(c.id), c]));
    const receiptByPaymentId = new Map(
      (db.receipts || []).map((r) => [Number(r.paymentId), r]),
    );

    const payments = paymentsInPeriod(await getPaymentMonthEntries(), period);

    const headers = EXPORT_HEADERS.payments;

    const rows = payments.map((p) => {
      const client = p.clientId == null ? null : clientById.get(Number(p.clientId));
      const receipt = receiptByPaymentId.get(Number(p.id)) || null;
      const receiptLabel = receipt
        ? (receipt.revokedAt ? `${receipt.number} (revocata)` : receipt.number)
        : "";
      return [
        formatDateIt(p.date),
        client && client.fullName ? client.fullName : "Cliente non disponibile",
        serviceLabel(p.service) || "-",
        instructorLabel(p.instructor) || "-",
        p.promotionName || p.priceItemLabel || p.priceItemKey || "",
        paymentMethodLabel(p.method) || "-",
        euroFromCents(p.amountCents || 0),
        receiptLabel,
        p.notes || "",
        p.id,
        p.clientId == null ? "" : p.clientId,
        formatDateTimeIt(p.createdAt),
        paymentMonth(p),
      ];
    });

    const totalCents = payments.reduce((sum, p) => sum + Number(p.amountCents || 0), 0);
    const avgCents = payments.length ? Math.round(totalCents / payments.length) : 0;
    const infoRows = csvInfoRows({
      reportName: "Ricavi - Pagamenti",
      period,
      rowCount: rows.length,
      extraRows: [
        ["Totale incassi (EUR)", euroFromCents(totalCents)],
        ["Importo medio (EUR)", euroFromCents(avgCents)],
        ["Filtro periodo", "Mese di competenza"],
      ],
    });
    const totalsRow = headers.map(() => "");
    totalsRow[0] = "TOTALE INCASSI";
    totalsRow[headers.indexOf("Importo (EUR)")] = euroFromCents(totalCents);
    const footerRows = [totalsRow];
    const qa = buildHumanExportQa({ infoRows, headers, rows, footerRows });
    logHumanExportQa("Ricavi - Pagamenti", qa);

    sendCsv(res, csvFilename("pagamenti", period), headers, rows, {
      infoRows,
      footerRows,
    });
  }),
);

router.get(
  "/exports/quietanze.zip",
  asyncHandler(async (req, res) => {
    const db = await readDb({ includeReceiptFiles: false });
    const period = resolvePeriod(req.query, "month");
    const includeRevoked = String(req.query.includeRevoked || "").trim() === "1";

    const receipts = (db.receipts || [])
      .filter((r) => inPeriod(r.issuedAt, period))
      .filter((r) => (includeRevoked ? true : !r.revokedAt))
      .sort((a, b) => {
        const byDate = String(a.issuedAt || "").localeCompare(String(b.issuedAt || ""));
        if (byDate !== 0) return byDate;
        return Number(a.seq || 0) - Number(b.seq || 0);
      });

    const summaryHeaders = EXPORT_HEADERS.receiptsSummary;
    const summaryRows = receipts.map((r) => [
      r.number,
      formatDateIt(r.issuedAt),
      r.clientName || "",
      euroFromCents(r.amountCents || 0),
      paymentMethodLabel(r.method) || "-",
      r.paymentId == null ? "" : r.paymentId,
      yesNo(!!r.revokedAt),
    ]);
    const totalCents = receipts.reduce((sum, r) => sum + Number(r.amountCents || 0), 0);
    const summaryInfoRows = csvInfoRows({
      reportName: "Quietanze - Riepilogo",
      period,
      rowCount: summaryRows.length,
      extraRows: [
        ["Totale importi quietanze (EUR)", euroFromCents(totalCents)],
        ["Revocate incluse", includeRevoked ? "Si" : "No"],
      ],
    });
    const summaryFooterRows = [
      ["TOTALE QUIETANZE", "", "", euroFromCents(totalCents), "", "", ""],
    ];
    const summaryQa = buildHumanExportQa({
      infoRows: summaryInfoRows,
      headers: summaryHeaders,
      rows: summaryRows,
      footerRows: summaryFooterRows,
    });
    logHumanExportQa("Quietanze - Riepilogo", summaryQa);

    const files = [];
    const summaryCsv = buildCsvString(summaryHeaders, summaryRows, {
      infoRows: summaryInfoRows,
      footerRows: summaryFooterRows,
    });
    files.push({
      name: `quietanze/riepilogo_${periodTag(period)}.csv`,
      data: `${CSV_BOM}${summaryCsv}`,
      mtime: new Date(),
    });

    const lines = [
      "EXPORT QUIETANZE - STUDIO DEMO",
      `Periodo: ${periodLabel(period)}`,
      `Data export: ${todayISO()}`,
      `Quietanze incluse: ${receipts.length}`,
      includeRevoked ? "Revocate: incluse" : "Revocate: escluse",
      "",
      "Contenuto:",
      "- riepilogo_*.csv: elenco sintetico",
      "- pdf/*.pdf: una quietanza per file",
    ];
    files.push({
      name: "quietanze/LEGGIMI.txt",
      data: lines.join("\n"),
      mtime: new Date(),
    });

    const usedNames = new Set();
    for (const receipt of receipts) {
      const base = safeFilenamePart(
        `${receipt.number || `quietanza-${receipt.id}`}_${receipt.clientName || "cliente"}`,
        `quietanza-${receipt.id}`,
      );
      let fileName = `${base}.pdf`;
      let counter = 2;
      while (usedNames.has(fileName.toLowerCase())) {
        fileName = `${base}_${counter}.pdf`;
        counter += 1;
      }
      usedNames.add(fileName.toLowerCase());

      // Reusa il renderer ufficiale della quietanza per avere file identici a quelli singoli.
      const pdfBuffer = await createReceiptPdfBuffer(receipt);
      files.push({
        name: `quietanze/pdf/${fileName}`,
        data: pdfBuffer,
        mtime: firstDate(receipt.issuedAt, receipt.createdAt) || new Date(),
      });
    }

    if (!receipts.length) {
      files.push({
        name: "quietanze/pdf/NESSUNA_QUIETANZA.txt",
        data: `Nessuna quietanza trovata per il periodo "${periodLabel(period)}".`,
        mtime: new Date(),
      });
    }

    const zip = createZipBuffer(files);
    const filename = `quietanze_${periodTag(period)}_${todayISO()}.zip`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(zip);
  }),
);

const reportHandler = asyncHandler(async (req, res) => {
  const db = await readDb({ includeReceiptFiles: false });
  const period = resolvePeriod(req.query, "month");
  const clientById = new Map((db.clients || []).map((c) => [Number(c.id), c]));

  const payments = paymentsInPeriod(await getPaymentMonthEntries(), period);

  const totalCents = payments.reduce((sum, p) => sum + Number(p.amountCents || 0), 0);
  const avgCents = payments.length ? Math.round(totalCents / payments.length) : 0;
  const maxCents = payments.reduce((max, p) => Math.max(max, Number(p.amountCents || 0)), 0);

  const byService = Object.entries(sumPaymentsByService(payments))
    .filter(([, cents]) => Number(cents) > 0)
    .sort((a, b) => b[1] - a[1]);
  const byInstructor = sumBy(payments, (p) => instructorLabel(p.instructor) || "Non indicato");
  const byMethod = sumBy(payments, (p) => paymentMethodLabel(p.method) || "Non indicato");
  const byDay = sumBy(payments, (p) => toIsoDate(p.date)).filter(([k]) => /^\d{4}-\d{2}-\d{2}$/.test(k));
  const bestDay = byDay.length ? [...byDay].sort((a, b) => b[1] - a[1])[0] : null;
  const byMonth = sumBy(payments, paymentMonth)
    .filter(([month]) => Boolean(month))
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));

  const recentRows = payments.slice(0, 12).map((p) => {
    const client = p.clientId == null ? null : clientById.get(Number(p.clientId));
    return {
      date: formatDateIt(p.date),
      competenceMonth: paymentMonth(p),
      client: client && client.fullName ? client.fullName : "Cliente non disponibile",
      method: paymentMethodLabel(p.method) || "-",
      amount: euroWithSymbolFromCents(p.amountCents || 0),
    };
  });

  const filename = `report_ricavi_${periodTag(period)}_${todayISO()}.pdf`;
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  const PDFDocument = getPDFDocument();
  const doc = new PDFDocument({ margin: 42, size: "A4" });
  doc.pipe(res);

  doc
    .rect(0, 0, doc.page.width, 108)
    .fill("#164A55");
  doc
    .font("Helvetica-Bold")
    .fontSize(20)
    .fillColor("#FFFFFF")
    .text("Studio Demo - Report Ricavi", 42, 34);
  doc
    .font("Helvetica")
    .fontSize(11)
    .fillColor("#D8E6EA")
    .text(`Periodo: ${periodLabel(period)}`, 42, 64);
  doc
    .font("Helvetica")
    .fontSize(9.2)
    .fillColor("#D8E6EA")
    .text(`Generato il ${formatDateIt(todayISO())}`, 42, 82);

  doc.y = 128;

  const x = 42;
  const gap = 10;
  const cardW = (doc.page.width - x * 2 - gap) / 2;
  const cardH = 72;
  const top = doc.y;
  drawReportCard(
    doc,
    x,
    top,
    cardW,
    cardH,
    "Totale incassi",
    euroWithSymbolFromCents(totalCents),
    "Somma del periodo selezionato",
  );
  drawReportCard(
    doc,
    x + cardW + gap,
    top,
    cardW,
    cardH,
    "Numero pagamenti",
    integerIt(payments.length),
    "Movimenti registrati",
  );
  drawReportCard(
    doc,
    x,
    top + cardH + 8,
    cardW,
    cardH,
    "Importo medio",
    euroWithSymbolFromCents(avgCents),
    "Media per pagamento",
  );
  drawReportCard(
    doc,
    x + cardW + gap,
    top + cardH + 8,
    cardW,
    cardH,
    "Incasso singolo piu alto",
    euroWithSymbolFromCents(maxCents),
    bestDay ? `Giorno con piu incassi: ${formatDateIt(bestDay[0])}` : "Nessun pagamento nel periodo",
  );

  doc.y = top + cardH * 2 + 18;
  drawInfoBox(doc, "Come leggere questo report", [
    "Il valore principale e 'Totale incassi': e il fatturato del periodo scelto.",
    "Le tabelle sotto mostrano il peso percentuale di servizi, insegnanti e metodi.",
    "In fondo trovi gli ultimi pagamenti per un controllo rapido.",
  ]);

  drawBreakdownTable(doc, "Incassi per servizio", byService, (k) => serviceLabel(k) || "-", totalCents);
  drawBreakdownTable(doc, "Incassi per insegnante", byInstructor, (k) => k || "-", totalCents);
  drawBreakdownTable(doc, "Incassi per metodo di pagamento", byMethod, (k) => k || "-", totalCents);

  if (byMonth.length > 1) {
    drawBreakdownTable(
      doc,
      "Andamento per mese",
      byMonth,
      (month) => {
        const [yyyy, mm] = String(month).split("-");
        const idx = Number(mm) - 1;
        return `${IT_MONTHS[idx] || mm} ${yyyy}`;
      },
      totalCents,
    );
  }

  drawRecentPaymentsTable(doc, recentRows);

  ensureRoom(doc, 90);
  doc.moveDown(0.8);
  doc
    .font("Helvetica")
    .fontSize(9.2)
    .fillColor("#5D757C")
    .text(
      "Gli importi sono attribuiti al mese di competenza. Le date nella tabella indicano quando sono avvenuti i pagamenti. " +
        "Le quietanze revocate non modificano il valore storico dei pagamenti gia registrati.",
    );

  doc.end();
});

router.get("/exports/report.pdf", reportHandler);
router.get("/exports/monthly-report.pdf", reportHandler);

// ----------------------------------------------------------------- calendario stampabile

const ROME_DATE = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" });
const ROME_STAMP = new Intl.DateTimeFormat("it-IT", {
  timeZone: "Europe/Rome", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
});

async function readCalendarPrintData(from, to) {
  const inRange = "SELECT id FROM sessions WHERE date BETWEEN ? AND ?";
  const [sessions, enrollments, clients] = await batchRead([
    {
      sql: `SELECT id, date, startTime, endTime, service, instructor, capacity, notes
              FROM sessions WHERE date BETWEEN ? AND ? ORDER BY date, startTime, id`,
      args: [from, to],
    },
    {
      sql: `SELECT id, sessionId, clientId, status, packageUsed, needsCredit
              FROM enrollments WHERE sessionId IN (${inRange}) ORDER BY id`,
      args: [from, to],
    },
    {
      sql: `SELECT id, fullName, status, planKind, packageRemaining
              FROM clients WHERE id IN (SELECT clientId FROM enrollments WHERE sessionId IN (${inRange}))`,
      args: [from, to],
    },
  ]);
  const plain = (result) => result.rows.map((row) => ({ ...row }));
  return { sessions: plain(sessions), enrollments: plain(enrollments), clients: plain(clients) };
}

router.get(
  "/exports/calendario.pdf",
  asyncHandler(async (req, res) => {
    const now = new Date();
    let filters;
    try {
      filters = parseCalendarPrintFilters(req.query, ROME_DATE.format(now));
    } catch (error) {
      if (!(error instanceof CalendarPrintError)) throw error;
      if (req.flash) req.flash("error", error.message);
      return res.redirect("/exports#calendario-stampabile");
    }
    const data = await readCalendarPrintData(filters.from, filters.to);
    const model = buildCalendarPrintModel(data, filters, {
      printedAt: ROME_STAMP.format(now).replace(",", " alle"),
    });
    const pdf = await createCalendarPrintPdf(model);
    res.set("Cache-Control", "no-store");
    res.type("application/pdf");
    res.set("Content-Disposition", `inline; filename="registro-presenze_${filters.from}_${filters.to}.pdf"`);
    return res.send(pdf);
  }),
);

// ----------------------------------------------------------------- controllo pagamenti del mese

async function paymentCheckModelFor(req) {
  const now = new Date();
  const today = ROME_DATE.format(now);
  const month = parsePaymentCheckMonth(req.query.month, today);
  const [data, promotionCollection] = await Promise.all([
    readPaymentCheckData(batchRead, month),
    promotions.promotionCollection(month),
  ]);
  return buildPaymentCheckModel({ ...data, promotionCollection }, {
    month,
    today,
    exemptIds: Array.from(PAYMENT_EXEMPT_CLIENT_IDS),
    printedAt: ROME_STAMP.format(now).replace(",", " alle"),
  });
}

function paymentCheckHandler(format) {
  return asyncHandler(async (req, res) => {
    let model;
    try {
      model = await paymentCheckModelFor(req);
    } catch (error) {
      if (!(error instanceof PaymentCheckError)) throw error;
      if (req.flash) req.flash("error", error.message);
      return res.redirect("/exports#controllo-pagamenti");
    }
    res.set("Cache-Control", "no-store");
    if (format === "xlsx") {
      res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.set("Content-Disposition", `attachment; filename="controllo-pagamenti_${model.month}.xlsx"`);
      return res.send(createPaymentCheckXlsx(model));
    }
    const pdf = await createPaymentCheckPdf(model);
    res.type("application/pdf");
    res.set("Content-Disposition", `inline; filename="controllo-pagamenti_${model.month}.pdf"`);
    return res.send(pdf);
  });
}

router.get("/exports/controllo-pagamenti.pdf", paymentCheckHandler("pdf"));
router.get("/exports/controllo-pagamenti.xlsx", paymentCheckHandler("xlsx"));

module.exports = router;
module.exports.__testables = {
  CSV_SEPARATOR,
  CSV_EOL,
  EXPORT_HEADERS,
  HUMAN_EXPORT_QA_CHECKLIST,
  buildCsvString,
  buildHumanExportQa,
  csvInfoRows,
  euroFromCents,
  formatDateIt,
};
