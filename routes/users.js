const express = require("express");
const bcrypt = require("bcryptjs");
const { readDb, writeDb, nextId } = require("../src/store");
const { asyncHandler } = require("../src/middleware");

const router = express.Router();

function normUsername(v) {
  return String(v || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function countAdmins(users) {
  const list = Array.isArray(users) ? users : [];
  return list.filter((u) => String(u.role) === "admin").length;
}

function ensureUsersArray(db) {
  db.users = Array.isArray(db.users) ? db.users : [];
  return db;
}

router.get(
  "/users",
  asyncHandler(async (req, res) => {
    const db = ensureUsersArray(await readDb({ tables: ['users'] }));
    const users = (db.users || [])
      .slice()
      .sort((a, b) => String(a.username).localeCompare(String(b.username)));

    res.render("users/index", {
      title: "Utenti",
      users,
      error: req.flash("error")[0],
      success: req.flash("success")[0],
    });
  }),
);

router.get(
  "/users/new",
  asyncHandler(async (req, res) => {
    res.render("users/new", {
      title: "Nuovo utente",
      error: req.flash("error")[0],
      form: { username: "", role: "staff" },
    });
  }),
);

router.post(
  "/users",
  asyncHandler(async (req, res) => {
    const db = ensureUsersArray(await readDb({ tables: ['users'] }));

    const username = normUsername(req.body.username);
    const role =
      String(req.body.role || "staff") === "admin" ? "admin" : "staff";
    const password = String(req.body.password || "");
    const password2 = String(req.body.password2 || "");

    if (!username) {
      req.flash("error", "Username obbligatorio.");
      return res.redirect("/users/new");
    }
    if (!/^[a-z0-9._-]{3,24}$/.test(username)) {
      req.flash(
        "error",
        "Username non valido. Usa 3–24 caratteri: lettere, numeri, punto, trattino o underscore.",
      );
      return res.redirect("/users/new");
    }
    if (password.length < 8) {
      req.flash("error", "Password troppo corta. Minimo 8 caratteri.");
      return res.redirect("/users/new");
    }
    if (password !== password2) {
      req.flash("error", "Le password non coincidono.");
      return res.redirect("/users/new");
    }

    const exists = (db.users || []).some((u) => u.username === username);
    if (exists) {
      req.flash("error", "Esiste già un utente con questo username.");
      return res.redirect("/users/new");
    }

    const id = nextId(db, "users");
    db.users.push({
      id,
      username,
      passwordHash: bcrypt.hashSync(password, 10),
      role,
      createdAt: new Date().toISOString(),
    });

    await writeDb(db);

    req.flash("success", `Creato utente "${username}".`);
    res.redirect("/users");
  }),
);

router.get(
  "/users/:id/edit",
  asyncHandler(async (req, res) => {
    const db = ensureUsersArray(await readDb({ tables: ['users'] }));
    const id = Number(req.params.id);

    const user = (db.users || []).find((u) => Number(u.id) === id);
    if (!user) {
      req.flash("error", "Utente non trovato.");
      return res.redirect("/users");
    }

    res.render("users/edit", {
      title: `Modifica ${user.username}`,
      error: req.flash("error")[0],
      success: req.flash("success")[0],
      user,
    });
  }),
);

router.put(
  "/users/:id",
  asyncHandler(async (req, res) => {
    const db = ensureUsersArray(await readDb({ tables: ['users'] }));
    const id = Number(req.params.id);

    const user = (db.users || []).find((u) => Number(u.id) === id);
    if (!user) {
      req.flash("error", "Utente non trovato.");
      return res.redirect("/users");
    }

    const currentUserId = req.session.user && req.session.user.id;

    const newRole =
      String(req.body.role || user.role) === "admin" ? "admin" : "staff";
    const newPassword = String(req.body.password || "");
    const newPassword2 = String(req.body.password2 || "");

    if (String(user.role) === "admin" && newRole === "staff") {
      const admins = countAdmins(db.users);
      if (admins <= 1) {
        req.flash("error", "Non puoi rimuovere l’ultimo admin.");
        return res.redirect(`/users/${id}/edit`);
      }
    }

    user.role = newRole;

    if (newPassword || newPassword2) {
      if (newPassword.length < 8) {
        req.flash("error", "Password troppo corta. Minimo 8 caratteri.");
        return res.redirect(`/users/${id}/edit`);
      }
      if (newPassword !== newPassword2) {
        req.flash("error", "Le password non coincidono.");
        return res.redirect(`/users/${id}/edit`);
      }
      user.passwordHash = bcrypt.hashSync(newPassword, 10);
    }

    await writeDb(db);

    if (Number(currentUserId) === Number(user.id) && req.session.user) {
      req.session.user.role = user.role;
    }

    req.flash("success", "Modifiche salvate.");
    res.redirect(`/users/${id}/edit`);
  }),
);

router.delete(
  "/users/:id",
  asyncHandler(async (req, res) => {
    const db = ensureUsersArray(await readDb({ tables: ['users'] }));
    const id = Number(req.params.id);

    const currentUserId = req.session.user && req.session.user.id;
    if (Number(currentUserId) === id) {
      req.flash("error", "Non puoi eliminare l’utente con cui sei loggato.");
      return res.redirect("/users");
    }

    const user = (db.users || []).find((u) => Number(u.id) === id);
    if (!user) {
      req.flash("error", "Utente non trovato.");
      return res.redirect("/users");
    }

    if (String(user.role) === "admin") {
      const admins = countAdmins(db.users);
      if (admins <= 1) {
        req.flash("error", "Non puoi eliminare l’ultimo admin.");
        return res.redirect("/users");
      }
    }

    db.users = (db.users || []).filter((u) => Number(u.id) !== id);
    await writeDb(db);

    req.flash("success", `Eliminato utente "${user.username}".`);
    res.redirect("/users");
  }),
);

module.exports = router;
