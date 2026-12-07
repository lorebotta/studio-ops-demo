const dayjs = require("dayjs");
const { readDb } = require("./store");
const { sendToMany } = require("./pushService");
const { getDuePaymentsBoard, normalizeMonth } = require("./duePaymentsService");
const { broadcastToUserIds } = require("./realtimeHub");

const monitorState = {
  duePayments: {
    lastHash: "",
    lastSentAt: null,
    pendingHash: "",
    pendingAt: null,
  },
};

function inWorkingHours(now = dayjs()) {
  const hour = now.hour();
  return hour >= 8 && hour < 20;
}

function adminUserIds(db) {
  const users = Array.isArray(db.users) ? db.users : [];
  return users
    .filter((user) => String(user.role || "") === "admin")
    .map((user) => Number(user.id))
    .filter((id) => Number.isFinite(id) && id > 0);
}

function subsForUserIds(db, userIds) {
  const allowed = new Set((userIds || []).map((id) => Number(id)));
  return (db.pushSubscriptions || []).filter((sub) =>
    allowed.has(Number(sub.userId)),
  );
}

async function sendPush(db, payload) {
  const subs = subsForUserIds(db, adminUserIds(db));
  if (!subs.length) return { sent: 0 };
  return sendToMany(subs, payload);
}

function buildBody(counters) {
  const dueVisible = Number(counters && counters.dueVisible ? counters.dueVisible : 0);
  const missingVisible = Number(
    counters && counters.paidMissingReceiptVisible
      ? counters.paidMissingReceiptVisible
      : 0,
  );
  const parts = [];
  if (missingVisible > 0) parts.push(`Senza ricevuta ${missingVisible}`);
  const detail = parts.length ? ` (${parts.join(" · ")})` : "";
  return `Da incassare: ${dueVisible}${detail}`;
}

function broadcastDuePayments(db, board, opts = {}) {
  const ids = adminUserIds(db);
  if (!ids.length) return;

  const month = normalizeMonth(board && board.month);
  const counters = board && board.counters ? board.counters : {};
  const total = Number(counters.dueVisible || 0);
  const body = buildBody(counters);
  const url = `/due-payments?month=${encodeURIComponent(month)}`;

  broadcastToUserIds(ids, "duePayments", {
    month,
    total,
    counts: counters,
    body,
    url,
    notify: !!opts.notify,
    source: opts.source || "monitor",
  });

  if (opts.notify) {
    broadcastToUserIds(ids, "toast", {
      title: "Studio Demo",
      body,
      url,
    });
  }
}

let timer = null;
let running = false;

async function runOnce() {
  if (running) return { ok: false, skipped: "running" };
  running = true;

  try {
    const db = await readDb();
    const state = monitorState.duePayments;
    const month = normalizeMonth(dayjs().format("YYYY-MM"));
    const board = await getDuePaymentsBoard({
      month,
      showSnoozed: false,
      showRecent: false,
      sort: "priority",
      dir: "asc",
    });

    const counters = board && board.counters ? board.counters : {};
    const dueVisible = Number(counters.dueVisible || 0);
    const missingVisible = Number(counters.paidMissingReceiptVisible || 0);
    const actionable = dueVisible + missingVisible;
    const now = dayjs();

    if (!actionable) {
      const changed = state.lastHash !== "";
      state.lastHash = "";
      state.pendingHash = "";
      state.pendingAt = null;

      if (changed) {
        broadcastDuePayments(db, board, { notify: false, source: "cleared" });
      }

      return { ok: true, total: 0, sent: 0 };
    }

    if (state.pendingHash && inWorkingHours(now)) {
      if (board.hash === state.pendingHash && board.hash !== state.lastHash) {
        const payload = {
          title: "Studio Demo",
          body: buildBody(counters),
          url: `/due-payments?month=${encodeURIComponent(month)}`,
          tag: "cmc-due-payments",
          requireInteraction: true,
        };

        const sent = await sendPush(db, payload);

        state.lastHash = board.hash;
        state.lastSentAt = new Date().toISOString();
        state.pendingHash = "";
        state.pendingAt = null;

        broadcastDuePayments(db, board, { notify: true, source: "pending" });

        return {
          ok: true,
          total: dueVisible,
          sent: sent.sent || 0,
          via: "pending",
        };
      }

      state.pendingHash = "";
      state.pendingAt = null;
    }

    if (board.hash === state.lastHash) {
      broadcastDuePayments(db, board, { notify: false, source: "unchanged" });
      return { ok: true, total: dueVisible, sent: 0, unchanged: true };
    }

    if (!inWorkingHours(now)) {
      state.pendingHash = board.hash;
      state.pendingAt = new Date().toISOString();

      broadcastDuePayments(db, board, { notify: false, source: "pending_set" });
      return { ok: true, total: dueVisible, sent: 0, pending: true };
    }

    const payload = {
      title: "Studio Demo",
      body: buildBody(counters),
      url: `/due-payments?month=${encodeURIComponent(month)}`,
      tag: "cmc-due-payments",
      requireInteraction: true,
    };

    const sent = await sendPush(db, payload);
    state.lastHash = board.hash;
    state.lastSentAt = new Date().toISOString();

    broadcastDuePayments(db, board, { notify: true, source: "sent" });
    return { ok: true, total: dueVisible, sent: sent.sent || 0 };
  } finally {
    running = false;
  }
}

function start(opts = {}) {
  const intervalMs = Number(opts.intervalMs || 15 * 60 * 1000);
  if (timer) return;

  timer = setInterval(() => {
    runOnce().catch((err) => console.error("[realtimeMonitor]", err));
  }, intervalMs);

  runOnce().catch((err) => console.error("[realtimeMonitor]", err));
}

module.exports = { start, runOnce };
