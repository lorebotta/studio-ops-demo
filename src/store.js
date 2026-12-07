const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createClient } = require("@libsql/client");
const { normalizePaymentMonth, paymentMonthSql } = require("./paymentCompetence");

const DATA_DIR = path.join(process.cwd(), "data");
const DEFAULT_FILE_PATH = path.join(DATA_DIR, "cmc.sqlite");

// Se sei su Vercel: TURSO_DATABASE_URL sarà libsql://...
// In locale (se non setti nulla): userà file:... e creerà data/cmc.sqlite
const DB_URL = process.env.TURSO_DATABASE_URL || `file:${DEFAULT_FILE_PATH}`;
const AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN || undefined;

let _client = null;
let _initPromise = null;
let _writeChain = Promise.resolve();
const _snapshotBaselines = new WeakMap();
let _receiptInsertChain = Promise.resolve();
const _activeReceiptInsertKeys = new Set();
const SCHEMA_BOOTSTRAP_KEY = "schema_bootstrap_version";
const SCHEMA_BOOTSTRAP_VERSION = "2026-11-24.promotions.1";
const PERFORMANCE_INDEXES_KEY = "performance_indexes_version";
const PERFORMANCE_INDEXES_VERSION = "2026-07-31.1";
const REQUIRED_PAYMENT_RECEIPT_COLUMNS = [
  "competenceMonth",
  "reviewStatus",
  "reviewReason",
  "linkedPaymentId",
  "transferDate",
  "transferDateConfidence",
  "amountCentsExtracted",
  "amountConfidence",
  "extractionConfidence",
  "extractionMethod",
  "extractionRawText",
  "extractionError",
  "extractionMetadata",
  "extractedAt",
  "manualTransferDate",
  "manualAmountCents",
  "verifiedAt",
  "verifiedByUserId",
  "updatedAt",
  "aiAnalysisStatus",
  "aiAnalysisAt",
  "aiExtractionJson",
  "aiConfidence",
  "aiError",
  "aiIdempotencyKey",
  "replacedAt",
  "replacementCount",
  "fileSha256",
];
const REQUIRED_PAYMENT_ASSISTED_IMPORT_COLUMNS = [
  "id",
  "status",
  "sourceMode",
  "inputText",
  "createdByUserId",
  "createdByUsername",
  "createdAt",
  "updatedAt",
  "completedAt",
  "cancelledAt",
  "error",
  "metadata",
];
const REQUIRED_PAYMENT_ASSISTED_IMPORT_ITEM_COLUMNS = [
  "id",
  "importId",
  "kind",
  "sourceLabel",
  "status",
  "proposedAction",
  "originalText",
  "filename",
  "mimeType",
  "fileBase64",
  "fileSha256",
  "fileSize",
  "receiptId",
  "clientId",
  "clientNameSnapshot",
  "amountCents",
  "method",
  "paymentDate",
  "notes",
  "confidence",
  "warnings",
  "candidateClients",
  "duplicates",
  "extractedData",
  "decision",
  "createdPaymentId",
  "linkedPaymentId",
  "error",
  "attempts",
  "lockedAt",
  "analyzedAt",
  "confirmedAt",
  "confirmedByUserId",
  "createdAt",
  "updatedAt",
];
const REQUIRED_RECEIPT_SHARED_SUBMISSION_COLUMNS = [
  "leaseAt", "analysisAttempts", "retryAt",
  "id",
  "status",
  "filename",
  "mimeType",
  "fileBase64",
  "fileSha256",
  "fileSize",
  "competenceMonth",
  "nameNotOnDocument",
  "declaredClientName",
  "detectedPayerName",
  "payerNameConfidence",
  "matchStatus",
  "matchConfidence",
  "candidateClients",
  "extractionJson",
  "matchedClientId",
  "receiptId",
  "createdAt",
  "updatedAt",
];
const REQUIRED_CALENDAR_COURSE_PRESET_COLUMNS = [
  "id",
  "service",
  "dayOfWeek",
  "startTime",
  "endTime",
  "instructor",
  "capacity",
  "activeFrom",
  "activeTo",
  "isActive",
  "notes",
  "createdAt",
  "updatedAt",
];
const REQUIRED_CALENDAR_COURSE_EXCLUSION_COLUMNS = [
  "id",
  "coursePresetId",
  "date",
  "createdAt",
];
const REQUIRED_SESSION_RECURRENCE_COLUMNS = ["coursePresetId"];

function getClient() {
  if (_client) return _client;

  // se usiamo file: dobbiamo assicurarci che la cartella esista
  if (String(DB_URL).startsWith("file:")) {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  _client = createClient({
    url: DB_URL,
    authToken: AUTH_TOKEN,
  });

  return _client;
}

function closeDb() {
  _client?.close();
  _client = null;
  _initPromise = null;
}

async function exec(sql, args = []) {
  const client = getClient();
  return client.execute({ sql, args });
}

async function ensureMetaRows() {
  const keys = [
    "users",
    "clients",
    "sessions",
    "enrollments",
    "payments",
    "push_subscriptions",
    "payment_receipts",
    "payment_assisted_imports",
    "payment_assisted_import_items",
  ];

  for (const k of keys) {
    await exec("INSERT OR IGNORE INTO meta_nextids(key, nextId) VALUES(?, ?)", [
      String(k),
      1,
    ]);
  }
}

async function safeAlter(sql) {
  try {
    await exec(sql);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);

    // SQLite/libSQL: duplicati tipici
    if (
      msg.toLowerCase().includes("duplicate column") ||
      msg.toLowerCase().includes("already exists")
    ) {
      return;
    }
    throw e;
  }
}

async function safeCreateIndex(sql) {
  try {
    await exec(sql);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    if (msg.toLowerCase().includes("already exists")) return;
    throw e;
  }
}

async function getTableColumns(tableName) {
  const safeName = String(tableName || "").trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(safeName)) {
    throw new Error(`Invalid table name for PRAGMA table_info: ${safeName}`);
  }

  const result = await exec(`PRAGMA table_info(${safeName})`);
  return new Set(
    (result.rows || []).map((row) => String(row.name || "").trim()).filter(Boolean),
  );
}

async function hasRequiredColumns(tableName, requiredColumns) {
  const columns = await getTableColumns(tableName);
  if (!columns.size) return false;
  return requiredColumns.every((column) => columns.has(String(column || "").trim()));
}

function isUniqueConstraintError(err) {
  const msg = String(err && err.message ? err.message : err).toLowerCase();
  return (
    msg.includes("unique constraint") ||
    msg.includes("constraint failed") ||
    msg.includes("duplicate key")
  );
}

