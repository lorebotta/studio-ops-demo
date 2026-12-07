// Isolated synthetic benchmark. Never uses the configured studio database.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const arg = name => (process.argv.find(value => value.startsWith(`--${name}=`)) || '').slice(name.length + 3);
const label = arg('label') || 'current';
const latency = Math.max(0, Number(arg('latency') || 0));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-perf-responsive-'));
Object.assign(process.env, {
  NODE_ENV: 'test', REALTIME_MONITOR: '0', BANK_TRANSFER_RENEWAL_BACKFILL_ON_INIT: '0',
  SESSION_SECRET: 'benchmark-synthetic-secret', ADMIN_USERNAME: 'perf_admin', STAFF_USERNAME: 'perf_staff',
  ADMIN_PASSWORD: 'perf-admin-test', STAFF_PASSWORD: 'perf-staff-test', TURSO_DATABASE_URL: `file:${path.join(tmp, 'fixture.sqlite')}`,
});
const modulePath = require.resolve('@libsql/client');
const libsql = require(modulePath);
let metrics = null;
const clients = [];
const track = async (statements, action) => {
  if (metrics) {
    metrics.roundTrips++;
    metrics.statements += statements.length;
    metrics.sentBytes += Buffer.byteLength(JSON.stringify(statements, (_, value) => typeof value === 'bigint' ? String(value) : value));
    if (latency) await new Promise(resolve => setTimeout(resolve, latency));
  }
  const result = await action();
  if (metrics) metrics.receivedBytes += Buffer.byteLength(JSON.stringify(result, (_, value) => typeof value === 'bigint' ? String(value) : value));
  return result;
};
require.cache[modulePath].exports = { ...libsql, createClient(options) {
  const client = libsql.createClient(options); clients.push(client);
  return new Proxy(client, { get(target, key) {
    if (key === 'execute') return (...args) => track([args], () => target.execute(...args));
    if (key === 'batch') return (statements, mode) => track(statements, () => target.batch(statements, mode));
    const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
  }});
}};
const store = require('../src/store');
let server, cookie, base;
async function request(url, form) {
  const result = await fetch(base + url, { method: form ? 'POST' : 'GET', redirect: 'manual', headers: cookie ? { cookie } : {}, body: form ? new URLSearchParams(form) : undefined });
  await result.text();
  if (result.status >= 400) throw Error(`${url}: HTTP ${result.status}`);
  return result;
}
async function measure(name, action) {
  const runs = [];
  for (let i = 0; i < 3; i++) {
    metrics = { roundTrips: 0, statements: 0, sentBytes: 0, receivedBytes: 0 };
    const start = performance.now(); await action(i);
    runs.push({ ms: Math.round((performance.now() - start) * 100) / 100, ...metrics });
    metrics = null;
  }
  return { name, medianMs: runs.map(r => r.ms).sort((a,b) => a-b)[1], runs };
}
async function run() {
  try {
    await store.ensureDb();
    const now = new Date().toISOString();
    for (let i = 1; i <= 250; i++) await store.exec('INSERT INTO clients(id, fullName, phone, status, service, instructor, planKind, startDate, endDate, weeklyFrequency, createdAt, updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', [i, `Cliente sintetico ${i}`, `+390${String(i).padStart(10,'0')}`, 'active', 'matwork', 'aurora', 'monthly', '2026-10-01', '2026-11-01', 1, now, now]);
    for (let i = 1; i <= 1500; i++) await store.exec('INSERT INTO payments(id, clientId, date, amountCents, method, service, instructor, createdAt) VALUES(?,?,?,?,?,?,?,?)', [i, (i % 250) + 1, '2026-10-01', 1500, 'cash', 'matwork', 'aurora', now]);
    const blob = Buffer.alloc(1024 * 1024, 'x').toString('base64');
    await store.exec('INSERT INTO payment_receipts(clientId,filename,mimeType,fileBase64,createdAt,fileSha256) VALUES(?,?,?,?,?,?)', [1, 'synthetic.pdf', 'application/pdf', blob, now, 'synthetic-sha']);
    await store.exec("UPDATE meta_nextids SET nextId = 251 WHERE key = 'clients'");
    await store.exec("UPDATE meta_nextids SET nextId = 1501 WHERE key = 'payments'");
    server = http.createServer(require('../server'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    const login = await request('/login', { username: process.env.ADMIN_USERNAME, password: process.env.ADMIN_PASSWORD });
    cookie = login.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');
    await request('/clients');
    const results = [];
    for (const route of ['/clients/new', '/clients/1', '/clients', '/', '/calendar', '/payments/new']) results.push(await measure(`GET ${route}`, () => request(route)));
    results.push(await measure('POST /clients', i => request('/clients', { fullName: `Nuovo sintetico ${i}`, phone: `+39099999990${i}`, status: 'trial', service: 'matwork', instructor: 'aurora', startDate: '2026-10-13' })));
    results.push(await measure('readDb + client notes update', async i => {
      const snapshot = await store.readDb(); snapshot.clients.find(c => c.id === 1).notes = `Synthetic edit ${i}`; await store.writeDb(snapshot);
    }));
    const retained = (await store.exec('SELECT fileBase64 FROM payment_receipts WHERE clientId = 1')).rows[0].fileBase64;
    if (retained !== blob) throw Error('Receipt blob changed');
    const report = { label, dataset: { clients: 250, payments: 1500, receiptBytes: 1048576 }, simulatedRoundTripDelayMs: latency, generatedAt: new Date().toISOString(), results };
    const output = JSON.stringify(report, null, 2);
    if (arg('out')) fs.writeFileSync(arg('out'), output + '\n');
    console.log(output);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    for (const client of clients) client.close();
    // Native libSQL may keep file handles until process exit on Windows.
    if (process.platform !== 'win32') fs.rmSync(tmp, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
