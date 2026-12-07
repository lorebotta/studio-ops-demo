const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-tests-"));
const dbPath = path.join(tmpDir, "cmc-test.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "session-secret-for-tests";
process.env.ADMIN_USERNAME = "admin_test";
process.env.STAFF_USERNAME = "staff_test";
process.env.ADMIN_PASSWORD = "admin-password-123";
process.env.STAFF_PASSWORD = "staff-password-123";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

for (const mod of ["../src/store", "../src/auth", "../server"]) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");
const { defaultMonthlyEndDate } = require("../src/renewals");

const seeded = {
  primaryClientId: null,
  renewClientId: null,
};
const sessions = {
  admin: null,
  staff: null,
};

let app = null;
let server;
let baseUrl = "";

function getSetCookieValues(headers) {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function mergeCookieJar(currentJar, setCookieValues) {
  const map = new Map();

  if (currentJar) {
    for (const part of String(currentJar).split(/;\s*/)) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      map.set(part.slice(0, idx), part.slice(idx + 1));
    }
  }

  for (const raw of setCookieValues) {
    const first = String(raw || "").split(";")[0];
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    map.set(first.slice(0, idx), first.slice(idx + 1));
  }

  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function makeClient() {
  let cookieJar = "";

  return {
    async request(pathname, opts = {}) {
      const method = opts.method || "GET";
      const redirect = opts.redirect || "manual";
      const headers = new Headers(opts.headers || {});

      if (cookieJar) headers.set("cookie", cookieJar);

      let body;
      if (opts.form && typeof opts.form === "object") {
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries(opts.form)) {
          sp.set(k, String(v == null ? "" : v));
        }
        body = sp.toString();
        headers.set("content-type", "application/x-www-form-urlencoded");
      }

      const response = await fetch(baseUrl + pathname, {
        method,
        headers,
        body,
        redirect,
      });
      cookieJar = mergeCookieJar(cookieJar, getSetCookieValues(response.headers));
      const text = await response.text();
      return { response, text };
    },

    async requestMultipart(pathname, { method = "POST", formData, redirect = "manual" } = {}) {
      const headers = new Headers();
      if (cookieJar) headers.set("cookie", cookieJar);

      const response = await fetch(baseUrl + pathname, {
        method,
        headers,
        body: formData,
        redirect,
      });

      cookieJar = mergeCookieJar(cookieJar, getSetCookieValues(response.headers));
      const text = await response.text();
      return { response, text };
    },
  };
}

async function loginAs(client, username, password) {
  const { response } = await client.request("/login", {
    method: "POST",
    form: { username, password },
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/");
}

async function countPaymentsByToken(token) {
  const result = await store.exec(
    "SELECT COUNT(*) AS cnt FROM payments WHERE idempotencyToken = ?",
    [String(token)],
  );
  const row = result.rows[0] || {};
  return Number(row.cnt || row.CNT || 0);
}

async function countPaymentsByNote(note) {
  const result = await store.exec(
    "SELECT COUNT(*) AS cnt FROM payments WHERE notes = ?",
    [String(note)],
  );
  const row = result.rows[0] || {};
  return Number(row.cnt || row.CNT || 0);
}

async function getPaymentIdsByNote(note) {
  const result = await store.exec(
    "SELECT id FROM payments WHERE notes = ? ORDER BY id ASC",
    [String(note)],
  );
  return (result.rows || [])
    .map((row) => Number(row.id))
    .filter((id) => Number.isFinite(id) && id > 0);
}

async function countIssuedReceiptsByPaymentIds(paymentIds) {
  const ids = Array.from(
    new Set(
      (Array.isArray(paymentIds) ? paymentIds : [paymentIds])
        .map((v) => Number(v))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  );
  if (!ids.length) return 0;

  const placeholders = ids.map(() => "?").join(", ");
  const result = await store.exec(
    `SELECT COUNT(*) AS cnt FROM receipts WHERE payment_id IN (${placeholders})`,
    ids,
  );
  const row = result.rows[0] || {};
  return Number(row.cnt || row.CNT || 0);
}

async function countClientRenewals(clientId) {
  const result = await store.exec(
    "SELECT COUNT(*) AS cnt FROM client_renewals WHERE clientId = ?",
    [Number(clientId)],
  );
  const row = result.rows[0] || {};
  return Number(row.cnt || row.CNT || 0);
}

async function withRenewalsV2Enabled(run) {
  const prev = process.env.RENEWALS_V2_ENABLED;
  process.env.RENEWALS_V2_ENABLED = "1";
  try {
    return await run();
  } finally {
    if (prev === undefined) delete process.env.RENEWALS_V2_ENABLED;
    else process.env.RENEWALS_V2_ENABLED = prev;
  }
}

function parseClientServiceTotal(text, key) {
  const re = new RegExp(
    `data-client-service-total="${key}"[^>]*>\\s*(?:&euro;|€)\\s*([0-9]+(?:[.,][0-9]{2})?)`,
    "i",
  );
  const match = String(text || "").match(re);
  if (!match) return null;
  return Number(String(match[1]).replace(",", "."));
}

function parseClientDetailField(text, key) {
  const re = new RegExp(
    `data-client-derived-${key}[^>]*>\\s*([^<\\n]+)\\s*<`,
    "i",
  );
  const match = String(text || "").match(re);
  return match ? String(match[1] || "").trim() : null;
}

function parseClientListRowAttr(text, clientId, attr) {
  const re = new RegExp(
    `data-client-id="${Number(clientId)}"[\\s\\S]*?data-${attr}="([^"]*)"`,
    "i",
  );
  const match = String(text || "").match(re);
  return match ? String(match[1] || "").trim() : null;
}

function phoneFromMarker(prefix, marker, offset = 0) {
  const base = Number.parseInt(String(marker || "0"), 16) || 0;
  const n = (base + Number(offset || 0)) % 1000000;
  return `${prefix}${String(n).padStart(6, "0")}`;
}

async function seedClients() {
  const now = new Date().toISOString();
  for (let i = 0; i < 120; i++) {
    const id = await store.insertClient({
      fullName: `PagTest Cliente ${String(i + 1).padStart(3, "0")}`,
      phone: `333100${String(i + 1).padStart(4, "0")}`,
      email: `pagtest${i + 1}@example.test`,
      status: "active",
      trialType: "none",
      service: i % 2 === 0 ? "matwork" : "reformer",
      instructor: i % 3 === 0 ? "livia" : "aurora",
      planKind: "monthly",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
      packageTotal: 0,
      packageRemaining: 0,
      weeklyFrequency: 1,
      notes: "",
      lastContactedAt: null,
      snoozedUntil: null,
      nextFollowupDate: "",
      uploadToken: null,
      createdAt: now,
      updatedAt: now,
    });

    if (i === 0) seeded.primaryClientId = id;
    if (i === 1) seeded.renewClientId = id;
  }
}

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();
  await seedClients();

  if (!app) app = require("../server");
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  sessions.admin = makeClient();
  await loginAs(
    sessions.admin,
    process.env.ADMIN_USERNAME,
    process.env.ADMIN_PASSWORD,
  );

  sessions.staff = makeClient();
  await loginAs(
    sessions.staff,
    process.env.STAFF_USERNAME,
    process.env.STAFF_PASSWORD,
  );
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  try {
    store.closeDb();
    removeTestDirectory(tmpDir);
  } catch (_) {}
});

test("staff non puo accedere alla creazione pagamenti", async () => {
  const { response } = await sessions.staff.request("/payments/new");
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/");
});

test("pagamento con input non valido non crea record", async () => {
  const token = `tok-invalid-${crypto.randomUUID()}`;
  const { response, text } = await sessions.admin.request("/payments", {
    method: "POST",
    form: {
      clientId: seeded.primaryClientId,
      date: "2026-02-10",
      amount: "1001,00",
      method: "cash",
      service: "matwork",
      instructor: "aurora",
      notes: "invalid amount",
      _idempotencyToken: token,
      customAmount: "1",
      priceItemKey: "",
    },
  });

  assert.equal(response.status, 200);
  assert.match(text, /Importo troppo elevato/i);
  assert.equal(await countPaymentsByToken(token), 0);
});

test("pagamento idempotente su retry sequenziale", async () => {
  const token = `tok-seq-${crypto.randomUUID()}`;
  const form = {
    clientId: seeded.primaryClientId,
    date: "2026-02-10",
    amount: "15,00",
    method: "cash",
    service: "matwork",
    instructor: "aurora",
    notes: "sequential retry",
    _idempotencyToken: token,
    customAmount: "0",
    priceItemKey: "lez_matwork",
  };

  const first = await sessions.admin.request("/payments", {
    method: "POST",
    form,
  });
  const second = await sessions.admin.request("/payments", {
    method: "POST",
    form,
  });

  assert.equal(first.response.status, 302);
  assert.equal(second.response.status, 302);
  assert.equal(await countPaymentsByToken(token), 1);
});

test("pagamento idempotente con submit concorrenti", async () => {
  const token = `tok-concurrent-${crypto.randomUUID()}`;
  const form = {
    clientId: seeded.primaryClientId,
    date: "2026-02-11",
    amount: "35,00",
    method: "card",
    service: "reformer",
    instructor: "livia",
    notes: "parallel submit",
    _idempotencyToken: token,
    customAmount: "1",
    priceItemKey: "",
  };

  const responses = await Promise.all(
    Array.from({ length: 6 }, () =>
      sessions.admin.request("/payments", { method: "POST", form }),
    ),
  );

  const statuses = responses.map((r) => r.response.status);
  assert(statuses.some((s) => s === 302));
  assert.equal(await countPaymentsByToken(token), 1);
});

test("token riusato con payload diverso viene respinto", async () => {
  const token = `tok-conflict-${crypto.randomUUID()}`;

  const first = await sessions.admin.request("/payments", {
    method: "POST",
    form: {
      clientId: seeded.primaryClientId,
      date: "2026-02-12",
      amount: "20,00",
      method: "cash",
      service: "matwork",
      instructor: "aurora",
      notes: "conflict first",
      _idempotencyToken: token,
      customAmount: "1",
      priceItemKey: "",
    },
  });
  assert.equal(first.response.status, 302);

  const second = await sessions.admin.request("/payments", {
    method: "POST",
    form: {
      clientId: seeded.primaryClientId,
      date: "2026-02-12",
      amount: "21,00",
      method: "cash",
      service: "matwork",
      instructor: "aurora",
      notes: "conflict second",
      _idempotencyToken: token,
      customAmount: "1",
      priceItemKey: "",
    },
  });

  assert.equal(second.response.status, 200);
  assert.match(second.text, /dati diversi/i);
  assert.equal(await countPaymentsByToken(token), 1);
});

test("import pagamenti CSV crea righe valide e sostituisce quelle duplicate", async () => {
  const uniqueNote = `import-test-${crypto.randomUUID()}`;
  const csv = [
    "clientId,date,amount,method,service,instructor,priceItemKey,priceItemLabel,notes",
    `${seeded.primaryClientId},2026-02-14,35,cash,matwork,aurora,custom,Import test,${uniqueNote}`,
    `${seeded.primaryClientId},2026-02-14,35,cash,matwork,aurora,custom,Import test,${uniqueNote}`,
    `999999,2026-02-14,20,card,reformer,livia,custom,Import test,bad-client-${uniqueNote}`,
  ].join("\n");

  const formData = new FormData();
  formData.append("month", "2026-02");
  formData.append(
    "file",
    new Blob([csv], { type: "text/csv" }),
    "payments-import-test.csv",
  );

  const { response } = await sessions.admin.requestMultipart("/payments/import", {
    method: "POST",
    formData,
  });

  assert.equal(response.status, 302);

  const location = String(response.headers.get("location") || "");
  assert.match(location, /\/payments\?/);

  const parsed = new URL(location, "http://localhost");
  assert.equal(parsed.searchParams.get("created"), "1");
  assert.equal(parsed.searchParams.get("updated"), "1");
  assert.equal(parsed.searchParams.get("skipped"), "0");
  assert.equal(parsed.searchParams.get("errors"), "1");
  assert.match(parsed.searchParams.get("err1") || "", /cliente non trovato/i);

  assert.equal(await countPaymentsByNote(uniqueNote), 1);
});

test("bulk delete pagamenti elimina piu record selezionati", async () => {
  const noteA = `bulk-delete-a-${crypto.randomUUID()}`;
  const noteB = `bulk-delete-b-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  await store.insertPayment({
    clientId: seeded.primaryClientId,
    date: "2026-02-15",
    amountCents: 2200,
    method: "cash",
    service: "matwork",
    instructor: "aurora",
    notes: noteA,
    idempotencyToken: `bulk-a-${crypto.randomUUID()}`,
    priceItemKey: "custom",
    priceItemLabel: "Bulk test A",
    createdAt: now,
  });

  await store.insertPayment({
    clientId: seeded.primaryClientId,
    date: "2026-02-16",
    amountCents: 3300,
    method: "card",
    service: "matwork",
    instructor: "aurora",
    notes: noteB,
    idempotencyToken: `bulk-b-${crypto.randomUUID()}`,
    priceItemKey: "custom",
    priceItemLabel: "Bulk test B",
    createdAt: now,
  });

  const ids = [
    ...(await getPaymentIdsByNote(noteA)),
    ...(await getPaymentIdsByNote(noteB)),
  ];
  assert.equal(ids.length, 2);

  const { response } = await sessions.admin.request("/payments/bulk", {
    method: "POST",
    form: {
      month: "2026-02",
      returnTo: "/payments?month=2026-02",
      bulkAction: "delete",
      paymentIds: ids.join(","),
    },
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/payments?month=2026-02");
  assert.equal(await countPaymentsByNote(noteA), 0);
  assert.equal(await countPaymentsByNote(noteB), 0);
});

test("bulk create quietanze crea quelle mancanti e non duplica le esistenti", async () => {
  const noteA = `bulk-receipt-a-${crypto.randomUUID()}`;
  const noteB = `bulk-receipt-b-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  await store.insertPayment({
    clientId: seeded.primaryClientId,
    date: "2026-02-20",
    amountCents: 4500,
    method: "cash",
    service: "matwork",
    instructor: "aurora",
    notes: noteA,
    idempotencyToken: `bulk-receipt-a-${crypto.randomUUID()}`,
    priceItemKey: "custom",
    priceItemLabel: "Bulk receipt A",
    createdAt: now,
  });

  await store.insertPayment({
    clientId: seeded.primaryClientId,
    date: "2026-02-21",
    amountCents: 5600,
    method: "card",
    service: "matwork",
    instructor: "aurora",
    notes: noteB,
    idempotencyToken: `bulk-receipt-b-${crypto.randomUUID()}`,
    priceItemKey: "custom",
    priceItemLabel: "Bulk receipt B",
    createdAt: now,
  });

  const ids = [
    ...(await getPaymentIdsByNote(noteA)),
    ...(await getPaymentIdsByNote(noteB)),
  ];
  assert.equal(ids.length, 2);

  await store.createReceiptForPayment(ids[0], {}, { username: "seed-test" });
  assert.equal(await countIssuedReceiptsByPaymentIds(ids), 1);

  const firstRun = await sessions.admin.request("/payments/bulk", {
    method: "POST",
    form: {
      month: "2026-02",
      returnTo: "/payments?month=2026-02",
      bulkAction: "create_receipts",
      paymentIds: ids.join(","),
    },
  });

  assert.equal(firstRun.response.status, 302);
  assert.equal(firstRun.response.headers.get("location"), "/payments?month=2026-02");
  assert.equal(await countIssuedReceiptsByPaymentIds(ids), 2);

  const secondRun = await sessions.admin.request("/payments/bulk", {
    method: "POST",
    form: {
      month: "2026-02",
      returnTo: "/payments?month=2026-02",
      bulkAction: "create_receipts",
      paymentIds: ids.join(","),
    },
  });

  assert.equal(secondRun.response.status, 302);
  assert.equal(await countIssuedReceiptsByPaymentIds(ids), 2);
});

test("scheda cliente separa counseling/pilates e aggiorna split combo", async () => {
  const marker = crypto.randomUUID().slice(0, 8);
  const now = new Date().toISOString();
  const createNote = `combo-client-${marker}`;
  const updateNote = `combo-client-updated-${marker}`;

  const clientId = await store.insertClient({
    fullName: `Combo Client ${marker}`,
    phone: phoneFromMarker("3384", marker, 77),
    email: `combo-client-${marker}@example.test`,
    status: "active",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "combo split test",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const createdPayment = await sessions.admin.request("/payments", {
    method: "POST",
    form: {
      clientId,
      date: "2026-06-10",
      amount: "",
      method: "card",
      service: "matwork",
      instructor: "aurora",
      notes: createNote,
      _idempotencyToken: `tok-combo-create-${crypto.randomUUID()}`,
      customAmount: "0",
      priceItemKey: "combo_1m_1r",
    },
  });
  assert.equal(createdPayment.response.status, 302);

  const ids = await getPaymentIdsByNote(createNote);
  assert.equal(ids.length, 1);
  const paymentId = ids[0];

  const firstClientPage = await sessions.admin.request(`/clients/${clientId}`);
  assert.equal(firstClientPage.response.status, 200);
  assert.match(firstClientPage.text, />Counseling</i);
  assert.match(firstClientPage.text, />Pilates</i);
  assert.equal(parseClientServiceTotal(firstClientPage.text, "counseling"), 0);
  assert.equal(parseClientServiceTotal(firstClientPage.text, "pilates"), 160);
  assert.equal(parseClientServiceTotal(firstClientPage.text, "matwork"), 44.44);
  assert.equal(parseClientServiceTotal(firstClientPage.text, "reformer"), 115.56);
  assert.equal(
    parseClientDetailField(firstClientPage.text, "service-text"),
    "Pilates (Combo)",
  );
  assert.equal(
    parseClientDetailField(firstClientPage.text, "pilates-subtype"),
    "Combo",
  );
  assert.equal(
    parseClientDetailField(firstClientPage.text, "frequency"),
    "2 volte a settimana",
  );

  const firstListPage = await sessions.admin.request(
    `/clients?q=${encodeURIComponent(marker)}&status=all&service=all&sort=name_asc`,
  );
  assert.equal(firstListPage.response.status, 200);
  assert.equal(
    parseClientListRowAttr(firstListPage.text, clientId, "derived-service"),
    "Pilates (Combo)",
  );
  assert.equal(
    parseClientListRowAttr(firstListPage.text, clientId, "derived-frequency"),
    "2 volte a settimana",
  );
  assert.equal(
    parseClientListRowAttr(firstListPage.text, clientId, "derived-pilates-subtype"),
    "Combo",
  );
  assert.match(firstListPage.text, /option value="combo"/i);

  const comboOnlyListPage = await sessions.admin.request(
    `/clients?q=${encodeURIComponent(marker)}&status=all&service=combo&sort=name_asc`,
  );
  assert.equal(comboOnlyListPage.response.status, 200);
  assert.equal(
    parseClientListRowAttr(comboOnlyListPage.text, clientId, "derived-service"),
    "Pilates (Combo)",
  );

  const matworkOnlyListPage = await sessions.admin.request(
    `/clients?q=${encodeURIComponent(marker)}&status=all&service=matwork&sort=name_asc`,
  );
  assert.equal(matworkOnlyListPage.response.status, 200);
  assert.equal(
    parseClientListRowAttr(matworkOnlyListPage.text, clientId, "derived-service"),
    null,
  );

  const updatedPayment = await sessions.admin.request(`/payments/${paymentId}`, {
    method: "PUT",
    form: {
      clientId,
      date: "2026-06-10",
      amount: "",
      method: "card",
      service: "matwork",
      instructor: "aurora",
      notes: updateNote,
      customAmount: "0",
      priceItemKey: "combo_2m_1r",
    },
  });
  assert.equal(updatedPayment.response.status, 302);

  const secondClientPage = await sessions.admin.request(`/clients/${clientId}`);
  assert.equal(secondClientPage.response.status, 200);
  assert.equal(parseClientServiceTotal(secondClientPage.text, "counseling"), 0);
  assert.equal(parseClientServiceTotal(secondClientPage.text, "pilates"), 180);
  assert.equal(parseClientServiceTotal(secondClientPage.text, "matwork"), 63);
  assert.equal(parseClientServiceTotal(secondClientPage.text, "reformer"), 117);
  assert.equal(
    parseClientDetailField(secondClientPage.text, "service-text"),
    "Pilates (Combo)",
  );
  assert.equal(
    parseClientDetailField(secondClientPage.text, "pilates-subtype"),
    "Combo",
  );
  assert.equal(
    parseClientDetailField(secondClientPage.text, "frequency"),
    "3 volte a settimana",
  );

  const secondListPage = await sessions.admin.request(
    `/clients?q=${encodeURIComponent(marker)}&status=all&service=all&sort=name_asc`,
  );
  assert.equal(secondListPage.response.status, 200);
  assert.equal(
    parseClientListRowAttr(secondListPage.text, clientId, "derived-service"),
    "Pilates (Combo)",
  );
  assert.equal(
    parseClientListRowAttr(secondListPage.text, clientId, "derived-frequency"),
    "3 volte a settimana",
  );

  const deletedPayment = await sessions.admin.request(
    `/payments/${paymentId}?month=2026-06&sort=date_desc`,
    { method: "DELETE" },
  );
  assert.equal(deletedPayment.response.status, 302);

  const thirdClientPage = await sessions.admin.request(`/clients/${clientId}`);
  assert.equal(thirdClientPage.response.status, 200);
  assert.equal(parseClientServiceTotal(thirdClientPage.text, "counseling"), 0);
  assert.equal(parseClientServiceTotal(thirdClientPage.text, "pilates"), 0);
  assert.equal(parseClientServiceTotal(thirdClientPage.text, "matwork"), 0);
  assert.equal(parseClientServiceTotal(thirdClientPage.text, "reformer"), 0);
});

test("cliente con pagamento Matwork 2x mostra servizio e frequenza coerenti", async () => {
  const marker = crypto.randomUUID().slice(0, 8);
  const now = new Date().toISOString();
  const clientName = `Matwork2-${marker}`;

  const clientId = await store.insertClient({
    fullName: clientName,
    phone: phoneFromMarker("3391", marker, 99),
    email: `${clientName.toLowerCase()}@example.test`,
    status: "active",
    trialType: "none",
    service: "reformer",
    instructor: "livia",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "matwork frequency test",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const createdPayment = await sessions.admin.request("/payments", {
    method: "POST",
    form: {
      clientId,
      date: "2026-07-10",
      amount: "",
      method: "cash",
      service: "matwork",
      instructor: "aurora",
      notes: `matwork-2x-${marker}`,
      _idempotencyToken: `tok-matwork2-${crypto.randomUUID()}`,
      customAmount: "0",
      priceItemKey: "abb_matwork_2",
    },
  });
  assert.equal(createdPayment.response.status, 302);

  const updatedClient = await store.getFullClientById(clientId);
  assert(updatedClient);
  assert.equal(updatedClient.service, "matwork");
  assert.equal(updatedClient.weeklyFrequency, 2);

  const detailPage = await sessions.admin.request(`/clients/${clientId}`);
  assert.equal(detailPage.response.status, 200);
  assert.equal(
    parseClientDetailField(detailPage.text, "service-text"),
    "Pilates (Matwork)",
  );
  assert.equal(
    parseClientDetailField(detailPage.text, "pilates-subtype"),
    "Matwork",
  );
  assert.equal(
    parseClientDetailField(detailPage.text, "frequency"),
    "2 volte a settimana",
  );

  const listPage = await sessions.admin.request(
    `/clients?q=${encodeURIComponent(marker)}&status=all&service=all&sort=name_asc`,
  );
  assert.equal(listPage.response.status, 200);
  assert.equal(
    parseClientListRowAttr(listPage.text, clientId, "derived-service"),
    "Pilates (Matwork)",
  );
  assert.equal(
    parseClientListRowAttr(listPage.text, clientId, "derived-frequency"),
    "2 volte a settimana",
  );
  assert.equal(
    parseClientListRowAttr(listPage.text, clientId, "derived-pilates-subtype"),
    "Matwork",
  );
});

test("export pagamenti CSV resta disponibile dopo l'import", async () => {
  const { response, text } = await sessions.admin.request("/exports/payments.csv");
  assert.equal(response.status, 200);
  assert.match(String(response.headers.get("content-type") || ""), /text\/csv/i);
  assert.match(text, /Report;Ricavi - Pagamenti/i);
  assert.match(text, /Data pagamento;Cliente;Servizio;Insegnante;Voce listino;Metodo pagamento;Importo \(EUR\)/i);
  assert.match(text, /TOTALE INCASSI/i);
});

test("clients list usa paginazione server-side", async () => {
  const { response, text } = await sessions.admin.request(
    "/clients?q=pagtest&page=2&status=all&service=all&sort=name_asc",
  );
  assert.equal(response.status, 200);

  const rows = (text.match(/\bdata-bulk-row(?=[\s>])/gi) || []).length;
  assert(rows > 0);
  assert(rows <= 50);
  assert.match(text, /Pagina <strong>2<\/strong> di <strong>\d+<\/strong>/);
});

test("clients list supporta ordinamento per servizio e prezzo", async () => {
  const marker = crypto.randomUUID().slice(0, 8);
  const nameA = `SortClientA-${marker}`;
  const nameB = `SortClientB-${marker}`;
  const now = new Date().toISOString();

  const clientA = await store.insertClient({
    fullName: nameA,
    phone: phoneFromMarker("3347", marker, 11),
    email: `${nameA.toLowerCase()}@example.test`,
    status: "active",
    trialType: "none",
    service: "reformer",
    instructor: "livia",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "sort service/price test",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const clientB = await store.insertClient({
    fullName: nameB,
    phone: phoneFromMarker("3358", marker, 22),
    email: `${nameB.toLowerCase()}@example.test`,
    status: "active",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "sort service/price test",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  await store.insertPayment({
    clientId: clientA,
    date: "2026-04-10",
    amountCents: 1200,
    method: "cash",
    service: "reformer",
    instructor: "livia",
    notes: `sort-price-low-${marker}`,
    priceItemKey: "custom",
    priceItemLabel: "Sort low",
    createdAt: now,
  });

  await store.insertPayment({
    clientId: clientB,
    date: "2026-04-10",
    amountCents: 4900,
    method: "card",
    service: "matwork",
    instructor: "aurora",
    notes: `sort-price-high-${marker}`,
    priceItemKey: "custom",
    priceItemLabel: "Sort high",
    createdAt: now,
  });

  const q = encodeURIComponent(marker);
  const byService = await sessions.admin.request(
    `/clients?q=${q}&status=all&service=all&sort=service_asc`,
  );
  assert.equal(byService.response.status, 200);
  const serviceIdxA = byService.text.indexOf(nameA);
  const serviceIdxB = byService.text.indexOf(nameB);
  assert(serviceIdxA >= 0);
  assert(serviceIdxB >= 0);
  assert(serviceIdxB < serviceIdxA);

  const byPrice = await sessions.admin.request(
    `/clients?q=${q}&status=all&service=all&sort=price_desc`,
  );
  assert.equal(byPrice.response.status, 200);
  const priceIdxA = byPrice.text.indexOf(nameA);
  const priceIdxB = byPrice.text.indexOf(nameB);
  assert(priceIdxA >= 0);
  assert(priceIdxB >= 0);
  assert(priceIdxB < priceIdxA);
});

test("clients bulk update scadenza aggiorna solo i clienti compatibili con la nuova data", async () => {
  const marker = crypto.randomUUID().slice(0, 8);
  const now = new Date().toISOString();

  const updatableClientId = await store.insertClient({
    fullName: `Bulk EndDate OK ${marker}`,
    phone: phoneFromMarker("3401", marker, 21),
    email: `bulk-enddate-ok-${marker}@example.test`,
    status: "active",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-03-01",
    endDate: "2026-03-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const blockedClientId = await store.insertClient({
    fullName: `Bulk EndDate Blocked ${marker}`,
    phone: phoneFromMarker("3402", marker, 22),
    email: `bulk-enddate-blocked-${marker}@example.test`,
    status: "active",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-07-01",
    endDate: "2026-07-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const bulkResponse = await sessions.admin.request("/clients/bulk", {
    method: "POST",
    form: {
      returnTo: "/clients",
      clientIds: `${updatableClientId},${blockedClientId}`,
      bulkAction: "set_end_date",
      bulkEndDate: "2026-05-15",
    },
  });

  assert.equal(bulkResponse.response.status, 302);
  assert.equal(bulkResponse.response.headers.get("location"), "/clients");

  const updatedClient = await store.getFullClientById(updatableClientId);
  const blockedClient = await store.getFullClientById(blockedClientId);
  assert(updatedClient);
  assert(blockedClient);
  assert.equal(updatedClient.endDate, "2026-05-15");
  assert.equal(blockedClient.endDate, "2026-07-31");
});

test("payments list supporta ordinamento per cliente, prezzo e servizio", async () => {
  const marker = crypto.randomUUID().slice(0, 8);
  const nameA = `SortPayA-${marker}`;
  const nameZ = `SortPayZ-${marker}`;
  const now = new Date().toISOString();
  const month = "2026-11";

  const clientA = await store.insertClient({
    fullName: nameA,
    phone: phoneFromMarker("3361", marker, 33),
    email: `${nameA.toLowerCase()}@example.test`,
    status: "active",
    trialType: "none",
    service: "counseling",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "sort payments test A",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const clientZ = await store.insertClient({
    fullName: nameZ,
    phone: phoneFromMarker("3372", marker, 44),
    email: `${nameZ.toLowerCase()}@example.test`,
    status: "active",
    trialType: "none",
    service: "reformer",
    instructor: "livia",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "sort payments test Z",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  await store.insertPayment({
    clientId: clientA,
    date: `${month}-10`,
    amountCents: 1400,
    method: "transfer",
    service: "counseling",
    instructor: "aurora",
    notes: `sort-pay-a-${marker}`,
    priceItemKey: "custom",
    priceItemLabel: "Sort pay A",
    createdAt: now,
  });

  await store.insertPayment({
    clientId: clientZ,
    date: `${month}-11`,
    amountCents: 7600,
    method: "cash",
    service: "reformer",
    instructor: "livia",
    notes: `sort-pay-z-${marker}`,
    priceItemKey: "custom",
    priceItemLabel: "Sort pay Z",
    createdAt: now,
  });

  const byClient = await sessions.admin.request(
    `/payments?month=${month}&sort=client_asc`,
  );
  assert.equal(byClient.response.status, 200);
  const clientIdxA = byClient.text.indexOf(nameA);
  const clientIdxZ = byClient.text.indexOf(nameZ);
  assert(clientIdxA >= 0);
  assert(clientIdxZ >= 0);
  assert(clientIdxA < clientIdxZ);

  const byAmount = await sessions.admin.request(
    `/payments?month=${month}&sort=amount_desc`,
  );
  assert.equal(byAmount.response.status, 200);
  const amountIdxA = byAmount.text.indexOf(nameA);
  const amountIdxZ = byAmount.text.indexOf(nameZ);
  assert(amountIdxA >= 0);
  assert(amountIdxZ >= 0);
  assert(amountIdxZ < amountIdxA);

  const byService = await sessions.admin.request(
    `/payments?month=${month}&sort=service_asc`,
  );
  assert.equal(byService.response.status, 200);
  const serviceIdxA = byService.text.indexOf(nameA);
  const serviceIdxZ = byService.text.indexOf(nameZ);
  assert(serviceIdxA >= 0);
  assert(serviceIdxZ >= 0);
  assert(serviceIdxA < serviceIdxZ);
});

test("payments list filtra per metodo di pagamento", async () => {
  const marker = crypto.randomUUID().slice(0, 8);
  const now = new Date().toISOString();
  const month = "2026-12";
  const transferName = `FilterTransfer-${marker}`;
  const cashName = `FilterCash-${marker}`;

  const transferClientId = await store.insertClient({
    fullName: transferName,
    phone: phoneFromMarker("3385", marker, 18),
    email: `filter-transfer-${marker}@example.test`,
    status: "active",
    trialType: "none",
    service: "matwork",
    instructor: "aurora",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "payment method filter transfer",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const cashClientId = await store.insertClient({
    fullName: cashName,
    phone: phoneFromMarker("3386", marker, 19),
    email: `filter-cash-${marker}@example.test`,
    status: "active",
    trialType: "none",
    service: "reformer",
    instructor: "livia",
    planKind: "monthly",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    packageTotal: 0,
    packageRemaining: 0,
    weeklyFrequency: 1,
    notes: "payment method filter cash",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: now,
    updatedAt: now,
  });

  const transferPaymentId = await store.insertPayment({
    clientId: transferClientId,
    date: `${month}-12`,
    amountCents: 2500,
    method: "transfer",
    service: "matwork",
    instructor: "aurora",
    notes: `method-filter-transfer-${marker}`,
    priceItemKey: "custom",
    priceItemLabel: "Transfer filter",
    createdAt: now,
  });

  await store.insertPayment({
    clientId: cashClientId,
    date: `${month}-13`,
    amountCents: 1800,
    method: "cash",
    service: "reformer",
    instructor: "livia",
    notes: `method-filter-cash-${marker}`,
    priceItemKey: "custom",
    priceItemLabel: "Cash filter",
    createdAt: now,
  });

  const filtered = await sessions.admin.request(
    `/payments?month=${month}&method=transfer`,
  );

  assert.equal(filtered.response.status, 200);
  assert.match(filtered.text, /Totale metodo Bonifico:/);
  assert.match(filtered.text, /option value="transfer" selected/);
  assert.match(
    filtered.text,
    new RegExp(
      `/payments/${transferPaymentId}\\?_method=DELETE&month=${month}&sort=date_desc&amp;method=transfer&page=1`,
    ),
  );
  assert.match(filtered.text, new RegExp(transferName));
  assert.doesNotMatch(filtered.text, new RegExp(cashName));
});

test("rinnovo cliente aggiorna stato e data fine", async () => {
  const targetDate = "2027-01-31";
  const { response } = await sessions.admin.request(
    `/clients/${seeded.renewClientId}/renew`,
    {
      method: "POST",
      form: {
        endDate: targetDate,
        status: "active",
      },
    },
  );

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), `/clients/${seeded.renewClientId}`);

  const updated = await store.getFullClientById(seeded.renewClientId);
  assert(updated);
  assert.equal(updated.status, "active");
  assert.equal(updated.endDate, targetDate);
});

test("POST /clients/:id/renew shortcut 1 mese aggiorna endDate anche con renewals V2 disabilitato", async () => {
  const prev = process.env.RENEWALS_V2_ENABLED;
  delete process.env.RENEWALS_V2_ENABLED;
  try {
    const marker = crypto.randomUUID().slice(0, 8);
    const now = new Date().toISOString();
    const clientId = await store.insertClient({
      fullName: `Legacy Renew ${marker}`,
      phone: phoneFromMarker("3419", marker, 19),
      email: `legacy-renew-${marker}@example.test`,
      status: "expired",
      trialType: "none",
      service: "matwork",
      instructor: "aurora",
      planKind: "monthly",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      packageTotal: 0,
      packageRemaining: 0,
      weeklyFrequency: 1,
      notes: "",
      lastContactedAt: null,
      snoozedUntil: null,
      nextFollowupDate: "",
      uploadToken: null,
      createdAt: now,
      updatedAt: now,
    });

    const expectedEndDate = defaultMonthlyEndDate(
      new Date().toISOString().slice(0, 10),
    );

    const renewResp = await sessions.admin.request(`/clients/${clientId}/renew`, {
      method: "POST",
      form: {
        renewalMode: "one_month",
      },
    });

    assert.equal(renewResp.response.status, 302);

    const updatedClient = await store.getFullClientById(clientId);
    assert(updatedClient);
    assert.equal(updatedClient.status, "active");
    assert.equal(updatedClient.trialType, "none");
    assert.equal(updatedClient.endDate, expectedEndDate);
  } finally {
    if (prev === undefined) delete process.env.RENEWALS_V2_ENABLED;
    else process.env.RENEWALS_V2_ENABLED = prev;
  }
});

test("POST /payments con voce rinnovabile aggiorna endDate e crea storico rinnovi", async () => {
  await withRenewalsV2Enabled(async () => {
    const marker = crypto.randomUUID().slice(0, 8);
    const now = new Date().toISOString();
    const clientId = await store.insertClient({
      fullName: `Renew Pay ${marker}`,
      phone: phoneFromMarker("3411", marker, 10),
      email: `renew-pay-${marker}@example.test`,
      status: "active",
      trialType: "none",
      service: "matwork",
      instructor: "aurora",
      planKind: "monthly",
      startDate: "2026-03-01",
      endDate: "2026-03-31",
      packageTotal: 0,
      packageRemaining: 0,
      weeklyFrequency: 1,
      notes: "",
      lastContactedAt: null,
      snoozedUntil: null,
      nextFollowupDate: "",
      uploadToken: null,
      createdAt: now,
      updatedAt: now,
    });

    const createdPayment = await sessions.admin.request("/payments", {
      method: "POST",
      form: {
        clientId,
        date: "2026-03-20",
        amount: "",
        method: "cash",
        service: "matwork",
        instructor: "aurora",
        notes: `renewable-${marker}`,
        _idempotencyToken: `tok-renew-pay-${crypto.randomUUID()}`,
        customAmount: "0",
        priceItemKey: "abb_matwork_1",
        applyRenewal: "1",
      },
    });

    assert.equal(createdPayment.response.status, 302);

    const updatedClient = await store.getFullClientById(clientId);
    assert(updatedClient);
    assert.equal(updatedClient.status, "active");
    assert.equal(updatedClient.trialType, "none");
    assert.equal(updatedClient.endDate, "2026-04-30");
    assert.equal(await countClientRenewals(clientId), 1);
  });
});

test("POST /payments con voce non rinnovabile non modifica la scadenza", async () => {
  await withRenewalsV2Enabled(async () => {
    const marker = crypto.randomUUID().slice(0, 8);
    const now = new Date().toISOString();
    const clientId = await store.insertClient({
      fullName: `No Renew ${marker}`,
      phone: phoneFromMarker("3412", marker, 11),
      email: `no-renew-${marker}@example.test`,
      status: "active",
      trialType: "none",
      service: "matwork",
      instructor: "aurora",
      planKind: "monthly",
      startDate: "2026-03-01",
      endDate: "2026-03-31",
      packageTotal: 0,
      packageRemaining: 0,
      weeklyFrequency: 1,
      notes: "",
      lastContactedAt: null,
      snoozedUntil: null,
      nextFollowupDate: "",
      uploadToken: null,
      createdAt: now,
      updatedAt: now,
    });

    const createdPayment = await sessions.admin.request("/payments", {
      method: "POST",
      form: {
        clientId,
        date: "2026-03-20",
        amount: "",
        method: "cash",
        service: "matwork",
        instructor: "aurora",
        notes: `no-renew-${marker}`,
        _idempotencyToken: `tok-no-renew-${crypto.randomUUID()}`,
        customAmount: "0",
        priceItemKey: "lez_matwork",
        applyRenewal: "1",
      },
    });

    assert.equal(createdPayment.response.status, 302);
    const updatedClient = await store.getFullClientById(clientId);
    assert(updatedClient);
    assert.equal(updatedClient.endDate, "2026-03-31");
    assert.equal(await countClientRenewals(clientId), 0);
  });
});

test("POST /clients/:id/renew shortcut 1 mese supporta gapPolicy su cliente scaduto", async () => {
  await withRenewalsV2Enabled(async () => {
    const marker = crypto.randomUUID().slice(0, 8);
    const now = new Date().toISOString();
    const clientId = await store.insertClient({
      fullName: `Manual Renew ${marker}`,
      phone: phoneFromMarker("3413", marker, 12),
      email: `manual-renew-${marker}@example.test`,
      status: "expired",
      trialType: "none",
      service: "matwork",
      instructor: "aurora",
      planKind: "monthly",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      packageTotal: 0,
      packageRemaining: 0,
      weeklyFrequency: 1,
      notes: "",
      lastContactedAt: null,
      snoozedUntil: null,
      nextFollowupDate: "",
      uploadToken: null,
      createdAt: now,
      updatedAt: now,
    });

    const renewResp = await sessions.admin.request(`/clients/${clientId}/renew`, {
      method: "POST",
      form: {
        renewalMode: "one_month",
        gapPolicy: "from_previous_end",
      },
    });
    assert.equal(renewResp.response.status, 302);

    const updatedClient = await store.getFullClientById(clientId);
    assert(updatedClient);
    assert.equal(updatedClient.status, "active");
    assert.equal(updatedClient.endDate, "2026-02-28");
    assert.equal(await countClientRenewals(clientId), 1);

    const detailPage = await sessions.admin.request(`/clients/${clientId}`);
    assert.equal(detailPage.response.status, 200);
    assert.match(detailPage.text, /Storico rinnovi/i);
  });
});

test("import preview/commit gestisce righe miste e gapPolicy su scaduti", async () => {
  await withRenewalsV2Enabled(async () => {
    const marker = crypto.randomUUID().slice(0, 8);
    const now = new Date().toISOString();

    const activeClientId = await store.insertClient({
      fullName: `Import Active ${marker}`,
      phone: phoneFromMarker("3414", marker, 13),
      email: `import-active-${marker}@example.test`,
      status: "active",
      trialType: "none",
      service: "matwork",
      instructor: "aurora",
      planKind: "monthly",
      startDate: "2026-02-01",
      endDate: "2026-04-30",
      packageTotal: 0,
      packageRemaining: 0,
      weeklyFrequency: 1,
      notes: "",
      lastContactedAt: null,
      snoozedUntil: null,
      nextFollowupDate: "",
      uploadToken: null,
      createdAt: now,
      updatedAt: now,
    });

    const expiredClientId = await store.insertClient({
      fullName: `Import Expired ${marker}`,
      phone: phoneFromMarker("3415", marker, 14),
      email: `import-expired-${marker}@example.test`,
      status: "expired",
      trialType: "none",
      service: "matwork",
      instructor: "aurora",
      planKind: "monthly",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      packageTotal: 0,
      packageRemaining: 0,
      weeklyFrequency: 1,
      notes: "",
      lastContactedAt: null,
      snoozedUntil: null,
      nextFollowupDate: "",
      uploadToken: null,
      createdAt: now,
      updatedAt: now,
    });

    const csv = [
      "clientId,date,amount,method,service,instructor,priceItemKey,priceItemLabel,notes",
      `${activeClientId},2026-04-01,50,cash,matwork,aurora,abb_matwork_1,Matwork 1,preview-active-${marker}`,
      `${expiredClientId},2026-04-01,50,cash,matwork,aurora,abb_matwork_1,Matwork 1,preview-expired-${marker}`,
      `999999,2026-04-01,50,cash,matwork,aurora,abb_matwork_1,Matwork 1,preview-invalid-${marker}`,
    ].join("\n");

    const previewForm = new FormData();
    previewForm.append("month", "2026-04");
    previewForm.append("sort", "date_desc");
    previewForm.append(
      "file",
      new Blob([csv], { type: "text/csv" }),
      "payments-preview-test.csv",
    );

    const previewResp = await sessions.admin.requestMultipart(
      "/payments/import/preview",
      { method: "POST", formData: previewForm, redirect: "manual" },
    );
    assert.equal(previewResp.response.status, 200);
    assert.match(previewResp.text, /Anteprima import CSV/i);

    const payloadMatch = previewResp.text.match(
      /name="previewPayload"\s+value="([^"]+)"/i,
    );
    assert(payloadMatch && payloadMatch[1], "preview payload mancante");
    const previewPayload = payloadMatch[1];

    const commitResp = await sessions.admin.request("/payments/import/commit", {
      method: "POST",
      form: {
        month: "2026-04",
        sort: "date_desc",
        previewPayload,
        [`gapPolicy_3`]: "from_payment",
      },
    });
    assert.equal(commitResp.response.status, 302);
    const location = String(commitResp.response.headers.get("location") || "");
    assert.match(location, /\/payments\?/);
    const parsed = new URL(location, "http://localhost");
    assert.equal(parsed.searchParams.get("created"), "2");

    const updatedExpired = await store.getFullClientById(expiredClientId);
    assert(updatedExpired);
    assert.equal(updatedExpired.status, "active");
    assert.equal(updatedExpired.endDate, "2026-04-30");
  });
});
