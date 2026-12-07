const QWEN_MODEL = "qwen/qwen3.8-27b";

async function readWithGroq(images, prompt, key) {
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      model: QWEN_MODEL,
      messages: [{ role: "user", content: [
        { type: "text", text: prompt },
        ...images.map(({ buffer, mimeType }) => ({
          type: "image_url",
          image_url: { url: "data:" + mimeType + ";base64," + buffer.toString("base64") },
        })),
      ] }],
      response_format: { type: "json_object" },
      max_completion_tokens: 4096,
    }),
  });
  if (!response.ok) {
    const error = new Error("Groq HTTP " + response.status);
    error.status = response.status;
    error.retryAfterSeconds = Number(response.headers.get("retry-after")) || 0;
    throw error;
  }
  const result = await response.json();
  return result.choices?.[0]?.message?.content;
}

module.exports = { QWEN_MODEL, readWithGroq };
