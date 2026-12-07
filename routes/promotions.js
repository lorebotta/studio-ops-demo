const express = require("express");
const multer = require("multer");
const crypto = require("node:crypto");
const { promotions, getClientsList, getPaymentsByClientId, getFullClientById } = require("../src/store");
const { extractPromotionSource } = require("../src/promotionExtraction");
const { getCampaignReceiptCandidates } = require("../src/bankTransferService");
const { romeDateTime, validDate, fail } = require("../src/promotionTerms");
const { sendCsv } = require("../src/csvExport");
const { asyncHandler } = require("../src/middleware");
const { toCents, fromCents } = require("../src/helpers");

const router = express.Router();
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: 3 * 1024 * 1024 } }).single("image");
const audienceLabels = { new: "Nuovi clienti", matwork: "Clienti Matwork", reformer: "Clienti Reformer", combo: "Clienti Combo", existing: "Clienti attuali", all: "Tutti" };
const serviceLabels = { matwork: "Matwork", reformer: "Reformer", prepost: "Pre/Post parto", counseling: "Counseling" };
const dateFormat = new Intl.DateTimeFormat("it-IT", { timeZone: "UTC", dateStyle: "medium" });
const dateLabel = value => validDate(value) ? dateFormat.format(new Date(value + "T00:00:00Z")) : "";
const euro = cents => "€ " + fromCents(Number(cents)).replace(".", ",");
const today = () => romeDateTime().slice(0, 10);
const campaignUrl = id => "/promozioni/" + Number(id);
const list = value => Object.values(value || {});
const codeOf = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 49).replace(/-$/, "");
const actor = req => req.session.user;

function statusLabel(campaign) {
  if (campaign.status === "archived") return "Archiviata";
  if (campaign.status === "draft") return "Bozza";
  const local = romeDateTime().slice(0, 16);
  if (local < campaign.startsAt) return "Programmata";
  return local > campaign.endsAt ? "Chiusa alle adesioni" : "Attiva";
}

async function withFlash(req, res, action, fallback) {
  try {
    const url = await action();
    req.flash("success", "Modifica salvata.");
    return res.redirect(url || fallback);
  } catch (error) {
    if (error.code !== "promotion_validation") throw error;
    req.flash("error", error.message);
    return res.redirect(fallback);
  }
}

router.get("/promozioni", asyncHandler(async (req, res) => {
  const campaigns = await promotions.listPromotions();
  const status = String(req.query.status || "");
  const search = String(req.query.q || "").trim().toLowerCase();
  const audience = String(req.query.audience || "");
  const year = String(req.query.year || "");
  const filtered = campaigns.filter(c => (!search || c.name.toLowerCase().includes(search)) &&
    (!status || statusLabel(c) === status) && (!audience || JSON.parse(c.audiences).includes(audience)) && (!year || c.startsAt.slice(0, 4) === year));
  res.render("promotions/index", { title: "Promozioni", campaigns: filtered, status, search, audience,
    year, years: [...new Set(campaigns.map(c => c.startsAt.slice(0, 4)))], statusLabel, dateLabel, euro, audienceLabels });
}));

function renderForm(res, campaign, error = "") {
  res.status(error ? 422 : 200).render("promotions/edit", { title: campaign.id ? "Modifica campagna" : "Nuova promozione",
    campaign, error, audienceLabels, serviceLabels, euro, fromCents, sources: campaign.sources || [] });
}

router.get("/promozioni/nuova", (req, res) => renderForm(res, { offers: [{}] }));
router.get("/promozioni/:id/modifica", asyncHandler(async (req, res) => {
  const campaign = await promotions.getPromotion(Number(req.params.id));
  return campaign ? renderForm(res, { ...campaign, offers: campaign.offers.filter(offer => offer.enabled).map(offer => offer.terms) }) : res.sendStatus(404);
}));

router.post("/promozioni/analisi", (req, res, next) => {
  imageUpload(req, res, error => {
    if (error) return res.status(422).json({ error: "Carica un’immagine alla volta, entro 3 MB." });
    next();
  });
}, asyncHandler(async (req, res) => {
  try {
    const source = await extractPromotionSource(promotions, { text: req.body?.text, file: req.file });
    res.json({ token: source.token, campaignId: source.campaignId, name: source.name, extraction: JSON.parse(source.extraction) });
  } catch (error) {
    if (error.code !== "promotion_validation") throw error;
    res.status(422).json({ error: error.message });
  }
}));

