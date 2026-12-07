-- Inbox del link unico per l'upload dei bonifici
-- Target: SQLite/libSQL (Turso)
--
-- L'applicazione esegue automaticamente questa migrazione in ensureDb.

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
);

CREATE INDEX IF NOT EXISTS idx_receipt_shared_submissions_status_created
  ON receipt_shared_submissions(status, createdAt DESC);
CREATE INDEX IF NOT EXISTS idx_receipt_shared_submissions_client_month
  ON receipt_shared_submissions(matchedClientId, competenceMonth);
CREATE INDEX IF NOT EXISTS idx_receipt_shared_submissions_receipt
  ON receipt_shared_submissions(receiptId);
CREATE INDEX IF NOT EXISTS idx_receipt_shared_submissions_file_sha
  ON receipt_shared_submissions(fileSha256);

-- Il token condiviso viene generato dall'app e salvato in app_bootstrap con:
-- key = receipt_shared_upload_token_v1
