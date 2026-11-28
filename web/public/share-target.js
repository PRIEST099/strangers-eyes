// web/public/share-target.js: the Web Share Target handler (D-190; ARCH §16.1). vite.config.ts adds it to the generated
// service worker through the workbox import-scripts option, so this listener runs before Workbox's (which only answer GET).
// It answers exactly one request: a POST navigation to /share-target from the share sheet. Everything else (every GET,
// every other path, a script's fetch) is left to Workbox untouched. It keeps the FIRST image file of the `photo` field
// in Cache Storage (no file name), and redirects (303) to the Check screen's Import step (`shared=large` instead when the
// only image was over the cap, so the app says "too large" rather than "didn't arrive"), which takes the photo, deletes
// it at once and runs the normal import (web/src/ui/shareTarget.ts). Local only: the photo goes share sheet → service
// worker → page. The share's url/text/title fields are never read, and nothing is fetched (CLAUDE.md invariants 2, 9).
// The constants must match web/src/ui/shareTarget.ts (shareTarget.test.ts runs this file and checks them).
(function (scope) {
  'use strict';
  var ACTION = '/share-target';
  var FIELD = 'photo';
  var CACHE = 'se-share-v1';
  var KEY = '/shared-photo';
  var SHARED_AT = 'x-se-shared-at';
  var MAX_BYTES = 30000000;
  var TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
  var REDIRECT = '/#/check?shared=1';
  var REDIRECT_TOO_LARGE = '/#/check?shared=large';

  /** The first entry that is a file of an accepted image type, non-empty and within the cap; else null. */
  function pickSharedFile(entries) {
    for (var i = 0; i < entries.length; i++) {
      var f = entries[i];
      if (!f || typeof f === 'string' || typeof f.type !== 'string' || typeof f.size !== 'number') continue;
      if (TYPES.indexOf(f.type.toLowerCase()) < 0 || f.size <= 0 || f.size > MAX_BYTES) continue;
      return f;
    }
    return null;
  }

  /** An entry of an accepted image type over the cap (nothing is stored; the Import step says "too large", not "missing"). */
  function hadOversized(entries) {
    for (var i = 0; i < entries.length; i++) {
      var f = entries[i];
      if (!f || typeof f === 'string' || typeof f.type !== 'string' || typeof f.size !== 'number') continue;
      if (TYPES.indexOf(f.type.toLowerCase()) >= 0 && f.size > MAX_BYTES) return true;
    }
    return false;
  }

  /** Only the share sheet's POST navigation to exactly <origin>/share-target (no query, no other path). */
  function isShareRequest(request, origin) {
    return request.method === 'POST' && request.mode === 'navigate' && request.url === origin + ACTION;
  }

  /** Store the photo (or clear an older one), then redirect into the app. A bad form still redirects, with nothing stored. */
  function handleShare(request, cachesApi, origin, now) {
    var tooLarge = false;
    var redirect = function () { return Response.redirect(origin + (tooLarge ? REDIRECT_TOO_LARGE : REDIRECT), 303); };
    var picked = request.formData().then(function (form) {
      var entries = form.getAll(FIELD);
      var file = pickSharedFile(entries);
      tooLarge = !file && hadOversized(entries);
      return file;
    }, function () { return null; });
    return picked.then(function (file) {
      return cachesApi.open(CACHE).then(function (cache) {
        return cache.delete(KEY).then(function () {
          if (!file) return undefined;
          var headers = {};
          headers['content-type'] = file.type.toLowerCase();
          headers[SHARED_AT] = String(now);
          return cache.put(KEY, new Response(file, { headers: headers }));
        });
      });
    }).then(redirect, redirect);
  }

  scope.addEventListener('fetch', function (event) {
    if (!isShareRequest(event.request, scope.location.origin)) return;
    event.respondWith(handleShare(event.request, scope.caches, scope.location.origin, Date.now()));
  });

  // For the unit test only (web/src/ui/shareTarget.test.ts runs this file in a sandbox).
  scope.seShareTarget = Object.freeze({
    ACTION: ACTION, FIELD: FIELD, CACHE: CACHE, KEY: KEY, SHARED_AT: SHARED_AT, MAX_BYTES: MAX_BYTES, TYPES: TYPES, REDIRECT: REDIRECT,
    REDIRECT_TOO_LARGE: REDIRECT_TOO_LARGE, pickSharedFile: pickSharedFile, hadOversized: hadOversized, isShareRequest: isShareRequest, handleShare: handleShare,
  });
})(self);
