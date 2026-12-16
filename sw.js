/* FranLearn service worker — offline app shell + cache-on-demand audio */
const CACHE = 'franlearn-v3';
const SHELL = ['./', './index.html', './audio/index.json', './audio/index_m.json', './audio/index_ja.json'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => { if (e.data === 'skipWaiting') self.skipWaiting(); });

// Preserve the existing audio cache. Safari requests byte ranges even for short
// recordings; a cached full response must be sliced rather than returned as 200.
function completeAudio(response) {
  return response && response.status === 200 && !response.headers.has('Content-Range')
    && /^(audio\/|application\/octet-stream(?:;|$))/i.test(response.headers.get('Content-Type') || '');
}
async function audioRange(request, response) {
  const range = request.headers.get('Range');
  if (!range) return response;
  const ifRange = request.headers.get('If-Range');
  if (ifRange && ifRange !== response.headers.get('ETag') && ifRange !== response.headers.get('Last-Modified')) return response;
  // Unsupported multiple/malformed ranges may be ignored with a full response.
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || (!match[1] && !match[2])) return response;
  const body = await response.blob(), size = body.size;
  let start, end;
  if (!match[1]) { const suffix = Number(match[2]); start = Math.max(0, size - suffix); end = size - 1; }
  else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1; }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start)
    return new Response(null, {status: 416, headers: {'Content-Range': 'bytes */' + size, 'Accept-Ranges': 'bytes'}});
  const headers = new Headers(response.headers);
  headers.delete('Content-Encoding');
  headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  headers.set('Content-Length', String(end - start + 1));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(body.slice(start, end + 1), {status: 206, statusText: 'Partial Content', headers});
}
async function audioResponse(event) {
  const request = event.request;
  try {
    const hit = await caches.match(request.url);
    if (completeAudio(hit)) return await audioRange(request, hit);
  } catch (_) { /* A damaged/unavailable cache must not block network playback. */ }
  try {
    const response = await fetch(request);
    if (completeAudio(response)) {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE).then(cache => cache.put(request.url, copy)).catch(() => {}));
      return await audioRange(request, response);
    }
    // Streaming 206 responses are already correct; Cache API cannot store them.
    if (response.status === 206 && /^audio\//i.test(response.headers.get('Content-Type') || '')) return response;
    if (!response.ok) return response;
  } catch (_) { /* An audio failure must never masquerade as an HTML app page. */ }
  return new Response(null, {status: 503, statusText: 'Audio unavailable'});
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // let Google TTS etc. hit the network directly

  if (/\.mp3$/i.test(url.pathname)) { e.respondWith(audioResponse(e)); return; }

  // The app shell + audio index lists change between updates -> NETWORK-FIRST so the
  // latest UI/vocab always reaches the user when online; fall back to cache offline.
  const netFirst = req.mode === 'navigate'
    || url.pathname.endsWith('/')
    || url.pathname.endsWith('/index.html')
    || url.pathname.endsWith('/sw.js')
    || /\/audio\/index[^/]*\.json$/.test(url.pathname);

  if (netFirst) {
    // cache:'no-cache' => always revalidate with the server (bypasses the browser HTTP cache /
    // GitHub Pages' max-age=600), so a new index.html/sw.js reaches the user on the next reload
    // instead of being stuck on a stale copy for up to 10 minutes. Falls back to cache offline.
    e.respondWith(
      fetch(new Request(req.url, { cache: 'no-cache' })).then((resp) => {
        if (resp && resp.ok) { const cp = resp.clone(); caches.open(CACHE).then((c) => c.put(req, cp)); }
        return resp;
      }).catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
    );
    return;
  }

  // Other same-origin resources keep the existing cache-first behavior.
  e.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((resp) => {
      if (resp && resp.ok) { const cp = resp.clone(); caches.open(CACHE).then((c) => c.put(req, cp)); }
      return resp;
    }).catch(() => caches.match('./index.html')))
  );
});
