const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dayjs = require("dayjs");
const ejs = require("ejs");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-due-payments-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "due-payments-test-secret";
process.env.ADMIN_USERNAME = "admin_due_payments";
process.env.STAFF_USERNAME = "staff_due_payments";
process.env.ADMIN_PASSWORD = "admin-due-payments-pass";
process.env.STAFF_PASSWORD = "staff-due-payments-pass";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

for (const mod of [
  "../src/store",
  "../src/auth",
  "../src/duePaymentsService",
  "../routes/followups",
]) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");
const {
  getDuePaymentsBoard,
  getDuePaymentsVisibleCount,
} = require("../src/duePaymentsService");
const followupsRouter = require("../routes/followups");

function findRouteHandler(router, method, routePath) {
  const targetMethod = String(method || "").toLowerCase();
  for (const layer of router.stack || []) {
    if (!layer || !layer.route || !layer.route.methods) continue;
    if (!layer.route.methods[targetMethod]) continue;

    const pathValue = layer.route.path;
    const matches =
      pathValue === routePath ||
      (Array.isArray(pathValue) && pathValue.includes(routePath));
    if (!matches) continue;
    if (!layer.route.stack || !layer.route.stack.length) continue;
    return layer.route.stack[0].handle;
  }
  return null;
}

function makeRes() {
  return {
    redirectedTo: null,
    rendered: null,
    redirect(url) {
      this.redirectedTo = String(url || "");
      return this;
    },
    render(view, locals) {
      this.rendered = {
        view: String(view || ""),
        locals: locals || {},
      };
      return this;
    },
  };
}

async function invokeRoute(handler, req) {
  const res = makeRes();
  let nextError = null;
  await handler(req, res, (err) => {
    if (err) nextError = err;
  });
  if (nextError) throw nextError;
  return res;
}

function makeReq(overrides = {}) {
  const flashes = [];
  return {
    method: "GET",
    query: {},
    body: {},
    params: {},
    originalUrl: "/",
    session: null,
    flash(type, message) {
      flashes.push({ type, message });
      return [];
    },
    _flashes: flashes,
    ...overrides,
  };
}

async function renderTemplate(absFilePath, data) {
  return new Promise((resolve, reject) => {
    ejs.renderFile(
      absFilePath,
      data,
      {
        views: [path.join(__dirname, "../views")],
      },
      (err, html) => {
        if (err) return reject(err);
        return resolve(String(html || ""));
      },
    );
  });
}

