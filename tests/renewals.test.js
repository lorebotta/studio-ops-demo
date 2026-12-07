const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildMonthlyRenewal,
  buildManualRenewal,
} = require("../src/renewals");

test("continuita mensile usa previousEndDate + 1 mese", () => {
  const renewal = buildMonthlyRenewal({
    client: {
      endDate: "2026-03-31",
      status: "active",
      trialType: "none",
      planKind: "monthly",
    },
    months: 1,
    paymentDate: "2026-03-15",
    referenceDate: "2026-03-15",
  });

  assert.equal(renewal.newEndDate, "2026-04-30");
  assert.equal(renewal.gapPolicy, "from_previous_end");
});

test("regola calendario gestisce 28/29/30/31", () => {
  const janLeap = buildMonthlyRenewal({
    client: {
      endDate: "2024-01-31",
      status: "active",
      trialType: "none",
      planKind: "monthly",
    },
    paymentDate: "2024-01-20",
    referenceDate: "2024-01-20",
  });
  const janNoLeap = buildMonthlyRenewal({
    client: {
      endDate: "2025-01-31",
      status: "active",
      trialType: "none",
      planKind: "monthly",
    },
    paymentDate: "2025-01-20",
    referenceDate: "2025-01-20",
  });
  const mar30 = buildMonthlyRenewal({
    client: {
      endDate: "2026-03-30",
      status: "active",
      trialType: "none",
      planKind: "monthly",
    },
    paymentDate: "2026-03-15",
    referenceDate: "2026-03-15",
  });
  const feb28 = buildMonthlyRenewal({
    client: {
      endDate: "2026-02-28",
      status: "active",
      trialType: "none",
      planKind: "monthly",
    },
    paymentDate: "2026-02-10",
    referenceDate: "2026-02-10",
  });

  assert.equal(janLeap.newEndDate, "2024-02-29");
  assert.equal(janNoLeap.newEndDate, "2025-02-28");
  assert.equal(mar30.newEndDate, "2026-04-30");
  assert.equal(feb28.newEndDate, "2026-03-28");
});

test("cliente scaduto con from_payment riparte dalla data pagamento", () => {
  const renewal = buildMonthlyRenewal({
    client: {
      endDate: "2026-02-10",
      status: "expired",
      trialType: "none",
      planKind: "monthly",
    },
    paymentDate: "2026-03-05",
    referenceDate: "2026-03-05",
    gapPolicy: "from_payment",
  });

  assert.equal(renewal.newEndDate, "2026-04-04");
  assert.equal(renewal.gapPolicy, "from_payment");
});

test("cliente scaduto con from_previous_end mantiene continuita calendario", () => {
  const renewal = buildMonthlyRenewal({
    client: {
      endDate: "2026-02-10",
      status: "expired",
      trialType: "none",
      planKind: "monthly",
    },
    paymentDate: "2026-03-05",
    referenceDate: "2026-03-05",
    gapPolicy: "from_previous_end",
  });

  assert.equal(renewal.newEndDate, "2026-03-10");
  assert.equal(renewal.gapPolicy, "from_previous_end");
});

test("errore se cliente scaduto e gapPolicy mancante", () => {
  assert.throws(
    () =>
      buildMonthlyRenewal({
        client: {
          endDate: "2026-01-31",
          status: "expired",
          trialType: "none",
          planKind: "monthly",
        },
        paymentDate: "2026-03-01",
        referenceDate: "2026-03-01",
      }),
    /Cliente scaduto/i,
  );
});

test("renew manuale custom accetta data personalizzata", () => {
  const renewal = buildManualRenewal({
    client: {
      endDate: "2026-03-31",
      status: "active",
      trialType: "none",
      planKind: "monthly",
    },
    mode: "custom",
    customEndDate: "2026-05-15",
    referenceDate: "2026-03-20",
  });
  assert.equal(renewal.newEndDate, "2026-05-15");
  assert.equal(renewal.mode, "custom");
});
