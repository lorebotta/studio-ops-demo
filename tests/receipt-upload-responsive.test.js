const { removeTestDirectory } = require("./remove-test-directory");
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-upload-responsive-'));
Object.assign(process.env,{NODE_ENV:'test',REALTIME_MONITOR:'0',BANK_TRANSFER_RENEWAL_BACKFILL_ON_INIT:'0',SESSION_SECRET:'responsive-upload-test',ADMIN_USERNAME:'qa_upload_response',STAFF_USERNAME:'qa_staff_response',ADMIN_PASSWORD:'qa-only',STAFF_PASSWORD:'qa-only',TURSO_DATABASE_URL:'file:'+path.join(tmp,'test.sqlite')});
delete process.env.GROQ_API_KEY;delete process.env.VERCEL;
let nextAnalysis=async()=>({ok:true});
const servicePath=require.resolve('../src/bankTransferService');
require.cache[servicePath]={id:servicePath,filename:servicePath,loaded:true,exports:{processReceiptAutomation:(...args)=>nextAnalysis(...args)}};
const shared=require('../src/sharedReceiptUploadService');
shared.analyzeAndRouteSharedReceiptSubmission=(...args)=>nextAnalysis(...args);
shared.recoverSharedReceipts=async()=>[];
const tasks=require('../src/receiptUploadTasks'),store=require('../src/store');
let server,base;
function gate(){let release,started;const entered=new Promise(r=>started=r);const held=new Promise(r=>release=r);let completed=false;nextAnalysis=async()=>{started();await held;completed=true;return {ok:true}};return {entered,release,get completed(){return completed}};}
async function clientToken(){const now=new Date().toISOString();const id=await store.insertClient({fullName:'Cliente TEST invio '+Math.random(),status:'active',service:'matwork',instructor:'aurora',planKind:'monthly',startDate:'2026-01-01',endDate:'2026-12-31',createdAt:now,updatedAt:now});const token='qa-upload-'+id+'-'+Date.now();await store.setClientUploadToken(id,token);return {id,token};}
function body(file=true){const form=new FormData();form.set('privacyAcknowledged','1');form.set('competenceMonth','2026-10');if(file)form.set('file',new Blob(['TEST PDF ONLY'],{type:'application/pdf'}),'test.pdf');return form;}
async function post(url,form,accept='application/json'){const response=await fetch(base+url,{method:'POST',headers:{accept},body:form,signal:AbortSignal.timeout(8000)});return {response,text:await response.text()};}
test.before(async()=>{await store.ensureDb();server=require('../server').listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port});
test.after(async () => {
  await tasks.drainReceiptUploadTasks();
  if (server) await new Promise(resolve => server.close(resolve));
  store.closeDb();
  removeTestDirectory(tmp);
});
test('link cliente: conferma solo dopo persistenza, senza attendere analisi e senza duplicati',async()=>{const c=await clientToken(),held=gate();try{const result=await post('/r/'+c.token,body());assert.equal(result.response.status,200);assert.deepEqual(JSON.parse(result.text),{ok:true});await held.entered;assert.equal(held.completed,false);const row=(await store.exec('SELECT fileBase64,reviewStatus FROM payment_receipts WHERE clientId=?',[c.id])).rows[0];assert.equal(Buffer.from(row.fileBase64,'base64').toString(),'TEST PDF ONLY');assert.equal(row.reviewStatus,'pending_review');assert.equal((await store.exec('SELECT COUNT(*) AS n FROM receipt_upload_audit WHERE client_id=? AND event_type=?',[c.id,'upload_form_completed'])).rows[0].n,1);const duplicate=await post('/r/'+c.token,body());assert.equal(duplicate.response.status,409);assert.equal((await store.exec('SELECT COUNT(*) AS n FROM payment_receipts WHERE clientId=?',[c.id])).rows[0].n,1);}finally{held.release();await tasks.drainReceiptUploadTasks()}assert.equal(held.completed,true)});
test('link unico: file salvato e conferma immediata mentre associazione è ancora in corso',async()=>{const token=await shared.getSharedReceiptUploadToken(),held=gate();try{const result=await post('/invia-bonifico/'+token,body());assert.equal(result.response.status,200);assert.deepEqual(JSON.parse(result.text),{ok:true});await held.entered;assert.equal(held.completed,false);const row=(await store.exec('SELECT fileBase64 FROM receipt_shared_submissions ORDER BY id DESC LIMIT 1')).rows[0];assert.equal(Buffer.from(row.fileBase64,'base64').toString(),'TEST PDF ONLY');}finally{held.release();await tasks.drainReceiptUploadTasks()}});
test('nessuna conferma per file mancante o link non valido',async()=>{const c=await clientToken();const missing=await post('/r/'+c.token,body(false));assert.equal(missing.response.status,400);assert.match(missing.text,/Scegli una foto/);const invalid=await post('/r/qa-token-non-valido',body());assert.equal(invalid.response.status,404);assert.equal((await store.exec('SELECT COUNT(*) AS n FROM payment_receipts WHERE clientId=?',[c.id])).rows[0].n,0)});
test('il percorso HTML rimane compatibile con la conferma esistente',async()=>{const c=await clientToken();nextAnalysis=async()=>({ok:true});const result=await post('/ricevuta/'+c.token,body(),'text/html');assert.equal(result.response.status,200);assert.match(result.text,/Ricevuta inviata/)});
test('lifetime Vercel: waitUntil conserva la promessa dopo la risposta',async()=>{const modulePath=require.resolve('@vercel/functions'),taskPath=require.resolve('../src/receiptUploadTasks');const original=require.cache[modulePath];let registered;require.cache[modulePath]={id:modulePath,filename:modulePath,loaded:true,exports:{waitUntil:p=>registered=p}};delete require.cache[taskPath];try{const helper=require('../src/receiptUploadTasks');let release;const held=new Promise(r=>release=r);const task=helper.runReceiptUploadAfterResponse(()=>held);assert.equal(registered,task);release();await helper.drainReceiptUploadTasks();await registered;}finally{require.cache[modulePath]=original;delete require.cache[taskPath]}});

