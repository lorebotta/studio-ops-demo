// Piano di allineamento tra il Google Calendar dello studio e il gestionale.
//
// Il piano (file JSON, versione 2) descrive in un colpo solo:
//   - le lezioni da correggere (orari, tipo, insegnante, posti, nota) e i
//     clienti da iscrivere o togliere;
//   - le lezioni da creare (presenti in Google ma non nel gestionale);
//   - le voci da togliere (non sono lezioni: vengono archiviate e si possono
//     ripristinare);
//   - l'insegnante di riferimento dei clienti da aggiornare;
//   - se mettere in pausa i corsi predefiniti.
//
// Ogni voce porta con sé i valori attesi ("expected"): se nel frattempo
// qualcuno ha modificato il calendario, il piano non viene applicato.
const { ACTIVE_INSTRUCTOR_KEYS } = require("./instructors");

const SESSION_FIELDS = [
  "date", "startTime", "endTime", "service", "instructor", "capacity", "notes", "googleEventId",
];
const EDITABLE_FIELDS = ["date", "startTime", "endTime", "service", "instructor", "capacity", "notes"];
const SERVICES = ["counseling", "matwork", "reformer", "prepost"];
const MAX_ENTRIES = 5000;
const MAX_CLIENTS_PER_SESSION = 30;

class CalendarRosterError extends Error {}

const isIsoDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const isTime = (value) => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const isId = (value) => Number.isSafeInteger(value) && value > 0;
const isIdList = (list, max = MAX_CLIENTS_PER_SESSION) => Array.isArray(list) && list.length <= max &&
  list.every(isId) && new Set(list).size === list.length;
const same = (a, b) => String(a ?? "") === String(b ?? "");

function validField(field, value) {
  switch (field) {
    case "date": return isIsoDate(value);
    case "startTime":
    case "endTime": return isTime(value);
    case "service": return SERVICES.includes(value);
    case "instructor": return ACTIVE_INSTRUCTOR_KEYS.includes(value);
    case "capacity": return Number.isSafeInteger(value) && value >= 1 && value <= MAX_CLIENTS_PER_SESSION;
    case "notes": return typeof value === "string" && value.length <= 400;
    default: return false;
  }
}

function validExpected(expected) {
  return expected && typeof expected === "object" && SESSION_FIELDS.every((field) => Object.hasOwn(expected, field));
}

function fail(message) {
  throw new CalendarRosterError(message);
}

function parseCalendarRosterPlan(input) {
  let plan;
  try {
    plan = JSON.parse(Buffer.isBuffer(input) ? input.toString("utf8") : String(input));
  } catch {
    fail("Il file deve contenere un piano JSON valido.");
  }
  if (!plan || plan.version !== 2) fail("Il piano deve usare il formato versione 2.");
  const window = plan.window;
  if (!window || !isIsoDate(window.from) || !isIsoDate(window.through) || window.from > window.through) {
    fail("Il periodo del piano non è valido.");
  }
  if (!isIdList(plan.expectedSessionIds, 20000)) fail("L’elenco delle lezioni attese non è valido.");
  for (const key of ["sessions", "create", "remove", "clients"]) {
    if (!Array.isArray(plan[key]) || plan[key].length > MAX_ENTRIES) fail(`La sezione «${key}» del piano non è valida.`);
  }
  const inWindow = (date) => isIsoDate(date) && date >= window.from && date <= window.through;
  const touched = new Set();
  const claim = (id) => {
    if (touched.has(id)) fail(`La lezione ${id} compare più volte nel piano.`);
    touched.add(id);
  };

  for (const entry of plan.sessions) {
    if (!isId(entry?.id) || !validExpected(entry.expected) || !inWindow(entry.expected.date) ||
        !entry.set || typeof entry.set !== "object" ||
        Object.keys(entry.set).some((field) => !EDITABLE_FIELDS.includes(field) || !validField(field, entry.set[field])) ||
        (entry.set.date !== undefined && !inWindow(entry.set.date)) ||
        !isIdList(entry.addClientIds) || !isIdList(entry.removeClientIds) ||
        entry.addClientIds.some((id) => entry.removeClientIds.includes(id))) {
      fail(`Il piano contiene una lezione da aggiornare non valida (${entry?.id ?? "senza id"}).`);
    }
    claim(entry.id);
  }
  const newGoogleIds = new Set();
  for (const entry of plan.create) {
    if (!entry || typeof entry.googleEventId !== "string" || !entry.googleEventId.trim() ||
        entry.googleEventId.length > 200 || newGoogleIds.has(entry.googleEventId) ||
        EDITABLE_FIELDS.some((field) => !validField(field, entry[field])) || !inWindow(entry.date) ||
        !isIdList(entry.clientIds)) {
      fail("Il piano contiene una lezione da creare non valida.");
    }
    newGoogleIds.add(entry.googleEventId);
  }
  for (const entry of plan.remove) {
    if (!isId(entry?.id) || !validExpected(entry.expected) || !inWindow(entry.expected.date)) {
      fail(`Il piano contiene una lezione da togliere non valida (${entry?.id ?? "senza id"}).`);
    }
    claim(entry.id);
  }
  const clientIds = new Set();
  for (const entry of plan.clients) {
    if (!isId(entry?.id) || clientIds.has(entry.id) || typeof entry.expected?.instructor !== "string" ||
        !ACTIVE_INSTRUCTOR_KEYS.includes(entry.set?.instructor)) {
      fail("Il piano contiene un cliente non valido.");
    }
    clientIds.add(entry.id);
  }
  if (plan.presets !== undefined && typeof plan.presets?.deactivateAll !== "boolean") {
    fail("L’indicazione sui corsi predefiniti non è valida.");
  }
  return plan;
}

