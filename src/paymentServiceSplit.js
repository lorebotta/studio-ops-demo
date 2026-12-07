const { getPriceList, findByKey } = require("./priceList");

const KNOWN_SERVICES = Object.freeze(["counseling", "matwork", "reformer", "prepost"]);
const KNOWN_SERVICE_SET = new Set(KNOWN_SERVICES);

const SERVICE_GROUPS = Object.freeze({
  COUNSELING: "counseling",
  PILATES: "pilates",
  PREPOST: "prepost",
});

const PILATES_SUBTYPES = Object.freeze({
  MATWORK: "matwork",
  REFORMER: "reformer",
  BOTH: "both",
});

const LEGACY_COMBO_LABEL_HINTS = Object.freeze({
  combo_1m_1r: [
    "1 matwork + 1 reformer",
    "1 matwork 1 reformer",
    "combo 160",
  ],
  combo_2m_1r: [
    "2 matwork + 1 reformer",
    "2 matwork 1 reformer",
    "combo 180",
  ],
  combo_1m_2r: [
    "1 matwork + 2 reformer",
    "1 matwork 2 reformer",
    "combo 270",
  ],
});

function normalizeLabel(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function toSafeCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.round(n));
}

function toSafeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.trunc(n));
}

function normalizeServiceGroup(value) {
  const v = String(value || "")
    .trim()
    .toLowerCase();
  if (v === SERVICE_GROUPS.COUNSELING) return SERVICE_GROUPS.COUNSELING;
  if (v === SERVICE_GROUPS.PREPOST) return SERVICE_GROUPS.PREPOST;
  if (v === SERVICE_GROUPS.PILATES) return SERVICE_GROUPS.PILATES;
  return null;
}

function normalizePilatesSubtype(value) {
  const v = String(value || "")
    .trim()
    .toLowerCase();
  if (v === PILATES_SUBTYPES.MATWORK) return PILATES_SUBTYPES.MATWORK;
  if (v === PILATES_SUBTYPES.REFORMER) return PILATES_SUBTYPES.REFORMER;
  if (v === PILATES_SUBTYPES.BOTH) return PILATES_SUBTYPES.BOTH;
  return null;
}

function sortPaymentsDesc(a, b) {
  const dA = String((a && a.date) || "");
  const dB = String((b && b.date) || "");
  const cmp = dB.localeCompare(dA);
  if (cmp !== 0) return cmp;
  return Number((b && b.id) || 0) - Number((a && a.id) || 0);
}

function buildComboRegistry() {
  const byKey = {};
  const hintsByKey = {};
  const list = getPriceList();

  for (const group of list) {
    const items = Array.isArray(group && group.items) ? group.items : [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const split = item.serviceSplit;
      if (!split || typeof split !== "object") continue;

      const key = String(item.key || "").trim();
      if (!key) continue;

      const matworkCents = toSafeCents(split.matworkCents);
      const reformerCents = toSafeCents(split.reformerCents);
      const totalFromSplit = matworkCents + reformerCents;
      if (totalFromSplit <= 0) continue;

      byKey[key] = {
        key,
        amountCents: toSafeCents(item.amountCents || totalFromSplit),
        matworkCents,
        reformerCents,
      };

      const hints = new Set();
      const itemLabelHint = normalizeLabel(item.label);
      if (itemLabelHint) hints.add(itemLabelHint);

      const customHints = LEGACY_COMBO_LABEL_HINTS[key] || [];
      for (const h of customHints) {
        const normalized = normalizeLabel(h);
        if (normalized) hints.add(normalized);
      }

      hintsByKey[key] = hints;
    }
  }

  return { byKey, hintsByKey };
}

const COMBO_REGISTRY = buildComboRegistry();

function getComboRuleByKey(key) {
  const cleanKey = String(key || "").trim();
  return COMBO_REGISTRY.byKey[cleanKey] || null;
}

function sortResidualTargets(parts) {
  return parts
    .slice()
    .sort((a, b) => {
      if (b.weight !== a.weight) return b.weight - a.weight;
      return String(a.service).localeCompare(String(b.service));
    });
}

