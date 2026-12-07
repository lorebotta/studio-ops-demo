const dayjs = require("dayjs");

const MONTH_NAME_MAP = {
  gennaio: 1,
  febbrario: 2,
  febbraio: 2,
  marzo: 3,
  aprile: 4,
  maggio: 5,
  giugno: 6,
  luglio: 7,
  agosto: 8,
  settembre: 9,
  ottobre: 10,
  novembre: 11,
  dicembre: 12,
  gen: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  mag: 5,
  giu: 6,
  lug: 7,
  ago: 8,
  set: 9,
  ott: 10,
  nov: 11,
  dic: 12,
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
  jan: 1,
  apri: 4,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  dec: 12,
};

const FEE_KEYWORD_RX =
  /(commission(?:e|i)?|spes[aei]?|costo|costi|fee|oneri?|impost[ae]|bollo|charges?)/i;
const TOTAL_KEYWORD_RX =
  /(totale(?:\s+(?:operazione|addebito|disposto|da\s+addebitare|addebitato|bonifico))?|importo\s+totale|addebito\s+totale|importo\s+da\s+addebitare|importo\s+complessivo|total(?:\s+amount)?)/i;
const TRANSFER_AMOUNT_KEYWORD_RX =
  /(importo\s+bonifico|importo\s+accreditat|importo\s+trasferit|importo\s+inviat|importo\s+destinat|importo\s+pagat|bonifico|accredito|pagament|transfer\s+amount|amount)/i;

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  if (n <= 0) return 0;
  if (n >= 0.99) return 0.99;
  return n;
}

function normalizeSpaces(text) {
  return String(text || "")
    .replace(/[\u00A0\u202F\t\r\f\v]+/g, " ")
    .replace(/[ ]{2,}/g, " ")
    .trim();
}

function looksLikeYearOnly(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1900 && n <= 2100;
}