function isSqliteBusyError(err) {
  const code = String(err && err.code ? err.code : "").toUpperCase();
  const extendedCode = String(
    err && err.extendedCode ? err.extendedCode : "",
  ).toUpperCase();
  const msg = String(err && err.message ? err.message : err).toLowerCase();
  return (
    code === "SQLITE_BUSY" ||
    extendedCode === "SQLITE_BUSY" ||
    msg.includes("database is locked") ||
    msg.includes("sqlite_busy")
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enqueueReceiptInsert(run) {
  _receiptInsertChain = _receiptInsertChain.then(run, run);
  return _receiptInsertChain;
}

async function ensureBootstrapTable() {
  await exec(`
    CREATE TABLE IF NOT EXISTS app_bootstrap (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
}

async function getBootstrapValue(key) {
  const result = await exec(
    "SELECT value FROM app_bootstrap WHERE key = ? LIMIT 1",
    [String(key || "").trim()],
  );
  if (!result.rows.length) return null;
  return String(result.rows[0].value || "");
}

async function setBootstrapValue(key, value) {
  const now = new Date().toISOString();
  await exec(
    `INSERT INTO app_bootstrap(key, value, updatedAt)
     VALUES(?, ?, ?)
     ON CONFLICT(key) DO UPDATE
     SET value = excluded.value, updatedAt = excluded.updatedAt`,
    [String(key || "").trim(), String(value || ""), now],
  );
}

async function ensurePerformanceIndexes() {
  const appliedVersion = await getBootstrapValue(PERFORMANCE_INDEXES_KEY);
  if (appliedVersion === PERFORMANCE_INDEXES_VERSION) return;

  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_clients_plan_status_end ON clients(planKind, status, endDate)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payments_client_date_id ON payments(clientId, date DESC, id DESC)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_calendar_course_presets_schedule
     ON calendar_course_presets(isActive, dayOfWeek, startTime)`,
  );
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_course_preset_date
     ON sessions(coursePresetId, date)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_calendar_course_exclusions_lookup
     ON calendar_course_exclusions(coursePresetId, date)`,
  );

  await setBootstrapValue(PERFORMANCE_INDEXES_KEY, PERFORMANCE_INDEXES_VERSION);
}

async function ensureSchemaAndMigrations() {
  if (String(DB_URL).startsWith("file:")) {
    // Local SQLite needs WAL so readers do not block commits from another connection.
    await exec("PRAGMA journal_mode = WAL");
  }
  // (facoltativo ma utile in locale)
  try {
    await exec("PRAGMA foreign_keys = ON");
  } catch (_) {
    // su alcuni ambienti libSQL/host potrebbe essere ignorato: va bene così
  }

  const forceSchemaBootstrap =
    String(process.env.FORCE_SCHEMA_BOOTSTRAP || "").trim() === "1";
  await ensureBootstrapTable();
  if (!forceSchemaBootstrap) {
    const appliedVersion = await getBootstrapValue(SCHEMA_BOOTSTRAP_KEY);
    if (appliedVersion === SCHEMA_BOOTSTRAP_VERSION) {
      const checks = [
        ['payments', ['competenceMonth']],
        ['payment_receipts', REQUIRED_PAYMENT_RECEIPT_COLUMNS],
        ['receipt_transfer_refs', ['reference', 'receiptId']],
        ['payment_assisted_imports', REQUIRED_PAYMENT_ASSISTED_IMPORT_COLUMNS],
        ['payment_assisted_import_items', REQUIRED_PAYMENT_ASSISTED_IMPORT_ITEM_COLUMNS],
        ['receipt_shared_submissions', REQUIRED_RECEIPT_SHARED_SUBMISSION_COLUMNS],
        ['calendar_course_presets', REQUIRED_CALENDAR_COURSE_PRESET_COLUMNS],
        ['calendar_course_exclusions', REQUIRED_CALENDAR_COURSE_EXCLUSION_COLUMNS],
        ['sessions', REQUIRED_SESSION_RECURRENCE_COLUMNS],
        ['client_renewals', ['cancelledAt', 'cancelledPaymentId', 'paymentSnapshot']],
      ];
      const schemas = await getClient().batch(checks.map(([table]) => ({ sql: `PRAGMA table_info(${table})`, args: [] })), 'read');
      const ready = checks.every(([, required], index) => {
        const columns = new Set(schemas[index].rows.map(row => String(row.name)));
        return required.every(column => columns.has(column));
      });
      if (ready) {
        await ensurePerformanceIndexes();
        return;
      }
    }
  }

  // Tabelle base
  await exec(`
    CREATE TABLE IF NOT EXISTS meta_nextids (
      key TEXT PRIMARY KEY,
      nextId INTEGER NOT NULL
    )
  `);

  await exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      passwordHash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'staff',
      createdAt TEXT NOT NULL
    )
  `);

  await exec(`
    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY,
      fullName TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      status TEXT,
      trialType TEXT,
      service TEXT,
      instructor TEXT,
      planKind TEXT,
      startDate TEXT,
      endDate TEXT,
      packageTotal INTEGER,
      packageRemaining INTEGER,
      weeklyFrequency INTEGER,
      notes TEXT,
      statusReason TEXT,
      statusChangedAt TEXT,
      statusChangedByUserId INTEGER,
      statusChangedByUsername TEXT,
      lastContactedAt TEXT,
      snoozedUntil TEXT,
      nextFollowupDate TEXT,
      createdAt TEXT,
      updatedAt TEXT
    )
  `);

  // Sessions (nuove installazioni già complete)
  await exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY,
      date TEXT NOT NULL,
      startTime TEXT NOT NULL,
      endTime TEXT NOT NULL,
      service TEXT NOT NULL,
      instructor TEXT NOT NULL,
      capacity INTEGER NOT NULL,
      notes TEXT,
      coursePresetId INTEGER,
      googleEventId TEXT,
      googleCalendarId TEXT,
      googleUpdatedAt TEXT,
      createdAt TEXT
    )
  `);

  await exec(`
    CREATE TABLE IF NOT EXISTS enrollments (
      id INTEGER PRIMARY KEY,
      sessionId INTEGER NOT NULL,
      clientId INTEGER NOT NULL,
      status TEXT NOT NULL,
      packageUsed INTEGER NOT NULL DEFAULT 0,
      needsCredit INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT,
      updatedAt TEXT,
      FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (clientId) REFERENCES clients(id) ON DELETE CASCADE
    )
  `);

  // Programmazione ricorrente usata per creare le lezioni della settimana.
  await exec(`
    CREATE TABLE IF NOT EXISTS calendar_course_presets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service TEXT NOT NULL,
      dayOfWeek INTEGER NOT NULL,
      startTime TEXT NOT NULL,
      endTime TEXT NOT NULL,
      instructor TEXT NOT NULL,
      capacity INTEGER NOT NULL,
      activeFrom TEXT,
      activeTo TEXT,
      isActive INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);

  // Eccezioni alle ricorrenze: impediscono che una singola attività eliminata
  // venga ricreata automaticamente quando si riapre il calendario.
  await exec(`
    CREATE TABLE IF NOT EXISTS calendar_course_exclusions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coursePresetId INTEGER NOT NULL,
      date TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      UNIQUE(coursePresetId, date)
    )
  `);

  await exec(`
    CREATE TABLE IF NOT EXISTS calendar_roster_archive (
      id TEXT PRIMARY KEY,
      fromDate TEXT NOT NULL,
      throughDate TEXT NOT NULL,
      archivedAt TEXT NOT NULL,
      sessionsJson TEXT NOT NULL
    )
  `);

  await exec(`
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY,
      clientId INTEGER,
      date TEXT NOT NULL,
      competenceMonth TEXT,
      amountCents INTEGER NOT NULL,
      method TEXT,
      service TEXT,
      instructor TEXT,
      notes TEXT,
      createdAt TEXT,
      FOREIGN KEY (clientId) REFERENCES clients(id) ON DELETE SET NULL
    )
  `);

  // Push subscriptions
  await exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY,
      userId INTEGER NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      userAgent TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Token Google per utente
  await exec(`
    CREATE TABLE IF NOT EXISTS google_calendar_auth (
      userId INTEGER PRIMARY KEY,
      refreshToken TEXT NOT NULL,
      scope TEXT,
      tokenType TEXT,
      calendarId TEXT NOT NULL DEFAULT 'primary',
      syncToken TEXT,
      lastImportedAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);

  // ---------------------------------------------------------
  // ✅ Migrazioni “soft” PRIMA degli indici che usano nuove colonne
  // ---------------------------------------------------------
  await safeAlter(
    `ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'staff'`,
  );

  await safeAlter(`ALTER TABLE clients ADD COLUMN lastContactedAt TEXT`);
  await safeAlter(`ALTER TABLE clients ADD COLUMN snoozedUntil TEXT`);
  await safeAlter(`ALTER TABLE clients ADD COLUMN nextFollowupDate TEXT`);
  await safeAlter(`ALTER TABLE clients ADD COLUMN statusReason TEXT`);
  await safeAlter(`ALTER TABLE clients ADD COLUMN statusChangedAt TEXT`);
  await safeAlter(`ALTER TABLE clients ADD COLUMN statusChangedByUserId INTEGER`);
  await safeAlter(`ALTER TABLE clients ADD COLUMN statusChangedByUsername TEXT`);

  // ✅ Migrazioni sessions Google (fondamentale farlo prima dell'indice)
  await safeAlter(`ALTER TABLE sessions ADD COLUMN googleEventId TEXT`);
  await safeAlter(`ALTER TABLE sessions ADD COLUMN googleCalendarId TEXT`);
  await safeAlter(`ALTER TABLE sessions ADD COLUMN googleUpdatedAt TEXT`);
  await safeAlter(`ALTER TABLE sessions ADD COLUMN coursePresetId INTEGER`);

  // ✅ Migrazioni pagamenti: idempotency token
  await safeAlter(`ALTER TABLE payments ADD COLUMN idempotencyToken TEXT`);

  // ✅ Migrazioni pagamenti: voce listino (snapshot al momento del pagamento)
  await safeAlter(`ALTER TABLE payments ADD COLUMN priceItemKey TEXT`);
  await safeAlter(`ALTER TABLE payments ADD COLUMN priceItemLabel TEXT`);
  await safeAlter(`ALTER TABLE payments ADD COLUMN competenceMonth TEXT`);

  // ✅ Migrazioni clienti: upload token per portale ricevute
  await safeAlter(`ALTER TABLE clients ADD COLUMN uploadToken TEXT`);

  // ✅ Tabella ricevute bonifici (portale pubblico)
  await exec(`
    CREATE TABLE IF NOT EXISTS payment_receipts (
      id INTEGER PRIMARY KEY,
      clientId INTEGER NOT NULL,
      filename TEXT NOT NULL,
      mimeType TEXT NOT NULL,
      fileBase64 TEXT NOT NULL,
      note TEXT,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (clientId) REFERENCES clients(id) ON DELETE CASCADE
    )
  `);

  // ✅ Migrazioni ricevute bonifici: estrazione automatica + revisione admin
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN competenceMonth TEXT`);
  await safeAlter(
    `ALTER TABLE payment_receipts ADD COLUMN reviewStatus TEXT NOT NULL DEFAULT 'pending_review'`,
  );
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN reviewReason TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN linkedPaymentId INTEGER`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN transferDate TEXT`);
  await safeAlter(
    `ALTER TABLE payment_receipts ADD COLUMN transferDateConfidence REAL`,
  );
  await safeAlter(
    `ALTER TABLE payment_receipts ADD COLUMN amountCentsExtracted INTEGER`,
  );
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN amountConfidence REAL`);
  await safeAlter(
    `ALTER TABLE payment_receipts ADD COLUMN extractionConfidence REAL`,
  );
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN extractionMethod TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN extractionRawText TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN extractionError TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN extractionMetadata TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN extractedAt TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN manualTransferDate TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN manualAmountCents INTEGER`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN verifiedAt TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN verifiedByUserId INTEGER`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN updatedAt TEXT`);
  await safeAlter(
    `ALTER TABLE payment_receipts ADD COLUMN aiAnalysisStatus TEXT NOT NULL DEFAULT 'pending'`,
  );
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN aiAnalysisAt TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN aiExtractionJson TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN aiConfidence REAL`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN aiError TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN aiIdempotencyKey TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN replacedAt TEXT`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN replacementCount INTEGER NOT NULL DEFAULT 0`);
  await safeAlter(`ALTER TABLE payment_receipts ADD COLUMN fileSha256 TEXT`);
  await exec(
    `UPDATE payment_receipts
     SET competenceMonth = substr(createdAt, 1, 7)
     WHERE (competenceMonth IS NULL OR TRIM(competenceMonth) = '')
       AND createdAt IS NOT NULL`,
  );
  await exec(
    `UPDATE payment_receipts
     SET reviewStatus = 'pending_review'
     WHERE reviewStatus IS NULL OR TRIM(reviewStatus) = ''`,
  );
  await exec(
    `UPDATE payment_receipts
     SET updatedAt = COALESCE(updatedAt, createdAt)
     WHERE updatedAt IS NULL`,
  );
  await exec(
    `UPDATE payment_receipts
     SET aiAnalysisStatus = 'pending'
     WHERE aiAnalysisStatus IS NULL OR TRIM(aiAnalysisStatus) = ''`,
  );
  await exec(
    `UPDATE payment_receipts
     SET aiAnalysisAt = COALESCE(aiAnalysisAt, extractedAt, createdAt)
     WHERE aiAnalysisAt IS NULL`,
  );
  await exec(
    `UPDATE payment_receipts
     SET replacementCount = COALESCE(replacementCount, 0)
     WHERE replacementCount IS NULL`,
  );

  // ✅ Tabella link pagamenti<->ricevute bonifico (supporto multi-pagamento per bonifico)
  await exec(`
    CREATE TABLE IF NOT EXISTS payment_receipt_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receiptId INTEGER NOT NULL,
      paymentId INTEGER NOT NULL,
      createdAt TEXT NOT NULL,
      createdByUserId INTEGER,
      createdByUsername TEXT,
      FOREIGN KEY (receiptId) REFERENCES payment_receipts(id) ON DELETE CASCADE,
      FOREIGN KEY (paymentId) REFERENCES payments(id) ON DELETE CASCADE,
      FOREIGN KEY (createdByUserId) REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await exec(
    `INSERT OR IGNORE INTO payment_receipt_links(
       receiptId, paymentId, createdAt, createdByUserId, createdByUsername
     )
     SELECT
       r.id,
       r.linkedPaymentId,
       COALESCE(r.updatedAt, r.createdAt, ?),
       NULL,
       'migration_linkedPaymentId_backfill'
     FROM payment_receipts r
     JOIN payments p ON p.id = r.linkedPaymentId
     WHERE r.linkedPaymentId IS NOT NULL
       AND r.linkedPaymentId > 0`,
    [new Date().toISOString()],
  );

  // Link permanenti per upload ricevute (token hashato + stato)
  await exec(`
    CREATE TABLE IF NOT EXISTS receipt_upload_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      expires_at TEXT,
      metadata TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
    )
  `);

  // Audit minimo per tracciamento upload
  await exec(`
    CREATE TABLE IF NOT EXISTS receipt_upload_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      link_id INTEGER,
      client_id INTEGER,
      event_type TEXT NOT NULL,
      filename TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      object_key TEXT,
      checksum TEXT,
      ip TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL,
      metadata TEXT,
      FOREIGN KEY (link_id) REFERENCES receipt_upload_links(id) ON DELETE SET NULL,
      FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL
    )
  `);

  // Credenziale temporanea per flusso init/confirm
  await exec(`
    CREATE TABLE IF NOT EXISTS receipt_upload_grants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      link_id INTEGER NOT NULL,
      client_id INTEGER NOT NULL,
      grant_token_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'issued',
      max_size_bytes INTEGER NOT NULL,
      allowed_mime_csv TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      confirmed_at TEXT,
      confirm_checksum TEXT,
      confirm_object_key TEXT,
      ip TEXT,
      user_agent TEXT,
      metadata TEXT,
      FOREIGN KEY (link_id) REFERENCES receipt_upload_links(id) ON DELETE CASCADE,
      FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
    )
  `);

  // Inbox temporanea del link unico: conserva il file finché l'IA o un admin
  // non hanno identificato in modo affidabile il cliente.
  await exec(`
    CREATE TABLE IF NOT EXISTS receipt_shared_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL DEFAULT 'processing',
      filename TEXT NOT NULL,
      mimeType TEXT NOT NULL,
      fileBase64 TEXT NOT NULL,
      fileSha256 TEXT NOT NULL,
      fileSize INTEGER NOT NULL,
      note TEXT,
      competenceMonth TEXT NOT NULL,
      replaceExisting INTEGER NOT NULL DEFAULT 0,
      nameNotOnDocument INTEGER NOT NULL DEFAULT 0,
      declaredClientName TEXT,
      detectedPayerName TEXT,
      payerNameConfidence REAL,
      matchStatus TEXT,
      matchConfidence REAL,
      matchReason TEXT,
      candidateClients TEXT,
      extractionJson TEXT,
      matchedClientId INTEGER,
      receiptId INTEGER,
      error TEXT,
      ip TEXT,
      userAgent TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      reviewedAt TEXT,
      reviewedByUserId INTEGER,
      reviewedByUsername TEXT,
      FOREIGN KEY (matchedClientId) REFERENCES clients(id) ON DELETE SET NULL,
      FOREIGN KEY (receiptId) REFERENCES payment_receipts(id) ON DELETE SET NULL,
      FOREIGN KEY (reviewedByUserId) REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await safeAlter("ALTER TABLE receipt_shared_submissions ADD COLUMN leaseAt TEXT");
  await safeAlter("ALTER TABLE receipt_shared_submissions ADD COLUMN retryAt TEXT");
  await safeAlter("ALTER TABLE receipt_shared_submissions ADD COLUMN analysisAttempts INTEGER NOT NULL DEFAULT 0");

  await exec(`CREATE TABLE IF NOT EXISTS receipt_transfer_refs (
    reference TEXT PRIMARY KEY, receiptId INTEGER NOT NULL REFERENCES payment_receipts(id) ON DELETE CASCADE
  )`);
  await exec("CREATE INDEX IF NOT EXISTS idx_transfer_ref_receipt ON receipt_transfer_refs(receiptId)");
  await exec("CREATE INDEX IF NOT EXISTS idx_receipt_amount_date ON payment_receipts(amountCentsExtracted, transferDate)");
  // ✅ Tabella idempotenza pagamenti (retry sicuri lato backend)
  await exec(`
    CREATE TABLE IF NOT EXISTS payment_idempotency (
      idempotencyKey TEXT PRIMARY KEY,
      requestHash TEXT NOT NULL,
      paymentId INTEGER,
      status TEXT NOT NULL DEFAULT 'processing',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (paymentId) REFERENCES payments(id) ON DELETE SET NULL
    )
  `);

  await exec(`
    CREATE TABLE IF NOT EXISTS client_renewals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      clientId INTEGER NOT NULL,
      source TEXT NOT NULL,
      paymentId INTEGER,
      months INTEGER NOT NULL DEFAULT 1,
      gapPolicy TEXT,
      oldEndDate TEXT,
      newEndDate TEXT NOT NULL,
      oldStatus TEXT,
      newStatus TEXT,
      oldTrialType TEXT,
      newTrialType TEXT,
      userId INTEGER,
      username TEXT,
      note TEXT,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (clientId) REFERENCES clients(id) ON DELETE CASCADE,
      FOREIGN KEY (paymentId) REFERENCES payments(id) ON DELETE SET NULL
    )
  `);

  await safeAlter(`ALTER TABLE client_renewals ADD COLUMN cancelledAt TEXT`);
  await safeAlter(`ALTER TABLE client_renewals ADD COLUMN cancelledPaymentId INTEGER`);
  await safeAlter(`ALTER TABLE client_renewals ADD COLUMN paymentSnapshot TEXT`);

  // Backfill single links when the receipt identifies the underlying transfer.
  await backfillPaymentCompetence(`
    WITH receipt_months AS (
      SELECT l.paymentId, r.competenceMonth
      FROM payment_receipt_links l
      JOIN payment_receipts r ON r.id = l.receiptId
      JOIN payments p ON p.id = l.paymentId
      WHERE r.clientId = p.clientId
        AND p.method = 'transfer'
        AND (
          p.notes = 'Auto da ricevuta #' || r.id || ' (' || r.competenceMonth || ')'
          OR (
            r.reviewStatus IN ('auto_paid', 'verified')
            AND COALESCE(NULLIF(r.manualTransferDate, ''), r.transferDate) = p.date
            AND COALESCE(r.manualAmountCents, r.amountCentsExtracted) = p.amountCents
          )
        )
        AND r.competenceMonth GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'
        AND substr(r.competenceMonth, 6, 2) BETWEEN '01' AND '12'
        AND r.competenceMonth != substr(p.date, 1, 7)
        AND NOT EXISTS (SELECT 1 FROM payment_receipt_links other
                        WHERE other.receiptId = l.receiptId AND other.paymentId != l.paymentId)
        AND NOT EXISTS (SELECT 1 FROM payment_receipt_links other
                        WHERE other.paymentId = l.paymentId AND other.receiptId != l.receiptId)
    )
    UPDATE payments
       SET competenceMonth = (SELECT competenceMonth FROM receipt_months WHERE paymentId = payments.id)
     WHERE competenceMonth IS NULL AND id IN (SELECT paymentId FROM receipt_months)
     RETURNING id, clientId
  `);

  // Importazioni assistite pagamenti: bozza persistente + analisi asincrona.
  await exec(`
    CREATE TABLE IF NOT EXISTS payment_assisted_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL DEFAULT 'draft',
      sourceMode TEXT NOT NULL DEFAULT 'mixed',
      inputText TEXT,
      createdByUserId INTEGER,
      createdByUsername TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      completedAt TEXT,
      cancelledAt TEXT,
      error TEXT,
      metadata TEXT,
      FOREIGN KEY (createdByUserId) REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await exec(`
    CREATE TABLE IF NOT EXISTS payment_assisted_import_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      importId INTEGER NOT NULL,
      kind TEXT NOT NULL,
      sourceLabel TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      proposedAction TEXT,
      originalText TEXT,
      filename TEXT,
      mimeType TEXT,
      fileBase64 TEXT,
      fileSha256 TEXT,
      fileSize INTEGER,
      receiptId INTEGER,
      clientId INTEGER,
      clientNameSnapshot TEXT,
      amountCents INTEGER,
      method TEXT,
      paymentDate TEXT,
      notes TEXT,
      confidence REAL,
      warnings TEXT,
      candidateClients TEXT,
      duplicates TEXT,
      extractedData TEXT,
      decision TEXT,
      createdPaymentId INTEGER,
      linkedPaymentId INTEGER,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      lockedAt TEXT,
      analyzedAt TEXT,
      confirmedAt TEXT,
      confirmedByUserId INTEGER,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (importId) REFERENCES payment_assisted_imports(id) ON DELETE CASCADE,
      FOREIGN KEY (receiptId) REFERENCES payment_receipts(id) ON DELETE SET NULL,
      FOREIGN KEY (clientId) REFERENCES clients(id) ON DELETE SET NULL,
      FOREIGN KEY (createdPaymentId) REFERENCES payments(id) ON DELETE SET NULL,
      FOREIGN KEY (linkedPaymentId) REFERENCES payments(id) ON DELETE SET NULL,
      FOREIGN KEY (confirmedByUserId) REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  // Quietanze PDF (snapshot storico + link pubblico hash-only)
  await exec(`
    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      year INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      number TEXT NOT NULL UNIQUE,
      issued_at TEXT NOT NULL,
      payment_id INTEGER,
      client_id INTEGER,
      client_name TEXT NOT NULL,
      client_phone TEXT,
      client_email TEXT,
      amount_cents INTEGER NOT NULL,
      method TEXT,
      paid_at TEXT,
      description TEXT NOT NULL,
      bollo_cents INTEGER NOT NULL DEFAULT 0,
      bollo_required INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      public_token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      revoked_at TEXT
    )
  `);

  // ---------------------------------------------------------
  // Indici (dopo migrazioni)
  // ---------------------------------------------------------
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_clients_status ON clients(status)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_clients_endDate ON clients(endDate)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_clients_plan_status_end ON clients(planKind, status, endDate)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_sessions_date ON sessions(date)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_calendar_course_presets_schedule
     ON calendar_course_presets(isActive, dayOfWeek, startTime)`,
  );
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_course_preset_date
     ON sessions(coursePresetId, date)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_calendar_course_exclusions_lookup
     ON calendar_course_exclusions(coursePresetId, date)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_enrollments_sessionId ON enrollments(sessionId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_enrollments_clientId ON enrollments(clientId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payments_date ON payments(date)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payments_competence_month ON payments(${paymentMonthSql()})`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payments_client_competence_month ON payments(clientId, ${paymentMonthSql()})`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payments_clientId ON payments(clientId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payments_client_date_id ON payments(clientId, date DESC, id DESC)`,
  );

  // ✅ Unicità eventi Google: UNIQUE su SQLite consente più NULL, quindi non serve WHERE
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_googleEventId_unique ON sessions(googleEventId)`,
  );

  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_push_subscriptions_userId ON push_subscriptions(userId)`,
  );

  // ✅ Indice idempotency token pagamenti
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_idempotencyToken ON payments(idempotencyToken)`,
  );

  // ✅ Indice upload token clienti
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_uploadToken ON clients(uploadToken)`,
  );

  // ✅ Indice ricevute per clientId
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_clientId ON payment_receipts(clientId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_competenceMonth ON payment_receipts(competenceMonth)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_reviewStatus ON payment_receipts(reviewStatus)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_client_month ON payment_receipts(clientId, competenceMonth, createdAt DESC)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_linkedPaymentId ON payment_receipts(linkedPaymentId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_aiAnalysisStatus ON payment_receipts(aiAnalysisStatus)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_aiIdempotencyKey ON payment_receipts(aiIdempotencyKey)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_fileSha256 ON payment_receipts(fileSha256)`,
  );
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_receipt_links_receipt_payment ON payment_receipt_links(receiptId, paymentId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipt_links_paymentId ON payment_receipt_links(paymentId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_receipt_links_receiptId ON payment_receipt_links(receiptId)`,
  );
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_receipt_upload_links_token_hash_unique ON receipt_upload_links(token_hash)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_upload_links_client_status ON receipt_upload_links(client_id, status)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_upload_links_last_used ON receipt_upload_links(last_used_at)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_upload_audit_link_created ON receipt_upload_audit(link_id, created_at DESC)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_upload_audit_client_created ON receipt_upload_audit(client_id, created_at DESC)`,
  );
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_receipt_upload_grants_hash_unique ON receipt_upload_grants(grant_token_hash)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_upload_grants_link_status ON receipt_upload_grants(link_id, status)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_upload_grants_expires ON receipt_upload_grants(expires_at)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_shared_submissions_status_created ON receipt_shared_submissions(status, createdAt DESC)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_shared_submissions_client_month ON receipt_shared_submissions(matchedClientId, competenceMonth)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_shared_submissions_receipt ON receipt_shared_submissions(receiptId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipt_shared_submissions_file_sha ON receipt_shared_submissions(fileSha256)`,
  );

  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_idempotency_paymentId ON payment_idempotency(paymentId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_idempotency_createdAt ON payment_idempotency(createdAt)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_client_renewals_clientId_createdAt ON client_renewals(clientId, createdAt DESC)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_client_renewals_paymentId ON client_renewals(paymentId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_assisted_imports_status_updated ON payment_assisted_imports(status, updatedAt DESC)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_assisted_items_import_status ON payment_assisted_import_items(importId, status, id)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_assisted_items_status_locked ON payment_assisted_import_items(status, lockedAt, id)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_assisted_items_file_sha ON payment_assisted_import_items(fileSha256)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_assisted_items_receipt ON payment_assisted_import_items(receiptId)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_payment_assisted_items_payment ON payment_assisted_import_items(createdPaymentId, linkedPaymentId)`,
  );
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_year_seq_unique ON receipts(year, seq)`,
  );
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_payment_id_unique ON receipts(payment_id)`,
  );
  await safeCreateIndex(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_public_token_hash_unique ON receipts(public_token_hash)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipts_issued_at ON receipts(issued_at)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipts_client_name ON receipts(client_name)`,
  );
  await safeCreateIndex(
    `CREATE INDEX IF NOT EXISTS idx_receipts_revoked_at ON receipts(revoked_at)`,
  );

  await ensureMetaRows();
  await backfillLegacyReceiptUploadLinks();
  await setBootstrapValue(PERFORMANCE_INDEXES_KEY, PERFORMANCE_INDEXES_VERSION);
  await promotions.initPromotions();
  await setBootstrapValue(SCHEMA_BOOTSTRAP_KEY, SCHEMA_BOOTSTRAP_VERSION);
}

async function ensureDb() {
  if (_initPromise) return _initPromise;

  _initPromise = (async () => {
    try {
      await ensureSchemaAndMigrations();
    } catch (e) {
      _initPromise = null; // Allow retry on next call
      throw e;
    }
  })();

  return _initPromise;
}

function toNum(v, fallback = 0) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toStr(v, fallback = "") {
  if (v === null || v === undefined) return fallback;
  return String(v);
}

function toNullStr(v) {
  if (v === null || v === undefined || v === "") return null;
  return String(v);
}

function parseJsonObjectOrNull(v) {
  const raw = String(v || "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    return null;
  } catch (_) {
    return null;
  }
}

function parseJsonArrayOrEmpty(v) {
  const raw = String(v || "").trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function toJsonTextOrNull(v) {
  if (v == null) return null;
  if (typeof v === "string") {
    const t = v.trim();
    return t || null;
  }
  try {
    return JSON.stringify(v);
  } catch (_) {
    return null;
  }
}

function chunkArray(values, size = 400) {
  const list = Array.isArray(values) ? values : [];
  const chunkSize = Math.max(1, Number(size) || 400);
  const chunks = [];
  for (let i = 0; i < list.length; i += chunkSize) {
    chunks.push(list.slice(i, i + chunkSize));
  }
  return chunks;
}

function maxIsoText(values) {
  const list = Array.isArray(values) ? values : [values];
  let best = null;
  for (const value of list) {
    const raw = toNullStr(value);
    if (!raw) continue;
    if (!best || raw > best) best = raw;
  }
  return best;
}

function hashReceiptUploadToken(token) {
  return crypto
    .createHash("sha256")
    .update(String(token || ""))
    .digest("hex");
}

function mapReceiptUploadLinkRow(r) {
  if (!r) return null;
  return {
    id: toNum(r.id),
    clientId: toNum(r.client_id),
    tokenHash: toStr(r.token_hash).toLowerCase(),
    status: toStr(r.status || "active"),
    createdAt: toStr(r.created_at || ""),
    lastUsedAt: toNullStr(r.last_used_at),
    expiresAt: toNullStr(r.expires_at),
    metadata: parseJsonObjectOrNull(r.metadata),
    updatedAt: toStr(r.updated_at || ""),
  };
}

function mapReceiptUploadAuditRow(r) {
  if (!r) return null;
  return {
    id: toNum(r.id),
    linkId: r.link_id == null ? null : toNum(r.link_id),
    clientId: r.client_id == null ? null : toNum(r.client_id),
    eventType: toStr(r.event_type || ""),
    filename: toStr(r.filename || ""),
    mimeType: toStr(r.mime_type || ""),
    sizeBytes: r.size_bytes == null ? null : toNum(r.size_bytes),
    objectKey: toStr(r.object_key || ""),
    checksum: toStr(r.checksum || ""),
    ip: toStr(r.ip || ""),
    userAgent: toStr(r.user_agent || ""),
    createdAt: toStr(r.created_at || ""),
    metadata: parseJsonObjectOrNull(r.metadata),
  };
}

function mapReceiptUploadGrantRow(r) {
  if (!r) return null;
  return {
    id: toNum(r.id),
    linkId: toNum(r.link_id),
    clientId: toNum(r.client_id),
    grantTokenHash: toStr(r.grant_token_hash).toLowerCase(),
    status: toStr(r.status || "issued"),
    maxSizeBytes: toNum(r.max_size_bytes, 0),
    allowedMimeCsv: toStr(r.allowed_mime_csv || ""),
    expiresAt: toStr(r.expires_at || ""),
    createdAt: toStr(r.created_at || ""),
    confirmedAt: toNullStr(r.confirmed_at),
    confirmChecksum: toStr(r.confirm_checksum || ""),
    confirmObjectKey: toStr(r.confirm_object_key || ""),
    ip: toStr(r.ip || ""),
    userAgent: toStr(r.user_agent || ""),
    metadata: parseJsonObjectOrNull(r.metadata),
  };
}

function mapReceiptUploadActivityReceiptRow(r) {
  if (!r) return null;
  return {
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    filename: toStr(r.filename || ""),
    mimeType: toStr(r.mimeType || ""),
    createdAt: toStr(r.createdAt || ""),
    competenceMonth: toNullStr(r.competenceMonth),
    reviewStatus: toStr(r.reviewStatus || "pending_review"),
    replacedAt: toNullStr(r.replacedAt),
    replacementCount:
      r.replacementCount == null ? 0 : Math.max(0, toNum(r.replacementCount, 0)),
  };
}

function getReceiptUploadActivityStage(activity) {
  if (!activity || typeof activity !== "object") return "never_used";
  if (Number(activity.receiptCount || 0) > 0 || activity.uploadCompletedAt) {
    return "uploaded";
  }
  if (activity.uploadConfirmedAt || activity.uploadInitIssuedAt) {
    return "upload_started";
  }
  if (activity.lastUsedAt || activity.lastAuditAt) return "opened";
  return "never_used";
}

function buildReceiptUploadActivitySummary({
  clientId,
  linkRow,
  auditRow,
  latestReceiptRow,
  receiptCount,
}) {
  const link = linkRow ? mapReceiptUploadLinkRow(linkRow) : null;
  const latestReceipt = latestReceiptRow
    ? mapReceiptUploadActivityReceiptRow(latestReceiptRow)
    : null;
  const normalizedReceiptCount = Math.max(
    latestReceipt ? 1 : 0,
    Number.isFinite(Number(receiptCount)) ? Number(receiptCount) : 0,
  );
  const lastUsedAt = link ? toNullStr(link.lastUsedAt) : null;
  const lastAuditAt = auditRow ? toNullStr(auditRow.lastAuditAt) : null;
  const uploadInitIssuedAt = auditRow ? toNullStr(auditRow.uploadInitIssuedAt) : null;
  const uploadConfirmedAt = auditRow ? toNullStr(auditRow.uploadConfirmedAt) : null;
  const latestReceiptCreatedAt = latestReceipt ? toNullStr(latestReceipt.createdAt) : null;
  const uploadCompletedAt = maxIsoText([
    auditRow ? auditRow.uploadCompletedAt : null,
    latestReceiptCreatedAt,
  ]);
  const uploadReplacedAt = maxIsoText([
    auditRow ? auditRow.uploadReplacedAt : null,
    latestReceipt ? latestReceipt.replacedAt : null,
  ]);

  const summary = {
    clientId: Number(clientId),
    hasLink: !!link,
    linkId: link ? Number(link.id) : null,
    linkStatus: link ? String(link.status || "active") : "missing",
    linkCreatedAt: link ? toNullStr(link.createdAt) : null,
    linkUpdatedAt: link ? toNullStr(link.updatedAt) : null,
    lastUsedAt,
    lastAuditAt,
    uploadInitIssuedAt,
    uploadConfirmedAt,
    uploadCompletedAt,
    uploadReplacedAt,
    receiptCount: normalizedReceiptCount,
    latestReceipt,
    latestReceiptCreatedAt,
    lastActivityAt: maxIsoText([lastUsedAt, lastAuditAt, latestReceiptCreatedAt]),
  };

  summary.isLinkDisabled =
    summary.hasLink && String(summary.linkStatus || "active") !== "active";
  summary.hasOpened = !!summary.lastUsedAt;
  summary.hasUploadAttempt = !!(
    summary.uploadInitIssuedAt || summary.uploadConfirmedAt
  );
  summary.hasUploaded = !!(
    summary.receiptCount > 0 || summary.uploadCompletedAt
  );
  summary.stage = getReceiptUploadActivityStage(summary);
  return summary;
}

async function getReceiptUploadLinkRowByHash(tokenHash) {
  const result = await exec(
    `SELECT l.*, c.fullName AS client_full_name, c.phone AS client_phone, c.email AS client_email
     FROM receipt_upload_links l
     LEFT JOIN clients c ON c.id = l.client_id
     WHERE l.token_hash = ?
     ORDER BY l.id DESC
     LIMIT 1`,
    [String(tokenHash || "").trim().toLowerCase()],
  );
  if (!result.rows.length) return null;
  return result.rows[0];
}

async function upsertReceiptUploadLinkFromTokenRaw(clientId, token, opts = {}) {
  const resolvedClientId = Number(clientId);
  const rawToken = String(token || "").trim();
  if (!Number.isFinite(resolvedClientId) || resolvedClientId <= 0 || !rawToken) {
    return null;
  }

  const tokenHash = hashReceiptUploadToken(rawToken);
  const existing = await getReceiptUploadLinkRowByHash(tokenHash);
  const now = new Date().toISOString();
  if (existing) {
    await exec(
      `UPDATE receipt_upload_links
       SET client_id = ?, updated_at = ?, metadata = COALESCE(?, metadata)
       WHERE id = ?`,
      [
        resolvedClientId,
        now,
        toJsonTextOrNull(opts.metadata),
        Number(existing.id),
      ],
    );
  } else {
    try {
      await exec(
        `INSERT INTO receipt_upload_links(
          client_id, token_hash, status, created_at, last_used_at, expires_at, metadata, updated_at
        ) VALUES(?, ?, ?, ?, NULL, NULL, ?, ?)`,
        [
          resolvedClientId,
          tokenHash,
          String(opts.status || "active"),
          now,
          toJsonTextOrNull(opts.metadata),
          now,
        ],
      );
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
    }
  }

  const linked = await getReceiptUploadLinkRowByHash(tokenHash);
  if (!linked) return null;
  const mapped = mapReceiptUploadLinkRow(linked);
  return {
    ...mapped,
    client: linked.client_full_name
      ? {
          id: mapped.clientId,
          fullName: toStr(linked.client_full_name).trim(),
          phone: toStr(linked.client_phone, ""),
          email: toStr(linked.client_email, ""),
        }
      : null,
  };
}

async function backfillLegacyReceiptUploadLinks() {
  const rows = (
    await exec(
      "SELECT id, uploadToken FROM clients WHERE uploadToken IS NOT NULL AND TRIM(uploadToken) != ''",
    )
  ).rows;
  for (const row of rows) {
    const clientId = Number(row.id);
    const token = String(row.uploadToken || "").trim();
    if (!Number.isFinite(clientId) || clientId <= 0 || !token) continue;
    await upsertReceiptUploadLinkFromTokenRaw(clientId, token, {
      status: "active",
      metadata: { source: "legacy_backfill", neverExpires: true, tokenVersion: "v1" },
    });
  }
}

async function readDb(opts = {}) {
  await ensureDb();
  const includeReceiptFiles = !!(opts && opts.includeReceiptFiles === true);

  const snapshotQueries = [
    { sql: "SELECT key, nextId FROM meta_nextids", args: [] },
    { sql: "SELECT * FROM users ORDER BY id", args: [] },
    { sql: "SELECT * FROM clients ORDER BY id", args: [] },
    { sql: "SELECT * FROM sessions ORDER BY id", args: [] },
    { sql: "SELECT * FROM enrollments ORDER BY id", args: [] },
    { sql: "SELECT * FROM payments ORDER BY id", args: [] },
    { sql: "SELECT * FROM client_renewals ORDER BY id", args: [] },
    { sql: includeReceiptFiles
        ? "SELECT * FROM payment_receipts ORDER BY id"
        : `SELECT
             id, clientId, filename, mimeType, note, createdAt,
             competenceMonth, reviewStatus, reviewReason, linkedPaymentId,
             transferDate, transferDateConfidence, amountCentsExtracted, amountConfidence,
             extractionConfidence, extractionMethod, extractionRawText, extractionError,
             extractionMetadata, extractedAt, manualTransferDate, manualAmountCents,
             verifiedAt, verifiedByUserId, updatedAt,
             aiAnalysisStatus, aiAnalysisAt, aiExtractionJson, aiConfidence, aiError, aiIdempotencyKey,
             replacedAt, replacementCount
           FROM payment_receipts
           ORDER BY id`, args: [] },
    { sql: `SELECT
         id, receiptId, paymentId, createdAt, createdByUserId, createdByUsername
       FROM payment_receipt_links
       ORDER BY id`, args: [] },
    { sql: "SELECT * FROM receipt_upload_links ORDER BY id", args: [] },
    { sql: "SELECT * FROM receipt_upload_audit ORDER BY id", args: [] },
    { sql: "SELECT * FROM receipt_upload_grants ORDER BY id", args: [] },
    { sql: includeReceiptFiles
        ? "SELECT * FROM receipt_shared_submissions ORDER BY id"
        : `SELECT
             id, status, filename, mimeType, NULL AS fileBase64, fileSha256,
             fileSize, note, competenceMonth, replaceExisting,
             nameNotOnDocument, declaredClientName, detectedPayerName,
             payerNameConfidence, matchStatus, matchConfidence, matchReason,
             candidateClients, extractionJson, matchedClientId, receiptId,
             error, ip, userAgent, createdAt, updatedAt, reviewedAt, leaseAt, retryAt, analysisAttempts,
             reviewedByUserId, reviewedByUsername
           FROM receipt_shared_submissions
           ORDER BY id`, args: [] },
    { sql: "SELECT value FROM app_bootstrap WHERE key = 'receipt_shared_upload_token_v1' LIMIT 1", args: [] },
    { sql: "SELECT * FROM receipts ORDER BY id", args: [] },
    { sql: "SELECT * FROM push_subscriptions ORDER BY id", args: [] },
    { sql: "SELECT * FROM google_calendar_auth ORDER BY userId", args: [] },
    { sql: "SELECT reference, receiptId FROM receipt_transfer_refs", args: [] },
  ];
  const snapshotTables = ['meta_nextids', 'users', 'clients', 'sessions', 'enrollments', 'payments', 'client_renewals', 'payment_receipts', 'payment_receipt_links', 'receipt_upload_links', 'receipt_upload_audit', 'receipt_upload_grants', 'receipt_shared_submissions', 'app_bootstrap', 'receipts', 'push_subscriptions', 'google_calendar_auth', 'receipt_transfer_refs'];
  const selectedTables = Array.isArray(opts.tables) ? new Set(opts.tables) : null;
  const selectedIndexes = snapshotQueries.map((_, index) => index)
    .filter(index => !selectedTables || selectedTables.has(snapshotTables[index]) || index === 0);
  const selectedResults = await getClient().batch(selectedIndexes.map(index => snapshotQueries[index]), 'read');
  const snapshotResults = snapshotQueries.map(() => ({ rows: [] }));
  selectedIndexes.forEach((index, offset) => { snapshotResults[index] = selectedResults[offset]; });

  const metaRows = snapshotResults[0].rows;
  const nextIds = {};
  for (const r of metaRows) {
    nextIds[String(r.key)] = toNum(r.nextId, 1);
  }

  for (const index of selectedIndexes) {
    const key = snapshotTables[index];
    if (!Object.prototype.hasOwnProperty.call(nextIds, key)) continue;
    for (const row of snapshotResults[index].rows) {
      nextIds[key] = Math.max(nextIds[key], toNum(row.id, 0) + 1);
    }
  }

  const usersRows = snapshotResults[1].rows;
  const users = usersRows.map((u) => ({
    id: toNum(u.id),
    username: toStr(u.username),
    passwordHash: toStr(u.passwordHash),
    role: toStr(u.role || "staff"),
    createdAt: toStr(u.createdAt),
  }));

  const clientsRows = snapshotResults[2].rows;
  const clients = clientsRows.map((c) => ({
    id: toNum(c.id),
    fullName: toStr(c.fullName).trim(),
    phone: toStr(c.phone, ""),
    email: toStr(c.email, ""),
    status: toStr(c.status, ""),
    trialType: toStr(c.trialType, ""),
    service: toStr(c.service, ""),
    instructor: toStr(c.instructor, ""),
    planKind: toStr(c.planKind, ""),
    startDate: toStr(c.startDate, ""),
    endDate: toStr(c.endDate, ""),
    packageTotal: toNum(c.packageTotal, 0),
    packageRemaining: toNum(c.packageRemaining, 0),
    weeklyFrequency: toNum(c.weeklyFrequency, 0),
    notes: toStr(c.notes, ""),
    statusReason: toNullStr(c.statusReason),
    statusChangedAt: toNullStr(c.statusChangedAt),
    statusChangedByUserId:
      c.statusChangedByUserId == null ? null : toNum(c.statusChangedByUserId),
    statusChangedByUsername: toNullStr(c.statusChangedByUsername),

    lastContactedAt: toNullStr(c.lastContactedAt),
    snoozedUntil: toNullStr(c.snoozedUntil),
    nextFollowupDate: toStr(c.nextFollowupDate, ""),

    uploadToken: toNullStr(c.uploadToken),
    createdAt: toNullStr(c.createdAt),
    updatedAt: toNullStr(c.updatedAt),
  }));

  const sessionsRows = snapshotResults[3].rows;
  const sessions = sessionsRows.map((s) => ({
    id: toNum(s.id),
    date: toStr(s.date),
    startTime: toStr(s.startTime),
    endTime: toStr(s.endTime),
    service: toStr(s.service),
    instructor: toStr(s.instructor),
    capacity: toNum(s.capacity, 0),
    notes: toStr(s.notes, ""),
    coursePresetId:
      s.coursePresetId == null ? null : toNum(s.coursePresetId),

    googleEventId: toNullStr(s.googleEventId),
    googleCalendarId: toNullStr(s.googleCalendarId),
    googleUpdatedAt: toNullStr(s.googleUpdatedAt),

    createdAt: toNullStr(s.createdAt),
  }));

  const enrollRows = snapshotResults[4].rows;
  const enrollments = enrollRows.map((e) => ({
    id: toNum(e.id),
    sessionId: toNum(e.sessionId),
    clientId: toNum(e.clientId),
    status: toStr(e.status, "booked"),
    packageUsed: !!toNum(e.packageUsed, 0),
    needsCredit: !!toNum(e.needsCredit, 0),
    createdAt: toNullStr(e.createdAt),
    updatedAt: toNullStr(e.updatedAt),
  }));

  const payRows = snapshotResults[5].rows;
  const payments = payRows.map((p) => ({
    id: toNum(p.id),
    clientId: p.clientId === null ? null : toNum(p.clientId),
    date: toStr(p.date),
    competenceMonth: normalizePaymentMonth(p.competenceMonth),
    amountCents: toNum(p.amountCents, 0),
    method: toStr(p.method, ""),
    service: toStr(p.service, ""),
    instructor: toStr(p.instructor, ""),
    notes: toStr(p.notes, ""),
    idempotencyToken: toNullStr(p.idempotencyToken),
    priceItemKey: toNullStr(p.priceItemKey),
    priceItemLabel: toNullStr(p.priceItemLabel),
    createdAt: toNullStr(p.createdAt),
  }));

  const renewRows = snapshotResults[6].rows;
  const clientRenewals = renewRows.map((r) => ({
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    source: toStr(r.source, ""),
    paymentId: r.paymentId == null ? null : toNum(r.paymentId),
    months: toNum(r.months, 1),
    gapPolicy: toNullStr(r.gapPolicy),
    oldEndDate: toStr(r.oldEndDate, ""),
    newEndDate: toStr(r.newEndDate, ""),
    oldStatus: toStr(r.oldStatus, ""),
    newStatus: toStr(r.newStatus, ""),
    oldTrialType: toStr(r.oldTrialType, ""),
    newTrialType: toStr(r.newTrialType, ""),
    userId: r.userId == null ? null : toNum(r.userId),
    username: toStr(r.username, ""),
    cancelledAt: toNullStr(r.cancelledAt),
    cancelledPaymentId: r.cancelledPaymentId == null ? null : toNum(r.cancelledPaymentId),
    paymentSnapshot: toNullStr(r.paymentSnapshot),
    note: toStr(r.note, ""),
    createdAt: toStr(r.createdAt, ""),
  }));

  // Payment receipts: evita di caricare i blob fileBase64 salvo casi espliciti.
  const receiptRows = snapshotResults[7].rows;
  const paymentReceipts = receiptRows.map((r) => ({
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    filename: toStr(r.filename),
    mimeType: toStr(r.mimeType),
    fileBase64: includeReceiptFiles ? toStr(r.fileBase64) : null,
    note: toStr(r.note, ""),
    createdAt: toStr(r.createdAt),
    competenceMonth: toNullStr(r.competenceMonth),
    reviewStatus: toStr(r.reviewStatus || "pending_review"),
    reviewReason: toStr(r.reviewReason || ""),
    linkedPaymentId:
      r.linkedPaymentId == null ? null : toNum(r.linkedPaymentId),
    transferDate: toNullStr(r.transferDate),
    transferDateConfidence:
      r.transferDateConfidence == null
        ? null
        : Number.isFinite(Number(r.transferDateConfidence))
          ? Number(r.transferDateConfidence)
          : null,
    amountCentsExtracted:
      r.amountCentsExtracted == null ? null : toNum(r.amountCentsExtracted),
    amountConfidence:
      r.amountConfidence == null
        ? null
        : Number.isFinite(Number(r.amountConfidence))
          ? Number(r.amountConfidence)
          : null,
    extractionConfidence:
      r.extractionConfidence == null
        ? null
        : Number.isFinite(Number(r.extractionConfidence))
          ? Number(r.extractionConfidence)
          : null,
    extractionMethod: toStr(r.extractionMethod || ""),
    extractionRawText: toStr(r.extractionRawText || ""),
    extractionError: toStr(r.extractionError || ""),
    extractionMetadata: parseJsonObjectOrNull(r.extractionMetadata),
    extractedAt: toNullStr(r.extractedAt),
    manualTransferDate: toNullStr(r.manualTransferDate),
    manualAmountCents:
      r.manualAmountCents == null ? null : toNum(r.manualAmountCents),
    verifiedAt: toNullStr(r.verifiedAt),
    verifiedByUserId:
      r.verifiedByUserId == null ? null : toNum(r.verifiedByUserId),
    updatedAt: toNullStr(r.updatedAt),
    aiAnalysisStatus: toStr(r.aiAnalysisStatus || "pending"),
    aiAnalysisAt: toNullStr(r.aiAnalysisAt),
    aiExtractionJson: parseJsonObjectOrNull(r.aiExtractionJson),
    aiConfidence:
      r.aiConfidence == null
        ? null
        : Number.isFinite(Number(r.aiConfidence))
          ? Number(r.aiConfidence)
          : null,
    aiError: toStr(r.aiError || ""),
    aiIdempotencyKey: toNullStr(r.aiIdempotencyKey),
    replacedAt: toNullStr(r.replacedAt),
    replacementCount:
      r.replacementCount == null ? 0 : Math.max(0, toNum(r.replacementCount, 0)),
  }));

  const paymentReceiptLinksRows = snapshotResults[8].rows;
  const paymentReceiptLinks = paymentReceiptLinksRows.map((r) => ({
    id: toNum(r.id),
    receiptId: toNum(r.receiptId),
    paymentId: toNum(r.paymentId),
    createdAt: toStr(r.createdAt || ""),
    createdByUserId:
      r.createdByUserId == null ? null : toNum(r.createdByUserId),
    createdByUsername: toStr(r.createdByUsername || ""),
  }));

  const receiptUploadLinksRows = snapshotResults[9].rows;
  const receiptUploadLinks = receiptUploadLinksRows
    .map((r) => mapReceiptUploadLinkRow(r))
    .filter(Boolean);

  const receiptUploadAuditRows = snapshotResults[10].rows;
  const receiptUploadAudit = receiptUploadAuditRows
    .map((r) => mapReceiptUploadAuditRow(r))
    .filter(Boolean);

  const receiptUploadGrantsRows = snapshotResults[11].rows;
  const receiptUploadGrants = receiptUploadGrantsRows
    .map((r) => mapReceiptUploadGrantRow(r))
    .filter(Boolean);

  const sharedSubmissionRows = snapshotResults[12].rows;
  const receiptSharedSubmissions = sharedSubmissionRows.map((r) => ({
    id: toNum(r.id),
    leaseAt: toNullStr(r.leaseAt),
    retryAt: toNullStr(r.retryAt),
    analysisAttempts: toNum(r.analysisAttempts, 0),
    status: toStr(r.status || "needs_review"),
    filename: toStr(r.filename),
    mimeType: toStr(r.mimeType),
    fileBase64: includeReceiptFiles ? toStr(r.fileBase64) : null,
    fileSha256: toStr(r.fileSha256),
    fileSize: toNum(r.fileSize, 0),
    note: toStr(r.note, ""),
    competenceMonth: toStr(r.competenceMonth, ""),
    replaceExisting: !!toNum(r.replaceExisting, 0),
    nameNotOnDocument: !!toNum(r.nameNotOnDocument, 0),
    declaredClientName: toStr(r.declaredClientName, ""),
    detectedPayerName: toStr(r.detectedPayerName, ""),
    payerNameConfidence:
      r.payerNameConfidence == null ? null : Number(r.payerNameConfidence),
    matchStatus: toStr(r.matchStatus, ""),
    matchConfidence:
      r.matchConfidence == null ? null : Number(r.matchConfidence),
    matchReason: toStr(r.matchReason, ""),
    candidateClients: parseJsonArrayOrEmpty(r.candidateClients),
    extraction: parseJsonObjectOrNull(r.extractionJson),
    matchedClientId:
      r.matchedClientId == null ? null : toNum(r.matchedClientId),
    receiptId: r.receiptId == null ? null : toNum(r.receiptId),
    error: toStr(r.error, ""),
    ip: toStr(r.ip, ""),
    userAgent: toStr(r.userAgent, ""),
    createdAt: toStr(r.createdAt, ""),
    updatedAt: toStr(r.updatedAt, ""),
    reviewedAt: toNullStr(r.reviewedAt),
    reviewedByUserId:
      r.reviewedByUserId == null ? null : toNum(r.reviewedByUserId),
    reviewedByUsername: toStr(r.reviewedByUsername, ""),
  }));

  const sharedTokenRows = snapshotResults[13].rows;
  const sharedReceiptUploadToken = sharedTokenRows.length
    ? toStr(sharedTokenRows[0].value, "")
    : "";

  const receiptsRows = snapshotResults[14].rows;
  const receipts = receiptsRows.map((r) => ({
    id: toNum(r.id),
    year: toNum(r.year),
    seq: toNum(r.seq),
    number: toStr(r.number),
    issuedAt: toStr(r.issued_at),
    paymentId: r.payment_id == null ? null : toNum(r.payment_id),
    clientId: r.client_id == null ? null : toNum(r.client_id),
    clientName: toStr(r.client_name),
    clientPhone: toStr(r.client_phone, ""),
    clientEmail: toStr(r.client_email, ""),
    amountCents: toNum(r.amount_cents, 0),
    method: toStr(r.method, ""),
    paidAt: toStr(r.paid_at, ""),
    description: toStr(r.description),
    bolloCents: toNum(r.bollo_cents, 0),
    bolloRequired: !!toNum(r.bollo_required, 0),
    notes: toStr(r.notes, ""),
    publicTokenHash: toStr(r.public_token_hash),
    createdAt: toStr(r.created_at),
    createdBy: toStr(r.created_by, ""),
    revokedAt: toNullStr(r.revoked_at),
  }));

  const psRows = snapshotResults[15].rows;
  const pushSubscriptions = psRows.map((p) => ({
    id: toNum(p.id),
    userId: toNum(p.userId),
    endpoint: toStr(p.endpoint),
    p256dh: toStr(p.p256dh),
    auth: toStr(p.auth),
    userAgent: toStr(p.userAgent || ""),
    createdAt: toStr(p.createdAt),
    updatedAt: toStr(p.updatedAt),
  }));

  // Google Calendar auth
  const gRows = snapshotResults[16].rows;
  const googleCalendarAuth = gRows.map((r) => ({
    userId: toNum(r.userId),
    refreshToken: toStr(r.refreshToken),
    scope: toStr(r.scope, ""),
    tokenType: toStr(r.tokenType, ""),
    calendarId: toStr(r.calendarId || "primary", "primary"),
    syncToken: toNullStr(r.syncToken),
    lastImportedAt: toNullStr(r.lastImportedAt),
    createdAt: toStr(r.createdAt),
    updatedAt: toStr(r.updatedAt),
  }));

  const snapshot = {
    meta: { nextIds, sharedReceiptUploadToken },
    users,
    clients,
    sessions,
    enrollments,
    payments,
    clientRenewals,
    paymentReceipts,
    paymentReceiptLinks,
    receiptUploadLinks,
    receiptUploadAudit,
    receiptUploadGrants,
    receiptSharedSubmissions,
    receiptTransferRefs: snapshotResults[17].rows.map(r => ({ reference: toStr(r.reference), receiptId: toNum(r.receiptId) })),
    receipts,
    pushSubscriptions,
    googleCalendarAuth,
  };
  _snapshotBaselines.set(snapshot, buildSnapshotStatements(snapshot));
  return snapshot;
}

// Serialize the legacy snapshot format; ordinary writes apply only its delta.
function buildSnapshotStatements(dbObj) {
    const meta = (dbObj && dbObj.meta && dbObj.meta.nextIds) || {};
    const users = Array.isArray(dbObj.users) ? dbObj.users : [];
    const clients = Array.isArray(dbObj.clients) ? dbObj.clients : [];
    const sessions = Array.isArray(dbObj.sessions) ? dbObj.sessions : [];
    const enrollments = Array.isArray(dbObj.enrollments) ? dbObj.enrollments : [];
    const payments = Array.isArray(dbObj.payments) ? dbObj.payments : [];
    const clientRenewals = Array.isArray(dbObj.clientRenewals)
      ? dbObj.clientRenewals
      : [];
    const paymentReceipts = Array.isArray(dbObj.paymentReceipts)
      ? dbObj.paymentReceipts
      : [];
    const paymentReceiptLinks = Array.isArray(dbObj.paymentReceiptLinks)
      ? dbObj.paymentReceiptLinks
      : [];
    const receiptUploadLinks = Array.isArray(dbObj.receiptUploadLinks)
      ? dbObj.receiptUploadLinks
      : [];
    const receiptUploadAudit = Array.isArray(dbObj.receiptUploadAudit)
      ? dbObj.receiptUploadAudit
      : [];
    const receiptUploadGrants = Array.isArray(dbObj.receiptUploadGrants)
      ? dbObj.receiptUploadGrants
      : [];
    const receiptSharedSubmissions = Array.isArray(
      dbObj.receiptSharedSubmissions,
    )
      ? dbObj.receiptSharedSubmissions
      : [];
    const sharedReceiptUploadToken = toStr(
      dbObj &&
        dbObj.meta &&
        dbObj.meta.sharedReceiptUploadToken
        ? dbObj.meta.sharedReceiptUploadToken
        : "",
      "",
    ).trim();
    const receipts = Array.isArray(dbObj.receipts) ? dbObj.receipts : [];
    const pushSubscriptions = Array.isArray(dbObj.pushSubscriptions)
      ? dbObj.pushSubscriptions
      : [];
    const googleCalendarAuth = Array.isArray(dbObj.googleCalendarAuth)
      ? dbObj.googleCalendarAuth
      : [];

    const statements = [];

    // wipe (ordine coerente con FK)
    statements.push({ sql: "DELETE FROM enrollments", args: [] });
    statements.push({ sql: "DELETE FROM client_renewals", args: [] });
    statements.push({ sql: "DELETE FROM receipt_upload_grants", args: [] });
    statements.push({ sql: "DELETE FROM receipt_upload_audit", args: [] });
    statements.push({ sql: "DELETE FROM receipt_upload_links", args: [] });
    statements.push({ sql: "DELETE FROM receipt_transfer_refs", args: [] });
    statements.push({ sql: "DELETE FROM receipt_shared_submissions", args: [] });
    statements.push({ sql: "DELETE FROM payment_receipt_links", args: [] });
    statements.push({ sql: "DELETE FROM payment_receipts", args: [] });
    statements.push({ sql: "DELETE FROM receipts", args: [] });
    statements.push({ sql: "DELETE FROM payments", args: [] });
    statements.push({ sql: "DELETE FROM sessions", args: [] });
    statements.push({ sql: "DELETE FROM clients", args: [] });
    statements.push({ sql: "DELETE FROM google_calendar_auth", args: [] });
    statements.push({ sql: "DELETE FROM push_subscriptions", args: [] });
    statements.push({ sql: "DELETE FROM users", args: [] });
    statements.push({ sql: "DELETE FROM meta_nextids", args: [] });

    // meta
    for (const [k, v] of Object.entries(meta)) {
      statements.push({
        sql: "INSERT INTO meta_nextids(key, nextId) VALUES(?, ?)",
        args: [String(k), toNum(v, 1)],
      });
    }
    // re-inserisce default keys se mancanti
    for (const k of [
      "users",
      "clients",
      "sessions",
      "enrollments",
      "payments",
      "push_subscriptions",
      "payment_receipts",
    ]) {
      statements.push({
        sql: "INSERT OR IGNORE INTO meta_nextids(key, nextId) VALUES(?, ?)",
        args: [String(k), 1],
      });
    }

    // users
    for (const u of users) {
      statements.push({
        sql: `
        INSERT INTO users(id, username, passwordHash, role, createdAt)
        VALUES(?, ?, ?, ?, ?)
      `,
        args: [
          toNum(u.id),
          toStr(u.username),
          toStr(u.passwordHash),
          toStr(u.role || "staff"),
          toStr(u.createdAt || new Date().toISOString()),
        ],
      });
    }

    // google_calendar_auth (dopo users)
    for (const g of googleCalendarAuth) {
      statements.push({
        sql: `
        INSERT INTO google_calendar_auth(
          userId, refreshToken, scope, tokenType, calendarId, syncToken,
          lastImportedAt, createdAt, updatedAt
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(g.userId),
          toStr(g.refreshToken),
          toStr(g.scope || ""),
          toStr(g.tokenType || ""),
          toStr(g.calendarId || "primary"),
          toNullStr(g.syncToken),
          toNullStr(g.lastImportedAt),
          toStr(g.createdAt || new Date().toISOString()),
          toStr(g.updatedAt || new Date().toISOString()),
        ],
      });
    }

    // clients
    for (const c of clients) {
      statements.push({
        sql: `
        INSERT INTO clients(
          id, fullName, phone, email, status, trialType, service, instructor,
          planKind, startDate, endDate, packageTotal, packageRemaining, weeklyFrequency,
          notes, statusReason, statusChangedAt, statusChangedByUserId, statusChangedByUsername,
          lastContactedAt, snoozedUntil, nextFollowupDate, uploadToken, createdAt, updatedAt
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
        toNum(c.id),
        toStr(c.fullName).trim(),
        toStr(c.phone, ""),
        toStr(c.email, ""),
        toStr(c.status, ""),
        toStr(c.trialType, ""),
        toStr(c.service, ""),
        toStr(c.instructor, ""),
        toStr(c.planKind, ""),
        toStr(c.startDate, ""),
        toStr(c.endDate, ""),
        toNum(c.packageTotal, 0),
        toNum(c.packageRemaining, 0),
        toNum(c.weeklyFrequency, 0),
        toStr(c.notes, ""),
        toNullStr(c.statusReason),
        toNullStr(c.statusChangedAt),
        c.statusChangedByUserId == null ? null : toNum(c.statusChangedByUserId),
        toNullStr(c.statusChangedByUsername),
        toNullStr(c.lastContactedAt),
        toNullStr(c.snoozedUntil),
        toStr(c.nextFollowupDate, ""),
        toNullStr(c.uploadToken),
        toNullStr(c.createdAt),
        toNullStr(c.updatedAt),
        ],
      });
    }

    // sessions
    for (const s of sessions) {
      statements.push({
        sql: `
        INSERT INTO sessions(
          id, date, startTime, endTime, service, instructor, capacity, notes,
          coursePresetId, googleEventId, googleCalendarId, googleUpdatedAt, createdAt
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
        toNum(s.id),
        toStr(s.date),
        toStr(s.startTime),
        toStr(s.endTime),
        toStr(s.service),
        toStr(s.instructor),
        toNum(s.capacity, 0),
        toStr(s.notes, ""),
        s.coursePresetId == null ? null : toNum(s.coursePresetId),
        toNullStr(s.googleEventId),
        toNullStr(s.googleCalendarId),
        toNullStr(s.googleUpdatedAt),
        toNullStr(s.createdAt),
        ],
      });
    }

    // enrollments
    for (const e of enrollments) {
      statements.push({
        sql: `
        INSERT INTO enrollments(
          id, sessionId, clientId, status, packageUsed, needsCredit, createdAt, updatedAt
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
        toNum(e.id),
        toNum(e.sessionId),
        toNum(e.clientId),
        toStr(e.status, "booked"),
        e.packageUsed ? 1 : 0,
        e.needsCredit ? 1 : 0,
        toNullStr(e.createdAt),
        toNullStr(e.updatedAt),
        ],
      });
    }

    // payments
    for (const p of payments) {
      statements.push({
        sql: `
        INSERT INTO payments(
          id, clientId, date, competenceMonth, amountCents, method, service, instructor, notes, idempotencyToken, priceItemKey, priceItemLabel, createdAt
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
        toNum(p.id),
        p.clientId === null || p.clientId === undefined
          ? null
          : toNum(p.clientId),
        toStr(p.date),
        normalizePaymentMonth(p.competenceMonth),
        toNum(p.amountCents, 0),
        toStr(p.method, ""),
        toStr(p.service, ""),
        toStr(p.instructor, ""),
        toStr(p.notes, ""),
        toNullStr(p.idempotencyToken),
        toNullStr(p.priceItemKey),
        toNullStr(p.priceItemLabel),
        toNullStr(p.createdAt),
        ],
      });
    }

    // payment_receipts (dopo clients, per FK)
    for (const r of paymentReceipts) {
      statements.push({
        sql: `
        INSERT INTO payment_receipts(
          id, clientId, filename, mimeType, fileBase64, note, createdAt,
          competenceMonth, reviewStatus, reviewReason, linkedPaymentId,
          transferDate, transferDateConfidence, amountCentsExtracted, amountConfidence,
          extractionConfidence, extractionMethod, extractionRawText, extractionError,
          extractionMetadata, extractedAt, manualTransferDate, manualAmountCents,
          verifiedAt, verifiedByUserId, updatedAt,
          aiAnalysisStatus, aiAnalysisAt, aiExtractionJson, aiConfidence, aiError, aiIdempotencyKey,
          replacedAt, replacementCount
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(r.id),
          toNum(r.clientId),
          toStr(r.filename),
          toStr(r.mimeType),
          toStr(r.fileBase64),
          toStr(r.note, ""),
          toStr(r.createdAt || new Date().toISOString()),
          toNullStr(r.competenceMonth),
          toStr(r.reviewStatus || "pending_review"),
          toStr(r.reviewReason || ""),
          r.linkedPaymentId === null || r.linkedPaymentId === undefined
            ? null
            : toNum(r.linkedPaymentId),
          toNullStr(r.transferDate),
          r.transferDateConfidence === null ||
          r.transferDateConfidence === undefined ||
          !Number.isFinite(Number(r.transferDateConfidence))
            ? null
            : Number(r.transferDateConfidence),
          r.amountCentsExtracted === null || r.amountCentsExtracted === undefined
            ? null
            : toNum(r.amountCentsExtracted),
          r.amountConfidence === null ||
          r.amountConfidence === undefined ||
          !Number.isFinite(Number(r.amountConfidence))
            ? null
            : Number(r.amountConfidence),
          r.extractionConfidence === null ||
          r.extractionConfidence === undefined ||
          !Number.isFinite(Number(r.extractionConfidence))
            ? null
            : Number(r.extractionConfidence),
          toStr(r.extractionMethod || ""),
          toStr(r.extractionRawText || ""),
          toStr(r.extractionError || ""),
          toJsonTextOrNull(r.extractionMetadata),
          toNullStr(r.extractedAt),
          toNullStr(r.manualTransferDate),
          r.manualAmountCents === null || r.manualAmountCents === undefined
            ? null
            : toNum(r.manualAmountCents),
          toNullStr(r.verifiedAt),
          r.verifiedByUserId === null || r.verifiedByUserId === undefined
            ? null
            : toNum(r.verifiedByUserId),
          toNullStr(r.updatedAt),
          toStr(r.aiAnalysisStatus || "pending"),
          toNullStr(r.aiAnalysisAt),
          toJsonTextOrNull(r.aiExtractionJson),
          r.aiConfidence === null ||
          r.aiConfidence === undefined ||
          !Number.isFinite(Number(r.aiConfidence))
            ? null
            : Number(r.aiConfidence),
          toStr(r.aiError || ""),
          toNullStr(r.aiIdempotencyKey),
          toNullStr(r.replacedAt),
          r.replacementCount == null ? 0 : Math.max(0, toNum(r.replacementCount, 0)),
        ],
      });
    }

    // payment_receipt_links (dopo payment_receipts e payments, per FK)
    for (const r of paymentReceiptLinks) {
      statements.push({
        sql: `
        INSERT INTO payment_receipt_links(
          id, receiptId, paymentId, createdAt, createdByUserId, createdByUsername
        )
        VALUES(?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(r.id),
          toNum(r.receiptId),
          toNum(r.paymentId),
          toStr(r.createdAt || new Date().toISOString()),
          r.createdByUserId === null || r.createdByUserId === undefined
            ? null
            : toNum(r.createdByUserId),
          toStr(r.createdByUsername || ""),
        ],
      });
    }

    for (const ref of dbObj.receiptTransferRefs || []) {
      statements.push({
        sql: "INSERT INTO receipt_transfer_refs(reference,receiptId) VALUES(?,?)",
        args: [ref.reference, ref.receiptId],
      });
    }
    // inbox link unico (dopo clients, users e payment_receipts per le FK)
    for (const r of receiptSharedSubmissions) {
      statements.push({
        sql: `
        INSERT INTO receipt_shared_submissions(
          id, status, filename, mimeType, fileBase64, fileSha256, fileSize,
          note, competenceMonth, replaceExisting, nameNotOnDocument,
          declaredClientName, detectedPayerName, payerNameConfidence,
          matchStatus, matchConfidence, matchReason, candidateClients,
          extractionJson, matchedClientId, receiptId, error, ip, userAgent,
          createdAt, updatedAt, reviewedAt, reviewedByUserId, reviewedByUsername, leaseAt, retryAt, analysisAttempts
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(r.id),
          toStr(r.status || "needs_review"),
          toStr(r.filename),
          toStr(r.mimeType),
          toStr(r.fileBase64),
          toStr(r.fileSha256),
          toNum(r.fileSize, 0),
          toStr(r.note, ""),
          toStr(r.competenceMonth, ""),
          r.replaceExisting ? 1 : 0,
          r.nameNotOnDocument ? 1 : 0,
          toStr(r.declaredClientName, ""),
          toStr(r.detectedPayerName, ""),
          r.payerNameConfidence == null
            ? null
            : Number(r.payerNameConfidence),
          toStr(r.matchStatus, ""),
          r.matchConfidence == null ? null : Number(r.matchConfidence),
          toStr(r.matchReason, ""),
          toJsonTextOrNull(r.candidateClients || []),
          toJsonTextOrNull(r.extraction),
          r.matchedClientId == null ? null : toNum(r.matchedClientId),
          r.receiptId == null ? null : toNum(r.receiptId),
          toStr(r.error, ""),
          toStr(r.ip, ""),
          toStr(r.userAgent, ""),
          toStr(r.createdAt || new Date().toISOString()),
          toStr(r.updatedAt || new Date().toISOString()),
          toNullStr(r.reviewedAt),
          r.reviewedByUserId == null ? null : toNum(r.reviewedByUserId),
          toStr(r.reviewedByUsername, ""),
          toNullStr(r.leaseAt),
          toNullStr(r.retryAt),
          toNum(r.analysisAttempts, 0),
        ],
      });
    }

    // receipt_upload_links (dopo clients, per FK)
    for (const r of receiptUploadLinks) {
      statements.push({
        sql: `
        INSERT INTO receipt_upload_links(
          id, client_id, token_hash, status, created_at, last_used_at, expires_at, metadata, updated_at
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(r.id),
          toNum(r.clientId),
          toStr(r.tokenHash).toLowerCase(),
          toStr(r.status || "active"),
          toStr(r.createdAt || new Date().toISOString()),
          toNullStr(r.lastUsedAt),
          toNullStr(r.expiresAt),
          toJsonTextOrNull(r.metadata),
          toStr(r.updatedAt || new Date().toISOString()),
        ],
      });
    }

    // receipt_upload_audit (dopo links/clienti, per FK)
    for (const r of receiptUploadAudit) {
      statements.push({
        sql: `
        INSERT INTO receipt_upload_audit(
          id, link_id, client_id, event_type, filename, mime_type, size_bytes, object_key,
          checksum, ip, user_agent, created_at, metadata
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(r.id),
          r.linkId === null || r.linkId === undefined ? null : toNum(r.linkId),
          r.clientId === null || r.clientId === undefined
            ? null
            : toNum(r.clientId),
          toStr(r.eventType || ""),
          toStr(r.filename || ""),
          toStr(r.mimeType || ""),
          r.sizeBytes === null || r.sizeBytes === undefined
            ? null
            : toNum(r.sizeBytes),
          toStr(r.objectKey || ""),
          toStr(r.checksum || ""),
          toStr(r.ip || ""),
          toStr(r.userAgent || ""),
          toStr(r.createdAt || new Date().toISOString()),
          toJsonTextOrNull(r.metadata),
        ],
      });
    }

    // receipt_upload_grants (dopo links/clienti, per FK)
    for (const r of receiptUploadGrants) {
      statements.push({
        sql: `
        INSERT INTO receipt_upload_grants(
          id, link_id, client_id, grant_token_hash, status, max_size_bytes, allowed_mime_csv,
          expires_at, created_at, confirmed_at, confirm_checksum, confirm_object_key, ip, user_agent, metadata
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(r.id),
          toNum(r.linkId),
          toNum(r.clientId),
          toStr(r.grantTokenHash).toLowerCase(),
          toStr(r.status || "issued"),
          toNum(r.maxSizeBytes, 0),
          toStr(r.allowedMimeCsv || ""),
          toStr(r.expiresAt || new Date().toISOString()),
          toStr(r.createdAt || new Date().toISOString()),
          toNullStr(r.confirmedAt),
          toStr(r.confirmChecksum || ""),
          toStr(r.confirmObjectKey || ""),
          toStr(r.ip || ""),
          toStr(r.userAgent || ""),
          toJsonTextOrNull(r.metadata),
        ],
      });
    }

    // client_renewals (dopo clients e payments, per FK)
    for (const r of clientRenewals) {
      statements.push({
        sql: `
        INSERT INTO client_renewals(
          id, clientId, source, paymentId, months, gapPolicy, oldEndDate, newEndDate,
          oldStatus, newStatus, oldTrialType, newTrialType, userId, username, note, createdAt, cancelledAt, cancelledPaymentId, paymentSnapshot
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(r.id),
          toNum(r.clientId),
          toStr(r.source, ""),
          r.paymentId === null || r.paymentId === undefined
            ? null
            : toNum(r.paymentId),
          toNum(r.months, 1),
          toNullStr(r.gapPolicy),
          toStr(r.oldEndDate, ""),
          toStr(r.newEndDate, ""),
          toStr(r.oldStatus, ""),
          toStr(r.newStatus, ""),
          toStr(r.oldTrialType, ""),
          toStr(r.newTrialType, ""),
          r.userId === null || r.userId === undefined ? null : toNum(r.userId),
          toStr(r.username, ""),
          toStr(r.note, ""),
          toStr(r.createdAt || new Date().toISOString()),
          toNullStr(r.cancelledAt),
          r.cancelledPaymentId == null ? null : toNum(r.cancelledPaymentId),
          toNullStr(r.paymentSnapshot),
        ],
      });
    }

    for (const r of receipts) {
      statements.push({
        sql: `
        INSERT INTO receipts(
          id, year, seq, number, issued_at, payment_id, client_id, client_name,
          client_phone, client_email, amount_cents, method, paid_at, description,
          bollo_cents, bollo_required, notes, public_token_hash, created_at, created_by, revoked_at
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
          toNum(r.id),
          toNum(r.year),
          toNum(r.seq),
          toStr(r.number),
          toStr(r.issuedAt),
          r.paymentId === null || r.paymentId === undefined
            ? null
            : toNum(r.paymentId),
          r.clientId === null || r.clientId === undefined ? null : toNum(r.clientId),
          toStr(r.clientName),
          toStr(r.clientPhone, ""),
          toStr(r.clientEmail, ""),
          toNum(r.amountCents, 0),
          toStr(r.method, ""),
          toStr(r.paidAt, ""),
          toStr(r.description, ""),
          toNum(r.bolloCents, 0),
          r.bolloRequired ? 1 : 0,
          toStr(r.notes, ""),
          toStr(r.publicTokenHash),
          toStr(r.createdAt || new Date().toISOString()),
          toStr(r.createdBy, ""),
          toNullStr(r.revokedAt),
        ],
      });
    }

    // push_subscriptions (dopo users, per FK)
    for (const p of pushSubscriptions) {
      statements.push({
        sql: `
        INSERT INTO push_subscriptions(
          id, userId, endpoint, p256dh, auth, userAgent, createdAt, updatedAt
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      `,
        args: [
        toNum(p.id),
        toNum(p.userId),
        toStr(p.endpoint),
        toStr(p.p256dh),
        toStr(p.auth),
        toStr(p.userAgent || ""),
        toStr(p.createdAt || new Date().toISOString()),
        toStr(p.updatedAt || new Date().toISOString()),
        ],
      });
    }

    if (sharedReceiptUploadToken) {
      statements.push({
        sql: `INSERT INTO app_bootstrap(key, value, updatedAt)
              VALUES('receipt_shared_upload_token_v1', ?, ?)
              ON CONFLICT(key) DO UPDATE
              SET value = excluded.value, updatedAt = excluded.updatedAt`,
        args: [sharedReceiptUploadToken, new Date().toISOString()],
      });
    }


  return statements;
}

