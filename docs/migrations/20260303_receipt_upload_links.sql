-- Permanent receipt upload links + audit/grant tables
-- Target: SQLite/libSQL (Turso)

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
);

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
);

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
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_receipt_upload_links_token_hash_unique
  ON receipt_upload_links(token_hash);
CREATE INDEX IF NOT EXISTS idx_receipt_upload_links_client_status
  ON receipt_upload_links(client_id, status);
CREATE INDEX IF NOT EXISTS idx_receipt_upload_links_last_used
  ON receipt_upload_links(last_used_at);

CREATE INDEX IF NOT EXISTS idx_receipt_upload_audit_link_created
  ON receipt_upload_audit(link_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_receipt_upload_audit_client_created
  ON receipt_upload_audit(client_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_receipt_upload_grants_hash_unique
  ON receipt_upload_grants(grant_token_hash);
CREATE INDEX IF NOT EXISTS idx_receipt_upload_grants_link_status
  ON receipt_upload_grants(link_id, status);
CREATE INDEX IF NOT EXISTS idx_receipt_upload_grants_expires
  ON receipt_upload_grants(expires_at);

-- Backfill old clients.uploadToken rows:
-- do it at application level because SQLite/libSQL has no built-in SHA-256 function.