function campaignForm(body) {
  return {
    id: Number(body.id) || null, revision: Number(body.revision), code: body.code || codeOf(body.name),
    name: body.name, startsAt: body.startsAt, endsAt: body.endsAt, description: body.description,
    sources: list(body.sources).filter(Boolean),
    offers: list(body.offers).map((raw, position) => ({
      code: raw.code || codeOf(raw.name) || "offerta-" + (position + 1), name: raw.name,
      audience: raw.audience, coverage: raw.coverage, startsOn: raw.startsOn, endsOn: raw.endsOn,
      priceCents: toCents(raw.price), basePriceCents: toCents(raw.basePrice) || null,
      group: raw.group, exclusiveGroup: raw.exclusiveGroup, description: raw.description, seats: raw.seats,
      frequencies: Object.fromEntries(Object.keys(serviceLabels).filter(key => Number(raw.services?.[key]) > 0)
        .map(key => [key, Number(raw.services[key])])),
      services: Object.fromEntries(Object.keys(serviceLabels).filter(key => Number(raw.services?.[key]) > 0)
        .map(key => [key, Number(raw.serviceWeights?.[key] || raw.services[key])])),
      bonus: raw.bonus?.confirmBy || raw.bonus?.startsOn || raw.bonus?.endsOn ? raw.bonus : null,
      plans: list(raw.plans).filter(plan => plan.name || list(plan.installments).some(line => line.amount)).map((plan, index) => ({
        code: plan.code || "piano-" + (index + 1), name: plan.name, addOnCents: toCents(plan.addOn) || 0,
        serviceWeights: Object.fromEntries(Object.keys(serviceLabels).filter(key => Number(plan.weights?.[key]) > 0).map(key => [key, Number(plan.weights[key])])),
        installments: list(plan.installments).filter(line => line.amount || line.due).map(line => ({ cents: toCents(line.amount), due: line.due || "join" })),
      })).map(plan => ({ ...plan, serviceWeights: Object.keys(plan.serviceWeights).length ? plan.serviceWeights : undefined })),
    })).map(offer => ({ ...offer, plans: offer.plans.length ? offer.plans : undefined })),
  };
}

router.post("/promozioni", asyncHandler(async (req, res) => {
  const campaign = campaignForm(req.body);
  try {
    const id = await promotions.savePromotion(campaign, actor(req));
    return res.redirect(campaignUrl(id));
  } catch (error) {
    if (error.code !== "promotion_validation") throw error;
    const tokens = campaign.sources;
    const sources = await promotions.getPromotionSources(tokens);
    return renderForm(res, { ...campaign, sources }, error.message);
  }
}));

router.get("/promozioni/:id/esporta.csv", asyncHandler(async (req, res) => {
  const campaign = await promotions.getPromotion(Number(req.params.id));
  if (!campaign) return res.sendStatus(404);
  const rows = [["Cliente", "Offerta", "Adesione", "Rata", "Scadenza", "Importo EUR", "Stato", "Pagamento"]];
  for (const join of campaign.joins) {
    for (const line of join.installments) {
      rows.push([join.fullName, join.terms.name, join.joinedOn, line.position, line.dueOn,
        fromCents(line.amountCents), join.cancelledAt ? "Annullata" : line.paymentId ? "Pagata" : line.dueOn < today() ? "Scaduta" : "Aperta", line.paymentId]);
    }
  }
  sendCsv(res, campaign.code + ".csv", rows[0], rows.slice(1));
}));

