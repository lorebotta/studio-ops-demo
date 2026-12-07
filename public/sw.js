// public/sw.js
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {}

  const title =
    typeof data.title === "string" && data.title.trim()
      ? data.title.trim()
      : "Studio Demo";

  const url =
    typeof data.url === "string" && data.url.trim() ? data.url.trim() : "/";

  const options = {
    body: typeof data.body === "string" ? data.body : "",
    icon:
      typeof data.icon === "string" && data.icon.trim()
        ? data.icon.trim()
        : "/img/icon.svg",
    badge:
      typeof data.badge === "string" && data.badge.trim()
        ? data.badge.trim()
        : "/img/icon.svg",

    tag:
      typeof data.tag === "string" && data.tag.trim() ? data.tag.trim() : "cmc",

    // ⚠️ Non forziamo sempre renotify: lo decide il server per eventi "urgenti"
    renotify: !!data.renotify,
    requireInteraction: !!data.requireInteraction,
    silent: !!data.silent,

    data: { url },

    // Default: un’azione semplice. Se il server passa actions, le usiamo.
    actions:
      Array.isArray(data.actions) && data.actions.length
        ? data.actions
            .filter(
              (a) =>
                a &&
                typeof a.action === "string" &&
                a.action.trim() &&
                typeof a.title === "string" &&
                a.title.trim(),
            )
            .slice(0, 2)
        : [{ action: "open", title: "Apri" }],
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const rawUrl =
    (event.notification.data && event.notification.data.url) || "/";
  const targetUrl = new URL(rawUrl, self.location.origin).href;

  // Qualsiasi click porta comunque alla pagina target (azione "open" o click sul corpo)
  event.waitUntil(
    clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((wins) => {
        for (const w of wins) {
          if (w.url && w.url.startsWith(self.location.origin)) {
            return w
              .focus()
              .then(() =>
                typeof w.navigate === "function" ? w.navigate(targetUrl) : null,
              )
              .catch(() => w.focus());
          }
        }
        return clients.openWindow(targetUrl);
      }),
  );
});