async function createClient(overrides = {}) {
  const now = new Date().toISOString();
  return store.insertClient({
    fullName: String(overrides.fullName || "Cliente Test"),
    phone: String(overrides.phone || ""),
    email: String(overrides.email || ""),
    status: String(overrides.status || "active"),
    trialType: String(overrides.trialType || "none"),
    service: String(overrides.service || "matwork"),
    instructor: String(overrides.instructor || "aurora"),
    planKind: String(overrides.planKind || "monthly"),
    startDate: String(overrides.startDate || "2026-01-01"),
    endDate: String(overrides.endDate || "2026-12-31"),
    packageTotal: Number(overrides.packageTotal || 0),
    packageRemaining: Number(overrides.packageRemaining || 0),
    weeklyFrequency: Number(overrides.weeklyFrequency || 1),
    notes: String(overrides.notes || ""),
    statusReason: null,
    statusChangedAt: null,
    statusChangedByUserId: null,
    statusChangedByUsername: null,
    lastContactedAt: overrides.lastContactedAt || null,
    snoozedUntil: overrides.snoozedUntil || null,
    nextFollowupDate: overrides.nextFollowupDate || "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });
}

async function addPayment(clientId, month, method, suffix = "05") {
  await store.insertPayment({
    clientId: Number(clientId),
    date: `${month}-${suffix}`,
    amountCents: 6000,
    method: String(method),
    service: "matwork",
    instructor: "aurora",
    notes: `payment-${method}-${clientId}-${suffix}`,
    createdAt: new Date().toISOString(),
  });
}

async function addReceipt(clientId, month) {
  const now = new Date().toISOString();
  await store.exec(
    `INSERT INTO payment_receipts(
      clientId, filename, mimeType, fileBase64, note, createdAt,
      competenceMonth, reviewStatus, updatedAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(clientId),
      `receipt-${clientId}-${month}.pdf`,
      "application/pdf",
      Buffer.from("fake-pdf").toString("base64"),
      "ricevuta test",
      now,
      String(month),
      "verified",
      now,
    ],
  );
}

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();
});

test.after(async () => {
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("classifica correttamente attivi insoluti, storici e pagati senza ricevuta", async () => {
  const month = dayjs().format("YYYY-MM");
  const today = dayjs();
  const previousMonth = today.subtract(1, "month").format("YYYY-MM");
  const oldExpiredDate = today.subtract(21, "day").format("YYYY-MM-DD");

  const dueId = await createClient({
    fullName: "DP Case 01 Due",
    status: "active",
  });
  const cashPaidId = await createClient({
    fullName: "DP Case 02 Paid Cash",
    status: "active",
  });
  const cardPaidId = await createClient({
    fullName: "DP Case 02b Paid Card",
    status: "active",
  });
  const transferNoReceiptId = await createClient({
    fullName: "DP Case 03 Transfer Missing Receipt",
    status: "active",
  });
  const transferWithReceiptId = await createClient({
    fullName: "DP Case 04 Transfer With Receipt",
    status: "active",
  });
  await createClient({
    fullName: "DP Case 05 Package",
    status: "active",
    planKind: "package",
    packageTotal: 10,
    packageRemaining: 9,
  });
  await createClient({
    fullName: "DP Case 06 Trial",
    status: "trial",
    trialType: "free",
    endDate: today.add(5, "day").format("YYYY-MM-DD"),
  });
  await createClient({
    fullName: "DP Case 07 Suspended",
    status: "suspended",
  });
  const expiredPaidPreviousId = await createClient({
    fullName: "DP Case 08 Expired Paid Previous",
    status: "expired",
    endDate: oldExpiredDate,
  });
  await createClient({
    fullName: "DP Case 09 No Previous Payment",
    status: "active",
  });

  await addPayment(dueId, previousMonth, "card");
  await addPayment(cashPaidId, previousMonth, "cash");
  await addPayment(cardPaidId, previousMonth, "card");
  await addPayment(transferNoReceiptId, previousMonth, "transfer");
  await addPayment(transferWithReceiptId, previousMonth, "transfer");
  await addPayment(expiredPaidPreviousId, previousMonth, "transfer");

  await addPayment(cashPaidId, month, "cash");
  await addPayment(cardPaidId, month, "card");
  await addPayment(transferNoReceiptId, month, "transfer");
  await addPayment(transferWithReceiptId, month, "transfer");
  await addReceipt(transferWithReceiptId, month);

  const board = await getDuePaymentsBoard({
    month,
    showSnoozed: true,
    showRecent: true,
    sort: "name",
    dir: "asc",
  });
  const visibleCount = await getDuePaymentsVisibleCount({
    month,
    today: today.format("YYYY-MM-DD"),
  });

  const dueNames = new Set(board.dueRows.map((row) => String(row.client.fullName)));
  const paidMissingNames = new Set(
    board.paidMissingReceiptRows.map((row) => String(row.client.fullName)),
  );
  const allNames = new Set([...dueNames, ...paidMissingNames]);

  assert.equal(dueNames.has("DP Case 01 Due"), true);
  assert.equal(dueNames.has("DP Case 08 Expired Paid Previous"), true);
  assert.equal(visibleCount, 3);
  assert.equal(dueNames.has("DP Case 02 Paid Cash"), false);
  assert.equal(dueNames.has("DP Case 02b Paid Card"), false);
  assert.equal(paidMissingNames.has("DP Case 03 Transfer Missing Receipt"), true);
  assert.equal(allNames.has("DP Case 04 Transfer With Receipt"), false);
  assert.equal(allNames.has("DP Case 05 Package"), false);
  assert.equal(allNames.has("DP Case 06 Trial"), false);
  assert.equal(allNames.has("DP Case 07 Suspended"), false);
  assert.equal(dueNames.has("DP Case 09 No Previous Payment"), true);
});

test("non segna senza ricevuta un pagamento del mese coperto da bonifico collegato di un mese diverso", async () => {
  const clientId = await createClient({
    fullName: "DP Case 11 Split Transfer Coverage",
    status: "active",
  });

  const marchPaymentId = await store.insertPayment({
    clientId: Number(clientId),
    date: "2026-03-30",
    amountCents: 1500,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: "lezione singola marzo",
    createdAt: new Date().toISOString(),
  });

  const aprilPaymentId = await store.insertPayment({
    clientId: Number(clientId),
    date: "2026-04-01",
    amountCents: 5000,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: "quota aprile",
    createdAt: new Date().toISOString(),
  });

  const receiptId = await store.insertReceipt({
    clientId: Number(clientId),
    filename: "bonifico-split-marzo-aprile.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("fake-pdf-split").toString("base64"),
    note: "bonifico unico per marzo e aprile",
    createdAt: "2026-03-30T09:00:00.000Z",
    competenceMonth: "2026-03",
  });

  await store.updatePaymentReceiptFields(Number(receiptId), {
    linkedPaymentId: Number(marchPaymentId),
    reviewStatus: "verified",
    reviewReason: "Bonifico verificato e ripartito su due mesi.",
  });
  await store.linkPaymentToReceipt({
    receiptId: Number(receiptId),
    paymentId: Number(aprilPaymentId),
    actor: { userId: 1, username: process.env.ADMIN_USERNAME },
  });

  const board = await getDuePaymentsBoard({
    month: "2026-04",
    showSnoozed: true,
    showRecent: true,
    sort: "name",
    dir: "asc",
    today: "2026-04-15",
  });

  const paidMissingNames = new Set(
    board.paidMissingReceiptRows.map((row) => String(row.client.fullName)),
  );
  const dueNames = new Set(board.dueRows.map((row) => String(row.client.fullName)));

  assert.equal(paidMissingNames.has("DP Case 11 Split Transfer Coverage"), false);
  assert.equal(dueNames.has("DP Case 11 Split Transfer Coverage"), false);
});

test("azioni contatto +3g/+7g continuano a funzionare", async () => {
  const month = dayjs().format("YYYY-MM");
  const previousMonth = dayjs().subtract(1, "month").format("YYYY-MM");
  const clientId = await createClient({
    fullName: "DP Case 10 Contact Actions",
    status: "active",
  });
  await addPayment(clientId, previousMonth, "cash");

  const handler = findRouteHandler(
    followupsRouter,
    "post",
    "/due-payments/:id/contacted",
  );
  assert.ok(handler, "handler contacted non trovato");

  await invokeRoute(
    handler,
    makeReq({
      method: "POST",
      params: { id: String(clientId) },
      body: {
        month,
        returnTo: `/due-payments?month=${month}`,
        nextDays: "0",
      },
      session: { user: { id: 1, username: process.env.ADMIN_USERNAME, role: "admin" } },
    }),
  );

  let client = await store.getFullClientById(clientId);
  assert.ok(client.lastContactedAt, "lastContactedAt deve essere valorizzato");
  assert.equal(client.snoozedUntil, null);

  await invokeRoute(
    handler,
    makeReq({
      method: "POST",
      params: { id: String(clientId) },
      body: {
        month,
        returnTo: `/due-payments?month=${month}`,
        nextDays: "3",
      },
      session: { user: { id: 1, username: process.env.ADMIN_USERNAME, role: "admin" } },
    }),
  );
  client = await store.getFullClientById(clientId);
  assert.equal(
    client.snoozedUntil,
    dayjs().add(3, "day").format("YYYY-MM-DD"),
  );

  await invokeRoute(
    handler,
    makeReq({
      method: "POST",
      params: { id: String(clientId) },
      body: {
        month,
        returnTo: `/due-payments?month=${month}`,
        nextDays: "7",
      },
      session: { user: { id: 1, username: process.env.ADMIN_USERNAME, role: "admin" } },
    }),
  );
  client = await store.getFullClientById(clientId);
  assert.equal(
    client.snoozedUntil,
    dayjs().add(7, "day").format("YYYY-MM-DD"),
  );

  const hiddenBoard = await getDuePaymentsBoard({
    month,
    showSnoozed: false,
    showRecent: true,
  });
  const visibleBoard = await getDuePaymentsBoard({
    month,
    showSnoozed: true,
    showRecent: true,
  });
  const hiddenNames = new Set(hiddenBoard.dueRows.map((row) => row.client.fullName));
  const visibleNames = new Set(visibleBoard.dueRows.map((row) => row.client.fullName));

  assert.equal(hiddenNames.has("DP Case 10 Contact Actions"), false);
  assert.equal(visibleNames.has("DP Case 10 Contact Actions"), true);
});

test("azione Segna sospeso salva metadati e rimuove cliente dalla board", async () => {
  const month = dayjs().format("YYYY-MM");
  const previousMonth = dayjs().subtract(1, "month").format("YYYY-MM");
  const clientId = await createClient({
    fullName: "DP Case 09 Suspend Action",
    status: "active",
    trialType: "paid",
  });
  await addPayment(clientId, previousMonth, "cash");

  const handler = findRouteHandler(
    followupsRouter,
    "post",
    "/due-payments/:id/suspend",
  );
  assert.ok(handler, "handler suspend non trovato");

  const reason = "Insoluto cronico non reperibile";
  await invokeRoute(
    handler,
    makeReq({
      method: "POST",
      params: { id: String(clientId) },
      body: {
        month,
        returnTo: `/due-payments?month=${month}`,
        reason,
      },
      session: { user: { id: 1, username: process.env.ADMIN_USERNAME, role: "admin" } },
    }),
  );

  const client = await store.getFullClientById(clientId);
  assert.equal(client.status, "suspended");
  assert.equal(client.trialType, "none");
  assert.equal(client.statusReason, reason);
  assert.ok(client.statusChangedAt, "statusChangedAt deve essere valorizzato");
  assert.equal(Number(client.statusChangedByUserId), 1);
  assert.equal(String(client.statusChangedByUsername), process.env.ADMIN_USERNAME);

  const board = await getDuePaymentsBoard({
    month,
    showSnoozed: true,
    showRecent: true,
  });
  const allNames = new Set(
    [...board.dueRows, ...board.paidMissingReceiptRows].map(
      (row) => row.client.fullName,
    ),
  );
  assert.equal(allNames.has("DP Case 09 Suspend Action"), false);
});

test("permessi e label dashboard/navbar coerenti con Da incassare", async () => {
  const month = dayjs().format("YYYY-MM");
  const getDuePaymentsHandler = findRouteHandler(
    followupsRouter,
    "get",
    "/due-payments",
  );
  assert.ok(getDuePaymentsHandler, "handler GET /due-payments non trovato");

  const adminReq = makeReq({
    method: "GET",
    query: { month },
    originalUrl: `/due-payments?month=${month}`,
    session: { user: { id: 1, username: process.env.ADMIN_USERNAME, role: "admin" } },
  });
  const adminRes = await invokeRoute(getDuePaymentsHandler, adminReq);
  assert.equal(adminRes.rendered.view, "due-payments/index");

  const staffReq = makeReq({
    method: "GET",
    query: { month },
    originalUrl: `/due-payments?month=${month}`,
    session: { user: { id: 2, username: process.env.STAFF_USERNAME, role: "staff" } },
  });
  const staffRes = await invokeRoute(getDuePaymentsHandler, staffReq);
  assert.equal(staffRes.redirectedTo, "/");

  const navPath = path.join(__dirname, "../views/partials/nav.ejs");
  const adminNav = await renderTemplate(navPath, {
    user: { username: process.env.ADMIN_USERNAME, role: "admin" },
    canSeeMoney: true,
    canManageReceiptsPdf: true,
    duePaymentsCount: 3,
    flashSuccess: [],
    flashError: [],
  });
  assert.match(adminNav, /Da incassare/);
  assert.doesNotMatch(adminNav, /Da chiamare/);

  const staffNav = await renderTemplate(navPath, {
    user: { username: process.env.STAFF_USERNAME, role: "staff" },
    canSeeMoney: false,
    canManageReceiptsPdf: false,
    duePaymentsCount: 0,
    flashSuccess: [],
    flashError: [],
  });
  assert.doesNotMatch(staffNav, /Da incassare/);
  assert.doesNotMatch(staffNav, /Da chiamare/);

  const dashboardPath = path.join(__dirname, "../views/dashboard.ejs");
  const dueBoard = await getDuePaymentsBoard({
    month,
    showSnoozed: true,
    showRecent: true,
  });

  const adminDashboard = await renderTemplate(dashboardPath, {
    title: "Dashboard",
    today: dayjs().format("YYYY-MM-DD"),
    activeCount: 1,
    trialCount: 0,
    expiredCount: 0,
    duePaymentsBoard: dueBoard,
    upcomingWithSlots: [],
    expiring: [],
    trialsEndingSoon: [],
    month,
    monthTotal: "0,00",
    byService: [],
    byInstructor: [],
    serviceLabel: (value) => String(value || ""),
    instructorLabel: (value) => String(value || ""),
    canSeeMoney: true,
    prevMonth: dayjs().subtract(1, "month").format("YYYY-MM"),
    prevMonthTotal: "0,00",
    revenueDelta: 0,
    user: { username: process.env.ADMIN_USERNAME, role: "admin" },
    isAdmin: true,
    canManageReceiptsPdf: true,
    duePaymentsCount: Number(dueBoard.counters.dueVisible || 0),
    flashSuccess: [],
    flashError: [],
    originalUrl: "/",
  });
  assert.match(adminDashboard, /Andamento studio/);
  assert.match(adminDashboard, /Prossime lezioni con posti liberi/);
  assert.doesNotMatch(adminDashboard, /Da incassare questo mese/);
  assert.doesNotMatch(adminDashboard, /Da chiamare oggi/);

  const staffDashboard = await renderTemplate(dashboardPath, {
    title: "Dashboard",
    today: dayjs().format("YYYY-MM-DD"),
    activeCount: 1,
    trialCount: 0,
    expiredCount: 0,
    duePaymentsBoard: null,
    upcomingWithSlots: [],
    expiring: [],
    trialsEndingSoon: [],
    month,
    monthTotal: "—",
    byService: [],
    byInstructor: [],
    serviceLabel: (value) => String(value || ""),
    instructorLabel: (value) => String(value || ""),
    canSeeMoney: false,
    prevMonth: dayjs().subtract(1, "month").format("YYYY-MM"),
    prevMonthTotal: "—",
    revenueDelta: 0,
    user: { username: process.env.STAFF_USERNAME, role: "staff" },
    isAdmin: false,
    canManageReceiptsPdf: false,
    duePaymentsCount: 0,
    flashSuccess: [],
    flashError: [],
    originalUrl: "/",
  });
  assert.match(staffDashboard, /Prossime lezioni con posti liberi/);
  assert.doesNotMatch(staffDashboard, /Andamento studio/);
  assert.doesNotMatch(staffDashboard, /Da incassare questo mese/);
  assert.doesNotMatch(staffDashboard, /Da chiamare oggi/);
});
