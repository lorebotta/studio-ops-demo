// Riallineamento delle insegnanti su pagamenti e clienti.
//
// Serve quando lo storico non corrisponde più a chi tiene davvero le lezioni
// (per esempio dopo l'uscita di Livia a luglio 2026: da settembre il
// Reformer lo tiene Diana, il pre/post parto Iris). Il piano è un file
// JSON preparato a partire dal calendario: per ogni pagamento o cliente indica
// i valori attuali ("from") e quelli corretti ("to"). Prima si controlla, poi
// si applica tutto insieme in un'unica transazione; se nel frattempo un record
// è cambiato, non si applica nulla.
const {
  ALL_INSTRUCTOR_KEYS,
  COUNSELING_INSTRUCTOR,
  instructorLabel,
  isSelectableInstructor,
} = require("./instructors");

const SERVICES = Object.freeze(["counseling", "matwork", "reformer", "prepost"]);
const SERVICE_LABELS = Object.freeze({
  counseling: "Counseling",
  matwork: "Pilates Matwork",
  reformer: "Pilates Reformer",
  prepost: "Pre/Post Parto",
});
const MAX_ITEMS = 2000;

class InstructorRealignmentError extends Error {}

function fail(message) {
  throw new InstructorRealignmentError(message);
}

function serviceLabel(value) {
  return SERVICE_LABELS[value] || value || "-";
}

function cleanText(value, max = 200) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function parseValues(raw, where, { target }) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${where}: valori mancanti.`);
  const service = String(raw.service || "").trim();
  const instructor = String(raw.instructor || "").trim();
  if (!SERVICES.includes(service)) fail(`${where}: servizio non valido.`);
  if (!ALL_INSTRUCTOR_KEYS.includes(instructor)) fail(`${where}: insegnante non valida.`);
  if (target && !isSelectableInstructor(instructor)) {
    fail(`${where}: ${instructorLabel(instructor)} non insegna più allo studio.`);
  }
  if (target && service === "counseling" && instructor !== COUNSELING_INSTRUCTOR) {
    fail(`${where}: il counseling è tenuto solo da ${instructorLabel(COUNSELING_INSTRUCTOR)}.`);
  }
  return { service, instructor };
}

function parseItems(list, kind) {
  if (list == null) return [];
  if (!Array.isArray(list)) fail(`L'elenco "${kind}" non è valido.`);
  const seen = new Set();
  return list.map((raw, index) => {
    const id = Number(raw && raw.id);
    const where = `${kind === "payments" ? "Pagamento" : "Cliente"} ${Number.isInteger(id) ? id : `n. ${index + 1}`}`;
    if (!Number.isInteger(id) || id <= 0) fail(`${where}: codice non valido.`);
    if (seen.has(id)) fail(`${where}: compare due volte nel piano.`);
    seen.add(id);
    return {
      id,
      from: parseValues(raw.from, where, { target: false }),
      to: parseValues(raw.to, where, { target: true }),
      reason: cleanText(raw.reason),
    };
  });
}

function parseInstructorRealignmentPlan(input) {
  let raw = input;
  if (Buffer.isBuffer(raw)) raw = raw.toString("utf8");
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw.replace(/^﻿/, ""));
    } catch (_) {
      fail("Il file non è un JSON valido.");
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("Il piano non è valido.");
  if (raw.version !== 1) fail("Versione del piano non supportata.");
  const payments = parseItems(raw.payments, "payments");
  const clients = parseItems(raw.clients, "clients");
  if (!payments.length && !clients.length) fail("Il piano non contiene modifiche.");
  if (payments.length + clients.length > MAX_ITEMS) fail(`Il piano supera ${MAX_ITEMS} modifiche.`);
  return { title: cleanText(raw.title, 120), payments, clients };
}

function sameValues(a, b) {
  return String(a.service || "") === b.service && String(a.instructor || "") === b.instructor;
}

function describeChange(from, to) {
  const parts = [];
  if (from.instructor !== to.instructor) {
    parts.push(`insegnante ${instructorLabel(from.instructor)} -> ${instructorLabel(to.instructor)}`);
  }
  if (from.service !== to.service) {
    parts.push(`servizio ${serviceLabel(from.service)} -> ${serviceLabel(to.service)}`);
  }
  return parts.join(" - ");
}

