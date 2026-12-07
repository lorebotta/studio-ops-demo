const CSV_SEPARATOR = ";";
const CSV_EOL = "\r\n";
const CSV_BOM = "\uFEFF";

function csvEscape(v) {
  let s = String(v ?? "");
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  if (/[;"\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function csvLine(columns) {
  return columns.map(csvEscape).join(CSV_SEPARATOR);
}

function buildCsvString(headerColumns, rows, options = {}) {
  const infoRows = Array.isArray(options.infoRows) ? options.infoRows : [];
  const footerRows = Array.isArray(options.footerRows) ? options.footerRows : [];
  const lines = [];

  for (const info of infoRows) {
    lines.push(csvLine(Array.isArray(info) ? info : []));
  }
  if (infoRows.length) lines.push("");

  lines.push(csvLine(headerColumns));
  for (const row of rows) {
    lines.push(csvLine(Array.isArray(row) ? row : []));
  }

  if (footerRows.length) {
    lines.push("");
    for (const footer of footerRows) {
      lines.push(csvLine(Array.isArray(footer) ? footer : []));
    }
  }

  return lines.join(CSV_EOL);
}

function sendCsv(res, filename, headerColumns, rows, options = {}) {
  const csv = buildCsvString(headerColumns, rows, options);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(CSV_BOM + csv);
}

module.exports = { CSV_SEPARATOR, CSV_EOL, CSV_BOM, buildCsvString, sendCsv };