function splitAmountByWeights(totalCents, weightedServices) {
  const total = toSafeCents(totalCents);
  const valid = (Array.isArray(weightedServices) ? weightedServices : [])
    .map((entry) => ({
      service: String(entry && entry.service ? entry.service : "").trim(),
      weight: toSafeCents(entry && entry.weight),
    }))
    .filter((entry) => entry.service && entry.weight > 0);

  if (!valid.length) return [];

  const totalWeight = valid.reduce((sum, entry) => sum + entry.weight, 0);
  if (totalWeight <= 0) {
    return valid.map((entry, idx) => ({
      service: entry.service,
      amountCents: idx === 0 ? total : 0,
    }));
  }

  const split = valid.map((entry) => ({
    service: entry.service,
    weight: entry.weight,
    amountCents: Math.floor((total * entry.weight) / totalWeight),
  }));

  let allocated = split.reduce((sum, entry) => sum + entry.amountCents, 0);
  let residual = total - allocated;

  if (residual > 0) {
    const orderedTargets = sortResidualTargets(split);
    let idx = 0;
    while (residual > 0) {
      const target = orderedTargets[idx % orderedTargets.length];
      target.amountCents += 1;
      residual -= 1;
      idx += 1;
    }
    allocated = split.reduce((sum, entry) => sum + entry.amountCents, 0);
  }

  if (allocated !== total && split.length) {
    split[0].amountCents += total - allocated;
  }

  return split.map((entry) => ({
    service: entry.service,
    amountCents: toSafeCents(entry.amountCents),
  }));
}

function resolveComboKeyFromPayment(payment) {
  const priceItemKey = String(
    payment && payment.priceItemKey ? payment.priceItemKey : "",
  ).trim();
  if (getComboRuleByKey(priceItemKey)) return priceItemKey;
  if (priceItemKey && priceItemKey !== "custom") return null;

  const normalizedLabel = normalizeLabel(
    payment && payment.priceItemLabel ? payment.priceItemLabel : "",
  );
  if (!normalizedLabel) return null;

  const matches = [];
  for (const [key, hints] of Object.entries(COMBO_REGISTRY.hintsByKey)) {
    const hasMatch = Array.from(hints).some(
      (hint) => !!hint && normalizedLabel.includes(hint),
    );
    if (hasMatch) matches.push(key);
  }

  if (matches.length === 1) return matches[0];
  if (!matches.length) return null;

  const amountCents = toSafeCents(payment && payment.amountCents);
  const matchByAmount = matches.find((key) => {
    const rule = getComboRuleByKey(key);
    return rule && rule.amountCents === amountCents;
  });
  return matchByAmount || null;
}

function splitComboPayment(payment, comboKey) {
  const rule = getComboRuleByKey(comboKey);
  if (!rule) return null;

  const totalCents = toSafeCents(payment && payment.amountCents);

  if (totalCents === rule.amountCents) {
    return [
      { service: "matwork", amountCents: rule.matworkCents },
      { service: "reformer", amountCents: rule.reformerCents },
    ];
  }

  return splitAmountByWeights(totalCents, [
    { service: "matwork", weight: rule.matworkCents },
    { service: "reformer", weight: rule.reformerCents },
  ]);
}

function getPaymentServiceBreakdown(payment) {
  if (payment?.promotionBreakdown) return JSON.parse(payment.promotionBreakdown);
  const comboKey = resolveComboKeyFromPayment(payment);
  if (comboKey) {
    return splitComboPayment(payment, comboKey) || [];
  }

  const service = String(payment && payment.service ? payment.service : "").trim();
  if (!KNOWN_SERVICE_SET.has(service)) return [];

  return [{ service, amountCents: toSafeCents(payment && payment.amountCents) }];
}

function normalizeServiceProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const group = normalizeServiceGroup(raw.group);
  if (!group) return null;

  if (group === SERVICE_GROUPS.COUNSELING || group === SERVICE_GROUPS.PREPOST) {
    return {
      group,
      pilatesSubtype: null,
      weeklyFrequency: toSafeInt(raw.weeklyFrequency),
    };
  }

  const pilatesSubtype = normalizePilatesSubtype(raw.pilatesSubtype);
  if (!pilatesSubtype) return null;

  return {
    group,
    pilatesSubtype,
    weeklyFrequency: toSafeInt(raw.weeklyFrequency),
  };
}