function indexSnapshotStatements(statements) {
  const rows = new Map();
  for (const statement of statements) {
    const match = statement.sql.match(/^\s*INSERT INTO (\w+)\s*\(([^)]+)\)/i);
    if (!match || match[1] === 'app_bootstrap') continue;
    const columns = match[2].split(',').map(column => column.trim());
    // All serialized tables have a single primary key in the first column.
    const table = match[1];
    const key = table + ':' + statement.args[0];
    rows.set(key, { table, columns, statement });
  }
  return rows;
}

function snapshotDelta(before, after) {
  const oldRows = indexSnapshotStatements(before);
  const newRows = indexSnapshotStatements(after);
  const statements = [];
  // Keep the original child-before-parent deletion order.
  for (const wipe of before.filter(st => /^DELETE FROM /i.test(st.sql))) {
    const table = wipe.sql.slice('DELETE FROM '.length);
    if (table === 'meta_nextids') continue;
    for (const [key, row] of oldRows) {
      if (row.table === table && !newRows.has(key)) {
        statements.push({ sql: 'DELETE FROM ' + table + ' WHERE ' + row.columns[0] + ' = ?', args: [row.statement.args[0]] });
      }
    }
  }
  // Updates patch only changed columns, preserving unrelated concurrent writes
  // and file blobs that were deliberately excluded from the read.
  for (const [key, row] of newRows) {
    const previous = oldRows.get(key);
    if (row.table === 'meta_nextids') {
      if (!previous || previous.statement.args[1] !== row.statement.args[1]) {
        statements.push({
          sql: 'INSERT INTO meta_nextids(key, nextId) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET nextId = MAX(meta_nextids.nextId, excluded.nextId)',
          args: row.statement.args,
        });
      }
      continue;
    }
    if (!previous) { statements.push(row.statement); continue; }
    const changed = row.columns.map((column, index) => ({ column, index }))
      .filter(({ index }) => index > 0 && row.statement.args[index] !== previous.statement.args[index]);
    if (!changed.length) continue;
    statements.push({
      sql: 'UPDATE ' + row.table + ' SET ' + changed.map(({ column }) => column + ' = ?').join(', ') + ' WHERE ' + row.columns[0] + ' = ?',
      args: [...changed.map(({ index }) => row.statement.args[index]), row.statement.args[0]],
    });
  }
  const token = after.find(st => st.sql.includes("VALUES('receipt_shared_upload_token_v1'"));
  const oldToken = before.find(st => st.sql.includes("VALUES('receipt_shared_upload_token_v1'"));
  if (token && (!oldToken || token.args[0] !== oldToken.args[0])) statements.push(token);
  return statements;
}

