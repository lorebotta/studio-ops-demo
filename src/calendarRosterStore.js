const { randomUUID } = require("node:crypto");
const { CalendarRosterError, reviewCalendarRoster } = require("./calendarRosterImport");

const snapshotQueries = [
  "SELECT id, date, startTime, endTime, service, instructor, capacity, notes, googleEventId, coursePresetId FROM sessions ORDER BY date, startTime, id",
  "SELECT id, sessionId, clientId, status, packageUsed, needsCredit FROM enrollments ORDER BY sessionId, id",
  "SELECT id, instructor FROM clients ORDER BY id",
  "SELECT id, isActive FROM calendar_course_presets ORDER BY id",
];

function rosterSnapshot([sessions, enrollments, clients, presets]) {
  return { sessions: sessions.rows, enrollments: enrollments.rows, clients: clients.rows, presets: presets.rows };
}

// Primo id libero: tiene conto anche delle lezioni archiviate, così un
// eventuale ripristino non entra mai in conflitto con lezioni nuove.
const NEXT_SESSION_ID_SQL = `SELECT MAX(
  COALESCE((SELECT nextId FROM meta_nextids WHERE key = 'sessions'), 1),
  COALESCE((SELECT MAX(id) + 1 FROM sessions), 1),
  COALESCE((SELECT MAX(json_extract(s.value, '$.id')) + 1
            FROM calendar_roster_archive AS a, json_each(a.sessionsJson) AS s), 1)
) AS nextId`;

