const { removeTestDirectory } = require("./remove-test-directory");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-promotions-"));
process.env.TURSO_DATABASE_URL = "file:" + path.join(tmpDir, "test.sqlite").split(path.sep).join("/");
process.env.NODE_ENV = "test";
const store = require("../src/store");
const { promotions } = store;
const { getDuePaymentsBoard } = require("../src/duePaymentsService");
const { allocateInstallment, demoCampaign, normalizeOffer } = require("../src/promotionTerms");

const actor = { username: "promo-test" };
let campaign;
test.before(async () => {
  await store.ensureDb();
  const { rows } = await store.exec("SELECT id FROM promotion_campaigns WHERE code = 'campagna-demo-2026'");
  campaign = await promotions.getPromotion(rows[0].id);
  await promotions.setPromotionStatus(campaign.id, "active", campaign.revision, actor);
});
test.after(() => {
  store.closeDb();
  removeTestDirectory(tmpDir);
});

async function register(code, planCode, client) {
  const clientId = await store.insertClient({ fullName: code, status: "active", service: "matwork",
    startDate: "2026-11-24", planKind: "monthly", ...client });
  const offerId = campaign.offers.find(offer => offer.code === code).id;
  const registration = await promotions.registerPromotion({
    clientId, offerId, planCode, joinedOn: "2026-11-24", exceptionReason: "Test fuori finestra",
  }, actor);
  const { joins } = await promotions.getPromotion(campaign.id);
  return { clientId, offerId, ...joins.find(join => join.id === registration.id) };
}

test("Campagna Demo preconfigura tutti i prezzi, i piani e le scadenze", () => {
  const source = demoCampaign();
  assert.equal(source.offers.length, 11);
  const addon = normalizeOffer(source.offers.find(offer => offer.code === "reformer-gen-feb"));
  assert.deepEqual(addon.plans.slice(1).map(plan => plan.installments.map(line => line.cents)), [
    [10500, 8000, 8000], [12500, 9000, 9000],
  ]);
  for (const plan of addon.plans.slice(1)) {
    assert.equal(plan.installments[2].due, "2027-02-10");
    for (const [index, line] of plan.installments.entries()) {
      const parts = allocateInstallment(addon, plan, index);
      assert.deepEqual([...new Set(parts.map(part => part.month))], ["2027-01", "2027-02"]);
      assert.deepEqual([...new Set(parts.map(part => part.service))], ["matwork", "reformer"]);
      assert.equal(parts.reduce((sum, part) => sum + part.amountCents, 0), line.cents);
    }
  }
});

test("il pagamento anticipato di dicembre ha un solo movimento e una ricevuta per rata", async () => {
  const signup = await register("reformer-dic-1", "saldo", { fullName: "Promo Dicembre", service: "reformer", startDate: "2026-09-01" });
  const line = signup.installments[0];
  await promotions.createPromotionReceiptLink(line.id, actor);
  const withLink = (await promotions.getPromotion(campaign.id)).joins.find(join => join.id === signup.id);
  assert.equal((await promotions.getPromotionReceiptLink(withLink.installments[0].token)).id, line.id);

  const evidence = { clientId: signup.clientId, mimeType: "application/pdf",
    createdAt: "2026-11-24T15:00:00.000Z", competenceMonth: "2026-12" };
  const normalReceipt = await store.insertReceipt({ ...evidence, filename: "ordinary.pdf", fileBase64: "b3Jk" });
  const receiptId = await store.insertReceipt({ ...evidence, filename: "promo.pdf", fileBase64: "cHJvbW8=", promotionInstallmentId: line.id });
  assert.equal((await store.findLatestPaymentReceiptByClientMonth(signup.clientId, "2026-12")).id, normalReceipt);
  const payment = { clientId: signup.clientId, date: "2026-11-24", amountCents: 10000, method: "transfer", idempotencyToken: "promo-receipt-test" };
  const id = await promotions.recordPromotionPayment(line.id, payment, { receiptId, actor, receiptVersion: 0, verifyReceipt: true });
  assert.equal(await promotions.recordPromotionPayment(line.id, payment, { receiptId, actor, receiptVersion: 0 }), id);
  await assert.rejects(promotions.recordPromotionPayment(line.id, payment, { receiptId: normalReceipt, actor }), /esiste già una ricevuta/);
  assert.equal((await store.getPaymentById(id)).date, "2026-11-24");
  assert.equal((await store.getPaymentsByMonth("2026-11")).some(row => row.id === id), false);
  const december = (await store.getPaymentsByMonth("2026-12")).find(row => row.id === id);
  assert.equal(december.amountCents, 10000);
  assert.equal(december.promotionInstallmentId, line.id);
  const board = await getDuePaymentsBoard({ month: "2026-12", today: "2026-12-02" });
  assert.equal(board.promotionInstallments.some(row => row.id === line.id), false);
  assert.equal(board.dueRows.some(row => row.client.id === signup.clientId), false);
});

