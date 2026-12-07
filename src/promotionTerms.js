const { getComboRuleByKey, splitAmountByWeights } = require("./paymentServiceSplit");

const SERVICES = ["matwork", "reformer", "prepost", "counseling"];
const codePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const romeClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});

function romeDateTime(value = new Date()) {
  return romeClock.format(value).replace(" ", "T");
}

function validDate(value) {
  if (!datePattern.test(value || "")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

function validLocalTime(value) {
  return /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value || "") && validDate(value.slice(0, 10));
}

function fail(message) {
  throw Object.assign(new Error(message), { code: "promotion_validation", status: 422 });
}

function string(value, limit = 120) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function amount(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 10000000;
}

function normalizedWeights(value, label) {
  const entries = Object.entries(value || {});
  if (!entries.length || entries.some(([service, weight]) => !SERVICES.includes(service) || !Number.isSafeInteger(weight) || weight < 1 || weight > 100000)) {
    fail(`${label}: specifica almeno un servizio con un peso valido.`);
  }
  return Object.fromEntries(entries);
}

function normalizeOffer(raw) {
  const code = string(raw?.code, 50);
  const name = string(raw?.name);
  if (!name || !codePattern.test(code)) fail("Ogni offerta richiede un nome e un codice valido.");
  const audience = string(raw.audience);
  if (!["new", "matwork", "reformer", "combo", "existing", "all"].includes(audience)) fail(`${name}: scegli il pubblico.`);
  const { startsOn, endsOn } = raw;
  if (!validDate(startsOn) || !validDate(endsOn) || endsOn < startsOn) fail(`${name}: verifica le date di copertura.`);
  if (+new Date(endsOn) - +new Date(startsOn) > 370 * 86400000) fail(`${name}: la copertura può durare al massimo un anno.`);
  const coverage = raw.coverage || "monthly";
  if (!["monthly", "package"].includes(coverage)) fail(`${name}: tipo di copertura sconosciuto.`);
  const services = normalizedWeights(raw.services, name);
  const basePriceCents = raw.basePriceCents || null;
  const priceCents = raw.priceCents;
  if (!amount(priceCents) || (basePriceCents !== null && (!amount(basePriceCents) || basePriceCents < priceCents))) fail(`${name}: verifica i prezzi.`);
  const rawPlans = raw.plans || [{ code: "saldo", name: "Unica soluzione", installments: [{ cents: priceCents, due: "join" }] }];
  if (!Array.isArray(rawPlans) || !rawPlans.length || rawPlans.length > 8) fail(`${name}: verifica i piani di pagamento.`);
  const plans = rawPlans.map(plan => {
    const planCode = string(plan.code, 50);
    const planName = string(plan.name);
    const installments = plan.installments;
    if (!codePattern.test(planCode) || !planName || !Array.isArray(installments) || !installments.length || installments.length > 12) fail(`${name}: piano di pagamento incompleto.`);
    if (installments.some((line, index) => !amount(line.cents) || (line.due !== "join" && !validDate(line.due)) ||
      (index > 0 && (line.due === "join" || line.due < installments[index - 1].due && installments[index - 1].due !== "join")))) fail(`${planName}: verifica importi e scadenze.`);
    const serviceWeights = normalizedWeights(plan.serviceWeights || services, planName);
    const totalCents = installments.reduce((sum, line) => sum + line.cents, 0);
    if (totalCents !== priceCents + (plan.addOnCents || 0) || (plan.addOnCents && !amount(plan.addOnCents))) fail(`${planName}: il totale delle rate non corrisponde al prezzo concordato.`);
    return { code: planCode, name: planName, installments, serviceWeights, totalCents, addOnCents: plan.addOnCents || 0 };
  });
  if (new Set(plans.map(plan => plan.code)).size !== plans.length) fail(`${name}: ci sono piani con lo stesso codice.`);
  let bonus = null;
  if (raw.bonus) {
    const { confirmBy, startsOn: bonusStart, endsOn: bonusEnd } = raw.bonus;
    if (!validDate(confirmBy) || !validDate(bonusStart) || !validDate(bonusEnd) || bonusStart <= endsOn || confirmBy > bonusStart || bonusEnd < bonusStart) fail(`${name}: verifica le date del bonus.`);
    bonus = { confirmBy, startsOn: bonusStart, endsOn: bonusEnd, description: string(raw.bonus.description, 500) };
  }
  const seats = raw.seats == null || raw.seats === "" ? null : Number(raw.seats);
  if (seats !== null && (!Number.isSafeInteger(seats) || seats < 1)) fail(`${name}: indica un numero di posti positivo.`);
  const group = string(raw.group, 50);
  return { code, name, audience, coverage, startsOn, endsOn, priceCents, basePriceCents,
    services, frequencies: coverage === "monthly" ? normalizedWeights(raw.frequencies || services, name) : null,
    plans, seats, bonus, group, exclusiveGroup: string(raw.exclusiveGroup, 50),
    description: string(raw.description, 1000) };
}

// Week-based packages are attributed by the start of each included week.
// Monthly subscriptions give each covered calendar month the same weight.
function monthWeights(offer) {
  const result = new Map();
  const day = new Date(`${offer.startsOn}T00:00:00Z`);
  while (day.toISOString().slice(0, 10) <= offer.endsOn) {
    const month = day.toISOString().slice(0, 7);
    result.set(month, (result.get(month) || 0) + 1);
    if (offer.coverage === "package") day.setUTCDate(day.getUTCDate() + 7);
    else {
      day.setUTCDate(1);
      day.setUTCMonth(day.getUTCMonth() + 1);
    }
  }
  return [...result];
}

function allocateInstallment(offer, plan, index) {
  const cents = plan.installments[index].cents;
  const months = monthWeights(offer);
  const totalWeight = months.reduce((total, [, weight]) => total + weight, 0);
  let weightSoFar = 0;
  let assigned = 0;
  return months.flatMap(([month, weight]) => {
    weightSoFar += weight;
    const cumulative = Math.round(cents * weightSoFar / totalWeight);
    const monthlyCents = cumulative - assigned;
    assigned = cumulative;
    return splitAmountByWeights(monthlyCents, Object.entries(plan.serviceWeights).map(([service, weight]) => ({ service, weight })))
      .filter(part => part.amountCents > 0)
      .map(part => ({ month, ...part }));
  });
}

const comboServices = (key) => {
  const { matworkCents, reformerCents } = getComboRuleByKey(key);
  return { matwork: matworkCents, reformer: reformerCents };
};

function demoCampaign() {
  const monthly = (code, name, audience, month, priceCents, basePriceCents, services, exclusiveGroup = "") =>
    ({ code, name, audience, startsOn: `${month}-01`, endsOn: `${month}-31`, priceCents, basePriceCents, services, exclusiveGroup });
  const combo = (code, name, audience, month, price, regular, key, exclusive) => {
    const [, matwork, reformer] = key.match(/^combo_(\d)m_(\d)r$/);
    return { ...monthly(code, name, audience, month, price, regular, comboServices(key), exclusive),
      frequencies: { matwork: Number(matwork), reformer: Number(reformer) } };
  };
  const bonus = { confirmBy: "2027-03-15", startsOn: "2027-03-22", endsOn: "2027-03-31", description: "Lezioni gratuite con conferma dell’abbonamento di aprile." };
  const start = (code, name, priceCents, basePriceCents, services, remainder) => ({
    code, name, audience: "new", group: "Nuovo Inizio", coverage: "package", startsOn: "2027-01-11", endsOn: "2027-03-21",
    priceCents, basePriceCents, services, bonus, exclusiveGroup: "nuovo-inizio",
    plans: [{ code: "saldo", name: "Unica soluzione", installments: [{ cents: priceCents, due: "join" }] },
      ...(remainder ? [{ code: "due-rate", name: "Acconto e saldo", installments: [{ cents: 14900, due: "join" }, { cents: remainder, due: "2027-01-04" }] }] : [])],
  });
  const addonPlan = (price, first, later, comboKey) => ({
    code: `matwork-${price}`, name: `3 rate · Matwork €${price}/mese`, addOnCents: price * 200,
    serviceWeights: comboServices(comboKey),
    installments: [{ cents: first * 100, due: "join" }, { cents: later * 100, due: "2027-01-04" }, { cents: later * 100, due: "2027-02-10" }],
  });
  return {
    code: "campagna-demo-2026", name: "Campagna Demo 2026", startsAt: "2026-11-24T00:00", endsAt: "2026-11-29T21:00",
    description: "Offerte per clienti attuali e Nuovo Inizio. Date e scadenze in ora italiana.",
    offers: [
      monthly("reformer-dic-1", "Reformer · 1 a settimana", "reformer", "2026-12", 10000, 13000, { reformer: 1 }, "dicembre"),
      monthly("reformer-dic-2", "Reformer · 2 a settimana", "reformer", "2026-12", 18000, 24000, { reformer: 2 }, "dicembre"),
      combo("combo-dic-11", "Combo · 1 Matwork + 1 Reformer", "combo", "2026-12", 13500, 16000, "combo_1m_1r", "dicembre"),
      combo("combo-dic-21", "Combo · 2 Matwork + 1 Reformer", "combo", "2026-12", 15500, 18000, "combo_2m_1r", "dicembre"),
      combo("combo-dic-12", "Combo · 1 Matwork + 2 Reformer", "combo", "2026-12", 21500, 27000, "combo_1m_2r", "dicembre"),
      combo("combo-gen-11", "Gennaio · 1 Matwork + 1 Reformer", "matwork", "2027-01", 13500, 16000, "combo_1m_1r", "matwork-reformer"),
      combo("combo-gen-21", "Gennaio · 2 Matwork + 1 Reformer", "matwork", "2027-01", 15500, 18000, "combo_2m_1r", "matwork-reformer"),
      { code: "reformer-gen-feb", name: "Gennaio e febbraio · Reformer per clienti Matwork", audience: "matwork",
        startsOn: "2027-01-01", endsOn: "2027-02-28", priceCents: 16500, basePriceCents: 22000,
        services: { reformer: 1 }, exclusiveGroup: "matwork-reformer",
        description: "Reformer una volta a settimana. L’unica soluzione copre il solo supplemento Reformer.",
        plans: [{ code: "saldo", name: "Supplemento Reformer in unica soluzione", installments: [{ cents: 16500, due: "join" }] },
          addonPlan(50, 105, 80, "combo_1m_1r"), addonPlan(70, 125, 90,  "combo_2m_1r")] },
      start("combo-start", "Combo Start", 29900, 40000, { matwork: 10, reformer: 10 }, 15000),
      start("reformer-start", "Reformer Start", 24900, 32500, { reformer: 10 }, 10000),
      start("matwork-start", "Matwork Start", 9900, 12500, { matwork: 10 }, 0),
    ],
  };
}

module.exports = { allocateInstallment, demoCampaign, monthWeights, normalizeOffer, validDate, validLocalTime, romeDateTime, fail };
