// Insegnanti di Studio Demo.
// I colori riprendono quelli usati da Aurora in Google Calendar:
// rosso/rosa = Aurora, azzurro = Diana, verde = Iris.
// Livia non insegna più allo studio: resta solo per leggere lo storico
// (pagamenti, clienti e lezioni già registrati) e non si può più scegliere.
const INSTRUCTORS = Object.freeze([
  Object.freeze({ key: "aurora", label: "Aurora", fullName: "Docente Demo Uno", active: true }),
  Object.freeze({ key: "diana", label: "Diana", fullName: "Docente Demo Due", active: true }),
  Object.freeze({ key: "iris", label: "Iris", fullName: "Docente Demo Tre", active: true }),
  Object.freeze({ key: "livia", label: "Livia", fullName: "Docente Demo Storico", active: false }),
]);

const BY_KEY = new Map(INSTRUCTORS.map((item) => [item.key, item]));
const ACTIVE_INSTRUCTOR_KEYS = Object.freeze(
  INSTRUCTORS.filter((item) => item.active).map((item) => item.key),
);
const ALL_INSTRUCTOR_KEYS = Object.freeze(INSTRUCTORS.map((item) => item.key));
// Il counseling è tenuto solo da Aurora.
const COUNSELING_INSTRUCTOR = "aurora";

function instructorLabel(key) {
  const item = BY_KEY.get(String(key || "").trim());
  return item ? item.label : String(key || "").trim() || "-";
}

function instructorFullName(key) {
  const item = BY_KEY.get(String(key || "").trim());
  return item ? item.fullName : instructorLabel(key);
}

function isKnownInstructor(key) {
  return BY_KEY.has(String(key || "").trim());
}

function isSelectableInstructor(key) {
  return ACTIVE_INSTRUCTOR_KEYS.includes(String(key || "").trim());
}

// Opzioni per i menu a tendina: le insegnanti attive e, solo se già salvata
// su quel record, l'insegnante storica (per non perdere il dato in modifica).
function instructorOptions(currentValue = "") {
  const current = String(currentValue || "").trim();
  return INSTRUCTORS.filter(
    (item) => item.active || item.key === current,
  ).map((item) => ({
    value: item.key,
    label: item.active ? item.label : `${item.label} (non più allo studio)`,
    selected: item.key === current,
  }));
}

// Valore valido per un nuovo salvataggio: le insegnanti attive oppure il
// valore storico già presente sul record che si sta modificando.
function normalizeInstructorInput(value, { current = "", fallback = "" } = {}) {
  const raw = String(value || "").trim().toLowerCase();
  const aliases = { aur: "aurora", dia: "diana", liv: "livia" };
  const key = aliases[raw] || raw;
  if (isSelectableInstructor(key)) return key;
  if (key && key === String(current || "").trim()) return key;
  return fallback;
}

module.exports = {
  INSTRUCTORS,
  ACTIVE_INSTRUCTOR_KEYS,
  ALL_INSTRUCTOR_KEYS,
  COUNSELING_INSTRUCTOR,
  instructorLabel,
  instructorFullName,
  instructorOptions,
  isKnownInstructor,
  isSelectableInstructor,
  normalizeInstructorInput,
};
