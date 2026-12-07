const { paymentMonthSql } = require("./paymentCompetence");

const promotionSchema = [
  `CREATE TABLE IF NOT EXISTS promotion_campaigns (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    startsAt TEXT NOT NULL,
    endsAt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
    revision INTEGER NOT NULL DEFAULT 1,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS promotion_offers (
    id INTEGER PRIMARY KEY,
    campaignId INTEGER NOT NULL REFERENCES promotion_campaigns(id),
    code TEXT NOT NULL,
    terms TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    UNIQUE(campaignId, code)
  )`,
  `CREATE TABLE IF NOT EXISTS promotion_registrations (
    id INTEGER PRIMARY KEY,
    offerId INTEGER NOT NULL REFERENCES promotion_offers(id),
    clientId INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    exclusiveGroup TEXT NOT NULL DEFAULT '',
    terms TEXT NOT NULL,
    planCode TEXT NOT NULL,
    joinedOn TEXT NOT NULL,
    exceptionReason TEXT NOT NULL DEFAULT '',
    cancelledAt TEXT,
    bonusConfirmedOn TEXT,
    createdAt TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS promotion_registrations_offer_client
    ON promotion_registrations(offerId, clientId) WHERE cancelledAt IS NULL`,
  `CREATE INDEX IF NOT EXISTS promotion_registrations_client ON promotion_registrations(clientId)`,
  `CREATE TABLE IF NOT EXISTS promotion_installments (
    id INTEGER PRIMARY KEY,
    registrationId INTEGER NOT NULL REFERENCES promotion_registrations(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    dueOn TEXT NOT NULL,
    amountCents INTEGER NOT NULL CHECK (amountCents > 0),
    paymentId INTEGER UNIQUE REFERENCES payments(id) ON DELETE SET NULL,
    UNIQUE(registrationId, position)
  )`,
  `CREATE TABLE IF NOT EXISTS promotion_allocations (
    installmentId INTEGER NOT NULL REFERENCES promotion_installments(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    service TEXT NOT NULL,
    amountCents INTEGER NOT NULL CHECK (amountCents > 0),
    PRIMARY KEY (installmentId, month, service)
  )`,
  `CREATE INDEX IF NOT EXISTS promotion_installments_registration ON promotion_installments(registrationId, dueOn)`,
  `CREATE TABLE IF NOT EXISTS promotion_events (
    id INTEGER PRIMARY KEY,
    campaignId INTEGER NOT NULL REFERENCES promotion_campaigns(id),
    registrationId INTEGER REFERENCES promotion_registrations(id) ON DELETE SET NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    details TEXT NOT NULL,
    createdAt TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS promotion_events_campaign ON promotion_events(campaignId, id DESC)`,
  `CREATE TABLE IF NOT EXISTS promotion_sources (
    id INTEGER PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL UNIQUE,
    mimeType TEXT NOT NULL,
    name TEXT NOT NULL,
    extraction TEXT NOT NULL,
    campaignId INTEGER REFERENCES promotion_campaigns(id),
    createdAt TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS promotion_credit_usage (
    enrollmentId INTEGER PRIMARY KEY REFERENCES enrollments(id) ON DELETE CASCADE,
    registrationId INTEGER NOT NULL REFERENCES promotion_registrations(id) ON DELETE CASCADE,
    service TEXT NOT NULL,
    isBonus INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS promotion_credit_registration ON promotion_credit_usage(registrationId, service, isBonus)`,
  `CREATE TABLE IF NOT EXISTS promotion_receipt_links (
    tokenHash TEXT PRIMARY KEY,
    installmentId INTEGER NOT NULL UNIQUE REFERENCES promotion_installments(id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    createdAt TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS promotion_receipts (
    installmentId INTEGER NOT NULL UNIQUE REFERENCES promotion_installments(id) ON DELETE CASCADE,
    receiptId INTEGER NOT NULL UNIQUE REFERENCES payment_receipts(id) ON DELETE CASCADE,
    PRIMARY KEY (installmentId, receiptId)
  )`,
  `CREATE VIEW IF NOT EXISTS promotion_coverage_months AS
    SELECT DISTINCT r.clientId, r.id AS registrationId, a.month, a.service
    FROM promotion_allocations a
    JOIN promotion_installments i ON i.id = a.installmentId
    JOIN promotion_registrations r ON r.id = i.registrationId
    WHERE r.cancelledAt IS NULL`,
  `CREATE VIEW IF NOT EXISTS payment_month_entries AS
    SELECT p.id, p.clientId, p.date, ${paymentMonthSql("p")} AS competenceMonth,
           p.amountCents, p.method, p.service, p.instructor, p.notes, p.idempotencyToken,
           p.priceItemKey, p.priceItemLabel, p.createdAt,
           p.amountCents AS actualAmountCents, NULL AS promotionInstallmentId, NULL AS promotionName, NULL AS promotionBreakdown
    FROM payments p
    WHERE NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = p.id)
    UNION ALL
    SELECT p.id, p.clientId, p.date, a.month, SUM(a.amountCents), p.method, p.service,
           p.instructor, p.notes, p.idempotencyToken, p.priceItemKey, p.priceItemLabel, p.createdAt,
           p.amountCents, i.id, json_extract(r.terms, '$.name'),
           json_group_array(json_object('service', a.service, 'amountCents', a.amountCents))
    FROM promotion_allocations a
    JOIN promotion_installments i ON i.id = a.installmentId
    JOIN promotion_registrations r ON r.id = i.registrationId
    JOIN payments p ON p.id = i.paymentId
    GROUP BY p.id, a.month`,
];

module.exports = { promotionSchema };
