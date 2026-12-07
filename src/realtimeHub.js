// src/realtimeHub.js
// Hub SSE (Server-Sent Events) in-memory.
// Funziona su processi long-running (Replit/locale). Su Vercel serverless non è affidabile.

const crypto = require("crypto");

const connections = new Map(); // id -> { userId, res }
const byUser = new Map(); // userId -> Set<id>

function makeId() {
  return crypto.randomBytes(12).toString("hex");
}

function register(userId, res) {
  const uid = Number(userId);
  if (!Number.isFinite(uid)) throw new Error("userId non valido");

  const id = makeId();
  connections.set(id, { userId: uid, res });

  if (!byUser.has(uid)) byUser.set(uid, new Set());
  byUser.get(uid).add(id);

  return id;
}

function unregister(id) {
  const row = connections.get(id);
  if (!row) return;

  connections.delete(id);

  const set = byUser.get(row.userId);
  if (set) {
    set.delete(id);
    if (set.size === 0) byUser.delete(row.userId);
  }
}

function writeSSE(res, eventName, dataObj) {
  const payload = dataObj === undefined ? "" : JSON.stringify(dataObj);
  // event + data su linee separate (SSE spec)
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${payload}\n\n`);
}

function broadcastToUserIds(userIds, eventName, dataObj) {
  const ids = Array.isArray(userIds) ? userIds : [];
  const targetUsers = ids
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n));

  for (const uid of targetUsers) {
    const set = byUser.get(uid);
    if (!set || !set.size) continue;

    for (const id of Array.from(set)) {
      const row = connections.get(id);
      if (!row) {
        set.delete(id);
        continue;
      }

      try {
        writeSSE(row.res, eventName, dataObj);
      } catch (_) {
        // Connessione morta: pulizia
        unregister(id);
      }
    }
  }
}

function connectedCount() {
  return connections.size;
}

module.exports = {
  register,
  unregister,
  broadcastToUserIds,
  connectedCount,
};
