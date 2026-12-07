const webpush = require("web-push");

let _configured = false;

function isConfigured() {
  const pub = (process.env.VAPID_PUBLIC_KEY || "").trim();
  const priv = (process.env.VAPID_PRIVATE_KEY || "").trim();
  const subject = (process.env.VAPID_SUBJECT || "").trim();
  return !!(pub && priv && subject);
}

function ensureConfigured() {
  if (_configured) return;
  if (!isConfigured()) return;

  webpush.setVapidDetails(
    (process.env.VAPID_SUBJECT || "").trim(),
    (process.env.VAPID_PUBLIC_KEY || "").trim(),
    (process.env.VAPID_PRIVATE_KEY || "").trim(),
  );
  _configured = true;
}

function publicKey() {
  return (process.env.VAPID_PUBLIC_KEY || "").trim();
}

async function sendToMany(subRows, payloadObj) {
  ensureConfigured();
  if (!isConfigured()) return { sent: 0, goneEndpoints: [] };

  const payload = JSON.stringify(payloadObj);
  const goneEndpoints = [];
  let sent = 0;

  for (const s of subRows) {
    const sub = {
      endpoint: s.endpoint,
      keys: { p256dh: s.p256dh, auth: s.auth },
    };

    try {
      await webpush.sendNotification(sub, payload);
      sent++;
    } catch (e) {
      const code = e && (e.statusCode || e.status);
      // 410/404 = subscription non più valida (browser ha revocato)
      if (code === 410 || code === 404) {
        goneEndpoints.push(s.endpoint);
      }
    }
  }

  return { sent, goneEndpoints };
}

module.exports = {
  isConfigured,
  publicKey,
  sendToMany,
};
