const express = require("express");
const bcrypt = require("bcryptjs");
const { exec } = require("../src/store");
const { asyncHandler, rateLimit } = require("../src/middleware");

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 60000,
  max: 5,
  message: "Troppi tentativi, riprova tra un minuto.",
});

router.get(
  "/login",
  asyncHandler(async (req, res) => {
    res.render("auth/login", { title: "Login", error: req.flash("error")[0] });
  }),
);

router.post(
  "/login",
  loginLimiter,
  asyncHandler(async (req, res) => {
    const { username, password } = req.body;

    const uName = String(username || "")
      .trim()
      .toLowerCase();
    const result = await exec(
      "SELECT id, username, passwordHash, role FROM users WHERE username = ? LIMIT 1",
      [uName],
    );
    const user = result.rows[0] || null;

    if (!user) {
      req.flash("error", "Credenziali non valide.");
      return res.redirect("/login");
    }

    const ok = bcrypt.compareSync(String(password || ""), user.passwordHash);
    if (!ok) {
      req.flash("error", "Credenziali non valide.");
      return res.redirect("/login");
    }

    req.session.user = {
      id: user.id,
      username: user.username,
      role: user.role,
    };
    res.redirect("/");
  }),
);

router.post(
  "/logout",
  asyncHandler(async (req, res) => {
    req.session = null; // cookie-session
    res.redirect("/login");
  }),
);

module.exports = router;