// Confronta il piano con lo stato attuale del gestionale e calcola le
// operazioni da eseguire. Non scrive nulla.
function reviewCalendarRoster(plan, snapshot) {
  const sessions = snapshot.sessions || [];
  const enrollments = snapshot.enrollments || [];
  const clients = snapshot.clients || [];
  const presets = snapshot.presets || [];
  const sessionById = new Map(sessions.map((session) => [Number(session.id), session]));
  const clientById = new Map(clients.map((client) => [Number(client.id), client]));
  const enrollmentsBySession = new Map();
  for (const enrollment of enrollments) {
    const key = Number(enrollment.sessionId);
    if (!enrollmentsBySession.has(key)) enrollmentsBySession.set(key, []);
    enrollmentsBySession.get(key).push(enrollment);
  }
  const conflicts = [];
  const ops = {
    updates: [], createSessions: [], removeSessionIds: [], removeEnrollmentIds: [], addEnrollments: [],
    clientInstructors: [], deactivatePresets: false,
  };
  const counts = {
    lessonsUpdated: 0, instructorChanged: 0, serviceChanged: 0, timeChanged: 0, capacityChanged: 0, notesChanged: 0,
    lessonsCreated: 0, lessonsRemoved: 0, enrollmentsAdded: 0, enrollmentsRemoved: 0, clientsUpdated: 0,
    presetsDeactivated: 0, lessonsAfter: 0,
  };
  const window = plan.window;

  const current = sessions.filter((session) => session.date >= window.from && session.date <= window.through);
  const expectedIds = new Set(plan.expectedSessionIds);
  if (current.length !== expectedIds.size || current.some((session) => !expectedIds.has(Number(session.id)))) {
    conflicts.push({ reason: "Le lezioni del periodo sono cambiate dopo la preparazione del piano: esporta di nuovo e rigenera il piano." });
  }

  const changed = (session, expected) => SESSION_FIELDS.some((field) => !same(session[field], expected[field]));

  for (const entry of plan.sessions) {
    const session = sessionById.get(entry.id);
    const report = (reason) => conflicts.push({ id: entry.id, reason });
    if (!session || changed(session, entry.expected)) { report("La lezione è cambiata dopo la preparazione del piano."); continue; }
    const list = enrollmentsBySession.get(entry.id) || [];
    const active = list.filter((enrollment) => enrollment.status !== "cancelled");
    const activeByClient = new Map(active.map((enrollment) => [Number(enrollment.clientId), enrollment]));
    const cancelled = new Set(list.filter((e) => e.status === "cancelled").map((e) => Number(e.clientId)));
    let ok = true;
    const removeIds = [];
    for (const clientId of entry.removeClientIds) {
      const enrollment = activeByClient.get(clientId);
      if (!enrollment) continue; // già assente: niente da fare
      if (enrollment.status !== "booked" || Number(enrollment.packageUsed) || Number(enrollment.needsCredit)) {
        report("Un’iscrizione da togliere ha già presenze o crediti registrati: va controllata a mano.");
        ok = false;
        break;
      }
      removeIds.push(Number(enrollment.id));
    }
    if (!ok) continue;
    const additions = entry.addClientIds.filter((clientId) => !activeByClient.has(clientId));
    if (additions.some((clientId) => !clientById.has(clientId))) { report("Almeno un cliente del piano non è in anagrafica."); continue; }
    if (additions.some((clientId) => cancelled.has(clientId))) { report("Il piano iscrive di nuovo un cliente la cui iscrizione era stata annullata."); continue; }
    const capacity = entry.set.capacity ?? Number(session.capacity);
    const finalCount = active.length - removeIds.length + additions.length;
    if (finalCount > capacity) { report(`Posti ${capacity}, iscritti previsti ${finalCount}.`); continue; }

    const set = {};
    for (const [field, value] of Object.entries(entry.set)) if (!same(session[field], value)) set[field] = value;
    if (Object.keys(set).length) {
      ops.updates.push({ id: entry.id, set });
      counts.lessonsUpdated++;
      if ("instructor" in set) counts.instructorChanged++;
      if ("service" in set) counts.serviceChanged++;
      if ("date" in set || "startTime" in set || "endTime" in set) counts.timeChanged++;
      if ("capacity" in set) counts.capacityChanged++;
      if ("notes" in set) counts.notesChanged++;
    }
    ops.removeEnrollmentIds.push(...removeIds);
    for (const clientId of additions) ops.addEnrollments.push({ sessionId: entry.id, clientId });
    counts.enrollmentsRemoved += removeIds.length;
    counts.enrollmentsAdded += additions.length;
  }

  const usedGoogleIds = new Set(sessions.map((session) => String(session.googleEventId || "")).filter(Boolean));
  for (const entry of plan.create) {
    const report = (reason) => conflicts.push({ reason: `${entry.date} ${entry.startTime}: ${reason}` });
    if (usedGoogleIds.has(entry.googleEventId)) { report("la lezione esiste già nel gestionale."); continue; }
    if (entry.clientIds.some((clientId) => !clientById.has(clientId))) { report("almeno un cliente non è in anagrafica."); continue; }
    if (entry.clientIds.length > entry.capacity) { report("più iscritti che posti."); continue; }
    ops.createSessions.push(entry);
    counts.lessonsCreated++;
    counts.enrollmentsAdded += entry.clientIds.length;
  }

  for (const entry of plan.remove) {
    const session = sessionById.get(entry.id);
    const report = (reason) => conflicts.push({ id: entry.id, reason });
    if (!session || changed(session, entry.expected)) { report("La lezione da togliere è cambiata dopo la preparazione del piano."); continue; }
    if ((enrollmentsBySession.get(entry.id) || []).length) { report("La lezione da togliere ha iscrizioni: va controllata a mano."); continue; }
    ops.removeSessionIds.push(entry.id);
    counts.lessonsRemoved++;
  }

  for (const entry of plan.clients) {
    const client = clientById.get(entry.id);
    if (!client || !same(client.instructor, entry.expected.instructor)) {
      conflicts.push({ reason: `Cliente ${entry.id}: l’insegnante è cambiata dopo la preparazione del piano.` });
      continue;
    }
    if (same(client.instructor, entry.set.instructor)) continue;
    ops.clientInstructors.push({ id: entry.id, instructor: entry.set.instructor });
    counts.clientsUpdated++;
  }

  if (plan.presets?.deactivateAll) {
    ops.deactivatePresets = true;
    counts.presetsDeactivated = presets.filter((preset) => Number(preset.isActive) === 1).length;
  }
  counts.lessonsAfter = current.length - counts.lessonsRemoved + counts.lessonsCreated;
  return { conflicts, ops, counts, window, title: String(plan.title || "") };
}

module.exports = { CalendarRosterError, parseCalendarRosterPlan, reviewCalendarRoster };
