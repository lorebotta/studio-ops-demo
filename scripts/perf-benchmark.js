const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");

function parseArg(name, fallback) {
  const prefix = `--${name}=`;
  const arg = process.argv.find((x) => x.startsWith(prefix));
  if (!arg) return fallback;
  return arg.slice(prefix.length);
}

const label = parseArg("label", "perf");
const dbFile = parseArg(
  "db",
  path.join(process.cwd(), "data", `perf-${label}.sqlite`),
);
const outFile = parseArg("out", "");
const clientsCount = Number(parseArg("clients", "3000"));
const paymentsCount = Number(parseArg("payments", "20000"));

for (const suffix of ["", "-wal", "-shm"]) {
  const p = `${dbFile}${suffix}`;
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

process.env.NODE_ENV = "test";
process.env.REALTIME_MONITOR = "0";
process.env.SESSION_SECRET = `perf-secret-${label}`;
process.env.ADMIN_USERNAME = "admin_perf";
process.env.STAFF_USERNAME = "staff_perf";
process.env.ADMIN_PASSWORD = "admin-password-123";
process.env.STAFF_PASSWORD = "staff-password-123";
process.env.TURSO_DATABASE_URL = `file:${dbFile}`;

for (const mod of ["../src/store", "../src/auth", "../server"]) {
  try {
    delete require.cache[require.resolve(mod)];
  } catch (_) {}
}

const store = require("../src/store");
const { ensureDefaultUsers } = require("../src/auth");

let app = null;
let server;
let baseUrl = "";
let cookieJar = "";

function getSetCookieValues(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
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

async function request(pathname, opts = {}) {
  const method = opts.method || "GET";
  const redirect = opts.redirect || "manual";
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
    redirect,
  });
  cookieJar = mergeCookieJar(cookieJar, getSetCookieValues(response.headers));
  const text = await response.text();
  return { response, text };
}

function hrNowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

async function measureRuns(name, runs, fn) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const start = hrNowMs();
    await fn(i);
    samples.push(hrNowMs() - start);
  }
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  const max = Math.max(...samples);
  const min = Math.min(...samples);
  return {
    name,
    runs,
    avgMs: Number(avg.toFixed(2)),
    minMs: Number(min.toFixed(2)),
    maxMs: Number(max.toFixed(2)),
    samplesMs: samples.map((v) => Number(v.toFixed(2))),
  };
}

async function seedData() {
  await store.ensureDb();
  await ensureDefaultUsers();

  const nowIso = new Date().toISOString();

  for (let i = 1; i <= clientsCount; i++) {
    await store.exec(
      `INSERT INTO clients(
        id, fullName, phone, email, status, trialType, service, instructor,
        planKind, startDate, endDate, packageTotal, packageRemaining, weeklyFrequency,
        notes, lastContactedAt, snoozedUntil, nextFollowupDate, uploadToken, createdAt, updatedAt
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        i,
        `Perf Cliente ${String(i).padStart(5, "0")}`,
        `3339${String(i).padStart(6, "0")}`,
        `perf${i}@example.test`,
        "active",
        "none",
        i % 2 === 0 ? "matwork" : "reformer",
        i % 3 === 0 ? "livia" : "aurora",
        "monthly",
        "2026-01-01",
        "2026-12-31",
        0,
        0,
        1,
        "",
        null,
        null,
        "",
        null,
        nowIso,
        nowIso,
      ],
    );
  }

  for (let i = 1; i <= paymentsCount; i++) {
    const clientId = ((i - 1) % clientsCount) + 1;
    const day = ((i - 1) % 28) + 1;
    const date = `2026-02-${String(day).padStart(2, "0")}`;
    await store.exec(
      `INSERT INTO payments(
        id, clientId, date, amountCents, method, service, instructor, notes,
        idempotencyToken, priceItemKey, priceItemLabel, createdAt
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        i,
        clientId,
        date,
        1500 + (i % 10) * 100,
        i % 2 === 0 ? "card" : "cash",
        i % 2 === 0 ? "matwork" : "reformer",
        i % 3 === 0 ? "livia" : "aurora",
        "",
        `perf-seed-${i}`,
        "lez_matwork",
        "1 Lezione Matwork",
        nowIso,
      ],
    );
  }

  await store.exec(
    "UPDATE meta_nextids SET nextId = ? WHERE key = 'clients'",
    [clientsCount + 1],
  );
  await store.exec(
    "UPDATE meta_nextids SET nextId = ? WHERE key = 'payments'",
    [paymentsCount + 1],
  );
}

