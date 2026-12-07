-- Multi-link pagamenti <-> ricevute bonifico
-- Data: 2026-03-08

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
);

INSERT OR IGNORE INTO payment_receipt_links(
  receiptId, paymentId, createdAt, createdByUserId, createdByUsername
)
SELECT
  r.id,
  r.linkedPaymentId,
  COALESCE(r.updatedAt, r.createdAt, datetime('now')),
  NULL,
  'migration_linkedPaymentId_backfill'
FROM payment_receipts r
JOIN payments p ON p.id = r.linkedPaymentId
WHERE r.linkedPaymentId IS NOT NULL
  AND r.linkedPaymentId > 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_receipt_links_receipt_payment
  ON payment_receipt_links(receiptId, paymentId);
CREATE INDEX IF NOT EXISTS idx_payment_receipt_links_paymentId
  ON payment_receipt_links(paymentId);
CREATE INDEX IF NOT EXISTS idx_payment_receipt_links_receiptId
  ON payment_receipt_links(receiptId);
