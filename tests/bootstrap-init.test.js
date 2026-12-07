const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

function setupEnv(dbPath) {
  process.env.NODE_ENV = "development";
  process.env.REALTIME_MONITOR = "0";
  process.env.SESSION_SECRET = "bootstrap-test-secret";
  process.env.ADMIN_USERNAME = "admin_bootstrap";
  process.env.STAFF_USERNAME = "staff_bootstrap";
  process.env.ADMIN_PASSWORD = "bootstrap-admin-password";
  process.env.STAFF_PASSWORD = "bootstrap-staff-password";
  process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
}

function readBootstrapVersionFromSource() {
  const source = fs.readFileSync(path.join(__dirname, "../src/store.js"), "utf8");
  const match = source.match(/SCHEMA_BOOTSTRAP_VERSION = "([^"]+)"/);
  assert.ok(match && match[1], "versione bootstrap non trovata in src/store.js");
  return String(match[1]);
}

test("schema bootstrap riesegue migrazioni quando la versione applicata e stale", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-bootstrap-test-"));
  const dbPath = path.join(tmpDir, "cmc.sqlite");
  setupEnv(dbPath);
  delete process.env.FORCE_SCHEMA_BOOTSTRAP;

  clearModule("../src/store");
  let store = require("../src/store");
  await store.ensureDb();

  const versionRow = (
    await store.exec(
      "SELECT value FROM app_bootstrap WHERE key = 'schema_bootstrap_version' LIMIT 1",
    )
  ).rows[0];
  assert.ok(versionRow && versionRow.value, "versione bootstrap attesa");
  const appliedVersion = String(versionRow.value);

  await store.exec(
    "UPDATE app_bootstrap SET value = ? WHERE key = 'schema_bootstrap_version'",
    ["stale-version"],
  );
  await store.exec("DROP INDEX IF EXISTS idx_clients_status");

  store.closeDb();
  clearModule("../src/store");
  store = require("../src/store");
  await store.ensureDb();

  const repairedVersionRow = (
    await store.exec(
      "SELECT value FROM app_bootstrap WHERE key = 'schema_bootstrap_version' LIMIT 1",
    )
  ).rows[0];
  assert.equal(String(repairedVersionRow.value), appliedVersion);

  const idxRow = (
    await store.exec(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_clients_status' LIMIT 1",
    )
  ).rows[0];
  assert.equal(String(idxRow && idxRow.name), "idx_clients_status");

  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("ensureDefaultUsers tollera chiamate concorrenti senza errori o duplicati", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-default-users-race-"));
  const dbPath = path.join(tmpDir, "cmc.sqlite");
  setupEnv(dbPath);
  delete process.env.FORCE_SCHEMA_BOOTSTRAP;

  clearModule("../src/store");
  clearModule("../src/auth");

  const store = require("../src/store");
  const auth = require("../src/auth");

  await store.ensureDb();
  await Promise.all(Array.from({ length: 8 }, () => auth.ensureDefaultUsers()));

  const rows = (
    await store.exec(
      "SELECT username FROM users WHERE username IN (?, ?) ORDER BY username ASC",
      [process.env.ADMIN_USERNAME, process.env.STAFF_USERNAME],
    )
  ).rows;

  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => String(r.username)),
    [process.env.ADMIN_USERNAME, process.env.STAFF_USERNAME].sort(),
  );

  store.closeDb();
  removeTestDirectory(tmpDir);
});

test("schema bootstrap riesegue migrazioni se mancano colonne richieste anche con versione corrente", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-bootstrap-columns-"));
  const dbPath = path.join(tmpDir, "cmc.sqlite");
  setupEnv(dbPath);
  delete process.env.FORCE_SCHEMA_BOOTSTRAP;

  clearModule("../src/store");
  const store = require("../src/store");
  const currentVersion = readBootstrapVersionFromSource();

  await store.exec(`
    CREATE TABLE IF NOT EXISTS app_bootstrap (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  await store.exec(
    `INSERT INTO app_bootstrap(key, value, updatedAt)
     VALUES('schema_bootstrap_version', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt`,
    [currentVersion, new Date().toISOString()],
  );
  await store.exec(`
    CREATE TABLE IF NOT EXISTS payment_receipts (
      id INTEGER PRIMARY KEY,
      clientId INTEGER NOT NULL,
      filename TEXT NOT NULL,
      mimeType TEXT NOT NULL,
      fileBase64 TEXT NOT NULL,
      note TEXT,
      createdAt TEXT NOT NULL
    )
  `);

  await store.ensureDb();

  const columnRows = (
    await store.exec("PRAGMA table_info(payment_receipts)")
  ).rows;
  const columnNames = new Set(columnRows.map((row) => String(row.name || "")));
  assert.ok(columnNames.has("replacedAt"));
  assert.ok(columnNames.has("replacementCount"));

  store.closeDb();
  removeTestDirectory(tmpDir);
});
