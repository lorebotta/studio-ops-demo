const { removeTestDirectory } = require("./remove-test-directory");
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-responsive-'));
Object.assign(process.env, {
  NODE_ENV: 'test', REALTIME_MONITOR: '0', BANK_TRANSFER_RENEWAL_BACKFILL_ON_INIT: '0',
  SESSION_SECRET: 'responsive-test-secret', ADMIN_USERNAME: 'responsive_admin',
  STAFF_USERNAME: 'responsive_staff', ADMIN_PASSWORD: 'responsive-admin-test',
  STAFF_PASSWORD: 'responsive-staff-test', TURSO_DATABASE_URL: `file:${path.join(tmp, 'test.sqlite')}`,
});
const libsqlPath = require.resolve('@libsql/client');
const libsql = require(libsqlPath);
const captured = [];
const batches = [];
require.cache[libsqlPath].exports = {
  ...libsql,
  createClient(options) {
    const client = libsql.createClient(options);
    captured.push(client);
    return new Proxy(client, { get(target, key) {
      if (key === 'batch') return async (statements, mode) => {
        batches.push({ statements, mode });
        return target.batch(statements, mode);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    }});
  },
};
const store = require('../src/store');
let server, baseUrl, cookie;
let clientId, sessionId;
const file = Buffer.alloc(1024 * 512, 'x').toString('base64');

test.before(async () => {
  await store.ensureDb();
  clientId = await store.insertClient({ fullName: 'Fixture Cliente', phone: '+390000000001', status: 'active', service: 'matwork', instructor: 'aurora', planKind: 'monthly', startDate: '2026-10-01', endDate: '2026-11-01' });
  await store.exec('INSERT INTO payment_receipts(clientId, filename, mimeType, fileBase64, createdAt, fileSha256) VALUES(?, ?, ?, ?, ?, ?)', [clientId, 'test.pdf', 'application/pdf', file, new Date().toISOString(), 'preserved-checksum']);
  await store.exec("INSERT INTO sessions(date,startTime,endTime,service,instructor,capacity) VALUES('2026-10-14','10:00','11:00','matwork','aurora',1)");
  sessionId = Number((await store.exec('SELECT MAX(id) AS id FROM sessions')).rows[0].id);
  server = http.createServer(require('../server'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(baseUrl + '/login', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: process.env.ADMIN_USERNAME, password: process.env.ADMIN_PASSWORD }) });
  assert.equal(login.status, 302);
  cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  for (const client of captured) client.close();
  store.closeDb();
  removeTestDirectory(tmp);
});

test('snapshot read groups queries and excludes files unless requested', async () => {
  batches.length = 0;
  const snapshot = await store.readDb();
  assert.equal(batches.length, 1);
  assert.equal(batches[0].mode, 'read');
  assert.equal(snapshot.paymentReceipts[0].fileBase64, null);
  const hydrated = await store.readDb({ includeReceiptFiles: true });
  assert.equal(hydrated.paymentReceipts[0].fileBase64, file);
});

test('editing one client writes one UPDATE and preserves receipt bytes and omitted columns', async () => {
  const snapshot = await store.readDb();
  snapshot.clients.find(c => c.id === clientId).notes = 'Edit only this field';
  batches.length = 0;
  await store.writeDb(snapshot);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].statements.length, 1);
  assert.match(batches[0].statements[0].sql, /^UPDATE clients SET notes = \? WHERE id = \?/);
  const receipt = (await store.exec('SELECT fileBase64,fileSha256 FROM payment_receipts')).rows[0];
  assert.equal(receipt.fileBase64, file);
  assert.equal(receipt.fileSha256, 'preserved-checksum');
});

test('unchanged snapshot does not submit writes', async () => {
  const snapshot = await store.readDb();
  batches.length = 0;
  await store.writeDb(snapshot);
  assert.equal(batches.length, 0);
});

test('independent edits from two snapshots and concurrent direct inserts are preserved', async () => {
  const a = await store.readDb(), b = await store.readDb();
  a.clients.find(c => c.id === clientId).email = 'fixture@example.invalid';
  b.clients.find(c => c.id === clientId).notes = 'Concurrent independent edit';
  const paymentId = await store.insertPayment({ clientId, date: '2026-10-13', amountCents: 1500, service: 'matwork', method: 'cash' });
  const anotherClient = await store.insertClient({ fullName: 'Concurrent New', phone: '+390000000002' });
  await Promise.all([store.writeDb(a), store.writeDb(b)]);
  const finalClient = await store.getFullClientById(clientId);
  assert.equal(finalClient.email, 'fixture@example.invalid');
  assert.equal(finalClient.notes, 'Concurrent independent edit');
  assert.ok(await store.getFullClientById(anotherClient));
  assert.ok(await store.getPaymentById(paymentId));
});

test('partial snapshot updates do not delete unselected tables', async () => {
  const snapshot = await store.readDb({ tables: ['clients'] });
  snapshot.clients.find(c => c.id === clientId).notes = 'Partial update';
  await store.writeDb(snapshot);
  assert.ok((await store.exec('SELECT COUNT(*) AS n FROM payments')).rows[0].n > 0);
  assert.equal((await store.exec('SELECT fileBase64 FROM payment_receipts')).rows[0].fileBase64, file);
});

test('metadata edits on unhydrated receipts preserve their file', async () => {
  const snapshot = await store.readDb();
  snapshot.paymentReceipts[0].note = 'Updated receipt note';
  await store.writeDb(snapshot);
  assert.equal((await store.exec('SELECT fileBase64 FROM payment_receipts')).rows[0].fileBase64, file);
});

test('parallel client inserts assign distinct IDs and enroll only up to capacity', async () => {
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => store.insertClient({ fullName: `Parallel ${i}`, phone: `+3900000010${i}` }, { enrollSessionId: sessionId, returnDetails: true })));
  assert.equal(new Set(results.map(r => r.id)).size, 5);
  assert.equal(results.filter(r => r.enrolled).length, 1);
  const enrollments = (await store.exec('SELECT clientId FROM enrollments WHERE sessionId = ?', [sessionId])).rows;
  assert.equal(enrollments.length, 1);
  assert.ok(results.some(r => r.id === Number(enrollments[0].clientId)));
});

test('new client route performs targeted reads and writes without snapshot wipe', async () => {
  batches.length = 0;
  const result = await fetch(baseUrl + '/clients', { method: 'POST', redirect: 'manual', headers: { cookie }, body: new URLSearchParams({ fullName: 'Nuovo test route', phone: '+390000008888', status: 'trial', service: 'matwork', startDate: '2026-10-13' }) });
  assert.equal(result.status, 302);
  assert.match(result.headers.get('location'), /^\/clients\/\d+$/);
  const writes = batches.filter(b => b.mode === 'write').flatMap(b => b.statements);
  assert.equal(writes.length, 2);
  assert.ok(writes.every(st => !/^DELETE /i.test(st.sql)));
  const id = Number(result.headers.get('location').split('/').pop());
  assert.equal((await store.getFullClientById(id)).fullName, 'Nuovo test route');
  assert.equal((await store.exec('SELECT fileBase64 FROM payment_receipts')).rows[0].fileBase64, file);
});

test('duplicate phone is rejected with form retained', async () => {
  const result = await fetch(baseUrl + '/clients', { method: 'POST', redirect: 'manual', headers: { cookie }, body: new URLSearchParams({ fullName: 'Duplicate test', phone: '+390000008888' }) });
  assert.equal(result.status, 200);
  assert.match(await result.text(), /Esiste già un cliente con questo telefono/);
});
