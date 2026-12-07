const fs = require("fs");
const path = require("path");
const { createClient } = require("@libsql/client");

const DATA_DIR = path.join(process.cwd(), "data");
const SOURCE_FILE = path.join(DATA_DIR, "cmc.sqlite");

const DEST_URL = process.env.TURSO_DATABASE_URL;
const DEST_TOKEN = process.env.TURSO_AUTH_TOKEN;

function must(v, name) {
  if (!v) {
    console.error(`[migrate] Manca ${name}`);
    process.exit(1);
  }
  return v;
}

async function exec(client, sql, args = []) {
  return client.execute({ sql, args });
}

async function safeSelect(client, sql) {
  try {
    const r = await exec(client, sql);
    return Array.isArray(r.rows) ? r.rows : [];
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    // tabella inesistente o schema vecchio: ok, torna vuoto
    if (
      msg.toLowerCase().includes("no such table") ||
      msg.toLowerCase().includes("no such column")
    ) {
      return [];
    }
    throw e;
  }
}

async function safeExec(client, sql) {
  try {
    await exec(client, sql);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).toLowerCase();
    if (
      msg.includes("duplicate column") ||
      msg.includes("already exists")
    ) {
      return;
    }
    throw e;
  }
}

async function ensureSchema(dest) {
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS meta_nextids ( key TEXT PRIMARY KEY, nextId INTEGER NOT NULL )`,
  );
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS app_bootstrap ( key TEXT PRIMARY KEY, value TEXT NOT NULL, updatedAt TEXT NOT NULL )`,
  );
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS users ( id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, passwordHash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'staff', createdAt TEXT NOT NULL )`,
  );
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS clients ( id INTEGER PRIMARY KEY, fullName TEXT NOT NULL, phone TEXT, email TEXT, status TEXT, trialType TEXT, service TEXT, instructor TEXT, planKind TEXT, startDate TEXT, endDate TEXT, packageTotal INTEGER, packageRemaining INTEGER, weeklyFrequency INTEGER, notes TEXT, lastContactedAt TEXT, snoozedUntil TEXT, nextFollowupDate TEXT, uploadToken TEXT, createdAt TEXT, updatedAt TEXT )`,
  );

  // sessions con campi Google
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS sessions ( id INTEGER PRIMARY KEY, date TEXT NOT NULL, startTime TEXT NOT NULL, endTime TEXT NOT NULL, service TEXT NOT NULL, instructor TEXT NOT NULL, capacity INTEGER NOT NULL, notes TEXT, coursePresetId INTEGER, googleEventId TEXT, googleCalendarId TEXT, googleUpdatedAt TEXT, createdAt TEXT )`,
  );

  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS calendar_course_presets (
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
    )`,
  );
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS calendar_course_exclusions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coursePresetId INTEGER NOT NULL,
      date TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      UNIQUE(coursePresetId, date)
    )`,
  );

  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS enrollments ( id INTEGER PRIMARY KEY, sessionId INTEGER NOT NULL, clientId INTEGER NOT NULL, status TEXT NOT NULL, packageUsed INTEGER NOT NULL DEFAULT 0, needsCredit INTEGER NOT NULL DEFAULT 0, createdAt TEXT, updatedAt TEXT )`,
  );
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS payments ( id INTEGER PRIMARY KEY, clientId INTEGER, date TEXT NOT NULL, competenceMonth TEXT, amountCents INTEGER NOT NULL, method TEXT, service TEXT, instructor TEXT, notes TEXT, idempotencyToken TEXT, priceItemKey TEXT, priceItemLabel TEXT, createdAt TEXT )`,
  );

  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS push_subscriptions ( id INTEGER PRIMARY KEY, userId INTEGER NOT NULL, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, userAgent TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL )`,
  );

  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS payment_receipts ( id INTEGER PRIMARY KEY, clientId INTEGER NOT NULL, filename TEXT NOT NULL, mimeType TEXT NOT NULL, fileBase64 TEXT NOT NULL, note TEXT, createdAt TEXT NOT NULL )`,
  );
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS receipt_shared_submissions (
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
      reviewedByUsername TEXT
    )`,
  );

  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS payment_idempotency ( id INTEGER PRIMARY KEY AUTOINCREMENT, idempotencyKey TEXT NOT NULL UNIQUE, requestHash TEXT NOT NULL, paymentId INTEGER, status TEXT NOT NULL DEFAULT 'processing', createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL )`,
  );

  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS payment_audit ( id INTEGER PRIMARY KEY AUTOINCREMENT, paymentId INTEGER NOT NULL, userId INTEGER, username TEXT, action TEXT NOT NULL, changesSummary TEXT, oldDataJson TEXT, newDataJson TEXT, createdAt TEXT NOT NULL )`,
  );

  // google_calendar_auth
  await exec(
    dest,
    `CREATE TABLE IF NOT EXISTS google_calendar_auth ( userId INTEGER PRIMARY KEY, refreshToken TEXT NOT NULL, scope TEXT, tokenType TEXT, calendarId TEXT NOT NULL DEFAULT 'primary', syncToken TEXT, lastImportedAt TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL )`,
  );

  // ✅ indice unico: UNIQUE consente più NULL, quindi niente WHERE
  await exec(
    dest,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_googleEventId_unique ON sessions(googleEventId)`,
  );
  await exec(
    dest,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_idempotencyToken ON payments(idempotencyToken)`,
  );
  await exec(
    dest,
    `CREATE INDEX IF NOT EXISTS idx_payment_receipts_clientId ON payment_receipts(clientId)`,
  );
  await exec(
    dest,
    `CREATE INDEX IF NOT EXISTS idx_payment_idempotency_paymentId ON payment_idempotency(paymentId)`,
  );
  await exec(
    dest,
    `CREATE INDEX IF NOT EXISTS idx_payment_audit_paymentId ON payment_audit(paymentId)`,
  );

  // Compat con DB destinazione già esistente
  await safeExec(dest, "ALTER TABLE clients ADD COLUMN uploadToken TEXT");
  await safeExec(dest, "ALTER TABLE payments ADD COLUMN idempotencyToken TEXT");
  await safeExec(dest, "ALTER TABLE payments ADD COLUMN priceItemKey TEXT");
  await safeExec(dest, "ALTER TABLE payments ADD COLUMN priceItemLabel TEXT");
  await safeExec(dest, "ALTER TABLE payments ADD COLUMN competenceMonth TEXT");
  await safeExec(dest, "ALTER TABLE sessions ADD COLUMN coursePresetId INTEGER");
  await exec(
    dest,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_course_preset_date
     ON sessions(coursePresetId, date)`,
  );
  await exec(
    dest,
    `CREATE INDEX IF NOT EXISTS idx_calendar_course_presets_schedule
     ON calendar_course_presets(isActive, dayOfWeek, startTime)`,
  );

  for (const k of [
    "users",
    "clients",
    "sessions",
    "enrollments",
    "payments",
    "push_subscriptions",
    "payment_receipts",
  ]) {
    await exec(
      dest,
      "INSERT OR IGNORE INTO meta_nextids(key, nextId) VALUES(?, ?)",
      [k, 1],
    );
  }
}

async function main() {
  must(DEST_URL, "TURSO_DATABASE_URL");
  must(DEST_TOKEN, "TURSO_AUTH_TOKEN");

  if (!fs.existsSync(SOURCE_FILE)) {
    console.error(`[migrate] Non trovo il DB sorgente: ${SOURCE_FILE}`);
    process.exit(1);
  }

  const source = createClient({ url: `file:${SOURCE_FILE}` });
  const dest = createClient({ url: DEST_URL, authToken: DEST_TOKEN });

  await ensureSchema(dest);

  const meta = await safeSelect(source, "SELECT key, nextId FROM meta_nextids");
  const users = await safeSelect(source, "SELECT * FROM users");
  const clients = await safeSelect(source, "SELECT * FROM clients");
  const sessions = await safeSelect(source, "SELECT * FROM sessions");
  const coursePresets = await safeSelect(
    source,
    "SELECT * FROM calendar_course_presets",
  );
  const courseExclusions = await safeSelect(
    source,
    "SELECT * FROM calendar_course_exclusions",
  );
  const enrollments = await safeSelect(source, "SELECT * FROM enrollments");
  const payments = await safeSelect(source, "SELECT * FROM payments");
  const googleAuth = await safeSelect(
    source,
    "SELECT * FROM google_calendar_auth",
  );
  const pushSubscriptions = await safeSelect(
    source,
    "SELECT * FROM push_subscriptions",
  );
  const paymentReceipts = await safeSelect(source, "SELECT * FROM payment_receipts");
  const sharedReceiptSubmissions = await safeSelect(
    source,
    "SELECT * FROM receipt_shared_submissions",
  );
  const sharedUploadTokenRows = await safeSelect(
    source,
    "SELECT key, value, updatedAt FROM app_bootstrap WHERE key = 'receipt_shared_upload_token_v1'",
  );
  const paymentIdempotency = await safeSelect(
    source,
    "SELECT * FROM payment_idempotency",
  );
  const paymentAudit = await safeSelect(source, "SELECT * FROM payment_audit");

  const statements = [];
  statements.push({ sql: "DELETE FROM receipt_shared_submissions", args: [] });
  statements.push({ sql: "DELETE FROM payment_idempotency", args: [] });
  statements.push({ sql: "DELETE FROM payment_audit", args: [] });
  statements.push({ sql: "DELETE FROM payment_receipts", args: [] });
  statements.push({ sql: "DELETE FROM enrollments", args: [] });
  statements.push({ sql: "DELETE FROM payments", args: [] });
  statements.push({ sql: "DELETE FROM sessions", args: [] });
  statements.push({ sql: "DELETE FROM calendar_course_exclusions", args: [] });
  statements.push({ sql: "DELETE FROM calendar_course_presets", args: [] });
  statements.push({ sql: "DELETE FROM clients", args: [] });
  statements.push({ sql: "DELETE FROM push_subscriptions", args: [] });
  statements.push({ sql: "DELETE FROM google_calendar_auth", args: [] });
  statements.push({ sql: "DELETE FROM users", args: [] });
  statements.push({ sql: "DELETE FROM meta_nextids", args: [] });

  for (const r of meta) {
    statements.push({
      sql: "INSERT INTO meta_nextids(key, nextId) VALUES(?, ?)",
      args: [String(r.key), Number(r.nextId || 1)],
    });
  }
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
      args: [k, 1],
    });
  }

  for (const u of users) {
    statements.push({
      sql: "INSERT INTO users(id, username, passwordHash, role, createdAt) VALUES(?, ?, ?, ?, ?)",
      args: [
        Number(u.id),
        String(u.username || ""),
        String(u.passwordHash || ""),
        String(u.role || "staff"),
        String(u.createdAt || new Date().toISOString()),
      ],
    });
  }

  for (const g of googleAuth) {
    statements.push({
      sql: `
        INSERT INTO google_calendar_auth(
          userId, refreshToken, scope, tokenType, calendarId, syncToken,
          lastImportedAt, createdAt, updatedAt
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        Number(g.userId),
        String(g.refreshToken || ""),
        g.scope == null ? "" : String(g.scope),
        g.tokenType == null ? "" : String(g.tokenType),
        String(g.calendarId || "primary"),
        g.syncToken ? String(g.syncToken) : null,
        g.lastImportedAt ? String(g.lastImportedAt) : null,
        String(g.createdAt || new Date().toISOString()),
        String(g.updatedAt || new Date().toISOString()),
      ],
    });
  }

  for (const c of clients) {
    statements.push({
      sql: `
        INSERT INTO clients(
          id, fullName, phone, email, status, trialType, service, instructor,
          planKind, startDate, endDate, packageTotal, packageRemaining, weeklyFrequency,
          notes, lastContactedAt, snoozedUntil, nextFollowupDate, uploadToken, createdAt, updatedAt
        )
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        Number(c.id),
        String(c.fullName || ""),
        c.phone == null ? "" : String(c.phone),
        c.email == null ? "" : String(c.email),
        c.status == null ? "" : String(c.status),
        c.trialType == null ? "" : String(c.trialType),
        c.service == null ? "" : String(c.service),
        c.instructor == null ? "" : String(c.instructor),
        c.planKind == null ? "" : String(c.planKind),
        c.startDate == null ? "" : String(c.startDate),
        c.endDate == null ? "" : String(c.endDate),
        Number(c.packageTotal || 0),
        Number(c.packageRemaining || 0),
        Number(c.weeklyFrequency || 0),
        c.notes == null ? "" : String(c.notes),
        c.lastContactedAt ? String(c.lastContactedAt) : null,
        c.snoozedUntil ? String(c.snoozedUntil) : null,
        c.nextFollowupDate ? String(c.nextFollowupDate) : "",
        c.uploadToken ? String(c.uploadToken) : null,
        c.createdAt ? String(c.createdAt) : null,
        c.updatedAt ? String(c.updatedAt) : null,
      ],
    });
  }

  for (const preset of coursePresets) {
    statements.push({
      sql: `INSERT INTO calendar_course_presets(
        id, service, dayOfWeek, startTime, endTime, instructor, capacity,
        activeFrom, activeTo, isActive, notes, createdAt, updatedAt
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        Number(preset.id),
        String(preset.service || ""),
        Number(preset.dayOfWeek),
        String(preset.startTime || ""),
        String(preset.endTime || ""),
        String(preset.instructor || ""),
        Number(preset.capacity || 1),
        preset.activeFrom ? String(preset.activeFrom) : null,
        preset.activeTo ? String(preset.activeTo) : null,
        Number(preset.isActive || 0),
        preset.notes == null ? "" : String(preset.notes),
        String(preset.createdAt || new Date().toISOString()),
        String(preset.updatedAt || new Date().toISOString()),
      ],
    });
  }

  for (const exclusion of courseExclusions) {
    statements.push({
      sql: `INSERT INTO calendar_course_exclusions(
        id, coursePresetId, date, createdAt
      ) VALUES(?, ?, ?, ?)`,
      args: [
        Number(exclusion.id),
        Number(exclusion.coursePresetId),
        String(exclusion.date || ""),
        String(exclusion.createdAt || new Date().toISOString()),
      ],
    });
  }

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
        Number(s.id),
        String(s.date || ""),
        String(s.startTime || ""),
        String(s.endTime || ""),
        String(s.service || ""),
        String(s.instructor || ""),
        Number(s.capacity || 0),
        s.notes == null ? "" : String(s.notes),
        s.coursePresetId == null ? null : Number(s.coursePresetId),
        s.googleEventId ? String(s.googleEventId) : null,
        s.googleCalendarId ? String(s.googleCalendarId) : null,
        s.googleUpdatedAt ? String(s.googleUpdatedAt) : null,
        s.createdAt ? String(s.createdAt) : null,
      ],
    });
  }

  for (const e of enrollments) {
    statements.push({
      sql: "INSERT INTO enrollments(id, sessionId, clientId, status, packageUsed, needsCredit, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
      args: [
        Number(e.id),
        Number(e.sessionId),
        Number(e.clientId),
        String(e.status || "booked"),
        Number(e.packageUsed || 0),
        Number(e.needsCredit || 0),
        e.createdAt ? String(e.createdAt) : null,
        e.updatedAt ? String(e.updatedAt) : null,
      ],
    });
  }

  for (const p of payments) {
    statements.push({
      sql: "INSERT INTO payments(id, clientId, date, competenceMonth, amountCents, method, service, instructor, notes, idempotencyToken, priceItemKey, priceItemLabel, createdAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      args: [
        Number(p.id),
        p.clientId == null ? null : Number(p.clientId),
        String(p.date || ""),
        p.competenceMonth == null ? null : String(p.competenceMonth),
        Number(p.amountCents || 0),
        p.method == null ? "" : String(p.method),
        p.service == null ? "" : String(p.service),
        p.instructor == null ? "" : String(p.instructor),
        p.notes == null ? "" : String(p.notes),
        p.idempotencyToken == null ? null : String(p.idempotencyToken),
        p.priceItemKey == null ? null : String(p.priceItemKey),
        p.priceItemLabel == null ? null : String(p.priceItemLabel),
        p.createdAt ? String(p.createdAt) : null,
      ],
    });
  }

  for (const s of pushSubscriptions) {
    statements.push({
      sql: "INSERT INTO push_subscriptions(id, userId, endpoint, p256dh, auth, userAgent, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
      args: [
        Number(s.id),
        Number(s.userId),
        String(s.endpoint || ""),
        String(s.p256dh || ""),
        String(s.auth || ""),
        s.userAgent == null ? "" : String(s.userAgent),
        String(s.createdAt || new Date().toISOString()),
        String(s.updatedAt || new Date().toISOString()),
      ],
    });
  }

  for (const r of paymentReceipts) {
    statements.push({
      sql: "INSERT INTO payment_receipts(id, clientId, filename, mimeType, fileBase64, note, createdAt) VALUES(?, ?, ?, ?, ?, ?, ?)",
      args: [
        Number(r.id),
        Number(r.clientId),
        String(r.filename || ""),
        String(r.mimeType || ""),
        String(r.fileBase64 || ""),
        r.note == null ? "" : String(r.note),
        String(r.createdAt || new Date().toISOString()),
      ],
    });
  }

  for (const row of sharedReceiptSubmissions) {
    statements.push({
      sql: `INSERT INTO receipt_shared_submissions(
        id, status, filename, mimeType, fileBase64, fileSha256, fileSize,
        note, competenceMonth, replaceExisting, nameNotOnDocument,
        declaredClientName, detectedPayerName, payerNameConfidence,
        matchStatus, matchConfidence, matchReason, candidateClients,
        extractionJson, matchedClientId, receiptId, error, ip, userAgent,
        createdAt, updatedAt, reviewedAt, reviewedByUserId, reviewedByUsername
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        Number(row.id),
        String(row.status || "needs_review"),
        String(row.filename || ""),
        String(row.mimeType || ""),
        String(row.fileBase64 || ""),
        String(row.fileSha256 || ""),
        Number(row.fileSize || 0),
        row.note == null ? "" : String(row.note),
        String(row.competenceMonth || ""),
        Number(row.replaceExisting || 0),
        Number(row.nameNotOnDocument || 0),
        row.declaredClientName == null ? "" : String(row.declaredClientName),
        row.detectedPayerName == null ? "" : String(row.detectedPayerName),
        row.payerNameConfidence == null
          ? null
          : Number(row.payerNameConfidence),
        row.matchStatus == null ? "" : String(row.matchStatus),
        row.matchConfidence == null ? null : Number(row.matchConfidence),
        row.matchReason == null ? "" : String(row.matchReason),
        row.candidateClients == null ? "[]" : String(row.candidateClients),
        row.extractionJson == null ? null : String(row.extractionJson),
        row.matchedClientId == null ? null : Number(row.matchedClientId),
        row.receiptId == null ? null : Number(row.receiptId),
        row.error == null ? "" : String(row.error),
        row.ip == null ? "" : String(row.ip),
        row.userAgent == null ? "" : String(row.userAgent),
        String(row.createdAt || new Date().toISOString()),
        String(row.updatedAt || new Date().toISOString()),
        row.reviewedAt == null ? null : String(row.reviewedAt),
        row.reviewedByUserId == null
          ? null
          : Number(row.reviewedByUserId),
        row.reviewedByUsername == null
          ? ""
          : String(row.reviewedByUsername),
      ],
    });
  }

  for (const row of sharedUploadTokenRows) {
    statements.push({
      sql: `INSERT INTO app_bootstrap(key, value, updatedAt)
            VALUES(?, ?, ?)
            ON CONFLICT(key) DO UPDATE
            SET value = excluded.value, updatedAt = excluded.updatedAt`,
      args: [
        String(row.key),
        String(row.value || ""),
        String(row.updatedAt || new Date().toISOString()),
      ],
    });
  }

  for (const row of paymentIdempotency) {
    statements.push({
      sql: "INSERT INTO payment_idempotency(id, idempotencyKey, requestHash, paymentId, status, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)",
      args: [
        Number(row.id),
        String(row.idempotencyKey || ""),
        String(row.requestHash || ""),
        row.paymentId == null ? null : Number(row.paymentId),
        String(row.status || "processing"),
        String(row.createdAt || new Date().toISOString()),
        String(row.updatedAt || new Date().toISOString()),
      ],
    });
  }

  for (const row of paymentAudit) {
    statements.push({
      sql: "INSERT INTO payment_audit(id, paymentId, userId, username, action, changesSummary, oldDataJson, newDataJson, createdAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
      args: [
        Number(row.id),
        Number(row.paymentId),
        row.userId == null ? null : Number(row.userId),
        row.username == null ? "" : String(row.username),
        String(row.action || ""),
        row.changesSummary == null ? "" : String(row.changesSummary),
        row.oldDataJson == null ? null : String(row.oldDataJson),
        row.newDataJson == null ? null : String(row.newDataJson),
        String(row.createdAt || new Date().toISOString()),
      ],
    });
  }

  if (typeof dest.batch === "function") {
    await dest.batch(statements);
  } else {
    for (const st of statements) await dest.execute(st);
  }

  console.log("[migrate] OK: copiato cmc.sqlite -> Turso");
  console.log(
    `[migrate] users=${users.length} clients=${clients.length} sessions=${sessions.length} coursePresets=${coursePresets.length} courseExclusions=${courseExclusions.length} enrollments=${enrollments.length} payments=${payments.length} googleAuth=${googleAuth.length} pushSubs=${pushSubscriptions.length} receipts=${paymentReceipts.length} sharedReceiptSubmissions=${sharedReceiptSubmissions.length} idem=${paymentIdempotency.length} audit=${paymentAudit.length}`,
  );
}

main().catch((e) => {
  console.error("[migrate] ERRORE:", e);
  process.exit(1);
});
