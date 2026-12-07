const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const bcrypt = require("bcryptjs");

function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

test("ensureDefaultUsers sincronizza hash e ruolo per utenti default", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-auth-sync-test-"));
  const dbPath = path.join(tmpDir, "cmc.sqlite");

  process.env.NODE_ENV = "development";
  process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
  process.env.ADMIN_USERNAME = "aurora";
  process.env.STAFF_USERNAME = "livia";

  process.env.ADMIN_PASSWORD = "prima-admin";
  process.env.STAFF_PASSWORD = "prima-staff";

  clearModule("../src/store");
  clearModule("../src/auth");

  const storeA = require("../src/store");
  const authA = require("../src/auth");

  await storeA.ensureDb();
  await authA.ensureDefaultUsers();

  process.env.ADMIN_PASSWORD = "nuova-admin";
  process.env.STAFF_PASSWORD = "nuova-staff";

  storeA.closeDb();
  clearModule("../src/store");
  clearModule("../src/auth");

  const storeB = require("../src/store");
  const authB = require("../src/auth");

  await authB.ensureDefaultUsers();

  const db = await storeB.readDb();
  const admin = db.users.find((u) => u.username === "aurora");
  const staff = db.users.find((u) => u.username === "livia");

  assert.ok(admin, "admin dovrebbe esistere");
  assert.ok(staff, "staff dovrebbe esistere");
  assert.equal(bcrypt.compareSync("nuova-admin", admin.passwordHash), true);
  assert.equal(bcrypt.compareSync("nuova-staff", staff.passwordHash), true);
  assert.equal(bcrypt.compareSync("prima-admin", admin.passwordHash), false);

  storeB.closeDb();
  removeTestDirectory(tmpDir);
});
