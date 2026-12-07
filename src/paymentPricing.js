const { findByKey } = require("./priceList");

function mapServiceToMonthlyPriceKey(client) {
  const service = String(client && client.service ? client.service : "");
  const freq = Number(client && client.weeklyFrequency != null ? client.weeklyFrequency : 0);

  if (service === "prepost") return "abb_prepost_1";
  if (service === "matwork" && freq <= 1) return "abb_matwork_1";
  if (service === "matwork" && freq >= 2) return "abb_matwork_2";
  if (service === "reformer" && freq <= 1) return "abb_reformer_1";
  if (service === "reformer" && freq >= 2) return "abb_reformer_2";
  return null;
}

function resolveExpectedPriceItem(client, payments) {
  const history = Array.isArray(payments) ? payments : [];
  for (const p of history) {
    const key = String(p && p.priceItemKey ? p.priceItemKey : "").trim();
    if (!key || key === "custom") continue;
    const item = findByKey(key);
    if (item) {
      return {
        key,
        label: String(item.label || p.priceItemLabel || "Quota mensile"),
        amountCents: Number(item.amountCents || 0),
        source: "latest_payment",
      };
    }
  }

  const inferredKey = mapServiceToMonthlyPriceKey(client);
  if (inferredKey) {
    const item = findByKey(inferredKey);
    if (item) {
      return {
        key: inferredKey,
        label: String(item.label || "Quota mensile"),
        amountCents: Number(item.amountCents || 0),
        source: "client_profile",
      };
    }
  }

  return null;
}

module.exports = { resolveExpectedPriceItem };
