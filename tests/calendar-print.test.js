const assert = require("node:assert/strict");
const test = require("node:test");
const {
  CalendarPrintError,
  buildCalendarPrintModel,
  holidayName,
  parseFilters,
  splitNote,
} = require("../src/calendarPrintModel");
const { createCalendarPrintPdf, safe } = require("../src/calendarPrintPdf");

function fixture() {
  const mat = { service: "matwork", instructor: "aurora", capacity: 9, startTime: "18:00", endTime: "19:00" };
  const ref = { service: "reformer", instructor: "diana", capacity: 2, startTime: "17:00", endTime: "18:00" };
  const sessions = [
    // Corso fisso del lunedì 18:00 Matwork: tre settimane, più un doppione il 16.
    { id: 1, date: "2026-11-02", ...mat, notes: "Non abbinati all’anagrafica: Martina (tennis)" },
    { id: 2, date: "2026-11-09", ...mat, notes: "Google: Mat" },
    { id: 3, date: "2026-11-16", ...mat, notes: "" },
    { id: 4, date: "2026-11-16", ...mat, notes: "" },
    // Reformer a rotazione del lunedì 17:00.
    { id: 5, date: "2026-11-02", ...ref, notes: "Partecipa anche Aurora" },
    { id: 6, date: "2026-11-09", ...ref, notes: "Partecipa anche Aurora" },
    // Un corso senza iscritti e uno di domenica.
    { id: 7, date: "2026-11-03", service: "prepost", instructor: "iris", capacity: 9, startTime: "12:00", endTime: "13:00", notes: "" },
    { id: 8, date: "2026-11-01", service: "matwork", instructor: "iris", capacity: 9, startTime: "10:00", endTime: "11:00", notes: "" },
  ];
  const clients = [
    { id: 10, fullName: "Zoe Rossi", status: "active" },
    { id: 11, fullName: "anna bianchi", status: "trial" },
    { id: 12, fullName: "Carla Verdi", status: "suspended", planKind: "package", packageRemaining: 3 },
  ];
  const enrollments = [
    { id: 1, sessionId: 1, clientId: 10, status: "booked" },
    { id: 2, sessionId: 1, clientId: 11, status: "attended" },
    { id: 3, sessionId: 2, clientId: 10, status: "booked" },
    { id: 4, sessionId: 2, clientId: 11, status: "cancelled" },
    { id: 5, sessionId: 3, clientId: 10, status: "booked", needsCredit: 1 },
    { id: 6, sessionId: 5, clientId: 12, status: "booked" },
    { id: 7, sessionId: 6, clientId: 10, status: "booked" },
  ];
  return { sessions, enrollments, clients };
}

test("filtri: mese in corso di default, scorciatoie e limiti", () => {
  const def = parseFilters({}, "2026-11-19");
  assert.deepEqual([def.from, def.to], ["2026-11-01", "2026-11-30"]);
  const week = parseFilters({ preset: "week", from: "2020-01-01" }, "2026-11-19");
  assert.deepEqual([week.from, week.to], ["2026-11-16", "2026-11-22"]);
  const next = parseFilters({ preset: "next-month" }, "2026-12-19");
  assert.deepEqual([next.from, next.to], ["2027-01-01", "2027-01-31"]);
  assert.throws(() => parseFilters({ from: "2026-11-20", to: "2026-11-10" }, "2026-11-19"), CalendarPrintError);
  assert.throws(() => parseFilters({ from: "2026-01-01", to: "2026-03-01" }, "2026-11-19"), /6 settimane/);
  const only = parseFilters({ from: "2026-11-01", to: "2026-11-30", instructor: "iris", service: "x" }, "2026-11-19");
  assert.equal(only.instructor, "iris");
  assert.equal(only.service, "");
});

test("festività italiane, Pasquetta e patrono di Firenze", () => {
  assert.equal(holidayName("2026-12-25"), "Natale");
  assert.equal(holidayName("2026-04-06"), "Lunedì dell'Angelo");
  assert.equal(holidayName("2026-06-24"), "San Giovanni, patrono di Firenze");
  assert.equal(holidayName("2026-11-18"), "");
});

