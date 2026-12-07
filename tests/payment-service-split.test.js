const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getPaymentServiceBreakdown,
  deriveClientServiceSummary,
  sumPaymentsByService,
} = require("../src/paymentServiceSplit");

function toServiceMap(parts) {
  const map = new Map();
  for (const part of parts) {
    map.set(String(part.service || ""), Number(part.amountCents || 0));
  }
  return map;
}

test("split combo 1 Matwork + 1 Reformer usa importi esatti", () => {
  const parts = getPaymentServiceBreakdown({
    amountCents: 16000,
    priceItemKey: "combo_1m_1r",
    service: "matwork",
  });
  const byService = toServiceMap(parts);

  assert.equal(byService.get("matwork"), 4444);
  assert.equal(byService.get("reformer"), 11556);
  assert.equal(Array.from(byService.values()).reduce((s, n) => s + n, 0), 16000);
});

test("split combo 2 Matwork + 1 Reformer usa importi esatti", () => {
  const parts = getPaymentServiceBreakdown({
    amountCents: 18000,
    priceItemKey: "combo_2m_1r",
    service: "matwork",
  });
  const byService = toServiceMap(parts);

  assert.equal(byService.get("matwork"), 6300);
  assert.equal(byService.get("reformer"), 11700);
  assert.equal(Array.from(byService.values()).reduce((s, n) => s + n, 0), 18000);
});

test("split combo 1 Matwork + 2 Reformer usa importi esatti", () => {
  const parts = getPaymentServiceBreakdown({
    amountCents: 27000,
    priceItemKey: "combo_1m_2r",
    service: "reformer",
  });
  const byService = toServiceMap(parts);

  assert.equal(byService.get("matwork"), 4655);
  assert.equal(byService.get("reformer"), 22345);
  assert.equal(Array.from(byService.values()).reduce((s, n) => s + n, 0), 27000);
});

test("aggregazione per servizio include combo e servizi standard", () => {
  const totals = sumPaymentsByService([
    { amountCents: 16000, priceItemKey: "combo_1m_1r", service: "matwork" },
    { amountCents: 5000, priceItemKey: "custom", service: "counseling" },
    { amountCents: 1500, priceItemKey: "lez_matwork", service: "matwork" },
  ]);

  assert.deepEqual(totals, {
    counseling: 5000,
    matwork: 5944,
    reformer: 11556,
    prepost: 0,
  });
});

test("profilo cliente da pagamento Matwork 2 volte a settimana", () => {
  const summary = deriveClientServiceSummary(
    [
      {
        id: 11,
        date: "2026-06-10",
        amountCents: 7000,
        priceItemKey: "abb_matwork_2",
        service: "matwork",
      },
    ],
    { service: "counseling", weeklyFrequency: 1 },
  );

  assert.equal(summary.serviceText, "Pilates (Matwork)");
  assert.equal(summary.pilatesSubtypeText, "Matwork");
  assert.equal(summary.weeklyFrequency, 2);
  assert.equal(summary.weeklyFrequencyText, "2 volte a settimana");
  assert.equal(summary.serviceForClient, "matwork");
});

test("profilo cliente da combo 2 Matwork + 1 Reformer", () => {
  const summary = deriveClientServiceSummary(
    [
      {
        id: 12,
        date: "2026-06-11",
        amountCents: 18000,
        priceItemKey: "combo_2m_1r",
        service: "matwork",
      },
    ],
    { service: "matwork", weeklyFrequency: 2 },
  );

  assert.equal(summary.serviceText, "Pilates (Combo)");
  assert.equal(summary.pilatesSubtypeText, "Combo");
  assert.equal(summary.weeklyFrequency, 3);
  assert.equal(summary.weeklyFrequencyText, "3 volte a settimana");
  assert.equal(summary.serviceForClient, "matwork");
});

test("profilo cliente counseling resta counseling con frequenza non attiva", () => {
  const summary = deriveClientServiceSummary(
    [
      {
        id: 13,
        date: "2026-06-12",
        amountCents: 5000,
        priceItemKey: "custom",
        service: "counseling",
      },
    ],
    { service: "reformer", weeklyFrequency: 2 },
  );

  assert.equal(summary.serviceText, "Counseling");
  assert.equal(summary.counselingActive, true);
  assert.equal(summary.pilatesActive, false);
  assert.equal(summary.weeklyFrequencyText, "—");
  assert.equal(summary.serviceForClient, "counseling");
});
