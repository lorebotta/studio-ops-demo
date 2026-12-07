const { getPriceList, findByKey } = require('./priceList');

function priceItemService(item, fallback = 'matwork') {
  if (item?.serviceProfile?.group === 'prepost') return 'prepost';
  const subtype = item?.serviceProfile?.pilatesSubtype;
  if (subtype === 'both') return ['matwork', 'reformer'].includes(fallback) ? fallback : 'matwork';
  if (subtype === 'matwork' || subtype === 'reformer') return subtype;
  if (item?.key.includes('reformer')) return 'reformer';
  if (item?.key.includes('matwork')) return 'matwork';
  return fallback;
}

// Resolve against the current list without changing the amount actually paid.
// A chosen tariff is a snapshot on the payment, not a description of its source.
function resolveAssistedPaymentPricing({ amountCents, client, choice = 'auto' }) {
  const fallback = { key: 'custom', label: 'Importo personalizzato', amountCents, service: client?.service || 'matwork', choice };
  if (choice === 'custom') return { ...fallback, source: 'manual' };
  if (choice !== 'auto') {
    const item = findByKey(choice);
    if (!item) return { ...fallback, error: 'Voce listino non valida.' };
    if (Number(item.amountCents) !== Number(amountCents)) return { ...fallback, error: 'L’importo non corrisponde alla voce listino. Scegli il riconoscimento automatico o un importo personalizzato.' };
    return { key: item.key, label: item.label, amountCents, service: priceItemService(item, fallback.service), choice, source: 'manual' };
  }
  const candidates = getPriceList().flatMap(group => group.items).filter(item => Number(item.amountCents) === Number(amountCents) && Number(amountCents) > 0);
  // Counseling has no tariff in this Pilates list; matching by amount alone
  // would change the service and the client's profile incorrectly.
  if (!candidates.length || client?.service === 'counseling') return { ...fallback, source: 'unmatched' };
  let selected = candidates.length === 1 ? candidates[0] : null;
  if (!selected && client?.service) {
    const sameService = candidates.filter(item => priceItemService(item, '') === client.service);
    if (sameService.length === 1) selected = sameService[0];
    else if (client.planKind === 'monthly') {
      const monthly = sameService.filter(item => item.renewalMonths > 0);
      if (monthly.length === 1) selected = monthly[0];
    }
  }
  if (!selected) return { ...fallback, source: 'ambiguous', error: 'Più voci di listino hanno questo prezzo. Scegli la voce corretta oppure Importo personalizzato.' };
  return { key: selected.key, label: selected.label, amountCents, service: priceItemService(selected, fallback.service), choice: 'auto', source: 'matched' };
}

module.exports = { resolveAssistedPaymentPricing };