test('un errore di analisi dopo la conferma conserva il documento cliente e segnala la verifica',async()=>{const c=await clientToken();nextAnalysis=async()=>{throw new Error('QA analysis unavailable')};const result=await post('/r/'+c.token,body());assert.equal(result.response.status,200);assert.deepEqual(JSON.parse(result.text),{ok:true});await tasks.drainReceiptUploadTasks();const row=(await store.exec('SELECT fileBase64,reviewStatus,aiAnalysisStatus,aiError FROM payment_receipts WHERE clientId=?',[c.id])).rows[0];assert.equal(row.reviewStatus,'pending_review');assert.equal(row.aiAnalysisStatus,'error');assert.match(row.aiError,/QA analysis unavailable/);assert.equal(Buffer.from(row.fileBase64,'base64').toString(),'TEST PDF ONLY')});
test('un errore di associazione dopo la conferma conserva il bonifico del link unico in revisione',async()=>{const token=await shared.getSharedReceiptUploadToken();nextAnalysis=async()=>{throw new Error('QA matching unavailable')};const result=await post('/invia-bonifico/'+token,body());assert.equal(result.response.status,200);await tasks.drainReceiptUploadTasks();const row=(await store.exec('SELECT fileBase64,status,error FROM receipt_shared_submissions ORDER BY id DESC LIMIT 1')).rows[0];assert.equal(row.status,'needs_review');assert.match(row.error,/QA matching unavailable/);assert.equal(Buffer.from(row.fileBase64,'base64').toString(),'TEST PDF ONLY')});

test("la presa visione è obbligatoria sul link cliente e sul link unico", async () => {
  const client = await clientToken();
  const token = await shared.getSharedReceiptUploadToken();
  const counts = async () => [
    (await store.exec("SELECT COUNT(*) AS n FROM payment_receipts WHERE clientId = ?", [client.id])).rows[0].n,
    (await store.exec("SELECT COUNT(*) AS n FROM receipt_shared_submissions")).rows[0].n,
  ];
  const before = await counts();
  nextAnalysis = async () => assert.fail("Un invio senza presa visione non deve avviare l’analisi");
  for (const url of ["/r/" + client.token, "/invia-bonifico/" + token]) {
    const page = await fetch(base + url);
    const html = await page.text();
    assert.match(html, /anche attraverso fornitori tecnologici autorizzati/);
    assert.match(html, /href="\/privacy"/);
    assert.match(html, /Ho preso visione dell’informativa privacy\./);
    assert.match(html, /name="privacyAcknowledged" value="1" required/);
    assert.match(html, /id="submitBtn"[^>]*disabled/);
    const without = body();
    without.delete("privacyAcknowledged");
    const result = await post(url, without);
    assert.equal(result.response.status, 400);
    assert.match(result.text, /aver preso visione/);
  }
  const privacy = await fetch(base + "/privacy");
  assert.equal(privacy.status, 200);
  const privacyHtml = await privacy.text();
  assert.match(privacyHtml, /nomi e documenti fittizi/);
  assert.match(privacyHtml, /Groq, Inc\./);
  for (const html of [privacyHtml, await (await fetch(base + "/invia-bonifico/" + token)).text()]) {
    assert.doesNotMatch(html, /fonts\.googleapis/);
  }
  assert.deepEqual(await counts(), before);
});
