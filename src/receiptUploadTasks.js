const { waitUntil } = require('@vercel/functions');
const activeTasks = new Set();
// The document is committed before this is called. Keep processing alive on
// Vercel after the HTTP acknowledgement; on Replit the Node process stays alive.
function runReceiptUploadAfterResponse(work) {
  const task = Promise.resolve().then(work).catch(error => {
    console.error('[receipts] background processing failed:', error);
  }).finally(() => activeTasks.delete(task));
  activeTasks.add(task);
  waitUntil(task);
  return task;
}
async function drainReceiptUploadTasks() {
  while (activeTasks.size) await Promise.allSettled(Array.from(activeTasks));
}
module.exports = { runReceiptUploadAfterResponse, drainReceiptUploadTasks };
