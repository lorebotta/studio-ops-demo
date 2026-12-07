// src/priceList.js
// Listino prezzi Studio Demo – fonte unica di verità.
// Ogni voce ha una key stabile (non cambia mai) e un prezzo in centesimi.
// Se i prezzi cambiano, aggiornare SOLO amountCents e/o label.
// I pagamenti già registrati conservano lo snapshot (priceItemLabel + amountCents).

const PRICE_LIST = [
  {
    group: "Lezioni di prova",
    items: [
      { key: "prova_reformer_coppia", label: "Reformer (x persona in coppia)", amountCents: 2500 },
      { key: "prova_privata",         label: "Privata",                        amountCents: 4000 },
      { key: "prova_matwork",          label: "Matwork",                        amountCents: 0    },
    ],
  },
  {
    group: "Abbonamenti mensili",
    items: [
      {
        key: "abb_prepost_1",
        label: "Pre/Post Parto 1 a settimana",
        amountCents: 6000,
        renewalMonths: 1,
        serviceProfile: { group: "prepost", weeklyFrequency: 1 },
      },
      {
        key: "abb_matwork_1",
        label: "Matwork 1 a settimana",
        amountCents: 5000,
        renewalMonths: 1,
        serviceProfile: {
          group: "pilates",
          pilatesSubtype: "matwork",
          weeklyFrequency: 1,
        },
      },
      {
        key: "abb_matwork_2",
        label: "Matwork 2 a settimana",
        amountCents: 7000,
        renewalMonths: 1,
        serviceProfile: {
          group: "pilates",
          pilatesSubtype: "matwork",
          weeklyFrequency: 2,
        },
      },
      {
        key: "abb_reformer_1",
        label: "Reformer 1 a settimana",
        amountCents: 13000,
        renewalMonths: 1,
        serviceProfile: {
          group: "pilates",
          pilatesSubtype: "reformer",
          weeklyFrequency: 1,
        },
      },
      {
        key: "abb_reformer_2",
        label: "Reformer 2 a settimana",
        amountCents: 24000,
        renewalMonths: 1,
        serviceProfile: {
          group: "pilates",
          pilatesSubtype: "reformer",
          weeklyFrequency: 2,
        },
      },
    ],
  },
  {
    group: "Combo",
    items: [
      {
        key: "combo_1m_1r",
        label: "1 Matwork + 1 con Reformer",
        amountCents: 16000,
        renewalMonths: 1,
        serviceSplit: { matworkCents: 4444, reformerCents: 11556 },
        serviceProfile: {
          group: "pilates",
          pilatesSubtype: "both",
          weeklyFrequency: 2,
        },
      },
      {
        key: "combo_2m_1r",
        label: "2 Matwork + 1 con Reformer",
        amountCents: 18000,
        renewalMonths: 1,
        serviceSplit: { matworkCents: 6300, reformerCents: 11700 },
        serviceProfile: {
          group: "pilates",
          pilatesSubtype: "both",
          weeklyFrequency: 3,
        },
      },
      {
        key: "combo_1m_2r",
        label: "1 Matwork + 2 con Reformer",
        amountCents: 27000,
        renewalMonths: 1,
        serviceSplit: { matworkCents: 4655, reformerCents: 22345 },
        serviceProfile: {
          group: "pilates",
          pilatesSubtype: "both",
          weeklyFrequency: 3,
        },
      },
    ],
  },
  {
    group: "A lezione",
    items: [
      { key: "lez_matwork",   label: "1 Lezione Matwork",       amountCents: 1500 },
      { key: "lez_reformer",  label: "1 Lezione con Reformer",  amountCents: 3500 },
    ],
  },
  {
    group: "Private",
    items: [
      { key: "priv_matwork",   label: "Matwork",   amountCents: 3000 },
      { key: "priv_reformer",  label: "Reformer",  amountCents: 5000 },
    ],
  },
];

// Lookup rapido per key
const BY_KEY = {};
for (const group of PRICE_LIST) {
  for (const item of group.items) {
    if (!Number.isFinite(Number(item.renewalMonths))) {
      item.renewalMonths = 0;
    } else {
      item.renewalMonths = Math.max(0, Math.trunc(Number(item.renewalMonths)));
    }
    BY_KEY[item.key] = item;
  }
}

function getPriceList() {
  return PRICE_LIST;
}

function findByKey(key) {
  return BY_KEY[key] || null;
}

function isValidKey(key) {
  return key === "custom" || !!BY_KEY[key];
}

module.exports = { getPriceList, findByKey, isValidKey };