async function writeDb(dbObj, { beforeWrite } = {}) {
  const baseline = _snapshotBaselines.get(dbObj);
  // For ordinary writes, capture the intended edit before queuing.
  let after = beforeWrite ? null : buildSnapshotStatements(dbObj);
  const statements = () => baseline ? snapshotDelta(baseline, after) : after;
  const runWrite = async () => {
    await ensureDb();
    if (beforeWrite) {
      await promotionTransaction(async tx => {
        const draft = structuredClone(dbObj);
        await beforeWrite(tx, draft);
        after = buildSnapshotStatements(draft);
        for (const statement of statements()) await tx.execute(statement);
      });
    } else if (statements().length) {
      await getClient().batch(statements(), 'write');
    }
    _snapshotBaselines.set(dbObj, after);
  };
  _writeChain = _writeChain.then(runWrite, runWrite);
  return _writeChain;
}

function nextId(dbObj, key) {
  const id = (dbObj.meta && dbObj.meta.nextIds && dbObj.meta.nextIds[key]) || 1;
  if (!dbObj.meta) dbObj.meta = { nextIds: {} };
  if (!dbObj.meta.nextIds) dbObj.meta.nextIds = {};
  dbObj.meta.nextIds[key] = id + 1;
  return id;
}

// --------------- Direct SQL operations (fast, atomic) ---------------

async function insertPaymentRow(db, payment) {
  const result = await db.execute({
    sql: `INSERT INTO payments(
      clientId, date, competenceMonth, amountCents, method, service, instructor, notes,
      idempotencyToken, priceItemKey, priceItemLabel, createdAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    args: [
      payment.clientId === null || payment.clientId === undefined
        ? null
        : Number(payment.clientId),
      String(payment.date),
      normalizePaymentMonth(payment.competenceMonth),
      Number(payment.amountCents),
      String(payment.method || ""),
      String(payment.service || ""),
      String(payment.instructor || ""),
      String(payment.notes || ""),
      payment.idempotencyToken || null,
      payment.priceItemKey || null,
      payment.priceItemLabel || null,
      String(payment.createdAt || new Date().toISOString()),
    ],
  });
  return Number(result.rows[0].id);
}

async function insertPayment(payment) {
  await ensureDb();
  if (payment.promotionInstallmentId) return promotions.recordPromotionPayment(payment.promotionInstallmentId, payment, {
    actor: payment.actor, receiptId: payment.receiptId,
  });
  return insertPaymentRow(getClient(), payment);
}

async function findPaymentByIdempotencyToken(token) {
  if (!token) return null;
  await ensureDb();
  const result = await exec(
    "SELECT * FROM payments WHERE idempotencyToken = ? LIMIT 1",
    [String(token)],
  );
  return result.rows.length ? result.rows[0] : null;
}

async function getPaymentIdempotencyRow(key) {
  if (!key) return null;
  const result = await exec(
    "SELECT * FROM payment_idempotency WHERE idempotencyKey = ? LIMIT 1",
    [String(key)],
  );
  return result.rows.length ? result.rows[0] : null;
}

async function waitForPaymentIdempotency(key, requestHash, timeoutMs = 1200) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = await getPaymentIdempotencyRow(key);
    if (!row) return { status: "missing", paymentId: null };

    if (String(row.requestHash || "") !== String(requestHash || "")) {
      return { status: "conflict", paymentId: null };
    }

    if (row.paymentId != null) {
      return { status: "reused", paymentId: toNum(row.paymentId) };
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return { status: "processing", paymentId: null };
}

async function insertPaymentIdempotent({
  idempotencyKey,
  requestHash,
  payment,
}) {
  await ensureDb();

  const key = String(idempotencyKey || "").trim();
  if (!key) {
    return { status: "invalid", paymentId: null };
  }

  const hash = String(requestHash || "").trim();
  if (!hash) {
    return { status: "invalid", paymentId: null };
  }

  const now = new Date().toISOString();
  let ownsReservation = false;

  try {
    await exec(
      `INSERT INTO payment_idempotency(
        idempotencyKey, requestHash, paymentId, status, createdAt, updatedAt
      ) VALUES(?, ?, NULL, 'processing', ?, ?)`,
      [key, hash, now, now],
    );
    ownsReservation = true;
  } catch (e) {
    if (!isUniqueConstraintError(e)) throw e;
  }

  if (!ownsReservation) {
    const existingRow = await getPaymentIdempotencyRow(key);
    if (existingRow) {
      if (String(existingRow.requestHash || "") !== hash) {
        return { status: "conflict", paymentId: null };
      }

      if (existingRow.paymentId != null) {
        return { status: "reused", paymentId: toNum(existingRow.paymentId) };
      }
    }

    const existingPayment = await findPaymentByIdempotencyToken(key);
    if (existingPayment && existingPayment.id != null) {
      await exec(
        "UPDATE payment_idempotency SET paymentId = ?, status = 'completed', updatedAt = ? WHERE idempotencyKey = ?",
        [toNum(existingPayment.id), new Date().toISOString(), key],
      );
      return { status: "reused", paymentId: toNum(existingPayment.id) };
    }

    const waited = await waitForPaymentIdempotency(key, hash);
    if (waited.status === "reused") {
      return { status: "reused", paymentId: waited.paymentId };
    }
    if (waited.status === "conflict") {
      return { status: "conflict", paymentId: null };
    }

    try {
      await exec(
        "UPDATE payment_idempotency SET status = 'processing', updatedAt = ? WHERE idempotencyKey = ?",
        [new Date().toISOString(), key],
      );
      ownsReservation = true;
    } catch (_) {
      const fallbackWait = await waitForPaymentIdempotency(key, hash, 1600);
      if (fallbackWait.status === "reused") {
        return { status: "reused", paymentId: fallbackWait.paymentId };
      }
      if (fallbackWait.status === "conflict") {
        return { status: "conflict", paymentId: null };
      }
      return { status: "processing", paymentId: null };
    }
  }

  try {
    const paymentId = await insertPayment({
      ...payment,
      idempotencyToken: key,
    });

    await exec(
      "UPDATE payment_idempotency SET paymentId = ?, status = 'completed', updatedAt = ? WHERE idempotencyKey = ?",
      [Number(paymentId), new Date().toISOString(), key],
    );

    return { status: "created", paymentId: Number(paymentId) };
  } catch (e) {
    if (isUniqueConstraintError(e)) {
      const existing = await findPaymentByIdempotencyToken(key);
      if (existing && existing.id != null) {
        await exec(
          "UPDATE payment_idempotency SET paymentId = ?, status = 'completed', updatedAt = ? WHERE idempotencyKey = ?",
          [toNum(existing.id), new Date().toISOString(), key],
        );
        return { status: "reused", paymentId: toNum(existing.id) };
      }
    }

    await exec(
      "UPDATE payment_idempotency SET status = 'failed', updatedAt = ? WHERE idempotencyKey = ?",
      [new Date().toISOString(), key],
    );
    throw e;
  }
}

async function getPushSubscriptionsByRoles(roles) {
  await ensureDb();
  const input = Array.isArray(roles) ? roles : [];
  const safeRoles = input
    .map((r) => String(r || "").trim())
    .filter((r) => !!r);

  if (!safeRoles.length) return [];

  const placeholders = safeRoles.map(() => "?").join(", ");
  const result = await exec(
    `SELECT ps.id, ps.userId, ps.endpoint, ps.p256dh, ps.auth, ps.userAgent, ps.createdAt, ps.updatedAt
     FROM push_subscriptions ps
     INNER JOIN users u ON u.id = ps.userId
     WHERE u.role IN (${placeholders})
     ORDER BY ps.id`,
    safeRoles,
  );

  return result.rows.map((r) => ({
    id: toNum(r.id),
    userId: toNum(r.userId),
    endpoint: toStr(r.endpoint),
    p256dh: toStr(r.p256dh),
    auth: toStr(r.auth),
    userAgent: toStr(r.userAgent || ""),
    createdAt: toStr(r.createdAt || ""),
    updatedAt: toStr(r.updatedAt || ""),
  }));
}

async function findClientById(clientId) {
  await ensureDb();
  const result = await exec("SELECT * FROM clients WHERE id = ? LIMIT 1", [
    Number(clientId),
  ]);
  if (!result.rows.length) return null;
  const c = result.rows[0];
  return {
    id: toNum(c.id),
    fullName: toStr(c.fullName).trim(),
    phone: toStr(c.phone, ""),
    email: toStr(c.email, ""),
    status: toStr(c.status, ""),
    service: toStr(c.service, ""),
    instructor: toStr(c.instructor, ""),
    uploadToken: toNullStr(c.uploadToken),
  };
}

async function findClientByUploadToken(token) {
  if (!token) return null;
  await ensureDb();
  const result = await exec(
    "SELECT * FROM clients WHERE uploadToken = ? LIMIT 1",
    [String(token)],
  );
  if (!result.rows.length) return null;
  const c = result.rows[0];
  return {
    id: toNum(c.id),
    fullName: toStr(c.fullName).trim(),
    phone: toStr(c.phone, ""),
    uploadToken: toNullStr(c.uploadToken),
  };
}

async function upsertReceiptUploadLinkFromToken(clientId, token, opts = {}) {
  await ensureDb();
  return upsertReceiptUploadLinkFromTokenRaw(clientId, token, opts);
}

async function resolveReceiptUploadLinkByToken(token) {
  const rawToken = String(token || "").trim();
  if (!rawToken) return null;
  await ensureDb();

  const byHash = await getReceiptUploadLinkRowByHash(
    hashReceiptUploadToken(rawToken),
  );
  if (byHash) {
    const mapped = mapReceiptUploadLinkRow(byHash);
    if (!mapped) return null;
    if (!byHash.client_full_name) return null;
    return {
      ...mapped,
      client: {
        id: mapped.clientId,
        fullName: toStr(byHash.client_full_name).trim(),
        phone: toStr(byHash.client_phone, ""),
        email: toStr(byHash.client_email, ""),
      },
    };
  }

  // Retro-compatibilità: vecchi token salvati solo in clients.uploadToken.
  const legacyClient = await findClientByUploadToken(rawToken);
  if (!legacyClient) return null;
  await upsertReceiptUploadLinkFromTokenRaw(legacyClient.id, rawToken, {
    status: "active",
    metadata: {
      source: "legacy_token_auto_backfill",
      backfilledAt: new Date().toISOString(),
      neverExpires: true,
      tokenVersion: "v1",
    },
  });

  const recovered = await getReceiptUploadLinkRowByHash(
    hashReceiptUploadToken(rawToken),
  );
  if (!recovered || !recovered.client_full_name) return null;
  const mappedRecovered = mapReceiptUploadLinkRow(recovered);
  if (!mappedRecovered) return null;
  return {
    ...mappedRecovered,
    client: {
      id: mappedRecovered.clientId,
      fullName: toStr(recovered.client_full_name).trim(),
      phone: toStr(recovered.client_phone, ""),
      email: toStr(recovered.client_email, ""),
    },
  };
}

async function getReceiptUploadLinkByClientId(clientId) {
  await ensureDb();
  const id = Number(clientId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const result = await exec(
    `SELECT l.*
     FROM receipt_upload_links l
     WHERE l.client_id = ?
     ORDER BY l.updated_at DESC, l.id DESC
     LIMIT 1`,
    [id],
  );
  if (!result.rows.length) return null;
  return mapReceiptUploadLinkRow(result.rows[0]);
}

async function getReceiptUploadActivityByClientIds(clientIds) {
  await ensureDb();
  const ids = Array.from(
    new Set(
      (Array.isArray(clientIds) ? clientIds : [clientIds])
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0),
    ),
  );
  const activities = new Map();
  if (!ids.length) return activities;

  const linkRowsByClientId = new Map();
  const auditRowsByClientId = new Map();
  const receiptCountByClientId = new Map();
  const latestReceiptRowsByClientId = new Map();

  for (const chunk of chunkArray(ids, 400)) {
    const placeholders = chunk.map(() => "?").join(", ");

    const activityResults = await getClient().batch([
      { sql: `SELECT *
         FROM receipt_upload_links
         WHERE client_id IN (${placeholders})
         ORDER BY updated_at DESC, id DESC`, args: chunk },
      { sql: `SELECT
           client_id,
           MAX(created_at) AS lastAuditAt,
           MAX(CASE WHEN event_type = 'upload_init_issued' THEN created_at END) AS uploadInitIssuedAt,
           MAX(CASE WHEN event_type = 'upload_confirmed' THEN created_at END) AS uploadConfirmedAt,
           MAX(CASE WHEN event_type IN ('upload_form_completed', 'upload_form_replaced') THEN created_at END) AS uploadCompletedAt,
           MAX(CASE WHEN event_type = 'upload_form_replaced' THEN created_at END) AS uploadReplacedAt
         FROM receipt_upload_audit
         WHERE client_id IN (${placeholders})
         GROUP BY client_id`, args: chunk },
      { sql: `SELECT clientId, COUNT(*) AS cnt
         FROM payment_receipts
         WHERE clientId IN (${placeholders})
         GROUP BY clientId`, args: chunk },
      { sql: `SELECT
           id, clientId, filename, mimeType, createdAt,
           competenceMonth, reviewStatus, replacedAt, replacementCount
         FROM payment_receipts
         WHERE clientId IN (${placeholders})
         ORDER BY createdAt DESC, id DESC`, args: chunk },
    ], "read");
    const linkRows = activityResults[0].rows;
    for (const row of linkRows) {
      const clientId = toNum(row.client_id, 0);
      if (clientId > 0 && !linkRowsByClientId.has(clientId)) {
        linkRowsByClientId.set(clientId, row);
      }
    }

    const auditRows = activityResults[1].rows;
    for (const row of auditRows) {
      const clientId = toNum(row.client_id, 0);
      if (clientId > 0) auditRowsByClientId.set(clientId, row);
    }

    const receiptCountRows = activityResults[2].rows;
    for (const row of receiptCountRows) {
      const clientId = toNum(row.clientId, 0);
      if (clientId > 0) {
        receiptCountByClientId.set(clientId, toNum(row.cnt != null ? row.cnt : row.CNT, 0));
      }
    }

    const latestReceiptRows = activityResults[3].rows;
    for (const row of latestReceiptRows) {
      const clientId = toNum(row.clientId, 0);
      if (clientId > 0 && !latestReceiptRowsByClientId.has(clientId)) {
        latestReceiptRowsByClientId.set(clientId, row);
      }
    }
  }

  for (const clientId of ids) {
    activities.set(
      clientId,
      buildReceiptUploadActivitySummary({
        clientId,
        linkRow: linkRowsByClientId.get(clientId) || null,
        auditRow: auditRowsByClientId.get(clientId) || null,
        latestReceiptRow: latestReceiptRowsByClientId.get(clientId) || null,
        receiptCount: receiptCountByClientId.get(clientId) || 0,
      }),
    );
  }

  return activities;
}

async function getReceiptUploadActivityByClientId(clientId) {
  const activities = await getReceiptUploadActivityByClientIds([clientId]);
  return activities.get(Number(clientId)) || null;
}

async function setReceiptUploadLinkStatusByClientId(clientId, status, metadata) {
  await ensureDb();
  const id = Number(clientId);
  const nextStatus = String(status || "").trim().toLowerCase();
  if (!Number.isFinite(id) || id <= 0) return 0;
  if (!["active", "disabled"].includes(nextStatus)) return 0;

  const now = new Date().toISOString();
  const result = await exec(
    `UPDATE receipt_upload_links
     SET status = ?, updated_at = ?, metadata = COALESCE(?, metadata)
     WHERE client_id = ?`,
    [nextStatus, now, toJsonTextOrNull(metadata), id],
  );
  return toNum(result.rowsAffected, 0);
}

async function touchReceiptUploadLinkLastUsed(linkId) {
  await ensureDb();
  const id = Number(linkId);
  if (!Number.isFinite(id) || id <= 0) return;
  const now = new Date().toISOString();
  await exec(
    "UPDATE receipt_upload_links SET last_used_at = ?, updated_at = ? WHERE id = ?",
    [now, now, id],
  );
}

async function insertReceiptUploadAudit(event) {
  await ensureDb();
  const now = new Date().toISOString();
  await exec(
    `INSERT INTO receipt_upload_audit(
      link_id, client_id, event_type, filename, mime_type, size_bytes,
      object_key, checksum, ip, user_agent, created_at, metadata
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      event.linkId == null ? null : Number(event.linkId),
      event.clientId == null ? null : Number(event.clientId),
      String(event.eventType || ""),
      String(event.filename || ""),
      String(event.mimeType || ""),
      event.sizeBytes == null ? null : Number(event.sizeBytes),
      String(event.objectKey || ""),
      String(event.checksum || ""),
      String(event.ip || ""),
      String(event.userAgent || ""),
      now,
      toJsonTextOrNull(event.metadata),
    ],
  );
}

async function issueReceiptUploadGrant({
  linkId,
  clientId,
  maxSizeBytes,
  allowedMimeTypes,
  ttlSeconds = 900,
  ip,
  userAgent,
  metadata,
}) {
  await ensureDb();
  const normalizedLinkId = Number(linkId);
  const normalizedClientId = Number(clientId);
  if (!Number.isFinite(normalizedLinkId) || normalizedLinkId <= 0) return null;
  if (!Number.isFinite(normalizedClientId) || normalizedClientId <= 0) return null;

  const nowDate = new Date();
  const expiresAt = new Date(
    nowDate.getTime() + Math.max(30, Number(ttlSeconds || 900)) * 1000,
  ).toISOString();
  const grantToken = crypto.randomBytes(24).toString("base64url");
  const grantTokenHash = hashReceiptUploadToken(grantToken);

  await exec(
    `INSERT INTO receipt_upload_grants(
      link_id, client_id, grant_token_hash, status, max_size_bytes, allowed_mime_csv,
      expires_at, created_at, ip, user_agent, metadata
    ) VALUES(?, ?, ?, 'issued', ?, ?, ?, ?, ?, ?, ?)`,
    [
      normalizedLinkId,
      normalizedClientId,
      grantTokenHash,
      Number(maxSizeBytes || 0),
      String(Array.isArray(allowedMimeTypes) ? allowedMimeTypes.join(",") : ""),
      expiresAt,
      nowDate.toISOString(),
      String(ip || ""),
      String(userAgent || ""),
      toJsonTextOrNull(metadata),
    ],
  );

  const row = await exec(
    "SELECT * FROM receipt_upload_grants WHERE grant_token_hash = ? LIMIT 1",
    [grantTokenHash],
  );
  if (!row.rows.length) return null;
  return {
    grantToken,
    grant: mapReceiptUploadGrantRow(row.rows[0]),
  };
}

async function findReceiptUploadGrantByToken(grantToken) {
  const raw = String(grantToken || "").trim();
  if (!raw) return null;
  await ensureDb();
  const hash = hashReceiptUploadToken(raw);
  const result = await exec(
    "SELECT * FROM receipt_upload_grants WHERE grant_token_hash = ? LIMIT 1",
    [hash],
  );
  if (!result.rows.length) return null;
  return mapReceiptUploadGrantRow(result.rows[0]);
}

async function confirmReceiptUploadGrant({
  grantId,
  checksum,
  objectKey,
  metadata,
}) {
  await ensureDb();
  const id = Number(grantId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const now = new Date().toISOString();
  await exec(
    `UPDATE receipt_upload_grants
     SET status = 'confirmed',
         confirmed_at = ?,
         confirm_checksum = ?,
         confirm_object_key = ?,
         metadata = COALESCE(?, metadata)
     WHERE id = ?`,
    [
      now,
      String(checksum || ""),
      String(objectKey || ""),
      toJsonTextOrNull(metadata),
      id,
    ],
  );
  const result = await exec(
    "SELECT * FROM receipt_upload_grants WHERE id = ? LIMIT 1",
    [id],
  );
  if (!result.rows.length) return null;
  return mapReceiptUploadGrantRow(result.rows[0]);
}

async function countReceiptsByClientId(clientId) {
  await ensureDb();
  const result = await exec(
    "SELECT COUNT(*) AS cnt FROM payment_receipts WHERE clientId = ?",
    [Number(clientId)],
  );
  const row = result.rows[0] || {};
  return toNum(row.cnt != null ? row.cnt : row.CNT, 0);
}

const RECEIPT_ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
]);

