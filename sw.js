const CACHE_NAME = 'road-survey-v06-cache-v1';
const NETWORK_TIMEOUT_MS = 4000;

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './config.js',
  './local-storage.js',
  './local-fs.js',
  './facility-config.js',
  './facility-spec-engine.js',
  './dxf-to-geojson.js',
  './dxf-worker.js',
  './app.js',
  './libs/dxf-parser.min.js',
  './libs/jszip.min.js',
  './libs/markerclusterer.min.js',
  './libs/proj4.js',
  './favicon.png',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png'
];

// 설치 시 핵심 정적 파일 사전 캐싱 후 즉시 활성화
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(
        PRECACHE_ASSETS.map((url) =>
          cache.add(url).catch((err) => {
            console.warn('[SW] Precache skipped:', url, err);
          })
        )
      ))
      .then(() => self.skipWaiting())
  );
});

// 활성화 시 이전 캐시 정리 및 제어권 즉시 획득
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(request, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(request);
  }
  const controller = new AbortController();
  const timerId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  return fetch(request, { signal: controller.signal }).then(
    (response) => {
      clearTimeout(timerId);
      return response;
    },
    (err) => {
      clearTimeout(timerId);
      throw err;
    }
  );
}

// 네트워크 요청 가로채기 (4초 타임아웃 네트워크 우선 전략 + 오프라인 캐시 폴백)
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // 1. Google Maps API, 브이월드(VWorld) 타일 등 외부 API 및 동적 요청은
  //    서비스 워커가 간섭하지 않고 브라우저 네트워크로 직접 통과시킵니다.
  if (
    url.origin !== self.location.origin ||
    event.request.method !== 'GET' ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('gstatic.com') ||
    url.hostname.includes('vworld.kr') ||
    url.hostname.includes('google.com')
  ) {
    return; // 브라우저 기본 네트워크 처리
  }

  // 2. 앱 자체의 정적 파일(HTML, JS, CSS, 아이콘 등):
  //    네트워크 우선(4000ms 타임아웃)으로 최신 버전을 가져오고, 불안정/오프라인 시 캐시를 사용합니다.
  event.respondWith(
    fetchWithTimeout(event.request, NETWORK_TIMEOUT_MS)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME)
            .then((cache) => cache.put(event.request, responseToCache))
            .catch(() => {});
        }
        return networkResponse;
      })
      .catch(() => {
        // 오프라인 또는 타임아웃 시 캐시된 파일 제공
        return caches.match(event.request)
          .then((exactMatch) => exactMatch || caches.match(event.request, { ignoreSearch: true }))
          .then((cachedResponse) => {
            if (cachedResponse) return cachedResponse;
            if (event.request.mode === 'navigate') {
              return caches.match('./index.html');
            }
            return null;
          })
          .then((fallbackResponse) => {
            if (fallbackResponse) return fallbackResponse;
            return new Response('오프라인 상태입니다.', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            });
          });
      })
  );
});
