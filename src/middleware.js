const crypto = require("crypto");

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Assegna un request-id univoco (riusa x-vercel-id se presente)
function requestId(req, res, next) {
  const id =
    req.headers["x-vercel-id"] || crypto.randomUUID().slice(0, 8);
  req.requestId = id;
  res.setHeader("X-Request-Id", id);
  next();
}

function requestPathForLog(req) {
  return String(req.originalUrl || "/").split("?")[0]
    .replace(/^(\/(?:r|ricevuta|rata|invia-bonifico)\/)[^/]+/i, "$1[redacted]");
}

// Log strutturato senza parametri di query e token dei link pubblici.
function requestLogger(req, res, next) {
  const start = Date.now();
  res.on("finish", function () {
    const ms = Date.now() - start;
    const user =
      req.session && req.session.user ? req.session.user.username : "anon";
    const rid = req.requestId || "-";
    console.log(
      "[cmc][req] %s %s %d %dms user=%s rid=%s",
      req.method,
      requestPathForLog(req),
      res.statusCode,
      ms,
      user,
      rid,
    );
  });
  next();
}

/**
 * Rate limiter in-memory (per IP).
 * @param {{ windowMs: number, max: number, message: string }} opts
 */
function rateLimit(opts) {
  const windowMs = opts.windowMs || 60000;
  const max = opts.max || 10;
  const message = opts.message || "Troppi tentativi, riprova tra poco.";

  const hits = new Map(); // ip -> { count, resetAt }

  // Pulizia periodica per evitare memory leak
  const cleanup = setInterval(function () {
    const now = Date.now();
    for (const [ip, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(ip);
    }
  }, windowMs);
  if (cleanup.unref) cleanup.unref();

  return function rateLimitMiddleware(req, res, next) {
    const ip = req.ip || req.connection.remoteAddress || "unknown";
    const now = Date.now();

    let entry = hits.get(ip);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }

    entry.count++;

    if (entry.count > max) {
      res.status(429);
      if (req.accepts("html")) {
        return res.render("500", { title: message });
      }
      return res.json({ error: message });
    }

    next();
  };
}

module.exports = { asyncHandler, requestId, requestLogger, requestPathForLog, rateLimit };
