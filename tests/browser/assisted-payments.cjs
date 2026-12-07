// Run separately with npm run test:assisted:browser (requires Playwright Chromium).
const { removeTestDirectory } = require("../remove-test-directory");
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-assisted-browser-'));
Object.assign(process.env, {
  TURSO_DATABASE_URL: `file:${tmp}/test.sqlite`, NODE_ENV: 'test', REALTIME_MONITOR: '0',
  SESSION_SECRET: 'assisted-browser-test', ADMIN_USERNAME: 'qa_admin', ADMIN_PASSWORD: 'qa-local-password',
  STAFF_USERNAME: 'qa_staff', STAFF_PASSWORD: 'qa-local-password', BANK_TRANSFER_RENEWAL_BACKFILL_ON_INIT: '0',
});
delete process.env.VERCEL;
const gates = new Map();
const attempts = new Map();
const extractionPath = require.resolve('../../src/bankTransferExtraction');
require.cache[extractionPath] = { id: extractionPath, filename: extractionPath, loaded: true, exports: {
  async extractBankTransferEvidence({ filename, fileBuffer }) {
    const label = String(filename || fileBuffer.toString());
    attempts.set(label, (attempts.get(label) || 0) + 1);
    if (label.includes('slow')) await new Promise(resolve => gates.set(label, resolve));
    if (label.includes('retry') && attempts.get(label) === 1) return { error: 'Servizio temporaneamente non disponibile.', ai: { status: 'error' }, metadata: { warnings: ['technical_analysis_error'] } };
    return {
      amountCents: 7000, transferDate: '2026-09-06', overallConfidence: .95, error: '',
      metadata: { manualReviewReasons: [], warnings: [] },
      ai: { status: 'done', extractionJson: { payer: { name: 'Giulia Esempio' }, reason: { text: 'Pilates settembre' }, amount: { value: 70 }, transaction_refs: { trn: label } } },
    };
  },
} };
const store = require('../../src/store');
const app = require('../../server');
const actor = { username: 'browser-test' };
let browser;
let server;
async function waitUntil(predicate, timeout = 10000) {
  const start = Date.now();
  while (!predicate()) { if (Date.now() - start > timeout) throw new Error('Timed out waiting for test gate'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
(async () => {
  await store.ensureDb();
  for (const fullName of ['Ada Dimostrazione', 'Mario Rossi', 'Anna Verdi', 'Giulia Esempio']) {
    await store.insertClient({ fullName, status: 'active', service: 'matwork', instructor: 'aurora', planKind: 'monthly', startDate: '2026-09-01', endDate: '2026-09-30', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'it-IT', ignoreHTTPSErrors: true });
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.stack || error.message)); page.on('dialog', dialog => dialog.accept());
  await page.goto(base + '/login');
  await page.locator('[name=username]').fill('qa_admin'); await page.locator('[name=password]').fill('qa-local-password');
  await Promise.all([page.waitForURL(base + '/'), page.getByRole('button', { name: 'Entra' }).click()]);
  const entry = async () => { await page.goto(base + '/payments/assistiti'); };
  const ready = () => page.waitForFunction(() => document.querySelector('[data-import-state]')?.dataset.working === '0');
  const submit = async () => { await page.getByRole('button', { name: 'Prepara pagamenti' }).click(); await page.waitForURL(/assistiti\/\d+/); };
  await entry();
  await page.getByRole('button', { name: 'Prepara pagamenti' }).click();
  assert.match(await page.locator('[data-assisted-message]').innerText(), /Scrivi almeno/);
  await page.locator('[name=text]').fill(Array(201).fill('Ada Dimostrazione 70 contanti').join('\n'));
  await page.getByRole('button', { name: 'Prepara pagamenti' }).click();
  await page.locator('[data-assisted-message]').filter({ hasText: 'Troppe righe' }).waitFor();
  assert.equal((await page.locator('[name=text]').inputValue()).split('\n').length, 201);
  await page.locator('[name=text]').fill('Ada Dimostrazione 70 contanti\nMario Rossi 90 bonifico\nAnna Verdi 50 carta');
  await submit(); await ready();
  assert.equal(await page.locator('[data-item-group=ready]').count(), 3);
  const first = page.locator('[data-item-id]').first(); await first.locator('summary').first().click();
  await first.locator('[name=amount]').fill('75,50'); assert.equal(await page.locator('[data-confirm-safe]').isDisabled(), true);
  await first.getByRole('button', { name: 'Registra pagamento', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-item-id]')?.dataset.itemGroup === 'done');
  await page.locator('[data-confirm-safe]').click();
  await page.waitForFunction(() => document.querySelector('[data-import-state]')?.dataset.status === 'completed');
  assert.equal((await store.exec('SELECT COUNT(*) AS n FROM payments')).rows[0].n, 3);
  assert.equal((await store.exec('SELECT amountCents FROM payments ORDER BY id LIMIT 1')).rows[0].amountCents, 7550);

  // A slow file finishes while a ready text row is being edited: keep value and focus.
  await entry(); await page.locator('[name=text]').fill('Ada Dimostrazione 81 contanti');
  await page.locator('[name=files]').setInputFiles({ name: 'slow.png', mimeType: 'image/png', buffer: Buffer.from('slow-document') });
  await submit(); await waitUntil(() => gates.has('slow.png'));
  await page.locator('[data-item-group=ready]').first().waitFor();
  const textRow = page.locator('[data-item-id]').first(); await textRow.locator('summary').first().click();
  await textRow.locator('[name=amount]').fill('82,30');
  gates.get('slow.png')(); gates.delete('slow.png');
  await ready();
  assert.equal(await textRow.locator('[name=amount]').inputValue(), '82,30');
  assert.equal(await page.evaluate(() => document.activeElement.name), 'amount');
  assert.equal(await page.locator('[data-confirm-safe]').isDisabled(), true);
  await textRow.getByRole('button', { name: 'Salva modifiche' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-confirm-safe]')?.disabled);
  await page.locator('[data-confirm-safe]').click(); await page.waitForFunction(() => document.querySelector('[data-import-state]')?.dataset.status === 'completed');
  assert.equal((await store.exec('SELECT COUNT(*) AS n FROM payment_receipt_links')).rows[0].n, 1);
  const filePayment = (await store.exec('SELECT p.* FROM payments p JOIN payment_receipt_links l ON l.paymentId = p.id')).rows[0];
  assert.equal(filePayment.priceItemKey, 'abb_matwork_2');
  assert.equal(filePayment.priceItemLabel, 'Matwork 2 a settimana');

  // Technical failures stay actionable and retries do not erase good rows.
  await entry(); await page.locator('[name=files]').setInputFiles({ name: 'retry.png', mimeType: 'image/png', buffer: Buffer.from('retry-document') });
  await submit(); await ready(); assert.match(await page.locator('[data-item-id]').innerText(), /Servizio temporaneamente/);
  await page.getByRole('button', { name: 'Riprova analisi non riuscite' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-item-id] .alert-warning'));
  assert.equal(attempts.get('retry.png'), 2);
  const duplicateRow = page.locator('[data-item-id]').first();
  await duplicateRow.locator('.ap-more > summary').click();
  await duplicateRow.locator('[name=existingPaymentId]').fill(String(filePayment.id));
  const beforeLink = (await store.exec('SELECT COUNT(*) AS n FROM payments')).rows[0].n;
  await duplicateRow.getByRole('button', { name: 'Collega', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-import-state]')?.dataset.status === 'completed');
  assert.equal((await store.exec('SELECT COUNT(*) AS n FROM payments')).rows[0].n, beforeLink);
  assert.equal((await store.exec('SELECT COUNT(*) AS n FROM payment_receipt_links')).rows[0].n, 2);

  // Cancellation fences an in-flight model answer; a later answer cannot reopen it.
  await entry(); await page.locator('[name=files]').setInputFiles({ name: 'slow-cancel.png', mimeType: 'image/png', buffer: Buffer.from('slow-cancel-document') });
  await submit(); await waitUntil(() => gates.has('slow-cancel.png'));
  await page.getByRole('button', { name: 'Interrompi importazione' }).click();
  await page.waitForFunction(() => document.querySelector('[data-import-state]')?.dataset.status === 'cancelled');
  gates.get('slow-cancel.png')(); gates.delete('slow-cancel.png');
  const importId = Number(page.url().split('/').pop());
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await require('../../src/assistedPaymentImportService').buildImportDetail(importId)).items[0].status, 'cancelled');

  // Native browser submission includes the clicked button's value and formaction.
  const native = await context.newPage();
  await native.route('**/qa-native', route => route.fulfill({ contentType: 'text/html', body: '<html><body><form method="post" action="/wrong" data-once-submit="1"><button name="action" value="ignore" formaction="/qa-result">Ignora</button></form><script src="/js/main.js"></script></body></html>' }));
  let submitted;
  await native.route('**/qa-result', route => { submitted = route.request().postData(); return route.fulfill({ contentType: 'text/html', body: 'ok' }); });
  await native.goto(base + '/qa-native'); await native.getByRole('button', { name: 'Ignora' }).click();
  await native.waitForURL('**/qa-result'); assert.equal(new URLSearchParams(submitted).get('action'), 'ignore'); await native.close();

  await page.setViewportSize({ width: 390, height: 844 }); await entry();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const artifacts = process.env.ASSISTED_BROWSER_ARTIFACTS;
  if (artifacts) { fs.mkdirSync(artifacts, { recursive: true }); await page.screenshot({ path: path.join(artifacts, 'assisted-entry-mobile.png'), fullPage: true }); }
  await page.goto(base + '/payments/assistiti/' + importId);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (artifacts) await page.screenshot({ path: path.join(artifacts, 'assisted-review-mobile.png'), fullPage: true });
  // Selecting a tariff updates the amount and survives save, bulk and edit page.
  await entry(); await page.locator('[name=text]').fill('Ada Dimostrazione 85 contanti');
  await submit(); await ready();
  const pricedRow = page.locator('[data-item-id]').first(); await pricedRow.locator('summary').first().click();
  await pricedRow.locator('[name=priceItemKey]').selectOption('abb_reformer_1');
  assert.equal(await pricedRow.locator('[name=amount]').inputValue(), '130,00');
  if (artifacts) {
    await page.screenshot({ path: path.join(artifacts, 'assisted-pricing-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: path.join(artifacts, 'assisted-pricing-desktop.png'), fullPage: true });
  }
  await pricedRow.getByRole('button', { name: 'Salva modifiche' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-confirm-safe]')?.disabled);
  assert.equal(await pricedRow.locator('[name=priceItemKey]').inputValue(), 'abb_reformer_1');
  await page.locator('[data-confirm-safe]').click();
  await page.waitForFunction(() => document.querySelector('[data-import-state]')?.dataset.status === 'completed');
  const saved = (await store.exec('SELECT * FROM payments ORDER BY id DESC LIMIT 1')).rows[0];
  assert.equal(saved.priceItemKey, 'abb_reformer_1');
  assert.equal(saved.priceItemLabel, 'Reformer 1 a settimana');
  assert.equal(saved.service, 'reformer');
  await page.goto(base + '/payments/' + saved.id + '/edit');
  assert.equal(await page.locator('[name=priceItemKey]').inputValue(), 'abb_reformer_1');
  assert.equal(await page.locator('#customAmountToggle').isChecked(), false);
  assert.deepEqual(errors, []);
  console.log('Assisted payments browser: PASS (text, files, edits, focus, bulk, retry, cancellation, native submit, mobile).');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const release of gates.values()) release();
  if (browser) await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
  store.closeDb();
  removeTestDirectory(tmp);
});