module.exports = function calendarRosterStore({ getClient, ensureDb }) {
  async function readCalendarRoster() {
    await ensureDb();
    return rosterSnapshot(await getClient().batch(snapshotQueries, "read"));
  }

  async function listCalendarRosterArchive() {
    await ensureDb();
    const result = await getClient().execute(`SELECT id, fromDate, throughDate, archivedAt,
      json_array_length(sessionsJson) AS lessonCount
      FROM calendar_roster_archive ORDER BY archivedAt DESC`);
    return result.rows;
  }

  async function restoreCalendarRosterArchive(id) {
    await ensureDb();
    const transaction = await getClient().transaction("write");
    try {
      const restored = await transaction.execute({
        sql: `INSERT INTO sessions (id, date, startTime, endTime, service, instructor,
                capacity, notes, coursePresetId, googleEventId, googleCalendarId, googleUpdatedAt, createdAt)
              SELECT json_extract(s.value, '$.id'), json_extract(s.value, '$.date'),
                json_extract(s.value, '$.startTime'), json_extract(s.value, '$.endTime'),
                json_extract(s.value, '$.service'), json_extract(s.value, '$.instructor'),
                json_extract(s.value, '$.capacity'), json_extract(s.value, '$.notes'),
                NULL, json_extract(s.value, '$.googleEventId'),
                json_extract(s.value, '$.googleCalendarId'), json_extract(s.value, '$.googleUpdatedAt'),
                json_extract(s.value, '$.createdAt')
              FROM calendar_roster_archive AS a, json_each(a.sessionsJson) AS s WHERE a.id = ?`,
        args: [id],
      });
      if (!restored.rowsAffected) throw new CalendarRosterError("Archivio non trovato.");
      await transaction.execute(`UPDATE meta_nextids
        SET nextId = MAX(nextId, (SELECT COALESCE(MAX(id), 0) + 1 FROM sessions))
        WHERE key = 'sessions'`);
      await transaction.execute({ sql: "DELETE FROM calendar_roster_archive WHERE id = ?", args: [id] });
      await transaction.commit();
      return restored.rowsAffected;
    } catch (error) {
      if (String(error.code).startsWith("SQLITE_CONSTRAINT")) {
        throw new CalendarRosterError("Una delle lezioni archiviate è già presente. L’archivio è stato conservato.");
      }
      throw error;
    } finally {
      transaction.close();
    }
  }

  // Applica il piano in un'unica transazione: o tutto o niente.
  async function applyCalendarRoster(plan) {
    await ensureDb();
    const transaction = await getClient().transaction("write");
    try {
      const snapshot = rosterSnapshot(await transaction.batch(snapshotQueries));
      const review = reviewCalendarRoster(plan, snapshot);
      if (review.conflicts.length) {
        await transaction.rollback();
        return review;
      }
      const { ops, window } = review;
      const now = new Date().toISOString();

      // 1. Voci che non sono lezioni: archiviate (ripristinabili) e tolte.
      if (ops.removeSessionIds.length) {
        const args = [JSON.stringify(ops.removeSessionIds)];
        const original = await transaction.execute({
          sql: "SELECT * FROM sessions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
          args,
        });
        await transaction.execute({
          sql: `INSERT INTO calendar_roster_archive (id, fromDate, throughDate, archivedAt, sessionsJson)
                VALUES (?, ?, ?, ?, ?)`,
          args: [randomUUID(), window.from, window.through, now, JSON.stringify(original.rows)],
        });
        const removed = await transaction.execute({
          sql: "DELETE FROM sessions WHERE id IN (SELECT value FROM json_each(?))",
          args,
        });
        if (removed.rowsAffected !== ops.removeSessionIds.length) {
          throw new CalendarRosterError("L’elenco delle lezioni è cambiato durante l’applicazione del piano.");
        }
      }

      // 2. Iscrizioni da togliere (solo prenotazioni senza presenze o crediti).
      if (ops.removeEnrollmentIds.length) {
        const removed = await transaction.execute({
          sql: `DELETE FROM enrollments
                WHERE id IN (SELECT value FROM json_each(?))
                  AND status = 'booked' AND COALESCE(packageUsed, 0) = 0 AND COALESCE(needsCredit, 0) = 0`,
          args: [JSON.stringify(ops.removeEnrollmentIds)],
        });
        if (removed.rowsAffected !== ops.removeEnrollmentIds.length) {
          throw new CalendarRosterError("Le iscrizioni sono cambiate durante l’applicazione del piano.");
        }
      }

      // 3. Correzioni alle lezioni esistenti.
      if (ops.updates.length) {
        const pick = (field) => `CASE WHEN json_type(changes.s, '$.${field}') IS NULL THEN sessions.${field}
          ELSE json_extract(changes.s, '$.${field}') END`;
        await transaction.execute({
          sql: `WITH changes AS (
                  SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.set') AS s FROM json_each(?)
                )
                UPDATE sessions SET
                  date = ${pick("date")}, startTime = ${pick("startTime")}, endTime = ${pick("endTime")},
                  service = ${pick("service")}, instructor = ${pick("instructor")},
                  capacity = ${pick("capacity")}, notes = ${pick("notes")}
                FROM changes WHERE sessions.id = changes.id`,
          args: [JSON.stringify(ops.updates)],
        });
      }

      // 4. Lezioni nuove.
      const bookings = [...ops.addEnrollments];
      if (ops.createSessions.length) {
        const next = await transaction.execute(NEXT_SESSION_ID_SQL);
        let nextId = Number(next.rows[0].nextId);
        for (const entry of ops.createSessions) {
          const id = nextId++;
          await transaction.execute({
            sql: `INSERT INTO sessions (id, date, startTime, endTime, service, instructor, capacity, notes,
                    coursePresetId, googleEventId, googleCalendarId, googleUpdatedAt, createdAt)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)`,
            args: [id, entry.date, entry.startTime, entry.endTime, entry.service, entry.instructor,
              entry.capacity, entry.notes, entry.googleEventId, now],
          });
          for (const clientId of entry.clientIds) bookings.push({ sessionId: id, clientId });
        }
        await transaction.execute({
          sql: "UPDATE meta_nextids SET nextId = MAX(nextId, ?) WHERE key = 'sessions'",
          args: [nextId],
        });
      }

      // 5. Iscrizioni nuove.
      if (bookings.length) {
        await transaction.execute({
          sql: `WITH next_booking(id) AS (
                  SELECT MAX(COALESCE((SELECT nextId FROM meta_nextids WHERE key = 'enrollments'), 1),
                             COALESCE((SELECT MAX(id) + 1 FROM enrollments), 1))
                )
                INSERT INTO enrollments(id, sessionId, clientId, status, packageUsed, needsCredit, createdAt, updatedAt)
                SELECT next_booking.id + ROW_NUMBER() OVER (ORDER BY booking.key) - 1,
                       json_extract(booking.value, '$.sessionId'), json_extract(booking.value, '$.clientId'),
                       'booked', 0, 0, ?, ?
                FROM json_each(?) AS booking CROSS JOIN next_booking`,
          args: [now, now, JSON.stringify(bookings)],
        });
        await transaction.execute(`UPDATE meta_nextids
          SET nextId = MAX(nextId, (SELECT COALESCE(MAX(id), 0) + 1 FROM enrollments))
          WHERE key = 'enrollments'`);
      }

      // 6. Insegnante di riferimento dei clienti.
      if (ops.clientInstructors.length) {
        await transaction.execute({
          sql: `WITH changes AS (
                  SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.instructor') AS instructor
                  FROM json_each(?)
                )
                UPDATE clients SET instructor = changes.instructor, updatedAt = ?
                FROM changes WHERE clients.id = changes.id`,
          args: [JSON.stringify(ops.clientInstructors), now],
        });
      }

      // 7. Corsi predefiniti in pausa: il calendario segue Google Calendar.
      if (ops.deactivatePresets) {
        await transaction.execute({
          sql: "UPDATE calendar_course_presets SET isActive = 0, updatedAt = ? WHERE isActive = 1",
          args: [now],
        });
        await transaction.execute(
          "UPDATE sessions SET coursePresetId = NULL WHERE coursePresetId IS NOT NULL AND googleEventId IS NOT NULL",
        );
      }

      await transaction.commit();
      return review;
    } finally {
      transaction.close();
    }
  }

  return { readCalendarRoster, applyCalendarRoster, listCalendarRosterArchive, restoreCalendarRosterArchive };
};
