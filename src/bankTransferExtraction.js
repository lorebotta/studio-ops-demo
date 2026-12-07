const { renderReceiptMedia } = require("./bankTransferMedia");
const {
  QWEN_MODEL,
  analyzeBankTransferImages,
  normalizeModelForMethod,
  uniqueStrings,
} = require("./bankTransferAi");

function methodName(provider, model) {
  return `ai:${provider}_${normalizeModelForMethod(model)}_vision`;
}

function emptyTechnicalExtraction({
  mimeType,
  error,
  steps,
  ai,
  conversionMetadata,
}) {
  const provider = ai?.provider || "groq";
  const model = ai?.model || QWEN_MODEL;
  const analyzedAt =
    (ai && ai.analyzedAt) || new Date().toISOString();
  return {
    method: methodName(provider, model),
    amountCents: null,
    transferDate: null,
    competenceMonth: null,
    amountConfidence: 0,
    dateConfidence: 0,
    overallConfidence: 0,
    rawText: "",
    error: String(error || "Analisi automatica non disponibile: verifica manuale richiesta."),
    metadata: {
      steps: Array.isArray(steps) ? steps : [],
      provider,
      model,
      inputMimeType: String(mimeType || ""),
      originalMimeType: String(mimeType || ""),
      pdfConversion: conversionMetadata || null,
      conversionProvider: conversionMetadata ? conversionMetadata.provider : null,
      imageCount: conversionMetadata ? Number(conversionMetadata.imageCount || 0) : 0,
      warnings: ["technical_analysis_error"],
      manualReviewReasons: ["technical_analysis_error"],
      requiresManualReview: true,
      validation: {
        outcome: "needs_review",
        warnings: ["technical_analysis_error"],
        reasons: ["technical_analysis_error"],
        requiresManualReview: true,
      },
    },
    ai: {
      ...(ai || {}),
      status: "error",
      provider,
      model,
      analyzedAt,
      extractionJson: ai && ai.extractionJson ? ai.extractionJson : null,
      rawModelJson: ai && ai.rawModelJson ? ai.rawModelJson : null,
      error: String((ai && ai.error) || error || ""),
    },
  };
}

async function extractBankTransferEvidence({ mimeType, fileBuffer, requirePayer = false }) {
  const mime = String(mimeType || "").trim().toLowerCase();
  if (!fileBuffer?.length || !(mime === "application/pdf" || mime.startsWith("image/"))) {
    return emptyTechnicalExtraction({ mimeType: mime, error: "File vuoto o non supportato.", steps: ["invalid_input"] });
  }
  const original = { mimeType: mime, buffer: Buffer.from(fileBuffer) };
  let images = [original];
  let conversionMetadata = null;
  const steps = [];
  if (["application/pdf", "image/heic", "image/heif"].includes(mime)) {
    const provider = mime === "application/pdf" ? "pdfium" : "libheif";
    try {
      const rendered = await renderReceiptMedia(original.buffer, mime);
      images = rendered.images;
      conversionMetadata = { provider, pageCount: rendered.pageCount, imageCount: images.length };
      steps.push("local_jpg_" + provider);
    } catch (error) {
      return emptyTechnicalExtraction({ mimeType: mime, steps: ["conversion_failed"],
        error: String(error.message || "Documento non convertibile").slice(0, 250),
        ai: { retryable: !!error.retryable } });
    }
  } else {
    steps.push("image_direct");
  }
  const aiResult = await analyzeBankTransferImages({ images, requirePayer });
  if (!aiResult.ok) {
    return emptyTechnicalExtraction({
      mimeType: mime,
      error: aiResult.error,
      steps: uniqueStrings([...steps, ...(aiResult.steps || [])]),
      ai: aiResult.ai,
      conversionMetadata: conversionMetadata,
    });
  }

  const normalizedJson = aiResult.normalizedJson;
  const transferDate = aiResult.validation.transferDate;
  const confidence =
    normalizedJson && normalizedJson.confidence && typeof normalizedJson.confidence === "object"
      ? normalizedJson.confidence
      : {};
  const preliminaryValidation = aiResult.validation;
  const effectiveWarnings = uniqueStrings([
    ...(normalizedJson.warnings || []),
    ...(preliminaryValidation.warnings || []),
  ]);
  const effectiveJson = {
    ...normalizedJson,
    warnings: effectiveWarnings,
  };

  return {
    method: methodName(aiResult.provider, aiResult.model),
    amountCents: preliminaryValidation.amountCents,
    transferDate,
    // validateBankTransferAnalysis returns ISO dates (YYYY-MM-DD) or null.
    competenceMonth: transferDate ? transferDate.slice(0, 7) : null,
    amountConfidence: Number(confidence.amount || 0),
    dateConfidence: Number(confidence.execution_date || 0),
    overallConfidence: Number(confidence.overall || 0),
    rawText: "",
    error: "",
    metadata: {
      steps: uniqueStrings([
        ...steps,
        ...(aiResult.steps || []),
      ]),
      provider: aiResult.provider,
      model: aiResult.model,
      inputMimeType: aiResult.inputMimeType,
      originalMimeType: mime,
      imageCount: aiResult.imagesAnalyzed,
      imageTotal: conversionMetadata?.pageCount || aiResult.imagesAnalyzed,
      imagesTruncated: false,
      conversionProvider:
        conversionMetadata && conversionMetadata.provider
          ? conversionMetadata.provider
          : null,
      pdfConversion: conversionMetadata || null,
      rawModelJson: aiResult.rawJson,
      normalizedJson: effectiveJson,
      warnings: effectiveWarnings,
      confidence: effectiveJson.confidence,
      manualReviewReasons: preliminaryValidation.reasons || [],
      requiresManualReview: !!preliminaryValidation.requiresManualReview,
      validation: preliminaryValidation,
    },
    ai: {
      ...(aiResult.ai || {}),
      extractionJson: effectiveJson,
      rawModelJson: aiResult.rawJson,
      confidence: Number(confidence.overall || 0),
    },
  };
}

module.exports = {
  extractBankTransferEvidence,
};