function getPriceItemServiceProfile(payment) {
  const key = String(
    payment && payment.priceItemKey ? payment.priceItemKey : "",
  ).trim();
  if (!key || key === "custom") return null;

  const priceItem = findByKey(key);
  if (!priceItem) return null;

  return normalizeServiceProfile(priceItem.serviceProfile);
}

function getPaymentServiceProfile(payment) {
  const fromPriceList = getPriceItemServiceProfile(payment);
  if (fromPriceList) return fromPriceList;

  const comboKey = resolveComboKeyFromPayment(payment);
  if (comboKey) {
    return {
      group: SERVICE_GROUPS.PILATES,
      pilatesSubtype: PILATES_SUBTYPES.BOTH,
      weeklyFrequency: null,
    };
  }

  const fallbackService = String(
    payment && payment.service ? payment.service : "",
  ).trim();
  if (fallbackService === "prepost") return { group: SERVICE_GROUPS.PREPOST, pilatesSubtype: null, weeklyFrequency: 1 };
  if (fallbackService === "counseling") {
    return {
      group: SERVICE_GROUPS.COUNSELING,
      pilatesSubtype: null,
      weeklyFrequency: null,
    };
  }
  if (fallbackService === "matwork") {
    return {
      group: SERVICE_GROUPS.PILATES,
      pilatesSubtype: PILATES_SUBTYPES.MATWORK,
      weeklyFrequency: null,
    };
  }
  if (fallbackService === "reformer") {
    return {
      group: SERVICE_GROUPS.PILATES,
      pilatesSubtype: PILATES_SUBTYPES.REFORMER,
      weeklyFrequency: null,
    };
  }
  return null;
}

function formatWeeklyFrequency(value) {
  const n = toSafeInt(value);
  if (n == null || n <= 0) return "—";
  if (n === 1) return "1 volta a settimana";
  return `${n} volte a settimana`;
}

function buildFallbackProfileFromClient(client) {
  const service = String((client && client.service) || "").trim();
  if (service === "prepost") return { group: SERVICE_GROUPS.PREPOST, pilatesSubtype: null, weeklyFrequency: toSafeInt(client && client.weeklyFrequency) || 1, payment: null, isFromPayments: false };
  if (service === "counseling") {
    return {
      group: SERVICE_GROUPS.COUNSELING,
      pilatesSubtype: null,
      weeklyFrequency: 0,
      payment: null,
      isFromPayments: false,
    };
  }
  if (service === "matwork") {
    return {
      group: SERVICE_GROUPS.PILATES,
      pilatesSubtype: PILATES_SUBTYPES.MATWORK,
      weeklyFrequency: toSafeInt(client && client.weeklyFrequency),
      payment: null,
      isFromPayments: false,
    };
  }
  if (service === "reformer") {
    return {
      group: SERVICE_GROUPS.PILATES,
      pilatesSubtype: PILATES_SUBTYPES.REFORMER,
      weeklyFrequency: toSafeInt(client && client.weeklyFrequency),
      payment: null,
      isFromPayments: false,
    };
  }
  return {
    group: null,
    pilatesSubtype: null,
    weeklyFrequency: toSafeInt(client && client.weeklyFrequency),
    payment: null,
    isFromPayments: false,
  };
}

function summaryTexts(group, pilatesSubtype, weeklyFrequency) {
  const counselingActive = group === SERVICE_GROUPS.COUNSELING;
  const pilatesActive = group === SERVICE_GROUPS.PILATES;

  let serviceText = group === SERVICE_GROUPS.PREPOST ? "Pre/Post Parto" : "—";
  if (group === SERVICE_GROUPS.COUNSELING) {
    serviceText = "Counseling";
  } else if (group === SERVICE_GROUPS.PILATES) {
    if (pilatesSubtype === PILATES_SUBTYPES.MATWORK) {
      serviceText = "Pilates (Matwork)";
    } else if (pilatesSubtype === PILATES_SUBTYPES.REFORMER) {
      serviceText = "Pilates (Reformer)";
    } else if (pilatesSubtype === PILATES_SUBTYPES.BOTH) {
      serviceText = "Pilates (Combo)";
    } else {
      serviceText = "Pilates";
    }
  }

  const pilatesSubtypeText =
    pilatesSubtype === PILATES_SUBTYPES.MATWORK
      ? "Matwork"
      : pilatesSubtype === PILATES_SUBTYPES.REFORMER
        ? "Reformer"
        : pilatesSubtype === PILATES_SUBTYPES.BOTH
          ? "Combo"
          : "—";

  return {
    counselingActive,
    pilatesActive,
    serviceText,
    pilatesSubtypeText,
    weeklyFrequencyText: formatWeeklyFrequency(weeklyFrequency),
  };
}

