const crypto = require("node:crypto");
const { allocateInstallment, demoCampaign, fail, monthWeights, normalizeOffer, romeDateTime, validDate, validLocalTime } = require("./promotionTerms");
const { deriveClientServiceSummary } = require("./paymentServiceSplit");
const { resolveExpectedPriceItem } = require("./paymentPricing");
const { promotionSchema } = require("./promotionSchema");

const rows = async (db, sql, args = []) => (await db.execute({ sql, args })).rows;
const first = async (db, sql, args) => (await rows(db, sql, args))[0];
const json = JSON.stringify;
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const now = () => new Date().toISOString();
const localToday = () => romeDateTime().slice(0, 10);
const words = value => " " + String(value || "").normalize("NFD").toLowerCase()
  .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim() + " ";

function mentionsCampaign(reason, campaign) {
  return (campaign.campaignName && reason.includes(words(campaign.campaignName))) ||
    (campaign.campaignCode === "campagna-demo-2026" && / campagna demo /.test(reason));
}

function matchesReceiptPurpose(reason, terms, months, services) {
  const namedStart = reason.match(/ (combo|reformer|matwork) start /)?.[1];
  if (namedStart && terms.code !== namedStart + "-start") return false;
  const combo = reason.includes(" combo ");
  if ((combo || reason.includes(" matwork ")) && !services.includes("matwork")) return false;
  if ((combo || reason.includes(" reformer ")) && !services.includes("reformer")) return false;
  const namedMonths = { dicembre: "12", gennaio: "01", febbraio: "02", marzo: "03" };
  return Object.entries(namedMonths).every(([name, month]) =>
    !reason.includes(" " + name + " ") || months.some(value => value.endsWith("-" + month)));
}
const campaignSelect = `SELECT c.*,
  (SELECT json_group_array(DISTINCT json_extract(o.terms, '$.audience')) FROM promotion_offers o WHERE o.campaignId = c.id AND o.enabled = 1) AS audiences,
  (SELECT COUNT(*) FROM promotion_registrations r JOIN promotion_offers o ON o.id = r.offerId
   WHERE o.campaignId = c.id AND r.cancelledAt IS NULL) AS registrations,
  (SELECT COALESCE(SUM(i.amountCents), 0) FROM promotion_installments i JOIN promotion_registrations r ON r.id = i.registrationId
   JOIN promotion_offers o ON o.id = r.offerId WHERE o.campaignId = c.id AND r.cancelledAt IS NULL AND i.paymentId IS NOT NULL) AS collected
  FROM promotion_campaigns c`;
const installmentSelect = `SELECT i.*, r.clientId, r.joinedOn, r.cancelledAt, r.terms,
  o.campaignId, o.code AS offerCode, c.code AS campaignCode, c.name AS campaignName,
  (SELECT fullName FROM clients WHERE id = r.clientId) AS clientName
  FROM promotion_installments i JOIN promotion_registrations r ON r.id = i.registrationId
  JOIN promotion_offers o ON o.id = r.offerId JOIN promotion_campaigns c ON c.id = o.campaignId`;

