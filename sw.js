const CACHE_NAME = 'road-survey-v02-cache-v2';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './map-editor.html',
  './config.js',
  './facility-config.js',
  './facility-spec-engine.js',
  './dxf-to-geojson.js',
  './photo-measure.js',
  './photo-measure.css',
  './local-fs.js',
  './local-storage.js',
  './dxf-worker.js',
  './app.js',
  './map-editor_v3.js',
  './libs/proj4.js',
  './libs/dxf-parser.min.js',
  './libs/jszip.min.js',
  './libs/markerclusterer.min.js'
];

// 설치 시 핵심 오프라인 파일 선캐싱 및 즉시 활성화
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        PRECACHE_ASSETS.map((assetUrl) =>
          fetch(assetUrl, { cache: 'no-cache' }).then((resp) => {
            if (resp && resp.ok) {
              return cache.put(assetUrl, resp);
            }
          })
        )
      );
    }).then(() => self.skipWaiting())
  );
});

// 활성화 시 이전 캐시 정리 및 제어권 즉시 획득
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

// 3.5초 타임아웃이 적용된 네트워크 요청 헬퍼 (산간·외곽 약전계 무한 대기 차단)
function fetchWithTimeout(request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => {
      if (controller) {
        try { controller.abort(); } catch (e) {}
      }
      reject(new Error('SW network timeout'));
    }, timeoutMs);

    const fetchOpts = controller ? { signal: controller.signal } : {};
    fetch(request, fetchOpts)
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

// 네트워크 요청 가로채기 (3.5초 제한 네트워크 우선 + 쿼리스트링 무시 오프라인 폴백)
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // 1. Google Maps API, 브이월드(VWorld) 타일 등 외부 API 및 동적 요청은 직접 통과
  if (
    url.origin !== self.location.origin ||
    event.request.method !== 'GET' ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('gstatic.com') ||
    url.hostname.includes('vworld.kr') ||
    url.hostname.includes('google.com')
  ) {
    return;
  }

  // 2. 앱 자체 정적 파일: 3.5초 내 최신 버전 응답 시 캐시 갱신, 지연/오프라인 시 즉시 캐시 반환
  event.respondWith(
    fetchWithTimeout(event.request, 3500)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      })
      .catch(() => {
        return caches.match(event.request).then((exactMatch) => {
          if (exactMatch) return exactMatch;
          return caches.match(event.request, { ignoreSearch: true }).then((looseMatch) => {
            return looseMatch || fetch(event.request);
          });
        });
      })
  );
});
