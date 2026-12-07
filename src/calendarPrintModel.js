// Dati del registro presenze stampabile ("registro per corso").
// Le lezioni del periodo vengono raggruppate per corso fisso (giorno della
// settimana, orario, tipo e insegnante): ogni corso compare una volta sola,
// con gli iscritti in riga e le date del periodo in colonna. Nessuna
// dipendenza dal database: riceve le righe lette da store e restituisce un
// modello pronto per il PDF (src/calendarPrintPdf.js).
const dayjs = require("dayjs");
const { instructorLabel } = require("./instructors");

const MAX_DAYS = 42;
const MAX_BLANK_ROWS = 3;
const DAY_NAMES = ["Domenica", "Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato"];
const MONTHS = [
  "gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno",
  "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre",
];
const SERVICE = Object.freeze({
  matwork: { label: "Pilates Matwork", short: "Matwork" },
  reformer: { label: "Pilates Reformer", short: "Reformer" },
  prepost: { label: "Pre/Post Parto", short: "Pre/Post Parto" },
  counseling: { label: "Counseling", short: "Counseling" },
});
const UNMATCHED_NOTE = /^\s*non abbinat[ie] all[’']anagrafica\s*:\s*/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

class CalendarPrintError extends Error {}

function serviceInfo(service) {
  return SERVICE[service] || { label: service || "Lezione", short: service || "Lezione" };
}

function easterSunday(year) {
  // Algoritmo di Meeus/Jones/Butcher (calendario gregoriano).
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return dayjs(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
}

// Festività nazionali italiane più il patrono di Firenze (San Giovanni, 24 giugno).
function holidayName(iso) {
  const date = dayjs(iso);
  const fixed = {
    "01-01": "Capodanno",
    "01-06": "Epifania",
    "04-25": "Festa della Liberazione",
    "05-01": "Festa dei Lavoratori",
    "06-02": "Festa della Repubblica",
    "06-24": "San Giovanni, patrono di Firenze",
    "08-15": "Ferragosto",
    "11-01": "Ognissanti",
    "12-08": "Immacolata Concezione",
    "12-25": "Natale",
    "12-26": "Santo Stefano",
  };
  const md = date.format("MM-DD");
  if (fixed[md]) return fixed[md];
  const easter = easterSunday(date.year());
  if (iso === easter.format("YYYY-MM-DD")) return "Pasqua";
  if (iso === easter.add(1, "day").format("YYYY-MM-DD")) return "Lunedì dell'Angelo";
  return "";
}

function rangeLabel(fromISO, toISO) {
  const a = dayjs(fromISO);
  const b = dayjs(toISO);
  const wholeMonth = a.date() === 1 && b.isSame(a.endOf("month"), "day");
  if (wholeMonth) return `${MONTHS[a.month()]} ${a.year()}`;
  if (fromISO === toISO) return `${DAY_NAMES[a.day()]} ${a.date()} ${MONTHS[a.month()]} ${a.year()}`;
  if (a.year() === b.year() && a.month() === b.month()) {
    return `dal ${a.date()} al ${b.date()} ${MONTHS[b.month()]} ${b.year()}`;
  }
  if (a.year() === b.year()) {
    return `dal ${a.date()} ${MONTHS[a.month()]} al ${b.date()} ${MONTHS[b.month()]} ${b.year()}`;
  }
  return `dal ${a.date()} ${MONTHS[a.month()]} ${a.year()} al ${b.date()} ${MONTHS[b.month()]} ${b.year()}`;
}

function mondayOf(iso) {
  const d = dayjs(iso);
  return d.subtract((d.day() + 6) % 7, "day").format("YYYY-MM-DD");
}

function cleanName(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function compareNames(a, b) {
  return a.localeCompare(b, "it", { sensitivity: "base" });
}

// Il campo note può contenere, dall'allineamento con Google Calendar, i nomi
// scritti nel calendario ma non presenti in anagrafica: diventano partecipanti.
// Le note "Google: ..." sono il titolo originale dell'evento e non servono.
function splitNote(note) {
  const lines = String(note || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const extra = [];
  const kept = [];
  for (const line of lines) {
    if (/^google\s*:/i.test(line)) continue;
    if (UNMATCHED_NOTE.test(line)) {
      for (const name of line.replace(UNMATCHED_NOTE, "").split(/\s*,\s*/)) {
        const n = cleanName(name);
        if (n) extra.push(n);
      }
    } else {
      kept.push(line);
    }
  }
  return { extra, note: kept.join(" · ") };
}

// Etichette brevi accanto al nome: solo informazioni utili a lezione.
function clientTags(client) {
  const tags = [];
  if (!client) return tags;
  const status = String(client.status || "");
  if (status === "trial") tags.push("prova");
  if (status === "suspended") tags.push("sospeso");
  if (status === "expired") tags.push("scaduto");
  if (String(client.planKind || "") === "package" && client.packageRemaining != null) {
    tags.push(`pacch. ${Number(client.packageRemaining)}`);
  }
  return tags;
}

function parseFilters(query = {}, today = dayjs().format("YYYY-MM-DD")) {
  const preset = String(query.preset || "").trim();
  let from = String(query.from || "").trim();
  let to = String(query.to || "").trim();
  // Le scelte rapide partono sempre da oggi; senza date si stampa il mese in corso.
  if (preset === "month" || (!preset && !from && !to)) {
    from = dayjs(today).startOf("month").format("YYYY-MM-DD");
    to = dayjs(today).endOf("month").format("YYYY-MM-DD");
  } else if (preset === "next-month") {
    from = dayjs(today).add(1, "month").startOf("month").format("YYYY-MM-DD");
    to = dayjs(from).endOf("month").format("YYYY-MM-DD");
  } else if (preset === "week") {
    from = mondayOf(today);
    to = dayjs(from).add(6, "day").format("YYYY-MM-DD");
  } else if (preset === "next-week") {
    from = dayjs(mondayOf(today)).add(7, "day").format("YYYY-MM-DD");
    to = dayjs(from).add(6, "day").format("YYYY-MM-DD");
  }
  if (!ISO_DATE.test(from) || !dayjs(from).isValid()) throw new CalendarPrintError("Data di inizio non valida.");
  if (!ISO_DATE.test(to) || !dayjs(to).isValid()) to = from;
  if (to < from) throw new CalendarPrintError("La data di fine è prima della data di inizio.");
  if (dayjs(to).diff(dayjs(from), "day") + 1 > MAX_DAYS) {
    throw new CalendarPrintError(`Si possono stampare al massimo ${MAX_DAYS} giorni alla volta (6 settimane).`);
  }
  const instructor = String(query.instructor || "").trim();
  const service = String(query.service || "").trim();
  return {
    from,
    to,
    instructor: /^[a-z]+$/.test(instructor) ? instructor : "",
    service: SERVICE[service] ? service : "",
  };
}

function buildLessons({ sessions = [], enrollments = [], clients = [] }, filters) {
  const { from, to, instructor, service } = filters;
  const clientsById = new Map(clients.map((c) => [Number(c.id), c]));
  const enrollmentsBySession = new Map();
  for (const e of enrollments) {
    const key = Number(e.sessionId);
    if (!enrollmentsBySession.has(key)) enrollmentsBySession.set(key, []);
    enrollmentsBySession.get(key).push(e);
  }
  return sessions
    .filter((s) => s.date >= from && s.date <= to)
    .filter((s) => !instructor || s.instructor === instructor)
    .filter((s) => !service || s.service === service)
    .map((s) => {
      const { extra, note } = splitNote(s.notes);
      const people = [];
      for (const e of enrollmentsBySession.get(Number(s.id)) || []) {
        const client = clientsById.get(Number(e.clientId));
        people.push({
          key: `c${Number(e.clientId)}`,
          name: cleanName(client && client.fullName) || `Cliente n. ${e.clientId}`,
          clientId: Number(e.clientId),
          tags: clientTags(client),
          status: String(e.status || "booked"),
          needsCredit: !!Number(e.needsCredit),
        });
      }
      for (const name of extra) {
        people.push({ key: `x${name.toLowerCase()}`, name, clientId: null, tags: [], status: "booked", needsCredit: false });
      }
      return {
        id: Number(s.id),
        date: s.date,
        start: String(s.startTime || "").slice(0, 5),
        end: String(s.endTime || "").slice(0, 5),
        service: s.service,
        instructor: s.instructor,
        capacity: Math.max(0, Number(s.capacity) || 0),
        people,
        note,
      };
    });
}

// Ogni corso = stesso giorno della settimana, orario, tipo e insegnante.
function groupCourses(lessons) {
  const groups = new Map();
  for (const lesson of lessons) {
    const weekday = dayjs(lesson.date).day();
    const key = [weekday, lesson.start, lesson.end, lesson.service, lesson.instructor].join("|");
    if (!groups.has(key)) groups.set(key, { weekday, lessons: [] });
    groups.get(key).lessons.push(lesson);
  }

  const courses = [];
  for (const { weekday, lessons: list } of groups.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    const first = list[0];
    const info = serviceInfo(first.service);
    // Due lezioni identiche nello stesso giorno (doppioni): colonne distinte.
    const dates = list.map((l, i) => ({
      key: `${l.date}#${l.id}`,
      date: l.date,
      day: dayjs(l.date).date(),
      month: dayjs(l.date).month() + 1,
      holiday: holidayName(l.date),
      duplicate: list.some((o, j) => j !== i && o.date === l.date),
      count: l.people.filter((p) => p.status !== "cancelled").length,
    }));
    const rowsByKey = new Map();
    list.forEach((lesson, i) => {
      for (const p of lesson.people) {
        if (!rowsByKey.has(p.key)) {
          rowsByKey.set(p.key, { name: p.name, clientId: p.clientId, tags: p.tags, cells: {} });
        }
        const cell = p.status === "cancelled" ? "cancelled" : p.needsCredit ? "credit" : p.status;
        rowsByKey.get(p.key).cells[dates[i].key] = cell;
      }
    });
    const rows = Array.from(rowsByKey.values()).sort((a, b) => {
      if (!a.clientId !== !b.clientId) return a.clientId ? -1 : 1;
      return compareNames(a.name, b.name);
    });
    const capacity = Math.max(...list.map((l) => l.capacity));
    const maxCount = Math.max(0, ...dates.map((d) => d.count));
    const free = Math.max(0, capacity - rows.length);
    // Righe vuote per scrivere a penna; un corso senza iscritti ne ha una sola.
    const blankRows = Math.min(free, rows.length ? MAX_BLANK_ROWS : 1);
    const notes = [];
    const seen = new Set();
    for (const l of list) {
      if (!l.note || seen.has(l.note)) continue;
      seen.add(l.note);
      const sameEverywhere = list.every((o) => o.note === l.note);
      notes.push(sameEverywhere ? l.note : `${dayjs(l.date).format("D/M")}: ${l.note}`);
    }
    courses.push({
      weekday,
      dayName: DAY_NAMES[weekday],
      start: first.start,
      end: first.end,
      service: first.service,
      serviceLabel: info.label,
      serviceShort: info.short,
      instructor: first.instructor,
      instructorLabel: instructorLabel(first.instructor),
      capacity,
      maxCount,
      dates,
      rows,
      blankRows,
      moreFree: free - blankRows,
      notes,
    });
  }
  const order = (d) => (d + 6) % 7; // lunedì per primo
  return courses.sort((a, b) =>
    order(a.weekday) - order(b.weekday) || a.start.localeCompare(b.start) || a.end.localeCompare(b.end)
    || a.serviceLabel.localeCompare(b.serviceLabel) || a.instructorLabel.localeCompare(b.instructorLabel));
}

function buildCalendarPrintModel(data, filters, { printedAt = "" } = {}) {
  const lessons = buildLessons(data, filters);
  const courses = groupCourses(lessons);
  const instructors = Array.from(new Set(lessons.map((l) => l.instructor)))
    .sort((a, b) => compareNames(instructorLabel(a), instructorLabel(b)));
  const people = new Set();
  for (const l of lessons) for (const p of l.people) if (p.status !== "cancelled") people.add(p.key);
  return {
    from: filters.from,
    to: filters.to,
    label: rangeLabel(filters.from, filters.to),
    filters,
    filterLabel: [
      filters.instructor ? `solo ${instructorLabel(filters.instructor)}` : "",
      filters.service ? `solo ${serviceInfo(filters.service).label}` : "",
    ].filter(Boolean).join(" · "),
    courses,
    lessons: lessons.length,
    bookings: lessons.reduce((n, l) => n + l.people.filter((p) => p.status !== "cancelled").length, 0),
    people: people.size,
    instructors,
    holidays: Array.from(new Set(lessons.map((l) => l.date)))
      .filter((d) => holidayName(d))
      .sort()
      .map((d) => ({ date: d, name: holidayName(d) })),
    printedAt,
  };
}

module.exports = {
  CalendarPrintError,
  MAX_DAYS,
  buildCalendarPrintModel,
  holidayName,
  mondayOf,
  parseFilters,
  serviceInfo,
  splitNote,
};
