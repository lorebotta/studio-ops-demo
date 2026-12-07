const english = require("./ui-messages.en.json");

const LANGUAGES = ["it", "en"];
const COOKIE_NAME = "studio_ops_language";

function translator(language) {
  return (message) => {
    if (language !== "en" || typeof message !== "string") return message;
    const key = message.replace(/\s+/g, " ").trim();
    return Object.hasOwn(english, key) ? english[key] : message;
  };
}

function localizePages(secure) {
  return (req, res, next) => {
    const requested = LANGUAGES.includes(req.query.lang) ? req.query.lang : null;
    const saved = (req.headers.cookie || "").match(/(?:^|;\s*)studio_ops_language=(en|it)(?:;|$)/)?.[1];
    const preferred = req.get("Accept-Language") ? req.acceptsLanguages(...LANGUAGES) : null;
    const language = requested || saved || preferred || "it";
    const original = req.originalUrl || "/";
    const url = new URL(/^\/(?![/\\])/.test(original) && !original.includes("\\") ? original : "/", "http://localhost");

    if (requested && requested !== saved && (req.method === "GET" || req.method === "HEAD")) {
      res.cookie(COOKIE_NAME, language, {
        httpOnly: true,
        sameSite: "lax",
        secure,
        path: "/",
        maxAge: 365 * 24 * 60 * 60 * 1000,
      });
    }

    res.locals.language = language;
    res.locals.formatLocale = language === "en" ? "en-GB" : "it-IT";
    res.locals.t = translator(language);
    res.locals.languageHref = (code) => {
      const params = new URLSearchParams(url.searchParams);
      params.set("lang", code);
      return "?" + params.toString();
    };
    res.setHeader("Content-Language", language);
    res.vary("Accept-Language");
    res.vary("Cookie");
    next();
  };
}

module.exports = { localizePages };