async function startServer() {
  if (!app) app = require("../server");
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
}

async function stopServer() {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
}

async function loginAdmin() {
  const { response } = await request("/login", {
    method: "POST",
    form: {
      username: process.env.ADMIN_USERNAME,
      password: process.env.ADMIN_PASSWORD,
    },
  });
  if (response.status !== 302) {
    throw new Error(`Login failed with status ${response.status}`);
  }
}

async function run() {
  try {
    await seedData();
    await startServer();
    await loginAdmin();

    await request("/payments?month=2026-02");
    await request("/clients");
    await request("/payments/new");

    const metrics = [];

    metrics.push(
      await measureRuns("GET /payments?month=2026-02", 5, async () => {
        const { response } = await request("/payments?month=2026-02");
        if (response.status !== 200) {
          throw new Error(`Unexpected status: ${response.status}`);
        }
      }),
    );

    metrics.push(
      await measureRuns("GET /clients", 5, async () => {
        const { response } = await request("/clients");
        if (response.status !== 200) {
          throw new Error(`Unexpected status: ${response.status}`);
        }
      }),
    );

    metrics.push(
      await measureRuns("GET /payments/new", 5, async () => {
        const { response } = await request("/payments/new");
        if (response.status !== 200) {
          throw new Error(`Unexpected status: ${response.status}`);
        }
      }),
    );

    metrics.push(
      await measureRuns("POST /payments", 3, async (idx) => {
        const token = `perf-post-${label}-${idx}-${crypto.randomUUID()}`;
        const { response } = await request("/payments", {
          method: "POST",
          form: {
            clientId: 1,
            date: "2026-02-20",
            amount: "15,00",
            method: "cash",
            service: "matwork",
            instructor: "aurora",
            notes: "",
            _idempotencyToken: token,
            customAmount: "0",
            priceItemKey: "lez_matwork",
          },
        });
        if (response.status !== 302) {
          throw new Error(`Unexpected status: ${response.status}`);
        }
      }),
    );

    const concurrentToken = `perf-concurrency-${label}-${crypto.randomUUID()}`;
    const concurrentStart = hrNowMs();
    const concurrentResponses = await Promise.all(
      Array.from({ length: 8 }, () =>
        request("/payments", {
          method: "POST",
          form: {
            clientId: 2,
            date: "2026-02-21",
            amount: "35,00",
            method: "card",
            service: "reformer",
            instructor: "livia",
            notes: "concurrent",
            _idempotencyToken: concurrentToken,
            customAmount: "1",
            priceItemKey: "",
          },
        }),
      ),
    );
    const concurrentMs = hrNowMs() - concurrentStart;

    const countResult = await store.exec(
      "SELECT COUNT(*) AS cnt FROM payments WHERE idempotencyToken = ?",
      [concurrentToken],
    );
    const countRow = countResult.rows[0] || {};

    const report = {
      label,
      generatedAt: new Date().toISOString(),
      dataset: {
        dbFile,
        clientsCount,
        paymentsCount,
      },
      metrics,
      concurrency: {
        name: "POST /payments x8 same token",
        totalMs: Number(concurrentMs.toFixed(2)),
        statuses: concurrentResponses.map((r) => r.response.status),
        createdRows: Number(countRow.cnt || countRow.CNT || 0),
      },
    };

    const json = JSON.stringify(report, null, 2);
    if (outFile) {
      fs.writeFileSync(outFile, json + "\n", "utf8");
    }
    console.log(json);
  } finally {
    await stopServer();
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