function deriveClientServiceSummary(payments, client) {
  const orderedPayments = (Array.isArray(payments) ? payments : [])
    .slice()
    .sort(sortPaymentsDesc);

  let selected = null;
  for (const payment of orderedPayments) {
    const profile = getPaymentServiceProfile(payment);
    if (!profile || !profile.group) continue;
    selected = { profile, payment };
    break;
  }

  if (!selected) {
    const fallback = buildFallbackProfileFromClient(client);
    const text = summaryTexts(
      fallback.group,
      fallback.pilatesSubtype,
      fallback.weeklyFrequency,
    );
    return {
      ...fallback,
      serviceForClient:
        fallback.group === SERVICE_GROUPS.PREPOST
          ? "prepost"
          : fallback.group === SERVICE_GROUPS.COUNSELING
          ? "counseling"
          : fallback.pilatesSubtype === PILATES_SUBTYPES.REFORMER
            ? "reformer"
            : fallback.pilatesSubtype === PILATES_SUBTYPES.MATWORK
              ? "matwork"
              : null,
      sourcePaymentId: null,
      sourcePaymentDate: null,
      ...text,
    };
  }

  const group = selected.profile.group;
  const pilatesSubtype = selected.profile.pilatesSubtype;
  const weeklyFrequency =
    group === SERVICE_GROUPS.COUNSELING
      ? 0
      : toSafeInt(selected.profile.weeklyFrequency);

  let serviceForClient = null;
  if (group === SERVICE_GROUPS.PREPOST) {
    serviceForClient = "prepost";
  } else if (group === SERVICE_GROUPS.COUNSELING) {
    serviceForClient = "counseling";
  } else if (group === SERVICE_GROUPS.PILATES) {
    if (pilatesSubtype === PILATES_SUBTYPES.MATWORK) {
      serviceForClient = "matwork";
    } else if (pilatesSubtype === PILATES_SUBTYPES.REFORMER) {
      serviceForClient = "reformer";
    } else if (pilatesSubtype === PILATES_SUBTYPES.BOTH) {
      const currentService = String((client && client.service) || "").trim();
      serviceForClient = ["matwork", "reformer"].includes(currentService)
        ? currentService
        : "matwork";
    }
  }

  const text = summaryTexts(group, pilatesSubtype, weeklyFrequency);
  return {
    group,
    pilatesSubtype,
    weeklyFrequency,
    payment: selected.payment,
    isFromPayments: true,
    serviceForClient,
    sourcePaymentId: Number(selected.payment && selected.payment.id) || null,
    sourcePaymentDate: String((selected.payment && selected.payment.date) || ""),
    ...text,
  };
}

function sumPaymentsByService(payments) {
  const totals = { counseling: 0, matwork: 0, reformer: 0, prepost: 0 };

  for (const payment of Array.isArray(payments) ? payments : []) {
    const split = getPaymentServiceBreakdown(payment);
    for (const part of split) {
      if (!Object.prototype.hasOwnProperty.call(totals, part.service)) continue;
      totals[part.service] += toSafeCents(part.amountCents);
    }
  }

  return totals;
}

function addServiceBreakdownToPayments(payments) {
  return (Array.isArray(payments) ? payments : []).map((payment) => ({
    ...payment,
    serviceBreakdown: getPaymentServiceBreakdown(payment),
  }));
}

module.exports = {
  KNOWN_SERVICES,
  SERVICE_GROUPS,
  PILATES_SUBTYPES,
  getComboRuleByKey,
  splitAmountByWeights,
  getPaymentServiceBreakdown,
  getPaymentServiceProfile,
  deriveClientServiceSummary,
  formatWeeklyFrequency,
  sumPaymentsByService,
  addServiceBreakdownToPayments,
};
