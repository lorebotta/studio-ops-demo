const bcrypt = require("bcryptjs");
const { ensureDb, exec } = require("./store");

function isUniqueConstraintError(err) {
  const msg = String(err && err.message ? err.message : err).toLowerCase();
  return (
    msg.includes("unique constraint") ||
    msg.includes("constraint failed") ||
    msg.includes("duplicate key")
  );
}

function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  res.redirect("/login");
}

function getCurrentUser(req) {
  return req.session && req.session.user ? req.session.user : null;
}

function requireRole(role) {
  return (req, res, next) => {
    const u = getCurrentUser(req);
    if (u && String(u.role) === String(role)) return next();

    req.flash("error", "Non hai i permessi per questa sezione.");
    return res.redirect("/");
  };
}

// Crea 2 utenti se non esistono (admin + staff).
// In produzione richiede le env, così non finisci con password “a caso”.
async function ensureDefaultUsers() {
  const adminUsername = String(process.env.ADMIN_USERNAME || "admin")
    .trim()
    .toLowerCase();
  const staffUsername = String(process.env.STAFF_USERNAME || "staff")
    .trim()
    .toLowerCase();

  const adminPass = process.env.ADMIN_PASSWORD;
  const staffPass = process.env.STAFF_PASSWORD;

  if (process.env.NODE_ENV === "production") {
    if (!adminPass || !staffPass) {
      console.error(
        "[cmc] ERRORE: in produzione devi impostare ADMIN_PASSWORD e STAFF_PASSWORD",
      );
      process.exit(1);
    }
  }

  // in dev: se mancano password, non creiamo nulla (evita utenti “fantasma”)
  if (!adminPass && !staffPass) return;

  await ensureDb();
  const usersRows = (await exec("SELECT * FROM users ORDER BY id")).rows;
  const usersByUsername = new Map();
  for (const row of usersRows) {
    const username = String(row.username || "")
      .trim()
      .toLowerCase();
    if (!username) continue;
    usersByUsername.set(username, row);
  }

  let changed = false;

  async function upsertDefaultUser(username, password, role) {
    if (!password) return;

    const normalizedUsername = String(username || "")
      .trim()
      .toLowerCase();
    const normalizedPassword = String(password);
    const now = new Date().toISOString();
    let existingUser = usersByUsername.get(normalizedUsername);

    if (!existingUser) {
      let insertedNow = false;
      try {
        await exec(
          `INSERT INTO users(username, passwordHash, role, createdAt)
           VALUES(?, ?, ?, ?)`,
          [normalizedUsername, bcrypt.hashSync(normalizedPassword, 10), role, now],
        );
        insertedNow = true;
      } catch (err) {
        if (!isUniqueConstraintError(err)) throw err;
      }

      const loaded = (
        await exec("SELECT * FROM users WHERE username = ? LIMIT 1", [
          normalizedUsername,
        ])
      ).rows[0];
      if (!loaded) return;

      usersByUsername.set(normalizedUsername, loaded);
      existingUser = loaded;

      if (insertedNow) {
        changed = true;
        console.log(`[cmc] Creato ${role}: ${normalizedUsername}`);
        return;
      }
    }

    const updates = [];
    const args = [];

    if (
      !bcrypt.compareSync(
        normalizedPassword,
        String(existingUser.passwordHash || ""),
      )
    ) {
      updates.push("passwordHash = ?");
      args.push(bcrypt.hashSync(normalizedPassword, 10));
    }

    if (String(existingUser.role || "staff") !== String(role)) {
      updates.push("role = ?");
      args.push(role);
    }

    if (!existingUser.createdAt) {
      updates.push("createdAt = ?");
      args.push(now);
    }

    if (updates.length) {
      args.push(Number(existingUser.id));
      await exec(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`, args);
      changed = true;
      console.log(`[cmc] Sincronizzato ${role}: ${normalizedUsername}`);
    }
  }

  await upsertDefaultUser(adminUsername, adminPass, "admin");
  await upsertDefaultUser(staffUsername, staffPass, "staff");

  if (changed) {
    await exec(
      `UPDATE meta_nextids
       SET nextId = COALESCE((SELECT MAX(id) + 1 FROM users), 1)
       WHERE key = 'users'`,
    );
  }
}

module.exports = {
  ensureDefaultUsers,
  requireAuth,
  requireRole,
  getCurrentUser,
};
