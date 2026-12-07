-- Migrazione funzionale: gestione bonifici assistita + automazione estrazione

ALTER TABLE payment_receipts ADD COLUMN competenceMonth TEXT;
ALTER TABLE payment_receipts ADD COLUMN reviewStatus TEXT NOT NULL DEFAULT 'pending_review';
ALTER TABLE payment_receipts ADD COLUMN reviewReason TEXT;
ALTER TABLE payment_receipts ADD COLUMN linkedPaymentId INTEGER;
ALTER TABLE payment_receipts ADD COLUMN transferDate TEXT;
ALTER TABLE payment_receipts ADD COLUMN transferDateConfidence REAL;
ALTER TABLE payment_receipts ADD COLUMN amountCentsExtracted INTEGER;
ALTER TABLE payment_receipts ADD COLUMN amountConfidence REAL;
ALTER TABLE payment_receipts ADD COLUMN extractionConfidence REAL;
ALTER TABLE payment_receipts ADD COLUMN extractionMethod TEXT;
ALTER TABLE payment_receipts ADD COLUMN extractionRawText TEXT;
ALTER TABLE payment_receipts ADD COLUMN extractionError TEXT;
ALTER TABLE payment_receipts ADD COLUMN extractionMetadata TEXT;
ALTER TABLE payment_receipts ADD COLUMN extractedAt TEXT;
ALTER TABLE payment_receipts ADD COLUMN manualTransferDate TEXT;
ALTER TABLE payment_receipts ADD COLUMN manualAmountCents INTEGER;
ALTER TABLE payment_receipts ADD COLUMN verifiedAt TEXT;
ALTER TABLE payment_receipts ADD COLUMN verifiedByUserId INTEGER;
ALTER TABLE payment_receipts ADD COLUMN updatedAt TEXT;

CREATE INDEX IF NOT EXISTS idx_payment_receipts_competenceMonth
  ON payment_receipts(competenceMonth);
CREATE INDEX IF NOT EXISTS idx_payment_receipts_reviewStatus
  ON payment_receipts(reviewStatus);
CREATE INDEX IF NOT EXISTS idx_payment_receipts_client_month
  ON payment_receipts(clientId, competenceMonth, createdAt DESC);
CREATE INDEX IF NOT EXISTS idx_payment_receipts_linkedPaymentId
  ON payment_receipts(linkedPaymentId);
