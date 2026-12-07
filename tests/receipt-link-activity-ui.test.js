const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");

function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-receipt-link-activity-"));
const dbPath = path.join(tmpDir, "cmc.sqlite");

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = "receipt-link-activity-secret";
process.env.ADMIN_USERNAME = "admin_receipt_activity";
process.env.STAFF_USERNAME = "staff_receipt_activity";
process.env.ADMIN_PASSWORD = "admin-password-123";
process.env.STAFF_PASSWORD = "staff-password-123";
process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
process.env.RECEIPT_UPLOAD_POLICY = "multi";

for (const mod of ["../src/store", "../src/auth", "../server"]) {
  clearModule(mod);
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");

let app = null;
let server = null;
let baseUrl = "";
let skipNetworkReason = "";

const seeded = {
  neverUsed: null,
  opened: null,
  uploadStarted: null,
  uploaded: null,
};

function getSetCookieValues(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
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

function makeSessionClient() {
  let cookieJar = "";

  return {
    async request(pathname, opts = {}) {
      const headers = new Headers(opts.headers || {});
      if (cookieJar) headers.set("cookie", cookieJar);

      let body;
      if (opts.form && typeof opts.form === "object") {
        const sp = new URLSearchParams();
        for (const [key, value] of Object.entries(opts.form)) {
          sp.set(key, String(value == null ? "" : value));
        }
        body = sp.toString();
        headers.set("content-type", "application/x-www-form-urlencoded");
      }

      const response = await fetch(baseUrl + pathname, {
        method: opts.method || "GET",
        headers,
        body,
        redirect: opts.redirect || "manual",
      });
      cookieJar = mergeCookieJar(cookieJar, getSetCookieValues(response.headers));
      const text = await response.text();
      return { response, text };
    },

    async requestJson(pathname, opts = {}) {
      const headers = new Headers(opts.headers || {});
      if (cookieJar) headers.set("cookie", cookieJar);
      const response = await fetch(baseUrl + pathname, {
        method: opts.method || "GET",
        headers,
        redirect: opts.redirect || "manual",
      });
      cookieJar = mergeCookieJar(cookieJar, getSetCookieValues(response.headers));
      const json = await response.json().catch(() => ({}));
      return { response, json };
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

async function fetchText(pathname, opts = {}) {
  const response = await fetch(baseUrl + pathname, {
    method: opts.method || "GET",
    headers: opts.headers || {},
    body: opts.body,
    redirect: opts.redirect || "manual",
  });
  const text = await response.text();
  return { response, text };
}

async function fetchJson(pathname, payload) {
  const response = await fetch(baseUrl + pathname, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload || {}),
    redirect: "manual",
  });
  const json = await response.json().catch(() => ({}));
  return { response, json };
}

async function createUploadClient(fullName) {
  const marker = crypto.randomBytes(8).toString("hex");
  const clientId = await store.insertClient({
    fullName: `${fullName} ${marker}`,
    phone: `333${marker.slice(0, 7)}`,
    email: `receipt-link-${marker}@example.test`,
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
    notes: "",
    lastContactedAt: null,
    snoozedUntil: null,
    nextFollowupDate: "",
    uploadToken: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const token = `tok_${crypto.randomBytes(18).toString("base64url")}`;
  await store.setClientUploadToken(clientId, token);
  return { clientId: Number(clientId), token, fullName: `${fullName} ${marker}` };
}

function parseClientRowStage(text, clientId) {
  const re = new RegExp(
    `data-client-id="${Number(clientId)}"[\\s\\S]*?data-receipt-link-activity-stage="([^"]*)"`,
    "i",
  );
  const match = String(text || "").match(re);
  return match ? String(match[1] || "") : "";
}

test.before(async () => {
  await store.ensureDb();
  await ensureDefaultUsers();

  seeded.neverUsed = await createUploadClient("UI Mai Aperto");
  seeded.opened = await createUploadClient("UI Aperto");
  seeded.uploadStarted = await createUploadClient("UI Upload Avviato");
  seeded.uploaded = await createUploadClient("UI Caricato");

  app = require("../server");
  server = http.createServer(app);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  } catch (err) {
    skipNetworkReason = `Server listen non consentito in questo ambiente: ${String(err && err.message ? err.message : err)}`;
    return;
  }

  const openedRes = await fetchText(`/r/${encodeURIComponent(seeded.opened.token)}`);
  assert.equal(openedRes.response.status, 200);

  const initRes = await fetchJson("/api/receipts/upload-init", {
    token: seeded.uploadStarted.token,
    filename: "bonifico-avviato.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1234,
    checksum: "sha256:init-only",
  });
  assert.equal(initRes.response.status, 200);

  await store.insertReceipt({
    clientId: Number(seeded.uploaded.clientId),
    filename: "bonifico-caricato.pdf",
    mimeType: "application/pdf",
    fileBase64: Buffer.from("uploaded-direct-fixture").toString("base64"),
    note: "",
    createdAt: "2026-03-20T10:00:00.000Z",
    competenceMonth: "2026-03",
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(() => resolve()));
  }
  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("admin vede lo stato activity del link in elenco clienti e dettaglio", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }

  const admin = makeSessionClient();
  await loginAs(admin, process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);

  const list = await admin.request("/clients");
  assert.equal(list.response.status, 200);
  assert.equal(parseClientRowStage(list.text, seeded.neverUsed.clientId), "never_used");
  assert.equal(parseClientRowStage(list.text, seeded.opened.clientId), "opened");
  assert.equal(
    parseClientRowStage(list.text, seeded.uploadStarted.clientId),
    "upload_started",
  );
  assert.equal(parseClientRowStage(list.text, seeded.uploaded.clientId), "uploaded");

  const detail = await admin.request(`/clients/${seeded.uploadStarted.clientId}`);
  assert.equal(detail.response.status, 200);
  assert.match(
    detail.text,
    /data-receipt-link-activity-stage="upload_started"/i,
  );
  assert.match(detail.text, /Upload avviato/i);
});

test("admin puo filtrare la lista clienti per link mai aperto", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }

  const admin = makeSessionClient();
  await loginAs(admin, process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);

  const filtered = await admin.request("/clients?receiptLinkActivity=never_used");
  assert.equal(filtered.response.status, 200);
  assert.match(filtered.text, /name="receiptLinkActivity"/i);
  assert.match(filtered.text, /value="never_used"[^>]*selected/i);
  assert.match(filtered.text, new RegExp(seeded.neverUsed.fullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
  assert.doesNotMatch(filtered.text, new RegExp(seeded.opened.fullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
  assert.doesNotMatch(filtered.text, new RegExp(seeded.uploadStarted.fullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
  assert.doesNotMatch(filtered.text, new RegExp(seeded.uploaded.fullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
});

test("endpoint admin stato link espone stage e metriche activity", async (t) => {
  if (skipNetworkReason) {
    t.skip(skipNetworkReason);
    return;
  }

  const admin = makeSessionClient();
  await loginAs(admin, process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);

  const openedStatus = await admin.requestJson(
    `/clients/${seeded.opened.clientId}/receipt-link/status`,
  );
  assert.equal(openedStatus.response.status, 200);
  assert.equal(openedStatus.json.activity.stage, "opened");
  assert.ok(openedStatus.json.lastUsedAt);

  const startedStatus = await admin.requestJson(
    `/clients/${seeded.uploadStarted.clientId}/receipt-link/status`,
  );
  assert.equal(startedStatus.response.status, 200);
  assert.equal(startedStatus.json.activity.stage, "upload_started");
  assert.ok(startedStatus.json.activity.uploadInitIssuedAt);

  const uploadedStatus = await admin.requestJson(
    `/clients/${seeded.uploaded.clientId}/receipt-link/status`,
  );
  assert.equal(uploadedStatus.response.status, 200);
  assert.equal(uploadedStatus.json.activity.stage, "uploaded");
  assert.equal(Number(uploadedStatus.json.activity.receiptCount), 1);
  assert.ok(uploadedStatus.json.activity.latestReceiptCreatedAt);
});
