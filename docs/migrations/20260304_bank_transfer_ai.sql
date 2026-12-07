-- Migrazione funzionale: tracciamento analisi IA bonifici

ALTER TABLE payment_receipts ADD COLUMN aiAnalysisStatus TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE payment_receipts ADD COLUMN aiAnalysisAt TEXT;
ALTER TABLE payment_receipts ADD COLUMN aiExtractionJson TEXT;
ALTER TABLE payment_receipts ADD COLUMN aiConfidence REAL;
ALTER TABLE payment_receipts ADD COLUMN aiError TEXT;
ALTER TABLE payment_receipts ADD COLUMN aiIdempotencyKey TEXT;

UPDATE payment_receipts
SET aiAnalysisStatus = 'pending'
WHERE aiAnalysisStatus IS NULL OR TRIM(aiAnalysisStatus) = '';

UPDATE payment_receipts
SET aiAnalysisAt = COALESCE(aiAnalysisAt, extractedAt, createdAt)
WHERE aiAnalysisAt IS NULL;

CREATE INDEX IF NOT EXISTS idx_payment_receipts_aiAnalysisStatus
  ON payment_receipts(aiAnalysisStatus);

CREATE INDEX IF NOT EXISTS idx_payment_receipts_aiIdempotencyKey
  ON payment_receipts(aiIdempotencyKey);
