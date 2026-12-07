// Regole per trasformare un evento del Google Calendar dello studio in una
// lezione del gestionale. Sono le stesse usate per l'allineamento iniziale:
//
// Tipo di lezione (dal titolo, tollerando gli errori di battitura):
//   "Mat" / "Iris"            -> Pilates Matwork
//   "Reformer" (anche "Teformer", "Recormer", "RegormerIo", "Reformer IO"...)
//                              -> Pilates Reformer
//   "Gravidanza"               -> Pre/Post Parto
//   senza titolo ma con nomi   -> Pilates Reformer
//
// Insegnante:
//   "IO" nel titolo            -> Aurora (es. "Reformer IO", "Io Reformer Insegno")
//   titolo "Iris"             -> Iris
//   colore rosso / rosa        -> Aurora
//   colore azzurro             -> Diana
//   colore verde               -> Iris
//   nessun colore scelto       -> in base al tipo: Reformer Diana,
//                                 Pre/Post Parto Iris, Matwork Aurora
//
// Non sono lezioni (non entrano nel gestionale): "FormazioneDemo" (formazione di
// Aurora), compleanni, promemoria di chiamate, eventi senza titolo e senza
// note, e gli altri titoli elencati in NON_LESSON_TITLES.

const NON_LESSON_TITLES = [
  /^formazionedemo\b/i,
  /^compleanno\b/i,
  /^chi[a-z]*mate\b/i,
  /^diana$/i,
  /^promemoriademo$/i,
];

// Colori degli eventi di Google Calendar (colorId dell'API).
const COLOR_INSTRUCTOR = Object.freeze({
  "11": "aurora", // Pomodoro (rosso)
  "4": "aurora", // Fenicottero (rosa)
  "7": "diana", // Pavone (azzurro)
  "2": "iris", // Salvia (verde)
  "10": "iris", // Basilico (verde)
});

const SERVICE_DEFAULT_INSTRUCTOR = Object.freeze({
  reformer: "diana",
  prepost: "iris",
  matwork: "aurora",
  counseling: "aurora",
});

function cleanTitle(summary) {
  return String(summary || "").replace(/\s+/g, " ").trim();
}

function isNonLesson(summary, description) {
  const title = cleanTitle(summary);
  if (NON_LESSON_TITLES.some((rule) => rule.test(title))) return true;
  return !title && !String(description || "").trim();
}

function hasSelfInTitle(title) {
  // "IO", "Io e Persona Demo", "Prova io", "RegormerIo"
  return /(^|[^a-zà-ÿ])io([^a-zà-ÿ]|$)/i.test(title) || /rmerio$/i.test(title);
}

function serviceFromEvent(summary, description) {
  const title = cleanTitle(summary).toLowerCase();
  if (/^gravidanza\b/.test(title) || /\bpre\s*[-/]?\s*post\s+parto\b/.test(title)) return "prepost";
  if (/\bcounsel/.test(title)) return "counseling";
  if (/^prova io$/.test(title)) {
    return /\bmat\b/i.test(String(description || "")) ? "matwork" : "reformer";
  }
  if (/\b(mat|matwork)\b/.test(title) || /^iris$/.test(title)) return "matwork";
  // Reformer e le sue varianti scritte di fretta (teformer, tefirmer, recormer, regormer...)
  if (/\b[a-z]?e[a-z]?[a-z]rmer\w*\b/.test(title) || /reformer/.test(title)) return "reformer";
  if (!title || hasSelfInTitle(title)) return "reformer";
  return "matwork";
}

// Restituisce { lesson: false } oppure { lesson: true, service, instructor, instructorSource }
// instructorSource: "title" | "color" | "default" (default = nessun colore né indicazione nel titolo)
function classifyGoogleEvent({ summary, description, colorId } = {}) {
  if (isNonLesson(summary, description)) return { lesson: false };
  const title = cleanTitle(summary);
  const service = serviceFromEvent(title, description);
  if (service === "counseling") {
    return { lesson: true, service, instructor: "aurora", instructorSource: "title" };
  }
  if (hasSelfInTitle(title)) {
    return { lesson: true, service, instructor: "aurora", instructorSource: "title" };
  }
  if (/^iris$/i.test(title)) {
    return { lesson: true, service, instructor: "iris", instructorSource: "title" };
  }
  const byColor = COLOR_INSTRUCTOR[String(colorId || "").trim()];
  if (byColor) return { lesson: true, service, instructor: byColor, instructorSource: "color" };
  return {
    lesson: true,
    service,
    instructor: SERVICE_DEFAULT_INSTRUCTOR[service] || "aurora",
    instructorSource: "default",
  };
}

module.exports = {
  NON_LESSON_TITLES,
  COLOR_INSTRUCTOR,
  classifyGoogleEvent,
  isNonLesson,
  serviceFromEvent,
};