function receiptValidationError(code, message, statusCode = 400) {
  const err = new Error(String(message || "Dati ricevuta non validi"));
  err.code = String(code || "receipt_validation_error");
  err.statusCode = Number(statusCode) || 400;
  return err;
}

function receiptDuplicateMonthError(competenceMonth) {
  return receiptValidationError(
    "receipt_duplicate_month",
    `Hai gia inviato il bonifico per ${competenceMonth}. Se devi correggerlo, seleziona la sostituzione qui sotto e ricarica il file corretto.`,
    409,
  );
}

function receiptInsertConcurrencyKey(receipt) {
  return `${Number(receipt.clientId)}:${String(receipt.competenceMonth || "").trim()}`;
}

function normalizeReceiptCompetenceMonth(value, fallbackCreatedAt) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  const fallback = String(fallbackCreatedAt || "").trim();
  if (fallback && !Number.isNaN(Date.parse(fallback))) {
    return new Date(fallback).toISOString().slice(0, 7);
  }
  return new Date().toISOString().slice(0, 7);
}

function normalizeReceiptInsertPayload(receipt) {
  const payload = receipt && typeof receipt === "object" ? receipt : {};

  const rawClientId =
    payload.clientId != null ? payload.clientId : payload.client_id;
  const clientId = Number(rawClientId);
  if (!Number.isFinite(clientId) || clientId <= 0) {
    throw receiptValidationError(
      "receipt_client_required",
      "clientId obbligatorio e valido.",
    );
  }

  const filename = String(payload.filename || payload.originalname || "").trim();
  if (!filename) {
    throw receiptValidationError(
      "receipt_filename_required",
      "Nome file obbligatorio.",
    );
  }
  if (filename.length > 255) {
    throw receiptValidationError(
      "receipt_filename_too_long",
      "Nome file troppo lungo (max 255 caratteri).",
    );
  }

  const mimeType = String(payload.mimeType || payload.mimetype || "")
    .trim()
    .toLowerCase();
  if (!mimeType) {
    throw receiptValidationError(
      "receipt_mime_required",
      "Tipo file obbligatorio.",
    );
  }
  if (!RECEIPT_ALLOWED_MIME_TYPES.has(mimeType)) {
    throw receiptValidationError(
      "receipt_mime_not_allowed",
      "Tipo di file non supportato.",
    );
  }

  let fileBase64 = String(payload.fileBase64 || payload.file_b64 || "").trim();
  if (!fileBase64 && Buffer.isBuffer(payload.fileBuffer)) {
    fileBase64 = payload.fileBuffer.toString("base64");
  }
  if (!fileBase64) {
    throw receiptValidationError(
      "receipt_file_required",
      "Contenuto file obbligatorio.",
    );
  }
  const fileBytes = Buffer.from(fileBase64, "base64").length;
  if (!Number.isFinite(fileBytes) || fileBytes <= 0) {
    throw receiptValidationError(
      "receipt_file_empty",
      "Il file ricevuto e' vuoto.",
    );
  }
  const fileSha256 =
    String(payload.fileSha256 || payload.file_sha256 || "").trim().toLowerCase() ||
    crypto.createHash("sha256").update(Buffer.from(fileBase64, "base64")).digest("hex");

  const note = String(payload.note || "");
  if (note.length > 2000) {
    throw receiptValidationError(
      "receipt_note_too_long",
      "Nota troppo lunga (max 2000 caratteri).",
    );
  }

  const createdAtRaw =
    payload.createdAt || payload.created_at || new Date().toISOString();
  const createdAt = String(createdAtRaw || "").trim();
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
    throw receiptValidationError(
      "receipt_created_at_invalid",
      "createdAt non valido.",
    );
  }

  const competenceMonth = normalizeReceiptCompetenceMonth(
    payload.competenceMonth || payload.competence_month,
    createdAt,
  );

  return {
    clientId: Math.trunc(clientId),
    filename,
    mimeType,
    fileBase64,
    fileSha256,
    note,
    createdAt,
    competenceMonth,
  };
}

function linkSubmissionToReceipt(submissionId, clientId, receiptId) {
  return {
    sql: "UPDATE receipt_shared_submissions SET matchedClientId = ?, receiptId = ? WHERE id = ?",
    args: [clientId, receiptId, submissionId],
  };
}

