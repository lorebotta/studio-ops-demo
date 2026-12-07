const assert = require("node:assert/strict");
const test = require("node:test");
const { classifyGoogleEvent } = require("../src/googleLessonRules");
const {
  ACTIVE_INSTRUCTOR_KEYS,
  instructorLabel,
  instructorOptions,
  normalizeInstructorInput,
} = require("../src/instructors");

const lesson = (summary, colorId, description = "Anna+Marco") =>
  classifyGoogleEvent({ summary, colorId, description });

test("il tipo di lezione si legge dal titolo, anche con errori di battitura", () => {
  for (const title of ["Reformer", "Teformer", "Tefirmer", "Recormer", "RegormerIo", "Reformer catia", "Reformer IO", "Io Reformer Insegno"]) {
    assert.equal(lesson(title).service, "reformer", title);
  }
  assert.equal(lesson("Mat").service, "matwork");
  assert.equal(lesson("Iris").service, "matwork");
  assert.equal(lesson("Gravidanza").service, "prepost");
  assert.equal(lesson("").service, "reformer");
  assert.equal(lesson("Prova io", undefined, "Persona Demo prova mat mezz’ora").service, "matwork");
});

test("le voci che non sono lezioni restano fuori dal gestionale", () => {
  for (const title of ["FormazioneDemo", "Compleanno persona demo", "Chismate persona demo", "Chiamate persona demo", "Diana", "PromemoriaDemo"]) {
    assert.equal(lesson(title).lesson, false, title);
  }
  assert.equal(classifyGoogleEvent({ summary: "", description: "" }).lesson, false);
});

test("l'insegnante segue titolo e colore, come nel Google Calendar di Aurora", () => {
  assert.deepEqual(
    [lesson("Mat", "11").instructor, lesson("Mat", "4").instructor, lesson("Reformer", "7").instructor, lesson("Gravidanza", "2").instructor],
    ["aurora", "aurora", "diana", "iris"],
  );
  // "IO" nel titolo vince sul colore.
  assert.equal(lesson("Reformer IO", "2").instructor, "aurora");
  assert.equal(lesson("IO", "10").instructor, "aurora");
  assert.equal(lesson("Iris", "11").instructor, "iris");
  // Senza colore: in base al tipo, segnalato come "default".
  const reformer = lesson("Reformer");
  assert.equal(reformer.instructor, "diana");
  assert.equal(reformer.instructorSource, "default");
  assert.equal(lesson("Mat").instructor, "aurora");
  assert.equal(lesson("Gravidanza").instructor, "iris");
});

test("le insegnanti attive sono Aurora, Diana e Iris; Livia resta solo nello storico", () => {
  assert.deepEqual(ACTIVE_INSTRUCTOR_KEYS, ["aurora", "diana", "iris"]);
  assert.equal(instructorLabel("diana"), "Diana");
  assert.equal(instructorLabel("livia"), "Livia");
  assert.deepEqual(instructorOptions("").map((o) => o.value), ["aurora", "diana", "iris"]);
  assert.deepEqual(instructorOptions("livia").map((o) => o.value), ["aurora", "diana", "iris", "livia"]);
  assert.equal(normalizeInstructorInput("Dia"), "diana");
  assert.equal(normalizeInstructorInput("livia"), "");
  assert.equal(normalizeInstructorInput("livia", { current: "livia" }), "livia");
});
