function mockGroq(responseForRequest) {
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (url !== "https://api.groq.com/openai/v1/chat/completions") return previous(url, options);
    const json = await responseForRequest(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify(json) } }] });
  };
  return () => { globalThis.fetch = previous; };
}
module.exports = { mockGroq };