test("il riconoscimento automatico usa piano e competenza per qualunque metodo e non duplica i reinvii", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-24T14:00:00.000Z") });
  for (const method of ["cash", "card", "transfer", "other"]) {
    const clientId = await store.insertClient({ fullName: "Pagamento " + method, status: "active",
      service: "reformer", weeklyFrequency: 2, startDate: "2026-10-01", planKind: "monthly" });
    const payment = { clientId, date: "2026-11-24", competenceMonth: "2026-11",
      amountCents: 18000, method, idempotencyToken: "auto-promo-" + method };
    const { line, ambiguous } = await promotions.matchPaymentPromotion(payment);
    assert.equal(ambiguous, false);
    assert.equal(line.offerCode, "reformer-dic-2");
    assert.equal((await promotions.matchPaymentPromotion({ ...payment, competenceMonth: "2027-01" })).line, null);
    assert.equal((await promotions.matchPaymentPromotion(payment, { ordinaryAmount: 18000 })).ambiguous, true);
    const ids = await Promise.all([
      promotions.recordAutomaticPromotionPayment(line, payment, { actor }),
      promotions.recordAutomaticPromotionPayment(line, payment, { actor }),
    ]);
    assert.equal(ids[0], ids[1]);
    assert.equal((await promotions.tryAutomaticPromotionPayment(payment, { actor })), ids[0]);
    const payments = await store.getPaymentsByClientId(clientId);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].method, method);
    assert.equal(payments[0].date, "2026-11-24");
    assert.equal(payments[0].competenceMonth, "2026-12");
  }
});

test("la causale distingue il Combo di gennaio da un importo ordinario uguale", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T10:00:00Z") });
  const clientId = await store.insertClient({
    fullName: "Cliente Matwork gennaio", status: "active", service: "matwork",
    weeklyFrequency: 1, startDate: "2026-10-01", planKind: "monthly",
  });
  const payment = { clientId, amountCents: 13500, method: "transfer", date: "2026-11-30",
    competenceMonth: "2027-01", idempotencyToken: "promo-gennaio-causale" };
  const options = { actor, receivedAt: "2026-11-29T19:30:00Z", ordinaryAmount: 13500 };
  assert.equal((await promotions.matchPaymentPromotion(payment, options)).line, null);
  assert.equal((await promotions.matchPaymentPromotion(payment, { ...options, receiptReason: "Campagna Demo Combo dicembre" })).line, null);
  const explicit = { ...options, receiptReason: "CAMPAGNA-DEMO Combo gennaio" };
  assert.equal((await promotions.matchPaymentPromotion(payment, { ...explicit, receivedAt: "2026-11-29T20:01:00Z" })).line, null);
  const { line } = await promotions.matchPaymentPromotion(payment, explicit);
  assert.equal(line.offerCode, "combo-gen-11");
  const paymentId = await promotions.recordAutomaticPromotionPayment(line, payment, explicit);
  assert.equal((await store.getPaymentById(paymentId)).competenceMonth, "2027-01");
  assert.equal((await store.getPaymentById(paymentId)).date, "2026-11-30");
  await store.deletePaymentById(paymentId, actor);
});

test("Combo Start ripartisce il saldo senza duplicarlo e scala i crediti del servizio", async () => {
  const signup = await register("combo-start", "saldo", { fullName: "Combo Nuovo" });
  const line = signup.installments[0];
  const enrollments = [801, 802];
  for (const [index, service] of ["matwork", "reformer"].entries()) {
    const id = enrollments[index];
    await store.exec("INSERT INTO sessions(id, date, startTime, endTime, service, instructor, capacity) VALUES(?, '2027-01-11', '08:00', '09:00', ?, 'aurora', 5)", [id, service]);
    await store.exec("INSERT INTO enrollments(id, sessionId, clientId, status) VALUES (?, ?, ?, 'booked')", [id, id, signup.clientId]);
  }
  async function attendance(id, status) {
    const db = await store.readDb();
    const enrollment = db.enrollments.find(row => row.id === id);
    const previous = enrollment.status;
    enrollment.status = status;
    let result;
    await store.writeDb(db, { beforeWrite: async tx => { result = await promotions.applyAttendance(tx, id, previous, status); } });
    return result;
  }
  assert.equal(await attendance(801, "attended"), "unavailable");
  await attendance(801, "booked");
  const id = await promotions.recordPromotionPayment(line.id, {
    clientId: signup.clientId, date: "2026-11-24", amountCents: 29900, method: "cash", idempotencyToken: "combo-promo-test",
  }, { actor });
  const entries = (await store.getPaymentMonthEntries()).filter(row => row.id === id).sort((a, b) => a.competenceMonth.localeCompare(b.competenceMonth));
  assert.deepEqual(entries.map(row => [row.competenceMonth, row.amountCents]), [
    ["2027-01", 8970], ["2027-02", 11960], ["2027-03", 8970],
  ]);
  assert.equal((await store.getDashboardStudioInsights("2027-01-24")).yearPaymentCount, 1);
  assert.equal(await attendance(801, "attended"), "covered");
  assert.equal(await attendance(802, "attended"), "covered");
  assert.equal(await attendance(801, "booked"), "covered");
  const { rows } = await store.exec("SELECT enrollmentId, service FROM promotion_credit_usage ORDER BY enrollmentId");
  assert.deepEqual(rows.map(row => [row.enrollmentId, row.service]), [[802, "reformer"]]);
  await store.deletePaymentById(id, actor);
  assert.equal((await promotions.getPromotionInstallment(line.id)).paymentId, null);
});