test("note: nomi fuori anagrafica diventano partecipanti, titolo Google nascosto", () => {
  assert.deepEqual(splitNote("Non abbinati all'anagrafica: Dia, Sara\nGoogle: Mat\nPortare tappetino"), {
    extra: ["Dia", "Sara"],
    note: "Portare tappetino",
  });
});

test("corsi: una sola voce per corso fisso, iscritti in riga e date in colonna", () => {
  const filters = parseFilters({ preset: "month" }, "2026-11-19");
  const model = buildCalendarPrintModel(fixture(), filters, { printedAt: "x" });
  assert.equal(model.label, "novembre 2026");
  assert.equal(model.lessons, 8);
  // Ordine: lunedì 17:00, lunedì 18:00, martedì 12:00, domenica 10:00.
  assert.deepEqual(model.courses.map((c) => `${c.dayName} ${c.start} ${c.serviceShort}`), [
    "Lunedì 17:00 Reformer",
    "Lunedì 18:00 Matwork",
    "Martedì 12:00 Pre/Post Parto",
    "Domenica 10:00 Matwork",
  ]);
  const mat = model.courses[1];
  assert.equal(mat.instructorLabel, "Aurora");
  assert.deepEqual(mat.dates.map((d) => `${d.day}/${d.month}${d.duplicate ? "!" : ""}`), ["2/11", "9/11", "16/11!", "16/11!"]);
  assert.deepEqual(mat.rows.map((r) => r.name), ["anna bianchi", "Zoe Rossi", "Martina (tennis)"]);
  const [anna, zoe, martina] = mat.rows;
  assert.deepEqual(anna.tags, ["prova"]);
  assert.deepEqual(mat.dates.map((d) => anna.cells[d.key] || null), ["attended", "cancelled", null, null]);
  assert.deepEqual(mat.dates.map((d) => zoe.cells[d.key] || null), ["booked", "booked", "credit", null]);
  assert.equal(martina.clientId, null);
  assert.equal(mat.blankRows, 3);
  assert.equal(mat.moreFree, 3);
  assert.deepEqual(mat.notes, []);

  const ref = model.courses[0];
  assert.deepEqual(ref.rows.map((r) => r.name), ["Carla Verdi", "Zoe Rossi"]);
  assert.deepEqual(ref.rows[0].tags, ["sospeso", "pacch. 3"]);
  assert.equal(ref.blankRows, 0);
  assert.deepEqual(ref.notes, ["Partecipa anche Aurora"]);
  // Corso senza iscritti: una sola riga vuota.
  assert.equal(model.courses[2].blankRows, 1);
  assert.deepEqual(model.instructors, ["aurora", "diana", "iris"]);
  assert.equal(model.people, 4);
});

test("filtro per insegnante e festivi del periodo", () => {
  const filters = parseFilters({ from: "2026-12-01", to: "2026-12-31", instructor: "iris" }, "2026-11-19");
  const data = { sessions: [
    { id: 1, date: "2026-12-08", service: "matwork", instructor: "iris", capacity: 9, startTime: "10:00", endTime: "11:00" },
    { id: 2, date: "2026-12-08", service: "matwork", instructor: "aurora", capacity: 9, startTime: "18:00", endTime: "19:00" },
  ] };
  const model = buildCalendarPrintModel(data, filters);
  assert.equal(model.filterLabel, "solo Iris");
  assert.equal(model.courses.length, 1);
  assert.equal(model.courses[0].dates[0].holiday, "Immacolata Concezione");
  assert.deepEqual(model.holidays, [{ date: "2026-12-08", name: "Immacolata Concezione" }]);
});

test("pdf: un mese in poche pagine, anche il periodo vuoto", async () => {
  const filters = parseFilters({ preset: "month" }, "2026-11-19");
  const pdf = await createCalendarPrintPdf(buildCalendarPrintModel(fixture(), filters, { printedAt: "x" }));
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal((pdf.toString("latin1").match(/\/Type \/Page\b/g) || []).length, 1);
  const empty = await createCalendarPrintPdf(buildCalendarPrintModel({}, filters, { printedAt: "x" }));
  assert.equal((empty.toString("latin1").match(/\/Type \/Page\b/g) || []).length, 1);
});

test("testo sicuro per i font del PDF", () => {
  assert.equal(safe("Zoë Łukasz – Niccolò ✓"), "Zoë Lukasz – Niccolò ?");
});
