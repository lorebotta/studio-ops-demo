let app;
try {
  app = require("../server");
} catch (e) {
  console.error("[vercel] Failed to load server module:", e);
}

module.exports = (req, res) => {
  if (!app) {
    res.statusCode = 503;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      '<!doctype html><html lang="it"><head><meta charset="utf-8"><title>503</title></head>' +
        '<body style="font-family:sans-serif;text-align:center;padding:60px 20px;">' +
        "<h1>503 &ndash; Servizio non disponibile</h1>" +
        "<p>Il server non si e' avviato correttamente. Riprova tra poco.</p>" +
        "</body></html>",
    );
    return;
  }
  app(req, res, (err) => {
    if (err) {
      console.error("[vercel] Unhandled error:", err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("<h1>500 &ndash; Errore interno</h1>");
      }
    }
  });
};
