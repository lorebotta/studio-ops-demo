const { PassThrough } = require("stream");
const PDFDocument = require("pdfkit");

const COLORS = {
  brand: "#0E4D60",
  brandDark: "#083742",
  ink: "#102E38",
  muted: "#5C757F",
  line: "#D8E3E7",
  panel: "#F5FAFB",
  total: "#EAF5F2",
  footer: "#FFF7EA",
  warning: "#8A4700",
  white: "#FFFFFF",
};

function euroFromCents(cents) {
  const value = Number(cents || 0) / 100;
  return `EUR ${value.toFixed(2).replace(".", ",")}`;
}

function formatDateIt(isoLike) {
  const value = String(isoLike || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [yyyy, mm, dd] = value.split("-");
    return `${dd}/${mm}/${yyyy}`;
  }
  return value || "-";
}

function methodLabel(method) {
  const m = String(method || "").trim().toLowerCase();
  if (m === "cash") return "Contanti";
  if (m === "card") return "Carta / POS";
  if (m === "transfer") return "Bonifico";
  if (m === "other") return "Altro";
  return method || "-";
}

function fitText(doc, text, width, maxHeight, font, size, lineGap) {
  const normalized = String(text || "-").replace(/\s+/g, " ").trim() || "-";
  doc.font(font).fontSize(size);
  const options = { width, lineGap };
  if (doc.heightOfString(normalized, options) <= maxHeight) {
    return normalized;
  }

  let lo = 0;
  let hi = normalized.length;
  let best = "...";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = `${normalized.slice(0, mid).trim()}...`;
    const h = doc.heightOfString(candidate, options);
    if (h <= maxHeight) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function drawField(doc, x, y, width, label, value, align) {
  const textAlign = align || "left";
  doc.font("Helvetica").fontSize(8.1).fillColor(COLORS.muted).text(label, x, y, {
    width,
    align: textAlign,
  });
  doc
    .font("Helvetica-Bold")
    .fontSize(10.8)
    .fillColor(COLORS.ink)
    .text(String(value || "-"), x, y + 10.5, {
      width,
      align: textAlign,
    });
}

function drawPanel(doc, x, y, width, height, title) {
  doc.roundedRect(x, y, width, height, 10).fillAndStroke(COLORS.white, COLORS.line);
  doc
    .roundedRect(x + 1, y + 1, width - 2, 27, 8)
    .fillAndStroke(COLORS.panel, COLORS.panel);
  doc
    .font("Helvetica-Bold")
    .fontSize(10.5)
    .fillColor(COLORS.brandDark)
    .text(title, x + 12, y + 9, { width: width - 24 });
}

function renderReceiptPdf(res, receipt) {
  const number = String(receipt && receipt.number ? receipt.number : "Q");
  const filename = `${number}.pdf`;

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
  res.setHeader("Cache-Control", "private, no-store");

  const doc = new PDFDocument({
    size: "A4",
    margin: 46,
    info: {
      Title: `Quietanza ${number}`,
      Author: "ENTE DIMOSTRATIVO",
      Subject: "Quietanza di pagamento",
    },
  });

  doc.pipe(res);

  const margin = 34;
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const left = margin;
  const top = margin;
  const right = pageW - margin;
  const bottom = pageH - margin;
  const width = right - left;

  const headerH = 80;
  doc
    .roundedRect(left, top, width, headerH, 8)
    .fillAndStroke(COLORS.brand, COLORS.brand);
  doc.save().opacity(0.08).circle(right - 8, top + 18, 78).fill(COLORS.white).restore();
  doc.save().opacity(0.08).circle(right - 54, top + 70, 42).fill(COLORS.white).restore();

  doc
    .font("Helvetica-Bold")
    .fontSize(15.7)
    .fillColor(COLORS.white)
    .text("ENTE DIMOSTRATIVO", left + 15, top + 13, {
      width: width - 24,
    });
  doc
    .font("Helvetica")
    .fontSize(10.2)
    .fillColor("#D9EFF4")
    .text("Documento dimostrativo", left + 15, top + 37, {
      width: width - 24,
    });
  doc
    .text("Dati simulati", left + 15, top + 53, {
      width: width - 24,
    });
  doc
    .roundedRect(right - 210, top + 14, 192, 24, 6)
    .fillAndStroke("#0A3E4C", "#0A3E4C");
  doc
    .font("Helvetica-Bold")
    .fontSize(10.5)
    .fillColor(COLORS.white)
    .text("QUIETANZA DI PAGAMENTO", right - 203, top + 20, {
      width: 176,
      align: "center",
    });

  let y = top + headerH + 10;

  const metaH = 56;
  doc
    .roundedRect(left, y, width, metaH, 8)
    .fillAndStroke(COLORS.panel, COLORS.line);
  drawField(
    doc,
    left + 16,
    y + 11,
    (width / 3) - 16,
    "NUMERO QUIETANZA",
    number,
  );
  drawField(
    doc,
    left + (width / 3) + 12,
    y + 11,
    (width / 3) - 16,
    "DATA EMISSIONE",
    formatDateIt(receipt.issuedAt),
  );
  drawField(
    doc,
    left + ((width / 3) * 2) + 8,
    y + 11,
    (width / 3) - 20,
    "TOTALE PAGATO",
    euroFromCents(receipt.amountCents),
    "right",
  );

  y += metaH + 10;
  const titleY = y;

  doc
    .font("Helvetica-Bold")
    .fontSize(18.6)
    .fillColor(COLORS.ink)
    .text("Ricevuta di pagamento - quietanza", left, titleY, { width });
  doc
    .font("Helvetica")
    .fontSize(9.7)
    .fillColor(COLORS.muted)
    .text(
      "Documento non fiscale emesso per attivita istituzionale verso soci/tesserati.",
      left,
      titleY + 24,
      { width },
    );

  y = titleY + 42;

  const colGap = 12;
  const colW = (width - colGap) / 2;
  const boxY = y;
  const boxH = 146;

  drawPanel(doc, left, boxY, colW, boxH, "Dati cliente");
  drawPanel(doc, left + colW + colGap, boxY, colW, boxH, "Riferimento pagamento");

  drawField(
    doc,
    left + 14,
    boxY + 38,
    colW - 20,
    "NOMINATIVO",
    String(receipt.clientName || "-"),
  );

  drawField(
    doc,
    left + colW + colGap + 14,
    boxY + 38,
    colW - 20,
    "DATA PAGAMENTO",
    formatDateIt(receipt.paidAt),
  );
  drawField(
    doc,
    left + colW + colGap + 14,
    boxY + 71,
    colW - 20,
    "METODO",
    methodLabel(receipt.method),
  );
  drawField(
    doc,
    left + colW + colGap + 14,
    boxY + 104,
    colW - 20,
    "IMPOSTA DI BOLLO",
    receipt.bolloRequired
      ? `${euroFromCents(receipt.bolloCents)} (da assolvere)`
      : "Non dovuta",
  );

  y = boxY + boxH + 10;

  const causale = String(receipt.description || "-");
  const notes = String(receipt.notes || "").trim();
  const detailsText = notes ? `${causale}\n\nNota interna: ${notes}` : causale;

  const totalH = 62;
  const gap = 10;
  const desiredCausaleH = 184;
  const causaleY = y;
  const causaleBoxH = desiredCausaleH;
  const totalY = causaleY + causaleBoxH + gap;

  doc
    .roundedRect(left, causaleY, width, causaleBoxH, 8)
    .fillAndStroke(COLORS.panel, COLORS.line);
  doc
    .font("Helvetica-Bold")
    .fontSize(10.5)
    .fillColor(COLORS.brandDark)
    .text("Causale", left + 14, causaleY + 11, { width: width - 24 });

  const causaleTextW = width - 28;
  const causaleTextH = causaleBoxH - 38;
  const fittedDetails = fitText(
    doc,
    detailsText,
    causaleTextW,
    causaleTextH,
    "Helvetica",
    10.5,
    2,
  );
  doc
    .font("Helvetica")
    .fontSize(10.5)
    .fillColor(COLORS.ink)
    .text(fittedDetails, left + 14, causaleY + 30, {
      width: causaleTextW,
      lineGap: 2,
    });

  doc
    .roundedRect(left, totalY, width, totalH, 8)
    .fillAndStroke(COLORS.total, COLORS.line);
  drawField(doc, left + 14, totalY + 10, width / 2 - 20, "METODO", methodLabel(receipt.method));
  doc
    .font("Helvetica-Bold")
    .fontSize(15.2)
    .fillColor(COLORS.brandDark)
    .text(`Totale pagato: ${euroFromCents(receipt.amountCents)}`, left + (width / 2), totalY + 20, {
      width: (width / 2) - 14,
      align: "right",
    });

  const issuerY = totalY + totalH + 24;
  doc
    .font("Helvetica")
    .fontSize(11)
    .fillColor(COLORS.ink)
    .text("Per ENTE DIMOSTRATIVO", left, issuerY, {
      width,
      align: "right",
    });
  doc
    .font("Helvetica-Bold")
    .fontSize(10.6)
    .fillColor(COLORS.ink)
    .text("Matteo Agostini", left, issuerY + 15, { width, align: "right" });

  doc.end();
}

function createReceiptPdfBuffer(receipt) {
  return new Promise((resolve, reject) => {
    const sink = new PassThrough();
    const chunks = [];

    sink.on("data", (chunk) => chunks.push(chunk));
    sink.on("error", reject);
    sink.on("end", () => resolve(Buffer.concat(chunks)));

    sink.setHeader = () => {};

    try {
      renderReceiptPdf(sink, receipt);
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = { renderReceiptPdf, createReceiptPdfBuffer };