// snapshot: { payments: [{ id, clientId, date, service, instructor, amountCents, clientName }],
//             clients: [{ id, fullName, service, instructor }] }
function reviewInstructorRealignment(plan, snapshot) {
  const paymentsById = new Map((snapshot.payments || []).map((row) => [Number(row.id), row]));
  const clientsById = new Map((snapshot.clients || []).map((row) => [Number(row.id), row]));
  const conflicts = [];
  const changes = { payments: [], clients: [] };
  const moves = new Map();

  function check(kind, item, current, label) {
    if (!current) {
      conflicts.push({ kind, id: item.id, reason: `${label} ${item.id} non esiste più.` });
      return;
    }
    if (!sameValues(current, item.from)) {
      conflicts.push({
        kind,
        id: item.id,
        reason: `${label} ${item.id}: nel gestionale risulta ${serviceLabel(current.service)} con ${instructorLabel(current.instructor)}, il piano si aspettava ${serviceLabel(item.from.service)} con ${instructorLabel(item.from.instructor)}.`,
      });
      return;
    }
    if (sameValues(item.to, item.from)) return;
    const change = {
      id: item.id,
      from: item.from,
      to: item.to,
      reason: item.reason,
      summary: describeChange(item.from, item.to),
    };
    if (kind === "payment") {
      Object.assign(change, {
        date: String(current.date || ""),
        clientId: current.clientId == null ? null : Number(current.clientId),
        clientName: String(current.clientName || ""),
        amountCents: Number(current.amountCents || 0),
      });
      changes.payments.push(change);
      if (item.from.instructor !== item.to.instructor) {
        const key = `${item.from.instructor}>${item.to.instructor}`;
        const move = moves.get(key) || {
          from: item.from.instructor,
          to: item.to.instructor,
          count: 0,
          amountCents: 0,
        };
        move.count += 1;
        move.amountCents += change.amountCents;
        moves.set(key, move);
      }
    } else {
      change.fullName = String(current.fullName || "");
      changes.clients.push(change);
    }
  }

  for (const item of plan.payments) check("payment", item, paymentsById.get(item.id), "Pagamento");
  for (const item of plan.clients) check("client", item, clientsById.get(item.id), "Cliente");

  changes.payments.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  changes.clients.sort((a, b) => a.fullName.localeCompare(b.fullName, "it"));
  return {
    title: plan.title,
    conflicts,
    changes,
    moves: Array.from(moves.values()).sort((a, b) => b.count - a.count),
    counts: {
      paymentsUpdated: changes.payments.length,
      clientsUpdated: changes.clients.length,
      paymentsInstructor: changes.payments.filter((c) => c.from.instructor !== c.to.instructor).length,
      paymentsService: changes.payments.filter((c) => c.from.service !== c.to.service).length,
      unchanged:
        plan.payments.length + plan.clients.length - changes.payments.length - changes.clients.length - conflicts.length,
    },
  };
}

const SNAPSHOT_QUERIES = [
  `SELECT p.id, p.clientId, p.date, p.amountCents, p.method, p.service, p.instructor,
          p.priceItemKey, p.priceItemLabel, p.notes, c.fullName AS clientName
     FROM payments p LEFT JOIN clients c ON c.id = p.clientId
    ORDER BY p.date, p.id`,
  "SELECT id, fullName, status, service, instructor FROM clients ORDER BY id",
];

function toSnapshot([payments, clients]) {
  return { payments: payments.rows.map((r) => ({ ...r })), clients: clients.rows.map((r) => ({ ...r })) };
}

function instructorRealignmentStore({ getClient, ensureDb, ensurePaymentAuditTable }) {
  async function readInstructorRealignmentSnapshot() {
    await ensureDb();
    return toSnapshot(await getClient().batch(SNAPSHOT_QUERIES, "read"));
  }

  // Applica il piano: o tutte le modifiche o nessuna. Niente rinnovi, niente
  // notifiche: cambia solo servizio e insegnante, con una riga di audit per
  // ogni pagamento modificato.
  async function applyInstructorRealignment(plan, { user = null, now = new Date() } = {}) {
    await ensureDb();
    if (ensurePaymentAuditTable) await ensurePaymentAuditTable();
    const transaction = await getClient().transaction("write");
    try {
      const review = reviewInstructorRealignment(plan, toSnapshot(await transaction.batch(SNAPSHOT_QUERIES)));
      if (review.conflicts.length) {
        await transaction.rollback();
        return review;
      }
      const stamp = now.toISOString();
      const statements = [];
      for (const change of review.changes.payments) {
        statements.push({
          sql: "UPDATE payments SET service = ?, instructor = ? WHERE id = ? AND service IS ? AND instructor IS ?",
          args: [change.to.service, change.to.instructor, change.id, change.from.service, change.from.instructor],
        });
        statements.push({
          sql: `INSERT INTO payment_audit(paymentId, userId, username, action, changesSummary, oldData, newData, createdAt)
                VALUES(?, ?, ?, 'update', ?, ?, ?, ?)`,
          args: [
            change.id,
            user && user.id != null ? Number(user.id) : null,
            String((user && user.username) || ""),
            `Riallineamento insegnanti: ${change.summary}${change.reason ? ` (${change.reason})` : ""}`,
            JSON.stringify(change.from),
            JSON.stringify(change.to),
            stamp,
          ],
        });
      }
      for (const change of review.changes.clients) {
        statements.push({
          sql: "UPDATE clients SET service = ?, instructor = ?, updatedAt = ? WHERE id = ? AND service IS ? AND instructor IS ?",
          args: [change.to.service, change.to.instructor, stamp, change.id, change.from.service, change.from.instructor],
        });
      }
      if (statements.length) {
        const results = await transaction.batch(statements);
        const updates = results.filter((_, i) => /^\s*UPDATE/i.test(statements[i].sql));
        if (updates.some((r) => Number(r.rowsAffected) !== 1)) {
          await transaction.rollback();
          throw new InstructorRealignmentError("Un record è cambiato durante il salvataggio: nessuna modifica applicata.");
        }
      }
      await transaction.commit();
      return review;
    } finally {
      transaction.close();
    }
  }

  return { readInstructorRealignmentSnapshot, applyInstructorRealignment };
}

module.exports = {
  InstructorRealignmentError,
  parseInstructorRealignmentPlan,
  reviewInstructorRealignment,
  instructorRealignmentStore,
  serviceLabel,
};
