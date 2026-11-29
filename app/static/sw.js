/* Сброс устаревшего Service Worker (если на этом порту раньше открывалась другая сборка). */
self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    Promise.resolve()
      .then(function () {
        if (!self.caches) return;
        return self.caches.keys().then(function (keys) {
          return Promise.all(keys.map(function (k) { return self.caches.delete(k); }));
        });
      })
      .catch(function () {})
      .then(function () {
        return self.clients && self.clients.claim ? self.clients.claim() : null;
      })
      .catch(function () {})
      .then(function () {
        var listPromise = (self.clients && self.clients.matchAll)
          ? self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(function () { return []; })
          : Promise.resolve([]);
        return listPromise.then(function (list) {
          return self.registration.unregister().catch(function () {}).then(function () {
            return Promise.all(list.map(function (c) {
              return c.navigate ? c.navigate(c.url).catch(function () {}) : null;
            }));
          });
        });
      })
  );
});