router.get("/promozioni/:id", asyncHandler(async (req, res) => {
  const campaign = await promotions.getPromotion(Number(req.params.id));
  if (!campaign) return res.sendStatus(404);
  const [clients, candidates, receipts] = await Promise.all([
    campaign.status === "active" ? getClientsList({ sort: "name_asc" }) : [],
    campaign.status === "active" ? promotions.getHistoricalCandidates(campaign) : [],
    campaign.status === "active" ? getCampaignReceiptCandidates(campaign) : [],
  ]);
  const active = campaign.joins.filter(join => !join.cancelledAt);
  const lines = active.flatMap(join => join.installments);
  const stats = {
    paid: active.filter(join => join.installments.every(line => line.paymentId)).length,
    collected: lines.filter(line => line.paymentId).reduce((sum, line) => sum + line.amountCents, 0),
    open: lines.filter(line => !line.paymentId).reduce((sum, line) => sum + line.amountCents, 0),
    overdue: lines.filter(line => !line.paymentId && line.dueOn < today()).length,
  };
  res.render("promotions/show", { title: campaign.name, campaign, clients, candidates, receipts, stats,
    statusLabel, dateLabel, euro, audienceLabels, today: today(), now: romeDateTime().slice(0, 16), returnTo: campaignUrl(campaign.id) });
}));

router.post("/promozioni/:id/stato", asyncHandler((req, res) => withFlash(req, res, async () => {
  await promotions.setPromotionStatus(req.params.id, req.body.status, req.body.revision, actor(req));
}, campaignUrl(req.params.id))));

router.post("/promozioni/:id/adesioni", asyncHandler((req, res) => withFlash(req, res, async () => {
  const result = await promotions.registerPromotion(req.body, actor(req));
  return campaignUrl(result.campaignId) + "#adesione-" + result.id;
}, campaignUrl(req.params.id) + "#nuova-adesione")));

router.post("/promozioni/:id/adesioni/:joinId/:action", asyncHandler((req, res) => withFlash(req, res, async () =>
  campaignUrl(await promotions.registrationAction(req.params.joinId, req.params.action, req.body, actor(req))), campaignUrl(req.params.id))));

router.get("/promozioni/rate/:id/pagamento", asyncHandler(async (req, res) => {
  const installment = await promotions.getPromotionInstallment(req.params.id);
  if (!installment) return res.sendStatus(404);
  const [client, payments] = await Promise.all([
    getFullClientById(installment.clientId), getPaymentsByClientId(installment.clientId, { ordinaryOnly: true }),
  ]);
  const candidates = payments.filter(p => p.amountCents === installment.amountCents && p.date >= installment.joinedOn);
  res.render("promotions/payment", { title: "Pagamento promozione", installment, client, candidates,
    suggestedPaymentId: Number(req.query.paymentId), today: today(), euro, dateLabel, token: crypto.randomUUID() });
}));

router.post("/promozioni/rate/:id/pagamento", asyncHandler(async (req, res) => {
  const installment = await promotions.getPromotionInstallment(req.params.id);
  if (!installment) return res.sendStatus(404);
  const fallback = "/promozioni/rate/" + installment.id + "/pagamento";
  return withFlash(req, res, async () => {
    const method = String(req.body.method || "");
    if (!req.body.paymentId && (!["cash", "card", "transfer", "other"].includes(method) || !/^[a-f0-9-]{36}$/.test(req.body.token || ""))) fail("Verifica metodo e richiesta di pagamento.");
    await promotions.recordPromotionPayment(installment.id, {
      clientId: installment.clientId, amountCents: installment.amountCents, date: String(req.body.date || ""), method,
      instructor: String((await getFullClientById(installment.clientId))?.instructor || "aurora"),
      notes: String(req.body.notes || "").slice(0, 2000), idempotencyToken: "promo:" + req.body.token,
    }, { paymentId: req.body.paymentId, actor: actor(req) });
    return campaignUrl(installment.campaignId) + "#adesione-" + installment.registrationId;
  }, fallback);
}));

router.post("/promozioni/rate/:id/:action", asyncHandler(async (req, res) => {
  const installment = await promotions.getPromotionInstallment(req.params.id);
  if (!installment) return res.sendStatus(404);
  const actions = { "link-ricevuta": promotions.createPromotionReceiptLink, scollega: promotions.unlinkPromotionPayment };
  const action = actions[req.params.action];
  if (!Object.hasOwn(actions, req.params.action)) return res.sendStatus(404);
  return withFlash(req, res, () => action(installment.id, actor(req)).then(() => null),
    campaignUrl(installment.campaignId) + "#adesione-" + installment.registrationId);
}));

module.exports = router;
