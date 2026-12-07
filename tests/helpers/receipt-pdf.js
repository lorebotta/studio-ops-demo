const PDFDocument = require("pdfkit");

async function samplePdf(pages = 1, lines = []) {
  const pdf = new PDFDocument({ autoFirstPage: false });
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    pdf.on("data", chunk => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
  });
  for (let i = 0; i < pages; i++) {
    pdf.addPage().fontSize(17);
    for (const line of lines.length ? lines : ["Ricevuta sintetica - pagina " + (i + 1)]) {
      pdf.text(line).moveDown(0.5);
    }
  }
  pdf.end();
  return done;
}

module.exports = { samplePdf };
