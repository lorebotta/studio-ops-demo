const { removeTestDirectory } = require("./remove-test-directory");
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

function clearModule(mod) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

function getSetCookieValues(headers) {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function mergeCookieJar(currentJar, setCookieValues) {
  const map = new Map();

  if (currentJar) {
    for (const part of String(currentJar).split(/;\s*/)) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      map.set(part.slice(0, idx), part.slice(idx + 1));
    }
  }

  for (const raw of setCookieValues) {
    const first = String(raw || "").split(";")[0];
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    map.set(first.slice(0, idx), first.slice(idx + 1));
  }

  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function makeClient(baseUrl) {
  let cookieJar = "";

  return {
    async request(pathname, opts = {}) {
      const method = opts.method || "GET";
      const headers = new Headers(opts.headers || {});

      if (cookieJar) headers.set("cookie", cookieJar);

      let body;
      if (opts.form && typeof opts.form === "object") {
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries(opts.form)) {
          sp.set(k, String(v == null ? "" : v));
        }
        body = sp.toString();
        headers.set("content-type", "application/x-www-form-urlencoded");
      }

      const response = await fetch(baseUrl + pathname, {
        method,
        headers,
        body,
        redirect: "manual",
      });
      cookieJar = mergeCookieJar(cookieJar, getSetCookieValues(response.headers));
      const text = await response.text();
      return { response, text };
    },
  };
}

function expectedAssetVersion() {
  const hash = crypto.createHash("sha256");
  for (const relativePath of [
    "public/css/styles.css",
    "public/js/main.js",
    "public/js/assisted-payments.js",
    "public/js/promotions.js",
    "public/img/logo.png",
  ]) {
    hash.update(relativePath);
    hash.update(fs.readFileSync(path.join(__dirname, "..", relativePath)));
  }
  return hash.digest("hex").slice(0, 16);
}

test("gli asset JavaScript applicativi non sono leggibili senza login", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmc-static-assets-"));
  const dbPath = path.join(tmpDir, "cmc.sqlite");

  process.env.NODE_ENV = "test";
  process.env.REALTIME_MONITOR = "0";
  process.env.SESSION_SECRET = "static-assets-test-secret";
  process.env.ADMIN_USERNAME = "admin_static_assets";
  process.env.STAFF_USERNAME = "staff_static_assets";
  process.env.ADMIN_PASSWORD = "admin-static-assets-pass";
  process.env.STAFF_PASSWORD = "staff-static-assets-pass";
  process.env.TURSO_DATABASE_URL = `file:${dbPath}`;
  process.env.REPL_SLUG = "slug-che-non-deve-versionare-gli-asset";

  for (const mod of ["../src/store", "../src/auth", "../server"]) {
    clearModule(mod);
  }

  const store = require("../src/store");
  const { ensureDefaultUsers } = require("../src/auth");
  await store.ensureDb();
  await ensureDefaultUsers();

  const app = require("../server");
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.closeDb();
    removeTestDirectory(tmpDir);
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const anonymous = makeClient(baseUrl);

  const loginPage = await anonymous.request("/login");
  assert.equal(loginPage.response.status, 200);
  assert.equal(loginPage.text.includes('src="/js/main.js"'), false);
  assert.equal(
    loginPage.text.includes(`/css/styles.css?v=${expectedAssetVersion()}`),
    true,
  );
  assert.equal(
    loginPage.text.includes("v=slug-che-non-deve-versionare-gli-asset"),
    false,
  );

  const sourcePathJs = await anonymous.request("/public/js/main.js");
  assert.equal(sourcePathJs.response.status, 404);
  assert.equal(sourcePathJs.text.includes("Piccoli helper front-end"), false);

  const appJs = await anonymous.request("/js/main.js");
  assert.equal(appJs.response.status, 404);
  assert.equal(appJs.text.includes("Piccoli helper front-end"), false);

  const css = await anonymous.request("/css/styles.css");
  assert.equal(css.response.status, 200);
  assert.match(css.response.headers.get("content-type") || "", /text\/css/);

  const authenticated = makeClient(baseUrl);
  const login = await authenticated.request("/login", {
    method: "POST",
    form: {
      username: process.env.ADMIN_USERNAME,
      password: process.env.ADMIN_PASSWORD,
    },
  });
  assert.equal(login.response.status, 302);
  assert.equal(login.response.headers.get("location"), "/");

  const authenticatedJs = await authenticated.request("/js/main.js");
  assert.equal(authenticatedJs.response.status, 200);
  assert.match(authenticatedJs.text, /Piccoli helper front-end/);
  assert.match(
    authenticatedJs.response.headers.get("cache-control") || "",
    /private/,
  );
});