function promotionStore({ getClient, transaction, ensureDb, insertPaymentRow, cancelPaymentRenewal }) {
  async function read(sql, args) {
    await ensureDb();
    return rows(getClient(), sql, args);
  }

  async function event(tx, campaignId, registrationId, actor, action, details = {}) {
    await rows(tx, `INSERT INTO promotion_events(campaignId, registrationId, actor, action, details, createdAt)
      VALUES(?, ?, ?, ?, ?, ?)`, [campaignId, registrationId || null, String(actor?.username || "system"), action, json(details), now()]);
  }

  function normalizeCampaign(raw) {
    const code = String(raw.code || "").trim();
    const name = String(raw.name || "").trim().slice(0, 120);
    const { startsAt, endsAt } = raw;
    if (!name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(code) || code.length > 60) fail("Indica il nome e un codice valido.");
    if (!validLocalTime(startsAt) || !validLocalTime(endsAt) || endsAt <= startsAt) fail("Verifica la finestra di adesione.");
    const offers = Array.isArray(raw.offers) ? raw.offers.map(normalizeOffer) : [];
    if (!offers.length || offers.length > 50 || new Set(offers.map(offer => offer.code)).size !== offers.length) fail("Servono offerte con codici distinti.");
    return { code, name, startsAt, endsAt, offers, description: String(raw.description || "").trim().slice(0, 2000) };
  }

  async function insertCampaign(tx, campaign) {
    return first(tx, `INSERT INTO promotion_campaigns(code, name, description, startsAt, endsAt, createdAt, updatedAt)
      VALUES(?, ?, ?, ?, ?, ?, ?) RETURNING id`, [campaign.code, campaign.name, campaign.description, campaign.startsAt, campaign.endsAt, now(), now()]);
  }

  async function saveOffers(tx, campaignId, offers) {
    await rows(tx, "UPDATE promotion_offers SET enabled = 0 WHERE campaignId = ?", [campaignId]);
    for (const offer of offers) {
      await rows(tx, `INSERT INTO promotion_offers(campaignId, code, terms, enabled) VALUES(?, ?, ?, 1)
        ON CONFLICT(campaignId, code) DO UPDATE SET terms = excluded.terms, enabled = 1`, [campaignId, offer.code, json(offer)]);
    }
  }

  async function initPromotions() {
    return transaction(async tx => {
      for (const sql of promotionSchema) await tx.execute(sql);
      const campaign = normalizeCampaign(demoCampaign());
      if (!await first(tx, "SELECT id FROM promotion_campaigns WHERE code = ?", [campaign.code])) {
        const { id } = await insertCampaign(tx, campaign);
        await saveOffers(tx, id, campaign.offers);
      }
    }, { bootstrapping: true });
  }

  async function savePromotion(raw, actor) {
    const campaign = normalizeCampaign(raw);
    return transaction(async tx => {
      let id = Number(raw.id);
      if (id) {
        const updated = await first(tx, `UPDATE promotion_campaigns
          SET name = ?, description = ?, startsAt = ?, endsAt = ?, revision = revision + 1, updatedAt = ?
          WHERE id = ? AND code = ? AND revision = ? AND status != 'archived' RETURNING id`,
        [campaign.name, campaign.description, campaign.startsAt, campaign.endsAt, now(), id, campaign.code, Number(raw.revision)]);
        if (!updated) fail("La campagna è cambiata. Riaprila prima di salvare.");
      } else {
        const sources = [...new Set(Array.isArray(raw.sources) ? raw.sources.map(String) : [])].slice(0, 12);
        for (const token of sources) {
          const linked = await first(tx, "SELECT campaignId FROM promotion_sources WHERE token = ?", [token]);
          if (!linked) fail("Una delle fonti non è più disponibile.");
          if (linked.campaignId) return Number(linked.campaignId);
        }
        if (await first(tx, "SELECT id FROM promotion_campaigns WHERE code = ?", [campaign.code])) fail("Esiste già una campagna con questo codice.");
        ({ id } = await insertCampaign(tx, campaign));
        for (const token of sources) await rows(tx, "UPDATE promotion_sources SET campaignId = ? WHERE token = ?", [id, token]);
      }
      await saveOffers(tx, id, campaign.offers);
      await event(tx, id, null, actor, raw.id ? "campaign_updated" : "campaign_created");
      return Number(id);
    });
  }

  async function setPromotionStatus(id, status, revision, actor) {
    if (!["active", "archived"].includes(status)) fail("Stato non valido.");
    return transaction(async tx => {
      const campaign = await first(tx, `UPDATE promotion_campaigns SET status = ?, revision = revision + 1, updatedAt = ?
        WHERE id = ? AND revision = ? AND status = ? RETURNING id`,
      [status, now(), Number(id), Number(revision), status === "active" ? "draft" : "active"]);
      if (!campaign) fail("La campagna è cambiata. Aggiorna la pagina.");
      await event(tx, campaign.id, null, actor, `campaign_${status}`);
    });
  }

  async function getPromotion(id) {
    const [campaigns, offers, joins, installments, sources, events] = await Promise.all([
      read(campaignSelect + " WHERE c.id = ?", [id]),
      read("SELECT * FROM promotion_offers WHERE campaignId = ? ORDER BY id", [id]),
      read(`SELECT r.*, c.fullName,
        (SELECT COUNT(*) FROM promotion_credit_usage u WHERE u.registrationId = r.id AND u.service = 'matwork' AND u.isBonus = 0) AS matworkUsed,
        (SELECT COUNT(*) FROM promotion_credit_usage u WHERE u.registrationId = r.id AND u.service = 'reformer' AND u.isBonus = 0) AS reformerUsed
        FROM promotion_registrations r JOIN clients c ON c.id = r.clientId JOIN promotion_offers o ON o.id = r.offerId
        WHERE o.campaignId = ? ORDER BY r.id DESC`, [id]),
      read(installmentSelect + " WHERE o.campaignId = ? ORDER BY i.position", [id]),
      read("SELECT name, mimeType, extraction FROM promotion_sources WHERE campaignId = ? ORDER BY id", [id]),
      read("SELECT * FROM promotion_events WHERE campaignId = ? ORDER BY id DESC LIMIT 80", [id]),
    ]);
    if (!campaigns[0]) return null;
    const receiptLinks = await read(`SELECT s.installmentId, s.receiptId, l.token FROM promotion_receipts s
      LEFT JOIN promotion_receipt_links l ON l.installmentId = s.installmentId
      UNION ALL SELECT l.installmentId, NULL, l.token FROM promotion_receipt_links l
        WHERE NOT EXISTS (SELECT 1 FROM promotion_receipts s WHERE s.installmentId = l.installmentId)`);
    const receiptByInstallment = new Map(receiptLinks.map(row => [row.installmentId, row]));
    const installmentsByRegistration = new Map();
    for (const row of installments) {
      if (!installmentsByRegistration.has(row.registrationId)) installmentsByRegistration.set(row.registrationId, []);
      const receipt = receiptByInstallment.get(row.id);
      installmentsByRegistration.get(row.registrationId).push({ ...row, receiptId: receipt?.receiptId, token: receipt?.token });
    }
    return {
      ...campaigns[0],
      offers: offers.map(offer => ({ ...offer, terms: JSON.parse(offer.terms) })),
      joins: joins.map(join => ({ ...join, terms: JSON.parse(join.terms), installments: installmentsByRegistration.get(join.id) || [] })),
      sources: sources.map(source => ({ ...source, extraction: JSON.parse(source.extraction) })),
      events: events.map(row => ({ ...row, details: JSON.parse(row.details) })),
    };
  }

  function clientEligible(offer, client, payments, campaign) {
    if (offer.audience === "all") return true;
    const wasClient = payments.some(payment => payment.date < campaign.startsAt.slice(0, 10)) ||
      (client.startDate && client.startDate < campaign.startsAt.slice(0, 10));
    if (offer.audience === "new") return !wasClient;
    if (!wasClient) return false;
    if (offer.audience === "existing") return true;
    const subtype = deriveClientServiceSummary(payments, client).pilatesSubtype;
    return (subtype === "both" ? "combo" : subtype) === offer.audience;
  }

  function ordinaryHistory(db, clientId, date) {
    return rows(db, `SELECT p.* FROM payments p WHERE p.clientId = ? AND p.date <= ?
      AND NOT EXISTS (SELECT 1 FROM promotion_installments i WHERE i.paymentId = p.id)
      ORDER BY p.date DESC, p.id DESC`, [clientId, date]);
  }

  function planEligible(terms, plan, history) {
    if (terms.code !== "reformer-gen-feb" || !plan.addOnCents) return true;
    const last = history.find(payment => ["abb_matwork_1", "abb_matwork_2"].includes(payment.priceItemKey));
    return !last || last.priceItemKey === (plan.code === "matwork-50" ? "abb_matwork_1" : "abb_matwork_2");
  }

  async function offerUnavailable(db, offer, terms, clientId) {
    const duplicate = await first(db, `SELECT r.id FROM promotion_registrations r JOIN promotion_offers o ON o.id = r.offerId
      WHERE r.clientId = ? AND r.cancelledAt IS NULL AND (r.offerId = ? OR
        (o.campaignId = ? AND r.exclusiveGroup != '' AND r.exclusiveGroup = ?))`, [clientId, offer.id, offer.campaignId, terms.exclusiveGroup]);
    if (duplicate) return "Il cliente ha già aderito a questa offerta o a un’alternativa.";
    if (terms.seats !== null) {
      const count = await first(db, "SELECT COUNT(*) AS count FROM promotion_registrations WHERE offerId = ? AND cancelledAt IS NULL", [offer.id]);
      if (Number(count.count) >= terms.seats) return "I posti disponibili per questa variante sono esauriti.";
    }
    return "";
  }

  async function registerPromotion(raw, actor) {
    return transaction(tx => registerPromotionInTransaction(tx, raw, actor));
  }

  async function registerPromotionInTransaction(tx, raw, actor, { automatic = false, paymentId } = {}) {
    const offer = await first(tx, `SELECT o.*, c.startsAt, c.endsAt, c.status
      FROM promotion_offers o JOIN promotion_campaigns c ON c.id = o.campaignId WHERE o.id = ?`, [Number(raw.offerId)]);
    if (!offer?.enabled || offer.status !== "active") fail("L’offerta non è disponibile.");
    const clientId = Number(raw.clientId);
    const client = await first(tx, "SELECT * FROM clients WHERE id = ?", [clientId]);
    if (!client) fail("Seleziona una scheda cliente.");
    const terms = JSON.parse(offer.terms);
    const date = String(raw.joinedOn || localToday());
    const reason = String(raw.exceptionReason || "").trim().slice(0, 500);
    const localTime = romeDateTime().slice(0, 16);
    const timeForDate = date === localTime.slice(0, 10) ? localTime : `${date}T12:00`;
    if (!validDate(date) || date > localToday()) fail("Verifica la data effettiva di adesione.");
    if (!automatic && (localTime < offer.startsAt || localTime > offer.endsAt || timeForDate < offer.startsAt || timeForDate > offer.endsAt) && !reason) {
      fail("Adesione fuori finestra. Inserisci la motivazione dell’eccezione.");
    }
    const paymentHistory = (await ordinaryHistory(tx, clientId, date))
      .filter(payment => Number(payment.id) !== Number(paymentId));
    const plan = terms.plans.find(item => item.code === raw.planCode);
    if (!plan) fail("Seleziona il piano di pagamento.");
    if (!clientEligible(terms, client, paymentHistory, offer)) fail("Il profilo cliente non corrisponde al pubblico dell’offerta.");
    if (!planEligible(terms, plan, paymentHistory)) fail("La tariffa Matwork non corrisponde alla scheda del cliente.");
    const unavailable = await offerUnavailable(tx, offer, terms, clientId);
    if (unavailable) fail(unavailable);
    const snapshot = { ...terms, coveredServices: Object.keys(plan.serviceWeights), coverageMonths: monthWeights(terms).map(([month]) => month) };
    const register = await first(tx, `INSERT INTO promotion_registrations(offerId, clientId, exclusiveGroup, terms, planCode, joinedOn, exceptionReason, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, [offer.id, clientId, terms.exclusiveGroup, json(snapshot), plan.code, date, reason, now()]);
    for (const [index, line] of plan.installments.entries()) {
      const installment = await first(tx, `INSERT INTO promotion_installments(registrationId, position, dueOn, amountCents)
        VALUES (?, ?, ?, ?) RETURNING id`, [register.id, index + 1, line.due === "join" ? date : line.due, line.cents]);
      for (const part of allocateInstallment(terms, plan, index)) {
        await rows(tx, "INSERT INTO promotion_allocations(installmentId, month, service, amountCents) VALUES (?, ?, ?, ?)",
          [installment.id, part.month, part.service, part.amountCents]);
      }
    }
    await event(tx, offer.campaignId, register.id, actor, "registered", { clientId, offerCode: terms.code, planCode: plan.code, date, reason, automatic });
    return { id: register.id, campaignId: offer.campaignId };
  }

  async function applyAttendance(tx, enrollmentId, expectedStatus, status) {
    const enrollment = await first(tx, `SELECT e.status, e.clientId, s.date, s.service
      FROM enrollments e JOIN sessions s ON s.id = e.sessionId WHERE e.id = ?`, [enrollmentId]);
    if (!enrollment || enrollment.status !== expectedStatus) {
      const error = new Error("La presenza è stata aggiornata. Ricarica la lezione e riprova.");
      error.status = 409;
      throw error;
    }
    if (status !== "attended") {
      return (await rows(tx, "DELETE FROM promotion_credit_usage WHERE enrollmentId = ? RETURNING enrollmentId", [enrollmentId])).length ? "covered" : null;
    }

    const candidates = await rows(tx, `SELECT r.id, r.terms, r.bonusConfirmedOn,
      (SELECT COUNT(*) FROM promotion_installments i WHERE i.registrationId = r.id AND i.paymentId IS NULL) AS unpaid,
      EXISTS(SELECT 1 FROM promotion_installments i WHERE i.registrationId = r.id
        AND i.paymentId IS NULL AND i.dueOn <= ?) AS due,
      (SELECT COUNT(*) FROM promotion_credit_usage u WHERE u.registrationId = r.id AND u.service = ? AND u.isBonus = 0) AS used
      FROM promotion_registrations r WHERE r.clientId = ? AND r.cancelledAt IS NULL ORDER BY r.id`,
      [enrollment.date, enrollment.service, enrollment.clientId]);
    let hasCoverage = false;
    for (const row of candidates) {
      const terms = JSON.parse(row.terms);
      if (!terms.coveredServices.includes(enrollment.service)) continue;
      const inPeriod = enrollment.date >= terms.startsOn && enrollment.date <= terms.endsOn;
      const inBonus = row.bonusConfirmedOn && terms.bonus && enrollment.date >= terms.bonus.startsOn && enrollment.date <= terms.bonus.endsOn;
      if (!inPeriod && !inBonus) continue;
      hasCoverage = true;
      if (terms.coverage === "monthly") {
        if (!row.due) return "covered";
        continue;
      }
      if (row.unpaid || (!inBonus && row.used >= Number(terms.services[enrollment.service]))) continue;
      await rows(tx, `INSERT INTO promotion_credit_usage(enrollmentId, registrationId, service, isBonus)
        VALUES(?, ?, ?, ?) ON CONFLICT(enrollmentId) DO NOTHING`, [enrollmentId, row.id, enrollment.service, Number(Boolean(inBonus))]);
      return "covered";
    }
    return hasCoverage ? "unavailable" : null;
  }

  async function registrationAction(id, action, form, actor) {
    return transaction(async tx => {
      const registration = await first(tx, `SELECT r.*, o.campaignId FROM promotion_registrations r
        JOIN promotion_offers o ON o.id = r.offerId WHERE r.id = ? AND r.cancelledAt IS NULL`, [Number(id)]);
      if (!registration) fail("Adesione non disponibile.");
      let details = {};
      if (action === "bonus") {
        const { bonus } = JSON.parse(registration.terms);
        const date = String(form.confirmedOn || localToday());
        if (!bonus || !validDate(date) || date > localToday() || date > bonus.confirmBy || date < registration.joinedOn) fail("La conferma deve rispettare la scadenza del bonus.");
        const unpaid = await first(tx, "SELECT id FROM promotion_installments WHERE registrationId = ? AND paymentId IS NULL", [registration.id]);
        if (unpaid) fail("Completa il saldo prima di confermare il bonus.");
        await rows(tx, "UPDATE promotion_registrations SET bonusConfirmedOn = ? WHERE id = ?", [date, registration.id]);
        details = { date };
      } else if (action === "cancelled") {
        if (await first(tx, "SELECT id FROM promotion_installments WHERE registrationId = ? AND paymentId IS NOT NULL", [registration.id])) fail("Scollega prima i pagamenti registrati.");
        if (await first(tx, "SELECT enrollmentId FROM promotion_credit_usage WHERE registrationId = ?", [registration.id])) fail("Ci sono presenze registrate. Verifica la copertura prima di annullare.");
        await rows(tx, "UPDATE promotion_registrations SET cancelledAt = ? WHERE id = ?", [now(), registration.id]);
      } else fail("Azione sconosciuta.");
      await event(tx, registration.campaignId, registration.id, actor, action, details);
      return registration.campaignId;
    });
  }

  function parseInstallment(row) {
    if (!row) return null;
    const terms = JSON.parse(row.terms);
    return { ...row, terms, months: terms.coverageMonths };
  }

  async function getPromotionInstallment(id) {
    return parseInstallment((await read(installmentSelect + " WHERE i.id = ? AND r.cancelledAt IS NULL", [Number(id)]))[0]);
  }

  async function findPromotionInstallments({ clientId, amountCents, month, date, campaignCode, offerCode }) {
    const matches = (await read(installmentSelect + ` WHERE r.clientId = ? AND r.cancelledAt IS NULL AND i.paymentId IS NULL
      AND (? IS NULL OR i.amountCents = ?) AND (? = '' OR c.code = ?) AND (? = '' OR o.code = ?) ORDER BY i.dueOn, i.position`,
    [Number(clientId), amountCents ?? null, amountCents ?? null, campaignCode || "", campaignCode || "", offerCode || "", offerCode || ""])).map(parseInstallment);
    return matches.filter(row => (!month || row.months.includes(month)) && (!date || date >= row.joinedOn));
  }

  async function selectPaymentPromotion(db, payment, options = {}) {
    const none = { line: null, ambiguous: false, mentionedCampaigns: [] };
    const clientId = Number(payment.clientId);
    const amountCents = Number(payment.amountCents);
    const date = String(payment.date || "");
    if (!Number.isSafeInteger(clientId) || clientId <= 0 || !Number.isSafeInteger(amountCents) || amountCents <= 0 || !validDate(date)) return none;
    const future = date > localToday();
    if (future && !options.receiptPreview) return none;
    const client = await first(db, "SELECT * FROM clients WHERE id = ?", [clientId]);
    if (!client) return none;

    const receivedAt = options.receivedAt ? new Date(options.receivedAt) : new Date();
    const observedAt = Number.isFinite(+receivedAt) ? romeDateTime(receivedAt).slice(0, 16) : "";
    const observedDate = observedAt.slice(0, 10);
    const reason = words(options.receiptReason);
    const activeOffers = await rows(db, `SELECT o.*, c.startsAt, c.endsAt, c.code AS campaignCode, c.name AS campaignName
      FROM promotion_offers o JOIN promotion_campaigns c ON c.id = o.campaignId WHERE o.enabled = 1 AND c.status = 'active'`);
    const mentionedCampaigns = [...new Set(activeOffers.filter(offer => mentionsCampaign(reason, offer)).map(offer => offer.campaignCode))];
    const mentioned = mentionedCampaigns.length > 0;
    const transactionMonth = date.slice(0, 7);
    const declaredMonth = payment.competenceMonth;
    const monthMatches = months => !declaredMonth || declaredMonth === transactionMonth ||
      (Boolean(options.receivedAt) && declaredMonth === observedDate.slice(0, 7)) || months.includes(declaredMonth);
    const purposeMatches = (offer, terms, months, services) => !mentioned ||
      (mentionedCampaigns.includes(offer.campaignCode) &&
        (offer.campaignCode !== "campagna-demo-2026" || matchesReceiptPurpose(reason, terms, months, services)));
    const open = (await rows(db, installmentSelect + ` WHERE r.clientId = ? AND r.cancelledAt IS NULL AND i.paymentId IS NULL
      AND i.amountCents = ? AND r.joinedOn <= ? ORDER BY i.dueOn, i.position`, [clientId, amountCents, date]))
      .map(parseInstallment).filter(line => monthMatches(line.months) &&
        purposeMatches(line, line.terms, line.months, line.terms.coveredServices || Object.keys(line.terms.serviceWeights)));
    const byRegistration = new Map();
    for (const line of open) {
      if (!byRegistration.has(line.registrationId)) byRegistration.set(line.registrationId, line);
    }
    const matches = [...byRegistration.values()];
    const history = (await ordinaryHistory(db, clientId, date)).filter(row => Number(row.id) !== Number(options.paymentId));
    for (const offer of activeOffers) {
      const paidAt = observedDate === date ? observedAt : date + "T12:00";
      const receiptInWindow = options.receivedAt && observedDate <= date &&
        observedAt >= offer.startsAt && observedAt <= offer.endsAt;
      // A bank can execute after the deadline. For a new signup, the explicit
      // purpose and the pre-deadline upload establish when the offer was taken.
      const useReceiptDate = paidAt > offer.endsAt && receiptInWindow &&
        (mentionedCampaigns.includes(offer.campaignCode) || options.receiptPreview);
      if (!useReceiptDate && (paidAt < offer.startsAt || paidAt > offer.endsAt)) continue;
      const joinedOn = useReceiptDate ? observedDate : date;
      const historyAtSignup = history.filter(row => row.date <= joinedOn);
      const terms = JSON.parse(offer.terms);
      const months = monthWeights(terms).map(([month]) => month);
      if (!monthMatches(months) || !clientEligible(terms, client, historyAtSignup, offer)) continue;
      const plans = terms.plans.filter(plan => plan.installments[0].cents === amountCents &&
        purposeMatches(offer, terms, months, Object.keys(plan.serviceWeights)) && planEligible(terms, plan, historyAtSignup));
      if (!plans.length || await offerUnavailable(db, offer, terms, clientId)) continue;
      for (const plan of plans) {
        matches.push({ offerId: Number(offer.id), offerCode: offer.code, campaignCode: offer.campaignCode,
          planCode: plan.code, clientId, amountCents, joinedOn, terms, months, position: 1,
          requiresConfirmation: useReceiptDate && !mentionedCampaigns.includes(offer.campaignCode) });
      }
    }
    if (!matches.length) return { ...none, mentionedCampaigns };
    const ordinaryAmount = options.ordinaryAmount ?? resolveExpectedPriceItem(client, history)?.amountCents;
    if (matches.length !== 1 || (!mentioned && Number(ordinaryAmount) === amountCents)) return { ...none, ambiguous: true, mentionedCampaigns };
    return { line: matches[0], ambiguous: false, mentionedCampaigns };
  }

  async function matchPaymentPromotion(payment, options) {
    await ensureDb();
    return selectPaymentPromotion(getClient(), payment, options);
  }

  async function recordAutomaticPromotionPayment(expected, payload, options = {}) {
    return transaction(tx => settleAutomaticPromotion(tx, expected, payload, options));
  }

  async function settleAutomaticPromotion(tx, expected, payload, options) {
      const existing = options.paymentId
        ? await first(tx, "SELECT * FROM payments WHERE id = ?", [Number(options.paymentId)])
        : payload.idempotencyToken
          ? await first(tx, "SELECT * FROM payments WHERE idempotencyToken = ?", [payload.idempotencyToken])
          : null;
      if (existing) {
        const linked = await first(tx, "SELECT id FROM promotion_installments WHERE paymentId = ?", [existing.id]);
        if (linked) {
          if (Number(existing.clientId) !== Number(payload.clientId) || existing.date !== payload.date ||
              Number(existing.amountCents) !== Number(payload.amountCents) || existing.method !== payload.method) {
            fail("I dati del movimento già registrato sono diversi.");
          }
          return settlePromotion(tx, linked.id, payload, { ...options, paymentId: existing.id });
        }
      }
      if (existing && options.keepOrdinary) return null;
      const { line, ambiguous, mentionedCampaigns } = await selectPaymentPromotion(tx, payload, { ...options, receiptPreview: false, paymentId: existing?.id });
      if (ambiguous || (!line && mentionedCampaigns.length)) fail("Verifica la corrispondenza promozionale e seleziona la rata.");
      if (expected && (!line || (expected.id ? line.id !== expected.id :
        line.offerId !== expected.offerId || line.planCode !== expected.planCode))) fail("La corrispondenza promozionale è cambiata. Verifica prima di registrare.");
      if (!line) return null;
      let id = line.id;
      if (!id) {
        const registration = await registerPromotionInTransaction(tx,
          { offerId: line.offerId, planCode: line.planCode, clientId: line.clientId, joinedOn: line.joinedOn },
          options.actor, { automatic: true, paymentId: existing?.id });
        id = (await first(tx, "SELECT id FROM promotion_installments WHERE registrationId = ? AND position = 1", [registration.id])).id;
      }
      return settlePromotion(tx, id, payload, { ...options, paymentId: existing?.id });
  }

  async function tryAutomaticPromotionPayment(payload, options = {}) {
    const existing = options.paymentId || (payload.idempotencyToken &&
      (await read("SELECT id FROM payments WHERE idempotencyToken = ?", [payload.idempotencyToken]))[0]?.id);
    if (existing) {
      const linked = await findPaymentPromotion(existing);
      if (linked) return recordAutomaticPromotionPayment(linked, payload, { ...options, paymentId: existing });
      if (options.keepOrdinary) return null;
    }
    const { line, ambiguous, mentionedCampaigns } = await matchPaymentPromotion(payload, { ...options, receiptPreview: false, paymentId: existing });
    if (ambiguous || (!line && mentionedCampaigns.length)) fail("Verifica la corrispondenza promozionale e seleziona la rata.");
    return line ? recordAutomaticPromotionPayment(line, payload, { ...options, paymentId: existing }) : null;
  }

  async function resolvePromotionInstallment(payment, { campaignCode, offerCode, position }) {
    const candidates = await findPromotionInstallments({ ...payment, month: payment.competenceMonth, campaignCode, offerCode });
    const matches = candidates.filter(line => !position || Number(line.position) === Number(position));
    if (matches.length !== 1) fail(matches.length ? "Più rate corrispondenti. Specifica il numero di rata." : "Nessuna rata aperta corrisponde a cliente, importo e offerta.");
    return matches[0];
  }

  async function findPaymentPromotion(paymentId) {
    return parseInstallment((await read(installmentSelect + " WHERE i.paymentId = ?", [Number(paymentId)]))[0]);
  }

  function checkPayment(installment, payment) {
    if (!installment || installment.cancelledAt) fail("La rata selezionata non è disponibile.");
    if (Number(installment.clientId) !== Number(payment.clientId) || Number(installment.amountCents) !== Number(payment.amountCents)) {
      fail("Cliente e importo devono corrispondere alla rata.");
    }
    if (!validDate(payment.date) || payment.date < installment.joinedOn) fail("La data del pagamento precede l’adesione.");
    if (payment.date > localToday()) fail("La data del pagamento non può essere futura.");
  }

  async function recordPromotionPayment(installmentId, payload, options = {}) {
    return transaction(tx => settlePromotion(tx, installmentId, payload, options));
  }

  async function settlePromotion(tx, installmentId, payload, { paymentId, receiptId, actor, receiptVersion, verifyReceipt = false, previousPayment } = {}) {
    const installment = parseInstallment(await first(tx, installmentSelect + " WHERE i.id = ?", [Number(installmentId)]));
    const payment = paymentId ? await first(tx, "SELECT * FROM payments WHERE id = ?", [Number(paymentId)]) : payload;
    if (!payment) fail("Pagamento non trovato.");
    checkPayment(installment, payment);
    if (!receiptId && paymentId && payment.method === "transfer") {
      const receipts = await rows(tx, `SELECT p.id, p.competenceMonth
        FROM payment_receipt_links l
        JOIN payment_receipts p ON p.id = l.receiptId
        LEFT JOIN promotion_receipts s ON s.receiptId = p.id
        WHERE l.paymentId = ? AND p.clientId = ? AND s.receiptId IS NULL
          AND COALESCE(NULLIF(p.manualTransferDate, ''), p.transferDate) = ?
          AND COALESCE(p.manualAmountCents, p.amountCentsExtracted) = ?
          AND NOT EXISTS (
            SELECT 1 FROM payment_receipt_links other
            WHERE other.receiptId = p.id AND other.paymentId <> l.paymentId
          )`, [Number(paymentId), installment.clientId, payment.date, payment.amountCents]);
      if (receipts.length === 1 && installment.months.includes(receipts[0].competenceMonth)) {
        receiptId = Number(receipts[0].id);
      }
    }
    if (receiptId) {
      const receipt = await first(tx, `SELECT p.clientId, p.linkedPaymentId, p.replacementCount, s.installmentId
        FROM payment_receipts p LEFT JOIN promotion_receipts s ON s.receiptId = p.id WHERE p.id = ?`, [Number(receiptId)]);
      if (!receipt || Number(receipt.clientId) !== Number(installment.clientId)) fail("La ricevuta appartiene a un altro cliente.");
      if (receipt.installmentId && receipt.installmentId !== installment.id) fail("La ricevuta è associata a un’altra rata.");
      if (receiptVersion != null && Number(receipt.replacementCount || 0) !== receiptVersion) fail("La ricevuta è stata sostituita durante l’analisi.");
      const scopedReceipt = await first(tx, "SELECT receiptId FROM promotion_receipts WHERE installmentId = ?", [installment.id]);
      if (scopedReceipt && Number(scopedReceipt.receiptId) !== Number(receiptId)) fail("Per questa rata esiste già una ricevuta. Verifica quella prima di sostituirla.");
      const linked = await rows(tx, "SELECT paymentId FROM payment_receipt_links WHERE receiptId = ?", [Number(receiptId)]);
      const allowedId = Number(paymentId || installment.paymentId);
      if ((receipt.linkedPaymentId && Number(receipt.linkedPaymentId) !== allowedId) ||
          linked.some(link => Number(link.paymentId) !== allowedId)) fail("La ricevuta è già collegata a un altro pagamento.");
    }
    if (receiptId) {
      await rows(tx, "INSERT OR IGNORE INTO promotion_receipts(installmentId, receiptId) VALUES (?, ?)", [installment.id, Number(receiptId)]);
    }
    if (installment.paymentId != null) {
      const original = await first(tx, "SELECT * FROM payments WHERE id = ?", [installment.paymentId]);
      const retry = payload?.idempotencyToken && original?.idempotencyToken === payload.idempotencyToken &&
        original.date === payload.date && original.method === payload.method;
      if (Number(installment.paymentId) !== Number(paymentId) && !retry) fail("La rata risulta già pagata.");
      await attachReceipt(tx, receiptId, Number(original.id), installment.months, actor, verifyReceipt);
      return Number(original.id);
    }
    if (paymentId && await first(tx, "SELECT id FROM promotion_installments WHERE paymentId = ?", [Number(paymentId)])) fail("Il pagamento è già collegato a un’altra rata.");
    const chosenId = paymentId ? Number(paymentId) : await insertPaymentRow(tx, {
      ...payment, competenceMonth: installment.months[0],
      service: Object.keys(installment.terms.services)[0], priceItemKey: "custom", priceItemLabel: installment.terms.name,
    });
    if (paymentId) {
      await cancelPaymentRenewal(tx, previousPayment || payment, actor, "Pagamento collegato a una promozione");
      await rows(tx, "UPDATE payments SET competenceMonth = ? WHERE id = ?", [installment.months[0], chosenId]);
    }
    await rows(tx, "UPDATE promotion_installments SET paymentId = ? WHERE id = ?", [chosenId, installment.id]);
    await attachReceipt(tx, receiptId, chosenId, installment.months, actor, verifyReceipt);
    await event(tx, installment.campaignId, installment.registrationId, actor, "payment_linked", { paymentId: chosenId, installmentId: installment.id });
    return chosenId;
  }

  async function attachReceipt(tx, receiptId, paymentId, months, actor, verifyReceipt) {
    if (!receiptId) return;
    const time = now();
    await rows(tx, `INSERT OR IGNORE INTO payment_receipt_links(receiptId, paymentId, createdAt, createdByUserId, createdByUsername)
      VALUES(?, ?, ?, ?, ?)`, [Number(receiptId), paymentId, time, actor?.userId || null, actor?.username || "system"]);
    const receipt = await first(tx, "SELECT competenceMonth FROM payment_receipts WHERE id = ?", [Number(receiptId)]);
    const month = months.includes(receipt.competenceMonth) ? receipt.competenceMonth : months[0];
    await rows(tx, "UPDATE payment_receipts SET linkedPaymentId = ?, competenceMonth = ?, updatedAt = ? WHERE id = ?", [paymentId, month, time, Number(receiptId)]);
    if (verifyReceipt) {
      await rows(tx, `UPDATE payment_receipts SET reviewStatus = 'verified', reviewReason = ?, verifiedAt = ?, verifiedByUserId = ? WHERE id = ?`,
        ["Rata promozionale verificata manualmente.", time, actor?.userId || null, Number(receiptId)]);
    }
  }

  async function unlinkPromotionPayment(installmentId, actor) {
    return transaction(async tx => {
      const line = await first(tx, installmentSelect + " WHERE i.id = ?", [Number(installmentId)]);
      if (!line?.paymentId) fail("La rata è già aperta.");
      await rows(tx, "UPDATE promotion_installments SET paymentId = NULL WHERE id = ?", [line.id]);
      await event(tx, line.campaignId, line.registrationId, actor, "payment_unlinked", { paymentId: line.paymentId, installmentId: line.id });
      return line.campaignId;
    });
  }

  async function createPromotionReceiptLink(installmentId, actor) {
    return transaction(async tx => {
      const line = await first(tx, installmentSelect + " WHERE i.id = ? AND r.cancelledAt IS NULL", [Number(installmentId)]);
      if (!line) fail("Rata non disponibile.");
      const token = crypto.randomBytes(24).toString("base64url");
      await rows(tx, `INSERT INTO promotion_receipt_links(tokenHash, installmentId, token, createdAt)
        VALUES(?, ?, ?, ?) ON CONFLICT(installmentId) DO NOTHING`, [hash(token), line.id, token, now()]);
      await event(tx, line.campaignId, line.registrationId, actor, "receipt_link_ready", { installmentId: line.id });
      return line.campaignId;
    });
  }

  async function getPromotionReceiptLink(token) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(token || "")) return null;
    const link = (await read(`SELECT l.installmentId FROM promotion_receipt_links l
      WHERE l.tokenHash = ?`, [hash(token)]))[0];
    return link ? getPromotionInstallment(link.installmentId) : null;
  }

  async function getPromotionReceiptScope({ receiptId, installmentId }) {
    const where = receiptId ? "s.receiptId" : "s.installmentId";
    const [row] = await read(`SELECT s.*, p.filename, p.createdAt, p.reviewStatus, p.competenceMonth, p.replacementCount
      FROM promotion_receipts s JOIN payment_receipts p ON p.id = s.receiptId WHERE ${where} = ?`, [Number(receiptId || installmentId)]);
    return row ? { ...row, id: row.receiptId } : null;
  }

  async function getHistoricalCandidates(campaign) {
    const campaignId = Number(campaign.id);
    return read(`SELECT p.id, p.date, p.amountCents, c.fullName, i.id AS installmentId,
      i.position, json_extract(r.terms, '$.name') AS offerName
      FROM payments p JOIN clients c ON c.id = p.clientId
      JOIN promotion_registrations r ON r.clientId = p.clientId AND r.cancelledAt IS NULL
      JOIN promotion_offers o ON o.id = r.offerId
      JOIN promotion_installments i ON i.registrationId = r.id AND i.paymentId IS NULL AND i.amountCents = p.amountCents
      WHERE o.campaignId = ? AND p.date >= r.joinedOn
        AND NOT EXISTS (SELECT 1 FROM promotion_installments linked WHERE linked.paymentId = p.id)
      ORDER BY p.date DESC, p.id DESC, i.id LIMIT 60`, [campaignId]);
  }

  async function getPromotionSources(tokens) {
    const unique = [...new Set(tokens)].slice(0, 12);
    if (!unique.length) return [];
    const results = await read("SELECT token, name, extraction FROM promotion_sources WHERE token IN (" + unique.map(() => "?").join(",") + ")", unique);
    return results.map(row => ({ ...row, extraction: JSON.parse(row.extraction) }));
  }

  async function findPromotionSource(fingerprint) {
    return (await read("SELECT * FROM promotion_sources WHERE fingerprint = ?", [fingerprint]))[0];
  }

  async function savePromotionSource(source) {
    return transaction(async tx => {
      await rows(tx, `INSERT INTO promotion_sources(token, fingerprint, mimeType, name, extraction, createdAt)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(fingerprint) DO NOTHING`,
      [crypto.randomUUID(), source.fingerprint, source.mimeType, source.name, json(source.extraction), now()]);
      return first(tx, "SELECT * FROM promotion_sources WHERE fingerprint = ?", [source.fingerprint]);
    });
  }

  async function promotionCollection(month) {
    const [coverage, open] = await Promise.all([
      read("SELECT clientId, service FROM promotion_coverage_months WHERE month = ?", [month]),
      read(installmentSelect + ` WHERE r.cancelledAt IS NULL AND i.paymentId IS NULL AND i.dueOn < date(? || '-01', '+1 month')
        ORDER BY i.dueOn, i.id`, [month]),
    ]);
    const services = new Map();
    for (const row of coverage) {
      if (!services.has(Number(row.clientId))) services.set(Number(row.clientId), new Set());
      services.get(Number(row.clientId)).add(row.service);
    }
    return { services, open: open.map(row => parseInstallment(row)) };
  }

  async function clientPromotions(clientId) {
    const result = await read(`SELECT r.*, c.id AS campaignId, c.name AS campaignName,
      COUNT(i.id) AS installments, SUM(i.amountCents) AS totalCents,
      SUM(CASE WHEN i.paymentId IS NOT NULL THEN i.amountCents ELSE 0 END) AS paidCents,
      (SELECT COUNT(*) FROM promotion_credit_usage u WHERE u.registrationId = r.id AND u.service = 'matwork' AND u.isBonus = 0) AS matworkUsed,
      (SELECT COUNT(*) FROM promotion_credit_usage u WHERE u.registrationId = r.id AND u.service = 'reformer' AND u.isBonus = 0) AS reformerUsed
      FROM promotion_registrations r JOIN promotion_offers o ON o.id = r.offerId
      JOIN promotion_campaigns c ON c.id = o.campaignId JOIN promotion_installments i ON i.registrationId = r.id
      WHERE r.clientId = ? AND r.cancelledAt IS NULL GROUP BY r.id ORDER BY r.id DESC`, [Number(clientId)]);
    return result.map(row => ({ ...row, terms: JSON.parse(row.terms) }));
  }

  return { initPromotions, savePromotion, setPromotionStatus, getPromotion, registerPromotion, registrationAction,
    listPromotions: () => read(campaignSelect + " ORDER BY c.startsAt DESC, c.id DESC"),
    applyAttendance, getPromotionInstallment, findPromotionInstallments, findPaymentPromotion, resolvePromotionInstallment, matchPaymentPromotion, tryAutomaticPromotionPayment, recordAutomaticPromotionPayment, settleAutomaticPromotion, recordPromotionPayment, unlinkPromotionPayment,
    createPromotionReceiptLink, getPromotionReceiptLink, getPromotionReceiptScope, findPromotionSource, savePromotionSource, getPromotionSources, getHistoricalCandidates, clientPromotions, promotionCollection, event };
}

module.exports = { promotionStore };