async function insertReceipt(receipt) {
  await ensureDb();
  const normalized = normalizeReceiptInsertPayload(receipt);
  const installmentId = Number(receipt.promotionInstallmentId) || null;
  const concurrencyKey = installmentId ? "promo:" + installmentId : receiptInsertConcurrencyKey(normalized);
  if (_activeReceiptInsertKeys.has(concurrencyKey)) {
    throw receiptDuplicateMonthError(normalized.competenceMonth);
  }

  _activeReceiptInsertKeys.add(concurrencyKey);
  try {
    return await enqueueReceiptInsert(async () => {
      const client = getClient();
      const maxAttempts = 10;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        let tx = null;
        try {
          tx = await client.transaction("write");

          if (installmentId) {
            const scope = await tx.execute({
              sql: `SELECT i.id, s.receiptId FROM promotion_installments i
                JOIN promotion_registrations r ON r.id = i.registrationId
                LEFT JOIN promotion_receipts s ON s.installmentId = i.id
                WHERE i.id = ? AND r.clientId = ? AND r.cancelledAt IS NULL`,
              args: [installmentId, normalized.clientId],
            });
            if (!scope.rows.length) throw receiptValidationError("receipt_invalid_installment", "Rata non disponibile.");
            if (scope.rows[0].receiptId) throw receiptDuplicateMonthError(normalized.competenceMonth);
          }

          const insertResult = await tx.execute({
            sql: `INSERT INTO payment_receipts(
                  clientId, filename, mimeType, fileBase64, fileSha256, note, createdAt,
                  competenceMonth, reviewStatus, reviewReason, linkedPaymentId,
                  transferDate, transferDateConfidence, amountCentsExtracted, amountConfidence,
                  extractionConfidence, extractionMethod, extractionRawText, extractionError,
                  extractionMetadata, extractedAt, manualTransferDate, manualAmountCents,
                  verifiedAt, verifiedByUserId, updatedAt,
                  aiAnalysisStatus, aiAnalysisAt, aiExtractionJson, aiConfidence, aiError, aiIdempotencyKey,
                  replacedAt, replacementCount
                )
                VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              normalized.clientId,
              normalized.filename,
              normalized.mimeType,
              normalized.fileBase64,
              normalized.fileSha256,
              normalized.note,
              normalized.createdAt,
              normalized.competenceMonth,
              "pending_review",
              "",
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              "",
              "",
              "",
              null,
              null, // manualTransferDate
              null, // manualAmountCents
              null, // verifiedAt
              null, // verifiedByUserId
              normalized.createdAt,
              "pending",
              normalized.createdAt,
              null,
              null,
              "",
              null,
              null,
              0,
            ],
          });

          let id = toNum(insertResult && insertResult.lastInsertRowid, 0);
          if (id <= 0) {
            const fallbackResult = await tx.execute({
              sql: `SELECT id
                  FROM payment_receipts
                  WHERE clientId = ?
                    AND competenceMonth = ?
                    AND createdAt = ?
                  ORDER BY id DESC
                  LIMIT 1`,
              args: [
                normalized.clientId,
                normalized.competenceMonth,
                normalized.createdAt,
              ],
            });
            id = fallbackResult.rows.length
              ? toNum(fallbackResult.rows[0].id)
              : 0;
          }
          if (id <= 0) {
            throw new Error("Impossibile determinare l'id della ricevuta appena inserita.");
          }

          await tx.execute({
            sql: `UPDATE meta_nextids
                SET nextId = CASE WHEN nextId < ? THEN ? ELSE nextId END
                WHERE key = ?`,
            args: [id + 1, id + 1, "payment_receipts"],
          });

          if (installmentId) {
            await tx.execute({ sql: "INSERT INTO promotion_receipts(installmentId, receiptId) VALUES(?, ?)", args: [installmentId, id] });
          }
          if (receipt.sharedSubmissionId) {
            await tx.execute(linkSubmissionToReceipt(receipt.sharedSubmissionId, normalized.clientId, id));
          }
          await tx.commit();
          return id;
        } catch (err) {
          if (tx) {
            try {
              if (!tx.closed) {
                await tx.rollback();
              }
            } catch (_) {}
            try {
              if (!tx.closed) {
                await tx.close();
              }
            } catch (_) {}
          }
          if (isSqliteBusyError(err) && attempt < maxAttempts - 1) {
            await sleep(10 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }

      throw new Error("Impossibile completare l'inserimento della ricevuta.");
    });
  } finally {
    _activeReceiptInsertKeys.delete(concurrencyKey);
  }
}

async function findLatestPaymentReceiptByClientMonth(clientId, competenceMonth) {
  await ensureDb();
  const cid = Number(clientId);
  const month = String(competenceMonth || "").trim();
  if (!Number.isFinite(cid) || cid <= 0) return null;
  if (!/^\d{4}-\d{2}$/.test(month)) return null;

  const result = await exec(
    `SELECT
       id, clientId, filename, mimeType, note, createdAt,
       competenceMonth, reviewStatus, reviewReason, linkedPaymentId,
       transferDate, transferDateConfidence, amountCentsExtracted, amountConfidence,
       extractionConfidence, extractionMethod, extractionRawText, extractionError,
       extractionMetadata, extractedAt, manualTransferDate, manualAmountCents,
       verifiedAt, verifiedByUserId, updatedAt,
       aiAnalysisStatus, aiAnalysisAt, aiExtractionJson, aiConfidence, aiError, aiIdempotencyKey,
       replacedAt, replacementCount
     FROM payment_receipts
     WHERE clientId = ?
       AND competenceMonth = ?
       AND NOT EXISTS (SELECT 1 FROM promotion_receipts s WHERE s.receiptId = payment_receipts.id)
     ORDER BY createdAt DESC, id DESC
     LIMIT 1`,
    [cid, month],
  );

  if (!result.rows.length) return null;
  const r = result.rows[0];
  return {
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    filename: toStr(r.filename),
    mimeType: toStr(r.mimeType),
    note: toStr(r.note, ""),
    createdAt: toStr(r.createdAt),
    competenceMonth: toNullStr(r.competenceMonth),
    reviewStatus: toStr(r.reviewStatus || "pending_review"),
    reviewReason: toStr(r.reviewReason || ""),
    linkedPaymentId:
      r.linkedPaymentId == null ? null : toNum(r.linkedPaymentId),
    transferDate: toNullStr(r.transferDate),
    transferDateConfidence:
      r.transferDateConfidence == null
        ? null
        : Number.isFinite(Number(r.transferDateConfidence))
          ? Number(r.transferDateConfidence)
          : null,
    amountCentsExtracted:
      r.amountCentsExtracted == null ? null : toNum(r.amountCentsExtracted),
    amountConfidence:
      r.amountConfidence == null
        ? null
        : Number.isFinite(Number(r.amountConfidence))
          ? Number(r.amountConfidence)
          : null,
    extractionConfidence:
      r.extractionConfidence == null
        ? null
        : Number.isFinite(Number(r.extractionConfidence))
          ? Number(r.extractionConfidence)
          : null,
    extractionMethod: toStr(r.extractionMethod || ""),
    extractionRawText: toStr(r.extractionRawText || ""),
    extractionError: toStr(r.extractionError || ""),
    extractionMetadata: parseJsonObjectOrNull(r.extractionMetadata),
    extractedAt: toNullStr(r.extractedAt),
    manualTransferDate: toNullStr(r.manualTransferDate),
    manualAmountCents:
      r.manualAmountCents == null ? null : toNum(r.manualAmountCents),
    verifiedAt: toNullStr(r.verifiedAt),
    verifiedByUserId:
      r.verifiedByUserId == null ? null : toNum(r.verifiedByUserId),
    updatedAt: toNullStr(r.updatedAt),
    aiAnalysisStatus: toStr(r.aiAnalysisStatus || "pending"),
    aiAnalysisAt: toNullStr(r.aiAnalysisAt),
    aiExtractionJson: parseJsonObjectOrNull(r.aiExtractionJson),
    aiConfidence:
      r.aiConfidence == null
        ? null
        : Number.isFinite(Number(r.aiConfidence))
          ? Number(r.aiConfidence)
          : null,
    aiError: toStr(r.aiError || ""),
    aiIdempotencyKey: toNullStr(r.aiIdempotencyKey),
    replacedAt: toNullStr(r.replacedAt),
    replacementCount:
      r.replacementCount == null ? 0 : Math.max(0, toNum(r.replacementCount, 0)),
  };
}

async function replacePaymentReceiptUpload(receiptId, receipt) {
  await ensureDb();
  const existing = await getPaymentReceiptById(Number(receiptId), {
    includeFile: false,
  });
  if (!existing) return false;

  const payload = normalizeReceiptInsertPayload({
    ...receipt,
    clientId: existing.clientId,
  });
  const now = new Date().toISOString();

  const update = {
    sql: `UPDATE payment_receipts
     SET filename = ?,
         mimeType = ?,
         fileBase64 = ?,
         fileSha256 = ?,
         note = ?,
         createdAt = ?,
         competenceMonth = ?,
         reviewStatus = ?,
         reviewReason = ?,
         transferDate = NULL,
         transferDateConfidence = NULL,
         amountCentsExtracted = NULL,
         amountConfidence = NULL,
         extractionConfidence = NULL,
         extractionMethod = '',
         extractionRawText = '',
         extractionError = '',
         extractionMetadata = NULL,
         extractedAt = NULL,
         manualTransferDate = NULL,
         manualAmountCents = NULL,
         verifiedAt = NULL,
         verifiedByUserId = NULL,
         updatedAt = ?,
         aiAnalysisStatus = 'pending',
         aiAnalysisAt = ?,
         aiExtractionJson = NULL,
         aiConfidence = NULL,
         aiError = '',
         aiIdempotencyKey = NULL,
         replacedAt = ?,
         replacementCount = COALESCE(replacementCount, 0) + 1
     WHERE id = ?`,
    args: [
      payload.filename,
      payload.mimeType,
      payload.fileBase64,
      payload.fileSha256,
      payload.note,
      payload.createdAt,
      payload.competenceMonth,
      "pending_review",
      "Ricevuta sostituita dal cliente. Rielaborazione automatica in corso.",
      now,
      now,
      now,
      Number(receiptId),
    ],
  };
  if (receipt.sharedSubmissionId) {
    await getClient().batch([update, linkSubmissionToReceipt(receipt.sharedSubmissionId, existing.clientId, Number(receiptId))], "write");
  } else {
    await getClient().execute(update);
  }

  return true;
}

async function getReceiptsByClientId(clientId) {
  await ensureDb();
  const result = await exec(
    `SELECT
       id, clientId, filename, mimeType, note, createdAt,
       competenceMonth, reviewStatus, reviewReason, linkedPaymentId,
       transferDate, transferDateConfidence, amountCentsExtracted, amountConfidence,
       extractionConfidence, extractionMethod, extractionRawText, extractionError,
       extractionMetadata, extractedAt, manualTransferDate, manualAmountCents,
       verifiedAt, verifiedByUserId, updatedAt,
       aiAnalysisStatus, aiAnalysisAt, aiExtractionJson, aiConfidence, aiError, aiIdempotencyKey,
       replacedAt, replacementCount
     FROM payment_receipts
     WHERE clientId = ?
     ORDER BY id DESC`,
    [Number(clientId)],
  );
  return result.rows.map((r) => ({
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    filename: toStr(r.filename),
    mimeType: toStr(r.mimeType),
    note: toStr(r.note, ""),
    createdAt: toStr(r.createdAt),
    competenceMonth: toNullStr(r.competenceMonth),
    reviewStatus: toStr(r.reviewStatus || "pending_review"),
    reviewReason: toStr(r.reviewReason || ""),
    linkedPaymentId:
      r.linkedPaymentId == null ? null : toNum(r.linkedPaymentId),
    transferDate: toNullStr(r.transferDate),
    transferDateConfidence:
      r.transferDateConfidence == null
        ? null
        : Number.isFinite(Number(r.transferDateConfidence))
          ? Number(r.transferDateConfidence)
          : null,
    amountCentsExtracted:
      r.amountCentsExtracted == null ? null : toNum(r.amountCentsExtracted),
    amountConfidence:
      r.amountConfidence == null
        ? null
        : Number.isFinite(Number(r.amountConfidence))
          ? Number(r.amountConfidence)
          : null,
    extractionConfidence:
      r.extractionConfidence == null
        ? null
        : Number.isFinite(Number(r.extractionConfidence))
          ? Number(r.extractionConfidence)
          : null,
    extractionMethod: toStr(r.extractionMethod || ""),
    extractionRawText: toStr(r.extractionRawText || ""),
    extractionError: toStr(r.extractionError || ""),
    extractionMetadata: parseJsonObjectOrNull(r.extractionMetadata),
    extractedAt: toNullStr(r.extractedAt),
    manualTransferDate: toNullStr(r.manualTransferDate),
    manualAmountCents:
      r.manualAmountCents == null ? null : toNum(r.manualAmountCents),
    verifiedAt: toNullStr(r.verifiedAt),
    verifiedByUserId:
      r.verifiedByUserId == null ? null : toNum(r.verifiedByUserId),
    updatedAt: toNullStr(r.updatedAt),
    aiAnalysisStatus: toStr(r.aiAnalysisStatus || "pending"),
    aiAnalysisAt: toNullStr(r.aiAnalysisAt),
    aiExtractionJson: parseJsonObjectOrNull(r.aiExtractionJson),
    aiConfidence:
      r.aiConfidence == null
        ? null
        : Number.isFinite(Number(r.aiConfidence))
          ? Number(r.aiConfidence)
          : null,
    aiError: toStr(r.aiError || ""),
    aiIdempotencyKey: toNullStr(r.aiIdempotencyKey),
    replacedAt: toNullStr(r.replacedAt),
    replacementCount:
      r.replacementCount == null ? 0 : Math.max(0, toNum(r.replacementCount, 0)),
  }));
}

async function getReceiptFile(receiptId) {
  await ensureDb();
  const result = await exec(
    "SELECT * FROM payment_receipts WHERE id = ? LIMIT 1",
    [Number(receiptId)],
  );
  if (!result.rows.length) return null;
  const r = result.rows[0];
  return {
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    filename: toStr(r.filename),
    mimeType: toStr(r.mimeType),
    fileBase64: toStr(r.fileBase64),
    note: toStr(r.note, ""),
    createdAt: toStr(r.createdAt),
    competenceMonth: toNullStr(r.competenceMonth),
    reviewStatus: toStr(r.reviewStatus || "pending_review"),
    reviewReason: toStr(r.reviewReason || ""),
    linkedPaymentId:
      r.linkedPaymentId == null ? null : toNum(r.linkedPaymentId),
    transferDate: toNullStr(r.transferDate),
    transferDateConfidence:
      r.transferDateConfidence == null
        ? null
        : Number.isFinite(Number(r.transferDateConfidence))
          ? Number(r.transferDateConfidence)
          : null,
    amountCentsExtracted:
      r.amountCentsExtracted == null ? null : toNum(r.amountCentsExtracted),
    amountConfidence:
      r.amountConfidence == null
        ? null
        : Number.isFinite(Number(r.amountConfidence))
          ? Number(r.amountConfidence)
          : null,
    extractionConfidence:
      r.extractionConfidence == null
        ? null
        : Number.isFinite(Number(r.extractionConfidence))
          ? Number(r.extractionConfidence)
          : null,
    extractionMethod: toStr(r.extractionMethod || ""),
    extractionRawText: toStr(r.extractionRawText || ""),
    extractionError: toStr(r.extractionError || ""),
    extractionMetadata: parseJsonObjectOrNull(r.extractionMetadata),
    extractedAt: toNullStr(r.extractedAt),
    manualTransferDate: toNullStr(r.manualTransferDate),
    manualAmountCents:
      r.manualAmountCents == null ? null : toNum(r.manualAmountCents),
    verifiedAt: toNullStr(r.verifiedAt),
    verifiedByUserId:
      r.verifiedByUserId == null ? null : toNum(r.verifiedByUserId),
    updatedAt: toNullStr(r.updatedAt),
    aiAnalysisStatus: toStr(r.aiAnalysisStatus || "pending"),
    aiAnalysisAt: toNullStr(r.aiAnalysisAt),
    aiExtractionJson: parseJsonObjectOrNull(r.aiExtractionJson),
    aiConfidence:
      r.aiConfidence == null
        ? null
        : Number.isFinite(Number(r.aiConfidence))
          ? Number(r.aiConfidence)
          : null,
    aiError: toStr(r.aiError || ""),
    aiIdempotencyKey: toNullStr(r.aiIdempotencyKey),
    replacedAt: toNullStr(r.replacedAt),
    replacementCount:
      r.replacementCount == null ? 0 : Math.max(0, toNum(r.replacementCount, 0)),
  };
}

async function getPaymentReceiptById(receiptId, { includeFile } = {}) {
  await ensureDb();
  const id = Number(receiptId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const wantFile = includeFile === true;
  const result = await exec(
    wantFile
      ? "SELECT * FROM payment_receipts WHERE id = ? LIMIT 1"
      : `SELECT
           id, clientId, filename, mimeType, note, createdAt,
           competenceMonth, reviewStatus, reviewReason, linkedPaymentId,
           transferDate, transferDateConfidence, amountCentsExtracted, amountConfidence,
           extractionConfidence, extractionMethod, extractionRawText, extractionError,
           extractionMetadata, extractedAt, manualTransferDate, manualAmountCents,
           verifiedAt, verifiedByUserId, updatedAt,
           aiAnalysisStatus, aiAnalysisAt, aiExtractionJson, aiConfidence, aiError, aiIdempotencyKey,
           replacedAt, replacementCount
         FROM payment_receipts
         WHERE id = ?
         LIMIT 1`,
    [id],
  );
  if (!result.rows.length) return null;
  const r = result.rows[0];

  return {
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    filename: toStr(r.filename),
    mimeType: toStr(r.mimeType),
    fileBase64: wantFile ? toStr(r.fileBase64) : null,
    note: toStr(r.note, ""),
    createdAt: toStr(r.createdAt),
    competenceMonth: toNullStr(r.competenceMonth),
    reviewStatus: toStr(r.reviewStatus || "pending_review"),
    reviewReason: toStr(r.reviewReason || ""),
    linkedPaymentId:
      r.linkedPaymentId == null ? null : toNum(r.linkedPaymentId),
    transferDate: toNullStr(r.transferDate),
    transferDateConfidence:
      r.transferDateConfidence == null
        ? null
        : Number.isFinite(Number(r.transferDateConfidence))
          ? Number(r.transferDateConfidence)
          : null,
    amountCentsExtracted:
      r.amountCentsExtracted == null ? null : toNum(r.amountCentsExtracted),
    amountConfidence:
      r.amountConfidence == null
        ? null
        : Number.isFinite(Number(r.amountConfidence))
          ? Number(r.amountConfidence)
          : null,
    extractionConfidence:
      r.extractionConfidence == null
        ? null
        : Number.isFinite(Number(r.extractionConfidence))
          ? Number(r.extractionConfidence)
          : null,
    extractionMethod: toStr(r.extractionMethod || ""),
    extractionRawText: toStr(r.extractionRawText || ""),
    extractionError: toStr(r.extractionError || ""),
    extractionMetadata: parseJsonObjectOrNull(r.extractionMetadata),
    extractedAt: toNullStr(r.extractedAt),
    manualTransferDate: toNullStr(r.manualTransferDate),
    manualAmountCents:
      r.manualAmountCents == null ? null : toNum(r.manualAmountCents),
    verifiedAt: toNullStr(r.verifiedAt),
    verifiedByUserId:
      r.verifiedByUserId == null ? null : toNum(r.verifiedByUserId),
    updatedAt: toNullStr(r.updatedAt),
    aiAnalysisStatus: toStr(r.aiAnalysisStatus || "pending"),
    aiAnalysisAt: toNullStr(r.aiAnalysisAt),
    aiExtractionJson: parseJsonObjectOrNull(r.aiExtractionJson),
    aiConfidence:
      r.aiConfidence == null
        ? null
        : Number.isFinite(Number(r.aiConfidence))
          ? Number(r.aiConfidence)
          : null,
    aiError: toStr(r.aiError || ""),
    aiIdempotencyKey: toNullStr(r.aiIdempotencyKey),
    replacedAt: toNullStr(r.replacedAt),
    replacementCount:
      r.replacementCount == null ? 0 : Math.max(0, toNum(r.replacementCount, 0)),
  };
}

async function upsertPaymentReceiptLink(receiptId, paymentId, actor = {}) {
  const rid = Number(receiptId);
  const pid = Number(paymentId);
  if (!Number.isFinite(rid) || rid <= 0) return false;
  if (!Number.isFinite(pid) || pid <= 0) return false;

  const receiptExists = (
    await exec("SELECT id FROM payment_receipts WHERE id = ? LIMIT 1", [rid])
  ).rows.length > 0;
  if (!receiptExists) return false;

  const paymentExists = (
    await exec("SELECT id FROM payments WHERE id = ? LIMIT 1", [pid])
  ).rows.length > 0;
  if (!paymentExists) return false;

  await exec(
    `INSERT OR IGNORE INTO payment_receipt_links(
       receiptId, paymentId, createdAt, createdByUserId, createdByUsername
     )
     VALUES(?, ?, ?, ?, ?)`,
    [
      rid,
      pid,
      new Date().toISOString(),
      actor && actor.userId != null ? Number(actor.userId) : null,
      actor && actor.username ? String(actor.username) : "",
    ],
  );
  return true;
}

function mapLinkedPaymentRow(row, primaryPaymentId) {
  if (!row) return null;
  const pid = toNum(row.id);
  return {
    id: pid,
    clientId: row.clientId == null ? null : toNum(row.clientId),
    clientFullName: toStr(row.clientFullName || "", ""),
    date: toStr(row.date || "", ""),
    amountCents: toNum(row.amountCents, 0),
    method: toStr(row.method || "", ""),
    service: toStr(row.service || "", ""),
    instructor: toStr(row.instructor || "", ""),
    notes: toStr(row.notes || "", ""),
    priceItemLabel: toNullStr(row.priceItemLabel),
    competenceMonth: normalizePaymentMonth(row.competenceMonth),
    linkedAt: toNullStr(row.linkedAt),
    isPrimary:
      Number.isFinite(Number(primaryPaymentId)) &&
      Number(primaryPaymentId) > 0 &&
      Number(primaryPaymentId) === pid,
  };
}

async function getReceiptLinkedPayments(receiptId) {
  await ensureDb();
  const rid = Number(receiptId);
  if (!Number.isFinite(rid) || rid <= 0) return null;

  const receiptRes = await exec(
    "SELECT id, linkedPaymentId FROM payment_receipts WHERE id = ? LIMIT 1",
    [rid],
  );
  if (!receiptRes.rows.length) return null;

  const linkedPaymentId =
    receiptRes.rows[0].linkedPaymentId == null
      ? null
      : toNum(receiptRes.rows[0].linkedPaymentId);
  const primaryId =
    linkedPaymentId != null && Number.isFinite(Number(linkedPaymentId)) && Number(linkedPaymentId) > 0
      ? Number(linkedPaymentId)
      : null;

  const linkedRows = (
    await exec(
      `SELECT
         p.id, p.clientId, c.fullName AS clientFullName,
         p.date, p.competenceMonth, p.amountCents, p.method, p.service, p.instructor, p.notes, p.priceItemLabel,
         l.createdAt AS linkedAt
       FROM payment_receipt_links l
       JOIN payments p ON p.id = l.paymentId
       LEFT JOIN clients c ON c.id = p.clientId
       WHERE l.receiptId = ?
       ORDER BY p.date DESC, p.id DESC`,
      [rid],
    )
  ).rows;

  const mapped = linkedRows
    .map((row) => mapLinkedPaymentRow(row, primaryId))
    .filter(Boolean);
  const seen = new Set(mapped.map((item) => Number(item.id)));

  if (primaryId && !seen.has(primaryId)) {
    const fallbackPrimary = (
      await exec(
        `SELECT
           p.id, p.clientId, c.fullName AS clientFullName,
           p.date, p.competenceMonth, p.amountCents, p.method, p.service, p.instructor, p.notes, p.priceItemLabel,
           NULL AS linkedAt
         FROM payments p
         LEFT JOIN clients c ON c.id = p.clientId
         WHERE p.id = ?
         LIMIT 1`,
        [primaryId],
      )
    ).rows;
    if (fallbackPrimary.length) {
      mapped.push(mapLinkedPaymentRow(fallbackPrimary[0], primaryId));
    }
  }

  mapped.sort((a, b) => {
    if (!!a.isPrimary !== !!b.isPrimary) return a.isPrimary ? -1 : 1;
    const byDate = String(b.date || "").localeCompare(String(a.date || ""));
    if (byDate !== 0) return byDate;
    return Number(b.id || 0) - Number(a.id || 0);
  });

  return {
    receiptId: rid,
    linkedPaymentId: primaryId,
    payments: mapped,
  };
}

async function linkPaymentToReceipt({ receiptId, paymentId, actor } = {}) {
  await ensureDb();
  const rid = Number(receiptId);
  const pid = Number(paymentId);
  if (!Number.isFinite(rid) || rid <= 0 || !Number.isFinite(pid) || pid <= 0) {
    return { ok: false, error: "invalid_ids" };
  }

  const receiptRes = await exec(
    "SELECT id, linkedPaymentId FROM payment_receipts WHERE id = ? LIMIT 1",
    [rid],
  );
  if (!receiptRes.rows.length) {
    return { ok: false, error: "receipt_not_found" };
  }

  const paymentRes = await exec("SELECT id FROM payments WHERE id = ? LIMIT 1", [pid]);
  if (!paymentRes.rows.length) {
    return { ok: false, error: "payment_not_found" };
  }

  const before = (
    await exec(
      "SELECT id FROM payment_receipt_links WHERE receiptId = ? AND paymentId = ? LIMIT 1",
      [rid, pid],
    )
  ).rows;
  const alreadyLinked = before.length > 0;

  await upsertPaymentReceiptLink(rid, pid, actor);

  const currentPrimary =
    receiptRes.rows[0].linkedPaymentId == null
      ? null
      : toNum(receiptRes.rows[0].linkedPaymentId);
  const hasPrimary =
    currentPrimary != null &&
    Number.isFinite(Number(currentPrimary)) &&
    Number(currentPrimary) > 0;

  let primaryAssigned = false;
  if (!hasPrimary) {
    const now = new Date().toISOString();
    await exec(
      "UPDATE payment_receipts SET linkedPaymentId = ?, updatedAt = ? WHERE id = ?",
      [pid, now, rid],
    );
    primaryAssigned = true;
  }

  return {
    ok: true,
    createdLink: !alreadyLinked,
    alreadyLinked,
    primaryAssigned,
  };
}

async function setPrimaryPaymentForReceipt({ receiptId, paymentId, actor } = {}) {
  await ensureDb();
  const rid = Number(receiptId);
  const pid = Number(paymentId);
  if (!Number.isFinite(rid) || rid <= 0 || !Number.isFinite(pid) || pid <= 0) {
    return { ok: false, error: "invalid_ids" };
  }

  const receiptRes = await exec(
    "SELECT id, linkedPaymentId FROM payment_receipts WHERE id = ? LIMIT 1",
    [rid],
  );
  if (!receiptRes.rows.length) {
    return { ok: false, error: "receipt_not_found" };
  }

  const paymentRes = await exec("SELECT id FROM payments WHERE id = ? LIMIT 1", [pid]);
  if (!paymentRes.rows.length) {
    return { ok: false, error: "payment_not_found" };
  }

  await upsertPaymentReceiptLink(rid, pid, actor);

  const currentPrimary =
    receiptRes.rows[0].linkedPaymentId == null
      ? null
      : toNum(receiptRes.rows[0].linkedPaymentId);
  const changed = Number(currentPrimary || 0) !== Number(pid);
  if (changed) {
    const now = new Date().toISOString();
    await exec(
      "UPDATE payment_receipts SET linkedPaymentId = ?, updatedAt = ? WHERE id = ?",
      [pid, now, rid],
    );
  }

  return {
    ok: true,
    changed,
  };
}

async function unlinkPaymentFromReceipt({ receiptId, paymentId } = {}) {
  await ensureDb();
  const rid = Number(receiptId);
  const pid = Number(paymentId);
  if (!Number.isFinite(rid) || rid <= 0 || !Number.isFinite(pid) || pid <= 0) {
    return { ok: false, error: "invalid_ids" };
  }

  const receiptRes = await exec(
    "SELECT id, linkedPaymentId FROM payment_receipts WHERE id = ? LIMIT 1",
    [rid],
  );
  if (!receiptRes.rows.length) {
    return { ok: false, error: "receipt_not_found" };
  }

  const currentPrimary =
    receiptRes.rows[0].linkedPaymentId == null
      ? null
      : toNum(receiptRes.rows[0].linkedPaymentId);
  if (Number(currentPrimary || 0) === Number(pid)) {
    return { ok: false, error: "primary_link_cannot_unlink" };
  }

  const result = await exec(
    "DELETE FROM payment_receipt_links WHERE receiptId = ? AND paymentId = ?",
    [rid, pid],
  );

  return {
    ok: true,
    removed: Number(result.rowsAffected || 0) > 0,
  };
}

const RECEIPT_MUTABLE_FIELDS = new Set([
  "note",
  "competenceMonth",
  "reviewStatus",
  "reviewReason",
  "linkedPaymentId",
  "transferDate",
  "transferDateConfidence",
  "amountCentsExtracted",
  "amountConfidence",
  "extractionConfidence",
  "extractionMethod",
  "extractionRawText",
  "extractionError",
  "extractionMetadata",
  "extractedAt",
  "manualTransferDate",
  "manualAmountCents",
  "verifiedAt",
  "verifiedByUserId",
  "updatedAt",
  "aiAnalysisStatus",
  "aiAnalysisAt",
  "aiExtractionJson",
  "aiConfidence",
  "aiError",
  "aiIdempotencyKey",
  "replacedAt",
  "replacementCount",
]);

async function updatePaymentReceiptFields(receiptId, fields) {
  await ensureDb();
  const id = Number(receiptId);
  if (!Number.isFinite(id) || id <= 0) return false;
  const patch = fields && typeof fields === "object" ? fields : {};
  const hasLinkedPaymentPatch = Object.prototype.hasOwnProperty.call(
    patch,
    "linkedPaymentId",
  );

  const sets = [];
  const args = [];

  for (const [key, value] of Object.entries(patch)) {
    if (!RECEIPT_MUTABLE_FIELDS.has(key)) continue;
    if (key === "extractionMetadata" || key === "aiExtractionJson") {
      sets.push(`${key} = ?`);
      args.push(toJsonTextOrNull(value));
      continue;
    }
    sets.push(`${key} = ?`);
    args.push(value);
  }

  if (!sets.length) return false;
  if (!Object.prototype.hasOwnProperty.call(patch, "updatedAt")) {
    sets.push("updatedAt = ?");
    args.push(new Date().toISOString());
  }

  args.push(id);
  await exec(`UPDATE payment_receipts SET ${sets.join(", ")} WHERE id = ?`, args);

  const check = await exec(
    "SELECT id FROM payment_receipts WHERE id = ? LIMIT 1",
    [id],
  );
  const exists = check.rows.length > 0;
  if (!exists) return false;

  if (hasLinkedPaymentPatch) {
    const linkedPaymentId = Number(patch.linkedPaymentId);
    if (Number.isFinite(linkedPaymentId) && linkedPaymentId > 0) {
      await upsertPaymentReceiptLink(id, linkedPaymentId, {
        userId: null,
        username: "updatePaymentReceiptFields",
      });
    }
  }

  return true;
}

async function deleteReceipt(receiptId) {
  await ensureDb();
  await exec("DELETE FROM payment_receipts WHERE id = ?", [
    Number(receiptId),
  ]);
}

async function setClientUploadToken(clientId, token) {
  await ensureDb();
  const rawToken = String(token || "").trim();
  await exec("UPDATE clients SET uploadToken = ? WHERE id = ?", [
    rawToken,
    Number(clientId),
  ]);
  if (rawToken) {
    await upsertReceiptUploadLinkFromTokenRaw(Number(clientId), rawToken, {
      status: "active",
      metadata: { source: "setClientUploadToken", neverExpires: true, tokenVersion: "v2" },
    });
  }
}

async function setClientUploadTokensBatch(entries, opts = {}) {
  await ensureDb();
  const list = Array.isArray(entries) ? entries : [];
  const normalized = [];

  for (const entry of list) {
    const clientId = Number(entry && (entry.clientId ?? entry.id));
    const token = String(entry && entry.token ? entry.token : "").trim();
    if (!Number.isFinite(clientId) || clientId <= 0 || !token) continue;
    normalized.push({ clientId, token });
  }

  if (!normalized.length) return 0;

  const now = new Date().toISOString();
  const status = String(opts.status || "active").trim() || "active";
  const metadata = toJsonTextOrNull(
    opts.metadata || {
      source: "setClientUploadTokensBatch",
      neverExpires: true,
      tokenVersion: "v2",
    },
  );

  const client = getClient();
  const statements = [];
  for (const item of normalized) {
    statements.push({
      sql: "UPDATE clients SET uploadToken = ? WHERE id = ?",
      args: [item.token, item.clientId],
    });
    statements.push({
      sql: `INSERT OR IGNORE INTO receipt_upload_links(
        client_id, token_hash, status, created_at, last_used_at, expires_at, metadata, updated_at
      ) VALUES(?, ?, ?, ?, NULL, NULL, ?, ?)`,
      args: [
        item.clientId,
        hashReceiptUploadToken(item.token),
        status,
        now,
        metadata,
        now,
      ],
    });
  }

  for (const chunk of chunkArray(statements, 200)) {
    await client.batch(chunk);
  }

  return normalized.length;
}

function toReceiptNumber(year, seq) {
  return `Q-${Number(year)}-${String(Number(seq)).padStart(6, "0")}`;
}

function hashPublicToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function normalizeIssuedAt(value, fallbackDate) {
  const raw = String(value || fallbackDate || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = new Date(raw);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}

function defaultReceiptDescription(service) {
  const map = {
    counseling: "Counseling",
    matwork: "Pilates Matwork",
    reformer: "Pilates Reformer",
    prepost: "Pre/Post Parto",
  };
  const label = map[String(service || "").trim()] || "";
  if (!label) return "Corrispettivo specifico attivita istituzionale";
  return `Corrispettivo specifico attivita istituzionale - ${label}`;
}

function mapReceiptRow(r) {
  if (!r) return null;
  return {
    id: toNum(r.id),
    year: toNum(r.year),
    seq: toNum(r.seq),
    number: toStr(r.number),
    issuedAt: toStr(r.issued_at),
    paymentId: r.payment_id == null ? null : toNum(r.payment_id),
    clientId: r.client_id == null ? null : toNum(r.client_id),
    clientName: toStr(r.client_name),
    clientPhone: toStr(r.client_phone, ""),
    clientEmail: toStr(r.client_email, ""),
    amountCents: toNum(r.amount_cents, 0),
    method: toStr(r.method, ""),
    paidAt: toStr(r.paid_at, ""),
    description: toStr(r.description),
    bolloCents: toNum(r.bollo_cents, 0),
    bolloRequired: !!toNum(r.bollo_required, 0),
    notes: toStr(r.notes, ""),
    publicTokenHash: toStr(r.public_token_hash),
    createdAt: toStr(r.created_at),
    createdBy: toStr(r.created_by, ""),
    revokedAt: toNullStr(r.revoked_at),
  };
}

async function findReceiptByPaymentId(paymentId) {
  await ensureDb();
  const pid = Number(paymentId);
  if (!Number.isFinite(pid) || pid <= 0) return null;
  const result = await exec(
    "SELECT * FROM receipts WHERE payment_id = ? LIMIT 1",
    [pid],
  );
  if (!result.rows.length) return null;
  return mapReceiptRow(result.rows[0]);
}

async function getReceiptById(receiptId) {
  await ensureDb();
  const id = Number(receiptId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const result = await exec(
    "SELECT * FROM receipts WHERE id = ? LIMIT 1",
    [id],
  );
  if (!result.rows.length) return null;
  return mapReceiptRow(result.rows[0]);
}

async function getReceiptsByPaymentIds(paymentIds) {
  await ensureDb();
  const ids = Array.from(
    new Set(
      (Array.isArray(paymentIds) ? paymentIds : [paymentIds])
        .map((v) => Number(v))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  );
  if (!ids.length) return [];

  const placeholders = ids.map(() => "?").join(", ");
  const result = await exec(
    `SELECT * FROM receipts WHERE payment_id IN (${placeholders}) ORDER BY id DESC`,
    ids,
  );
  return result.rows.map(mapReceiptRow);
}

async function listReceipts(filters = {}) {
  await ensureDb();
  const args = [];
  let sql = "SELECT * FROM receipts WHERE 1=1";

  const year = Number(filters.year);
  if (Number.isFinite(year) && year > 0) {
    sql += " AND year = ?";
    args.push(year);
  }

  const month = String(filters.month || "").trim();
  if (/^\d{4}-\d{2}$/.test(month)) {
    sql += " AND substr(issued_at, 1, 7) = ?";
    args.push(month);
  }

  const client = String(filters.client || "").trim().toLowerCase();
  if (client) {
    sql += " AND LOWER(client_name) LIKE ?";
    args.push(`%${client}%`);
  }

  const revokedFilter = String(filters.revoked || "").trim();
  if (revokedFilter === "yes") {
    sql += " AND revoked_at IS NOT NULL";
  } else if (revokedFilter === "no") {
    sql += " AND revoked_at IS NULL";
  }

  sql += " ORDER BY issued_at DESC, id DESC";

  if (Number.isFinite(Number(filters.limit)) && Number(filters.limit) > 0) {
    sql += " LIMIT ?";
    args.push(Math.floor(Number(filters.limit)));
  }

  if (Number.isFinite(Number(filters.offset)) && Number(filters.offset) >= 0) {
    sql += " OFFSET ?";
    args.push(Math.floor(Number(filters.offset)));
  }

  const result = await exec(sql, args);
  return result.rows.map(mapReceiptRow);
}

async function findReceiptByTokenHash(tokenHash) {
  await ensureDb();
  const hash = String(tokenHash || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) return null;
  const result = await exec(
    "SELECT * FROM receipts WHERE public_token_hash = ? AND revoked_at IS NULL LIMIT 1",
    [hash],
  );
  if (!result.rows.length) return null;
  return mapReceiptRow(result.rows[0]);
}

async function createReceiptForPayment(paymentId, payload = {}, user = null) {
  await ensureDb();

  const pid = Number(paymentId);
  if (!Number.isFinite(pid) || pid <= 0) {
    const err = new Error("payment_id non valido");
    err.code = "invalid_payment";
    throw err;
  }

  const existing = await findReceiptByPaymentId(pid);
  if (existing) {
    return { created: false, receipt: existing, publicToken: null };
  }

  const paymentResult = await exec(
    `SELECT p.*, c.fullName AS clientFullName, c.phone AS clientPhone, c.email AS clientEmail
     FROM payments p
     LEFT JOIN clients c ON c.id = p.clientId
     WHERE p.id = ?
     LIMIT 1`,
    [pid],
  );
  if (!paymentResult.rows.length) {
    const err = new Error("Pagamento non trovato");
    err.code = "payment_not_found";
    throw err;
  }

  const p = paymentResult.rows[0];
  const amountCents = toNum(p.amountCents, 0);
  const issuedAt = normalizeIssuedAt(payload.issuedAt, p.date);
  const year = toNum(String(issuedAt).slice(0, 4), new Date().getFullYear());

  const descriptionRaw = String(
    payload.description || defaultReceiptDescription(p.service),
  ).trim();
  const description = descriptionRaw || defaultReceiptDescription(p.service);
  const bolloDefaultRequired = amountCents > 7747;
  const bolloRequired =
    payload.bolloRequired === undefined
      ? bolloDefaultRequired
      : !!payload.bolloRequired;
  const bolloCents = bolloRequired
    ? Math.max(0, toNum(payload.bolloCents, 200))
    : 0;
  const notes = String(payload.notes || "").trim();
  const createdBy =
    user && user.username ? String(user.username) : "system";

  const clientId = p.clientId == null ? null : toNum(p.clientId);
  const clientName = String(p.clientFullName || `Cliente #${clientId || "N/A"}`)
    .trim();
  const clientPhone = toStr(p.clientPhone, "");
  const clientEmail = toStr(p.clientEmail, "");
  const method = toStr(p.method, "");
  const paidAt = normalizeIssuedAt(p.date, issuedAt);

  for (let attempt = 0; attempt < 12; attempt++) {
    const seqResult = await exec(
      "SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM receipts WHERE year = ?",
      [year],
    );
    const seq = toNum(seqResult.rows[0] && seqResult.rows[0].maxSeq, 0) + 1;
    const number = toReceiptNumber(year, seq);
    const publicToken = crypto.randomBytes(32).toString("hex");
    const publicTokenHash = hashPublicToken(publicToken);
    const now = new Date().toISOString();

    try {
      const insertResult = await exec(
        `INSERT INTO receipts(
          year, seq, number, issued_at, payment_id, client_id, client_name, client_phone, client_email,
          amount_cents, method, paid_at, description, bollo_cents, bollo_required, notes,
          public_token_hash, created_at, created_by, revoked_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          year,
          seq,
          number,
          issuedAt,
          pid,
          clientId,
          clientName,
          clientPhone,
          clientEmail,
          amountCents,
          method,
          paidAt,
          description,
          bolloCents,
          bolloRequired ? 1 : 0,
          notes,
          publicTokenHash,
          now,
          createdBy,
        ],
      );

      const maybeId = toNum(insertResult && insertResult.lastInsertRowid, 0);
      let receipt = maybeId > 0 ? await getReceiptById(maybeId) : null;
      if (!receipt) {
        const fallback = await exec(
          "SELECT * FROM receipts WHERE number = ? LIMIT 1",
          [number],
        );
        if (fallback.rows.length) receipt = mapReceiptRow(fallback.rows[0]);
      }

      if (receipt) {
        return { created: true, receipt, publicToken };
      }
      throw new Error("Quietanza creata ma non recuperabile");
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;

      const byPayment = await findReceiptByPaymentId(pid);
      if (byPayment) {
        return { created: false, receipt: byPayment, publicToken: null };
      }
    }
  }

  const err = new Error("Impossibile assegnare numero progressivo quietanza");
  err.code = "receipt_seq_conflict";
  throw err;
}

async function deleteGeneratedReceipt(receiptId) {
  await ensureDb();
  const id = Number(receiptId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const existing = await getReceiptById(id);
  if (!existing) return null;
  await exec("DELETE FROM receipts WHERE id = ?", [id]);
  return existing;
}

async function rotateReceiptPublicToken(receiptId) {
  await ensureDb();
  const id = Number(receiptId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const existing = await getReceiptById(id);
  if (!existing) return null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const token = crypto.randomBytes(32).toString("hex");
    const hash = hashPublicToken(token);
    try {
      await exec(
        "UPDATE receipts SET public_token_hash = ? WHERE id = ?",
        [hash, id],
      );
      const receipt = await getReceiptById(id);
      return { receipt, publicToken: token };
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
    }
  }

  const err = new Error("Impossibile generare link pubblico");
  err.code = "token_collision";
  throw err;
}

// --------------- Priority 1: Direct SQL for performance ---------------

/**
 * Get payments for a specific month, joined with client name.
 * Replaces readDb() + in-memory filter for /payments.
 */
function buildPaymentsMonthWhereClause(month, method) {
  const safeMonth = normalizePaymentMonth(month) || require("dayjs")().format("YYYY-MM");
  let where = "WHERE p.competenceMonth = ?";
  const args = [safeMonth];

  if (String(method || "").trim()) {
    where += " AND p.method = ?";
    args.push(String(method).trim());
  }

  return { where, args };
}

async function getPaymentsByMonth(month, { sort, method, limit, offset } = {}) {
  await ensureDb();
  const { where, args } = buildPaymentsMonthWhereClause(month, method);
  let sql = `SELECT p.*, c.fullName AS clientFullName
     FROM payment_month_entries p
     LEFT JOIN clients c ON c.id = p.clientId
     ${where}`;

  switch (sort) {
    case "date_asc":
      sql += " ORDER BY p.date ASC, p.id ASC";
      break;
    case "amount_desc":
      sql += " ORDER BY p.amountCents DESC, p.date DESC, p.id DESC";
      break;
    case "amount_asc":
      sql += " ORDER BY p.amountCents ASC, p.date ASC, p.id ASC";
      break;
    case "client_asc":
      sql +=
        " ORDER BY CASE WHEN c.fullName IS NULL OR c.fullName = '' THEN 1 ELSE 0 END, c.fullName COLLATE NOCASE ASC, p.date DESC, p.id DESC";
      break;
    case "client_desc":
      sql +=
        " ORDER BY CASE WHEN c.fullName IS NULL OR c.fullName = '' THEN 1 ELSE 0 END, c.fullName COLLATE NOCASE DESC, p.date DESC, p.id DESC";
      break;
    case "service_asc":
      sql +=
        " ORDER BY CASE WHEN p.service IS NULL OR p.service = '' THEN 1 ELSE 0 END, p.service COLLATE NOCASE ASC, p.date DESC, p.id DESC";
      break;
    case "service_desc":
      sql +=
        " ORDER BY CASE WHEN p.service IS NULL OR p.service = '' THEN 1 ELSE 0 END, p.service COLLATE NOCASE DESC, p.date DESC, p.id DESC";
      break;
    default:
      sql += " ORDER BY p.date DESC, p.id DESC";
      break;
  }

  if (Number.isFinite(Number(limit)) && Number(limit) > 0) {
    sql += " LIMIT ?";
    args.push(Math.floor(Number(limit)));

    if (Number.isFinite(Number(offset)) && Number(offset) >= 0) {
      sql += " OFFSET ?";
      args.push(Math.floor(Number(offset)));
    }
  }

  const result = await exec(sql, args);
  return result.rows.map((p) => ({
    id: toNum(p.id),
    clientId: p.clientId === null ? null : toNum(p.clientId),
    date: toStr(p.date),
    competenceMonth: normalizePaymentMonth(p.competenceMonth),
    amountCents: toNum(p.amountCents, 0),
    method: toStr(p.method, ""),
    service: toStr(p.service, ""),
    instructor: toStr(p.instructor, ""),
    notes: toStr(p.notes, ""),
    idempotencyToken: toNullStr(p.idempotencyToken),
    priceItemKey: toNullStr(p.priceItemKey),
    priceItemLabel: toNullStr(p.priceItemLabel),
    createdAt: toNullStr(p.createdAt),
    actualAmountCents: toNum(p.actualAmountCents, 0),
    promotionInstallmentId: p.promotionInstallmentId,
    promotionName: p.promotionName,
    promotionBreakdown: p.promotionBreakdown,
    client: p.clientFullName
      ? { fullName: toStr(p.clientFullName).trim() }
      : null,
  }));
}

/**
 * Get total payment cents for a specific month.
 */
async function getPaymentsTotalByMonth(month, { method } = {}) {
  await ensureDb();
  const { where, args } = buildPaymentsMonthWhereClause(month, method);
  const result = await exec(
    `SELECT COALESCE(SUM(p.amountCents), 0) AS total
       FROM payment_month_entries p
       ${where}`,
    args,
  );
  return toNum(result.rows[0]?.total, 0);
}

async function getPaymentsCountByMonth(month, { method } = {}) {
  await ensureDb();
  const { where, args } = buildPaymentsMonthWhereClause(month, method);
  const result = await exec(
    `SELECT COUNT(*) AS cnt
       FROM payment_month_entries p
       ${where}`,
    args,
  );
  return toNum(result.rows[0]?.cnt, 0);
}

/**
 * Delete a single payment by ID. Returns the deleted payment or null.
 */
async function deletePaymentById(paymentId, actor = {}) {
  return deletePaymentWithRenewal(paymentId, actor);
}

/**
 * Get a single payment by ID.
 */
async function getPaymentById(paymentId) {
  await ensureDb();
  const result = await exec("SELECT * FROM payments WHERE id = ? LIMIT 1", [
    Number(paymentId),
  ]);
  if (!result.rows.length) return null;
  const p = result.rows[0];
  return {
    id: toNum(p.id),
    clientId: p.clientId === null ? null : toNum(p.clientId),
    date: toStr(p.date),
    competenceMonth: normalizePaymentMonth(p.competenceMonth),
    amountCents: toNum(p.amountCents, 0),
    method: toStr(p.method, ""),
    service: toStr(p.service, ""),
    instructor: toStr(p.instructor, ""),
    notes: toStr(p.notes, ""),
    idempotencyToken: toNullStr(p.idempotencyToken),
    priceItemKey: toNullStr(p.priceItemKey),
    priceItemLabel: toNullStr(p.priceItemLabel),
    createdAt: toNullStr(p.createdAt),
  };
}

/**
 * Update a payment by ID. Returns true if updated, false if not found.
 */
async function updatePayment(paymentId, fields, actor, { autoPromotion = false, requiresGapPolicy = false } = {}) {
  return updatePaymentWithRenewal(
    Number(paymentId),
    `UPDATE payments SET
       clientId = ?,
       date = ?,
       competenceMonth = CASE WHEN ? THEN ? ELSE competenceMonth END,
       amountCents = ?,
       method = ?,
       service = ?,
       instructor = ?,
       notes = ?,
       priceItemKey = ?,
       priceItemLabel = ?
     WHERE id = ?
     RETURNING *`,
    [
      fields.clientId === null || fields.clientId === undefined
        ? null
        : Number(fields.clientId),
      String(fields.date),
      fields.competenceMonth !== undefined ? 1 : 0,
      normalizePaymentMonth(fields.competenceMonth),
      Number(fields.amountCents),
      String(fields.method || ""),
      String(fields.service || ""),
      String(fields.instructor || ""),
      String(fields.notes || ""),
      fields.priceItemKey || null,
      fields.priceItemLabel || null,
      Number(paymentId),
    ],
    actor,
    autoPromotion || requiresGapPolicy ? async (tx, payment, previousPayment) => {
      if (autoPromotion && await promotions.settleAutomaticPromotion(tx, null, payment, { paymentId: payment.id, actor, previousPayment })) return true;
      if (requiresGapPolicy) {
        throw Object.assign(new Error("Cliente scaduto: scegli da dove ripartire prima di salvare il pagamento."), { status: 422 });
      }
      return false;
    } : null,
  );
}

/**
 * Get payments for a specific client (for client detail page).
 */
async function getPaymentsByClientId(clientId, { ordinaryOnly = false } = {}) {
  await ensureDb();
  const result = await exec(
    `SELECT p.* FROM payments p WHERE p.clientId = ?
     ${ordinaryOnly ? "AND NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = p.id)" : ""}
     ORDER BY p.date DESC, p.id DESC`,
    [Number(clientId)],
  );
  return result.rows.map((p) => ({
    id: toNum(p.id),
    clientId: p.clientId === null ? null : toNum(p.clientId),
    date: toStr(p.date),
    competenceMonth: normalizePaymentMonth(p.competenceMonth),
    amountCents: toNum(p.amountCents, 0),
    method: toStr(p.method, ""),
    service: toStr(p.service, ""),
    instructor: toStr(p.instructor, ""),
    notes: toStr(p.notes, ""),
    priceItemKey: toNullStr(p.priceItemKey),
    priceItemLabel: toNullStr(p.priceItemLabel),
    createdAt: toNullStr(p.createdAt),
  }));
}

/**
 * Get enrollments for a specific client, joined with session data.
 */
async function getEnrollmentsByClientId(clientId) {
  await ensureDb();
  const result = await exec(
    `SELECT e.*, s.date AS sDate, s.startTime AS sStartTime, s.endTime AS sEndTime,
            s.service AS sService, s.instructor AS sInstructor, s.id AS sId
     FROM enrollments e
     LEFT JOIN sessions s ON s.id = e.sessionId
     WHERE e.clientId = ?
     ORDER BY s.date DESC, s.startTime DESC`,
    [Number(clientId)],
  );
  return result.rows.map((e) => ({
    id: toNum(e.id),
    sessionId: toNum(e.sessionId),
    clientId: toNum(e.clientId),
    status: toStr(e.status, "booked"),
    packageUsed: !!toNum(e.packageUsed, 0),
    needsCredit: !!toNum(e.needsCredit, 0),
    createdAt: toNullStr(e.createdAt),
    updatedAt: toNullStr(e.updatedAt),
    session: e.sId
      ? {
          id: toNum(e.sId),
          date: toStr(e.sDate),
          startTime: toStr(e.sStartTime),
          endTime: toStr(e.sEndTime),
          service: toStr(e.sService),
          instructor: toStr(e.sInstructor),
        }
      : null,
  }));
}

/**
 * Get dashboard stats counts using direct SQL.
 */
async function getDashboardCounts(today) {
  await ensureDb();
  const result = await exec(
    `SELECT
       SUM(CASE WHEN status = 'active' AND (endDate IS NULL OR endDate >= ?) THEN 1 ELSE 0 END) AS activeCount,
       SUM(CASE WHEN status = 'trial' AND (endDate IS NULL OR endDate >= ?) THEN 1 ELSE 0 END) AS trialCount,
       SUM(CASE WHEN (status = 'expired') OR (status != 'suspended' AND endDate IS NOT NULL AND endDate < ?) THEN 1 ELSE 0 END) AS expiredCount
     FROM clients`,
    [today, today, today],
  );
  const r = result.rows[0] || {};
  return {
    activeCount: toNum(r.activeCount, 0),
    trialCount: toNum(r.trialCount, 0),
    expiredCount: toNum(r.expiredCount, 0),
  };
}

async function getDashboardUpcomingWithSlots(today, horizonDays = 7) {
  await ensureDb();
  const safeToday = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "").trim())
    ? String(today).trim()
    : require("dayjs")().format("YYYY-MM-DD");
  const endHorizon = require("dayjs")(safeToday)
    .add(Number(horizonDays) || 7, "day")
    .format("YYYY-MM-DD");
  const result = await exec(
    `SELECT
       s.id, s.date, s.startTime, s.endTime, s.service, s.instructor, s.capacity,
       COUNT(e.id) AS activeEnrollments
     FROM sessions s
     LEFT JOIN enrollments e
       ON e.sessionId = s.id
      AND e.status != 'cancelled'
     WHERE s.date >= ?
       AND s.date <= ?
     GROUP BY s.id
     ORDER BY s.date ASC, s.startTime ASC, s.id ASC`,
    [safeToday, endHorizon],
  );

  return (result.rows || [])
    .map((s) => {
      const capacity = toNum(s.capacity, 0);
      const active = toNum(s.activeEnrollments, 0);
      const free = Math.max(0, capacity - active);
      const pct = capacity > 0 ? (free / capacity) * 100 : 0;
      return {
        id: toNum(s.id),
        date: toStr(s.date),
        startTime: toStr(s.startTime),
        endTime: toStr(s.endTime),
        service: toStr(s.service),
        instructor: toStr(s.instructor),
        capacity,
        free,
        pct,
      };
    })
    .filter((s) => s.free > 0);
}

async function getDashboardExpiringClients(today, days = 7) {
  await ensureDb();
  const safeToday = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "").trim())
    ? String(today).trim()
    : require("dayjs")().format("YYYY-MM-DD");
  const maxEndDate = require("dayjs")(safeToday)
    .add(Number(days) || 7, "day")
    .format("YYYY-MM-DD");
  const result = await exec(
    `SELECT id, fullName, service, instructor, endDate
     FROM clients
     WHERE status != 'suspended'
       AND endDate IS NOT NULL
       AND TRIM(endDate) != ''
       AND endDate >= ?
       AND endDate <= ?
       AND (
         status = 'active'
         OR (
           status = 'expired'
           AND (trialType IS NULL OR TRIM(trialType) = '' OR trialType = 'none')
         )
       )
     ORDER BY endDate ASC, fullName COLLATE NOCASE ASC`,
    [safeToday, maxEndDate],
  );
  return (result.rows || []).map((c) => ({
    id: toNum(c.id),
    fullName: toStr(c.fullName).trim(),
    service: toStr(c.service, ""),
    instructor: toStr(c.instructor, ""),
    endDate: toStr(c.endDate, ""),
  }));
}

async function getDashboardTrialsEndingSoon(today, days = 3) {
  await ensureDb();
  const safeToday = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "").trim())
    ? String(today).trim()
    : require("dayjs")().format("YYYY-MM-DD");
  const maxEndDate = require("dayjs")(safeToday)
    .add(Number(days) || 3, "day")
    .format("YYYY-MM-DD");
  const result = await exec(
    `SELECT id, fullName, endDate
     FROM clients
     WHERE status != 'suspended'
       AND endDate IS NOT NULL
       AND TRIM(endDate) != ''
       AND endDate >= ?
       AND endDate <= ?
       AND (
         status = 'trial'
         OR (
           status = 'expired'
           AND trialType IS NOT NULL
           AND TRIM(trialType) != ''
           AND trialType != 'none'
         )
       )
     ORDER BY endDate ASC, fullName COLLATE NOCASE ASC`,
    [safeToday, maxEndDate],
  );
  return (result.rows || []).map((c) => ({
    id: toNum(c.id),
    fullName: toStr(c.fullName).trim(),
    endDate: toStr(c.endDate, ""),
  }));
}

async function getPaymentsBreakdownByMonth(month) {
  await ensureDb();
  const { where, args } = buildPaymentsMonthWhereClause(month);
  const [byServiceRows, byInstructorRows] = await Promise.all([
    exec(
      `SELECT COALESCE(json_extract(part.value, '$.service'), p.service, '') AS key,
              COALESCE(SUM(COALESCE(json_extract(part.value, '$.amountCents'), p.amountCents)), 0) AS cents
       FROM payment_month_entries p LEFT JOIN json_each(p.promotionBreakdown) part
       ${where}
       GROUP BY key`,
      args,
    ),
    exec(
      `SELECT COALESCE(p.instructor, '') AS key, COALESCE(SUM(p.amountCents), 0) AS cents
       FROM payment_month_entries p
       ${where}
       GROUP BY COALESCE(p.instructor, '')`,
      args,
    ),
  ]);

  const mapRows = (rows) =>
    (rows || [])
      .map((r) => ({ key: toStr(r.key, ""), cents: toNum(r.cents, 0) }))
      .filter((r) => r.cents > 0)
      .sort((a, b) => b.cents - a.cents);

  return {
    byService: mapRows(byServiceRows.rows),
    byInstructor: mapRows(byInstructorRows.rows),
  };
}

async function getDashboardStudioInsights(today) {
  await ensureDb();

  const dayjs = require("dayjs");
  const safeToday = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "").trim())
    ? String(today).trim()
    : dayjs().format("YYYY-MM-DD");
  const anchor = dayjs(safeToday);
  const year = anchor.year();
  const currentMonth = anchor.format("YYYY-MM");
  const monthNames = [
    ["Gen", "Gennaio"],
    ["Feb", "Febbraio"],
    ["Mar", "Marzo"],
    ["Apr", "Aprile"],
    ["Mag", "Maggio"],
    ["Giu", "Giugno"],
    ["Lug", "Luglio"],
    ["Ago", "Agosto"],
    ["Set", "Settembre"],
    ["Ott", "Ottobre"],
    ["Nov", "Novembre"],
    ["Dic", "Dicembre"],
  ];

  const yearStart = `${year}-01`;
  const yearEnd = `${year + 1}-01`;
  const monthSql = "p.competenceMonth";

  const [monthlyRows, topPayerRows, consistentRows, yearPaymentRows] = await Promise.all([
    exec(
      `SELECT ${monthSql} AS month,
              COALESCE(SUM(p.amountCents), 0) AS cents,
              COUNT(*) AS paymentCount
         FROM payment_month_entries p
        WHERE ${monthSql} >= ?
          AND ${monthSql} < ?
        GROUP BY ${monthSql}
        ORDER BY month ASC`,
      [yearStart, yearEnd],
    ),
    exec(
      `SELECT p.clientId AS clientId,
              COALESCE(NULLIF(TRIM(c.fullName), ''), 'Cliente senza scheda') AS fullName,
              COALESCE(SUM(p.amountCents), 0) AS totalCents,
              COUNT(DISTINCT p.id) AS paymentCount,
              COUNT(DISTINCT ${monthSql}) AS activeMonths,
              MAX(p.date) AS latestPaymentDate
         FROM payment_month_entries p
         LEFT JOIN clients c ON c.id = p.clientId
        WHERE ${monthSql} >= ?
          AND ${monthSql} < ?
          AND p.clientId IS NOT NULL
        GROUP BY p.clientId
       HAVING COALESCE(SUM(p.amountCents), 0) > 0
        ORDER BY totalCents DESC,
                 activeMonths DESC,
                 fullName COLLATE NOCASE ASC
        LIMIT 5`,
      [yearStart, yearEnd],
    ),
    exec(
      `SELECT p.clientId AS clientId,
              COALESCE(NULLIF(TRIM(c.fullName), ''), 'Cliente senza scheda') AS fullName,
              COALESCE(SUM(p.amountCents), 0) AS totalCents,
              COUNT(DISTINCT p.id) AS paymentCount,
              COUNT(DISTINCT ${monthSql}) AS activeMonths,
              GROUP_CONCAT(DISTINCT ${monthSql}) AS monthsCsv,
              MAX(p.date) AS latestPaymentDate
         FROM payment_month_entries p
         LEFT JOIN clients c ON c.id = p.clientId
        WHERE ${monthSql} >= ?
          AND ${monthSql} < ?
          AND p.clientId IS NOT NULL
        GROUP BY p.clientId
       HAVING COUNT(DISTINCT ${monthSql}) > 0
        ORDER BY activeMonths DESC,
                 paymentCount DESC,
                 totalCents DESC,
                 fullName COLLATE NOCASE ASC
        LIMIT 5`,
      [yearStart, yearEnd],
    ),
    exec(
      "SELECT COUNT(DISTINCT id) AS paymentCount FROM payment_month_entries WHERE competenceMonth >= ? AND competenceMonth < ?",
      [yearStart, yearEnd],
    ),
  ]);

  const monthlyByKey = new Map(
    (monthlyRows.rows || []).map((row) => [
      toStr(row.month, ""),
      {
        cents: toNum(row.cents, 0),
        paymentCount: toNum(row.paymentCount, 0),
      },
    ]),
  );

  const monthsElapsed = Math.max(1, Math.min(12, anchor.month() + 1));
  const months = monthNames.map(([shortLabel, label], index) => {
    const month = `${year}-${String(index + 1).padStart(2, "0")}`;
    const values = monthlyByKey.get(month) || { cents: 0, paymentCount: 0 };
    return {
      month,
      shortLabel,
      label,
      cents: toNum(values.cents, 0),
      paymentCount: toNum(values.paymentCount, 0),
      isCurrent: month === currentMonth,
      isFuture: index + 1 > monthsElapsed,
    };
  });

  const maxMonthlyCents = Math.max(0, ...months.map((m) => m.cents));
  const totalYearCents = months.reduce((sum, m) => sum + m.cents, 0);
  const elapsedYearCents = months
    .slice(0, monthsElapsed)
    .reduce((sum, m) => sum + m.cents, 0);

  const bestMonth =
    months.reduce(
      (best, m) => (m.cents > (best ? best.cents : -1) ? m : best),
      null,
    ) || months[0];

  const withVisualPct = (value, max, minWhenPresent = 8) => {
    const n = toNum(value, 0);
    const m = toNum(max, 0);
    if (n <= 0 || m <= 0) return 0;
    return Math.max(minWhenPresent, Math.round((n / m) * 100));
  };

  const monthsWithPct = months.map((m) => ({
    ...m,
    visualPct: withVisualPct(m.cents, maxMonthlyCents, 6),
  }));

  const topPayersRaw = (topPayerRows.rows || []).map((row) => ({
    clientId: toNum(row.clientId),
    fullName: toStr(row.fullName).trim(),
    totalCents: toNum(row.totalCents, 0),
    paymentCount: toNum(row.paymentCount, 0),
    activeMonths: toNum(row.activeMonths, 0),
    latestPaymentDate: toStr(row.latestPaymentDate, ""),
  }));
  const maxTopPayerCents = Math.max(0, ...topPayersRaw.map((r) => r.totalCents));

  const topPayers = topPayersRaw.map((row) => ({
    ...row,
    visualPct: withVisualPct(row.totalCents, maxTopPayerCents, 10),
  }));

  const consistentClients = (consistentRows.rows || []).map((row) => {
    const activeMonths = toNum(row.activeMonths, 0);
    const monthsPaid = toStr(row.monthsCsv, "")
      .split(",")
      .map((m) => m.trim())
      .filter((m) => /^\d{4}-\d{2}$/.test(m))
      .sort();
    return {
      clientId: toNum(row.clientId),
      fullName: toStr(row.fullName).trim(),
      totalCents: toNum(row.totalCents, 0),
      paymentCount: toNum(row.paymentCount, 0),
      activeMonths,
      monthsPaid,
      latestPaymentDate: toStr(row.latestPaymentDate, ""),
      visualPct: withVisualPct(activeMonths, monthsElapsed, 12),
    };
  });

  return {
    year,
    currentMonth,
    monthsElapsed,
    months: monthsWithPct,
    totalYearCents,
    yearPaymentCount: toNum(yearPaymentRows.rows[0]?.paymentCount, 0),
    elapsedYearCents,
    averageMonthlyCents: Math.round(elapsedYearCents / monthsElapsed),
    currentMonthCents:
      monthsWithPct.find((m) => m.month === currentMonth)?.cents || 0,
    bestMonth,
    maxMonthlyCents,
    topPayers,
    consistentClients,
  };
}

/**
 * Sync lifecycle status:
 * 1) Attiva clienti con copertura pagamento mese corrente/futuro.
 * 2) Porta ad expired gli active con endDate nel passato.
 * 3) Porta a suspended i clienti scaduti da >= 2 mesi.
 * Returns total rows updated across steps.
 */
async function autoExpireClientsSql(today) {
  await ensureDb();
  const safeToday = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "").trim())
    ? String(today).trim()
    : require("dayjs")().format("YYYY-MM-DD");
  const suspendedCutoff = require("dayjs")(safeToday)
    .subtract(2, "month")
    .format("YYYY-MM-DD");
  const nowIso = new Date().toISOString();

  const lifecycleResults = await getClient().batch([
    { sql: `WITH latest_payments AS (
       SELECT
         p.clientId AS clientId,
         MAX(p.date) AS latestDate,
         date(MAX(${paymentMonthSql('p')}) || '-01', '+1 month', '-1 day') AS paidThrough
       FROM payments p
       WHERE p.clientId IS NOT NULL
         AND p.date IS NOT NULL
         AND TRIM(p.date) != ''
         AND NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = p.id)
       GROUP BY p.clientId
     )
     UPDATE clients
     SET
       endDate = CASE
         WHEN endDate IS NULL OR TRIM(endDate) = '' OR endDate < (
           SELECT lp.paidThrough
           FROM latest_payments lp
           WHERE lp.clientId = clients.id
         )
         THEN (
           SELECT lp.paidThrough
           FROM latest_payments lp
           WHERE lp.clientId = clients.id
         )
         ELSE endDate
       END,
       status = 'active',
       trialType = 'none',
       updatedAt = ?
     WHERE id IN (
       SELECT lp.clientId
       FROM latest_payments lp
       WHERE lp.paidThrough >= ?
     )
       AND (
         status != 'active'
         OR COALESCE(trialType, '') != 'none'
         OR endDate IS NULL
         OR TRIM(endDate) = ''
         OR endDate < (
           SELECT lp2.paidThrough
           FROM latest_payments lp2
           WHERE lp2.clientId = clients.id
         )
       )`, args: [nowIso, safeToday] },
    { sql: `UPDATE clients SET status = 'expired', updatedAt = ?
     WHERE status = 'active'
       AND endDate IS NOT NULL
       AND TRIM(endDate) != ''
       AND endDate < ?`, args: [nowIso, safeToday] },
    { sql: `UPDATE clients SET status = 'suspended', updatedAt = ?
     WHERE status != 'suspended'
       AND endDate IS NOT NULL
       AND TRIM(endDate) != ''
       AND endDate <= ?`, args: [nowIso, suspendedCutoff] },
  ], "write");
  const activated = lifecycleResults[0];

  const expired = lifecycleResults[1];

  const suspended = lifecycleResults[2];
  return (
    Number(activated.rowsAffected || 0) +
    Number(expired.rowsAffected || 0) +
    Number(suspended.rowsAffected || 0)
  );
}

/**
 * Get clients list with optional filters, sorted and paginated.
 */
async function getClientsList({ q, status, service, sort, limit, offset } = {}) {
  await ensureDb();

  let sql = "SELECT * FROM clients WHERE 1=1";
  const args = [];

  if (q) {
    sql += " AND (LOWER(fullName) LIKE ? OR LOWER(phone) LIKE ? OR LOWER(email) LIKE ?)";
    const pattern = `%${q.toLowerCase()}%`;
    args.push(pattern, pattern, pattern);
  }
  if (status && status !== "all") {
    sql += " AND status = ?";
    args.push(status);
  }
  if (service && service !== "all") {
    sql += " AND service = ?";
    args.push(service);
  }

  // Sorting
  switch (sort) {
    case "name_desc":
      sql += " ORDER BY fullName COLLATE NOCASE DESC";
      break;
    case "service_asc":
      sql +=
        " ORDER BY CASE WHEN service IS NULL OR service = '' THEN 1 ELSE 0 END, service COLLATE NOCASE ASC, fullName COLLATE NOCASE ASC";
      break;
    case "service_desc":
      sql +=
        " ORDER BY CASE WHEN service IS NULL OR service = '' THEN 1 ELSE 0 END, service COLLATE NOCASE DESC, fullName COLLATE NOCASE ASC";
      break;
    case "price_desc":
      sql +=
        " ORDER BY COALESCE((SELECT p.amountCents FROM payments p WHERE p.clientId = clients.id ORDER BY p.date DESC, p.id DESC LIMIT 1), -1) DESC, fullName COLLATE NOCASE ASC";
      break;
    case "price_asc":
      sql +=
        " ORDER BY COALESCE((SELECT p.amountCents FROM payments p WHERE p.clientId = clients.id ORDER BY p.date DESC, p.id DESC LIMIT 1), 1000000000) ASC, fullName COLLATE NOCASE ASC";
      break;
    case "end_asc":
      sql += " ORDER BY CASE WHEN endDate IS NULL OR endDate = '' THEN 1 ELSE 0 END, endDate ASC";
      break;
    case "end_desc":
      sql += " ORDER BY CASE WHEN endDate IS NULL OR endDate = '' THEN 1 ELSE 0 END, endDate DESC";
      break;
    case "updated_desc":
      sql += " ORDER BY updatedAt DESC";
      break;
    default:
      sql += " ORDER BY fullName COLLATE NOCASE ASC";
      break;
  }

  if (limit) {
    sql += " LIMIT ?";
    args.push(Number(limit));
    if (offset) {
      sql += " OFFSET ?";
      args.push(Number(offset));
    }
  }

  const result = await exec(sql, args);
  return result.rows.map((c) => ({
    id: toNum(c.id),
    fullName: toStr(c.fullName).trim(),
    phone: toStr(c.phone, ""),
    email: toStr(c.email, ""),
    status: toStr(c.status, ""),
    trialType: toStr(c.trialType, ""),
    service: toStr(c.service, ""),
    instructor: toStr(c.instructor, ""),
    planKind: toStr(c.planKind, ""),
    startDate: toStr(c.startDate, ""),
    endDate: toStr(c.endDate, ""),
    packageTotal: toNum(c.packageTotal, 0),
    packageRemaining: toNum(c.packageRemaining, 0),
    weeklyFrequency: toNum(c.weeklyFrequency, 0),
    notes: toStr(c.notes, ""),
    statusReason: toNullStr(c.statusReason),
    statusChangedAt: toNullStr(c.statusChangedAt),
    statusChangedByUserId:
      c.statusChangedByUserId == null ? null : toNum(c.statusChangedByUserId),
    statusChangedByUsername: toNullStr(c.statusChangedByUsername),
    lastContactedAt: toNullStr(c.lastContactedAt),
    snoozedUntil: toNullStr(c.snoozedUntil),
    nextFollowupDate: toStr(c.nextFollowupDate, ""),
    uploadToken: toNullStr(c.uploadToken),
    createdAt: toNullStr(c.createdAt),
    updatedAt: toNullStr(c.updatedAt),
  }));
}

/**
 * Get total clients count (for pagination).
 */
async function getClientsCount({ q, status, service } = {}) {
  await ensureDb();
  let sql = "SELECT COUNT(*) AS cnt FROM clients WHERE 1=1";
  const args = [];

  if (q) {
    sql += " AND (LOWER(fullName) LIKE ? OR LOWER(phone) LIKE ? OR LOWER(email) LIKE ?)";
    const pattern = `%${q.toLowerCase()}%`;
    args.push(pattern, pattern, pattern);
  }
  if (status && status !== "all") {
    sql += " AND status = ?";
    args.push(status);
  }
  if (service && service !== "all") {
    sql += " AND service = ?";
    args.push(service);
  }

  const result = await exec(sql, args);
  return toNum(result.rows[0]?.cnt, 0);
}

/**
 * Delete a client and all related data using direct SQL.
 */
async function deleteClientById(clientId) {
  await ensureDb();
  const client = getClient();
  await client.batch([
    { sql: "DELETE FROM client_renewals WHERE clientId = ?", args: [Number(clientId)] },
    { sql: "DELETE FROM payment_receipts WHERE clientId = ?", args: [Number(clientId)] },
    { sql: "DELETE FROM enrollments WHERE clientId = ?", args: [Number(clientId)] },
    { sql: "DELETE FROM payments WHERE clientId = ?", args: [Number(clientId)] },
    { sql: "DELETE FROM clients WHERE id = ?", args: [Number(clientId)] },
  ]);
}

/**
 * Update a client field directly.
 */
async function updateClientFields(clientId, fields) {
  await ensureDb();
  const sets = [];
  const args = [];
  for (const [key, value] of Object.entries(fields)) {
    sets.push(`${key} = ?`);
    args.push(value);
  }
  if (!sets.length) return;
  args.push(Number(clientId));
  await exec(`UPDATE clients SET ${sets.join(", ")} WHERE id = ?`, args);

  if (
    Object.prototype.hasOwnProperty.call(fields, "uploadToken") &&
    fields.uploadToken
  ) {
    await upsertReceiptUploadLinkFromTokenRaw(
      Number(clientId),
      String(fields.uploadToken),
      {
        status: "active",
        metadata: {
          source: "updateClientFields",
          neverExpires: true,
          tokenVersion: "v2",
        },
      },
    );
  }
}

/**
 * Insert a client directly (returns the new id).
 */
async function insertClient(clientData, { enrollSessionId = null, returnDetails = false } = {}) {
  await ensureDb();
  const client = getClient();

  const statements = [
    {
      sql: `INSERT INTO clients(
        id, fullName, phone, email, status, trialType, service, instructor,
        planKind, startDate, endDate, packageTotal, packageRemaining, weeklyFrequency,
        notes, statusReason, statusChangedAt, statusChangedByUserId, statusChangedByUsername,
        lastContactedAt, snoozedUntil, nextFollowupDate, uploadToken, createdAt, updatedAt
      ) VALUES(
        (SELECT MAX(COALESCE((SELECT nextId FROM meta_nextids WHERE key = 'clients'), 1), COALESCE(MAX(id) + 1, 1)) FROM clients),
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      ) RETURNING id`,
      args: [
        String(clientData.fullName || "").trim(),
        String(clientData.phone || ""),
        String(clientData.email || ""),
        String(clientData.status || ""),
        String(clientData.trialType || ""),
        String(clientData.service || ""),
        String(clientData.instructor || ""),
        String(clientData.planKind || ""),
        String(clientData.startDate || ""),
        String(clientData.endDate || ""),
        Number(clientData.packageTotal || 0),
        Number(clientData.packageRemaining || 0),
        Number(clientData.weeklyFrequency || 0),
        String(clientData.notes || ""),
        clientData.statusReason ? String(clientData.statusReason) : null,
        clientData.statusChangedAt ? String(clientData.statusChangedAt) : null,
        clientData.statusChangedByUserId != null
          ? Number(clientData.statusChangedByUserId)
          : null,
        clientData.statusChangedByUsername
          ? String(clientData.statusChangedByUsername)
          : null,
        clientData.lastContactedAt || null,
        clientData.snoozedUntil || null,
        String(clientData.nextFollowupDate || ""),
        clientData.uploadToken || null,
        clientData.createdAt || new Date().toISOString(),
        clientData.updatedAt || new Date().toISOString(),
      ],
    },
    {
      sql: "UPDATE meta_nextids SET nextId = MAX(nextId, last_insert_rowid() + 1) WHERE key = 'clients'",
      args: [],
    },
  ];
  const sessionId = Number(enrollSessionId);
  if (sessionId > 0) {
    statements.push({
      sql: 'SELECT id FROM sessions WHERE id = ?', args: [sessionId],
    });
    statements.push({
      sql: `INSERT INTO enrollments(id, sessionId, clientId, status, packageUsed, needsCredit, createdAt, updatedAt)
            SELECT (SELECT MAX(COALESCE((SELECT nextId FROM meta_nextids WHERE key = 'enrollments'), 1), COALESCE(MAX(id) + 1, 1)) FROM enrollments),
                   s.id, last_insert_rowid(), 'booked', 0, 0, ?, ?
            FROM sessions s WHERE s.id = ?
              AND (SELECT COUNT(*) FROM enrollments e WHERE e.sessionId = s.id AND e.status != 'cancelled') < s.capacity
            RETURNING clientId`,
      args: [clientData.createdAt || new Date().toISOString(), clientData.updatedAt || new Date().toISOString(), sessionId],
    });
    statements.push({
      sql: "UPDATE meta_nextids SET nextId = MAX(nextId, (SELECT COALESCE(MAX(id), 0) + 1 FROM enrollments)) WHERE key = 'enrollments'", args: [],
    });
  }
  const results = await client.batch(statements, 'write');
  const id = Number(results[0].rows[0].id);

  if (clientData && clientData.uploadToken) {
    await upsertReceiptUploadLinkFromTokenRaw(id, String(clientData.uploadToken), {
      status: "active",
      metadata: { source: "insertClient", neverExpires: true, tokenVersion: "v2" },
    });
  }

  if (returnDetails) return { id, enrolled: sessionId > 0 && results[3].rows.length > 0, sessionExists: sessionId > 0 && results[2].rows.length > 0 };
  return id;
}

/**
 * Get full client by ID (all fields).
 */
async function getFullClientById(clientId) {
  await ensureDb();
  const result = await exec("SELECT * FROM clients WHERE id = ? LIMIT 1", [
    Number(clientId),
  ]);
  if (!result.rows.length) return null;
  const c = result.rows[0];
  return {
    id: toNum(c.id),
    fullName: toStr(c.fullName).trim(),
    phone: toStr(c.phone, ""),
    email: toStr(c.email, ""),
    status: toStr(c.status, ""),
    trialType: toStr(c.trialType, ""),
    service: toStr(c.service, ""),
    instructor: toStr(c.instructor, ""),
    planKind: toStr(c.planKind, ""),
    startDate: toStr(c.startDate, ""),
    endDate: toStr(c.endDate, ""),
    packageTotal: toNum(c.packageTotal, 0),
    packageRemaining: toNum(c.packageRemaining, 0),
    weeklyFrequency: toNum(c.weeklyFrequency, 0),
    notes: toStr(c.notes, ""),
    statusReason: toNullStr(c.statusReason),
    statusChangedAt: toNullStr(c.statusChangedAt),
    statusChangedByUserId:
      c.statusChangedByUserId == null ? null : toNum(c.statusChangedByUserId),
    statusChangedByUsername: toNullStr(c.statusChangedByUsername),
    lastContactedAt: toNullStr(c.lastContactedAt),
    snoozedUntil: toNullStr(c.snoozedUntil),
    nextFollowupDate: toStr(c.nextFollowupDate, ""),
    uploadToken: toNullStr(c.uploadToken),
    createdAt: toNullStr(c.createdAt),
    updatedAt: toNullStr(c.updatedAt),
  };
}

async function insertClientRenewal(renewal) {
  await ensureDb();
  const result = await exec(
    `INSERT INTO client_renewals(
      clientId, source, paymentId, months, gapPolicy, oldEndDate, newEndDate,
      oldStatus, newStatus, oldTrialType, newTrialType, userId, username, note, createdAt
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(renewal.clientId),
      String(renewal.source || "manual"),
      renewal.paymentId == null ? null : Number(renewal.paymentId),
      Number(renewal.months == null ? 1 : renewal.months),
      renewal.gapPolicy ? String(renewal.gapPolicy) : null,
      String(renewal.oldEndDate || ""),
      String(renewal.newEndDate || ""),
      String(renewal.oldStatus || ""),
      String(renewal.newStatus || ""),
      String(renewal.oldTrialType || ""),
      String(renewal.newTrialType || ""),
      renewal.userId == null ? null : Number(renewal.userId),
      String(renewal.username || ""),
      String(renewal.note || ""),
      String(renewal.createdAt || new Date().toISOString()),
    ],
  );

  const maybeId = toNum(result && result.lastInsertRowid, 0);
  if (maybeId > 0) return maybeId;

  const fallback = await exec(
    "SELECT id FROM client_renewals WHERE clientId = ? ORDER BY id DESC LIMIT 1",
    [Number(renewal.clientId)],
  );
  return toNum(fallback.rows[0] && fallback.rows[0].id, 0);
}

async function getClientRenewalsByClientId(clientId, { limit } = {}) {
  await ensureDb();
  const id = Number(clientId);
  const [history, clients, payments] = await Promise.all([
    exec("SELECT * FROM client_renewals WHERE clientId = ? ORDER BY id", [id]),
    exec("SELECT * FROM clients WHERE id = ?", [id]),
    exec("SELECT * FROM payments WHERE clientId = ?", [id]),
  ]);
  if (!clients.rows.length) return [];
  const visible = [];
  require('./renewalLifecycle').replayRenewals(clients.rows[0], history.rows, payments.rows, visible);
  visible.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || Number(b.id) - Number(a.id));
  const selected = Number.isFinite(Number(limit)) && Number(limit) > 0 ? visible.slice(0, Math.floor(Number(limit))) : visible;
  return selected.map((r) => ({
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    source: toStr(r.source, ""),
    paymentId: r.paymentId == null ? null : toNum(r.paymentId),
    months: toNum(r.months, 1),
    gapPolicy: toNullStr(r.gapPolicy),
    oldEndDate: toStr(r.oldEndDate, ""),
    newEndDate: toStr(r.newEndDate, ""),
    oldStatus: toStr(r.oldStatus, ""),
    newStatus: toStr(r.newStatus, ""),
    oldTrialType: toStr(r.oldTrialType, ""),
    newTrialType: toStr(r.newTrialType, ""),
    userId: r.userId == null ? null : toNum(r.userId),
    username: toStr(r.username, ""),
    cancelledAt: toNullStr(r.cancelledAt),
    cancelledPaymentId: r.cancelledPaymentId == null ? null : toNum(r.cancelledPaymentId),
    paymentSnapshot: toNullStr(r.paymentSnapshot),
    note: toStr(r.note, ""),
    createdAt: toStr(r.createdAt, ""),
  }));
}

async function getClientRenewalByPaymentId(paymentId) {
  await ensureDb();
  if (!Number.isFinite(Number(paymentId)) || Number(paymentId) <= 0) return null;
  const result = await exec(
    "SELECT * FROM client_renewals WHERE paymentId = ? AND cancelledAt IS NULL ORDER BY id DESC LIMIT 1",
    [Number(paymentId)],
  );
  if (!result.rows.length) return null;
  const r = result.rows[0];
  return {
    id: toNum(r.id),
    clientId: toNum(r.clientId),
    source: toStr(r.source, ""),
    paymentId: r.paymentId == null ? null : toNum(r.paymentId),
    months: toNum(r.months, 1),
    gapPolicy: toNullStr(r.gapPolicy),
    oldEndDate: toStr(r.oldEndDate, ""),
    newEndDate: toStr(r.newEndDate, ""),
    oldStatus: toStr(r.oldStatus, ""),
    newStatus: toStr(r.newStatus, ""),
    oldTrialType: toStr(r.oldTrialType, ""),
    newTrialType: toStr(r.newTrialType, ""),
    userId: r.userId == null ? null : toNum(r.userId),
    username: toStr(r.username, ""),
    cancelledAt: toNullStr(r.cancelledAt),
    cancelledPaymentId: r.cancelledPaymentId == null ? null : toNum(r.cancelledPaymentId),
    paymentSnapshot: toNullStr(r.paymentSnapshot),
    note: toStr(r.note, ""),
    createdAt: toStr(r.createdAt, ""),
  };
}

// --------------- Priority 2: Payment audit trail ---------------

let _paymentAuditInitPromise = null;
async function ensurePaymentAuditTable() {
  if (_paymentAuditInitPromise) return _paymentAuditInitPromise;
  _paymentAuditInitPromise = (async () => {
  await safeCreateIndex("SELECT 1"); // no-op to ensure DB is ready
  await exec(`
    CREATE TABLE IF NOT EXISTS payment_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      paymentId INTEGER NOT NULL,
      userId INTEGER,
      username TEXT,
      action TEXT NOT NULL,
      changesSummary TEXT,
      oldData TEXT,
      newData TEXT,
      createdAt TEXT NOT NULL
    )
  `);
  await safeCreateIndex(
    "CREATE INDEX IF NOT EXISTS idx_payment_audit_paymentId ON payment_audit(paymentId)",
  );

  })().catch(error => { _paymentAuditInitPromise = null; throw error; });
  return _paymentAuditInitPromise;
}

async function insertPaymentAudit(audit) {
  await ensureDb();
  await ensurePaymentAuditTable();
  await exec(
    `INSERT INTO payment_audit(paymentId, userId, username, action, changesSummary, oldData, newData, createdAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(audit.paymentId),
      audit.userId != null ? Number(audit.userId) : null,
      String(audit.username || ""),
      String(audit.action || ""),
      String(audit.changesSummary || ""),
      audit.oldData ? JSON.stringify(audit.oldData) : null,
      audit.newData ? JSON.stringify(audit.newData) : null,
      new Date().toISOString(),
    ],
  );
}

async function getPaymentAuditLog(paymentId) {
  await ensureDb();
  await ensurePaymentAuditTable();
  const result = await exec(
    "SELECT * FROM payment_audit WHERE paymentId = ? ORDER BY id DESC",
    [Number(paymentId)],
  );
  return result.rows.map((r) => ({
    id: toNum(r.id),
    paymentId: toNum(r.paymentId),
    userId: r.userId != null ? toNum(r.userId) : null,
    username: toStr(r.username, ""),
    action: toStr(r.action, ""),
    changesSummary: toStr(r.changesSummary, ""),
    oldData: r.oldData ? JSON.parse(toStr(r.oldData, "{}")) : null,
    newData: r.newData ? JSON.parse(toStr(r.newData, "{}")) : null,
    createdAt: toStr(r.createdAt),
  }));
}

async function batchRead(statements) {
  await ensureDb();
  return getClient().batch(statements, 'read');
}

const { applyPaymentRenewal, updatePaymentWithRenewal, backfillPaymentCompetence, cancelPaymentRenewal,
  deletePaymentWithRenewal, reconcileClientRenewals, reconcileAllClientRenewals } =
  require("./renewalStore")({ getClient, ensureDb });
const { readCalendarRoster, applyCalendarRoster, listCalendarRosterArchive, restoreCalendarRosterArchive } =
  require("./calendarRosterStore")({ getClient, ensureDb });
const { readInstructorRealignmentSnapshot, applyInstructorRealignment } =
  require("./instructorRealignment").instructorRealignmentStore({ getClient, ensureDb, ensurePaymentAuditTable });

const promotionTransaction = require("./writeTransaction").createWriteTransaction({ getClient, ensureDb });
const promotions = require("./promotionStore").promotionStore({
  getClient, transaction: promotionTransaction, ensureDb, insertPaymentRow, cancelPaymentRenewal,
});

module.exports = {
  promotions,
  readInstructorRealignmentSnapshot,
  applyInstructorRealignment,
  readCalendarRoster,
  applyCalendarRoster,
  listCalendarRosterArchive,
  restoreCalendarRosterArchive,
  applyPaymentRenewal,
  reconcileClientRenewals,
  reconcileAllClientRenewals,
  batchRead,
  ensureDb,
  closeDb,
  readDb,
  writeDb,
  nextId,
  exec,
  insertPayment,
  insertPaymentIdempotent,
  findPaymentByIdempotencyToken,
  getPushSubscriptionsByRoles,
  findClientById,
  findClientByUploadToken,
  upsertReceiptUploadLinkFromToken,
  resolveReceiptUploadLinkByToken,
  getReceiptUploadLinkByClientId,
  getReceiptUploadActivityByClientId,
  getReceiptUploadActivityByClientIds,
  setReceiptUploadLinkStatusByClientId,
  touchReceiptUploadLinkLastUsed,
  insertReceiptUploadAudit,
  issueReceiptUploadGrant,
  findReceiptUploadGrantByToken,
  confirmReceiptUploadGrant,
  insertReceipt,
  findLatestPaymentReceiptByClientMonth,
  replacePaymentReceiptUpload,
  countReceiptsByClientId,
  getReceiptsByClientId,
  getReceiptFile,
  getPaymentReceiptById,
  getReceiptLinkedPayments,
  linkPaymentToReceipt,
  setPrimaryPaymentForReceipt,
  unlinkPaymentFromReceipt,
  updatePaymentReceiptFields,
  deleteReceipt,
  setClientUploadToken,
  setClientUploadTokensBatch,
  createReceiptForPayment,
  getReceiptById,
  findReceiptByPaymentId,
  getReceiptsByPaymentIds,
  listReceipts,
  deleteGeneratedReceipt,
  findReceiptByTokenHash,
  rotateReceiptPublicToken,
  // Priority 1: Direct SQL operations
  getPaymentsByMonth,
  async getPaymentMonthEntries() {
    await ensureDb();
    return (await exec("SELECT * FROM payment_month_entries")).rows;
  },
  getPaymentsCountByMonth,
  getPaymentsTotalByMonth,
  deletePaymentById,
  getPaymentById,
  updatePayment,
  getPaymentsByClientId,
  getEnrollmentsByClientId,
  getDashboardCounts,
  getDashboardUpcomingWithSlots,
  getDashboardExpiringClients,
  getDashboardTrialsEndingSoon,
  getPaymentsBreakdownByMonth,
  getDashboardStudioInsights,
  autoExpireClientsSql,
  getClientsList,
  getClientsCount,
  deleteClientById,
  updateClientFields,
  insertClient,
  getFullClientById,
  insertClientRenewal,
  getClientRenewalsByClientId,
  getClientRenewalByPaymentId,
  // Priority 2: Payment audit
  ensurePaymentAuditTable,
  insertPaymentAudit,
  getPaymentAuditLog,
};
