function normalizePersonName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameTokens(value) {
  return normalizePersonName(value)
    .split(" ")
    .filter((token) => token.length >= 2);
}

function tokenSignature(value) {
  return nameTokens(value).sort().join(" ");
}

function levenshtein(a, b) {
  const source = String(a || "");
  const target = String(b || "");
  if (source === target) return 0;
  if (!source) return target.length;
  if (!target) return source.length;

  const previous = Array.from({ length: target.length + 1 }, (_, i) => i);
  const current = Array(target.length + 1).fill(0);
  for (let i = 1; i <= source.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= target.length; j += 1) {
      const cost = source[i - 1] === target[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + cost,
      );
    }
    for (let j = 0; j <= target.length; j += 1) previous[j] = current[j];
  }
  return previous[target.length];
}

function tokenSimilarity(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (
    left.length >= 4 &&
    right.length >= 4 &&
    (left.startsWith(right) || right.startsWith(left))
  ) {
    return 0.88;
  }
  const maxLength = Math.max(left.length, right.length);
  return Math.max(0, 1 - levenshtein(left, right) / maxLength);
}

function scorePersonName(query, clientName) {
  const normalizedQuery = normalizePersonName(query);
  const normalizedClient = normalizePersonName(clientName);
  if (!normalizedQuery || !normalizedClient) return 0;
  if (normalizedQuery === normalizedClient) return 1;

  const querySignature = tokenSignature(normalizedQuery);
  const clientSignature = tokenSignature(normalizedClient);
  if (querySignature && querySignature === clientSignature) return 0.995;

  if (
    normalizedClient.includes(normalizedQuery) ||
    normalizedQuery.includes(normalizedClient)
  ) {
    return Math.min(normalizedQuery.length, normalizedClient.length) >= 5
      ? 0.94
      : 0.72;
  }

  const queryTokens = nameTokens(normalizedQuery);
  const clientTokens = nameTokens(normalizedClient);
  if (!queryTokens.length || !clientTokens.length) return 0;

  let queryTotal = 0;
  for (const queryToken of queryTokens) {
    let best = 0;
    for (const clientToken of clientTokens) {
      best = Math.max(best, tokenSimilarity(queryToken, clientToken));
    }
    queryTotal += best;
  }

  let clientTotal = 0;
  for (const clientToken of clientTokens) {
    let best = 0;
    for (const queryToken of queryTokens) {
      best = Math.max(best, tokenSimilarity(clientToken, queryToken));
    }
    clientTotal += best;
  }

  const queryAverage = queryTotal / queryTokens.length;
  const clientAverage = clientTotal / clientTokens.length;
  const balanced = queryAverage * 0.55 + clientAverage * 0.45;
  return Math.max(0, Math.min(0.98, balanced));
}

function rankClientNameCandidates(query, clients, { limit = 5 } = {}) {
  const normalizedQuery = normalizePersonName(query);
  if (!normalizedQuery) return [];

  const ranked = [];
  for (const client of Array.isArray(clients) ? clients : []) {
    if (!client || !client.id || !client.fullName) continue;
    const score = scorePersonName(normalizedQuery, client.fullName);
    if (score < 0.35) continue;
    ranked.push({
      id: Number(client.id),
      fullName: String(client.fullName || "").trim(),
      phone: String(client.phone || ""),
      email: String(client.email || ""),
      status: String(client.status || ""),
      score: Number(score.toFixed(3)),
      exactTokenMatch:
        tokenSignature(normalizedQuery) === tokenSignature(client.fullName),
    });
  }

  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.fullName.localeCompare(b.fullName, "it", { sensitivity: "base" }),
  );
  return ranked.slice(0, Math.max(1, Math.min(20, Number(limit) || 5)));
}

function matchClientFromDocumentName({
  detectedName,
  declaredName,
  nameNotOnDocument,
  payerNameConfidence,
  clients,
} = {}) {
  const declaredMissing = nameNotOnDocument === true;
  const documentName = String(detectedName || "").trim();
  const customerName = String(declaredName || "").trim();
  const query = declaredMissing ? customerName : documentName;
  const candidates = rankClientNameCandidates(query, clients, { limit: 5 });
  const best = candidates[0] || null;
  const second = candidates[1] || null;
  const modelConfidence = Number.isFinite(Number(payerNameConfidence))
    ? Math.max(0, Math.min(1, Number(payerNameConfidence)))
    : 0;

  if (declaredMissing) {
    return {
      status: best ? "manual_confirmation_required" : "client_not_found",
      source: "customer_declared_name",
      query,
      detectedName: documentName,
      declaredName: customerName,
      confidence: best ? Number(best.score || 0) : 0,
      modelConfidence,
      autoMatch: false,
      matchedClient: null,
      suggestedClient: best,
      candidates,
      reason: best
        ? "Il nome e' stato inserito dal cliente e deve essere confermato dallo studio."
        : "Il nome inserito dal cliente non corrisponde in modo affidabile all'anagrafica.",
    };
  }

  if (!documentName) {
    return {
      status: "payer_name_missing",
      source: "document_ai",
      query: "",
      detectedName: "",
      declaredName: customerName,
      confidence: 0,
      modelConfidence,
      autoMatch: false,
      matchedClient: null,
      suggestedClient: null,
      candidates: [],
      reason:
        "L'IA non ha trovato un nome leggibile nel documento. Serve l'associazione manuale.",
    };
  }

  if (!best) {
    return {
      status: "client_not_found",
      source: "document_ai",
      query: documentName,
      detectedName: documentName,
      declaredName: customerName,
      confidence: 0,
      modelConfidence,
      autoMatch: false,
      matchedClient: null,
      suggestedClient: null,
      candidates: [],
      reason:
        "Il nome letto nel documento non corrisponde in modo affidabile a un cliente.",
    };
  }

  const sameBestScore =
    second && Math.abs(Number(best.score || 0) - Number(second.score || 0)) < 0.015;
  const scoreGap = second
    ? Number(best.score || 0) - Number(second.score || 0)
    : 1;
  const strongNameMatch =
    best.exactTokenMatch === true ||
    (Number(best.score || 0) >= 0.96 && scoreGap >= 0.08);
  const confidenceEnough = modelConfidence >= 0.78;
  const autoMatch = strongNameMatch && confidenceEnough && !sameBestScore;

  return {
    status: autoMatch ? "auto_matched" : "ambiguous_or_low_confidence",
    source: "document_ai",
    query: documentName,
    detectedName: documentName,
    declaredName: customerName,
    confidence: Number(best.score || 0),
    modelConfidence,
    autoMatch,
    matchedClient: autoMatch ? best : null,
    suggestedClient: best,
    candidates,
    reason: autoMatch
      ? "Nome letto nel documento e associato automaticamente con confidenza alta."
      : sameBestScore
        ? "Piu clienti hanno una corrispondenza simile: serve conferma manuale."
        : !confidenceEnough
          ? "Il nome letto dall'IA ha confidenza insufficiente: serve conferma manuale."
          : "La corrispondenza del nome non e' abbastanza netta: serve conferma manuale.",
  };
}

module.exports = {
  normalizePersonName,
  scorePersonName,
  rankClientNameCandidates,
  matchClientFromDocumentName,
};