function parseAmountToken(raw) {
  const source = String(raw || "").trim();
  if (!source) return null;

  const cleaned = source
    .replace(/(eur|euro|€)/gi, "")
    .replace(/\s+/g, "")
    .replace(/[’']/g, "'")
    .trim();
  if (!cleaned) return null;

  const hasComma = cleaned.includes(",");
  const hasDot = cleaned.includes(".");
  const hasApos = cleaned.includes("'");

  let normalized = cleaned;
  if (hasComma && hasDot) {
    const lastComma = cleaned.lastIndexOf(",");
    const lastDot = cleaned.lastIndexOf(".");
    if (lastComma > lastDot) {
      normalized = cleaned.replace(/[.'\s]/g, "").replace(",", ".");
    } else {
      normalized = cleaned.replace(/[,'\s]/g, "");
    }
  } else if (hasComma) {
    normalized = cleaned.replace(/[.'\s]/g, "").replace(",", ".");
  } else if (hasDot) {
    const dotCount = (cleaned.match(/\./g) || []).length;
    if (dotCount > 1) {
      const idx = cleaned.lastIndexOf(".");
      normalized = `${cleaned.slice(0, idx).replace(/[.'\s]/g, "")}.${cleaned
        .slice(idx + 1)
        .replace(/[.'\s]/g, "")}`;
    } else {
      normalized = cleaned.replace(/[,'\s]/g, "");
    }
  } else if (hasApos) {
    normalized = cleaned.replace(/[']+/g, "");
  }

  normalized = normalized.replace(/[^0-9.\-]/g, "");
  if (!normalized || normalized === "." || normalized === "-") return null;

  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const cents = Math.round(amount * 100);
  if (!Number.isFinite(cents) || cents <= 0) return null;
  if (cents > 50000000) return null; // 500k EUR hard guard

  return cents;
}

function keywordScore(text, index) {
  const start = Math.max(0, Number(index || 0) - 64);
  const before = String(text || "").slice(start, Number(index || 0)).toLowerCase();
  let score = 0;
  if (/(importo|totale|accredito|pagato|pagamento)/.test(before)) {
    score += 0.24;
  }
  if (/\bbonifico\b/.test(before)) {
    score += 0.16;
  }
  if (/(commission|spes|costo|fee|impost|bollo)/.test(before)) {
    score -= 0.24;
  }
  if (/(saldo|disponibil|residuo|giacenza)/.test(before)) {
    score -= 0.16;
  }
  if (/(cro|trn|iban|riferiment|operazione n|numero)/.test(before)) {
    score -= 0.08;
  }
  if (/(eur|euro|€)/.test(before)) {
    score += 0.14;
  }
  return score;
}

function classifyAmountContext({ beforeContext, afterContext, lineContext }) {
  const before = String(beforeContext || "").toLowerCase();
  const after = String(afterContext || "").toLowerCase();
  const line = String(lineContext || "").toLowerCase();

  const hasTotalBefore = TOTAL_KEYWORD_RX.test(before);
  const hasTransferBefore = TRANSFER_AMOUNT_KEYWORD_RX.test(before);
  const hasFeeBefore = FEE_KEYWORD_RX.test(before);
  const hasFeeAfter = FEE_KEYWORD_RX.test(after);

  const isFeeLike =
    hasFeeBefore ||
    (!hasTotalBefore &&
      !hasTransferBefore &&
      hasFeeAfter &&
      !/(saldo|disponibil|residuo|giacenza)/.test(line));
  const isTotalLike = !isFeeLike && (hasTotalBefore || TOTAL_KEYWORD_RX.test(line));
  const isTransferLike =
    !isFeeLike && (hasTransferBefore || TRANSFER_AMOUNT_KEYWORD_RX.test(line));
  return {
    context: `${before} ${after}`.trim(),
    isFeeLike,
    isTotalLike,
    isTransferLike,
  };
}

function extractAmountCandidates(text) {
  const input = normalizeSpaces(text);
  if (!input) return [];

  const rx = /(?:€|eur|euro)?\s*([0-9]{1,3}(?:[ .'’,][0-9]{3})+(?:[.,][0-9]{2})?|[0-9]{1,6}(?:[.,][0-9]{2})?)/gi;
  const out = [];
  let m;
  while ((m = rx.exec(input))) {
    const rawToken = String(m[1] || "").trim();
    if (!rawToken) continue;

    const integerToken = /^[0-9]{1,6}$/.test(rawToken);
    if (integerToken) {
      if (rawToken.length <= 2) continue;
      if (looksLikeYearOnly(rawToken)) continue;
    }

    const cents = parseAmountToken(rawToken);
    if (!Number.isFinite(cents) || cents <= 0) continue;
    if (looksLikeYearOnly(rawToken) && !/[.,]/.test(rawToken)) continue;

    const beforeStart = Math.max(0, m.index - 36);
    const before = input.slice(beforeStart, m.index).toLowerCase();
    const after = input
      .slice(rx.lastIndex, Math.min(input.length, rx.lastIndex + 32))
      .toLowerCase();
    const lineStart = input.lastIndexOf("\n", m.index);
    const nextNewline = input.indexOf("\n", rx.lastIndex);
    const lineEnd = nextNewline >= 0 ? nextNewline : input.length;
    const lineContext = input
      .slice(lineStart >= 0 ? lineStart + 1 : 0, lineEnd)
      .toLowerCase();
    const contextInfo = classifyAmountContext({
      beforeContext: before,
      afterContext: after,
      lineContext,
    });

    // Evita di trattare "dd.mm" come importo quando fa parte di una data completa.
    if (
      /^\d{1,2}[.,]\d{1,2}$/.test(rawToken) &&
      /^\s*[./-](?:19|20)\d{2}\b/.test(after)
    ) {
      continue;
    }

    let confidence = 0.38;
    confidence += keywordScore(input, m.index);
    if (
      /[€]/.test(m[0]) ||
      /\beur\b|\beuro\b/i.test(m[0]) ||
      /^\s*(?:eur|euro|€)\b/i.test(after)
    ) {
      confidence += 0.2;
    }
    if (/[.,][0-9]{2}$/.test(rawToken)) confidence += 0.14;
    if (integerToken) {
      if (
        contextInfo.isTransferLike ||
        contextInfo.isTotalLike ||
        /(importo|totale|bonifico|accredito|pagament|eur|euro|€)/.test(lineContext)
      ) {
        confidence += 0.08;
      } else {
        // Evita interi "rumorosi" (codici, progressivi, parti di date).
        continue;
      }
    }
    if (contextInfo.isFeeLike) confidence -= 0.2;
    if (contextInfo.isTransferLike) confidence += 0.1;
    if (contextInfo.isTotalLike) confidence += 0.05;
    if (/(saldo|disponibil|residuo|giacenza)/.test(lineContext)) confidence -= 0.16;
    if (cents >= 1000 && cents <= 3000000) confidence += 0.08;

    out.push({
      raw: rawToken,
      valueCents: cents,
      confidence: clamp01(confidence),
      index: m.index,
      isFeeLike: contextInfo.isFeeLike,
      isTotalLike: contextInfo.isTotalLike,
      isTransferLike: contextInfo.isTransferLike,
    });
  }

  out.sort((a, b) => b.confidence - a.confidence || a.index - b.index);
  return out;
}

function chooseBestAmountCandidate(amountCandidates) {
  const sorted = Array.isArray(amountCandidates) ? [...amountCandidates] : [];
  if (!sorted.length) return { amount: null, amountSource: "none" };

  sorted.sort((a, b) => b.confidence - a.confidence || a.index - b.index);
  const nonFee = sorted.filter((c) => !c.isFeeLike);
  const transferCandidates = nonFee.filter((c) => c.isTransferLike && !c.isTotalLike);
  const totalCandidates = nonFee.filter((c) => c.isTotalLike);
  const feeCandidates = sorted.filter((c) => c.isFeeLike);
  const bestTransfer = transferCandidates.length ? transferCandidates[0] : null;

  let bestNet = null;
  if (totalCandidates.length && feeCandidates.length) {
    for (const total of totalCandidates.slice(0, 6)) {
      for (const fee of feeCandidates.slice(0, 10)) {
        const totalCents = Number(total.valueCents || 0);
        const feeCents = Number(fee.valueCents || 0);
        if (!Number.isFinite(totalCents) || !Number.isFinite(feeCents)) continue;
        if (feeCents <= 0 || totalCents <= feeCents) continue;
        if (feeCents > Math.min(50000, Math.round(totalCents * 0.35))) continue;

        const netCents = totalCents - feeCents;
        const distance = Math.abs(Number(total.index || 0) - Number(fee.index || 0));
        const directNet = nonFee.find(
          (candidate) =>
            !candidate.isTotalLike &&
            Number(candidate.valueCents || 0) === Number(netCents),
        );

        let score =
          Number(total.confidence || 0) * 0.62 + Number(fee.confidence || 0) * 0.44;
        if (distance <= 80) score += 0.12;
        else if (distance <= 160) score += 0.08;
        else if (distance <= 260) score += 0.04;
        if (directNet) score += 0.18;
        if (bestTransfer && Number(bestTransfer.valueCents || 0) === totalCents) {
          score -= 0.18;
        }
        if (bestTransfer && Number(bestTransfer.valueCents || 0) === netCents) {
          score += 0.1;
        }

        if (!bestNet || score > bestNet.score) {
          const inferredConfidence = clamp01(
            (Number(total.confidence || 0) + Number(fee.confidence || 0)) / 2 +
              0.1 +
              (directNet ? 0.12 : 0),
          );
          bestNet = {
            score,
            candidate: {
              raw: directNet ? directNet.raw : `${total.raw} - ${fee.raw}`,
              valueCents: netCents,
              confidence: inferredConfidence,
              index: Math.min(Number(total.index || 0), Number(fee.index || 0)),
              isFeeLike: false,
              isTotalLike: false,
              isTransferLike: true,
              source: directNet ? "total_minus_fee_confirmed" : "total_minus_fee",
              totalCents,
              feeCents,
            },
          };
        }
      }
    }
  }

  if (bestTransfer) {
    if (
      bestNet &&
      Number(bestNet.candidate.valueCents || 0) === Number(bestTransfer.valueCents || 0)
    ) {
      return {
        amount: {
          ...bestTransfer,
          confidence: clamp01(
            Math.max(
              Number(bestTransfer.confidence || 0),
              Number(bestNet.candidate.confidence || 0),
            ),
          ),
          source: "transfer_keyword_confirmed_by_fee_breakdown",
          totalCents: bestNet.candidate.totalCents,
          feeCents: bestNet.candidate.feeCents,
        },
        amountSource: "transfer_keyword_confirmed_by_fee_breakdown",
      };
    }
    return {
      amount: { ...bestTransfer, source: "transfer_keyword" },
      amountSource: "transfer_keyword",
    };
  }

  if (bestNet && Number(bestNet.score) >= 0.66) {
    return {
      amount: bestNet.candidate,
      amountSource: String(bestNet.candidate.source || "total_minus_fee"),
    };
  }

  const bestNonFee = nonFee.length ? nonFee[0] : null;
  if (bestNonFee) {
    const source = bestNonFee.isTotalLike ? "total_amount" : "best_non_fee";
    return {
      amount: { ...bestNonFee, source },
      amountSource: source,
    };
  }

  return {
    amount: { ...sorted[0], source: "fee_only_fallback" },
    amountSource: "fee_only_fallback",
  };
}

function toIsoDateParts(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const iso = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (!dayjs(iso, "YYYY-MM-DD", true).isValid()) return null;
  return iso;
}

function normalizeYear(rawYear) {
  const s = String(rawYear || "").trim();
  if (!s) return null;
  let y = Number(s);
  if (!Number.isFinite(y)) return null;

  if (s.length <= 2 && y >= 0 && y <= 99) {
    y += y >= 70 ? 1900 : 2000;
  }
  if (y < 1900 || y > 2100) return null;
  return y;
}

function dateKeywordBoost(text, index) {
  const start = Math.max(0, Number(index || 0) - 48);
  const before = String(text || "").slice(start, Number(index || 0)).toLowerCase();
  let boost = 0;
  if (/(data|valuta|operazione|contabile|esecuzione|disposto|pagamento|bonifico)/.test(before)) {
    boost += 0.24;
  }
  return boost;
}

function rangeScoreForDate(isoDate) {
  if (!isoDate) return -0.3;
  const d = dayjs(isoDate, "YYYY-MM-DD", true);
  if (!d.isValid()) return -0.3;

  const min = dayjs().subtract(8, "year");
  const max = dayjs().add(1, "year");
  if (d.isBefore(min) || d.isAfter(max)) return -0.25;
  return 0.1;
}

function extractDateCandidates(text) {
  const input = normalizeSpaces(text);
  if (!input) return [];

  const out = [];

  const dmy = /\b([0-3]?\d)[/\-.]([01]?\d)[/\-.]((?:19|20)?\d{2})\b/g;
  let m;
  while ((m = dmy.exec(input))) {
    const y = normalizeYear(m[3]);
    const iso = toIsoDateParts(y, Number(m[2]), Number(m[1]));
    if (!iso) continue;
    let confidence = 0.58 + dateKeywordBoost(input, m.index) + rangeScoreForDate(iso);
    out.push({
      raw: m[0],
      value: iso,
      confidence: clamp01(confidence),
      index: m.index,
    });
  }

  const ymd = /\b((?:19|20)\d{2})[/\-.]([01]\d)[/\-.]([0-3]\d)\b/g;
  while ((m = ymd.exec(input))) {
    const iso = toIsoDateParts(Number(m[1]), Number(m[2]), Number(m[3]));
    if (!iso) continue;
    let confidence = 0.62 + dateKeywordBoost(input, m.index) + rangeScoreForDate(iso);
    out.push({
      raw: m[0],
      value: iso,
      confidence: clamp01(confidence),
      index: m.index,
    });
  }

  const monthNames = Object.keys(MONTH_NAME_MAP).join("|");
  const txt = new RegExp(
    `\\b([0-3]?\\d)\\s+(${monthNames})\\s+((?:19|20)?\\d{2})\\b`,
    "gi",
  );
  while ((m = txt.exec(input))) {
    const monthKey = String(m[2] || "").toLowerCase();
    const monthNum = MONTH_NAME_MAP[monthKey];
    const year = normalizeYear(m[3]);
    const iso = toIsoDateParts(year, monthNum, Number(m[1]));
    if (!iso) continue;
    let confidence = 0.64 + dateKeywordBoost(input, m.index) + rangeScoreForDate(iso);
    out.push({
      raw: m[0],
      value: iso,
      confidence: clamp01(confidence),
      index: m.index,
    });
  }

  out.sort((a, b) => b.confidence - a.confidence || a.index - b.index);
  return out;
}

function parseBankTransferText(text) {
  const normalizedText = normalizeSpaces(text);
  const amountCandidates = extractAmountCandidates(normalizedText);
  const dateCandidates = extractDateCandidates(normalizedText);

  const amountChoice = chooseBestAmountCandidate(amountCandidates);
  const bestAmount = amountChoice.amount;
  const bestDate = dateCandidates.length ? dateCandidates[0] : null;

  const amountConfidence = bestAmount ? bestAmount.confidence : 0;
  const dateConfidence = bestDate ? bestDate.confidence : 0;

  let overallConfidence = 0;
  if (bestAmount && bestDate) {
    overallConfidence = (amountConfidence + dateConfidence) / 2;
  } else if (bestAmount || bestDate) {
    overallConfidence = Math.max(amountConfidence, dateConfidence) * 0.72;
  }

  return {
    rawText: normalizedText,
    amount: bestAmount,
    amountSource: amountChoice.amountSource,
    transferDate: bestDate,
    amountCandidates,
    dateCandidates,
    amountConfidence: clamp01(amountConfidence),
    dateConfidence: clamp01(dateConfidence),
    overallConfidence: clamp01(overallConfidence),
  };
}

module.exports = {
  parseAmountToken,
  extractAmountCandidates,
  extractDateCandidates,
  parseBankTransferText,
};
