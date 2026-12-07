const test = require("node:test");
const assert = require("node:assert/strict");

const {
  CUSTOMER_STATUS,
  CUSTOMER_STATUS_DETAIL,
  getCustomerStatus,
  shouldShowRenewButton,
} = require("../src/customerStatus");

test("scadenza tra 0 e 7 giorni: IN_SCADENZA e pulsante visibile", () => {
  const client = {
    status: "active",
    planKind: "monthly",
    endDate: "2026-03-17",
  };

  const status = getCustomerStatus(client, { todayISO: "2026-03-10" });
  assert.equal(status.status, CUSTOMER_STATUS.EXPIRING);
  assert.equal(status.detailStatus, CUSTOMER_STATUS_DETAIL.EXPIRING);
  assert.equal(shouldShowRenewButton(client, { statusInfo: status }), true);
});

test("scadenza tra 8+ giorni: ATTIVO e pulsante nascosto", () => {
  const client = {
    status: "active",
    planKind: "monthly",
    endDate: "2026-03-18",
  };

  const status = getCustomerStatus(client, { todayISO: "2026-03-10" });
  assert.equal(status.status, CUSTOMER_STATUS.ACTIVE);
  assert.equal(status.detailStatus, CUSTOMER_STATUS_DETAIL.ACTIVE);
  assert.equal(shouldShowRenewButton(client, { statusInfo: status }), false);
});

test("scaduto da 1 giorno: SCADUTO_RECENTE e pulsante visibile", () => {
  const client = {
    status: "expired",
    planKind: "monthly",
    endDate: "2026-03-09",
  };

  const status = getCustomerStatus(client, { todayISO: "2026-03-10" });
  assert.equal(status.status, CUSTOMER_STATUS.EXPIRED);
  assert.equal(status.detailStatus, CUSTOMER_STATUS_DETAIL.EXPIRED_RECENT);
  assert.equal(shouldShowRenewButton(client, { statusInfo: status }), true);
});

test("scaduto da 2 mesi esatti o più: SCADUTO_VECCHIO e pulsante nascosto", () => {
  const client = {
    status: "expired",
    planKind: "monthly",
    endDate: "2026-01-10",
  };

  const status = getCustomerStatus(client, { todayISO: "2026-03-10" });
  assert.equal(status.status, CUSTOMER_STATUS.EXPIRED);
  assert.equal(status.detailStatus, CUSTOMER_STATUS_DETAIL.EXPIRED_OLD);
  assert.equal(shouldShowRenewButton(client, { statusInfo: status }), false);
});

test("data mancante o invalida: nessun pulsante, nessun crash", () => {
  const missingDateClient = {
    status: "active",
    planKind: "monthly",
  };
  const invalidDateClient = {
    status: "active",
    planKind: "monthly",
    endDate: "2026-02-30",
  };

  const missingStatus = getCustomerStatus(missingDateClient, {
    todayISO: "2026-03-10",
  });
  const invalidStatus = getCustomerStatus(invalidDateClient, {
    todayISO: "2026-03-10",
  });

  assert.equal(missingStatus.isEndDateValid, false);
  assert.equal(invalidStatus.isEndDateValid, false);
  assert.doesNotThrow(() =>
    shouldShowRenewButton(missingDateClient, { statusInfo: missingStatus }),
  );
  assert.doesNotThrow(() =>
    shouldShowRenewButton(invalidDateClient, { statusInfo: invalidStatus }),
  );
  assert.equal(
    shouldShowRenewButton(missingDateClient, { statusInfo: missingStatus }),
    false,
  );
  assert.equal(
    shouldShowRenewButton(invalidDateClient, { statusInfo: invalidStatus }),
    false,
  );
});
