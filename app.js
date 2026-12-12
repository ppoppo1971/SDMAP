/**
 * new_dmap - 지도 엔진 기반 DXF 도면 뷰어 (메인 앱)
 * ADMAP 기능 유지 + Google Maps 렌더링 (VMAP 참조)
 * 배경 기본 없음, 사용자 선택 가능
 */
'use strict';

var map = null;
var dxfData = null;
var dxfFileName = '';
var dxfFileFullName = ''; // 저장소 키 (파일명과 동일)
var dxfBoundsLatLng = null;
var currentMapType = 'none';

var photos = [];
var texts = [];
if (typeof window !== 'undefined') {
  window.photos = photos;
  window.texts = texts;
}
function syncGlobalCollections() {
  if (typeof window !== 'undefined') {
    window.photos = photos;
    window.texts = texts;
  }
}
var photoMarkers = [];
var photoCluster = null; // MarkerClusterer 인스턴스 (200~300장 대응)
var textMarkers = [];
var textOverlay = null;
var pendingAddPosition = null; // { x, y } DXF 좌표 (롱프레스 시)
var lastLongPressEndTime = 0;
var contextMenuEl = null;
function safeGetStorage(key, fallback) {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    var val = localStorage.getItem(key);
    return val !== null ? val : fallback;
  } catch (e) {
    return fallback;
  }
}

function safeSetStorage(key, val) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(key, String(val));
    return true;
  } catch (e) {
    console.warn('[localStorage] 쓰기 실패:', key, e);
    return false;
  }
}

function safeRemoveStorage(key) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.removeItem(key);
    return true;
  } catch (e) {
    return false;
  }
}

// 백그라운드 저장 진행 카운터 및 페이지 이탈 방지 가드
var _pendingSaveCount = 0;
function beginPendingSave() {
  _pendingSaveCount++;
}
function endPendingSave() {
  if (_pendingSaveCount > 0) _pendingSaveCount--;
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', function (e) {
    if (_pendingSaveCount > 0) {
      var msg = '데이터를 저장하는 중입니다. 잠시 후 페이지를 닫아 주세요.';
      e.preventDefault();
      e.returnValue = msg;
      return msg;
    }
  });
}

// 텍스트 LatLng 캐시용 WeakMap (원본 texts 객체 오염 및 IndexedDB DataCloneError 원천 차단)
var _textLatLngCache = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;

// IndexedDB 저장 전용 텍스트 스냅샷 정제 (언더스코어 내부키·함수·비직렬화 객체 제거)
function sanitizeTextsForStorage(list) {
  if (!Array.isArray(list)) return [];
  var result = [];
  for (var i = 0; i < list.length; i++) {
    var t = list[i];
    if (!t || typeof t !== 'object') continue;
    var clean = {};
    var keys = Object.keys(t);
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      if (key.charAt(0) === '_') continue;
      var val = t[key];
      if (typeof val === 'function') continue;
      if (val && typeof val === 'object') {
        if (Array.isArray(val)) {
          clean[key] = val.slice();
        } else {
          try {
            clean[key] = JSON.parse(JSON.stringify(val));
          } catch (e) {}
        }
      } else {
        clean[key] = val;
      }
    }
    result.push(clean);
  }
  return result;
}

var showPhotoNumberToggle = safeGetStorage('dmap:showPhotoNumber', 'true') !== 'false'; // 기본값 참(보이기)
var showSpecTextToggle = safeGetStorage('dmap:showSpecText', 'true') !== 'false'; // 기본값 참(표시)
window.isPMode = false; // P 모드 토글 변수 (true 시 레이어 감지 무시)
var currentCrs = safeGetStorage('dmap:crs', 'EPSG:5186') || 'EPSG:5186';
var longPressTimer = null;
var longPressDuration = 400;
var pendingLoadFile = null; // 좌표계 선택 완료 시 로드할 단일 DXF 파일
var pendingLoadFolderFiles = null; // 좌표계 선택 완료 시 로드할 폴더 파일들

// 가로등/측구 자동 입력용 상태
var pendingStreetlightItem = null;
var pendingStreetlightDxfCoords = null;
var pendingStreetlightLatLng = null;
var pendingFacilityType = null;
var isNewPhotoPending = false; // 신규 촬영된 사진이 저장 대기 상태인지 여부
var pendingFacilitySurvey = null; // 메모리 버퍼링 객체: 신규 조사 및 추가 서브사진을 저장 전까지 메모리에만 유지
var streetlightPreviewObjectUrl = null; // 이미지 프리뷰용 Object URL 캐시

// [V03 방안 1] 단독(primary) / 부속(sub) 시설물 완전 분리 스펙 기억 저장소
// - 오직 [저장] 버튼을 눌렀을 때만 기록 (미리보기·조회·취소 시 절대 변경 안 함)
// - 도면 변경/목록 이동/자료 삭제 시 즉시 초기화
var lastSpecs = { primary: {}, sub: {} };

function resetLastSpecs() {
  lastSpecs = { primary: {}, sub: {} };
}
window.resetLastSpecs = resetLastSpecs;

var RECENT_FACILITIES_STORAGE_KEY = 'dmap:recentFacilities';

function getRecentFacilityStats() {
  try {
    if (typeof localStorage === 'undefined') return {};
    var raw = localStorage.getItem(RECENT_FACILITIES_STORAGE_KEY);
    var parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (e) {
    return {};
  }
}

function recordRecentFacility(name) {
  var key = String(name || '').trim();
  if (!key || key === '일반사진' || key === '일반시설물' || isPoleFacilityType(key)) return;
  try {
    if (typeof localStorage === 'undefined') return;
    var stats = getRecentFacilityStats();
    var prev = stats[key] || { count: 0, ts: 0 };
    stats[key] = {
      count: (Number(prev.count) || 0) + 1,
      ts: Date.now()
    };
    localStorage.setItem(RECENT_FACILITIES_STORAGE_KEY, JSON.stringify(stats));
  } catch (e) {}
}

function getSortedFacilityGroups(keys) {
  var cfg = window.FACILITY_CONFIG || (typeof FACILITY_CONFIG !== 'undefined' ? FACILITY_CONFIG : {});
  var validKeys = Array.isArray(keys) ? keys.filter(function (k) { return !!cfg[k]; }) : [];

  // 1) 레이어 -> 시설물 키 사전 매핑(O(시설물)) 후 texts 1회 순회(O(텍스트))
  var layerToKey = {};
  for (var i = 0; i < validKeys.length; i++) {
    var k = validKeys[i];
    var c = cfg[k];
    if (c && c.layer && !layerToKey[c.layer]) layerToKey[c.layer] = k;
    if (!layerToKey[k + '_T']) layerToKey[k + '_T'] = k;
  }

  var textCounts = {};
  if (window.texts && window.texts.length > 0) {
    for (var tIdx = 0; tIdx < window.texts.length; tIdx++) {
      var t = window.texts[tIdx];
      if (!t) continue;
      var matchedKey = null;
      if (t.facilityType && cfg[t.facilityType]) {
        matchedKey = t.facilityType;
      } else if (t.layer && layerToKey[t.layer]) {
        matchedKey = layerToKey[t.layer];
      }
      if (matchedKey) {
        textCounts[matchedKey] = (textCounts[matchedKey] || 0) + 1;
      }
    }
  }

  var recentStats = getRecentFacilityStats();
  var recentItems = [];
  for (var j = 0; j < validKeys.length; j++) {
    var fKey = validKeys[j];
    var st = recentStats[fKey];
    var localCnt = st ? (Number(st.count) || 0) : 0;
    var ts = st ? (Number(st.ts) || 0) : 0;
    var totalCnt = (textCounts[fKey] || 0) + localCnt;
    if (totalCnt > 0 || ts > 0) {
      recentItems.push({ name: fKey, count: totalCnt, ts: ts });
    }
  }

  recentItems.sort(function (a, b) {
    if (b.ts !== a.ts) return b.ts - a.ts;
    if (b.count !== a.count) return b.count - a.count;
    return a.name.localeCompare(b.name, 'ko');
  });

  var recent = recentItems.slice(0, 10).map(function (item) { return item.name; });
  var all = validKeys.slice().sort(function (a, b) { return a.localeCompare(b, 'ko'); });
  return { recent: recent, all: all };
}

window.resetExcelSessionCaches = function () {
  resetLastSpecs();
  try {
    if (typeof localStorage === 'undefined') return;
    ['dmap:customSuggestions', 'dmap:blacklistSuggestions'].forEach(function (storageKey) {
      var raw = localStorage.getItem(storageKey);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed['common_photo_memo'] !== undefined) {
        var preserved = { common_photo_memo: parsed['common_photo_memo'] };
        localStorage.setItem(storageKey, JSON.stringify(preserved));
      } else {
        localStorage.removeItem(storageKey);
      }
    });
    localStorage.removeItem(RECENT_FACILITIES_STORAGE_KEY);
  } catch (e) {}
};

function recordSavedSpecForFacility(facilityType, values, isSub) {
  if (!facilityType || !values || typeof values !== 'object') return;
  if (!lastSpecs || !lastSpecs.primary || !lastSpecs.sub) {
    resetLastSpecs();
  }
  var bucket = isSub ? lastSpecs.sub : lastSpecs.primary;
  var copied = {};
  for (var k in values) {
    if (Object.prototype.hasOwnProperty.call(values, k)) {
      var rawV = values[k];
      copied[k] = (rawV !== undefined && rawV !== null) ? String(rawV).trim() : '';
    }
  }
  bucket[facilityType] = copied;
}

function isTextSubFacility(txtObj) {
  if (!txtObj) return false;
  if (txtObj.isSub !== undefined && txtObj.isSub !== null) {
    return !!txtObj.isSub;
  }
  if (txtObj.text && String(txtObj.text).trim().charAt(0) === '+') {
    return true;
  }
  if (window.photos && window.photos.length > 0 && txtObj.id) {
    for (var pi = 0; pi < window.photos.length; pi++) {
      var ph = window.photos[pi];
      if (!ph) continue;
      if (ph.specTextIds && ph.specTextIds.length > 0) {
        var idx = ph.specTextIds.indexOf(txtObj.id);
        if (idx === 0) return false;
        if (idx > 0) return true;
      } else if (ph.specTextId === txtObj.id) {
        return false;
      }
    }
  }
  return false;
}

// [방안 2-A] 안드로이드 기본 뒤로가기 튕김 방지 전담 핸들러 상태
var isBackHistoryPushed = false;
function pushModalHistoryState() {
  try {
    if (!isBackHistoryPushed) {
      history.pushState({ modalOpen: true, timestamp: Date.now() }, '');
      isBackHistoryPushed = true;
    }
  } catch (e) {}
}
function clearModalHistoryState() {
  try {
    if (isBackHistoryPushed) {
      isBackHistoryPushed = false;
      if (history.state && history.state.modalOpen) {
        history.back();
      }
    }
  } catch (e) {}
}

// [V03 방안 1] 동일 시설물의 최근 [저장] 제원을 단독(isSub=false) / 부속(isSub=true) 분리 조회
// 1순위: 현재 도면 세션에서 [저장] 버튼을 누른 최신 값 (lastSpecs.primary / lastSpecs.sub)
// 2순위: 현재 열린 도면(window.texts)에 저장되어 있는 동일 역할(단독/부속) 마지막 데이터 자동 이어받기
function getLastSavedSpecForFacility(facilityType, isSub) {
  if (!facilityType) return null;
  var wantSub = !!isSub;
  var config = (typeof FACILITY_CONFIG !== 'undefined' ? FACILITY_CONFIG[facilityType] : null);

  // 1. 현재 도면 세션 [저장] 캐시 확인
  if (lastSpecs) {
    var bucket = wantSub ? lastSpecs.sub : lastSpecs.primary;
    if (bucket && bucket[facilityType] && Object.keys(bucket[facilityType]).length > 0) {
      return normalizeFacilityValues(facilityType, bucket[facilityType], '');
    }
  }

  // 2. 현재 도면 texts 역순 탐색 (단독은 단독끼리, 부속은 부속끼리만 매칭)
  if (!window.texts || window.texts.length === 0 || !config) return null;
  var confLayer = String(config.layer || '').replace(/_T$/i, '').toLowerCase();
  var confPrefix = String(config.prefix || config.title || '').replace(/^\+/, '').toLowerCase();

  for (var i = window.texts.length - 1; i >= 0; i--) {
    var t = window.texts[i];
    if (!t || !t.text || t.layer === '사진번호') continue;

    // 단독(주시설물) vs 부속시설물 역할이 다르면 건너뜀!
    if (isTextSubFacility(t) !== wantSub) continue;

    var isMatched = false;
    if (t.facilityType) {
      isMatched = (t.facilityType === facilityType);
    } else {
      var tLayerStr = String(t.layer || '').replace(/_T$/i, '').toLowerCase();
      var firstWord = String(t.text.split('/')[0] || '').replace(/^\+/, '').toLowerCase();
      isMatched = (tLayerStr === confLayer || tLayerStr === facilityType.toLowerCase() || firstWord === confPrefix || firstWord === facilityType.toLowerCase());
    }
    if (!isMatched) continue;

    if (t.specValues && Object.keys(t.specValues).length > 0) {
      return normalizeFacilityValues(facilityType, t.specValues, t.text);
    }

    var parsed = deserializeSpecText(t.text, config, wantSub);
    if (parsed && Object.keys(parsed).length > 0) {
      return parsed;
    }
  }
  return null;
}

// [방안 5-A] 마커 위치 재지정 상태 관리
var isRelocatingMode = false;
var relocatingTarget = null; // { photoId, numTextId, specTextIds }
var relocatingMapClickListener = null;

// DOM 요소 지연 캐싱 (Lazy DOM Cache) - 불필요한 반복 DOM 탐색을 방지하여 저사양 기기 성능 개선
var _domCache = {};
function getEl(id) {
  if (_domCache[id] === undefined) {
    _domCache[id] = document.getElementById(id) || null;
  }
  return _domCache[id];
}
// 모달 열기/닫기 등으로 DOM 구조가 바뀔 때 캐시 초기화
function clearDomCache(id) {
  if (id) { delete _domCache[id]; } else { _domCache = {}; }
}

// DXF 도면 렌더링 (방안 2: 줌 레벨 제한 없이 모든 축소 단계에서 항상 도면 표시)
var dxfGoogleFeaturesSource = [];
var DXF_RENDER_MIN_ZOOM = 0;

// 시설물 제원 포맷 및 입력 양식 설정 테이블 (엑셀 facility-config.js 우선 적용)
var FACILITY_CONFIG = (typeof window !== 'undefined' && window.FACILITY_CONFIG) ? window.FACILITY_CONFIG : {
  '참고사항': {
    title: '참고사항',
    layer: '참고사항_T',
    prefix: '',
    fields: [
      { id: 'memo', label: '메모 (참고 내용 입력)', type: 'text', placeholder: '참고 메모 입력', default: '' }
    ]
  },
  '가로등': {
    title: '가로등',
    layer: '가로등_T',
    prefix: '가로등',
    fields: [
      { id: 'type1', label: '종류', type: 'select', options: ['기본', '2등형', '기타'], default: '기본' },
      { id: 'type2', label: '재질', type: 'select', options: ['강관', '강판', '기타'], default: '강관' },
      { id: 'lightSource', label: '광원', type: 'select', options: ['LED', '고압나트륨', '기타'], default: 'LED' },
      { id: 'type3', label: '수량/높이', type: 'select', options: ['1', '2', '3', '4', '기타'], default: '1' }
    ]
  },
  '석축': {
    title: '석축',
    layer: '석축_T',
    prefix: '', // 석축 고정 제거하고 종류/최대높이/최소높이/폭
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['석축', '화강암', '기타'], default: '석축' },
      { id: 'maxH', label: '최대 높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'minH', label: '최소 높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'width', label: '폭', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '옹벽': {
    title: '옹벽',
    layer: '옹벽_T',
    prefix: '옹벽',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['중력식', '반중력식', '보강토', '기타'], default: '중력식' },
      { id: 'maxH', label: '최대 높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'minH', label: '최소 높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'width', label: '폭', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '절개면': {
    title: '절개면',
    layer: '절개면_T',
    prefix: '절개면',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['흙', '암사면', '혼합사면', '기타'], default: '흙' },
      { id: 'maxH', label: '최대 높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'minH', label: '최소 높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'gradient', label: '경사도', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '성토면': {
    title: '성토면',
    layer: '성토면_T',
    prefix: '성토면',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['흙', '암사면', '혼합사면', '기타'], default: '흙' },
      { id: 'maxH', label: '최대 높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'minH', label: '최소 높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'gradient', label: '경사도', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '배수암거': {
    title: '배수암거',
    layer: '배수암거_T',
    prefix: '배수암거',
    joinFormat: 'dimension/type/wing/sump',
    fields: [
      { id: 'width', label: '가로', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'height', label: '세로', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'type', label: '재질', type: 'select', options: ['콘크리트', '기타'], default: '콘크리트' },
      { id: 'wing', label: '날개벽', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'sump', label: '집수정', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '배수관': {
    title: '배수관',
    layer: '배수관_T',
    prefix: '배수관',
    fields: [
      { id: 'spec', label: '규격', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'type', label: '재질', type: 'select', options: ['흄관', 'PE', 'PVC', 'CSP', '기타'], default: '흄관' },
      { id: 'length', label: '연장', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'wing', label: '날개벽', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'sump', label: '집수정', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '측구': {
    title: '측구',
    layer: '측구_T',
    prefix: '측구',
    joinFormat: 'type/dimension',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['L형', 'U형', 'V형', '토사형', '옹벽형', '기타'], default: 'L형' },
      { id: 'width', label: '가로', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'height', label: '세로', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '중앙분리대': {
    title: '중앙분리대',
    layer: '중앙분리대_T',
    prefix: '중앙분리대',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['가드레일', '가드펜스', '가드파이프', '연석형', '기타'], default: '가드레일' },
      { id: 'material', label: '재질', type: 'select', options: ['탄소', '기타'], default: '탄소' },
      { id: 'width', label: '폭', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'height', label: '높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '차량방호시설': {
    title: '차량방호시설',
    layer: '차량방호_T',
    prefix: '차량방호',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['가드레일', '가드펜스', '가드파이프', '연석형', '기타'], default: '가드레일' },
      { id: 'material', label: '재질', type: 'select', options: ['탄소', '기타'], default: '탄소' },
      { id: 'height', label: '높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '낙석방지시설': {
    title: '낙석방지시설',
    layer: '낙석방지_T',
    prefix: '낙석방지',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['낙석방지책', '낙석방지망', '기타'], default: '낙석방지책' },
      { id: 'height', label: '높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '주의표지': {
    title: '주의표지',
    layer: '주의표지_T',
    prefix: '주의표지',
    fields: [
      { id: 'content', label: '내용', type: 'text', placeholder: '내용 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '측주', '편지', '부착', '복합', '문형식', '현수식', '기타'], default: '단주' }
    ]
  },
  '기타표지': {
    title: '기타표지',
    layer: '기타표지_T',
    prefix: '기타표지',
    fields: [
      { id: 'content', label: '내용', type: 'text', placeholder: '내용 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '측주', '편지', '부착', '복합', '문형식', '현수식', '기타'], default: '단주' }
    ]
  },
  '규제표지': {
    title: '규제표지',
    layer: '규제표지_T',
    prefix: '규제표지',
    fields: [
      { id: 'content', label: '내용', type: 'text', placeholder: '내용 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '측주', '편지', '부착', '복합', '문형식', '현수식', '기타'], default: '단주' }
    ]
  },
  '지시표지': {
    title: '지시표지',
    layer: '지시표지_T',
    prefix: '지시표지',
    fields: [
      { id: 'content', label: '내용', type: 'text', placeholder: '내용 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '측주', '편지', '부착', '복합', '문형식', '현수식', '기타'], default: '단주' }
    ]
  },
  '보조표지': {
    title: '보조표지',
    layer: '보조표지_T',
    prefix: '보조표지',
    fields: [
      { id: 'content', label: '내용', type: 'text', placeholder: '내용 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '측주', '편지', '부착', '복합', '문형식', '현수식', '기타'], default: '단주' }
    ]
  },
  '교통기타': {
    title: '교통기타',
    layer: '교통기타_T',
    prefix: '교통기타',
    fields: [
      { id: 'content', label: '내용', type: 'text', placeholder: '내용 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '측주', '편지', '부착', '복합', '문형식', '현수식', '기타'], default: '단주' }
    ]
  },
  '갈매기표지': {
    title: '갈매기표지',
    layer: '갈매기_T',
    prefix: '갈매기표지',
    fields: [
      { id: 'type', label: '구분', type: 'select', options: ['양면', '단면'], default: '양면' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '기타'], default: '단주' }
    ]
  },
  '도로반사경': {
    title: '도로반사경',
    layer: '도로반사경_T',
    prefix: '도로반사경',
    fields: [
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '기타'], default: '단주' },
      { id: 'count', label: '수량', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '주차장': {
    title: '주차장',
    layer: '주차장_T',
    prefix: '주차장',
    fields: []
  },
  'CCTV': {
    title: 'CCTV',
    layer: 'CCTV_T',
    prefix: 'CCTV',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['무인단속카메라', '과속카메라', '기타'], default: '무인단속카메라' },
      { id: 'count', label: '수량', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '새주소': {
    title: '새주소',
    layer: '새주소_T',
    prefix: '새주소',
    fields: [
      { id: 'content', label: '내용', type: 'text', placeholder: '내용 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '부착', '현수식', '기타'], default: '현수식' }
    ]
  },
  '전광표지': {
    title: '전광표지',
    layer: '전광표지_T',
    prefix: '전광표지',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['발광형', '반사형', '기타'], default: '발광형' },
      { id: 'style', label: '표출형식', type: 'select', options: ['문자식', '도형식', '차량제어식', '동영상식', '기타'], default: '문자식' },
      { id: 'support', label: '지주형식', type: 'select', options: ['현수식', '복주', '단주', '기타'], default: '현수식' }
    ]
  },
  '보안등': {
    title: '보안등',
    layer: '보안등_T',
    prefix: '보안등',
    fields: [
      { id: 'type1', label: '종류', type: 'select', options: ['기본', '2등형', '기타'], default: '기본' },
      { id: 'type2', label: '재질', type: 'select', options: ['강관', '강판', '기타'], default: '강관' },
      { id: 'lightSource', label: '광원', type: 'select', options: ['LED', '고압나트륨', '기타'], default: 'LED' },
      { id: 'type3', label: '수량/높이', type: 'select', options: ['1', '2', '3', '4', '기타'], default: '1' }
    ]
  },
  '신호등': {
    title: '신호등',
    layer: '신호등_T',
    prefix: '신호등',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['차량', '보행'], default: '차량' },
      { id: 'style', label: '형식', type: 'select', options: ['횡4', '횡3', '종2', '종2+잔유', '기타'], default: '횡4' },
      { id: 'count', label: '수량', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['측주', '단주', '기타'], default: '측주' },
      { id: 'pedestrianType', label: '보행등 구분', type: 'select', options: ['보행등무', '보행등', '기타'], default: '보행등무' },
      { id: 'pedestrianCount', label: '보행등 수량', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '과속방지턱': {
    title: '과속방지턱',
    layer: '과속방지턱_T',
    prefix: '',
    fields: [
      { id: 'style', label: '형식', type: 'select', options: ['과속방지턱', '이미지방', '기타'], default: '과속방지턱' },
      { id: 'material', label: '재질', type: 'select', options: ['아스팔트', '콘크리트', '기타'], default: '아스팔트' },
      { id: 'height', label: '높이', type: 'select', options: ['0.3', '0.2', '기타'], default: '0.3' }
    ]
  },
  '방음시설': {
    title: '방음시설',
    layer: '방음시설_T',
    prefix: '방음시설',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['흡음', '반사', '혼합', '기타'], default: '흡음' },
      { id: 'height', label: '높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '가로수': {
    title: '가로수',
    layer: '가로수_T',
    prefix: '가로수',
    fields: [
      { id: 'type', label: '수종', type: 'select', options: ['이팝', '기타'], default: '이팝' }
    ]
  },
  '통로박스': {
    title: '통로박스',
    layer: '통로박스_T',
    prefix: '통로박스',
    joinFormat: 'dimension/type/traffic',
    fields: [
      { id: 'width', label: '가로', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'height', label: '세로', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'type', label: '재질', type: 'select', options: ['RCB', '기타'], default: 'RCB' },
      { id: 'traffic', label: '통행제한', type: 'select', options: ['차량통행', '기타'], default: '차량통행' }
    ]
  },
  '과적검문소': {
    title: '과적검문소',
    layer: '과적검문소_T',
    prefix: '과적검문소',
    fields: [
      { id: 'type', label: '종류', type: 'text', placeholder: '종류 입력', default: '종류' }
    ]
  },
  '제설시설': {
    title: '제설시설',
    layer: '제설시설_T',
    prefix: '제설시설',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['제설함', '기타'], default: '제설함' }
    ]
  },
  '제설함': {
    title: '제설함',
    layer: '제설시설_T',
    prefix: '제설시설',
    fields: [
      { id: 'type', label: '종류', type: 'select', options: ['제설함', '기타'], default: '제설함' }
    ]
  },
  '정차대': {
    title: '정차대',
    layer: '정차대_T',
    prefix: '정차대',
    fields: [
      { id: 'type', label: '구분', type: 'select', options: ['대기소유', '대기소무', '기타'], default: '대기소유' }
    ]
  },
  '버스정류장': {
    title: '정류장',
    layer: '정류장_T',
    prefix: '정류장표지',
    fields: [
      { id: 'type', label: '구분', type: 'select', options: ['버스', '택시'], default: '버스' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '기타'], default: '단주' }
    ]
  },
  '택시정류장': {
    title: '정류장',
    layer: '정류장_T',
    prefix: '정류장표지',
    fields: [
      { id: 'type', label: '구분', type: 'select', options: ['택시', '버스'], default: '택시' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '기타'], default: '단주' }
    ]
  },
  '교량': {
    title: '교량',
    layer: '교량_T',
    prefix: '교량',
    joinFormat: 'bridgeName/material/dimension',
    fields: [
      { id: 'bridgeName', label: '교량명', type: 'text', placeholder: '교량명 입력', default: '' },
      { id: 'material', label: '재질', type: 'text', placeholder: '재질 입력', default: '종류' },
      { id: 'width', label: '폭', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' },
      { id: 'height', label: '높이', type: 'number', isNumber: true, placeholder: '숫자 입력', default: '' }
    ]
  },
  '터널': {
    title: '터널',
    layer: '터널_T',
    prefix: '터널',
    fields: [
      { id: 'height', label: '높이 (m)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' },
      { id: 'limitH', label: '통행제한높이 (m)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' },
      { id: 'lanes', label: '차로수', type: 'number', placeholder: '숫자 입력', default: '' },
      { id: 'drain', label: '배수시설 (배수시설유, 배수시설무, 기타)', type: 'select', options: ['배수시설유', '배수시설무', '기타'], default: '배수시설유' },
      { id: 'vent', label: '환기설비 (환기설비유, 환기설비무, 기타)', type: 'select', options: ['환기설비유', '환기설비무', '기타'], default: '환기설비유' },
      { id: 'light', label: '조명시설 (조명시설유, 조명시설무, 기타)', type: 'select', options: ['조명시설유', '조명시설무', '기타'], default: '조명시설유' },
      { id: 'fire', label: '소화설비 (소화설비유, 소화설비무, 기타)', type: 'select', options: ['소화설비유', '소화설비무', '기타'], default: '소화설비유' }
    ]
  },
  '육교': {
    title: '육교',
    layer: '육교_T',
    prefix: '육교',
    fields: [
      { id: 'limitH', label: '통행제한높이 (m)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' },
      { id: 'structure', label: '폭원 (구체, 계단, 기타)', type: 'select', options: ['구체', '계단', '기타'], default: '구체' },
      { id: 'lightInfo', label: '조명시설 종류 수량 (직접 입력)', type: 'text', placeholder: '조명 시설 종류 및 수량 입력', default: '' }
    ]
  },
  '지하차도': {
    title: '지하차도',
    layer: '지하차도_T',
    prefix: '지하차도',
    fields: [
      { id: 'name', label: '레이어명', type: 'text', default: '지하차도', readonly: true },
      { id: 'lightInfo', label: '조명시설 종류 수량 (직접 입력)', type: 'text', placeholder: '입력', default: '' },
      { id: 'fireInfo', label: '소화시설 종류 수량 (직접 입력)', type: 'text', placeholder: '입력', default: '' },
      { id: 'finish', label: '마감재 천정 벽체 (직접 입력)', type: 'text', placeholder: '입력', default: '' },
      { id: 'wallH', label: '옹벽 높이 (m)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' },
      { id: 'vent', label: '환기방식 (직접 입력)', type: 'text', placeholder: '입력', default: '' },
      { id: 'drain', label: '배수시설 (직접 입력)', type: 'text', placeholder: '입력', default: '' }
    ]
  },
  '지하보도': {
    title: '지하보도',
    layer: '지하보도_T',
    prefix: '지하보도',
    fields: [
      { id: 'name', label: '레이어명', type: 'text', default: '지하보도', readonly: true },
      { id: 'lightInfo', label: '조명시설 종류 수량 (직접 입력)', type: 'text', placeholder: '입력', default: '' },
      { id: 'fireInfo', label: '소화시설 종류 수량 (직접 입력)', type: 'text', placeholder: '입력', default: '' },
      { id: 'finish', label: '마감재 천정 벽체 (직접 입력)', type: 'text', placeholder: '입력', default: '' },
      { id: 'wallH', label: '옹벽 높이 (m)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' },
      { id: 'vent', label: '환기방식 (직접 입력)', type: 'text', placeholder: '입력', default: '' },
      { id: 'drain', label: '배수시설 (직접 입력)', type: 'text', placeholder: '입력', default: '' }
    ]
  },
  '오르막차로': {
    title: '오르막차로',
    layer: '오르막차로_T',
    prefix: '오르막차로',
    fields: [
      { id: 'lanes', label: '차로수', type: 'number', placeholder: '숫자 입력', default: '' },
      { id: 'width', label: '폭 (m)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' },
      { id: 'gradient', label: '경사 (%)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' }
    ]
  },
  '교차시설': {
    title: '교차시설',
    layer: '교차시설_T',
    prefix: '교차시설',
    fields: [
      { id: 'width', label: '폭 (m)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' },
      { id: 'height', label: '높이 (m)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' },
      { id: 'angle', label: '교차각도 (°)', type: 'number', mode: 'decimal', placeholder: '숫자 입력', default: '' }
    ]
  },
  '도로': {
    title: '도로',
    layer: '도로_T',
    prefix: '',
    fields: [
      { id: 'material', label: '포장재질 (아스팔트, 콘크리트, 비포장, 기타)', type: 'select', options: ['아스팔트', '콘크리트', '비포장', '기타'], default: '아스팔트' },
      { id: 'lanes', label: '차선수 (1, 2, 3, 4, 기타)', type: 'select', options: ['1', '2', '3', '4', '기타'], default: '2' }
    ]
  },
  '도로표지': {
    title: '도로표지',
    layer: '도로표지_T',
    prefix: '도로표지',
    fields: [
      { id: 'direction', label: '방향', type: 'select', options: ['방향', '이정', '안내', '예고', '기타'], default: '방향' },
      { id: 'content', label: '내용', type: 'text', placeholder: '내용 직접 입력', default: '' },
      { id: 'support', label: '지주형식', type: 'select', options: ['단주', '복주', '측주', '편지', '부착', '현수식', '기타'], default: '단주' }
    ]
  },
  '고가도로': {
    title: '고가도로',
    layer: '고가도로_T',
    prefix: '고가도로',
    fields: [
      { id: 'light', label: '조명시설종류수량', type: 'text', placeholder: '조명 종류 및 수량 입력', default: '' },
      { id: 'noise', label: '방음시설종류 (흡음, 반사, 혼합, 기타)', type: 'select', options: ['흡음', '반사', '혼합', '기타'], default: '흡음' }
    ]
  },
  '통신주': {
    title: '통신주',
    layer: '통신주_T',
    prefix: '통신주',
    fields: []
  },
  '전력주': {
    title: '전력주',
    layer: '전력주_T',
    prefix: '전력주',
    fields: []
  },
  '게시판': {
    title: '게시판',
    layer: '게시판_T',
    prefix: '게시판',
    fields: []
  },
  '변압기': {
    title: '변압기',
    layer: '변압기_T',
    prefix: '변압기',
    fields: []
  },
  '횡단보도': {
    title: '횡단보도',
    layer: '횡단보도_T',
    prefix: '횡단보도',
    fields: []
  },
  '안전지대': {
    title: '안전지대',
    layer: '안전지대_T',
    prefix: '안전지대',
    fields: []
  },
  '가로등제어기': {
    title: '가로등제어기',
    layer: '가로등제어기_T',
    prefix: '가로등제어기',
    fields: []
  },
  '신호등제어기': {
    title: '신호등제어기',
    layer: '신호등제어기_T',
    prefix: '신호등제어기',
    fields: []
  },
  '기타제어기': {
    title: '기타제어기',
    layer: '기타제어기_T',
    prefix: '기타제어기',
    fields: []
  },
  '화단': {
    title: '화단',
    layer: '화단_T',
    prefix: '화단',
    fields: []
  },
  '미끄럼방지시설': {
    title: '미끄럼방지시설',
    layer: '미끄럼방지_T',
    prefix: '미끄럼방지',
    fields: []
  },
  '자전거도로': {
    title: '자전거도로',
    layer: '자전거도로_T',
    prefix: '자전거도로',
    fields: []
  },
  '그늘막': {
    title: '그늘막',
    layer: '그늘막_T',
    prefix: '그늘막',
    fields: []
  }
};




var fileListScreen = null;
var viewerScreen = null;
var viewerUI = null;
var fileList = null;
var localFileInput = null;
var loadingEl = null;
var slideMenu = null;
var menuOverlay = null;
var mapTypeSelector = null;
var editingPhotoId = null;
var editingTextId = null;
var imageSizeSetting = safeGetStorage('dmap:imageSize', '2MB') || '2MB';
// var exportInfo = null; // [0923_01] 내보내기 제거됨 - 내부저장소 직접 저장 전환
var mapBindingsDone = false; // ensureMap에서 map 의존 바인딩 1회만 수행
/** DXF에 참조된 이미지: { id, x, y, fileName, file?: File }. 파란원으로 표시, 클릭 시 뷰어. 내보내기에는 미포함. */
var dxfImageRefs = [];
var dxfImageMarkers = [];
var editingDxfImageRef = null; // 참조 이미지 뷰어 표시 중인 ref (사진 모달 재사용)
var dxfImageObjectUrl = null; // 참조 이미지 object URL (닫을 때 revoke)
var currentLocationMarker = null; // 현재위치 버튼으로 표시한 마커 (지도 터치 시 제거)
var currentLocationClickListener = null; // 지도 클릭 시 마커 제거용 리스너

// 다중 사진(subPhotos) 관련 전역 변수
var isAddingSubPhoto = false; // 사진추가 모드 여부 (true이면 camera-input change 시 서브 사진 추가)
var subPhotoObjectUrls = []; // 썸네일 표시용 object URL 캐시
var pendingStreetlightSubPhotos = []; // [{ subIndex, fileName, blob }] 객체감지 조사 시 임시 추가사진 배열

// 이미지 뷰어 상태
var imageViewerPhotos = []; // [{ blob, fileName }] 현재 뷰어에 표시할 이미지 목록
var imageViewerIndex = 0; // 현재 표시 중인 인덱스
var imageViewerObjectUrl = null; // 현재 뷰어에 표시 중인 object URL

// 오프라인 / 온라인 상태 배너 동기화 및 리스너 등록
var _wasOfflineBannerShown = false;
function updateOfflineStatusBanner() {
  var banner = document.getElementById('offline-status-banner');
  var isOffline = (typeof navigator !== 'undefined' && navigator.onLine === false);
  if (banner) {
    banner.style.display = isOffline ? 'block' : 'none';
  }
  if (isOffline) {
    _wasOfflineBannerShown = true;
  } else if (_wasOfflineBannerShown) {
    _wasOfflineBannerShown = false;
    if (typeof showToast === 'function') {
      showToast('🌐 인터넷 연결이 복구되었습니다.');
    }
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', updateOfflineStatusBanner);
  window.addEventListener('offline', updateOfflineStatusBanner);
  document.addEventListener('DOMContentLoaded', updateOfflineStatusBanner);

  // 오프라인 상태에서 Google Maps SDK 로드 실패 시 복구/백업 안내 및 기존 작업 ZIP 백업 지원
  window.handleMapsLoadError = function () {
    fileListScreen = fileListScreen || document.getElementById('file-list-screen');
    loadingEl = loadingEl || document.getElementById('loading');
    if (typeof showLoading === 'function') showLoading(false);
    updateOfflineStatusBanner();

    var notice = document.getElementById('offline-boot-notice');
    if (notice) {
      notice.style.display = 'block';
      notice.classList.remove('hidden');
    }

    var retryBtn = document.getElementById('offline-retry-btn');
    if (retryBtn && !retryBtn._offlineBound) {
      retryBtn._offlineBound = true;
      retryBtn.addEventListener('click', function () {
        window.location.reload();
      });
    }

    var initPromise = (window.localStore && typeof window.localStore.init === 'function')
      ? window.localStore.init().catch(function () {})
      : Promise.resolve();

    var zipBtn = document.getElementById('offline-zip-backup-btn');
    if (zipBtn && !zipBtn._offlineBound) {
      zipBtn._offlineBound = true;
      zipBtn.addEventListener('click', async function () {
        if (zipBtn.disabled) return;
        zipBtn.disabled = true;
        try {
          await initPromise;
          if (!window.localStore) {
            alert('로컬 저장소 모듈을 초기화할 수 없습니다.');
            return;
          }
          var lastDxf = safeGetStorage('dmap:lastDxfFile', '');
          if (!lastDxf && typeof window.localStore.listProjects === 'function') {
            try {
              var projList = await window.localStore.listProjects();
              if (Array.isArray(projList) && projList.length > 0 && projList[0] && projList[0].dxfFile) {
                lastDxf = projList[0].dxfFile;
              }
            } catch (e) {}
          }
          if (!lastDxf) {
            alert('백업할 최근 작업 도면 기록을 찾을 수 없습니다.');
            return;
          }
          var res = await Promise.all([
            window.localStore.loadProject(lastDxf),
            window.localStore.loadPhotos(lastDxf)
          ]);
          var proj = res[0] || {};
          var loadedPhotos = res[1] || [];
          dxfFileName = dxfFileFullName = lastDxf;
          texts = Array.isArray(proj.texts) ? proj.texts : [];
          photos = Array.isArray(loadedPhotos) ? loadedPhotos : [];
          manualGrayGroups = {};
          (Array.isArray(proj.manualGrayGroups) ? proj.manualGrayGroups : []).forEach(function (gk) {
            if (gk) manualGrayGroups[String(gk)] = true;
          });
          manualGrayCategories = {};
          (Array.isArray(proj.manualGrayCategories) ? proj.manualGrayCategories : []).forEach(function (cn) {
            if (cn) manualGrayCategories[String(cn)] = true;
          });
          syncGlobalCollections();
          await exportCurrentProjectZip();
        } catch (err) {
          console.error('[handleMapsLoadError] 오프라인 ZIP 백업 오류:', err);
          alert('오프라인 ZIP 백업 중 오류가 발생했습니다: ' + (err && err.message ? err.message : err));
        } finally {
          zipBtn.disabled = false;
        }
      });
    }
  };
}

/**
 * Google Maps API 로드 후 콜백. 지도는 생성하지 않고 DOM/UI만 준비 (지도는 뷰어 표시 시 ensureMap에서 생성).
 */
function initMap() {
  fileListScreen = document.getElementById('file-list-screen');
  viewerScreen = document.getElementById('viewer-screen');
  viewerUI = document.getElementById('viewer-ui');
  fileList = document.getElementById('file-list');
  localFileInput = document.getElementById('local-file-input');
  loadingEl = document.getElementById('loading');
  slideMenu = document.getElementById('slide-menu');
  menuOverlay = document.getElementById('menu-overlay');
  mapTypeSelector = document.getElementById('map-type-selector');
  contextMenuEl = document.getElementById('context-menu');

  var offlineNotice = document.getElementById('offline-boot-notice');
  if (offlineNotice) offlineNotice.style.display = 'none';
  updateOfflineStatusBanner();

  var crsEl = document.getElementById('menu-map-type-crs');
  if (crsEl) {
    var C = window.DMAP_CONFIG || {};
    crsEl.textContent = C.DXF_CRS ? '(' + C.DXF_CRS + ')' : '';
  }

  if (window.localStore && window.localStore.init) {
    window.localStore.init().then(function () {
      tryAutoLoadLastProject();
    }).catch(function () {
      showFileList();
    });
  } else {
    showFileList();
  }
  // 저장된 좌표계 적용
  if (currentCrs && window.DxfToGeoJSON && window.DxfToGeoJSON.setCrs) {
    window.DxfToGeoJSON.setCrs(currentCrs);
  }
  bindPhotoModal();
  bindTextModal();
  bindImageSizeModal();
  bindUI();
  bindDeleteDataModal();
  bindCrsModal();
  bindConsoleModal();
  updateCrsDisplay();
  console.log('new_dmap: API 로드 완료 (지도는 뷰어 표시 시 생성)');
}

/**
 * 뷰어가 표시된 상태에서 지도가 없으면 생성하고 map 의존 바인딩 1회 수행.
 * VMAP처럼 컨테이너가 보이는 시점에만 지도를 만들어 타일 미로드 방지.
 */
function ensureMap() {
  if (map) {
    if (!mapBindingsDone) {
      bindMapLongPress();
      bindContextMenu();
      bindContextMenuCloseOnMap();
      bindScaleDisplay();
      bindDoubleTapZoom();
      bindDxfDataLayerClick();
      bindDxfTextModal();
      mapBindingsDone = true;
    }
    return;
  }
  if (!window.google || !window.google.maps) {
    console.error('new_dmap: Google Maps API가 로드되지 않았습니다. config.js API 키와 실행 환경(http 서버)을 확인하세요.');
    return;
  }
  var C = window.DMAP_CONFIG || {};
  var lat0 = C.MAP_ORIGIN_LAT != null ? C.MAP_ORIGIN_LAT : 36.3;
  var lng0 = C.MAP_ORIGIN_LNG != null ? C.MAP_ORIGIN_LNG : 127.8;
  var blankStyle = C.BLANK_MAP_STYLE || [];

  var mapEl = document.getElementById('map');
  if (!mapEl) {
    console.error('new_dmap: #map 요소 없음');
    return;
  }
  var rect = mapEl.getBoundingClientRect();
  console.log('new_dmap: #map 크기 (지도 생성 시점)', rect.width, 'x', rect.height);

  map = new google.maps.Map(mapEl, {
    zoom: 16,
    center: { lat: lat0, lng: lng0 },
    mapTypeControl: false,
    fullscreenControl: false,
    streetViewControl: false,
    zoomControl: false,
    scaleControl: false,
    rotateControl: false,
    tilt: 0,
    gestureHandling: 'greedy',
    disableDefaultUI: true,
    clickableIcons: false,
    animation: google.maps.Animation.NONE,
    backgroundColor: '#f5f5f5',
    disableDoubleClickZoom: true,
    styles: blankStyle
  });

  // VMAP 참고: 브이월드 타일 레이어 등록 (도로/위성에서 구글·브이월드 선택 가능)
  var vworldRoadmapType = new google.maps.ImageMapType({
    getTileUrl: function (coord, zoom) {
      return 'https://xdworld.vworld.kr/2d/Base/service/' + zoom + '/' + coord.x + '/' + coord.y + '.png';
    },
    tileSize: new google.maps.Size(256, 256),
    name: '브이월드일반',
    maxZoom: 19
  });
  var vworldSatelliteType = new google.maps.ImageMapType({
    getTileUrl: function (coord, zoom) {
      return 'https://xdworld.vworld.kr/2d/Satellite/service/' + zoom + '/' + coord.x + '/' + coord.y + '.jpeg';
    },
    tileSize: new google.maps.Size(256, 256),
    name: '브이월드영상',
    maxZoom: 19
  });
  map.mapTypes.set('브이월드일반', vworldRoadmapType);
  map.mapTypes.set('브이월드영상', vworldSatelliteType);

  // 온라인 초기 실행 시 구글맵 지연 서브모듈(Marker/Polyline/Polygon) 사전 예열 -> 오프라인 음영지역 진입 후에도 정상 작동
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    try {
      var _warmPos = { lat: lat0, lng: lng0 };
      if (google.maps.Marker) {
        var _warmMarker = new google.maps.Marker({ position: _warmPos, map: null });
        _warmMarker.setMap(null);
      }
      if (google.maps.Polyline) {
        var _warmLine = new google.maps.Polyline({ path: [_warmPos], map: null });
        _warmLine.setMap(null);
      }
      if (google.maps.Polygon) {
        var _warmPoly = new google.maps.Polygon({ paths: [[_warmPos]], map: null });
        _warmPoly.setMap(null);
      }
    } catch (warmErr) {
      console.warn('[ensureMap] 오프라인 대비 서브모듈 예열 건너뜀:', warmErr);
    }
  }

  bindMapLongPress();
  bindContextMenu();
  bindContextMenuCloseOnMap();
  bindScaleDisplay();
  bindDoubleTapZoom();
  bindDxfDataLayerClick();
  bindDxfTextModal();
  map.addListener('idle', function () {
    _lastDynamicCenter = null;
    updateDynamicMapData();
  });
  map.addListener('center_changed', scheduleDynamicMapDataUpdate);
  mapBindingsDone = true;
  console.log('new_dmap: 지도 생성 완료 (뷰어 표시 후, 배경 없음 기본)');
}

function isIOSDevice() {
  if (window.localFs && typeof window.localFs.isIOS === 'function') {
    return window.localFs.isIOS();
  }
  return /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

var _iosOrientationPermRequested = false;
var _iosBackupNoticeShown = false;

function requestIOSOrientationPermissionIfNeeded() {
  if (_iosOrientationPermRequested) return;
  if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
    _iosOrientationPermRequested = true;
    try {
      DeviceOrientationEvent.requestPermission().then(function (state) {
        if (state === 'granted' && fastCameraOrientationHandler) {
          window.removeEventListener('deviceorientation', fastCameraOrientationHandler, true);
          window.addEventListener('deviceorientation', fastCameraOrientationHandler, true);
        }
      }).catch(function () {});
    } catch (e) {}
  }
}

function bindUI() {
  if (localFileInput) {
    // iOS Safari에서는 캐드 앱 미설치 시 accept=".dxf"로 인해 .dxf 파일이 회색 비활성화되므로 iOS에서만 제한 완화
    if (isIOSDevice()) {
      localFileInput.removeAttribute('accept');
    }
    localFileInput.addEventListener('change', function (e) {
      var file = e.target && e.target.files[0];
      if (file) {
        if (!/\.dxf$/i.test(file.name || '')) {
          alert('DXF 도면 파일(.dxf)을 선택해 주세요.');
          e.target.value = '';
          return;
        }
        pendingLoadFile = file;
        pendingLoadFolderFiles = null;
        showCrsModal();
      }
      e.target.value = '';
    });
  }
  var folderInput = document.getElementById('folder-input');
  if (folderInput) {
    // iOS Safari는 webkitdirectory 폴더 선택 미지원 -> iOS에서는 다중 파일 선택(DXF+이미지 동시 선택)으로 자동 전환
    if (isIOSDevice()) {
      folderInput.removeAttribute('webkitdirectory');
      folderInput.removeAttribute('directory');
    }
    folderInput.addEventListener('change', function (e) {
      var files = e.target && e.target.files;
      if (files && files.length) {
        pendingLoadFile = null;
        pendingLoadFolderFiles = files;
        showCrsModal();
      }
      e.target.value = '';
    });
  }

  document.getElementById('hamburger-btn').addEventListener('click', function () {
    slideMenu.classList.add('active');
    menuOverlay.classList.add('active');
    updateStorageFolderMenuLabel();
    if (typeof console !== 'undefined' && console.log) {
      var items = document.querySelectorAll('#slide-menu .slide-menu-item');
      var list = [];
      for (var i = 0; i < items.length; i++) {
        var el = items[i];
        list.push((el.id || '(no id)') + ': ' + (el.textContent || '').trim().slice(0, 30));
      }
      console.log('[new_dmap] 슬라이드 메뉴 항목 (' + items.length + '개):', list);
    }
  });
  menuOverlay.addEventListener('click', function () {
    slideMenu.classList.remove('active');
    menuOverlay.classList.remove('active');
    if (mapTypeSelector) mapTypeSelector.classList.remove('show');
    if (contextMenuEl) contextMenuEl.classList.remove('active');
  });

  // 상단 파일명/폴더 표시 클릭 시: 카메라 모드 배지 터치 시 모드 전환, 그 외 영역 터치 시 저장 폴더 설정 호출
  var fileNameDisplay = document.getElementById('file-name-display');
  if (fileNameDisplay) {
    fileNameDisplay.addEventListener('click', function (e) {
      if (e.target && e.target.closest('#top-camera-mode-badge')) {
        toggleCameraMode();
        return;
      }
      handleStorageFolderSetting();
    });
  }

  document.getElementById('menu-back-to-list').addEventListener('click', function () {
    slideMenu.classList.remove('active');
    menuOverlay.classList.remove('active');
    showFileList();
  });
  document.getElementById('menu-map-type').addEventListener('click', function () {
    slideMenu.classList.remove('active');
    menuOverlay.classList.remove('active');
    if (mapTypeSelector) mapTypeSelector.classList.toggle('show');
  });
  document.getElementById('menu-toggle-photo-number').addEventListener('click', function () {
    showPhotoNumberToggle = !showPhotoNumberToggle;
    safeSetStorage('dmap:showPhotoNumber', showPhotoNumberToggle);
    updateToggleStatuses();
    drawTextMarkers();
    showToast('번호보기: ' + (showPhotoNumberToggle ? '켜짐' : '꺼짐'));
  });

  document.getElementById('menu-toggle-spec-text').addEventListener('click', function () {
    showSpecTextToggle = !showSpecTextToggle;
    safeSetStorage('dmap:showSpecText', showSpecTextToggle);
    updateToggleStatuses();
    drawTextMarkers();
    showToast('제원보기: ' + (showSpecTextToggle ? '켜짐' : '꺼짐'));
  });

  var menuToggleSurveyedGray = document.getElementById('menu-toggle-surveyed-gray');
  if (menuToggleSurveyedGray) {
    menuToggleSurveyedGray.addEventListener('click', function () {
      surveyedGrayVisible = !surveyedGrayVisible;
      safeSetStorage('dmap:surveyedGray', surveyedGrayVisible);
      var grayCb = document.getElementById('obj-vis-surveyed-gray');
      if (grayCb) grayCb.checked = surveyedGrayVisible;
      updateToggleStatuses();
      refreshAllPhotoMarkerIcons();
      refreshAllSurveyedStylesOnMap();
      showToast('회색표시: ' + (surveyedGrayVisible ? '켜짐' : '꺼짐'));
    });
  }

  var menuPolygonGrayBtn = document.getElementById('menu-polygon-gray');
  if (menuPolygonGrayBtn) {
    menuPolygonGrayBtn.addEventListener('click', function () {
      slideMenu.classList.remove('active');
      menuOverlay.classList.remove('active');
      startPolygonGrayMode();
    });
  }

  function updateToggleStatuses() {
    var pNumEl = document.getElementById('menu-photo-number-status');
    var pSpecEl = document.getElementById('menu-spec-text-status');
    var pGrayEl = document.getElementById('menu-surveyed-gray-status');
    if (pNumEl) pNumEl.textContent = '(' + (showPhotoNumberToggle ? '켜짐' : '꺼짐') + ')';
    if (pSpecEl) pSpecEl.textContent = '(' + (showSpecTextToggle ? '켜짐' : '꺼짐') + ')';
    if (pGrayEl) pGrayEl.textContent = '(' + (surveyedGrayVisible ? '켜짐' : '꺼짐') + ')';
  }

  window.updateToggleStatuses = updateToggleStatuses;

  // 초기 로딩 시점에 상태 레이블 반영
  updateToggleStatuses();

  var menuImageSize = document.getElementById('menu-image-size');
  if (menuImageSize) {
    menuImageSize.addEventListener('click', function () {
      slideMenu.classList.remove('active');
      menuOverlay.classList.remove('active');
      showImageSizeModal();
    });
  }

  var menuExportZip = document.getElementById('menu-export-zip');
  if (menuExportZip) {
    menuExportZip.addEventListener('click', function () {
      slideMenu.classList.remove('active');
      menuOverlay.classList.remove('active');
      exportCurrentProjectZip();
    });
  }

  var menuDeleteData = document.getElementById('menu-delete-data');
  if (menuDeleteData) {
    menuDeleteData.addEventListener('click', function () {
      slideMenu.classList.remove('active');
      menuOverlay.classList.remove('active');
      showDeleteDataModal();
    });
    if (typeof console !== 'undefined' && console.log) console.log('[new_dmap] 자료 삭제 메뉴 바인딩 완료 (menu-delete-data)');
  } else {
    if (typeof console !== 'undefined' && console.warn) console.warn('[new_dmap] menu-delete-data 요소를 찾을 수 없음. 슬라이드 메뉴 항목 수:', document.querySelectorAll('#slide-menu .slide-menu-item').length);
  }

  var toggleObjectVisibilityBtn = document.getElementById('menu-toggle-object-visibility');
  if (toggleObjectVisibilityBtn) {
    toggleObjectVisibilityBtn.addEventListener('click', function () {
      slideMenu.classList.remove('active');
      menuOverlay.classList.remove('active');
      showObjectVisibilityModal();
    });
  }

  var objVisModal = getEl('object-visibility-modal');
  var objVisClose = document.getElementById('object-visibility-close');
  var objVisRed = document.getElementById('obj-vis-red');
  var objVisBlue = document.getElementById('obj-vis-blue');
  var objVisText = document.getElementById('obj-vis-text');
  var objVisSurveyedGray = document.getElementById('obj-vis-surveyed-gray');
  if (objVisClose) objVisClose.addEventListener('click', hideObjectVisibilityModal);
  if (objVisModal) {
    objVisModal.addEventListener('click', function (e) {
      if (e.target === objVisModal) hideObjectVisibilityModal();
    });
  }
  function syncObjectVisibilityFromCheckboxes() {
    var prevRed = photoMarkersVisible;
    var prevBlue = dxfImageMarkersVisible;
    var prevText = dxfTextVisible;
    var prevGray = surveyedGrayVisible;

    photoMarkersVisible = objVisRed ? objVisRed.checked : true;
    dxfImageMarkersVisible = objVisBlue ? objVisBlue.checked : true;
    dxfTextVisible = objVisText ? objVisText.checked : true;
    surveyedGrayVisible = objVisSurveyedGray ? objVisSurveyedGray.checked : true;
    safeSetStorage('dmap:surveyedGray', surveyedGrayVisible);

    var otherChanged = (prevRed !== photoMarkersVisible) || (prevBlue !== dxfImageMarkersVisible) || (prevText !== dxfTextVisible);
    if (prevGray !== surveyedGrayVisible) {
      updateToggleStatuses();
      refreshAllPhotoMarkerIcons();
      if (!otherChanged) {
        refreshAllSurveyedStylesOnMap();
        return;
      }
    }
    applyObjectVisibility();
  }
  if (objVisRed) objVisRed.addEventListener('change', syncObjectVisibilityFromCheckboxes);
  if (objVisBlue) objVisBlue.addEventListener('change', syncObjectVisibilityFromCheckboxes);
  if (objVisText) objVisText.addEventListener('change', syncObjectVisibilityFromCheckboxes);
  if (objVisSurveyedGray) objVisSurveyedGray.addEventListener('change', syncObjectVisibilityFromCheckboxes);
  bindObjectGrayModalControls();

  // 기존 menu-crs 및 file-crs-btn 이벤트 핸들러 제거 (HTML에서 삭제됨)

  var menuConsoleBtn = document.getElementById('menu-console');
  if (menuConsoleBtn) {
    menuConsoleBtn.addEventListener('click', function () {
      slideMenu.classList.remove('active');
      menuOverlay.classList.remove('active');
      toggleVConsole();
    });
  }

  // [0923_01] 내보내기 모달 이벤트 리스너 제거됨 - 내부저장소 직접 저장 방식으로 전환
  // 저장 폴더 메뉴 초기화 (폴더명 표시) 및 전용 모달 바인딩
  updateStorageFolderMenuLabel();
  updateCameraModeMenuLabel();
  bindFastCameraEvents();
  bindStorageSetupModal();

  document.getElementById('zoom-fit').addEventListener('click', fitDxfToView);
  document.getElementById('zoom-in').addEventListener('click', function () {
    if (map) map.setZoom((map.getZoom() || 16) + 1);
  });
  document.getElementById('zoom-out').addEventListener('click', function () {
    if (map) map.setZoom(Math.max(1, (map.getZoom() || 16) - 1));
  });

  var currentLocationBtn = document.getElementById('current-location-btn');
  if (currentLocationBtn) {
    currentLocationBtn.addEventListener('click', function () {
      if (!navigator.geolocation) {
        alert('이 기기에서는 위치를 사용할 수 없습니다.');
        return;
      }
      ensureMap();
      if (!map) return;
      showToast('현재 위치를 실시간 측정 중입니다...');
      navigator.geolocation.getCurrentPosition(
        function (pos) {
          var lat = pos.coords.latitude;
          var lng = pos.coords.longitude;
          if (currentLocationMarker) {
            currentLocationMarker.setMap(null);
            currentLocationMarker = null;
          }
          if (currentLocationClickListener) {
            google.maps.event.removeListener(currentLocationClickListener);
            currentLocationClickListener = null;
          }
          var gpsSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">' +
            '<circle cx="14" cy="14" r="12" fill="rgba(26,115,232,0.22)"/>' +
            '<circle cx="14" cy="14" r="7" fill="#1A73E8" stroke="#FFFFFF" stroke-width="2.5"/></svg>';
          currentLocationMarker = new google.maps.Marker({
            map: map,
            position: { lat: lat, lng: lng },
            title: '현재 위치',
            icon: {
              url: 'data:image/svg+xml,' + encodeURIComponent(gpsSvg),
              scaledSize: new google.maps.Size(28, 28),
              anchor: new google.maps.Point(14, 14)
            }
          });
          map.panTo({ lat: lat, lng: lng });
          currentLocationClickListener = map.addListener('click', function () {
            if (currentLocationMarker) {
              currentLocationMarker.setMap(null);
              currentLocationMarker = null;
            }
            if (currentLocationClickListener) {
              google.maps.event.removeListener(currentLocationClickListener);
              currentLocationClickListener = null;
            }
          });
        },
        function (err) {
          var code = err && err.code;
          if (code === 1) {
            alert('위치 권한이 거부되었습니다. 브라우저 설정에서 이 사이트의 위치 권한을 허용해 주세요.');
          } else if (code === 2) {
            alert('현재 위치 신호를 찾을 수 없습니다. 실내·산간 등 음영지역에서는 신호가 약할 수 있으니 잠시 후 다시 시도해 주세요.');
          } else if (code === 3) {
            alert('GPS 수신 시간이 초과되었습니다. 오프라인·음영지역에서는 위성 수신에 시간이 더 걸릴 수 있으니 탁 트인 곳에서 다시 시도해 주세요.');
          } else {
            alert('위치를 가져올 수 없습니다. 기기의 GPS(위치) 설정과 권한을 확인하세요.');
          }
        },
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 }
      );
    });
  }

  if (mapTypeSelector) {
    mapTypeSelector.querySelectorAll('button[data-type]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var type = this.getAttribute('data-type');
        setMapType(type);
        mapTypeSelector.querySelectorAll('button[data-type]').forEach(function (b) { b.classList.remove('active'); });
        this.classList.add('active');
        mapTypeSelector.classList.remove('show');
      });
    });
  }


}

/**
 * ADMAP과 동일: 현재 화면 가로 폭을 미터 단위로 표시.
 * 거리 계산: 지도 bounds(NE, SW)의 경도 차이(도) × 해당 위도에서 1도 경도당 미터(111320×cos(위도)).
 * 위도 1도 ≈ 111320m, 경도 1도 ≈ 111320×cos(위도)m 이므로, 가로 폭(m) = (NE.lng - SW.lng) × 111320 × cos(중심위도).
 */
function updateScaleDisplay() {
  var el = document.getElementById('scale-display');
  if (!el || !map) return;
  var bounds = map.getBounds();
  if (!bounds) { el.textContent = '—'; return; }
  var ne = bounds.getNorthEast();
  var sw = bounds.getSouthWest();
  var centerLat = (ne.lat() + sw.lat()) / 2;
  var latRad = (centerLat * Math.PI) / 180;
  var metersPerDegLng = 111320 * Math.cos(latRad);
  var widthMeters = (ne.lng() - sw.lng()) * metersPerDegLng;
  if (widthMeters >= 1000) {
    el.textContent = (widthMeters / 1000).toFixed(1) + 'km';
  } else if (widthMeters >= 10) {
    el.textContent = widthMeters.toFixed(0) + 'm';
  } else if (widthMeters >= 1) {
    el.textContent = widthMeters.toFixed(1) + 'm';
  } else {
    el.textContent = (widthMeters * 100).toFixed(0) + 'cm';
  }
}

function bindScaleDisplay() {
  if (!map) return;
  google.maps.event.addListener(map, 'idle', updateScaleDisplay);
  
  var lastUpdateScaleTime = 0;
  var scaleTimer = null;
  
  google.maps.event.addListener(map, 'bounds_changed', function () {
    var now = Date.now();
    if (now - lastUpdateScaleTime >= 200) {
      lastUpdateScaleTime = now;
      updateScaleDisplay();
    } else {
      if (scaleTimer) clearTimeout(scaleTimer);
      scaleTimer = setTimeout(function () {
        lastUpdateScaleTime = Date.now();
        updateScaleDisplay();
      }, 200);
    }
  });
  updateScaleDisplay();
}

/** 더블탭 시 해당 위치를 중심으로 화면 가로 폭 50m가 되도록 확대/축소 (ADMAP defaultZoomRange 50m) */
var lastTapTime = 0;
var lastTapLatLng = null;
var doubleTapDelayMs = 300;
var doubleTapMaxDistM = 8;

function bindDoubleTapZoom() {
  if (!map) return;
  google.maps.event.addListener(map, 'click', function (e) {
    if (isPolygonGrayMode || isRelocatingMode) return;
    var latLng = e.latLng;
    if (!latLng) return;
    var now = Date.now();
    var isDoubleTap = lastTapTime && (now - lastTapTime) < doubleTapDelayMs && lastTapLatLng &&
      getLatLngDistanceM(lastTapLatLng, latLng) < doubleTapMaxDistM;
    if (isDoubleTap) {
      lastTapTime = 0;
      lastTapLatLng = null;
      zoomMapTo50mAt(latLng);
      return;
    }
    lastTapTime = now;
    lastTapLatLng = latLng;
  });
}



function zoomMapTo50mAt(latLng) {
  if (!map || !latLng) return;
  var lat = (latLng.lat && latLng.lat()) ? latLng.lat() : latLng.lat;
  var lng = (latLng.lng && latLng.lng()) ? latLng.lng() : latLng.lng;
  var latRad = (lat * Math.PI) / 180;
  var lngSpan = 50 / (111320 * Math.cos(latRad));
  var half = lngSpan / 2;
  var bounds = new google.maps.LatLngBounds(
    new google.maps.LatLng(lat - 1e-5, lng - half),
    new google.maps.LatLng(lat + 1e-5, lng + half)
  );
  map.fitBounds(bounds);
}

function showLoading(show) {
  if (loadingEl) loadingEl.classList.toggle('active', !!show);
  if (show) {
    document.body.style.pointerEvents = 'none';
  } else {
    document.body.style.pointerEvents = '';
  }
}

// [0923_01] 내보내기 관련 함수 제거됨 - 내부저장소 직접 저장 방식으로 전환

// [V02] 폴더 선택으로 도면을 열었을 때 사용자가 선택한 원본 폴더명 추적
var lastLoadedInputFolderName = '';
var storageSetupModalBound = false;

function closeStorageSetupModal() {
  var modal = document.getElementById('storage-setup-modal');
  if (modal) modal.classList.remove('active');
}

function bindStorageSetupModal() {
  if (storageSetupModalBound) return;
  var modal = document.getElementById('storage-setup-modal');
  if (!modal) return;
  storageSetupModalBound = true;

  var closeBtn = document.getElementById('storage-setup-close');
  var laterBtn = document.getElementById('storage-setup-later-btn');
  var grantBtn = document.getElementById('storage-setup-grant-btn');
  var pickBtn = document.getElementById('storage-setup-pick-btn');

  if (closeBtn) closeBtn.addEventListener('click', closeStorageSetupModal);
  if (laterBtn) laterBtn.addEventListener('click', closeStorageSetupModal);
  modal.addEventListener('click', function (e) {
    if (e.target === modal) closeStorageSetupModal();
  });

  if (grantBtn) {
    grantBtn.addEventListener('click', function () {
      if (!window.localFs || typeof window.localFs.requestExistingBasePermission !== 'function') return;
      var drawingNameClean = (dxfFileName || '도면').replace(/\.[^/.]+$/, '').trim();
      // ★ 안드로이드 크롬 터치 제스처 보존을 위해 첫 줄에서 즉시 호출!
      window.localFs.requestExistingBasePermission(dxfFileFullName).then(function (ok) {
        if (ok) {
          if (lastLoadedInputFolderName) lastLoadedInputFolderName = '';
          closeStorageSetupModal();
          updateFileNameDisplay();
          updateStorageFolderMenuLabel();
          if (dxfFileFullName) {
            reconcileWithLocalFsAfterConnect(dxfFileFullName);
          }
          showToast('📁 [' + (window.localFs.getBaseDirName() || '작업폴더') + ' > ' + drawingNameClean + '] 폴더가 연결되었습니다.');
        } else {
          updateFileNameDisplay();
          openStorageSetupModal({ requiredForAction: true });
          showToast('기존 폴더 권한 승인 실패: [작업 저장 폴더 선택하기]로 폴더를 다시 선택해 주세요.');
        }
      });
    });
  }

  if (pickBtn) {
    pickBtn.addEventListener('click', function () {
      if (!window.localFs || typeof window.localFs.pickBaseDirectory !== 'function') return;
      var drawingNameClean = (dxfFileName || '도면').replace(/\.[^/.]+$/, '').trim();
      // ★ 안드로이드 크롬 터치 제스처 보존을 위해 첫 줄에서 즉시 호출!
      window.localFs.pickBaseDirectory(dxfFileFullName).then(function (handle) {
        if (handle) {
          lastLoadedInputFolderName = '';
          closeStorageSetupModal();
          updateFileNameDisplay();
          updateStorageFolderMenuLabel();
          if (dxfFileFullName) {
            reconcileWithLocalFsAfterConnect(dxfFileFullName);
          }
          showToast('📁 저장 폴더 설정 완료: ' + handle.name + ' > ' + drawingNameClean);
        }
      });
    });
  }
}

function openStorageSetupModal(opts) {
  opts = opts || {};
  bindStorageSetupModal();
  var modal = document.getElementById('storage-setup-modal');
  var titleEl = document.getElementById('storage-setup-title');
  var descEl = document.getElementById('storage-setup-desc');
  var grantBtn = document.getElementById('storage-setup-grant-btn');
  var pickBtn = document.getElementById('storage-setup-pick-btn');
  var laterBtn = document.getElementById('storage-setup-later-btn');
  if (!modal) return;

  var drawingNameClean = (dxfFileName || '도면').replace(/\.[^/.]+$/, '').trim();
  var baseName = (window.localFs && window.localFs.getBaseDirName()) ? window.localFs.getBaseDirName() : '';
  var isReadyNow = !!(window.localFs && dxfFileFullName && window.localFs.isReadySync && window.localFs.isReadySync(dxfFileFullName));
  var hasPending = !!(window.localFs && window.localFs.hasPendingHandleSync && window.localFs.hasPendingHandleSync());

  if (isReadyNow && opts.folderMismatch && opts.selectedInputFolder) {
    if (titleEl) titleEl.textContent = '📁 저장 폴더 일치 확인';
    if (descEl) {
      descEl.innerHTML =
        '방금 <strong>[' + escapeHtml(opts.selectedInputFolder) + ']</strong> 폴더에서 <strong>' + escapeHtml(drawingNameClean) + '</strong> 도면을 열었습니다.<br><br>' +
        '현재 설정된 저장 상위 폴더는 <strong>📁 ' + escapeHtml(baseName) + '</strong>입니다.<br>' +
        '새 현장 폴더로 변경하시겠습니까?';
    }
    if (grantBtn) grantBtn.style.display = 'none';
    if (pickBtn) pickBtn.textContent = '📁 새 작업 저장 폴더 선택하기';
    if (laterBtn) laterBtn.textContent = '현재 [' + baseName + '] 폴더 그대로 사용';
  } else if (isReadyNow && opts.allowChangeWhenReady) {
    if (titleEl) titleEl.textContent = '📁 현재 작업 저장 폴더 안내';
    if (descEl) {
      descEl.innerHTML =
        '• 현재 도면: <strong>' + escapeHtml(drawingNameClean) + '</strong><br>' +
        '• 연결된 저장 경로: <strong style="color:#1b5e20;">🟢 📁 ' + escapeHtml(baseName || '설정됨') + ' &gt; ' + escapeHtml(drawingNameClean) + '</strong><br><br>' +
        '사진과 제원 데이터가 위 폴더에 실시간 저장되고 있습니다. 다른 상위 폴더로 변경할 때만 아래 버튼을 누르세요.';
    }
    if (grantBtn) grantBtn.style.display = 'none';
    if (pickBtn) pickBtn.textContent = '📁 다른 상위 작업 폴더로 변경하기';
    if (laterBtn) laterBtn.textContent = '현재 폴더 계속 사용 (닫기)';
  } else {
    if (titleEl) {
      titleEl.textContent = opts.requiredForAction ? '⚠️ 저장 폴더 설정 필요' : '📁 작업 저장 폴더 설정';
    }
    if (descEl) {
      var prefixMsg = opts.requiredForAction
        ? '<strong style="color:#c62828;">사진 촬영 및 제원 저장을 진행하려면 먼저 저장 폴더가 연결되어야 합니다.</strong><br><br>'
        : '';
      if (hasPending && baseName) {
        descEl.innerHTML = prefixMsg +
          '현재 도면: <strong>' + escapeHtml(drawingNameClean) + '</strong><br>' +
          '이전에 사용하던 <strong>📁 ' + escapeHtml(baseName) + '</strong> 폴더의 쓰기 권한 재허용이 필요합니다.<br>' +
          '아래 주황색 버튼을 눌러 바로 허용하거나, 새 작업 폴더를 선택해 주세요.';
      } else {
        descEl.innerHTML = prefixMsg +
          '현재 도면: <strong>' + escapeHtml(drawingNameClean) + '</strong><br>' +
          '사진과 제원 데이터를 저장할 상위 작업 폴더를 선택해 주세요.';
      }
    }
    if (grantBtn) {
      if (hasPending && baseName) {
        grantBtn.style.display = 'block';
        grantBtn.textContent = '🔓 기존 [' + baseName + '] 폴더 권한 허용하기';
      } else {
        grantBtn.style.display = 'none';
      }
    }
    if (pickBtn) pickBtn.textContent = '📁 작업 저장 폴더 선택하기';
    if (laterBtn) laterBtn.textContent = '닫기 (도면만 먼저 보기)';
  }

  modal.classList.add('active');
  pushModalHistoryState();

  // 아직 핸들 로드가 진행 중일 수 있으므로 1.2초 내 상태 재동기화하여 권한 버튼 동적 노출
  if (!isReadyNow && window.localFs && typeof window.localFs.checkFolderStatus === 'function' && dxfFileFullName) {
    window.localFs.checkFolderStatus(dxfFileFullName).then(function (st) {
      if (!modal.classList.contains('active')) return;
      if (st === 'granted' || st === 'sub_not_created') {
        window.localFs.prepareDrawingStorage(dxfFileFullName).then(function (prepSt) {
          updateFileNameDisplay();
          if (prepSt === 'granted' && !opts.allowChangeWhenReady && !opts.folderMismatch) {
            closeStorageSetupModal();
          }
        });
      } else if (st === 'prompt' && grantBtn) {
        var bName = window.localFs.getBaseDirName();
        if (bName) {
          grantBtn.style.display = 'block';
          grantBtn.textContent = '🔓 기존 [' + bName + '] 폴더 권한 허용하기';
        }
      } else if (st === 'no_folder' && grantBtn) {
        grantBtn.style.display = 'none';
      }
    });
  }
}

// 촬영·제원입력 전 0.0ms 동기 저장폴더 필수 검증 게이트
function requireStorageReadySync() {
  if (!window.localFs || !window.localFs.isSupported()) {
    return true; // 파일시스템 API 미지원 브라우저(iOS Safari 등)는 내부DB+ZIP 모드로 작동
  }
  if (!dxfFileFullName) {
    alert('작업 대상 도면이 열려 있지 않습니다.');
    return false;
  }
  if (window.localFs.isReadySync && window.localFs.isReadySync(dxfFileFullName)) {
    return true;
  }
  isCameraCapturing = false;
  isAddingSubPhoto = false;
  openStorageSetupModal({ requiredForAction: true });
  return false;
}

// 저장 폴더 설정 관련 함수 (상단 표시줄 터치 시 멈춤 없이 즉시 모달 오픈)
function handleStorageFolderSetting() {
  if (!window.localFs || !window.localFs.isSupported()) {
    if (isIOSDevice()) {
      alert(
        '🍎 아이폰/아이패드(iOS) 저장 안내\n\n' +
        '• 애플 iOS 보안 정책상 작업 폴더 실시간 저장이 지원되지 않아, 모든 사진과 제원은 앱 내부 저장소(IndexedDB)에 자동 보관됩니다.\n' +
        '• 조사 완료 후 반드시 우측 [☰ 메뉴 → ZIP 백업 내보내기]로 파일 앱에 백업해 주세요.\n' +
        '• Safari 하단 공유 버튼 → [홈 화면에 추가]로 설치해 사용하시면 데이터가 더욱 안전하게 보존됩니다.'
      );
    } else {
      alert('현재 브라우저에서는 실제 폴더 저장 기능(File System Access API)을 지원하지 않습니다.\n조사 완료 후 우측 메뉴의 [ZIP 백업 내보내기]를 이용해 주세요.');
    }
    return;
  }
  openStorageSetupModal({ allowChangeWhenReady: true });
}

// 저장 폴더 메뉴 라벨 업데이트
function updateStorageFolderMenuLabel() {
  var labelEl = document.getElementById('menu-storage-folder-name');
  if (!labelEl) return;
  if (window.localFs && window.localFs.isSupported()) {
    var name = window.localFs.getBaseDirName();
    labelEl.textContent = name ? '(' + name + ')' : '(미설정)';
  } else {
    labelEl.textContent = '(미지원)';
  }
}

// [V05] 사진 객체의 사진번호를 안전하게 조회 (라벨 -> 직접 보관 -> 파일명 역추적)
function resolvePhotoNumber(p) {
  if (!p) return '';
  if (p.numTextId) {
    var numTextObj = (texts || []).filter(function (t) { return t.id === p.numTextId; })[0];
    if (numTextObj && String(numTextObj.text || '').trim() !== '') {
      return String(numTextObj.text || '').trim();
    }
  }
  if (p.photoNumber && String(p.photoNumber).trim() !== '') {
    return String(p.photoNumber).trim();
  }
  var fn = p.fileName || (p.subPhotos && p.subPhotos[0] && p.subPhotos[0].fileName) || '';
  if (fn) {
    var fnStr = String(fn);
    var m = fnStr.match(/_photo_(.+?)_sub\d+_\d{8,14}\.[^.]+$/i)
      || fnStr.match(/_photo_(.+?)_\d{13,14}\.[^.]+$/i)
      || fnStr.match(/_photo_([^_.]+)(?:_\d{1,4})?_\d{8,14}\.[^.]+$/i);
    if (m && m[1]) return String(m[1]).trim();
  }
  return '';
}

// _metadata.json의 평탄화 사진 배열을 주 사진 + subPhotos 구조로 복원
function reconstructPhotosFromFsMeta(rawPhotos) {
  var primaryMap = {};
  var orphanSubs = [];
  (rawPhotos || []).forEach(function (rawP) {
    if (!rawP) return;
    var item = Object.assign({}, rawP);
    var isSub = item.isSubPhoto === true || (item.id && String(item.id).indexOf('_sub_') !== -1);
    if (isSub) {
      orphanSubs.push(item);
    } else {
      primaryMap[item.id] = item;
      if (!Array.isArray(item.subPhotos)) {
        item.subPhotos = [];
      } else {
        item.subPhotos = item.subPhotos.map(function (sp, idx) {
          return { subIndex: sp.subIndex !== undefined ? sp.subIndex : idx, fileName: sp.fileName || '', savedToFs: true, _savedToFs: true };
        });
      }
      if (item.subPhotos.length === 0 && Array.isArray(item.subPhotoFiles) && item.subPhotoFiles.length > 0) {
        item.subPhotos = item.subPhotoFiles.map(function (fn, sIdx) {
          return { subIndex: sIdx, fileName: fn, savedToFs: true, _savedToFs: true };
        });
      } else if (item.subPhotos.length === 0 && item.fileName) {
        item.subPhotos = [{ subIndex: 0, fileName: item.fileName, savedToFs: true, _savedToFs: true }];
      }
      item.savedToFs = true;
      item._savedToFs = true;
    }
  });

  orphanSubs.forEach(function (subP) {
    var parentId = subP.parentPhotoId;
    if (!parentId && subP.id) {
      var idx = String(subP.id).indexOf('_sub_');
      if (idx !== -1) parentId = String(subP.id).substring(0, idx);
    }
    if (parentId && primaryMap[parentId]) {
      var parent = primaryMap[parentId];
      if (!Array.isArray(parent.subPhotos)) parent.subPhotos = [];
      var exists = parent.subPhotos.some(function (sp) {
        return sp.fileName === subP.fileName;
      });
      if (!exists) {
        parent.subPhotos.push({
          subIndex: parent.subPhotos.length,
          fileName: subP.fileName || '',
          savedToFs: true,
          _savedToFs: true
        });
      }
    }
  });

  var restoredList = [];
  for (var rk in primaryMap) {
    if (Object.prototype.hasOwnProperty.call(primaryMap, rk)) {
      restoredList.push(primaryMap[rk]);
    }
  }
  return restoredList;
}

// 대량 사진 IndexedDB 복원 시 동시 트랜잭션 폭주 방지를 위한 소규모 청크 순차 저장
async function savePhotosInBatches(dxfFile, list, batchSize) {
  if (!window.localStore || typeof window.localStore.savePhoto !== 'function') return;
  if (!Array.isArray(list) || list.length === 0) return;
  var size = batchSize && batchSize > 0 ? batchSize : 5;
  for (var i = 0; i < list.length; i += size) {
    var chunk = list.slice(i, i + size);
    await Promise.all(chunk.map(function (item) {
      return window.localStore.savePhoto(dxfFile, item).catch(function (err) {
        console.warn('[savePhotosInBatches] 사진 복원 저장 실패:', item && item.id, err);
      });
    }));
  }
}

// 로컬 파일시스템 메타데이터를 상태 구분(ok/not_found/timeout/error)과 함께 안전 조회
async function loadFsMetadataWithStatusSafe(drawing) {
  if (!window.localFs || !window.localFs.isSupported() || !window.localFs.hasBaseDir()) {
    return { status: 'error', data: null };
  }
  try {
    if (typeof window.localFs.loadMetadataFileWithStatus === 'function') {
      var res = await Promise.race([
        window.localFs.loadMetadataFileWithStatus(drawing),
        new Promise(function (resolve) { setTimeout(function () { resolve({ status: 'timeout', data: null }); }, 6500); })
      ]);
      if (res && typeof res === 'object' && res.status) return res;
      return { status: 'error', data: null };
    }
    var legacy = await Promise.race([
      window.localFs.loadMetadataFile(drawing),
      new Promise(function (resolve) { setTimeout(function () { resolve('__timeout__'); }, 6500); })
    ]);
    if (legacy === '__timeout__') return { status: 'timeout', data: null };
    return legacy ? { status: 'ok', data: legacy } : { status: 'not_found', data: null };
  } catch (e) {
    console.warn('[loadFsMetadataWithStatusSafe] 메타데이터 읽기 예외:', e);
    return { status: 'error', data: null };
  }
}

// 폴더 재연결/선택 직후 기존 _metadata.json을 맹목적으로 덮어쓰지 않고 안전 병합 후 동기화
async function reconcileWithLocalFsAfterConnect(targetDrawing) {
  var drawing = targetDrawing || dxfFileFullName;
  if (!drawing) return;

  var metaRes = await loadFsMetadataWithStatusSafe(drawing);
  if (dxfFileFullName !== drawing) return;

  if (metaRes.status === 'timeout' || metaRes.status === 'error') {
    console.warn('[reconcileWithLocalFsAfterConnect] 메타데이터 읽기 실패/지연(' + metaRes.status + ')으로 덮어쓰기 차단');
    if (!photos || photos.length === 0) {
      await loadMetadataAndDisplay(drawing);
    }
    if (typeof showToast === 'function') {
      showToast('⚠️ 기존 메타데이터 파일 확인이 지연되어 기존 파일을 보호했습니다. 잠시 후 폴더 상태를 확인해 주세요.');
    }
    return;
  }

  if (!photos || photos.length === 0) {
    await loadMetadataAndDisplay(drawing);
    if (dxfFileFullName !== drawing) return;
    // 디스크에 사진이 있었는데 재로드 후 비어 있다면 덮어쓰기 절대 금지
    var diskHadPhotos = !!(metaRes.status === 'ok' && metaRes.data && Array.isArray(metaRes.data.photos) && metaRes.data.photos.length > 0);
    if (diskHadPhotos && (!photos || photos.length === 0)) {
      console.warn('[reconcileWithLocalFsAfterConnect] 디스크 사진 복원 누락 감지로 _metadata.json 덮어쓰기 차단');
      if (typeof showToast === 'function') {
        showToast('⚠️ 기존 조사 데이터를 완전히 불러오지 못해 메타데이터 덮어쓰기를 중단했습니다.');
      }
      return;
    }
    if ((metaRes.status === 'not_found' || metaRes.status === 'ok') &&
        ((photos && photos.length > 0) || (texts && texts.length > 0) || Object.keys(manualGrayGroups || {}).length > 0 || Object.keys(manualGrayCategories || {}).length > 0)) {
      saveMetadataToLocalFs(captureMetadataSnapshot(drawing));
    }
    return;
  }

  // 새 빈 폴더(기존 _metadata.json 없음)라면 현재 메모리 상태를 안전하게 기록
  if (metaRes.status === 'not_found' || !metaRes.data) {
    saveMetadataToLocalFs(captureMetadataSnapshot(drawing));
    return;
  }

  var fsMeta = metaRes.data;

  var changedTexts = false;
  var changedPhotos = false;
  var changedGray = false;

  // 1) 회색 지정 상태 합집합 병합
  if (Array.isArray(fsMeta.manualGrayGroups)) {
    fsMeta.manualGrayGroups.forEach(function (gk) {
      if (gk && !manualGrayGroups[String(gk)]) {
        manualGrayGroups[String(gk)] = true;
        changedGray = true;
      }
    });
  }
  if (Array.isArray(fsMeta.manualGrayCategories)) {
    fsMeta.manualGrayCategories.forEach(function (cn) {
      if (cn && !manualGrayCategories[String(cn)]) {
        manualGrayCategories[String(cn)] = true;
        changedGray = true;
      }
    });
  }

  // 2) _metadata.json의 사진 중 메모리에 누락된 항목 복원 및 기존 항목 누락 필드 보완
  var restoredPhotosToSave = [];
  if (Array.isArray(fsMeta.photos) && fsMeta.photos.length > 0) {
    var restoredList = reconstructPhotosFromFsMeta(fsMeta.photos);
    var memPhotoMap = {};
    photos.forEach(function (p) { if (p && p.id) memPhotoMap[String(p.id)] = p; });
    restoredList.forEach(function (rp) {
      if (!rp || !rp.id) return;
      var existing = memPhotoMap[String(rp.id)];
      if (!existing) {
        var sList = rp.subPhotos || (rp.fileName ? [{ subIndex: 0, fileName: rp.fileName, savedToFs: true, _savedToFs: true }] : []);
        var photoFileName = rp.fileName || (sList[0] ? sList[0].fileName : '');
        var newObj = {
          id: rp.id, x: rp.x, y: rp.y, width: rp.width || 1, height: rp.height || 1,
          blob: null, memo: rp.memo || '', fileName: photoFileName,
          createdAt: rp.createdAt || '', updatedAt: rp.updatedAt || '',
          photoNumber: rp.photoNumber || resolvePhotoNumber(rp),
          numTextId: rp.numTextId || null,
          specTextId: rp.specTextId || null,
          specTextIds: rp.specTextIds || null,
          facilityType: rp.facilityType || '',
          additionalTypes: rp.additionalTypes || null,
          subPhotos: sList.length > 0 ? sList : null,
          subPhotoFiles: rp.subPhotoFiles || (sList.length > 0 ? sList.map(function (s) { return s.fileName; }) : null),
          isTextOnly: rp.isTextOnly === true,
          targetGroupKey: rp.targetGroupKey || null,
          savedToFs: true,
          _savedToFs: true
        };
        photos.push(newObj);
        memPhotoMap[String(rp.id)] = newObj;
        restoredPhotosToSave.push(newObj);
        changedPhotos = true;
      } else {
        var patched = false;
        if (!existing.fileName && rp.fileName) { existing.fileName = rp.fileName; patched = true; }
        if (!existing.numTextId && rp.numTextId) { existing.numTextId = rp.numTextId; patched = true; }
        if (!existing.photoNumber && rp.photoNumber) { existing.photoNumber = rp.photoNumber; patched = true; }
        if (!existing.specTextId && rp.specTextId) { existing.specTextId = rp.specTextId; patched = true; }
        if ((!existing.specTextIds || existing.specTextIds.length === 0) && rp.specTextIds && rp.specTextIds.length > 0) { existing.specTextIds = rp.specTextIds; patched = true; }
        if (!existing.targetGroupKey && rp.targetGroupKey) { existing.targetGroupKey = rp.targetGroupKey; patched = true; }
        if (existing.isTextOnly === undefined && rp.isTextOnly !== undefined) { existing.isTextOnly = rp.isTextOnly; patched = true; }
        if ((!existing.subPhotos || existing.subPhotos.length <= 1) && rp.subPhotos && rp.subPhotos.length > 1) {
          existing.subPhotos = rp.subPhotos;
          existing.subPhotoFiles = rp.subPhotos.map(function (s) { return s.fileName; });
          patched = true;
        }
        if (patched) {
          restoredPhotosToSave.push(existing);
          changedPhotos = true;
        }
      }
    });
  }

  // 3) _metadata.json의 텍스트(사진 연동 + 단독 텍스트 모두) 안전 병합 및 누락 필드 보완
  if (Array.isArray(fsMeta.texts) && fsMeta.texts.length > 0) {
    var textById = {};
    texts.forEach(function (t) { if (t && t.id) textById[String(t.id)] = t; });
    fsMeta.texts.forEach(function (ft) {
      if (!ft || !ft.id) return;
      var cur = textById[String(ft.id)];
      if (!cur) {
        var cloned = sanitizeTextsForStorage([ft])[0];
        if (cloned) {
          texts.push(cloned);
          textById[String(ft.id)] = cloned;
          changedTexts = true;
        }
      } else {
        if ((!cur.text || String(cur.text).trim() === '') && ft.text) { cur.text = ft.text; changedTexts = true; }
        if (!cur.specValues && ft.specValues) { cur.specValues = ft.specValues; changedTexts = true; }
        if (!cur.facilityType && ft.facilityType) { cur.facilityType = ft.facilityType; changedTexts = true; }
        if (!cur.layer && ft.layer) { cur.layer = ft.layer; changedTexts = true; }
        if (cur.isSub === undefined && ft.isSub !== undefined) { cur.isSub = ft.isSub === true; changedTexts = true; }
      }
    });
  }

  syncGlobalCollections();
  if (changedPhotos || changedGray) {
    rebuildSurveyedGroupsFromPhotos();
    drawPhotoMarkers();
    refreshAllSurveyedStylesOnMap();
  }
  if (changedTexts) {
    drawTextMarkers();
  }

  // 4) IndexedDB에 병합 결과를 먼저 안전하게 기록한 뒤 _metadata.json 갱신
  beginPendingSave();
  try {
    if (window.localStore) {
      if (restoredPhotosToSave.length > 0 && window.localStore.savePhoto) {
        await savePhotosInBatches(drawing, restoredPhotosToSave, 5);
      }
      if ((changedTexts || changedGray) && window.localStore.saveProject) {
        await window.localStore.saveProject(drawing, {
          texts: sanitizeTextsForStorage(texts),
          manualGrayGroups: Object.keys(manualGrayGroups || {}),
          manualGrayCategories: Object.keys(manualGrayCategories || {}),
          lastModified: new Date().toISOString()
        }).catch(function (err) {
          console.warn('[reconcileWithLocalFsAfterConnect] 프로젝트 병합 저장 오류:', err);
        });
      }
    }
  } finally {
    endPendingSave();
  }

  saveMetadataToLocalFs(captureMetadataSnapshot(drawing));
}

// 비동기 저장 도중 도면 전환(showFileList 등)에 의한 전역 오염을 막기 위한 불변 스냅샷 캡처
function captureMetadataSnapshot(overrideDxfFile) {
  var drawingFile = overrideDxfFile || dxfFileFullName;
  var photosCopy = (photos || []).map(function (p) {
    if (!p) return null;
    return {
      id: p.id,
      x: p.x,
      y: p.y,
      width: p.width,
      height: p.height,
      memo: p.memo || '',
      fileName: p.fileName || '',
      createdAt: p.createdAt || '',
      photoNumber: resolvePhotoNumber(p),
      numTextId: p.numTextId || null,
      specTextId: p.specTextId || null,
      specTextIds: Array.isArray(p.specTextIds) ? p.specTextIds.slice() : null,
      facilityType: p.facilityType || '',
      additionalTypes: Array.isArray(p.additionalTypes) ? p.additionalTypes.slice() : [],
      isTextOnly: p.isTextOnly === true,
      targetGroupKey: p.targetGroupKey || null,
      subPhotos: Array.isArray(p.subPhotos) ? p.subPhotos.map(function (s, sIdx) {
        return {
          subIndex: s.subIndex !== undefined ? s.subIndex : sIdx,
          fileName: s.fileName || ''
        };
      }) : null
    };
  }).filter(Boolean);
  return {
    dxfFileFullName: drawingFile,
    crs: currentCrs || 'EPSG:5186',
    photos: photosCopy,
    texts: sanitizeTextsForStorage(texts),
    manualGrayGroups: Object.keys(manualGrayGroups || {}),
    manualGrayCategories: Object.keys(manualGrayCategories || {})
  };
}

// 도면별 메타데이터를 내부저장소에 저장하는 함수 (선택적 스냅샷 지원)
function saveMetadataToLocalFs(snapshot) {
  if (!window.localFs || !window.localFs.isSupported() || !window.localFs.hasBaseDir()) return Promise.resolve(false);
  var targetFile = (snapshot && snapshot.dxfFileFullName) ? snapshot.dxfFileFullName : dxfFileFullName;
  if (!targetFile) return Promise.resolve(false);

  var snapPhotos = (snapshot && Array.isArray(snapshot.photos)) ? snapshot.photos : (photos || []);
  var snapTexts = (snapshot && Array.isArray(snapshot.texts)) ? snapshot.texts : (texts || []);
  var snapGrayGroups = (snapshot && snapshot.manualGrayGroups !== undefined)
    ? (Array.isArray(snapshot.manualGrayGroups) ? snapshot.manualGrayGroups.slice() : Object.keys(snapshot.manualGrayGroups || {}))
    : Object.keys(manualGrayGroups || {});
  var snapGrayCats = (snapshot && snapshot.manualGrayCategories !== undefined)
    ? (Array.isArray(snapshot.manualGrayCategories) ? snapshot.manualGrayCategories.slice() : Object.keys(snapshot.manualGrayCategories || {}))
    : Object.keys(manualGrayCategories || {});
  var snapCrs = (snapshot && snapshot.crs) ? snapshot.crs : (currentCrs || 'EPSG:5186');

  var metadata = {
    drawingFile: targetFile,
    crs: snapCrs,
    lastModified: new Date().toISOString(),
    manualGrayGroups: snapGrayGroups,
    manualGrayCategories: snapGrayCats,
    photos: [],
    texts: snapTexts.map(function (t) {
      return {
        id: t.id,
        x: t.x,
        y: t.y,
        text: t.text || '',
        fontSize: t.fontSize || 12,
        layer: t.layer || '일반_T',
        color: t.color !== undefined ? t.color : 7,
        specValues: t.specValues || null,
        facilityType: t.facilityType || null,
        isSub: t.isSub === true
      };
    })
  };

  // 사진 리스트 구성 (CAD 전개 및 맵에디터 호환을 위해 서브사진까지 모두 평탄화하여 누락 없이 등록)
  if (snapPhotos && snapPhotos.length > 0) {
    snapPhotos.forEach(function (p) {
      var photoNumVal = (p && p.photoNumber && String(p.photoNumber).trim() !== '') ? String(p.photoNumber).trim() : resolvePhotoNumber(p);

      if (p.subPhotos && p.subPhotos.length > 0) {
        var sList = p.subPhotos.map(function (s, sIdx) {
          return {
            subIndex: s.subIndex !== undefined ? s.subIndex : sIdx,
            fileName: s.fileName || ''
          };
        });
        var sFiles = sList.map(function (s) { return s.fileName; });

        p.subPhotos.forEach(function (sp, spIdx) {
          var isPrimary = (sp.subIndex === 0 || spIdx === 0);
          metadata.photos.push({
            id: isPrimary ? p.id : (p.id + '_sub_' + (sp.subIndex || spIdx)),
            isSubPhoto: !isPrimary,
            parentPhotoId: isPrimary ? null : p.id,
            photoNumber: photoNumVal,
            fileName: sp.fileName || '',
            x: p.x,
            y: p.y,
            position: { x: p.x, y: p.y },
            size: { width: p.width || 1, height: p.height || 1 },
            memo: p.memo || '',
            facilityType: isPrimary ? (p.facilityType || '') : '일반사진',
            additionalTypes: isPrimary ? (p.additionalTypes || []) : [],
            numTextId: isPrimary ? (p.numTextId || null) : null,
            specTextId: isPrimary ? (p.specTextId || null) : null,
            specTextIds: isPrimary ? (p.specTextIds || null) : null,
            isTextOnly: isPrimary ? (p.isTextOnly === true) : false,
            targetGroupKey: isPrimary ? (p.targetGroupKey || null) : null,
            createdAt: p.createdAt || '',
            subPhotos: isPrimary ? sList : null,
            subPhotoFiles: isPrimary ? sFiles : null
          });
        });
      } else {
        var singleList = p.fileName ? [{ subIndex: 0, fileName: p.fileName }] : [];
        var singleFiles = p.fileName ? [p.fileName] : [];
        metadata.photos.push({
          id: p.id,
          isSubPhoto: false,
          parentPhotoId: null,
          photoNumber: photoNumVal,
          fileName: p.fileName || '',
          x: p.x,
          y: p.y,
          position: { x: p.x, y: p.y },
          size: { width: p.width || 1, height: p.height || 1 },
          memo: p.memo || '',
          facilityType: p.facilityType || '',
          additionalTypes: p.additionalTypes || [],
          numTextId: p.numTextId || null,
          specTextId: p.specTextId || null,
          specTextIds: p.specTextIds || null,
          isTextOnly: p.isTextOnly === true,
          targetGroupKey: p.targetGroupKey || null,
          createdAt: p.createdAt || '',
          subPhotos: singleList,
          subPhotoFiles: singleFiles
        });
      }
    });
  }

  beginPendingSave();
  return window.localFs.saveMetadataFile(targetFile, metadata).then(function (ok) {
    if (ok) {
      console.log('[localFs] 메타데이터 저장 완료');
    } else {
      console.warn('[localFs] 메타데이터 파일 저장 실패 (ok=false)');
      if (typeof showToast === 'function') {
        showToast('⚠️ 메타데이터 파일 저장에 실패했습니다. 폴더 권한을 확인하거나 메뉴의 ZIP 백업을 이용해 주세요.');
      }
    }
    return ok;
  }).catch(function (err) {
    console.warn('[localFs] 메타데이터 저장 실패:', err);
    if (typeof showToast === 'function') {
      showToast('⚠️ 메타데이터 파일 저장에 실패했습니다. 폴더 권한을 확인하거나 메뉴의 ZIP 백업을 이용해 주세요.');
    }
    return false;
  }).finally(function () {
    endPendingSave();
  });
}

// 모든 기기(안드로이드/아이폰/PC)용 조사 사진 + 메타데이터 ZIP 백업 내보내기
async function exportCurrentProjectZip() {
  if (!dxfFileFullName) {
    alert('열려 있는 도면이 없습니다.');
    return;
  }
  if (typeof JSZip === 'undefined') {
    alert('압축 모듈(JSZip)을 찾을 수 없습니다.');
    return;
  }
  var baseName = getDxfBaseName();
  var metadata = {
    drawingFile: dxfFileFullName,
    crs: currentCrs || 'EPSG:5186',
    lastModified: new Date().toISOString(),
    manualGrayGroups: Object.keys(manualGrayGroups || {}),
    manualGrayCategories: Object.keys(manualGrayCategories || {}),
    photos: [],
    texts: (texts || []).map(function (t) {
      return {
        id: t.id, x: t.x, y: t.y, text: t.text || '',
        fontSize: t.fontSize || 12, layer: t.layer || '일반_T',
        color: t.color !== undefined ? t.color : 7,
        specValues: t.specValues || null, facilityType: t.facilityType || null,
        isSub: t.isSub === true
      };
    })
  };
  (photos || []).forEach(function (p) {
    var photoNumVal = resolvePhotoNumber(p);
    var sList = (p.subPhotos && p.subPhotos.length > 0)
      ? p.subPhotos.map(function (s, idx) { return { subIndex: s.subIndex !== undefined ? s.subIndex : idx, fileName: s.fileName || '' }; })
      : (p.fileName ? [{ subIndex: 0, fileName: p.fileName }] : []);
    var sFiles = sList.map(function (s) { return s.fileName; });
    if (sList.length > 0) {
      sList.forEach(function (sp, spIdx) {
        var isPrimary = (sp.subIndex === 0 || spIdx === 0);
        metadata.photos.push({
          id: isPrimary ? p.id : (p.id + '_sub_' + (sp.subIndex || spIdx)),
          isSubPhoto: !isPrimary, parentPhotoId: isPrimary ? null : p.id,
          photoNumber: photoNumVal, fileName: sp.fileName || '',
          x: p.x, y: p.y, position: { x: p.x, y: p.y },
          size: { width: p.width || 1, height: p.height || 1 },
          memo: p.memo || '', facilityType: isPrimary ? (p.facilityType || '') : '일반사진',
          additionalTypes: isPrimary ? (p.additionalTypes || []) : [],
          numTextId: isPrimary ? (p.numTextId || null) : null,
          specTextId: isPrimary ? (p.specTextId || null) : null,
          specTextIds: isPrimary ? (p.specTextIds || null) : null,
          isTextOnly: isPrimary ? (p.isTextOnly === true) : false,
          targetGroupKey: isPrimary ? (p.targetGroupKey || null) : null,
          createdAt: p.createdAt || '', subPhotos: isPrimary ? sList : null, subPhotoFiles: isPrimary ? sFiles : null
        });
      });
    } else {
      metadata.photos.push({
        id: p.id, isSubPhoto: false, parentPhotoId: null, photoNumber: photoNumVal, fileName: '',
        x: p.x, y: p.y, position: { x: p.x, y: p.y }, size: { width: p.width || 1, height: p.height || 1 },
        memo: p.memo || '', facilityType: p.facilityType || '', additionalTypes: p.additionalTypes || [],
        numTextId: p.numTextId || null, specTextId: p.specTextId || null, specTextIds: p.specTextIds || null,
        isTextOnly: p.isTextOnly === true, targetGroupKey: p.targetGroupKey || null,
        createdAt: p.createdAt || '', subPhotos: [], subPhotoFiles: []
      });
    }
  });
  if (metadata.photos.length === 0 && metadata.texts.length === 0 && metadata.manualGrayGroups.length === 0 && metadata.manualGrayCategories.length === 0) {
    alert('내보낼 조사 데이터가 없습니다.');
    return;
  }
  showLoading(true);
  try {
    var zip = new JSZip();
    var folder = zip.folder(baseName);
    folder.file(baseName + '_metadata.json', JSON.stringify(metadata, null, 2));
    var added = {};
    var dbMap = {};
    if (window.localStore && typeof window.localStore.loadPhotos === 'function') {
      try {
        var dbList = await window.localStore.loadPhotos(dxfFileFullName);
        (dbList || []).forEach(function (r) { if (r && r.id) dbMap[r.id] = r; });
      } catch (e) {}
    }
    for (var i = 0; i < (photos || []).length; i++) {
      var p = photos[i];
      if (!p || p.isTextOnly) continue;
      var rec = dbMap[p.id] || p;
      var subs = (rec.subPhotos && rec.subPhotos.length > 0) ? rec.subPhotos : (p.subPhotos || (p.fileName ? [{ subIndex: 0, fileName: p.fileName, blob: p.blob || rec.blob }] : []));
      for (var s = 0; s < subs.length; s++) {
        var fn = subs[s].fileName || (s === 0 ? p.fileName : '');
        if (!fn || added[fn]) continue;
        var blob = subs[s].blob || (s === 0 ? (rec.blob || p.blob) : null);
        if (!blob && window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir()) {
          try {
            blob = await window.localFs.getPhotoBlob(dxfFileFullName, fn);
            if (blob && blob.actualFileName) fn = blob.actualFileName;
          } catch (fe) {}
        }
        if (blob && !added[fn]) {
          folder.file(fn, blob);
          added[fn] = true;
        }
      }
    }
    var zipBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    var url = URL.createObjectURL(zipBlob);
    var a = document.createElement('a');
    a.href = url;
    a.download = baseName + '_현장조사백업.zip';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 2000);
    showToast('📦 ZIP 백업 파일 다운로드 완료 (' + Object.keys(added).length + '장)');
  } catch (err) {
    alert('ZIP 백업 생성 오류: ' + (err && err.message ? err.message : err));
  } finally {
    showLoading(false);
  }
}

function showFileList() {
  if (isPolygonGrayMode) exitPolygonGrayMode(true);
  resetLastSpecs();
  surveyedGroupCounts = {};
  manualGrayGroups = {};
  manualGrayCategories = {};
  polygonGrayUndoStack = [];
  dxfGroupCategoryMap = {};
  dxfCategoryGroupsMap = {};
  dxfCategoryCounts = {};
  dxfGroupFeaturesMap = {};
  dxfRawGroupMap = {};
  dxfRawFeaturesSource = [];
  dxfGoogleFeaturesSource = [];
  spatialIndex = null;
  spatialIndexOversize = [];
  safeRemoveStorage('dmap:lastDxfFile');
  if (fileListScreen) fileListScreen.classList.remove('hidden');
  if (viewerScreen) viewerScreen.classList.add('hidden');
  if (viewerUI) viewerUI.classList.add('hidden');
}

function showViewer() {
  if (fileListScreen) fileListScreen.classList.add('hidden');
  if (viewerScreen) viewerScreen.classList.remove('hidden');
  if (viewerUI) viewerUI.classList.remove('hidden');
  // 뷰어가 보인 뒤에만 지도 생성 (컨테이너 크기 확보 → 타일 로드 보장)
  ensureMap();
  if (map) {
    requestAnimationFrame(function () {
      google.maps.event.trigger(map, 'resize');
    });
  }
}

/**
 * DXF 원본 텍스트에서 constantWidth(그룹코드 43)를 추출하여 엔티티에 추가.
 * 파서가 constantWidth를 파싱하지 못하는 경우를 대비 (ADMAP 방식).
 */
function iterateDxfGroups(text, callback) {
  var pos = 0;
  var len = text.length;
  var groupCode = null;
  
  while (pos < len) {
    var nextNewline = text.indexOf('\n', pos);
    var lineEnd = nextNewline === -1 ? len : nextNewline;
    var line = text.substring(pos, lineEnd).trim();
    pos = lineEnd + 1;
    
    if (line.charCodeAt(line.length - 1) === 13) {
      line = line.substring(0, line.length - 1).trim();
    }
    
    if (groupCode === null) {
      groupCode = parseInt(line, 10);
    } else {
      callback(groupCode, line);
      groupCode = null;
    }
  }
}

function extractConstantWidths(dxfData, text) {
  if (!dxfData || !dxfData.entities || !text) return;
  var mapList = [];
  var inEntity = false;
  var currentLayer = '';
  var constantWidth = null;
  var entityType = '';
  var firstX = null;
  var firstY = null;

  function pushCurrent() {
    if (inEntity && constantWidth !== null && currentLayer) {
      mapList.push({
        layer: currentLayer,
        constantWidth: constantWidth,
        type: entityType,
        firstVertex: firstX !== null && firstY !== null ? { x: firstX, y: firstY } : null
      });
    }
  }

  iterateDxfGroups(text, function (code, value) {
    if (code === 0) {
      if (value === 'LWPOLYLINE' || value === 'POLYLINE') {
        pushCurrent();
        inEntity = true;
        entityType = value;
        currentLayer = '';
        constantWidth = null;
        firstX = null;
        firstY = null;
      } else {
        pushCurrent();
        inEntity = false;
      }
    } else if (inEntity) {
      if (code === 8) {
        currentLayer = value;
      } else if (code === 43) {
        var val = parseFloat(value);
        if (!isNaN(val)) constantWidth = val;
      } else if (code === 10 && firstX === null) {
        var val = parseFloat(value);
        if (!isNaN(val)) firstX = val;
      } else if (code === 20 && firstX !== null && firstY === null) {
        var val = parseFloat(value);
        if (!isNaN(val)) firstY = val;
      }
    }
  });
  pushCurrent();

  var mapListByLayerType = {};
  for (var idx = 0; idx < mapList.length; idx++) {
    var item = mapList[idx];
    item.globalIndex = idx;
    var key = item.layer + "_" + item.type;
    if (!mapListByLayerType[key]) mapListByLayerType[key] = [];
    mapListByLayerType[key].push(item);
  }

  var mapIndex = 0;
  dxfData.entities.forEach(function (entity) {
    if (entity.type !== 'LWPOLYLINE' && entity.type !== 'POLYLINE') return;
    if (entity.constantWidth !== undefined && entity.constantWidth !== null) return;
    
    var group = mapListByLayerType[entity.layer + "_" + entity.type];
    if (!group || group.length === 0) return;

    var best = null;
    if (entity.vertices && entity.vertices.length > 0) {
      var v0 = entity.vertices[0];
      var th = 0.001;
      for (var k = 0; k < group.length; k++) {
        var item = group[k];
        if (item.firstVertex && Math.abs(v0.x - item.firstVertex.x) < th && Math.abs(v0.y - item.firstVertex.y) < th) {
          best = item;
          break;
        }
      }
    }

    if (!best) {
      var low = 0;
      var high = group.length - 1;
      var closestIdx = 0;
      var minDiff = Infinity;
      while (low <= high) {
        var mid = Math.floor((low + high) / 2);
        var diff = Math.abs(group[mid].globalIndex - mapIndex);
        if (diff < minDiff) {
          minDiff = diff;
          closestIdx = mid;
        }
        if (group[mid].globalIndex < mapIndex) {
          low = mid + 1;
        } else if (group[mid].globalIndex > mapIndex) {
          high = mid - 1;
        } else {
          closestIdx = mid;
          break;
        }
      }
      best = group[closestIdx];
    }

    if (best) {
      entity.constantWidth = best.constantWidth;
      mapIndex = best.globalIndex + 1;
    }
  });
}

function extractDxfImageRefs(text) {
  if (!text) return [];
  var handleToFilename = {};
  var tempImages = [];
  
  var currentType = '';
  var tempImg = null;
  var tempDef = null;

  iterateDxfGroups(text, function (code, value) {
    if (code === 0) {
      if (currentType === 'IMAGE' && tempImg) {
        if (tempImg.x !== null && tempImg.y !== null) {
          tempImages.push(tempImg);
        }
      } else if (currentType === 'IMAGEDEF' && tempDef) {
        if (tempDef.handle && tempDef.file) {
          handleToFilename[tempDef.handle.toUpperCase()] = tempDef.file.replace(/\\/g, '/');
        }
      }

      currentType = value;
      if (value === 'IMAGE') {
        tempImg = { x: null, y: null, handle: '' };
      } else if (value === 'IMAGEDEF') {
        tempDef = { handle: '', file: '' };
      } else {
        tempImg = null;
        tempDef = null;
      }
    } else {
      if (currentType === 'IMAGE' && tempImg) {
        if (code === 10) tempImg.x = parseFloat(value);
        else if (code === 20) tempImg.y = parseFloat(value);
        else if (code === 340) tempImg.handle = value;
      } else if (currentType === 'IMAGEDEF' && tempDef) {
        if (code === 5) tempDef.handle = value;
        else if (code === 1) tempDef.file = value;
      }
    }
  });

  if (currentType === 'IMAGE' && tempImg) {
    if (tempImg.x !== null && tempImg.y !== null) {
      tempImages.push(tempImg);
    }
  } else if (currentType === 'IMAGEDEF' && tempDef) {
    if (tempDef.handle && tempDef.file) {
      handleToFilename[tempDef.handle.toUpperCase()] = tempDef.file.replace(/\\/g, '/');
    }
  }

  var refs = [];
  tempImages.forEach(function (img) {
    var handleUpper = img.handle ? img.handle.toUpperCase() : '';
    var fn = handleToFilename[handleUpper] || '';
    refs.push({ x: img.x, y: img.y, fileName: fn || '(이미지)', handle: img.handle });
  });

  return refs;
}

function fileBasename(pathOrName) {
  if (typeof pathOrName !== 'string') return '';
  var s = pathOrName.replace(/\\/g, '/');
  var i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

function parseDxfTextAndBuildRefs(text) {
  if (!text || !text.includes('SECTION') || !text.includes('ENTITIES')) {
    throw new Error('올바른 DXF 파일 형식이 아닙니다.');
  }
  if (typeof DxfParser === 'undefined') {
    throw new Error('DXF 파서 라이브러리가 로드되지 않았습니다.');
  }
  var parser = new DxfParser();
  var data = parser.parseSync(text);
  if (!data) throw new Error('DXF 파싱에 실패했습니다.');
  if (!data.entities || data.entities.length === 0) {
    console.warn('DXF 엔티티 없음');
  }
  extractConstantWidths(data, text);
  var rawRefs = extractDxfImageRefs(text);
  return { dxfData: data, rawImageRefs: rawRefs };
}

/**
 * 파싱 결과를 전역에 반영하고 뷰어·지도·마커를 갱신. (로드 플로우 공통, fromCache=true일 때 불필요한 캐시 재저장 생략)
 */
function applyDxfLoadResult(dxfFileNameStr, dxfDataResult, imageRefsWithFile, fromCache, fileMeta) {
  try {
    if (isPolygonGrayMode) exitPolygonGrayMode(true);
    resetLastSpecs();
    manualGrayGroups = {};
    manualGrayCategories = {};
    polygonGrayUndoStack = [];
    dxfData = dxfDataResult;
    dxfImageRefs = imageRefsWithFile;
    dxfFileName = dxfFileFullName = dxfFileNameStr;
    
    safeSetStorage('dmap:lastDxfFile', dxfFileNameStr);

    if (!fromCache && window.localStore && window.localStore.saveDxfCache) {
      window.localStore.saveDxfCache(dxfFileNameStr, dxfDataResult, imageRefsWithFile.map(function (r) {
        return { id: r.id, x: r.x, y: r.y, fileName: r.fileName };
      }), fileMeta).catch(function (err) {
        console.warn('도면 캐시 저장 실패:', err);
      });
    }

    showViewer();
    applyDxfToMap();
    updateFileNameDisplay();
    drawDxfImageMarkers();

    var prepPromise = (window.localFs && typeof window.localFs.prepareDrawingStorage === 'function')
      ? window.localFs.prepareDrawingStorage(dxfFileFullName)
      : Promise.resolve('unsupported');

    Promise.all([
      loadMetadataAndDisplay(dxfFileFullName),
      prepPromise
    ]).then(function () {
      fitDxfToView();
    }).catch(function (metaErr) {
      console.warn('메타데이터 로드 예외:', metaErr);
    }).finally(function () {
      updateFileNameDisplay();
      setTimeout(function () {
        showLoading(false);
        checkPromptStorageFolder();
      }, 80);
    });
  } catch (err) {
    console.error('applyDxfLoadResult 오류:', err);
    showLoading(false);
  }
}

// 도면 로드 후 저장 폴더 준비 상태 점검 및 전용 설정 모달 호출
function checkPromptStorageFolder() {
  if (!dxfFileFullName) return;
  if (!window.localFs || !window.localFs.isSupported()) {
    if (isIOSDevice() && !_iosBackupNoticeShown) {
      _iosBackupNoticeShown = true;
      showToast('🍎 iOS 내부DB 모드: 조사 완료 후 [☰ → ZIP 백업 내보내기]를 이용해 주세요.');
    }
    return;
  }

  var drawingNameClean = (dxfFileName || '도면').replace(/\.[^/.]+$/, '').trim();
  var baseName = window.localFs.getBaseDirName() || '';

  if (window.localFs.isReadySync && window.localFs.isReadySync(dxfFileFullName)) {
    updateFileNameDisplay();
    // [폴더 선택]으로 연 폴더명이 현재 연결된 상위 폴더명·도면명과 모두 다르면 불일치 안내 모달 표시
    if (
      lastLoadedInputFolderName &&
      baseName &&
      lastLoadedInputFolderName !== baseName &&
      lastLoadedInputFolderName !== drawingNameClean
    ) {
      var selFolder = lastLoadedInputFolderName;
      lastLoadedInputFolderName = '';
      openStorageSetupModal({ folderMismatch: true, selectedInputFolder: selFolder });
    }
    return;
  }

  // 아직 저장 폴더가 없거나 권한 승인이 안 된 상태 -> 즉시 전용 설정 모달 표시
  openStorageSetupModal({ onDrawingOpen: true });
}

// ==========================================
// [공유 백그라운드 워커 재사용 풀 - 매 촬영/파싱마다 새 워커 생성·파괴 방지 및 60초 유휴 시 메모리 반납]
// ==========================================
var _sharedDxfWorker = null;
var _workerReqSeq = 0;
var _workerPendingMap = {};
var _workerIdleTimer = null;
var WORKER_IDLE_TIMEOUT_MS = 60000;

function _scheduleSharedWorkerIdleCleanup() {
  if (_workerIdleTimer) {
    clearTimeout(_workerIdleTimer);
    _workerIdleTimer = null;
  }
  if (Object.keys(_workerPendingMap).length > 0) return;
  _workerIdleTimer = setTimeout(function () {
    _workerIdleTimer = null;
    if (_sharedDxfWorker && Object.keys(_workerPendingMap).length === 0) {
      try { _sharedDxfWorker.terminate(); } catch (e) {}
      _sharedDxfWorker = null;
    }
  }, WORKER_IDLE_TIMEOUT_MS);
}

function _failAllPendingWorkerTasks(err) {
  var pending = _workerPendingMap;
  _workerPendingMap = {};
  if (_sharedDxfWorker) {
    try { _sharedDxfWorker.terminate(); } catch (e) {}
    _sharedDxfWorker = null;
  }
  if (_workerIdleTimer) {
    clearTimeout(_workerIdleTimer);
    _workerIdleTimer = null;
  }
  Object.keys(pending).forEach(function (k) {
    var entry = pending[k];
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
  });
}

function _getOrCreateSharedWorker() {
  if (_sharedDxfWorker) return _sharedDxfWorker;
  if (typeof Worker === 'undefined') return null;
  try {
    var w = new Worker('dxf-worker.js');
    w.onmessage = function (e) {
      var data = e.data || {};
      var id = data.reqId;
      var entry = id != null ? _workerPendingMap[id] : null;
      if (!entry) return;
      delete _workerPendingMap[id];
      if (entry.timer) clearTimeout(entry.timer);
      _scheduleSharedWorkerIdleCleanup();
      if (data.error) {
        entry.reject(new Error(data.error));
      } else {
        entry.resolve(data);
      }
    };
    w.onerror = function (err) {
      _failAllPendingWorkerTasks(new Error((err && err.message) || '워커 실행 오류'));
    };
    _sharedDxfWorker = w;
    return w;
  } catch (createErr) {
    _sharedDxfWorker = null;
    return null;
  }
}

function postWorkerTask(payload, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var worker = _getOrCreateSharedWorker();
    if (!worker) {
      reject(new Error('Web Worker를 사용할 수 없습니다.'));
      return;
    }
    if (_workerIdleTimer) {
      clearTimeout(_workerIdleTimer);
      _workerIdleTimer = null;
    }
    var reqId = ++_workerReqSeq;
    var timer = null;
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(function () {
        if (_workerPendingMap[reqId]) {
          // 멈춘 워커를 즉시 종료·초기화하여 후속 촬영/파싱이 연속 지연되지 않도록 차단
          _failAllPendingWorkerTasks(new Error('워커 작업 제한시간 초과'));
        }
      }, timeoutMs);
    }
    _workerPendingMap[reqId] = { resolve: resolve, reject: reject, timer: timer };
    try {
      worker.postMessage(Object.assign({}, payload, { reqId: reqId }));
    } catch (postErr) {
      if (timer) clearTimeout(timer);
      delete _workerPendingMap[reqId];
      _scheduleSharedWorkerIdleCleanup();
      reject(postErr);
    }
  });
}

function parseDxfWithWorker(text) {
  if (typeof Worker === 'undefined') {
    return new Promise(function (resolve, reject) {
      try {
        resolve(parseDxfTextAndBuildRefs(text));
      } catch (err) {
        reject(err);
      }
    });
  }
  return postWorkerTask({ type: 'parse_dxf', text: text }, 45000).then(function (data) {
    return { dxfData: data.dxfData, rawImageRefs: data.rawImageRefs };
  }).catch(function (wErr) {
    console.warn('[parseDxfWithWorker] 워커 실패, 메인 스레드 폴백 실행:', wErr);
    return parseDxfTextAndBuildRefs(text);
  });
}

function isDxfCacheValidForFile(project, file) {
  if (!project || !project.dxfData || !project.dxfData.entities || project.dxfData.entities.length === 0) {
    return false;
  }
  if (!file) return true;
  if (typeof project.dxfFileSize === 'number' && typeof file.size === 'number' && project.dxfFileSize !== file.size) {
    return false;
  }
  if (typeof project.dxfFileLastModified === 'number' && typeof file.lastModified === 'number' && project.dxfFileLastModified !== file.lastModified) {
    return false;
  }
  return true;
}

function readAndParseDxfFromFolder(dxfFile, fileMapByBasename) {
  dxfFile.text().then(function (text) {
    parseDxfWithWorker(text).then(function (result) {
      var imageRefsWithFile = result.rawImageRefs.map(function (r, idx) {
        var base = fileBasename(r.fileName).toLowerCase();
        var matched = fileMapByBasename[base] || fileMapByBasename[(r.fileName || '').toLowerCase()];
        return { id: 'dxfimg-' + idx, x: r.x, y: r.y, fileName: r.fileName, file: matched || null };
      });
      var fileMeta = { size: dxfFile.size, lastModified: dxfFile.lastModified };
      applyDxfLoadResult(dxfFile.name, result.dxfData, imageRefsWithFile, false, fileMeta);
    }).catch(function (err) {
      console.error('DXF 로드 오류:', err);
      alert('DXF 파일을 여는데 실패했습니다: ' + (err.message || err));
      showLoading(false);
    });
  }).catch(function (err) {
    showLoading(false);
    alert('파일을 읽을 수 없습니다.');
    console.error(err);
  });
}

function loadDxfFromFolder(files) {
  var arr = Array.from(files || []);
  var dxfFile = arr.filter(function (f) { return (f.name || '').toLowerCase().endsWith('.dxf'); })[0];
  if (!dxfFile) {
    alert('선택한 폴더에 DXF 파일이 없습니다.');
    return;
  }
  // 선택한 폴더명 추출 (예: "평택/01.dxf" -> "평택")
  var relPath = String(dxfFile.webkitRelativePath || '').replace(/\\/g, '/');
  var relParts = relPath.split('/').filter(Boolean);
  lastLoadedInputFolderName = relParts.length >= 2 ? relParts[relParts.length - 2] : '';

  var fileMapByBasename = {};
  arr.forEach(function (f) {
    var name = (f.name || '').toLowerCase();
    fileMapByBasename[name] = f;
    fileMapByBasename[fileBasename(name)] = f;
  });
  showLoading(true);

  // [캐시 우선 즉시 로드] 파일 크기·수정시각이 일치하면 즉시 오픈, 변경된 도면이면 재파싱
  if (window.localStore && typeof window.localStore.loadProject === 'function') {
    window.localStore.loadProject(dxfFile.name).then(function (project) {
      if (isDxfCacheValidForFile(project, dxfFile)) {
        var cachedRefs = (project.dxfImageRefs || []).map(function (r, idx) {
          var base = fileBasename(r.fileName).toLowerCase();
          var matched = fileMapByBasename[base] || fileMapByBasename[(r.fileName || '').toLowerCase()];
          return { id: 'dxfimg-' + idx, x: r.x, y: r.y, fileName: r.fileName, file: matched || null };
        });
        showToast('⚡ 저장된 도면 캐시로 즉시 로드되었습니다.');
        applyDxfLoadResult(dxfFile.name, project.dxfData, cachedRefs, true);
        return;
      }
      readAndParseDxfFromFolder(dxfFile, fileMapByBasename);
    }).catch(function () {
      readAndParseDxfFromFolder(dxfFile, fileMapByBasename);
    });
    return;
  }
  readAndParseDxfFromFolder(dxfFile, fileMapByBasename);
}

function readAndParseSingleDxf(file) {
  file.text().then(function (text) {
    parseDxfWithWorker(text).then(function (result) {
      var imageRefsWithFile = result.rawImageRefs.map(function (r, idx) {
        return { id: 'dxfimg-' + idx, x: r.x, y: r.y, fileName: r.fileName, file: null };
      });
      var fileMeta = { size: file.size, lastModified: file.lastModified };
      applyDxfLoadResult(file.name, result.dxfData, imageRefsWithFile, false, fileMeta);
    }).catch(function (err) {
      console.error('DXF 로드 오류:', err);
      alert('DXF 파일을 여는데 실패했습니다: ' + (err.message || err));
      showLoading(false);
    });
  }).catch(function (err) {
    showLoading(false);
    alert('파일을 읽을 수 없습니다.');
    console.error(err);
  });
}

function loadDxfFile(file) {
  if (!file || !file.name) return;
  lastLoadedInputFolderName = '';
  showLoading(true);

  // [캐시 우선 즉시 로드] 파일 크기·수정시각이 일치하면 즉시 오픈, 변경된 도면이면 재파싱
  if (window.localStore && typeof window.localStore.loadProject === 'function') {
    window.localStore.loadProject(file.name).then(function (project) {
      if (isDxfCacheValidForFile(project, file)) {
        var cachedRefs = (project.dxfImageRefs || []).map(function (r, idx) {
          return { id: 'dxfimg-' + idx, x: r.x, y: r.y, fileName: r.fileName, file: null };
        });
        showToast('⚡ 저장된 도면 캐시로 즉시 로드되었습니다.');
        applyDxfLoadResult(file.name, project.dxfData, cachedRefs, true);
        return;
      }
      readAndParseSingleDxf(file);
    }).catch(function () {
      readAndParseSingleDxf(file);
    });
    return;
  }
  readAndParseSingleDxf(file);
}

var dxfTextGreenCircleIcon = null;
var dxfTextGrayCircleIcon = null;

// DXF 텍스트 포인트 아이콘 고정 크기
var dxfTextIconSizePx = 10;

// DXF 텍스트 포인트 표시 여부 (객체 숨기기 모달)
var dxfTextVisible = true;
// 빨간원(촬영 사진)·파란원(참조 이미지) 표시 여부
var photoMarkersVisible = true;
var dxfImageMarkersVisible = true;
// [V03 방안 A] 조사완료 도면(블록·폴리선) 및 마커 옅은 회색 표시 토글 + O(1) 핀셋 그룹 색인/참조 카운트
var surveyedGrayVisible = safeGetStorage('dmap:surveyedGray', 'true') !== 'false';
var dxfRawFeaturesSource = []; // 순수 경량 GeoJSON 피처 배열 (초기 일괄 지도 객체 생성 없이 지연 생성)
var dxfRawGroupMap = {}; // groupKey -> rawFeature[] (전체 도면 그룹 즉시 색인)
var dxfGroupFeaturesMap = {}; // groupKey ('insert_15' | 'ent_42') -> 실체화된 google.maps.Data.Feature[]
var surveyedGroupCounts = {}; // groupKey -> 연결된 마커 개수 (참조 카운트)
var dxfGroupCategoryMap = {}; // groupKey -> 도면 레이어/블록 분류명
var dxfCategoryGroupsMap = {}; // 분류명 -> groupKey[]
var dxfCategoryCounts = {}; // 분류명 -> 객체(블록/폴리선) 수
var manualGrayGroups = {}; // 다각형 범위 선택으로 수동 회색 지정된 groupKey 맵
var manualGrayCategories = {}; // 객체 표시 모달에서 회색 지정된 레이어/블록 분류명 맵
var isPolygonGrayMode = false; // 다각형 범위 회색 지정 모드 활성 여부
var polygonGrayVertices = []; // 현재 찍고 있는 다각형 꼭짓점 배열 [{ lat, lng }]
var polygonGrayMarkers = []; // 다각형 꼭짓점 점 마커 배열
var polygonGrayShape = null; // 다각형/선 미리보기 오버레이
var polygonGrayMapClickListener = null; // 다각형 모드 전용 지도 클릭 리스너
var polygonGrayUndoStack = []; // 최근 범위 회색 적용/복구 작업 되돌리기 스택
var _detachedDataFactory = null; // 화면 밖 근접 탐색용 초경량 오프스크린 Feature 생성기

function isStandaloneRawDxfTextFeature(rawFeat) {
  if (!rawFeat || !rawFeat.geometry || rawFeat.geometry.type !== 'Point') return false;
  var gKey = rawFeat._groupKey || (rawFeat.properties && rawFeat.properties._groupKey) || null;
  if (gKey && gKey.indexOf('insert_') === 0) return false;
  var props = rawFeat.properties || {};
  if (props.blockName) return false;
  var txt = props.text;
  return txt != null && String(txt).trim() !== '';
}

function resolveRawGroupCategoryName(gKey, rawList) {
  if (!gKey || !rawList || rawList.length === 0) return null;
  var hasNonText = false;
  for (var i = 0; i < rawList.length; i++) {
    if (!isStandaloneRawDxfTextFeature(rawList[i])) {
      hasNonText = true;
      break;
    }
  }
  if (!hasNonText) return null;

  var rawLayer = '';
  var rawBlock = '';
  var entIdx = -1;
  if (gKey.indexOf('insert_') === 0) {
    entIdx = parseInt(gKey.substring(7), 10);
  } else if (gKey.indexOf('ent_') === 0) {
    entIdx = parseInt(gKey.substring(4), 10);
  }
  if (entIdx >= 0 && dxfData && Array.isArray(dxfData.entities) && dxfData.entities[entIdx]) {
    var ent = dxfData.entities[entIdx];
    if (ent.layer) rawLayer = String(ent.layer).trim();
    if (ent.name && String(ent.type || '').toUpperCase() === 'INSERT') {
      rawBlock = String(ent.name).trim();
    }
  }

  var firstProps = rawList[0].properties || {};
  if (!rawLayer && firstProps.layer) rawLayer = String(firstProps.layer).trim();
  if (!rawBlock && firstProps.blockName) rawBlock = String(firstProps.blockName).trim();

  // 익명 블록(*U..., *D..., A$C...)은 표시용 이름에서 제외
  if (rawBlock && (rawBlock.charAt(0) === '*' || /^A\$C/i.test(rawBlock))) {
    rawBlock = '';
  }

  var isDefaultLayer = (!rawLayer || rawLayer === '0' || rawLayer.toUpperCase() === 'DEFPOINTS');
  if (isDefaultLayer) {
    if (rawBlock) return rawBlock;
    return rawLayer || '0';
  }
  // 레이어명이 영문/숫자 코드이고 블록명에 한글 의미명이 들어있는 경우 병기
  if (rawBlock && rawBlock !== rawLayer && /[가-힣]/.test(rawBlock) && !/[가-힣]/.test(rawLayer)) {
    return rawBlock + ' [' + rawLayer + ']';
  }
  return rawLayer;
}

function isGroupCurrentlyGray(groupKey) {
  if (!surveyedGrayVisible || !groupKey) return false;
  if (surveyedGroupCounts[groupKey] > 0) return true;
  if (manualGrayGroups[groupKey] === true) return true;
  var cat = dxfGroupCategoryMap[groupKey];
  if (cat && manualGrayCategories[cat] === true) return true;
  return false;
}

function computeRawFeatureGroupKey(rawFeat, idx) {
  if (!rawFeat) return null;
  if (rawFeat.id != null) {
    var sId = String(rawFeat.id);
    if (sId.indexOf('insert_') === 0) {
      var secondUnderscore = sId.indexOf('_', 7);
      return secondUnderscore > 7 ? sId.substring(0, secondUnderscore) : sId;
    }
    return 'ent_' + sId;
  }
  return idx != null ? ('_idx_' + idx) : null;
}

function registerMaterializedFeature(rawFeat, gFeat) {
  if (!rawFeat || !gFeat) return gFeat;
  if (rawFeat._gFeature) return rawFeat._gFeature;
  rawFeat._gFeature = gFeat;
  if (gFeat.getId && gFeat.getId() == null && rawFeat._rawIdx != null) {
    gFeat.setProperty('_dxfFeatIdx', rawFeat._rawIdx);
  }
  var gKey = rawFeat._groupKey || getFeatureGroupKey(gFeat);
  if (gKey) {
    gFeat.setProperty('_groupKey', gKey);
    if (!dxfGroupFeaturesMap[gKey]) dxfGroupFeaturesMap[gKey] = [];
    dxfGroupFeaturesMap[gKey].push(gFeat);
  }
  dxfGoogleFeaturesSource.push(gFeat);
  return gFeat;
}

function ensureRawFeatureMaterializedOffMap(rawFeat) {
  if (!rawFeat) return null;
  if (rawFeat._gFeature) return rawFeat._gFeature;
  if (typeof google === 'undefined' || !google.maps || !google.maps.Data) return null;
  try {
    if (!_detachedDataFactory) {
      _detachedDataFactory = new google.maps.Data();
    }
    var added = _detachedDataFactory.addGeoJson({ type: 'FeatureCollection', features: [rawFeat] });
    if (added && added.length > 0) {
      var gFeat = added[0];
      _detachedDataFactory.remove(gFeat);
      return registerMaterializedFeature(rawFeat, gFeat);
    }
  } catch (e) {}
  return null;
}

function getFeatureGroupKey(feature) {
  if (!feature) return null;
  if (feature.getProperty) {
    var cached = feature.getProperty('_groupKey');
    if (cached) return cached;
  }
  var rawId = feature.getId ? feature.getId() : null;
  if (rawId != null) {
    var sId = String(rawId);
    if (sId.indexOf('insert_') === 0) {
      var secondUnderscore = sId.indexOf('_', 7);
      return secondUnderscore > 7 ? sId.substring(0, secondUnderscore) : sId;
    }
    return 'ent_' + sId;
  }
  var idx = feature.getProperty ? feature.getProperty('_dxfFeatIdx') : null;
  return idx != null ? ('_idx_' + idx) : null;
}

function isStandaloneDxfTextFeature(feature) {
  if (!feature || !feature.getGeometry) return false;
  var geom = feature.getGeometry();
  if (!geom || !geom.getType || geom.getType() !== 'Point') return false;
  var gKey = getFeatureGroupKey(feature);
  if (gKey && gKey.indexOf('insert_') === 0) return false;
  if (feature.getProperty && feature.getProperty('blockName')) return false;
  var txt = feature.getProperty ? feature.getProperty('text') : null;
  return txt != null && String(txt).trim() !== '';
}

function isSatelliteOrDarkMap() {
  return currentMapType === 'satellite' || currentMapType === '브이월드영상' || currentMapType === 'hybrid';
}

function buildSurveyedFeatureStyle(feature) {
  var geom = feature && feature.getGeometry && feature.getGeometry();
  var geomType = geom && geom.getType ? geom.getType() : '';
  if (geomType === 'Point') {
    if (!dxfTextVisible) return { visible: false, clickable: false };
    return {
      icon: getDxfTextGrayCircleIcon(),
      clickable: false
    };
  }
  var isDark = isSatelliteOrDarkMap();
  var grayHex = isDark ? '#94A3B8' : '#C5CCD6';
  var thick = feature && feature.getProperty ? feature.getProperty('thick') : false;
  return {
    strokeColor: grayHex,
    strokeWeight: thick ? 2.5 : 1,
    strokeOpacity: isDark ? 0.78 : 0.65,
    fillColor: grayHex,
    fillOpacity: isDark ? 0.06 : 0.04,
    clickable: false
  };
}

// [V05] 조사 취소·원색 복구 시 사용할 기본 CAD 객체 스타일 빌더
function buildNormalFeatureStyle(feature) {
  var geom = feature && feature.getGeometry && feature.getGeometry();
  var geomType = geom && geom.getType ? geom.getType() : '';
  if (geomType === 'Point') {
    if (!dxfTextVisible) {
      return { visible: false, clickable: false };
    }
    var text = feature.getProperty('text');
    if (text != null && String(text).trim() !== '') {
      return {
        icon: getDxfTextGreenCircleIcon(),
        clickable: true
      };
    }
    return {
      icon: getDxfTextGrayCircleIcon(),
      clickable: false
    };
  }
  var strokeColor = (feature && feature.getProperty ? feature.getProperty('strokeColor') : null) || '#333';
  var fillColor = (feature && feature.getProperty ? feature.getProperty('fillColor') : null) || strokeColor;
  var thick = feature && feature.getProperty ? feature.getProperty('thick') : false;
  var strokeWeight = thick ? 3 : 1;
  return {
    strokeColor: strokeColor,
    strokeWeight: strokeWeight,
    strokeOpacity: 0.9,
    fillColor: fillColor,
    fillOpacity: 0.06,
    clickable: false
  };
}

// [O(1) 핀셋 스타일 갱신] 전체 도면 리렌더링 없이 해당 블록/폴리선 그룹 조각들만 0.001초 즉시 변경·복구
function applySingleGroupStyleOnMap(groupKey) {
  if (!groupKey || !map || !map.data || !dxfGroupFeaturesMap) return;
  var list = dxfGroupFeaturesMap[groupKey];
  if (!list || list.length === 0) return;
  var shouldGray = isGroupCurrentlyGray(groupKey);
  for (var i = 0; i < list.length; i++) {
    var f = list[i];
    if (!f) continue;
    try {
      if (shouldGray && !isStandaloneDxfTextFeature(f)) {
        map.data.overrideStyle(f, buildSurveyedFeatureStyle(f));
      } else {
        // [V05] 초기 로딩부터 setStyle(fn)에서 회색으로 그려졌던 피처도 확실히 본래 색으로 복구
        map.data.revertStyle(f);
        map.data.overrideStyle(f, buildNormalFeatureStyle(f));
      }
    } catch (e) {}
  }
}

// 토글 스위치 전환·배경지도 변경·초기 로드·전체 삭제 시 일괄 동기화
function refreshAllSurveyedStylesOnMap() {
  if (!map || !map.data) return;
  try {
    map.data.revertStyle();
    var st = map.data.getStyle();
    if (st) map.data.setStyle(st);
  } catch (e) {}
}

// 과거 저장 마커(객체 고유번호 미보유) 복원용 정밀 일치 탐색기 (좌표 변환 미세 오차 고려 5cm 허용)
function findExactGroupKeyAtDxf(x, y) {
  if (typeof x !== 'number' || typeof y !== 'number' || !isFinite(x) || !isFinite(y)) return null;
  var ll = dxfToLatLng(x, y);
  if (!ll || typeof google === 'undefined' || !google.maps) return null;
  var targetLatLng = new google.maps.LatLng(ll.lat, ll.lng);
  var cands = findNearbyFacilities(targetLatLng, 0.08);
  if (!cands || cands.length === 0) return null;

  // 1순위: 블록 삽입점(blockInsertX, blockInsertY) 정확 일치 (5cm 이내)
  var bestBlockKey = null;
  var bestBlockDist = Infinity;
  for (var i = 0; i < cands.length; i++) {
    var item = cands[i];
    if (item && item.bx != null && item.by != null && item.feature) {
      var dBlock = Math.hypot(item.bx - x, item.by - y);
      if (dBlock <= 0.05 && dBlock < bestBlockDist) {
        var bKey = item.groupKey || getFeatureGroupKey(item.feature);
        if (bKey) {
          bestBlockDist = dBlock;
          bestBlockKey = bKey;
        }
      }
    }
  }
  if (bestBlockKey) return bestBlockKey;

  // 2순위: 폴리선/도형 선분 위 정확 일치 (5cm 이내, 순수 DXF 문자 제외)
  for (var j = 0; j < cands.length; j++) {
    var pItem = cands[j];
    if (!pItem || !pItem.feature || isStandaloneDxfTextFeature(pItem.feature)) continue;
    if (pItem.distance <= 0.05) {
      var pKey = pItem.groupKey || getFeatureGroupKey(pItem.feature);
      if (pKey) return pKey;
    }
  }
  return null;
}

function registerPhotoSurveyGroup(photo, skipMapApply) {
  if (!photo) return;
  if (photo._registeredGroupKey) {
    unregisterPhotoSurveyGroup(photo, skipMapApply);
  }
  var gKey = photo.targetGroupKey || null;
  var hasRawGroups = dxfRawGroupMap && Object.keys(dxfRawGroupMap).length > 0;
  if (!gKey || (hasRawGroups && !dxfRawGroupMap[gKey])) {
    gKey = findExactGroupKeyAtDxf(photo.x, photo.y);
    if (gKey) photo.targetGroupKey = gKey;
  }
  if (!gKey) return;
  photo._registeredGroupKey = gKey;
  var prev = surveyedGroupCounts[gKey] || 0;
  surveyedGroupCounts[gKey] = prev + 1;
  if (!skipMapApply && prev === 0) {
    applySingleGroupStyleOnMap(gKey);
  }
}

function unregisterPhotoSurveyGroup(photo, skipMapApply) {
  if (!photo) return;
  var gKey = photo._registeredGroupKey || photo.targetGroupKey || null;
  photo._registeredGroupKey = null;
  if (!gKey || !surveyedGroupCounts[gKey]) return;
  surveyedGroupCounts[gKey] -= 1;
  if (surveyedGroupCounts[gKey] <= 0) {
    delete surveyedGroupCounts[gKey];
    if (!skipMapApply) {
      applySingleGroupStyleOnMap(gKey);
    }
  }
}

function rebuildSurveyedGroupsFromPhotos(skipMapRefresh) {
  surveyedGroupCounts = {};
  (photos || []).forEach(function (p) {
    if (!p) return;
    p._registeredGroupKey = null;
    registerPhotoSurveyGroup(p, true);
  });
  if (!skipMapRefresh) {
    refreshAllSurveyedStylesOnMap();
  }
}

function clearAllSurveyedGroups() {
  surveyedGroupCounts = {};
  (photos || []).forEach(function (p) {
    if (p) p._registeredGroupKey = null;
  });
  refreshAllSurveyedStylesOnMap();
}

function getDxfTextGreenCircleIcon() {
  if (dxfTextGreenCircleIcon) return dxfTextGreenCircleIcon;
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<circle cx="12" cy="12" r="10" fill="#00C853" fill-opacity="0.2" stroke="#FFFFFF" stroke-width="1.0"/></svg>';
  var s = dxfTextIconSizePx;
  dxfTextGreenCircleIcon = {
    url: 'data:image/svg+xml,' + encodeURIComponent(svg),
    scaledSize: new google.maps.Size(s, s),
    anchor: new google.maps.Point(s / 2, s / 2)
  };
  return dxfTextGreenCircleIcon;
}

function getDxfTextGrayCircleIcon() {
  if (dxfTextGrayCircleIcon) return dxfTextGrayCircleIcon;
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<circle cx="12" cy="12" r="10" fill="#888888" fill-opacity="0.2" stroke="#FFFFFF" stroke-width="1.0"/></svg>';
  var s = dxfTextIconSizePx;
  dxfTextGrayCircleIcon = {
    url: 'data:image/svg+xml,' + encodeURIComponent(svg),
    scaledSize: new google.maps.Size(s, s),
    anchor: new google.maps.Point(s / 2, s / 2)
  };
  return dxfTextGrayCircleIcon;
}

var spatialIndex = null;
var spatialIndexCellSize = 0.0005; // ~50m 격자 크기
// [안전장치] 격자 반복 횟수 상한. 이보다 크면 존재하는 셀만 순회/별도 목록으로 처리하여 브라우저 멈춤 방지
var SPATIAL_MAX_CELL_LOOP = 200000;
var spatialIndexOversize = []; // 비정상적으로 큰 단일 피처(격자에 넣으면 멈출 수 있는 것)

// 순수 GeoJSON 피처 좌표 배열에서 직접 바운딩 박스 및 도형 크기(_spanDeg) 고속 산출 (Google Maps 객체 생성 비용 0)
function getRawFeatureLatLngBounds(rawFeat) {
  if (!rawFeat) return null;
  if (rawFeat._bounds) return rawFeat._bounds;
  var geom = rawFeat.geometry;
  if (!geom || !geom.type || !geom.coordinates) return null;
  var gType = geom.type;
  var coords = geom.coordinates;
  var minLat = Infinity, maxLat = -Infinity;
  var minLng = Infinity, maxLng = -Infinity;

  if (gType === 'Point') {
    var lng0 = coords[0], lat0 = coords[1];
    if (!isFinite(lat0) || !isFinite(lng0)) return null;
    minLat = maxLat = lat0;
    minLng = maxLng = lng0;
  } else if (gType === 'LineString') {
    for (var i = 0; i < coords.length; i++) {
      var c = coords[i];
      if (!c) continue;
      var lng = c[0], lat = c[1];
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
    }
  } else if (gType === 'Polygon' && coords[0]) {
    var ring = coords[0];
    for (var j = 0; j < ring.length; j++) {
      var rc = ring[j];
      if (!rc) continue;
      var rlng = rc[0], rlat = rc[1];
      if (rlat < minLat) minLat = rlat;
      if (rlat > maxLat) maxLat = rlat;
      if (rlng < minLng) minLng = rlng;
      if (rlng > maxLng) maxLng = rlng;
    }
  } else {
    return null;
  }

  if (!isFinite(minLat) || !isFinite(minLng)) return null;
  var b = { minLat: minLat, maxLat: maxLat, minLng: minLng, maxLng: maxLng };
  rawFeat._bounds = b;
  rawFeat._spanDeg = Math.max(maxLat - minLat, maxLng - minLng);
  return b;
}

function buildSpatialIndex() {
  spatialIndex = {};
  spatialIndexOversize = [];
  if (!dxfRawFeaturesSource || dxfRawFeaturesSource.length === 0) return;
  
  for (var i = 0; i < dxfRawFeaturesSource.length; i++) {
    var rawFeat = dxfRawFeaturesSource[i];
    if (!rawFeat || !rawFeat.geometry) continue;
    
    var bounds = getRawFeatureLatLngBounds(rawFeat);
    if (!bounds) continue;
    
    var startLatCell = Math.floor(bounds.minLat / spatialIndexCellSize);
    var endLatCell = Math.floor(bounds.maxLat / spatialIndexCellSize);
    var startLngCell = Math.floor(bounds.minLng / spatialIndexCellSize);
    var endLngCell = Math.floor(bounds.maxLng / spatialIndexCellSize);
    
    // 단일 피처가 비정상적으로 넓은 범위라면 격자에 넣지 않고 별도 목록으로 관리
    if ((endLatCell - startLatCell + 1) * (endLngCell - startLngCell + 1) > SPATIAL_MAX_CELL_LOOP) {
      spatialIndexOversize.push(rawFeat);
      continue;
    }
    
    for (var latCell = startLatCell; latCell <= endLatCell; latCell++) {
      for (var lngCell = startLngCell; lngCell <= endLngCell; lngCell++) {
        var key = latCell + ',' + lngCell;
        if (!spatialIndex[key]) spatialIndex[key] = [];
        spatialIndex[key].push(rawFeat);
      }
    }
  }
}

var _dynamicMapRafId = null;
var _lastDynamicCenter = null;
var activeMapFeaturesByFid = {};

// [2단계 초고속 지연 생성 & 다단계 LOD] 화면에 실제로 들어온 격자의 도면 선만 그때그때 Google Feature로 생성하여 주입
function updateDynamicMapData() {
  if (!map || !dxfRawFeaturesSource || !spatialIndex) return;

  var zoom = map.getZoom();
  
  // 최소 줌레벨 미만인 경우 지도 렌더러를 완전히 비워 렉 방지
  if (zoom < DXF_RENDER_MIN_ZOOM) {
    var activeKeys = Object.keys(activeMapFeaturesByFid);
    for (var ak = 0; ak < activeKeys.length; ak++) {
      map.data.remove(activeMapFeaturesByFid[activeKeys[ak]]);
    }
    activeMapFeaturesByFid = {};
    return;
  }

  var bounds = map.getBounds();
  if (!bounds) return;

  var sw = bounds.getSouthWest();
  var ne = bounds.getNorthEast();

  // 화면 경계에 1셀(약 50m)의 여유 마진을 주어, 드래그 시 도면선이 잘리지 않고 미리 로드되어 유지되도록 함
  var bufferCells = (zoom >= 15) ? 1 : 0;
  var startLatCell = Math.floor(sw.lat() / spatialIndexCellSize) - bufferCells;
  var endLatCell = Math.floor(ne.lat() / spatialIndexCellSize) + bufferCells;
  var startLngCell = Math.floor(sw.lng() / spatialIndexCellSize) - bufferCells;
  var endLngCell = Math.floor(ne.lng() / spatialIndexCellSize) + bufferCells;

  function getGFeatureFid(feature) {
    var id = feature.getId();
    if (id != null) return 'id_' + id;
    var idx = feature.getProperty('_dxfFeatIdx');
    if (idx != null) return 'idx_' + idx;
    return null;
  }

  // 1. 현재 화면 바운더리(+여유 마진) 격자 셀에서 표시 대상 경량 GeoJSON 수집 + 원거리 축소 자동 간소화(LOD)
  var visibleRawMap = {};
  var isVeryLowZoom = (zoom < 14);
  var isMidLowZoom = (zoom >= 14 && zoom < 16);

  function collectCellFeatures(cellRawList) {
    for (var i = 0; i < cellRawList.length; i++) {
      var rf = cellRawList[i];
      var gType = rf.geometry && rf.geometry.type;
      if (isVeryLowZoom) {
        // 초원거리(전체보기 등): 문자 Point 및 ~6m 미만 미세 기호·단편 생략 (주요 도로·폴리선은 100% 유지)
        if (gType === 'Point') continue;
        if (rf._spanDeg !== undefined && rf._spanDeg < 0.000055) continue;
      } else if (isMidLowZoom) {
        // 중원거리(zoom 14~15): zoom 14에서는 Point 생략, ~2.8m 미만 미세 블록 내부 잔선만 생략 (확대 즉시 100% 복원)
        if (zoom < 15 && gType === 'Point') continue;
        if (rf._isBlockPiece && rf._spanDeg !== undefined && rf._spanDeg < 0.000025) continue;
      }
      if (rf._fid) {
        visibleRawMap[rf._fid] = rf;
      }
    }
  }

  var cellLoopCount = (endLatCell - startLatCell + 1) * (endLngCell - startLngCell + 1);
  if (cellLoopCount <= SPATIAL_MAX_CELL_LOOP) {
    for (var latCell = startLatCell; latCell <= endLatCell; latCell++) {
      for (var lngCell = startLngCell; lngCell <= endLngCell; lngCell++) {
        var key = latCell + ',' + lngCell;
        var cellFeatures = spatialIndex[key];
        if (cellFeatures) collectCellFeatures(cellFeatures);
      }
    }
  } else {
    Object.keys(spatialIndex).forEach(function (k) {
      var comma = k.indexOf(',');
      var la = parseInt(k.substring(0, comma), 10);
      var ln = parseInt(k.substring(comma + 1), 10);
      if (la >= startLatCell && la <= endLatCell && ln >= startLngCell && ln <= endLngCell) {
        collectCellFeatures(spatialIndex[k]);
      }
    });
  }
  if (spatialIndexOversize && spatialIndexOversize.length > 0) {
    collectCellFeatures(spatialIndexOversize);
  }

  // 2. 현재 지도 위에 있는 피처 스캔 — 추적 맵(activeMapFeaturesByFid) 기반 O(활성피처) 제거
  var currentFeaturesOnMap = activeMapFeaturesByFid;
  var activeFids = Object.keys(currentFeaturesOnMap);
  for (var r = 0; r < activeFids.length; r++) {
    var activeFid = activeFids[r];
    if (!visibleRawMap[activeFid]) {
      map.data.remove(currentFeaturesOnMap[activeFid]);
      delete currentFeaturesOnMap[activeFid];
    }
  }

  // 3. 화면 내부 피처 주입 (이미 생성된 Google Feature는 즉시 재사용, 처음 화면에 진입한 피처만 지연 일괄 생성!)
  var toMaterialize = [];
  var fids = Object.keys(visibleRawMap);
  for (var v = 0; v < fids.length; v++) {
    var fidKey = fids[v];
    if (currentFeaturesOnMap[fidKey]) continue;
    var rawItem = visibleRawMap[fidKey];
    if (rawItem._gFeature) {
      map.data.add(rawItem._gFeature);
      activeMapFeaturesByFid[fidKey] = rawItem._gFeature;
    } else {
      toMaterialize.push(rawItem);
    }
  }

  if (toMaterialize.length > 0) {
    try {
      var addedList = map.data.addGeoJson({ type: 'FeatureCollection', features: toMaterialize }) || [];
      if (addedList.length === toMaterialize.length) {
        for (var mIdx = 0; mIdx < addedList.length; mIdx++) {
          var matFeat = registerMaterializedFeature(toMaterialize[mIdx], addedList[mIdx]);
          if (toMaterialize[mIdx]._fid && matFeat) {
            activeMapFeaturesByFid[toMaterialize[mIdx]._fid] = matFeat;
          }
        }
      } else {
        // 개수 불일치 예외 시 ID 기반 안전 매칭
        var rawById = {};
        for (var a = 0; a < toMaterialize.length; a++) {
          rawById[toMaterialize[a]._fid] = toMaterialize[a];
        }
        for (var b = 0; b < addedList.length; b++) {
          var af = addedList[b];
          var afFid = getGFeatureFid(af);
          if (afFid && rawById[afFid]) {
            var matFeatFallback = registerMaterializedFeature(rawById[afFid], af);
            if (matFeatFallback) activeMapFeaturesByFid[afFid] = matFeatFallback;
          }
        }
      }
    } catch (batchErr) {
      // 일부 비정상 도형이 섞여 일괄 추가 실패 시 개별 안전 주입
      for (var s = 0; s < toMaterialize.length; s++) {
        try {
          var singleAdded = map.data.addGeoJson({ type: 'FeatureCollection', features: [toMaterialize[s]] });
          if (singleAdded && singleAdded.length > 0) {
            var matSingle = registerMaterializedFeature(toMaterialize[s], singleAdded[0]);
            if (toMaterialize[s]._fid && matSingle) {
              activeMapFeaturesByFid[toMaterialize[s]._fid] = matSingle;
            }
          }
        } catch (ign) {}
      }
    }
  }
}

/** 드래그/화면 이동 중 부드러운 도면 갱신 스케줄러 (rAF 스로틀링 & 거리 필터링) */
function scheduleDynamicMapDataUpdate() {
  if (_dynamicMapRafId) return;
  _dynamicMapRafId = requestAnimationFrame(function () {
    _dynamicMapRafId = null;
    if (!map) return;
    var center = map.getCenter();
    if (!center) return;
    if (_lastDynamicCenter) {
      var dLat = Math.abs(center.lat() - _lastDynamicCenter.lat);
      var dLng = Math.abs(center.lng() - _lastDynamicCenter.lng);
      // 약 35m 이상 이동했을 때만 갱신 (불필요한 반복 연산 차단 및 배터리 절감)
      if (dLat < 0.00035 && dLng < 0.00035) {
        return;
      }
    }
    _lastDynamicCenter = { lat: center.lat(), lng: center.lng() };
    updateDynamicMapData();
  });
}

function getFeatureLatLngBounds(feature) {
  var geom = feature.getGeometry();
  var type = geom.getType();
  var minLat = Infinity, maxLat = -Infinity;
  var minLng = Infinity, maxLng = -Infinity;
  function update(lat, lng) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  if (type === 'Point') {
    var pt = geom.get();
    update(pt.lat(), pt.lng());
  } else if (type === 'LineString') {
    var arr = geom.getArray();
    arr.forEach(function (pt) { update(pt.lat(), pt.lng()); });
  } else if (type === 'Polygon') {
    var path = geom.getAt(0);
    if (path && path.getArray) {
      var arr = path.getArray();
      arr.forEach(function (pt) { update(pt.lat(), pt.lng()); });
    }
  } else {
    return null;
  }
  return { minLat: minLat, maxLat: maxLat, minLng: minLng, maxLng: maxLng };
}

function applyDxfToMap() {
  if (!map || !dxfData || !window.DxfToGeoJSON) return;
  spatialIndex = null;
  spatialIndexOversize = [];
  dxfRawFeaturesSource = [];
  dxfRawGroupMap = {};
  dxfGroupCategoryMap = {};
  dxfCategoryGroupsMap = {};
  dxfCategoryCounts = {};
  dxfGoogleFeaturesSource = [];
  dxfGroupFeaturesMap = {};
  
  try {
    // 1) DXF → 순수 경량 GeoJSON 변환
    var geoJson = window.DxfToGeoJSON.dxfToGeoJSON(dxfData);
    
    // 2) 기존 맵 데이터 초기 청소
    map.data.revertStyle();
    map.data.forEach(function (feature) { map.data.remove(feature); });
    activeMapFeaturesByFid = {};
    
    if (geoJson.features && geoJson.features.length > 0) {
      // 3) [2단계 핵심] 수만 개 전체 addGeoJson 일괄 주입·삭제를 완전히 생략하고 경량 메타·그룹 색인만 즉시 구축 (<5ms)
      dxfRawFeaturesSource = geoJson.features;
      for (var idx = 0; idx < dxfRawFeaturesSource.length; idx++) {
        var rf = dxfRawFeaturesSource[idx];
        if (!rf) continue;
        if (!rf.properties) rf.properties = {};
        rf._rawIdx = idx;
        rf._fid = (rf.id != null) ? ('id_' + rf.id) : ('idx_' + idx);
        var gKey = computeRawFeatureGroupKey(rf, idx);
        rf._groupKey = gKey;
        rf._isBlockPiece = !!(gKey && gKey.indexOf('insert_') === 0);
        rf._gFeature = null;
        rf.properties._dxfFeatIdx = idx;
        if (gKey) {
          rf.properties._groupKey = gKey;
          if (!dxfRawGroupMap[gKey]) dxfRawGroupMap[gKey] = [];
          dxfRawGroupMap[gKey].push(rf);
        }
      }

      // 3-B) 그룹별 도면 레이어/블록 분류 색인 구축 (사이드 메뉴 [객체 표시] & 다각형 필터용)
      var rawGroupKeys = Object.keys(dxfRawGroupMap);
      for (var gkIdx = 0; gkIdx < rawGroupKeys.length; gkIdx++) {
        var gk = rawGroupKeys[gkIdx];
        var catName = resolveRawGroupCategoryName(gk, dxfRawGroupMap[gk]);
        if (catName) {
          dxfGroupCategoryMap[gk] = catName;
          if (!dxfCategoryGroupsMap[catName]) dxfCategoryGroupsMap[catName] = [];
          dxfCategoryGroupsMap[catName].push(gk);
          dxfCategoryCounts[catName] = (dxfCategoryCounts[catName] || 0) + 1;
        }
      }
      
      // 4) 순수 JS 좌표 배열 기반 초고속 공간 인덱스 구축
      try {
        buildSpatialIndex();
      } catch (idxErr) {
        console.warn('공간 인덱스 구축 오류:', idxErr);
      }

      // 이미 로드된 마커가 있는 경우(좌표계 전환 등) 그룹 카운트 즉시 동기화
      if (photos && photos.length > 0) {
        rebuildSurveyedGroupsFromPhotos(true);
      }
      
      // 5) 지도 데이터 스타일 지정 (화면 진입으로 지연 생성되는 피처도 조사완료·지정 회색 즉시 반영)
      map.data.setStyle(function (feature) {
        var gKey = getFeatureGroupKey(feature);
        if (isGroupCurrentlyGray(gKey) && !isStandaloneDxfTextFeature(feature)) {
          return buildSurveyedFeatureStyle(feature);
        }
        return buildNormalFeatureStyle(feature);
      });
      
      // 6) 도면 외곽 바운더리 매핑
      try {
        dxfBoundsLatLng = boundsFromGeoJSON(geoJson);
      } catch (bErr) {
        dxfBoundsLatLng = null;
      }
      
      // 7) 최초 1회 현재 화면 영역에 보이는 도면 선들만 지연 생성하여 주입
      try {
        updateDynamicMapData();
      } catch (dynErr) {
        console.warn('동적 지도 데이터 갱신 오류:', dynErr);
      }
    } else {
      dxfBoundsLatLng = null;
    }
  } catch (err) {
    console.error('applyDxfToMap 치명적 오류:', err);
    if (typeof showToast === 'function') showToast('⚠️ 도면 일부를 지도에 표시하지 못했습니다.');
  }
}

function showDxfTextModal(text) {
  var modal = getEl('dxf-text-modal');
  var body = document.getElementById('dxf-text-modal-body');
  if (body) body.textContent = text == null ? '' : String(text);
  if (modal) modal.classList.add('active');
}

function hideDxfTextModal() {
  var modal = getEl('dxf-text-modal');
  if (modal) modal.classList.remove('active');
}

function bindDxfTextModal() {
  var modal = getEl('dxf-text-modal');
  var closeBtn = document.getElementById('dxf-text-modal-close');
  if (closeBtn) closeBtn.addEventListener('click', hideDxfTextModal);
  if (modal) modal.addEventListener('click', function (e) {
    if (e.target === modal) hideDxfTextModal();
  });
}

function showDeleteDataModal() {
  var modal = getEl('delete-data-modal');
  if (modal) modal.classList.add('active');
}

function hideDeleteDataModal() {
  var modal = getEl('delete-data-modal');
  if (modal) modal.classList.remove('active');
}

function deleteDataForProject() {
  if (!dxfFileFullName || !window.localStore) {
    alert('저장된 자료가 없습니다.');
    return;
  }
  if (!confirm('현재 도면의 모든 사진, 메모, 텍스트 데이터 및 저장 폴더 파일을 삭제하시겠습니까?\n(도면 자체는 유지됩니다)')) return;

  var beforeTextCount = texts ? texts.length : 0;
  var beforePhotoCount = photos ? photos.length : 0;

  showLoading(true);

  // 1. localFs 로컬 저장소 폴더 일괄 삭제 (도면 폴더 전체 삭제)
  var fsDeletePromise = Promise.resolve();
  if (window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir() && typeof window.localFs.deleteDrawingFiles === 'function') {
    fsDeletePromise = window.localFs.deleteDrawingFiles(dxfFileFullName).catch(function (fsErr) {
      console.warn('[localFs] 로컬 폴더 일괄 삭제 오류:', fsErr);
    });
  }

  // 2. localStore IndexedDB 데이터 삭제 (사진 일괄 삭제 + texts 초기화, 도면 형상 캐시는 보존)
  fsDeletePromise.then(function () {
    return window.localStore.deleteProjectData(dxfFileFullName);
  }).then(function (deletedPhotoCount) {
    resetLastSpecs();
    texts = [];
    photos = [];
    manualGrayGroups = {};
    manualGrayCategories = {};
    polygonGrayUndoStack = [];
    syncGlobalCollections();
    clearAllSurveyedGroups();
    
    // 사진번호 카운터 초기화 (도면 dmap:lastDxfFile는 유지하여 도면 보존)
    safeRemoveStorage('dmap:lastPhotoNumber');
    
    drawPhotoMarkers();
    drawTextMarkers();
    hideDeleteDataModal();
    hidePhotoModal();
    updateFileNameDisplay();

    var actualPhotoDeleted = (deletedPhotoCount != null && deletedPhotoCount > 0) ? deletedPhotoCount : beforePhotoCount;
    if (actualPhotoDeleted === 0 && beforeTextCount === 0) {
      alert('삭제할 데이터가 없습니다. (도면은 유지됩니다)');
    } else {
      alert('사진 ' + actualPhotoDeleted + '개, 텍스트 ' + beforeTextCount + '개 및 저장 폴더 삭제 완료\n(도면은 유지됩니다)');
    }
  }).catch(function (err) {
    console.error('자료 삭제 실패:', err);
    alert('삭제 실패: ' + (err && err.message ? err.message : '알 수 없음'));
  }).finally(function () {
    showLoading(false);
  });
}

function bindDeleteDataModal() {
  var modal = getEl('delete-data-modal');
  var closeBtn = document.getElementById('delete-data-close');
  var cancelBtn = document.getElementById('delete-data-cancel');
  var confirmBtn = document.getElementById('delete-data-confirm');
  if (closeBtn) closeBtn.addEventListener('click', hideDeleteDataModal);
  if (cancelBtn) cancelBtn.addEventListener('click', hideDeleteDataModal);
  if (confirmBtn) {
    // [V05] 모바일 키보드가 열려 있을 때 첫 탭이 키보드 닫힘으로 씹히는 현상 방지
    confirmBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    confirmBtn.addEventListener('click', deleteDataForProject);
  }
  if (modal) modal.addEventListener('click', function (e) {
    if (e.target === modal) hideDeleteDataModal();
  });
}

/** ADMAP처럼 vConsole 토글. 열릴 때 진단 보고서를 로그로 출력해 프로그램 전체 상태 확인에 활용 */
function toggleVConsole() {
  var vcSwitch = document.querySelector('.vc-switch');
  if (vcSwitch) {
    vcSwitch.click();
    try {
      console.log('[new_dmap] vConsole 토글됨');
      console.log(buildConsoleReport());
    } catch (e) { }
    return;
  }
  var vc = window.vConsole || (typeof vConsole !== 'undefined' ? vConsole : null);
  if (vc) {
    var vcPanel = document.querySelector('.vc-panel');
    var isOpen = vcPanel && vcPanel.offsetParent !== null && vcPanel.style.display !== 'none';
    if (isOpen) {
      vc.hide();
    } else {
      vc.show();
      try {
        console.log('[new_dmap] vConsole 열림');
        console.log(buildConsoleReport());
      } catch (e) { }
    }
  } else {
    // vConsole 미로드 시: 내장 콘솔 모달로 보고서 표시
    var modal = document.getElementById('console-modal');
    var body = document.getElementById('console-modal-body');
    if (body) body.textContent = buildConsoleReport();
    if (modal) modal.classList.add('active');
  }
}

function bindConsoleModal() {
  var modal = document.getElementById('console-modal');
  var closeBtn = document.getElementById('console-modal-close');
  if (closeBtn) closeBtn.addEventListener('click', function () {
    if (modal) modal.classList.remove('active');
  });
  if (modal) modal.addEventListener('click', function (e) {
    if (e.target === modal) modal.classList.remove('active');
  });
}

/** 좌표계 선택 모달 */
function showCrsModal() {
  var modal = getEl('crs-modal');
  var container = document.getElementById('crs-options-container');
  if (!modal || !container) return;
  var C = window.DMAP_CONFIG || {};
  var options = C.CRS_OPTIONS || [
    { code: 'EPSG:5186', label: '중부원점 (5186)', detail: 'lon_0=127°' },
    { code: 'EPSG:5187', label: '동부원점 (5187)', detail: 'lon_0=129°' }
  ];
  container.innerHTML = '';
  var colors = ['#007AFF', '#34C759', '#5856D6', '#FF9500'];
  options.forEach(function (opt, idx) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.style.cssText = 'text-align:left; padding:12px; background:' + (colors[idx % colors.length]) + ';';
    btn.style.opacity = (opt.code === currentCrs) ? '1' : '0.6';
    btn.innerHTML = '<strong>' + opt.code + '</strong> — ' + opt.label + '<br><span style="font-size:12px; opacity:0.9;">' + opt.detail + '</span>';
    btn.addEventListener('click', function () {
      changeCrs(opt.code);
      hideCrsModal();
    });
    container.appendChild(btn);
  });
  modal.classList.add('active');
}

function hideCrsModal() {
  var modal = getEl('crs-modal');
  if (modal) modal.classList.remove('active');
  // 취소 시 대기 중인 파일 로드 정보 초기화
  pendingLoadFile = null;
  pendingLoadFolderFiles = null;
}

function bindCrsModal() {
  var modal = getEl('crs-modal');
  var closeBtn = document.getElementById('crs-modal-close');
  if (closeBtn) closeBtn.addEventListener('click', hideCrsModal);
  if (modal) modal.addEventListener('click', function (e) {
    if (e.target === modal) hideCrsModal();
  });
}

function changeCrs(newCrs) {
  currentCrs = newCrs;
  safeSetStorage('dmap:crs', newCrs);
  if (window.DxfToGeoJSON && window.DxfToGeoJSON.setCrs) {
    window.DxfToGeoJSON.setCrs(newCrs);
  }
  updateCrsDisplay();
  
  if (pendingLoadFile) {
    var file = pendingLoadFile;
    pendingLoadFile = null;
    loadDxfFile(file);
  } else if (pendingLoadFolderFiles) {
    var files = pendingLoadFolderFiles;
    pendingLoadFolderFiles = null;
    loadDxfFromFolder(files);
  } else if (dxfData) {
    // 도면이 이미 로드된 상태면 새 좌표계로 다시 렌더링
    applyDxfToMap();
    drawPhotoMarkers();
    drawTextMarkers();
    drawDxfImageMarkers();
    fitDxfToView();
  }
}

function updateCrsDisplay() {
  var code = currentCrs || 'EPSG:5186';
  var selectorCrsDisplay = document.getElementById('map-selector-crs-display');
  if (selectorCrsDisplay) {
    selectorCrsDisplay.textContent = code;
  }
  var menuMapTypeCrs = document.getElementById('menu-map-type-crs');
  if (menuMapTypeCrs) {
    menuMapTypeCrs.textContent = '(' + code + ')';
  }
}

function buildConsoleReport() {
  var lines = [];
  lines.push('new_dmap 콘솔');
  lines.push('------------------------------');

  if (!map) {
    lines.push('map: 초기화되지 않음');
  } else {
    lines.push('map: OK (zoom=' + map.getZoom() + ')');
  }

  if (!dxfData) {
    lines.push('dxfData: 없음 (DXF 미로딩)');
  } else {
    var entCount = Array.isArray(dxfData.entities) ? dxfData.entities.length : 0;
    lines.push('dxfData.entities: ' + entCount + ' 개');
  }

  var totalFeatures = 0;
  var pointFeatures = 0;
  var textPoints = 0;
  var noTextPoints = 0;
  var textSamples = [];

  if (map && map.data) {
    map.data.forEach(function (f) {
      totalFeatures++;
      var g = f.getGeometry && f.getGeometry();
      if (!g || !g.getType) return;
      var t = g.getType();
      if (t === 'Point') {
        pointFeatures++;
        var txt = f.getProperty && f.getProperty('text');
        var s = txt != null ? String(txt).trim() : '';
        if (s) {
          textPoints++;
          if (textSamples.length < 10) {
            textSamples.push(s);
          }
        } else {
          noTextPoints++;
        }
      }
    });
  }

  lines.push('GeoJSON Feature 수: ' + totalFeatures);
  lines.push('Point Feature 수: ' + pointFeatures);
  lines.push(' ├─ text 있는 Point: ' + textPoints);
  lines.push(' └─ text 없는 Point: ' + noTextPoints);

  // 원본 DXF 엔티티에서 TEXT/MTEXT/ATTRIB 계열 통계
  if (dxfData && Array.isArray(dxfData.entities)) {
    var rawTextCount = 0;
    var rawMTextCount = 0;
    var rawAttribCount = 0;
    var rawSamples = [];
    dxfData.entities.forEach(function (e) {
      if (!e || !e.type) return;
      var t = String(e.type).toUpperCase();
      if (t === 'TEXT') rawTextCount++;
      else if (t === 'MTEXT') rawMTextCount++;
      else if (t === 'ATTRIB' || t === 'ATTDEF') rawAttribCount++;

      if (rawSamples.length < 5 && (t === 'TEXT' || t === 'MTEXT' || t === 'ATTRIB' || t === 'ATTDEF')) {
        rawSamples.push({
          type: t,
          layer: e.layer,
          position: e.position,
          insertionPoint: e.insertionPoint || e.insert,
          text: e.text,
          value: e.value,
          string: e.string,
          height: e.height,
          rotation: e.rotation
        });
      }
    });

    lines.push('');
    lines.push('원본 DXF 엔티티(TEXT/MTEXT/ATTRIB):');
    lines.push('  TEXT  개수: ' + rawTextCount);
    lines.push('  MTEXT 개수: ' + rawMTextCount);
    lines.push('  ATTRIB/ATTDEF 개수: ' + rawAttribCount);

    if (rawSamples.length > 0) {
      lines.push('');
      lines.push('원본 엔티티 샘플(최대 5개):');
      rawSamples.forEach(function (s, idx) {
        lines.push('  [' + (idx + 1) + '] ' + JSON.stringify(s));
      });
    } else {
      lines.push('');
      lines.push('TEXT/MTEXT/ATTRIB 엔티티를 찾지 못했습니다.');
    }
  }

  if (textSamples.length > 0) {
    lines.push('');
    lines.push('text 샘플(최대 10개):');
    textSamples.forEach(function (s, idx) {
      lines.push('  [' + (idx + 1) + '] ' + s);
    });
  } else {
    lines.push('');
    lines.push('text 있는 Point가 없습니다.');
  }

  var reportText = lines.join('\n');
  try {
    console.log('[new_dmap 콘솔 보고서]\n' + reportText);
  } catch (e) { }
  return reportText;
}

function bindDxfDataLayerClick() {
  if (!map) return;
  map.data.addListener('click', function (e) {
    if (isPolygonGrayMode) {
      if (e && e.latLng) addPolygonGrayVertex(e.latLng);
      return;
    }
    if (isRelocatingMode) {
      if (e && e.latLng) executeRelocationAtLatLng(e.latLng);
      return;
    }
    if (Date.now() - lastLongPressEndTime < 600) return;
    var feature = e.feature;
    if (!feature) return;
    var text = feature.getProperty('text');
    if (text != null && String(text).trim() !== '') showDxfTextModal(text);
  });
}

function boundsFromGeoJSON(geoJson) {
  var minLat = Infinity, minLng = Infinity, maxLat = -Infinity, maxLng = -Infinity;
  function add(c) {
    if (c && Array.isArray(c) && c.length >= 2) {
      var lng = c[0], lat = c[1];
      if (isFinite(lat) && isFinite(lng)) {
        minLat = Math.min(minLat, lat);
        minLng = Math.min(minLng, lng);
        maxLat = Math.max(maxLat, lat);
        maxLng = Math.max(maxLng, lng);
      }
    }
  }
  function walk(coords) {
    if (Array.isArray(coords[0])) {
      coords.forEach(walk);
    } else {
      add(coords);
    }
  }
  if (geoJson.features) {
    geoJson.features.forEach(function (f) {
      var geom = f.geometry;
      if (!geom || !geom.coordinates) return;
      walk(geom.coordinates);
    });
  }
  if (!isFinite(minLat)) return null;
  return {
    sw: { lat: minLat, lng: minLng },
    ne: { lat: maxLat, lng: maxLng }
  };
}

function fitDxfToView() {
  if (!map) return;
  if (dxfBoundsLatLng) {
    var bounds = new google.maps.LatLngBounds(dxfBoundsLatLng.sw, dxfBoundsLatLng.ne);
    map.fitBounds(bounds, 40);
  } else {
    var C = window.DMAP_CONFIG || {};
    map.setCenter({ lat: C.MAP_ORIGIN_LAT || 36.3, lng: C.MAP_ORIGIN_LNG || 127.8 });
    map.setZoom(16);
  }
}

function updateFileNameDisplay() {
  var el = document.getElementById('file-name-text');
  if (!el) return;

  var isFast = (cameraModeSetting === 'fast');
  var badgeText = isFast ? ('⚡ ' + (fastCameraSizeSetting || '1MB')) : '📷 원본';
  var badgeClass = isFast ? 'top-cam-badge fast' : 'top-cam-badge standard';
  var badgeTitle = isFast ? '현재: ⚡고속 즉시 모드 (터치 시 📷일반 고화질로 전환)' : '현재: 📷일반 고화질 모드 (터치 시 ⚡고속 즉시로 전환)';
  var drawingNameClean = (dxfFileName || '도면').replace(/\.[^/.]+$/, '').trim();
  var lineMainHtml = '<div class="fn-line-main"><span>' + escapeHtml(drawingNameClean) + '</span><span id="top-camera-mode-badge" class="' + badgeClass + '" title="' + escapeHtml(badgeTitle) + '">' + escapeHtml(badgeText) + '</span></div>';

  updateStorageFolderMenuLabel();

  if (!window.localFs || !window.localFs.isSupported()) {
    if (isIOSDevice()) {
      el.innerHTML = lineMainHtml +
        '<div class="fn-line-folder" style="background:#eff6ff; color:#1d4ed8; border:1px solid #93c5fd; cursor:pointer;" title="터치하여 iOS 저장 및 ZIP 백업 안내 보기">🍎 내부DB 저장 (ZIP 백업 권장)</div>';
    } else {
      el.innerHTML = lineMainHtml +
        '<div class="fn-line-folder" style="background:#f5f5f5; color:#616161; border:1px solid #d0d0d0;">📁 내부DB 모드</div>';
    }
    return;
  }

  // 1) 이미 현재 도면에 대해 실시간 권한+하위폴더 검증이 끝난 경우 -> 0.0초 즉시 정상 표시!
  if (dxfFileFullName && window.localFs.isReadySync && window.localFs.isReadySync(dxfFileFullName)) {
    var readyBaseName = window.localFs.getBaseDirName() || '작업폴더';
    el.innerHTML = lineMainHtml +
      '<div class="fn-line-folder" style="background:#e8f5e9; color:#1b5e20; border:1px solid #a5d6a7;">🟢 📁 ' + escapeHtml(readyBaseName) + ' &gt; ' + escapeHtml(drawingNameClean) + ' (정상)</div>';
    return;
  }

  if (!window.localFs.hasBaseDir()) {
    el.innerHTML = lineMainHtml +
      '<div class="fn-line-folder" style="background:#ffebee; color:#c62828; border:1px solid #ef9a9a; cursor:pointer;">🔴 📁 폴더 미연결 (터치하여 설정)</div>';
    return;
  }

  var baseName = window.localFs.getBaseDirName() || '작업폴더';

  // ★ 핵심 수정: 비동기 점검을 기다리기 전에 먼저 새 도면명을 0.0초 즉시 화면에 반영! (이전 도면명 잔류 원천 차단)
  el.innerHTML = lineMainHtml +
    '<div class="fn-line-folder" style="background:#fff3e0; color:#e65100; border:1px solid #ffcc80; cursor:pointer;">🟠 📁 ' + escapeHtml(baseName) + ' (확인/권한 필요 - 터치)</div>';

  if (typeof window.localFs.prepareDrawingStorage === 'function' && dxfFileFullName) {
    var targetDxf = dxfFileFullName;
    Promise.race([
      window.localFs.prepareDrawingStorage(targetDxf),
      new Promise(function (resolve) { setTimeout(function () { resolve('timeout'); }, 1500); })
    ]).then(function (status) {
      if (dxfFileFullName !== targetDxf) return;
      var latestBase = window.localFs.getBaseDirName() || '';
      updateStorageFolderMenuLabel();

      if (status === 'granted') {
        el.innerHTML = lineMainHtml +
          '<div class="fn-line-folder" style="background:#e8f5e9; color:#1b5e20; border:1px solid #a5d6a7;">🟢 📁 ' + escapeHtml(latestBase || '작업폴더') + ' &gt; ' + escapeHtml(drawingNameClean) + ' (정상)</div>';
      } else if (status === 'prompt' && latestBase) {
        el.innerHTML = lineMainHtml +
          '<div class="fn-line-folder" style="background:#fff3e0; color:#e65100; border:1px solid #ffcc80; cursor:pointer;" title="터치하여 쓰기 권한 허용">🟠 📁 ' + escapeHtml(latestBase) + ' (권한 허용 필요 - 터치)</div>';
      } else {
        el.innerHTML = lineMainHtml +
          '<div class="fn-line-folder" style="background:#ffebee; color:#c62828; border:1px solid #ef9a9a; cursor:pointer;" title="터치하여 저장 폴더 연결">🔴 📁 폴더 미연결 (터치하여 설정)</div>';
      }
    }).catch(function () {
      if (dxfFileFullName !== targetDxf) return;
      el.innerHTML = lineMainHtml +
        '<div class="fn-line-folder" style="background:#ffebee; color:#c62828; border:1px solid #ef9a9a; cursor:pointer;">🔴 📁 폴더 미연결 (터치하여 설정)</div>';
    });
  }
}

function setMapType(type) {
  currentMapType = type || 'none';
  if (!map) return;
  var C = window.DMAP_CONFIG || {};
  if (currentMapType === 'none') {
    map.setOptions({ styles: C.BLANK_MAP_STYLE || [] });
    map.setMapTypeId('roadmap');
  } else if (currentMapType === 'roadmap') {
    map.setOptions({ styles: C.ROAD_ONLY_STYLE || [] });
    map.setMapTypeId('roadmap');
  } else {
    map.setOptions({ styles: [] });
    map.setMapTypeId(currentMapType);
  }
  refreshAllSurveyedStylesOnMap();
  requestAnimationFrame(function () {
    google.maps.event.trigger(map, 'resize');
  });
}

function getImageTargetSize() {
  if (imageSizeSetting === '500KB') return 500 * 1024;
  if (imageSizeSetting === '1MB') return 1024 * 1024;
  if (imageSizeSetting === '2MB') return 2 * 1024 * 1024;
  return null; // 'original' 또는 미지정 시 원본 유지
}

/** ADMAP과 동일: DXF 파일 기준명(.dxf 제외) */
function getDxfBaseName() {
  var base = dxfFileFullName || (dxfFileName ? dxfFileName + '.dxf' : 'photo');
  return base.replace(/\.dxf$/i, '');
}

var _lastPhotoTsMs = 0;
function sanitizeFileNameToken(str) {
  return String(str == null ? '' : str)
    .replace(/[\/\\:*?"<>|\r\n\t]+/g, '_')
    .replace(/\.+$/g, '')
    .trim();
}

/** 사진 파일명 생성 (특수문자 정제 + 밀리초 단조 타임스탬프 + 서브사진 전용 _subN_ 구분자) */
function generatePhotoFileName(photoNum, subIdx) {
  var baseName = sanitizeFileNameToken(getDxfBaseName()) || 'photo';
  var nowMs = Date.now();
  if (nowMs <= _lastPhotoTsMs) nowMs = _lastPhotoTsMs + 1;
  _lastPhotoTsMs = nowMs;
  var now = new Date(nowMs);
  var mm = String(now.getMonth() + 1).padStart(2, '0');
  var dd = String(now.getDate()).padStart(2, '0');
  var hh = String(now.getHours()).padStart(2, '0');
  var min = String(now.getMinutes()).padStart(2, '0');
  var ss = String(now.getSeconds()).padStart(2, '0');
  var ms = String(now.getMilliseconds()).padStart(3, '0');
  var cleanNum = sanitizeFileNameToken(photoNum);
  var hasSub = (subIdx !== undefined && subIdx !== null && Number(subIdx) > 0);
  var numPart = '';
  if (cleanNum) {
    numPart = hasSub ? (cleanNum + '_sub' + Number(subIdx) + '_') : (cleanNum + '_');
  } else if (hasSub) {
    numPart = 'sub' + Number(subIdx) + '_';
  }
  return baseName + '_photo_' + numPart + mm + dd + hh + min + ss + ms + '.jpg';
}

function showImageSizeModal() {
  var modal = getEl('image-size-modal');
  var currentDisplay = document.getElementById('current-size-display');
  if (currentDisplay) currentDisplay.textContent = imageSizeSetting;
  var opts = document.querySelectorAll('.size-opt');
  opts.forEach(function (btn) {
    var size = btn.getAttribute('data-size');
    btn.style.opacity = size === imageSizeSetting ? '1' : '0.7';
  });
  if (modal) modal.classList.add('active');
}

function closeImageSizeModal() {
  var modal = getEl('image-size-modal');
  if (modal) modal.classList.remove('active');
}

function setImageSize(size) {
  if (!['500KB', '1MB', '2MB', 'original'].includes(size)) return;
  imageSizeSetting = size;
  safeSetStorage('dmap:imageSize', size);
  closeImageSizeModal();
  updateFileNameDisplay();
}

function bindImageSizeModal() {
  var closeBtn = document.getElementById('image-size-close');
  if (closeBtn) closeBtn.addEventListener('click', closeImageSizeModal);
  ['size-500kb', 'size-1mb', 'size-2mb', 'size-original'].forEach(function (id) {
    var btn = document.getElementById(id);
    if (btn) btn.addEventListener('click', function () {
      setImageSize(btn.getAttribute('data-size'));
    });
  });
  var modal = getEl('image-size-modal');
  if (modal) modal.addEventListener('click', function (e) {
    if (e.target === modal) closeImageSizeModal();
  });
}

function latLngToDxf(latLng) {
  if (!window.DxfToGeoJSON || !latLng) return null;
  var lat = typeof latLng.lat === 'function' ? latLng.lat() : latLng.lat;
  var lng = typeof latLng.lng === 'function' ? latLng.lng() : latLng.lng;
  return window.DxfToGeoJSON.lngLatToDxf(lng, lat);
}

function dxfToLatLng(x, y) {
  if (!window.DxfToGeoJSON) return null;
  var ll = window.DxfToGeoJSON.dxfToLngLat(x, y);
  return ll ? { lat: ll[1], lng: ll[0] } : null;
}

function clearDxfImageMarkers() {
  dxfImageMarkers.forEach(function (m) {
    if (m && m.setMap) m.setMap(null);
  });
  dxfImageMarkers = [];
}

function drawDxfImageMarkers() {
  clearDxfImageMarkers();
  if (!map || !window.DxfToGeoJSON) return;
  // 빨간원(사진 마커)과 동일: viewBox 24x24, circle cx=12 cy=12 r=10, 크기 12px, 짙은 파란색
  var blueSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<circle cx="12" cy="12" r="10" fill="#1565C0" stroke="#FFFFFF" stroke-width="1.5"/></svg>';
  var sizePx = 12;
  var blueIcon = {
    url: 'data:image/svg+xml,' + encodeURIComponent(blueSvg),
    scaledSize: new google.maps.Size(sizePx, sizePx),
    anchor: new google.maps.Point(sizePx / 2, sizePx / 2)
  };
  dxfImageRefs.forEach(function (ref) {
    var pos = dxfToLatLng(ref.x, ref.y);
    if (!pos) return;
    var m = new google.maps.Marker({
      map: dxfImageMarkersVisible ? map : null,
      position: pos,
      icon: blueIcon,
      title: ref.fileName || '참조 이미지'
    });
    m.dxfImageRef = ref;
    m.addListener('click', function () {
      if (isRelocatingMode) {
        var rPosReloc = m.getPosition && m.getPosition();
        if (rPosReloc) executeRelocationAtLatLng(rPosReloc);
        return;
      }
      if (isPolygonGrayMode) {
        var rPos = m.getPosition && m.getPosition();
        if (rPos) addPolygonGrayVertex(rPos);
        return;
      }
      if (Date.now() - lastLongPressEndTime < 600) return;
      showDxfImageModal(ref);
    });
    dxfImageMarkers.push(m);
  });
}

function applyObjectVisibility() {
  if (photoCluster) {
    if (photoMarkersVisible) {
      photoCluster.clearMarkers();
      photoCluster.addMarkers(photoMarkers);
    } else {
      photoCluster.clearMarkers();
    }
  } else if (photoMarkers) {
    photoMarkers.forEach(function (m) {
      if (m && m.setMap) m.setMap(photoMarkersVisible ? map : null);
    });
  }
  if (dxfImageMarkers) {
    dxfImageMarkers.forEach(function (m) {
      if (m && m.setMap) m.setMap(dxfImageMarkersVisible ? map : null);
    });
  }
  // 사진번호 및 제원 텍스트 마커 가시성 제어
  if (textOverlay) {
    textOverlay.setMap(dxfTextVisible ? map : null);
  }
  refreshAllSurveyedStylesOnMap();
}

function showObjectVisibilityModal() {
  var modal = getEl('object-visibility-modal');
  var redCb = document.getElementById('obj-vis-red');
  var blueCb = document.getElementById('obj-vis-blue');
  var textCb = document.getElementById('obj-vis-text');
  var grayCb = document.getElementById('obj-vis-surveyed-gray');
  if (!modal || !redCb || !blueCb || !textCb) return;
  redCb.checked = photoMarkersVisible;
  blueCb.checked = dxfImageMarkersVisible;
  textCb.checked = dxfTextVisible;
  if (grayCb) grayCb.checked = surveyedGrayVisible;
  var searchEl = document.getElementById('obj-gray-layer-search');
  if (searchEl) searchEl.value = '';
  renderObjectGrayLayerList('');
  updatePolygonGraySummaryInModal();
  modal.classList.add('active');
  pushModalHistoryState();
}

function hideObjectVisibilityModal() {
  var modal = getEl('object-visibility-modal');
  if (modal) modal.classList.remove('active');
}

function loadMetadataAndDisplay(dxfFile) {
  if (!window.localStore) return Promise.resolve();
  photos = [];
  texts = [];
  manualGrayGroups = {};
  manualGrayCategories = {};
  polygonGrayUndoStack = [];
  syncGlobalCollections();
  clearPhotoMarkers();
  clearTextMarkers();
  return Promise.all([
    window.localStore.loadProject(dxfFile),
    window.localStore.loadPhotos(dxfFile)
  ]).then(async function (res) {
    var project = res[0] || {};
    var loadedPhotos = res[1] || [];
    var loadedManualGroups = Array.isArray(project.manualGrayGroups) ? project.manualGrayGroups.slice() : null;
    var loadedManualCats = Array.isArray(project.manualGrayCategories) ? project.manualGrayCategories.slice() : null;

    // 로컬 파일시스템에 저장된 메타데이터가 있다면 자동 복원 및 동기화 (6.5초 안전 제한시간 적용)
    if (window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir()) {
      try {
        var fsMeta = await Promise.race([
          window.localFs.loadMetadataFile(dxfFile),
          new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 6500); })
        ]);
        if (fsMeta) {
          var needSyncGrayToDb = false;
          if ((!loadedManualGroups || loadedManualGroups.length === 0) && Array.isArray(fsMeta.manualGrayGroups) && fsMeta.manualGrayGroups.length > 0) {
            loadedManualGroups = fsMeta.manualGrayGroups.slice();
            needSyncGrayToDb = true;
          }
          if ((!loadedManualCats || loadedManualCats.length === 0) && Array.isArray(fsMeta.manualGrayCategories) && fsMeta.manualGrayCategories.length > 0) {
            loadedManualCats = fsMeta.manualGrayCategories.slice();
            needSyncGrayToDb = true;
          }
          if (needSyncGrayToDb && window.localStore && window.localStore.saveProject) {
            window.localStore.saveProject(dxfFile, {
              manualGrayGroups: loadedManualGroups || [],
              manualGrayCategories: loadedManualCats || [],
              lastModified: fsMeta.lastModified || new Date().toISOString()
            }).catch(function () {});
          }
        }
        if (fsMeta && ((fsMeta.photos && fsMeta.photos.length > 0) || (fsMeta.texts && fsMeta.texts.length > 0))) {
          var restoredList = (fsMeta.photos && fsMeta.photos.length > 0)
            ? reconstructPhotosFromFsMeta(fsMeta.photos)
            : [];

          var needSaveRecoveredTexts = false;
          if (!loadedPhotos || loadedPhotos.length === 0) {
            if (restoredList.length > 0) {
              loadedPhotos = restoredList;
              await savePhotosInBatches(dxfFile, loadedPhotos, 5);
            }
          } else if (restoredList.length > 0) {
            // IndexedDB에 이미 사진이 있더라도 파일시스템 메타데이터와 파일명 및 subPhotos 보정 동기화
            var metaMap = {};
            restoredList.forEach(function (rp) {
              if (rp && rp.id) metaMap[rp.id] = rp;
            });
            loadedPhotos.forEach(function (lp) {
              var mp = metaMap[lp.id];
              if (mp) {
                if (!lp.fileName && mp.fileName) lp.fileName = mp.fileName;
                if (!lp.numTextId && mp.numTextId) lp.numTextId = mp.numTextId;
                if (!lp.photoNumber && mp.photoNumber) lp.photoNumber = mp.photoNumber;
                if (!lp.specTextId && mp.specTextId) lp.specTextId = mp.specTextId;
                if ((!lp.specTextIds || lp.specTextIds.length === 0) && mp.specTextIds && mp.specTextIds.length > 0) lp.specTextIds = mp.specTextIds;
                if (!lp.targetGroupKey && mp.targetGroupKey) lp.targetGroupKey = mp.targetGroupKey;
                if (lp.isTextOnly === undefined && mp.isTextOnly !== undefined) lp.isTextOnly = mp.isTextOnly;
                if ((!lp.subPhotos || lp.subPhotos.length <= 1) && mp.subPhotos && mp.subPhotos.length > 1) {
                  lp.subPhotos = mp.subPhotos;
                }
              }
            });
          }

          // [V06] 사진 연동 텍스트와 단독 텍스트를 모두 포함하여 _metadata.json 누락 텍스트 완전 복원
          if (Array.isArray(fsMeta.texts) && fsMeta.texts.length > 0) {
            if (!Array.isArray(project.texts)) project.texts = [];
            var existingTextMap = {};
            project.texts.forEach(function (t) { if (t && t.id) existingTextMap[String(t.id)] = true; });
            fsMeta.texts.forEach(function (ft) {
              if (ft && ft.id && !existingTextMap[String(ft.id)]) {
                var cleanFt = sanitizeTextsForStorage([ft])[0];
                if (cleanFt) {
                  project.texts.push(cleanFt);
                  existingTextMap[String(ft.id)] = true;
                  needSaveRecoveredTexts = true;
                }
              }
            });
          }

          if (needSaveRecoveredTexts && window.localStore && window.localStore.saveProject) {
            try {
              await window.localStore.saveProject(dxfFile, {
                texts: sanitizeTextsForStorage(project.texts),
                lastModified: fsMeta.lastModified || new Date().toISOString()
              });
            } catch (syncTextErr) {
              console.warn('[loadMetadataAndDisplay] 복원 텍스트 저장 오류:', syncTextErr);
            }
          }
        }
      } catch (fe) {
        console.warn('[loadMetadataAndDisplay] 파일시스템 메타데이터 로드 예외:', fe);
      }
    }

    // [0925_01] IndexedDB에 이전 버전의 평탄화된 서브사진 항목(_sub_)이 남아있을 경우 주 사진과 분리하여 병합
    var cleanedLoadedPhotos = [];
    var subRecords = [];
    (loadedPhotos || []).forEach(function (lp) {
      var isSub = lp.isSubPhoto === true || (lp.id && String(lp.id).indexOf('_sub_') !== -1);
      if (isSub) {
        subRecords.push(lp);
      } else {
        cleanedLoadedPhotos.push(lp);
      }
    });

    subRecords.forEach(function (sRec) {
      var parentId = sRec.parentPhotoId;
      if (!parentId && sRec.id) {
        var idx = String(sRec.id).indexOf('_sub_');
        if (idx !== -1) parentId = String(sRec.id).substring(0, idx);
      }
      if (parentId) {
        var parent = cleanedLoadedPhotos.filter(function (cp) { return String(cp.id) === String(parentId); })[0];
        if (parent) {
          if (!parent.subPhotos) parent.subPhotos = [];
          var exists = parent.subPhotos.some(function (sp) { return sp.fileName === sRec.fileName; });
          if (!exists) {
            parent.subPhotos.push({
              subIndex: parent.subPhotos.length,
              fileName: sRec.fileName || ''
            });
          }
        }
      }
    });
    loadedPhotos = cleanedLoadedPhotos;

    texts = project.texts || [];
    syncGlobalCollections();
    loadedPhotos.forEach(function (p) {
      // subPhotos 복원: p.subPhotos가 없거나 1개뿐인데 p.subPhotoFiles에 더 많은 사진이 있는 경우 보정
      var sList = p.subPhotos;
      if ((!sList || sList.length <= 1) && p.subPhotoFiles && p.subPhotoFiles.length > 1) {
        sList = p.subPhotoFiles.map(function (fn, sIdx) {
          return { subIndex: sIdx, fileName: fn };
        });
      } else if (!sList && p.fileName) {
        sList = [{ subIndex: 0, fileName: p.fileName }];
      }

      var photoFileName = p.fileName || (sList && sList[0] ? sList[0].fileName : '');
      var hasFsEnv = !!(window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir());
      var resolvedSavedToFs;
      if (p.savedToFs === true || p._savedToFs === true) {
        resolvedSavedToFs = true;
      } else if (p.savedToFs === false || p._savedToFs === false) {
        resolvedSavedToFs = false;
      } else if (!p.blob && photoFileName && hasFsEnv) {
        // 레거시 V05 FS 저장 레코드(savedToFs 미기록 & blob 없음): false로 강제하지 않고 undefined 유지
        resolvedSavedToFs = undefined;
      } else {
        resolvedSavedToFs = false;
      }

      photos.push({
        id: p.id, x: p.x, y: p.y, width: p.width, height: p.height,
        blob: p.blob, memo: p.memo || '', fileName: photoFileName,
        createdAt: p.createdAt, updatedAt: p.updatedAt,
        photoNumber: resolvePhotoNumber(p),
        numTextId: p.numTextId,
        specTextId: p.specTextId,
        specTextIds: p.specTextIds || null,
        facilityType: p.facilityType,
        additionalTypes: p.additionalTypes || null,
        subPhotos: sList || null,
        subPhotoFiles: p.subPhotoFiles || (sList ? sList.map(function (s) { return s.fileName; }) : null),
        isTextOnly: p.isTextOnly === true,
        targetGroupKey: p.targetGroupKey || null,
        savedToFs: resolvedSavedToFs,
        _savedToFs: resolvedSavedToFs
      });
    });
    manualGrayGroups = {};
    (loadedManualGroups || []).forEach(function (gk) {
      if (gk) manualGrayGroups[String(gk)] = true;
    });
    manualGrayCategories = {};
    (loadedManualCats || []).forEach(function (cn) {
      if (cn) manualGrayCategories[String(cn)] = true;
    });
    rebuildSurveyedGroupsFromPhotos();
    drawPhotoMarkers();
    drawTextMarkers();
  }).catch(function (err) {
    console.warn('메타데이터 로드 실패:', err);
  });
}

function clearPhotoMarkers() {
  if (photoCluster) {
    photoCluster.clearMarkers();
    photoCluster.setMap(null);
    photoCluster = null;
  }
  photoMarkers.forEach(function (m) {
    if (m && m.setMap) m.setMap(null);
  });
  photoMarkers = [];
}

function clearTextMarkers() {
  if (textOverlay) {
    textOverlay.setMap(null);
    textOverlay = null;
  }
  textMarkers = [];
}

var photoIconCache = {};
function getPhotoIcon(color, sizePx) {
  var key = color + '_' + sizePx;
  if (photoIconCache[key]) return photoIconCache[key];
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<circle cx="12" cy="12" r="10" fill="' + color + '" stroke="#FFFFFF" stroke-width="1.5"/>' +
    '</svg>';
  photoIconCache[key] = {
    url: 'data:image/svg+xml,' + encodeURIComponent(svg),
    scaledSize: new google.maps.Size(sizePx, sizePx),
    anchor: new google.maps.Point(sizePx / 2, sizePx / 2)
  };
  return photoIconCache[key];
}

// [V03 방안 A] 조사완료 마커 전용 옅은 회색 아이콘 (내부 연회색 #B8C0CC + 흰색 안쪽 테두리 + 진회색 바깥 윤곽선, 1회 캐시 재사용)
function getSurveyedGrayPhotoIcon(sizePx) {
  var key = 'surveyed_gray_a_' + sizePx;
  if (photoIconCache[key]) return photoIconCache[key];
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<circle cx="12" cy="12" r="10.5" fill="#64748B"/>' +
    '<circle cx="12" cy="12" r="9.2" fill="#FFFFFF"/>' +
    '<circle cx="12" cy="12" r="7.4" fill="#B8C0CC"/>' +
    '</svg>';
  photoIconCache[key] = {
    url: 'data:image/svg+xml,' + encodeURIComponent(svg),
    scaledSize: new google.maps.Size(sizePx, sizePx),
    anchor: new google.maps.Point(sizePx / 2, sizePx / 2)
  };
  return photoIconCache[key];
}

function resolvePhotoMarkerIcon(p) {
  if (surveyedGrayVisible) {
    return getSurveyedGrayPhotoIcon(p && p.isTextOnly ? 16 : 12);
  }
  var isUploaded = !p || p.uploaded !== false;
  var hasMemo = p && p.memo && String(p.memo).trim();
  var markerColor;
  var sizePx;
  if (p && p.isTextOnly) {
    markerColor = '#FF9500';
    sizePx = 22;
  } else if (p && (p.facilityType === '측구' || p.facilityType === '도로')) {
    markerColor = '#FF0000';
    sizePx = 14;
  } else if (isUploaded) {
    markerColor = hasMemo ? '#9B51E0' : '#008000';
    sizePx = 12;
  } else {
    markerColor = '#00C853';
    sizePx = 38;
  }
  return getPhotoIcon(markerColor, sizePx);
}

// 클러스터러 재구축(깜빡임·메모리 급증) 없이 기존 마커 외형만 0.01초 즉시 일괄 전환
function refreshAllPhotoMarkerIcons() {
  if (!photoMarkers || photoMarkers.length === 0) return;
  var byId = {};
  (photos || []).forEach(function (p) {
    if (p && p.id != null) byId[String(p.id)] = p;
  });
  for (var i = 0; i < photoMarkers.length; i++) {
    var m = photoMarkers[i];
    if (!m || typeof m.setIcon !== 'function') continue;
    var pObj = byId[String(m.photoId)];
    if (pObj) {
      m.setIcon(resolvePhotoMarkerIcon(pObj));
    }
  }
}
function showPhotoSelectBottomSheet(list) {
  var sheet = getEl('bottom-sheet-flow');
  var content = getEl('bottom-sheet-content');
  var title = getEl('bottom-sheet-title');
  var closeBtn = document.getElementById('bottom-sheet-close');
  if (!sheet || !content) return;

  if (title) title.textContent = '📷 사진 선택 (반경 2m 이내)';
  content.innerHTML = '<p style="font-size:13px; color:#666; margin:0 0 10px 0;">수정할 사진을 선택하세요.</p>';

  list.forEach(function (photoItem) {
    // 사진번호 구하기
    var numTextObj = photoItem.numTextId ? texts.filter(function (t) { return t.id === photoItem.numTextId; })[0] : null;
    var numTextVal = numTextObj ? numTextObj.text : (photoItem.isTextOnly ? '글자등록' : '번호없음');
    var typeText = photoItem.facilityType || (photoItem.isTextOnly ? '글자등록 시설물' : '일반사진');

    var div = document.createElement('div');
    div.className = 'facility-list-item';
    div.textContent = photoItem.isTextOnly ? ('📝 ' + typeText + ' (제원입력)') : ('사진 ' + numTextVal + '번 (' + typeText + ')');
    div.addEventListener('click', function () {
      hideStreetlightBottomSheet();
      showPhotoModal(photoItem.id);
    });
    content.appendChild(div);
  });

  if (closeBtn && !closeBtn._bound) {
    closeBtn.addEventListener('click', hideStreetlightBottomSheet);
    closeBtn._bound = true;
  }

  sheet.classList.add('active');
}

function createPhotoMarker(p) {
  var pos = dxfToLatLng(p.x, p.y);
  if (!pos) return null;
  var icon = resolvePhotoMarkerIcon(p);
  var m = new google.maps.Marker({
    position: pos,
    icon: icon,
    title: p.memo || (p.isTextOnly ? (p.facilityType + ' (글자등록 제원)') : (p.fileName || '사진'))
  });
  m.photoId = p.id;
  m.addListener('click', function () {
    if (isRelocatingMode) {
      var mPosReloc = m.getPosition && m.getPosition();
      if (mPosReloc) executeRelocationAtLatLng(mPosReloc);
      return;
    }
    if (isPolygonGrayMode) {
      var mPos = m.getPosition && m.getPosition();
      if (mPos) addPolygonGrayVertex(mPos);
      return;
    }
    if (Date.now() - lastLongPressEndTime < 600) return;
    var nearby = [];
    photos.forEach(function (other) {
      var dx = other.x - p.x;
      var dy = other.y - p.y;
      var dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= 2.0) {
        nearby.push({ photo: other, distance: dist });
      }
    });
    nearby.sort(function (a, b) { return a.distance - b.distance; });
    if (nearby.length > 1) {
      showPhotoSelectBottomSheet(nearby.map(function (item) { return item.photo; }));
    } else {
      showPhotoModal(p.id);
    }
  });
  return m;
}

function drawPhotoMarkers() {
  clearPhotoMarkers();
  if (!map || !window.DxfToGeoJSON) return;
  photos.forEach(function (p) {
    var m = createPhotoMarker(p);
    if (m) photoMarkers.push(m);
  });
  if (photoMarkersVisible && photoMarkers.length > 0 && typeof markerClusterer !== 'undefined' && markerClusterer.MarkerClusterer) {
    photoCluster = new markerClusterer.MarkerClusterer({
      map: map,
      markers: photoMarkers
    });
  } else if (photoMarkersVisible) {
    photoMarkers.forEach(function (m) { m.setMap(map); });
  }
}

/** 사진 마커 증분 동기화: 전체 클러스터러 재구축 없이 신규 마커 1개 추가 또는 기존 마커 위치/색상 즉시 갱신 (0ms 무지연) */
function syncPhotoMarker(p) {
  if (!p || !map) return;
  var existingMarker = null;
  for (var i = 0; i < photoMarkers.length; i++) {
    if (photoMarkers[i] && String(photoMarkers[i].photoId) === String(p.id)) {
      existingMarker = photoMarkers[i];
      break;
    }
  }

  var newPos = dxfToLatLng(p.x, p.y);

  if (existingMarker) {
    existingMarker.setIcon(resolvePhotoMarkerIcon(p));
    existingMarker.setTitle(p.memo || (p.isTextOnly ? (p.facilityType + ' (글자등록 제원)') : (p.fileName || '사진')));
    if (newPos) existingMarker.setPosition(newPos);
    if (photoMarkersVisible) {
      if (photoCluster && typeof photoCluster.render === 'function') {
        photoCluster.render();
      } else if (!existingMarker.getMap()) {
        existingMarker.setMap(map);
      }
    }
  } else {
    var newM = createPhotoMarker(p);
    if (!newM) return;
    photoMarkers.push(newM);
    if (photoMarkersVisible) {
      if (photoCluster && typeof photoCluster.addMarker === 'function') {
        photoCluster.addMarker(newM);
        if (typeof photoCluster.render === 'function') photoCluster.render();
      } else {
        newM.setMap(map);
      }
    }
  }
}

// [V05] 모달 닫힘·가상키보드 내려감 직후 클러스터러/글자 오버레이 한 번 더 재정렬
function schedulePostModalMapRefresh() {
  [80, 350].forEach(function (delay) {
    setTimeout(function () {
      if (photoMarkersVisible && photoCluster && typeof photoCluster.render === 'function') {
        photoCluster.render();
      }
      if (textOverlay && typeof textOverlay.draw === 'function') {
        textOverlay.draw();
      }
    }, delay);
  });
}

/** 삭제된 사진 마커만 클러스터러에서 즉시 제거 */
function removePhotoMarker(photoId) {
  for (var i = photoMarkers.length - 1; i >= 0; i--) {
    if (photoMarkers[i] && String(photoMarkers[i].photoId) === String(photoId)) {
      var m = photoMarkers[i];
      if (photoCluster && typeof photoCluster.removeMarker === 'function') {
        photoCluster.removeMarker(m);
        if (typeof photoCluster.render === 'function') photoCluster.render();
      }
      m.setMap(null);
      photoMarkers.splice(i, 1);
      break;
    }
  }
}

var toastTimer = null;
var _activeToastIsError = false;
function isErrorToastMessage(message) {
  var s = String(message || '');
  return s.indexOf('⚠️') !== -1 || s.indexOf('오류') !== -1 || s.indexOf('실패') !== -1;
}
function showToast(message) {
  var container = document.getElementById('toast-container');
  var msgEl = document.getElementById('toast-message');
  if (!container || !msgEl) return;

  var isErr = isErrorToastMessage(message);
  // 경고/오류 토스트가 아직 표시 중이면 일반 성공 토스트가 덮어쓰지 않도록 보호
  if (_activeToastIsError && !isErr && toastTimer) {
    return;
  }

  msgEl.textContent = message;
  container.classList.add('show');
  _activeToastIsError = isErr;

  if (toastTimer) {
    clearTimeout(toastTimer);
  }

  toastTimer = setTimeout(function () {
    container.classList.remove('show');
    toastTimer = null;
    _activeToastIsError = false;
  }, isErr ? 4000 : 2000);
}

// 텍스트 객체별 WGS84 LatLng 좌표 캐시 (WeakMap 보관: texts 원본 오염 및 IndexedDB DataCloneError 원천 차단)
function getCachedTextLatLng(t) {
  if (!t) return null;
  if (_textLatLngCache) {
    var cached = _textLatLngCache.get(t);
    if (cached && cached.x === t.x && cached.y === t.y && cached.crs === currentCrs) {
      return cached.latLng;
    }
  }
  var pos = dxfToLatLng(t.x, t.y);
  if (!pos) return null;
  var latLng = new google.maps.LatLng(pos.lat, pos.lng);
  if (_textLatLngCache) {
    _textLatLngCache.set(t, { latLng: latLng, x: t.x, y: t.y, crs: currentCrs });
  }
  return latLng;
}

// [2단계 초경량 부분 갱신] 사진 저장마다 수백 개 DOM 전체를 파괴·재생성하지 않고 변경·추가된 글자만 0.005초 증분 동기화
function drawTextMarkers() {
  if (!map || !window.DxfToGeoJSON || !texts || !texts.length) {
    clearTextMarkers();
    return;
  }

  if (textOverlay && textOverlay._ownerMap === map) {
    textOverlay.textsArr = texts;
    var wantMap = (typeof dxfTextVisible !== 'undefined' && !dxfTextVisible) ? null : map;
    var curMap = textOverlay.getMap ? textOverlay.getMap() : null;
    if (curMap !== wantMap) {
      textOverlay.setMap(wantMap);
    }
    if (textOverlay.div && typeof textOverlay.syncTexts === 'function') {
      textOverlay.syncTexts(texts);
    }
    return;
  }

  clearTextMarkers();

  function TextOnlyOverlay(textsArr) {
    this.textsArr = textsArr;
    this._ownerMap = map;
    this.div = null;
    this.spans = [];
    this.spanMap = {};
    this.setMap((typeof dxfTextVisible !== 'undefined' && !dxfTextVisible) ? null : map);
  }
  TextOnlyOverlay.prototype = new google.maps.OverlayView();

  TextOnlyOverlay.prototype.syncTexts = function (arr) {
    if (!this.div) return;
    var self = this;
    var activeIds = {};
    var list = arr || [];

    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t || t.id == null) continue;
      if (t.layer === '사진번호' && !showPhotoNumberToggle) continue;
      if (t.layer !== '사진번호' && !showSpecTextToggle) continue;

      var latLng = getCachedTextLatLng(t);
      if (!latLng) continue;

      var idKey = String(t.id);
      activeIds[idKey] = true;
      var dispText = (t.text || '').trim() || ' ';
      var wantColor = (t.layer === '사진번호') ? '#007AFF' : '#FF3B30';
      var existing = self.spanMap[idKey];

      if (existing) {
        if (existing._renderedText !== dispText) {
          existing.textContent = dispText;
          existing._renderedText = dispText;
        }
        if (existing._renderedColor !== wantColor) {
          existing.style.color = wantColor;
          existing._renderedColor = wantColor;
        }
        existing._latLng = latLng;
      } else {
        var span = document.createElement('span');
        span.textContent = dispText;
        span.style.cssText = 'position:absolute;font-size:12px;font-weight:bold;text-align:left;white-space:nowrap;pointer-events:auto;cursor:pointer;text-shadow:0 0 1px #fff, 0 0 2px #fff;left:0px;top:0px;transform:translate(-9999px, -9999px);';
        span.style.color = wantColor;
        span.setAttribute('data-text-id', idKey);
        span._renderedText = dispText;
        span._renderedColor = wantColor;
        span._latLng = latLng;
        span._offsetY = 0;
        self.div.appendChild(span);
        self.spanMap[idKey] = span;
      }
    }

    var mapKeys = Object.keys(self.spanMap);
    var nextSpans = [];
    for (var kIdx = 0; kIdx < mapKeys.length; kIdx++) {
      var k = mapKeys[kIdx];
      if (!activeIds[k]) {
        var oldSpan = self.spanMap[k];
        if (oldSpan && oldSpan.parentNode) oldSpan.parentNode.removeChild(oldSpan);
        delete self.spanMap[k];
      } else {
        nextSpans.push(self.spanMap[k]);
      }
    }
    self.spans = nextSpans;
    self.draw();
  };

  TextOnlyOverlay.prototype.onAdd = function () {
    this.div = document.createElement('div');
    this.div.style.position = 'absolute';
    this.div.style.pointerEvents = 'none';
    this.div.style.left = '0';
    this.div.style.top = '0';

    // 단일 이벤트 위임 리스너 (수백 개 개별 클로저 할당 제거)
    this.div.addEventListener('click', function (e) {
      var target = e.target;
      var tid = target && target.getAttribute ? target.getAttribute('data-text-id') : null;
      if (!tid) return;
      e.stopPropagation();
      if (isRelocatingMode) {
        if (target._latLng) executeRelocationAtLatLng(target._latLng);
        return;
      }
      if (isPolygonGrayMode) {
        if (target._latLng) addPolygonGrayVertex(target._latLng);
        return;
      }
      if (Date.now() - lastLongPressEndTime < 600) return;
      showTextModal(tid);
    });

    var pane = this.getPanes && this.getPanes();
    if (pane) (pane.floatPane || pane.overlayLayer).appendChild(this.div);
    this.syncTexts(this.textsArr);
  };

  TextOnlyOverlay.prototype.draw = function () {
    if (!this.div || !this.getProjection || !map) return;
    var self = this;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = requestAnimationFrame(function () {
      self._rafId = null;
      if (!self.div || !self.getProjection || !map) return;
      var proj = self.getProjection();
      var bounds = map.getBounds();
      for (var i = 0; i < self.spans.length; i++) {
        var span = self.spans[i];
        var inBounds = bounds ? bounds.contains(span._latLng) : true;
        if (inBounds) {
          var point = proj.fromLatLngToDivPixel(span._latLng);
          if (point) {
            if (span._isVisible !== true) {
              span.style.display = '';
              span._isVisible = true;
            }
            var offsetY = span._offsetY || 0;
            span.style.transform = 'translate(' + point.x + 'px, ' + (point.y - 8 + offsetY) + 'px)';
          }
        } else if (span._isVisible !== false) {
          span.style.display = 'none';
          span._isVisible = false;
        }
      }
    });
  };

  TextOnlyOverlay.prototype.onRemove = function () {
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this.div && this.div.parentNode) this.div.parentNode.removeChild(this.div);
    this.div = null;
    this.spans = [];
    this.spanMap = {};
  };

  textOverlay = new TextOnlyOverlay(texts);
}

function hideContextMenu() {
  if (contextMenuEl) contextMenuEl.classList.remove('active');
}

function bindContextMenuCloseOnMap() {
  if (!map || !contextMenuEl) return;
  map.addListener('dragstart', function () {
    hideContextMenu();
  });
  map.addListener('zoom_changed', function () {
    hideContextMenu();
  });
  document.addEventListener('touchstart', function (e) {
    if (contextMenuEl && contextMenuEl.classList.contains('active')) {
      if (e.target && !contextMenuEl.contains(e.target)) hideContextMenu();
    }
    
    var sheet = getEl('bottom-sheet-flow');
    if (sheet && sheet.classList.contains('active')) {
      if (typeof isCameraCapturing !== 'undefined' && isCameraCapturing) {
        return; // 카메라 촬영 중에는 바텀시트 유지
      }
      var isModalActive = document.querySelector('.modal.active');
      var isInsideModal = e.target && e.target.closest && e.target.closest('.modal');
      var isFastCamActive = document.querySelector('#fast-camera-modal:not(.hidden)');
      var isInsideFastCam = e.target && e.target.closest && e.target.closest('#fast-camera-modal');
      if (isModalActive || isInsideModal || isFastCamActive || isInsideFastCam) {
        return; // 모달이 열려있거나 모달/카메라 내부를 터치하는 중에는 바텀시트 유지
      }
      if (e.target && !sheet.contains(e.target)) {
        hideStreetlightBottomSheet();
      }
    }
  }, { passive: true });
  document.addEventListener('mousedown', function (e) {
    if (contextMenuEl && contextMenuEl.classList.contains('active')) {
      if (e.target && !contextMenuEl.contains(e.target)) hideContextMenu();
    }
    
    var sheet = getEl('bottom-sheet-flow');
    if (sheet && sheet.classList.contains('active')) {
      if (typeof isCameraCapturing !== 'undefined' && isCameraCapturing) {
        return; // 카메라 촬영 중에는 바텀시트 유지
      }
      var isModalActive = document.querySelector('.modal.active');
      var isInsideModal = e.target && e.target.closest && e.target.closest('.modal');
      var isFastCamActive = document.querySelector('#fast-camera-modal:not(.hidden)');
      var isInsideFastCam = e.target && e.target.closest && e.target.closest('#fast-camera-modal');
      if (isModalActive || isInsideModal || isFastCamActive || isInsideFastCam) {
        return; // 모달이 열려있거나 모달/카메라 내부를 클릭하는 중에는 바텀시트 유지
      }
      if (e.target && !sheet.contains(e.target)) {
        hideStreetlightBottomSheet();
      }
    }
  });
}

function bindMapLongPress() {
  if (!map || !contextMenuEl) return;
  var mapEl = document.getElementById('map');
  var moveThreshold = 15;
  var touchStartX = 0;
  var touchStartY = 0;
  var pendingLongPress = null;
  function cancelLongPress() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    pendingLongPress = null;
  }
  function showMenuAt(clientX, clientY, latLng) {
    if (!latLng || isPolygonGrayMode || isRelocatingMode) return;
    
    // 롱프레스가 실행된 타임스탬프를 갱신하여 600ms 이내의 후속 클릭(손가락 뗄 때) 이벤트 차단
    lastLongPressEndTime = Date.now();
    
    var dxfCoords = latLngToDxf(latLng);
    if (!dxfCoords) return;

    // [V04 방안 2] 2m 이내 모든 유효 도면 객체 탐색 (문자·숨김 객체 제외, 엑셀 등록/미등록 모두 거리순 정렬)
    var nearby = findNearbyFacilities(latLng, 2.0, { excludeTextAndHidden: true });

    // 거리순 정렬 유지 후 바텀시트 호출
    nearby.sort(function (a, b) {
      return a.distance - b.distance;
    });

    showStreetlightBottomSheet(nearby, dxfCoords, latLng);
  }
  function latLngFromClient(clientX, clientY) {
    if (!mapEl || !map) return null;
    var bounds = map.getBounds();
    if (!bounds) return null;
    var proj = map.getProjection();
    if (!proj) return null;
    var rect = mapEl.getBoundingClientRect();
    var fx = (clientX - rect.left) / rect.width;
    var fy = (clientY - rect.top) / rect.height;
    var topRight = proj.fromLatLngToPoint(bounds.getNorthEast());
    var bottomLeft = proj.fromLatLngToPoint(bounds.getSouthWest());
    var point = new google.maps.Point(
      bottomLeft.x + fx * (topRight.x - bottomLeft.x),
      topRight.y + fy * (bottomLeft.y - topRight.y)
    );
    return proj.fromPointToLatLng(point);
  }
  var isTouchDevice = typeof window !== 'undefined' && 'ontouchstart' in window;
  if (!isTouchDevice) {
    map.addListener('mousedown', function (e) {
      if (isPolygonGrayMode || isRelocatingMode) return;
      var cX = e.domEvent && e.domEvent.clientX;
      var cY = e.domEvent && e.domEvent.clientY;
      pendingLongPress = { clientX: cX, clientY: cY, latLng: e.latLng };
      longPressTimer = setTimeout(function () {
        longPressTimer = null;
        if (!pendingLongPress) return;
        showMenuAt(pendingLongPress.clientX, pendingLongPress.clientY, pendingLongPress.latLng);
        pendingLongPress = null;
      }, longPressDuration);
    });
    map.addListener('mouseup', cancelLongPress);
    map.addListener('mousemove', cancelLongPress);
  }
  if (mapEl) {
    mapEl.addEventListener('touchstart', function (e) {
      if (isPolygonGrayMode || isRelocatingMode) {
        cancelLongPress();
        return;
      }
      if (e.touches && e.touches.length >= 2) {
        cancelLongPress();
        return;
      }
      if (e.touches.length === 1) {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        pendingLongPress = { clientX: touchStartX, clientY: touchStartY, latLng: null };
        longPressTimer = setTimeout(function () {
          longPressTimer = null;
          if (!pendingLongPress) return;
          var latLng = latLngFromClient(pendingLongPress.clientX, pendingLongPress.clientY);
          if (latLng) {
            showMenuAt(pendingLongPress.clientX, pendingLongPress.clientY, latLng);
          }
          pendingLongPress = null;
        }, longPressDuration);
      }
    }, { passive: true });
    mapEl.addEventListener('touchmove', function (e) {
      if (!longPressTimer || !e.touches.length) return;
      var dx = e.touches[0].clientX - touchStartX;
      var dy = e.touches[0].clientY - touchStartY;
      if (dx * dx + dy * dy > moveThreshold * moveThreshold) cancelLongPress();
    }, { passive: true });
    mapEl.addEventListener('touchend', function (e) {
      if (e.touches && e.touches.length >= 1) return;
      if (longPressTimer) cancelLongPress();
    }, { passive: true });
  }
}

// ==========================================
// [촬영 모드 및 인앱 고속 즉시 촬영 카메라 서브시스템]
// ==========================================
var cameraModeSetting = safeGetStorage('sdmap_camera_mode', 'fast') || 'fast';
var fastCameraSizeSetting = safeGetStorage('sdmap_fast_cam_size', '1MB') || '1MB';
var isCameraCapturing = false; // 카메라 촬영 중 플래그 (바텀시트 외부클릭 시 조사대상 데이터 유실 방지)
var _isCapturingFastCamera = false; // 고속 카메라 셔터 중복 터치 방지 락
var fastCameraStream = null;
var fastCameraTrack = null;
var fastCameraCallback = null;
var fastCameraCurrentZoom = 1.0;
var fastCameraIsTorchOn = false;
var fastCameraUltraWideDeviceId = null;
var fastCameraMainDeviceId = null;
var fastCameraCurrentDeviceId = null;
var fastCameraEventsBound = false;
var fastCameraOrientMode = 'auto'; // 'auto' (자동 감지), 'portrait' (세로 3:4 고정), 'landscape' (가로 4:3 고정)
var fastCameraDeviceAngle = 0; // 0 (세로 정상), 90 (가로 우측), 180 (세로 역방향), 270 (가로 좌측)
var fastCameraIsLandscape = false;
var fastCameraOrientationHandler = null;

function updateFastCameraOrientationUI() {
  var box = document.getElementById('fc-viewfinder-box');
  var guide = document.getElementById('fc-viewfinder-guide');
  var orientLabel = document.getElementById('fc-orient-label');
  var orientIcon = document.getElementById('fc-orient-icon');

  var isLand = false;
  if (fastCameraOrientMode === 'portrait') {
    isLand = false;
    if (orientLabel) orientLabel.textContent = '세로 3:4';
    if (orientIcon) orientIcon.textContent = '📱';
  } else if (fastCameraOrientMode === 'landscape') {
    isLand = true;
    if (orientLabel) orientLabel.textContent = '가로 4:3';
    if (orientIcon) orientIcon.textContent = '🖥️';
  } else {
    // auto
    isLand = fastCameraIsLandscape;
    if (orientLabel) orientLabel.textContent = isLand ? '자동(가로)' : '자동(세로)';
    if (orientIcon) orientIcon.textContent = '🔄';
  }

  if (box) {
    if (isLand) box.classList.add('landscape');
    else box.classList.remove('landscape');
  }
  if (guide) {
    if (isLand) guide.classList.add('landscape');
    else guide.classList.remove('landscape');
  }
}

function toggleFastCameraOrientation() {
  requestIOSOrientationPermissionIfNeeded();
  if (fastCameraOrientMode === 'auto') {
    fastCameraOrientMode = 'portrait';
    showToast('촬영 방향: 📱 세로 3:4 고정');
  } else if (fastCameraOrientMode === 'portrait') {
    fastCameraOrientMode = 'landscape';
    if (fastCameraDeviceAngle === 0) fastCameraDeviceAngle = 90;
    showToast('촬영 방향: 🖥️ 가로 4:3 고정');
  } else {
    fastCameraOrientMode = 'auto';
    showToast('촬영 방향: 🔄 자동 감지');
  }
  updateFastCameraOrientationUI();
}

function updateFastCameraOrientationFromSensor(e) {
  var isScreenWide = (window.innerWidth > window.innerHeight);

  // 1) OS 차원의 screen.orientation 확인
  var screenAngle = (window.screen && window.screen.orientation && window.screen.orientation.angle !== undefined)
    ? window.screen.orientation.angle
    : (window.orientation !== undefined ? window.orientation : null);

  if (screenAngle !== null && screenAngle !== 0) {
    var sa = (screenAngle + 360) % 360;
    fastCameraDeviceAngle = sa;
    fastCameraIsLandscape = (sa === 90 || sa === 270 || isScreenWide);
    updateFastCameraOrientationUI();
    return;
  }

  if (isScreenWide) {
    fastCameraDeviceAngle = 90;
    fastCameraIsLandscape = true;
    updateFastCameraOrientationUI();
    return;
  }

  if (fastCameraOrientMode !== 'auto') {
    if (e && e.gamma != null) {
      if (e.gamma < -20) fastCameraDeviceAngle = 270;
      else if (e.gamma > 20) fastCameraDeviceAngle = 90;
    }
    updateFastCameraOrientationUI();
    return;
  }

  // 2) 자동 모드: 센서 기울기(gamma, beta) 정밀 분석
  if (e && e.gamma !== null && e.beta !== null) {
    var g = e.gamma;
    var b = e.beta;

    // 바닥이나 하늘을 비출 때 (Gimbal lock 구간) 각도 요동 방지 (기존 상태 유지)
    if (Math.abs(b) > 65) {
      updateFastCameraOrientationUI();
      return;
    }

    // 히스테리시스 완충 (진입 35도, 복귀 20도)
    if (!fastCameraIsLandscape) {
      if (Math.abs(g) > 35) {
        fastCameraIsLandscape = true;
        fastCameraDeviceAngle = (g > 0) ? 90 : 270;
      }
    } else {
      if (Math.abs(g) < 20) {
        fastCameraIsLandscape = false;
        fastCameraDeviceAngle = 0;
      } else {
        fastCameraDeviceAngle = (g > 0) ? 90 : 270;
      }
    }
  }

  updateFastCameraOrientationUI();
}

function updateFastCameraSizeUI() {
  var label = document.getElementById('fc-size-label');
  if (label) {
    label.textContent = fastCameraSizeSetting;
  }
  updateFileNameDisplay();
}

function toggleFastCameraSize() {
  if (fastCameraSizeSetting === '1MB') {
    fastCameraSizeSetting = '500KB';
  } else {
    fastCameraSizeSetting = '1MB';
  }
  safeSetStorage('sdmap_fast_cam_size', fastCameraSizeSetting);
  updateFastCameraSizeUI();
  if (fastCameraSizeSetting === '500KB') {
    showToast('고속 촬영 화질: 500KB (3:4/4:3 표준, 약 150~300KB)');
  } else {
    showToast('고속 촬영 화질: 1MB (3:4/4:3 고화질, 약 300~500KB)');
  }
}

function updateCameraModeMenuLabel() {
  var statusEl = document.getElementById('menu-camera-mode-status');
  if (!statusEl) return;
  if (cameraModeSetting === 'fast') {
    statusEl.textContent = '⚡고속 즉시';
    statusEl.style.color = '#2563eb';
    statusEl.style.fontWeight = 'bold';
  } else {
    statusEl.textContent = '📷일반 고화질';
    statusEl.style.color = '#059669';
    statusEl.style.fontWeight = 'bold';
  }
}

function toggleCameraMode() {
  if (cameraModeSetting === 'fast') {
    cameraModeSetting = 'standard';
    safeSetStorage('sdmap_camera_mode', 'standard');
    updateCameraModeMenuLabel();
    updateFileNameDisplay();
    showToast('📷 일반 고화질 모드 (기본 카메라 앱 실행, 원본화질 무변환 저장)');
  } else {
    cameraModeSetting = 'fast';
    safeSetStorage('sdmap_camera_mode', 'fast');
    updateCameraModeMenuLabel();
    updateFileNameDisplay();
    showToast('⚡ 고속 즉시 촬영 모드 (셔터 터치 즉시 확인 없이 창 열림)');
  }
}

/** 통합 사진 캡처 라우터 (0.0ms 동기 폴더 준비 확인 -> 미설정 시 차단 및 설정 모달, 완료 시 대기 없이 0초 카메라 실행!) */
function triggerCameraCapture() {
  if (!requireStorageReadySync()) {
    return;
  }
  isCameraCapturing = true;
  launchCameraByMode();
}

function launchNativeCameraInputFallback() {
  var input = getEl('camera-input');
  if (!input) {
    isCameraCapturing = false;
    return;
  }
  // 기본 카메라 앱에서 취소(뒤로가기) 복귀 시 cancel 미발생 브라우저 보호용 포커스 복구 리스너
  var onWindowFocus = function () {
    window.removeEventListener('focus', onWindowFocus, true);
    setTimeout(function () {
      if (isCameraCapturing && (!input.files || input.files.length === 0)) {
        isCameraCapturing = false;
      }
    }, 1000);
  };
  window.addEventListener('focus', onWindowFocus, true);
  input.click();
}

function launchCameraByMode() {
  if (cameraModeSetting === 'fast' && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
    requestIOSOrientationPermissionIfNeeded();
    openFastCameraModal(handleCapturedPhoto);
  } else {
    launchNativeCameraInputFallback();
  }
}

/** 촬영된 사진 File을 상태(일반/객체감지/추가사진)에 맞게 처리 */
function handleCapturedPhoto(file) {
  isCameraCapturing = false;
  if (!file) return;
  if (isAddingSubPhoto) {
    if (pendingFacilitySurvey && pendingFacilitySurvey.isNew) {
      // 신규 시설물 조사 모달 내 추가사진 촬영
      addSubPhotoToPendingNewSurvey(file);
    } else if (editingPhotoId) {
      // 기존 시설물 조사 모달 내 추가사진 촬영
      addSubPhotoToCurrentPhoto(file);
    }
  } else if (pendingStreetlightItem) {
    showStreetlightInputForm(file, pendingStreetlightItem, pendingStreetlightDxfCoords, pendingStreetlightLatLng);
  } else if (pendingAddPosition) {
    addPhotoAtPosition(pendingAddPosition, file);
  }
  isAddingSubPhoto = false;
}

/** 인앱 고속 즉시 촬영 모달 열기 */
function openFastCameraModal(callback) {
  fastCameraCallback = callback;
  var modal = document.getElementById('fast-camera-modal');
  var video = document.getElementById('fast-camera-video');
  if (!modal || !video) {
    var input = getEl('camera-input');
    if (input) input.click();
    return;
  }

  updateFastCameraSizeUI();
  updateFastCameraOrientationUI();
  modal.classList.remove('hidden');
  pushModalHistoryState();

  // 센서 이벤트 등록
  updateFastCameraOrientationFromSensor(null);
  if (!fastCameraOrientationHandler) {
    fastCameraOrientationHandler = function (e) {
      updateFastCameraOrientationFromSensor(e);
    };
    window.addEventListener('deviceorientation', fastCameraOrientationHandler, true);
    window.addEventListener('orientationchange', fastCameraOrientationHandler, true);
  }

  video.setAttribute('playsinline', 'true');
  video.setAttribute('webkit-playsinline', 'true');

  var constraints = {
    video: {
      facingMode: { ideal: 'environment' },
      width: { ideal: 1920, max: 2560 },
      height: { ideal: 1440, max: 1920 },
      aspectRatio: { ideal: 4 / 3 }
    },
    audio: false
  };

  function startStreamOnVideo(stream) {
    fastCameraStream = stream;
    fastCameraTrack = stream.getVideoTracks()[0];
    video.srcObject = stream;
    video.play().catch(function (e) {
      console.warn('Video play warning:', e);
    });
    setupFastCameraCapabilities(fastCameraTrack, 1.0);
  }

  navigator.mediaDevices.getUserMedia(constraints).then(startStreamOnVideo).catch(function (err) {
    // iOS Safari 등에서 고해상도/비율 제약이 거절될 경우 기본 후면 카메라 제약으로 1회 재시도
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then(startStreamOnVideo)
      .catch(function (err2) {
        console.warn('Fast camera getUserMedia failed, fallback to native camera:', err, err2);
        closeFastCameraModal(false);
        isCameraCapturing = true;
        showToast('인앱 카메라 실행 실패: 기본 카메라로 전환합니다.');
        launchNativeCameraInputFallback();
      });
  });
}

/** 다중 후면 카메라(초광각 0.5X / 표준 1X) 디바이스 탐색 및 캐싱 */
function detectCameraDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  navigator.mediaDevices.enumerateDevices().then(function (devices) {
    var videoDevices = devices.filter(function (d) { return d.kind === 'videoinput'; });
    if (!videoDevices || videoDevices.length === 0) return;

    // 후면 카메라 식별 (전면/셀카 제외)
    var backDevices = videoDevices.filter(function (d) {
      var lbl = (d.label || '').toLowerCase();
      return lbl.indexOf('front') === -1 && lbl.indexOf('selfie') === -1 && lbl.indexOf('전면') === -1 && lbl.indexOf('user') === -1;
    });
    if (backDevices.length === 0) backDevices = videoDevices;

    // 1. 초광각(0.5X) 디바이스 식별
    var ultraWide = backDevices.find(function (d) {
      var lbl = (d.label || '').toLowerCase();
      return lbl.indexOf('ultra') !== -1 || lbl.indexOf('0.5') !== -1 || lbl.indexOf('초광각') !== -1 ||
             lbl.indexOf('wide-angle') !== -1 || lbl.indexOf('wide angle') !== -1 ||
             lbl.indexOf('camera2 2') !== -1 || lbl.indexOf('camera 2') !== -1;
    });

    // 라벨에 명시적 키워드가 없지만 후면 카메라가 2개 이상인 경우 (일반적인 갤럭시/안드로이드):
    if (!ultraWide && backDevices.length >= 2) {
      ultraWide = backDevices[1];
    }

    if (ultraWide && ultraWide.deviceId) {
      fastCameraUltraWideDeviceId = ultraWide.deviceId;
    }

    // 2. 메인(1X) 디바이스 식별
    var mainDev = backDevices.find(function (d) {
      var lbl = (d.label || '').toLowerCase();
      return (lbl.indexOf('0') !== -1 || lbl.indexOf('main') !== -1 || lbl.indexOf('standard') !== -1) &&
             (d.deviceId !== fastCameraUltraWideDeviceId);
    }) || backDevices[0];

    if (mainDev && mainDev.deviceId) {
      fastCameraMainDeviceId = mainDev.deviceId;
    }
  }).catch(function (e) {
    console.warn('[FastCamera] 디바이스 탐색 에러:', e);
  });
}

/** 카메라 제어 기능(줌, 플래시, 렌즈 등) 초기화 */
function setupFastCameraCapabilities(track, preserveZoom) {
  var torchBtn = document.getElementById('fc-torch-btn');
  var lensControls = document.getElementById('fc-lens-controls');
  var btn05 = document.getElementById('fc-lens-05');
  var btn1 = document.getElementById('fc-lens-1');
  var btn2 = document.getElementById('fc-lens-2');

  var currentZoom = (preserveZoom != null) ? preserveZoom : (fastCameraCurrentZoom || 1.0);
  fastCameraCurrentZoom = currentZoom;

  if (btn05) btn05.classList.toggle('active', currentZoom === 0.5);
  if (btn1) btn1.classList.toggle('active', currentZoom === 1);
  if (btn2) btn2.classList.toggle('active', currentZoom === 2);

  // 세 가지 렌즈 배율(.5X, 1X, 2X) 모두 상시 노출
  if (lensControls) lensControls.style.display = 'inline-flex';
  if (btn05) btn05.style.display = 'inline-block';
  if (btn1) btn1.style.display = 'inline-block';
  if (btn2) btn2.style.display = 'inline-block';

  if (!track || typeof track.getCapabilities !== 'function') {
    if (torchBtn) torchBtn.style.display = 'none';
    detectCameraDevices();
    return;
  }

  var capabilities = track.getCapabilities();

  // 토치(플래시) 지원 여부
  if (torchBtn) {
    if (capabilities.torch) {
      torchBtn.style.display = 'flex';
      torchBtn.textContent = '⚡';
      torchBtn.style.color = '#ffffff';
    } else {
      torchBtn.style.display = 'none';
    }
  }

  detectCameraDevices();
}

/** 줌 배율 직접 적용 (하드웨어 제약 내) */
function applyFastCameraZoomValue(val) {
  if (!fastCameraTrack || typeof fastCameraTrack.getCapabilities !== 'function') return;
  var caps = fastCameraTrack.getCapabilities();
  if (!caps.zoom) return;
  var minZ = caps.zoom.min || 1;
  var maxZ = caps.zoom.max || 1;
  var target = Math.max(minZ, Math.min(maxZ, val));
  fastCameraCurrentZoom = target;
  try {
    fastCameraTrack.applyConstraints({ advanced: [{ zoom: target }] });
  } catch (e) {
    console.warn('Apply zoom error:', e);
  }
}

/** 렌즈 프리셋 줌 전환 (0.5X, 1X, 2X) */
function setFastCameraZoom(targetZoom) {
  fastCameraCurrentZoom = targetZoom;

  var btn05 = document.getElementById('fc-lens-05');
  var btn1 = document.getElementById('fc-lens-1');
  var btn2 = document.getElementById('fc-lens-2');
  if (btn05) btn05.classList.toggle('active', targetZoom === 0.5);
  if (btn1) btn1.classList.toggle('active', targetZoom === 1);
  if (btn2) btn2.classList.toggle('active', targetZoom === 2);

  // 1) 0.5X (초광각) 선택 시
  if (targetZoom === 0.5) {
    // A. 현재 트랙에서 하드웨어 줌 0.5/0.6 지원 시 바로 적용
    if (fastCameraTrack && typeof fastCameraTrack.getCapabilities === 'function') {
      var caps = fastCameraTrack.getCapabilities();
      if (caps.zoom && caps.zoom.min <= 0.6) {
        applyFastCameraZoomValue(0.5);
        return;
      }
    }

    // B. 다중 렌즈 디바이스(초광각 카메라 센서)로 전환
    if (fastCameraUltraWideDeviceId && fastCameraCurrentDeviceId !== fastCameraUltraWideDeviceId) {
      switchFastCameraDevice(fastCameraUltraWideDeviceId, 0.5);
      return;
    }

    // C. 디바이스 목록 즉시 재검색 후 초광각 디바이스 전환 시도
    if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      navigator.mediaDevices.enumerateDevices().then(function (devices) {
        var videoDevices = devices.filter(function (d) { return d.kind === 'videoinput'; });
        var backDevices = videoDevices.filter(function (d) {
          var lbl = (d.label || '').toLowerCase();
          return lbl.indexOf('front') === -1 && lbl.indexOf('selfie') === -1 && lbl.indexOf('전면') === -1;
        });
        if (backDevices.length >= 2) {
          var candidate = backDevices.find(function (d) {
            var lbl = (d.label || '').toLowerCase();
            return lbl.indexOf('ultra') !== -1 || lbl.indexOf('0.5') !== -1 || lbl.indexOf('wide') !== -1 ||
                   lbl.indexOf('camera2 2') !== -1 || lbl.indexOf('camera 2') !== -1;
          }) || backDevices[1];

          if (candidate && candidate.deviceId) {
            fastCameraUltraWideDeviceId = candidate.deviceId;
            switchFastCameraDevice(candidate.deviceId, 0.5);
            return;
          }
        }
        applyFastCameraZoomValue(1.0);
      }).catch(function () {
        applyFastCameraZoomValue(1.0);
      });
      return;
    }

    applyFastCameraZoomValue(1.0);
    return;
  }

  // 2) 1X (표준) 선택 시
  if (targetZoom === 1) {
    if (fastCameraCurrentDeviceId && fastCameraCurrentDeviceId === fastCameraUltraWideDeviceId) {
      switchFastCameraDevice(fastCameraMainDeviceId || null, 1.0);
      return;
    }
    applyFastCameraZoomValue(1.0);
    return;
  }

  // 3) 2X (망원) 선택 시
  if (targetZoom === 2) {
    if (fastCameraCurrentDeviceId && fastCameraCurrentDeviceId === fastCameraUltraWideDeviceId) {
      switchFastCameraDevice(fastCameraMainDeviceId || null, 2.0);
      return;
    }
    applyFastCameraZoomValue(2.0);
    return;
  }
}

/** 후면 광각/기본 카메라 디바이스 전환 */
function switchFastCameraDevice(deviceId, targetZoom) {
  fastCameraCurrentDeviceId = deviceId;
  if (fastCameraStream) {
    try {
      fastCameraStream.getTracks().forEach(function (t) { t.stop(); });
    } catch (e) {}
  }
  var constraints = {
    video: deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1920, max: 2560 }, height: { ideal: 1440, max: 1920 }, aspectRatio: { ideal: 4 / 3 } }
      : { facingMode: { ideal: 'environment' }, width: { ideal: 1920, max: 2560 }, height: { ideal: 1440, max: 1920 }, aspectRatio: { ideal: 4 / 3 } },
    audio: false
  };
  navigator.mediaDevices.getUserMedia(constraints).then(function (stream) {
    fastCameraStream = stream;
    fastCameraTrack = stream.getVideoTracks()[0];
    var video = document.getElementById('fast-camera-video');
    if (video) {
      video.srcObject = stream;
      video.play().catch(function () {});
    }
    setupFastCameraCapabilities(fastCameraTrack, targetZoom);
    if (targetZoom && targetZoom >= 1.0) {
      applyFastCameraZoomValue(targetZoom);
    }
  }).catch(function (e) {
    console.warn('Switch camera device failed:', e);
    if (deviceId) {
      switchFastCameraDevice(null, targetZoom || 1.0);
    }
  });
}

/** 화면 터치 시 초점 링 표시 및 초점 맞추기 */
function handleFastCameraTouchFocus(e) {
  var ring = document.getElementById('fc-focus-ring');
  var video = document.getElementById('fast-camera-video');
  if (!ring || !video) return;

  var clientX = e.clientX != null ? e.clientX : (e.touches && e.touches[0] && e.touches[0].clientX);
  var clientY = e.clientY != null ? e.clientY : (e.touches && e.touches[0] && e.touches[0].clientY);
  if (clientX == null || clientY == null) return;

  ring.style.left = clientX + 'px';
  ring.style.top = clientY + 'px';
  ring.classList.add('active');
  setTimeout(function () {
    ring.classList.remove('active');
  }, 800);

  if (fastCameraTrack && typeof fastCameraTrack.getCapabilities === 'function') {
    var caps = fastCameraTrack.getCapabilities();
    if (caps.focusMode && caps.focusMode.indexOf('continuous') !== -1) {
      try {
        fastCameraTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      } catch (err) {}
    }
  }
}

/** 플래시(토치) 토글 */
function toggleFastCameraTorch() {
  if (!fastCameraTrack || typeof fastCameraTrack.applyConstraints !== 'function') return;
  fastCameraIsTorchOn = !fastCameraIsTorchOn;
  try {
    fastCameraTrack.applyConstraints({ advanced: [{ torch: fastCameraIsTorchOn }] });
    var torchBtn = document.getElementById('fc-torch-btn');
    if (torchBtn) {
      torchBtn.style.color = fastCameraIsTorchOn ? '#f59e0b' : '#ffffff';
    }
  } catch (e) {
    console.warn('Torch constraint error:', e);
  }
}

/** 셔터 클릭: 레터박스 뷰파인더 화면과 100% 일치하는 3:4(세로) / 4:3(가로) 사진 정밀 캡처 */
function captureFastCamera() {
  if (_isCapturingFastCamera) return;
  var video = document.getElementById('fast-camera-video');
  var flash = document.getElementById('fc-flash-overlay');

  if (!video || !fastCameraStream) return;
  _isCapturingFastCamera = true;

  try {
    // 플래시 애니메이션
    if (flash) {
      flash.classList.add('active');
      setTimeout(function () { flash.classList.remove('active'); }, 150);
    }

    // 1MB / 500KB 해상도 및 압축품질 지정
    var targetSize = fastCameraSizeSetting || '1MB';
    var maxDim = (targetSize === '500KB') ? 1280 : 1920;
    var quality = (targetSize === '500KB') ? 0.78 : 0.85;

    var vw = video.videoWidth || 1920;
    var vh = video.videoHeight || 1440;

    // 가로 모드 판정 (수동 모드 또는 센서/화면 모드)
    var isScreenWide = (window.innerWidth > window.innerHeight);
    var isLandscape = false;
    if (fastCameraOrientMode === 'portrait') {
      isLandscape = false;
    } else if (fastCameraOrientMode === 'landscape') {
      isLandscape = true;
    } else {
      isLandscape = (fastCameraIsLandscape || isScreenWide);
    }

    // 목표 캔버스 크기 결정 (세로는 3:4, 가로는 4:3)
    var targetW, targetH;
    if (isLandscape) {
      targetW = maxDim;
      targetH = Math.round(maxDim * (3 / 4)); // 1920×1440 또는 1280×960 (가로 4:3)
    } else {
      targetH = maxDim;
      targetW = Math.round(maxDim * (3 / 4)); // 1440×1920 또는 960×1280 (세로 3:4)
    }

    var canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      _isCapturingFastCamera = false;
      isCameraCapturing = false;
      showToast('사진 캡처 컨텍스트 생성에 실패했습니다.');
      return;
    }

    // 화면 회전 잠금(세로 고정) 상태에서 기기를 가로로 눕혀 찍었을 때 회전 보정
    var needRotation = (isLandscape && !isScreenWide);

    if (needRotation) {
      // 세로 화면에서 기기만 가로로 눕힌 경우: 90도 회전 보정하여 똑바로 선 가로 4:3 사진 생성
      ctx.save();
      ctx.translate(targetW / 2, targetH / 2);

      // 각도 매핑: 270도(좌측 눕힘)이면 -90도, 그 외(우측 눕힘/기본 가로)는 90도
      var rotDeg = (fastCameraDeviceAngle === 270) ? -90 : 90;
      ctx.rotate((rotDeg * Math.PI) / 180);

      // 회전된 좌표계에서의 캔버스 크기는 세로 3:4 (가로 targetH, 세로 targetW)
      var rotW = targetH;
      var rotH = targetW;
      var cropRatio = rotW / rotH; // 3/4
      var streamRatio = vw / vh;
      var sx, sy, sw, sh;

      if (streamRatio > cropRatio) {
        sw = Math.round(vh * cropRatio);
        sh = vh;
        sx = Math.round((vw - sw) / 2);
        sy = 0;
      } else {
        sw = vw;
        sh = Math.round(vw / cropRatio);
        sx = 0;
        sy = Math.round((vh - sh) / 2);
      }

      ctx.drawImage(video, sx, sy, sw, sh, -rotW / 2, -rotH / 2, rotW, rotH);
      ctx.restore();
    } else {
      // 세로 촬영 또는 OS 화면 자체가 가로 모드일 때 (회전 없이 1:1 크롭)
      var cropRatio = targetW / targetH; // 세로는 3/4, 가로는 4/3
      var streamRatio = vw / vh;
      var sx, sy, sw, sh;

      if (streamRatio > cropRatio) {
        sw = Math.round(vh * cropRatio);
        sh = vh;
        sx = Math.round((vw - sw) / 2);
        sy = 0;
      } else {
        sw = vw;
        sh = Math.round(vw / cropRatio);
        sx = 0;
        sy = Math.round((vh - sh) / 2);
      }

      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, targetW, targetH);
    }

    canvas.toBlob(function (blob) {
      try {
        // 캔버스 GPU 메모리 즉시 반환 (누수 차단)
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
        ctx = null;
        canvas = null;

        if (!blob) {
          showToast('사진 캡처에 실패했습니다.');
          isCameraCapturing = false;
          return;
        }

        var fileName = 'PHOTO_' + Date.now() + '.jpg';
        var file = new File([blob], fileName, { type: 'image/jpeg' });
        file._alreadyCompressed = true;

        var cb = fastCameraCallback;
        fastCameraCallback = null;

        closeFastCameraModal(false);

        if (typeof cb === 'function') {
          cb(file);
        }
      } finally {
        _isCapturingFastCamera = false;
      }
    }, 'image/jpeg', quality);
  } catch (capErr) {
    _isCapturingFastCamera = false;
    isCameraCapturing = false;
    console.error('[captureFastCamera] 캡처 예외:', capErr);
    showToast('사진 캡처에 실패했습니다.');
  }
}

var fastCameraSuspendedByVisibility = false;

/** 화면 꺼짐 / 백그라운드 전환 시 후면 카메라 하드웨어 및 60Hz 자이로 센서 즉시 절전 해제 */
function suspendFastCameraForVisibility() {
  var modal = document.getElementById('fast-camera-modal');
  if (!modal || modal.classList.contains('hidden')) return;
  if (fastCameraSuspendedByVisibility) return;
  fastCameraSuspendedByVisibility = true;

  if (fastCameraOrientationHandler) {
    window.removeEventListener('deviceorientation', fastCameraOrientationHandler, true);
    window.removeEventListener('orientationchange', fastCameraOrientationHandler, true);
    fastCameraOrientationHandler = null;
  }
  if (fastCameraStream) {
    try {
      fastCameraStream.getTracks().forEach(function (track) { track.stop(); });
    } catch (e) {}
    fastCameraStream = null;
    fastCameraTrack = null;
  }
  var video = document.getElementById('fast-camera-video');
  if (video) video.srcObject = null;
  fastCameraIsTorchOn = false;
}

/** 화면 다시 켜짐 복귀 시 고속 카메라 스트림 및 센서 자동 복원 */
function resumeFastCameraAfterVisibility() {
  if (!fastCameraSuspendedByVisibility) return;
  var modal = document.getElementById('fast-camera-modal');
  if (!modal || modal.classList.contains('hidden')) {
    fastCameraSuspendedByVisibility = false;
    return;
  }
  fastCameraSuspendedByVisibility = false;

  if (!fastCameraOrientationHandler) {
    fastCameraOrientationHandler = function (e) {
      updateFastCameraOrientationFromSensor(e);
    };
    window.addEventListener('deviceorientation', fastCameraOrientationHandler, true);
    window.addEventListener('orientationchange', fastCameraOrientationHandler, true);
  }
  switchFastCameraDevice(fastCameraCurrentDeviceId || null, fastCameraCurrentZoom || 1.0);
}

/** 고속 즉시 촬영 모달 닫기 및 리소스 해제 */
function closeFastCameraModal(isCanceled) {
  _isCapturingFastCamera = false;
  fastCameraSuspendedByVisibility = false;
  var modal = document.getElementById('fast-camera-modal');
  if (modal) modal.classList.add('hidden');

  if (fastCameraOrientationHandler) {
    window.removeEventListener('deviceorientation', fastCameraOrientationHandler, true);
    window.removeEventListener('orientationchange', fastCameraOrientationHandler, true);
    fastCameraOrientationHandler = null;
  }

  if (fastCameraStream) {
    try {
      fastCameraStream.getTracks().forEach(function (track) { track.stop(); });
    } catch (e) {}
    fastCameraStream = null;
    fastCameraTrack = null;
  }
  var video = document.getElementById('fast-camera-video');
  if (video) video.srcObject = null;
  fastCameraCurrentDeviceId = null;
  fastCameraIsTorchOn = false;
  fastCameraCurrentZoom = 1.0;
  fastCameraOrientMode = 'auto';
  updateFastCameraOrientationUI();
  if (isCanceled) {
    isCameraCapturing = false;
    if (isAddingSubPhoto) {
      isAddingSubPhoto = false;
      return;
    }
    pendingStreetlightItem = null;
    pendingStreetlightDxfCoords = null;
    pendingStreetlightLatLng = null;
    pendingFacilityType = null;
    pendingAddPosition = null;
  }
}

/** 고속 촬영 모달 이벤트 바인딩 */
function bindFastCameraEvents() {
  if (fastCameraEventsBound) return;
  fastCameraEventsBound = true;

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      suspendFastCameraForVisibility();
    } else {
      resumeFastCameraAfterVisibility();
    }
  });
  window.addEventListener('pagehide', suspendFastCameraForVisibility);

  var orientToggleBtn = document.getElementById('fc-orient-toggle-btn');
  if (orientToggleBtn) orientToggleBtn.addEventListener('click', toggleFastCameraOrientation);
  updateFastCameraOrientationUI();

  var sizeToggleBtn = document.getElementById('fc-size-toggle-btn');
  if (sizeToggleBtn) sizeToggleBtn.addEventListener('click', toggleFastCameraSize);
  updateFastCameraSizeUI();

  var closeBtn = document.getElementById('fc-close-btn');
  if (closeBtn) closeBtn.addEventListener('click', function () { closeFastCameraModal(true); });

  var shutterBtn = document.getElementById('fc-shutter-btn');
  if (shutterBtn) shutterBtn.addEventListener('click', captureFastCamera);

  var torchBtn = document.getElementById('fc-torch-btn');
  if (torchBtn) torchBtn.addEventListener('click', toggleFastCameraTorch);

  var btn05 = document.getElementById('fc-lens-05');
  if (btn05) btn05.addEventListener('click', function () { setFastCameraZoom(0.5); });

  var btn1 = document.getElementById('fc-lens-1');
  if (btn1) btn1.addEventListener('click', function () { setFastCameraZoom(1); });

  var btn2 = document.getElementById('fc-lens-2');
  if (btn2) btn2.addEventListener('click', function () { setFastCameraZoom(2); });

  var video = document.getElementById('fast-camera-video');
  if (video) {
    video.addEventListener('click', handleFastCameraTouchFocus);

    // 핀치 투 줌 (터치 두 손가락 확대/축소)
    var initialPinchDist = 0;
    var initialPinchZoom = 1.0;
    video.addEventListener('touchstart', function (e) {
      if (e.touches && e.touches.length === 2) {
        var dx = e.touches[0].clientX - e.touches[1].clientX;
        var dy = e.touches[0].clientY - e.touches[1].clientY;
        initialPinchDist = Math.hypot(dx, dy);
        initialPinchZoom = fastCameraCurrentZoom || 1.0;
      }
    }, { passive: true });

    video.addEventListener('touchmove', function (e) {
      if (e.touches && e.touches.length === 2 && initialPinchDist > 0) {
        var dx = e.touches[0].clientX - e.touches[1].clientX;
        var dy = e.touches[0].clientY - e.touches[1].clientY;
        var dist = Math.hypot(dx, dy);
        var scale = dist / initialPinchDist;
        applyFastCameraZoomValue(initialPinchZoom * scale);
      }
    }, { passive: true });

    video.addEventListener('touchend', function (e) {
      if (!e.touches || e.touches.length < 2) {
        initialPinchDist = 0;
      }
    }, { passive: true });
  }
}

function bindContextMenu() {
  if (!contextMenuEl) return;
  document.getElementById('camera-btn').addEventListener('click', function () {
    contextMenuEl.classList.remove('active');
    triggerCameraCapture();
  });
  document.getElementById('text-btn').addEventListener('click', function () {
    contextMenuEl.classList.remove('active');
    if (!requireStorageReadySync()) return;
    pendingAddPosition && showTextModal(null);
  });
  var camInput = getEl('camera-input');
  if (camInput) {
    camInput.addEventListener('change', function (e) {
      var file = e.target && e.target.files[0];
      if (file) {
        handleCapturedPhoto(file);
      } else {
        isCameraCapturing = false;
      }
      e.target.value = '';
    });
    camInput.addEventListener('cancel', function () {
      isCameraCapturing = false;
    });
  }
}

function compressImage(file, targetSize) {
  // 고속 즉시 촬영에서 이미 목표 용량 이하로 압축된 JPEG는 중복 재압축 생략
  if (file && file._alreadyCompressed && (!targetSize || (typeof file.size === 'number' && file.size <= targetSize * 1.15))) {
    return Promise.resolve(file);
  }
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    return compressImageFallback(file, targetSize);
  }
  return postWorkerTask({ type: 'compress_image', file: file, targetSize: targetSize }, 12000).then(function (data) {
    return data.blob;
  }).catch(function (wErr) {
    console.warn('워커 이미지 압축 실패, 메인 스레드 폴백 실행:', wErr);
    return compressImageFallback(file, targetSize);
  });
}

function compressImageFallback(file, targetSize) {
  // createImageBitmap 지원 시 직접 사용 (메모리 효율), 미지원 시 Image+FileReader 폴백
  var bitmapPromise;
  if (typeof createImageBitmap === 'function') {
    bitmapPromise = createImageBitmap(file);
  } else {
    bitmapPromise = new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var img = new Image();
        img.onload = function () { resolve(img); };
        img.onerror = function () { reject(new Error('이미지 로드 실패')); };
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  return bitmapPromise.then(function (bitmap) {
    var maxDim = targetSize <= 500 * 1024 ? 800 : targetSize <= 1024 * 1024 ? 1200 : targetSize <= 2 * 1024 * 1024 ? 1600 : 2000;
    var w = bitmap.width;
    var h = bitmap.height;
    if (w > maxDim || h > maxDim) {
      if (w > h) {
        h = Math.floor((h / w) * maxDim);
        w = maxDim;
      } else {
        w = Math.floor((w / h) * maxDim);
        h = maxDim;
      }
    }
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, w, h);

    var adjustedTarget = targetSize * 2.5;
    var pixelCount = w * h;
    var quality = Math.pow(adjustedTarget / (pixelCount * 0.25), 1 / 1.6);
    quality = Math.max(0.4, Math.min(0.95, quality));
    if (targetSize <= 500 * 1024) quality *= 1.2;
    else if (targetSize <= 1024 * 1024) quality *= 1.15;
    else quality *= 1.1;
    quality = Math.max(0.4, Math.min(0.95, quality));

    // canvas.toBlob: 비동기 네이티브 Blob 생성 (toDataURL 대비 메모리 33% 절감, CPU 비차단)
    function toBlob(q) {
      return new Promise(function (resolve) {
        canvas.toBlob(function (blob) { resolve(blob); }, 'image/jpeg', q);
      });
    }

    var cleanedUp = false;
    function cleanup() {
      if (cleanedUp) return;
      cleanedUp = true;
      if (bitmap && bitmap.close) bitmap.close(); // ImageBitmap만 close 가능
      ctx = null;
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      canvas = null;
    }

    return toBlob(quality).then(function (firstBlob) {
      var compressedBlob = firstBlob;
      var minQ = 0.3, maxQ = 0.95, q = quality;
      var tolerance = 0.12, maxIter = 3, iter = 0;

      function next() {
        if (!compressedBlob) {
          cleanup();
          return Promise.reject(new Error('이미지 압축 결과 생성 실패 (toBlob null)'));
        }
        var diffRatio = Math.abs(compressedBlob.size - targetSize) / targetSize;
        if (diffRatio <= tolerance || iter >= maxIter || compressedBlob.size < targetSize * 0.7) {
          cleanup();
          return Promise.resolve(compressedBlob);
        }
        iter++;
        if (compressedBlob.size > targetSize) {
          maxQ = q;
          q = (minQ + q) / 2;
        } else {
          minQ = q;
          q = (q + maxQ) / 2;
        }
        q = Math.max(0.3, Math.min(0.95, q));
        return toBlob(q).then(function (newBlob) {
          if (newBlob) {
            compressedBlob = newBlob;
          }
          return next();
        });
      }

      return next();
    }).catch(function (err) {
      cleanup();
      throw err;
    });
  });
}

function addPhotoAtPosition(xy, file) {
  if (!dxfFileFullName || !window.localStore) return;
  var targetSize = getImageTargetSize();
  var nextPhotoNum = getNextPhotoNumber();

  function finish(blob) {
    var resolvedGroupKey = (xy && xy.targetGroupKey) || findExactGroupKeyAtDxf(xy.x, xy.y);
    pendingFacilitySurvey = {
      isNew: true,
      x: xy.x,
      y: xy.y,
      targetGroupKey: resolvedGroupKey,
      facilityType: pendingFacilityType || '일반시설물',
      suggestedNum: nextPhotoNum,
      subPhotos: [
        { subIndex: 0, blob: blob, file: file }
      ]
    };
    pendingAddPosition = null;
    isNewPhotoPending = true;
    showToast('사진이 촬영되었습니다. 제원을 입력 후 [저장]을 눌러주세요.');
    showPhotoModal(null);
  }

  if (targetSize != null) {
    compressImage(file, targetSize).then(finish).catch(function () {
      finish(file); // File은 Blob을 상속하므로 직접 저장 가능
    });
  } else {
    finish(file); // 원본 모드: File(Blob)을 변환 없이 직접 저장
  }
}

function addTextAtPosition(xy, textStr) {
  if (!dxfFileFullName || !window.localStore) return;
  var targetDxfFile = dxfFileFullName;
  var id = 'text-' + Date.now();
  var t = { id: id, x: xy.x, y: xy.y, text: textStr || '', fontSize: 14 };
  texts.push(t);
  syncGlobalCollections();
  var metaSnap = captureMetadataSnapshot(targetDxfFile);
  saveMetadataToLocalFs(metaSnap);
  beginPendingSave();
  window.localStore.saveProject(targetDxfFile, { texts: metaSnap.texts, lastModified: new Date().toISOString() }).then(function () {
    drawTextMarkers();
    pendingAddPosition = null;
    showToast('텍스트가 추가되었습니다.');
  }).catch(function (err) {
    console.error('텍스트 저장 실패:', err);
    alert('데이터 저장소에 기록하는 도중 오류가 발생해 텍스트를 저장하지 못했습니다.');
  }).finally(function () {
    endPendingSave();
  });
}

// [V03] 과거 메타데이터 및 구형 필드키(support, type1 등)를 현재 엑셀 f_1..f_N 규격으로 자동 정규화
function normalizeFacilityValues(fType, rawVals, textStr) {
  if (!rawVals || typeof rawVals !== 'object') return {};
  if (window.FacilitySpecEngine && typeof window.FacilitySpecEngine.normalizeValues === 'function' && fType) {
    return window.FacilitySpecEngine.normalizeValues(fType, rawVals, FACILITY_CONFIG);
  }
  var vals = Object.assign({}, rawVals);

  // 1. 레거시 생략 문자열('--', '삭제', '제외', '미표기', '없음', '선택', '직접입력')을 빈칸('')으로 표준화
  // ※ '기타'는 실제 데이터이므로 절대 지우지 않고 온전히 보존!
  for (var k in vals) {
    var v = String(vals[k] || '').trim();
    if (v === '--' || v === '삭제' || v === '제외' || v === '미표기' || v === '없음' || v === '선택' || v === '직접입력' || v === '입력생략' || v === '옵션생략') {
      vals[k] = '';
    } else {
      vals[k] = v;
    }
  }

  var isNumberLike = function (s) {
    if (!s) return false;
    return /^\d+(\.\d+)?$/.test(String(s).trim());
  };
  var isSupportLike = function (s) {
    if (!s) return false;
    var str = String(s).trim();
    return /단주|복주|부착|현수|측주|전주|신호|가로등주|L형|F형|지주/.test(str);
  };

  // 2. 엑셀 순서 변경 전 데이터 자동 감지 및 새 순서 매핑
  if (fType === '기타표지') {
    if (isNumberLike(vals['f_1']) && (isSupportLike(vals['f_2']) || (!isNumberLike(vals['f_2']) && vals['f_2'] !== ''))) {
      var oldH = vals['f_1'];
      var oldSupp = vals['f_2'];
      vals['f_1'] = oldSupp;
      vals['f_2'] = oldH;
    }
  } else if (fType === '도로반사경') {
    if (isNumberLike(vals['f_1']) && (isSupportLike(vals['f_3']) || (!isNumberLike(vals['f_3']) && vals['f_3'] !== ''))) {
      var oldH = vals['f_1'];
      var oldSpec = vals['f_2'];
      var oldSupp = vals['f_3'];
      vals['f_1'] = oldSupp;
      vals['f_2'] = oldH;
      vals['f_3'] = oldSpec;
    }
  } else if (fType === '지시표지' || fType === '규제표지' || fType === '주의표지' || fType === '보조표지') {
    if (isNumberLike(vals['f_1']) && (isSupportLike(vals['f_2']) || (!isNumberLike(vals['f_2']) && vals['f_2'] !== ''))) {
      var oldH = vals['f_1'];
      var oldSupp = vals['f_2'];
      var oldSpec = vals['f_3'];
      vals['f_1'] = oldSupp;
      vals['f_2'] = oldSpec;
      vals['f_3'] = oldH;
    }
  }

  return vals;
}

function deserializeSpecText(specText, config, isSubHint) {
  var values = {};
  if (!specText || !config) return values;

  // [V03] 엑셀 기반 범용 스펙 엔진 우선 사용 (구형 하드코딩 필드명 불일치 원천 해결)
  if (window.FacilitySpecEngine && typeof window.FacilitySpecEngine.deserialize === 'function' && config.title) {
    var textForParse = String(specText).trim();
    if (isSubHint && textForParse && textForParse.charAt(0) !== '+') {
      textForParse = '+' + textForParse;
    }
    var engineRes = window.FacilitySpecEngine.deserialize(textForParse, config.layer || '', FACILITY_CONFIG, config.title);
    if (engineRes && engineRes.values) {
      return engineRes.values;
    }
  }

  var parts = specText.split('/');
  var prefix = (config.prefix !== undefined) ? config.prefix : config.title;
  var rawPrefix = (parts[0] || '').trim();
  var cleanPrefix = rawPrefix.startsWith('+') ? rawPrefix.substring(1).trim() : rawPrefix;
  if (prefix && (rawPrefix === prefix || cleanPrefix === prefix || rawPrefix === ('+' + prefix))) {
    parts.shift(); // 접두어(+가등, 가등 등) 제거
  }

  if (config.joinFormat === 'dimension/type/wing/sump') {
    var dim = parts[0] || '';
    var dimParts = dim.split('*');
    values['width'] = dimParts[0] || '';
    values['height'] = dimParts[1] || '';
    values['type'] = parts[1] || '';
    config.fields.forEach(function (field) {
      if (field.id === 'wing') values['wing'] = parts[2] || '';
      if (field.id === 'traffic') values['traffic'] = parts[2] || '';
      if (field.id === 'material') values['material'] = parts[2] || '';
      if (field.id === 'sump') values['sump'] = parts[3] || '';
    });
  } else if (config.joinFormat === 'bridgeName/material/dimension') {
    values['bridgeName'] = parts[0] || '';
    values['material'] = parts[1] || '';
    var dim = parts[2] || '';
    var dimParts = dim.split('*');
    values['width'] = dimParts[0] || '';
    values['height'] = dimParts[1] || '';
  } else if (config.joinFormat === 'type/dimension') {
    values['type'] = parts[0] || '';
    var dim = parts[1] || '';
    var dimParts = dim.split('*');
    values['width'] = dimParts[0] || '';
    values['height'] = dimParts[1] || '';
  } else if (config.title === '도로표지') {
    values['direction'] = parts[0] || '방향';
    if (values['direction'] === '안내') {
      if (parts.length >= 3) {
        values['content'] = parts[1] || '';
        values['support'] = parts[2] || '단주';
      } else {
        values['content'] = '';
        values['support'] = parts[1] || '단주';
      }
    } else {
      values['content'] = '';
      values['support'] = parts[1] || '단주';
    }
  } else if (config.title === '배수관') {
    values['spec'] = parts[0] || '';
    values['type'] = parts[1] || '';
    if (parts.length === 4) {
      values['length'] = '';
      values['wing'] = parts[2] || '';
      values['sump'] = parts[3] || '';
    } else {
      values['length'] = parts[2] || '';
      values['wing'] = parts[3] || '';
      values['sump'] = parts[4] || '';
    }
  } else if (config.title === '가로등' || config.title === '보안등') {
    values['type1'] = parts[0] || '';
    values['type2'] = parts[1] || '';
    if (parts.length === 3) {
      values['lightSource'] = 'LED';
      values['type3'] = parts[2] || '';
    } else {
      values['lightSource'] = parts[2] || '';
      values['type3'] = parts[3] || '';
    }
  } else if (config.title === '지시표지' || config.title === '규제표지' || config.title === '주의표지' || config.title === '보조표지' || config.title === '사설표지' || config.title === '기타표지') {
    // [방안 A] 표지판 6종 신구 양방향 스마트 파서 & 지능형 값 매핑 (map-editor와 100% 동일 동기화)
    var isSub = rawPrefix.startsWith('+');
    var pList = parts.slice(0); // 접두어는 이미 위에서 제거됨

    config.fields.forEach(function (f) { values[f.id] = ''; });

    if (!isSub) {
      if (pList.length > 0) {
        values['f_1'] = pList.shift(); // 주시설물은 첫 번째가 지주
      }
    }

    var isSignSpec = function (s) {
      if (!s) return false;
      var str = String(s).trim();
      return /%%C|삼각|오각|팔각|역삼각|\*|^\d+\.\d+\*\d+/.test(str);
    };
    var isNum = function (s) {
      if (!s) return false;
      return /^\d+(\.\d+)?$/.test(String(s).trim());
    };

    if (pList.length >= 2) {
      var itemA = pList[0];
      var itemB = pList[1];

      if (isSignSpec(itemA) && isNum(itemB)) {
        values['f_2'] = itemB;
        values['f_3'] = itemA;
        pList.splice(0, 2);
      } else if (isNum(itemA) && isSignSpec(itemB)) {
        values['f_2'] = itemA;
        values['f_3'] = itemB;
        pList.splice(0, 2);
      } else if (isSignSpec(itemA)) {
        values['f_3'] = itemA;
        pList.shift();
      } else if (isNum(itemA)) {
        values['f_2'] = itemA;
        pList.shift();
      } else {
        values['f_2'] = pList.shift();
        values['f_3'] = pList.shift();
      }
    } else if (pList.length === 1) {
      var singleItem = pList[0];
      if (isNum(singleItem)) {
        values['f_2'] = pList.shift();
      } else if (isSignSpec(singleItem)) {
        values['f_3'] = pList.shift();
      } else {
        values['f_4'] = pList.shift();
      }
    }

    // [방안 A 핵심] 남은 항목 지능형 값 매핑: f_4(내용), f_5(양면유무), f_6(사진)
    while (pList.length > 0) {
      var item = pList.shift();
      if (!item) continue;
      var trimmed = String(item).trim();

      if (trimmed === '사진' || trimmed === '입력생략') {
        values['f_6'] = trimmed;
      } else if (trimmed === '양면' || trimmed === '단면') {
        values['f_5'] = trimmed;
      } else {
        if (!values['f_4']) {
          values['f_4'] = trimmed;
        } else {
          values['f_4'] += '/' + trimmed;
        }
      }
    }

    if (!isSub) {
      if (!values['f_6']) values['f_6'] = '사진';
    }
    if (!values['f_5']) {
      values['f_5'] = (config.title === '기타표지') ? '단면' : '양면';
    }
  } else {
    // [0925_01 혁신] 지능형 옵션 필드 역파서: 생략된 옵션(--)이 있을 때 뒤 필드가 당겨져 들어가는 현상 원천 차단
    var pIdx = 0;
    var targetFields = (config.fields || []).filter(function (f) { return f.id !== 'name'; });
    
    // 기본적으로 빈칸('')으로 초기화
    targetFields.forEach(function (f) {
      values[f.id] = '';
    });

    targetFields.forEach(function (field, fIdx) {
      if (pIdx >= parts.length) return;
      var curPart = parts[pIdx];

      var matchesField = false;
      if (field.options && field.options.length > 0) {
        if ((field.isPhoto || field.label === '사진') && curPart === '사진') {
          matchesField = true;
          curPart = '사진';
        } else {
          matchesField = (field.options.indexOf(curPart) !== -1);
        }
      } else {
        matchesField = true;
      }

      // 현재 part가 이 필드와 맞지 않고, 뒤에 오는 다른 필드의 선택지와 맞다면 이 필드는 생략된 것으로 판단
      if (!matchesField) {
        var laterFieldMatches = false;
        for (var k = fIdx + 1; k < targetFields.length; k++) {
          var laterF = targetFields[k];
          if (laterF.options && laterF.options.indexOf(curPart) !== -1) {
            laterFieldMatches = true;
            break;
          }
        }
        if (laterFieldMatches) {
          // 현재 필드는 사용자가 생략한 것이므로 건너뛰고 빈칸('') 유지
          return;
        }
      }

      values[field.id] = curPart;
      pIdx++;
    });

    // 사진 필드가 도면 텍스트에 포함되지 않아 비어있는 경우 빈칸('')으로 설정
    targetFields.forEach(function (f) {
      if ((f.isPhoto || f.label === '사진') && !values[f.id]) {
        values[f.id] = '';
      }
    });

    if (config.fields) {
      config.fields.forEach(function (f) {
        if (f.id === 'name') values['name'] = config.title;
      });
    }
  }

  return normalizeFacilityValues(config ? config.title : '', values, specText);
}

/** 사진 모달 내 서브사진 썸네일 바 렌더링 (메모리 버퍼 및 디스크 사진 통합) */
function renderPhotoModalThumbnails() {
  var thumbContainer = getEl('photo-modal-thumbnails');
  var img = getEl('photo-modal-img');
  if (!thumbContainer) return;
  thumbContainer.innerHTML = '';

  subPhotoObjectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
  subPhotoObjectUrls = [];

  var allItems = [];
  var isNewSurvey = (pendingFacilitySurvey && pendingFacilitySurvey.isNew);

  if (isNewSurvey) {
    allItems = (pendingFacilitySurvey.subPhotos || []).map(function (sp, idx) {
      return {
        subIndex: idx,
        blob: sp.blob,
        file: sp.file,
        fileName: sp.fileName || ''
      };
    });
  } else if (editingPhotoId) {
    var p = photos.filter(function (x) { return x.id === editingPhotoId; })[0];
    if (p) {
      var existingSubs = (p.subPhotos && p.subPhotos.length > 0)
        ? p.subPhotos
        : [{ subIndex: 0, fileName: p.fileName, blob: p.blob }];
      existingSubs.forEach(function (sp, idx) {
        allItems.push({
          subIndex: idx,
          blob: sp.blob,
          fileName: sp.fileName
        });
      });
    }
    if (pendingFacilitySurvey && pendingFacilitySurvey.newSubPhotos && pendingFacilitySurvey.newSubPhotos.length > 0) {
      pendingFacilitySurvey.newSubPhotos.forEach(function (sp) {
        allItems.push({
          subIndex: allItems.length,
          blob: sp.blob,
          fileName: '',
          isNewInMemory: true
        });
      });
    }
  }

  if (allItems.length <= 1) {
    return;
  }

  var targetDrawing = dxfFileFullName;

  allItems.forEach(function (sp, idx) {
    var thumbDiv = document.createElement('div');
    thumbDiv.className = 'photo-thumb-item' + (idx === 0 ? ' active' : '');
    var thumbImg = document.createElement('img');

    var targetBlob = sp.blob || (sp.fileName && window._photoBlobCache ? window._photoBlobCache[sp.fileName] : null);
    if (targetBlob) {
      var objUrl = URL.createObjectURL(targetBlob);
      subPhotoObjectUrls.push(objUrl);
      thumbImg.src = objUrl;
    } else if (sp.fileName && window.localFs && window.localFs.isSupported()) {
      thumbImg.alt = '로딩 중...';
      window.localFs.getPhotoBlob(targetDrawing, sp.fileName).then(function (b) {
        var modalEl = document.getElementById('photo-modal');
        if (!modalEl || !modalEl.classList.contains('active') || !thumbImg.isConnected) return;
        if (b) {
          sp.blob = b;
          if (window._photoBlobCache) window._photoBlobCache[sp.fileName] = b;
          var objUrl = URL.createObjectURL(b);
          subPhotoObjectUrls.push(objUrl);
          thumbImg.src = objUrl;
        } else {
          thumbImg.alt = '사진 ' + (idx + 1);
        }
      }).catch(function () {
        if (thumbImg.isConnected) thumbImg.alt = '사진 ' + (idx + 1);
      });
    } else {
      thumbImg.alt = '사진 ' + (idx + 1);
    }

    thumbDiv.appendChild(thumbImg);
    var indexLabel = document.createElement('span');
    indexLabel.className = 'thumb-index';
    indexLabel.textContent = String(idx + 1);
    thumbDiv.appendChild(indexLabel);

    thumbDiv.addEventListener('click', function (e) {
      e.stopPropagation();
      thumbContainer.querySelectorAll('.photo-thumb-item').forEach(function (t, i) {
        t.classList.toggle('active', i === idx);
      });
      var clickBlob = sp.blob || (window._photoBlobCache && sp.fileName ? window._photoBlobCache[sp.fileName] : null);
      if (clickBlob && img) {
        if (dxfImageObjectUrl) URL.revokeObjectURL(dxfImageObjectUrl);
        dxfImageObjectUrl = URL.createObjectURL(clickBlob);
        img.src = dxfImageObjectUrl;
        img.onclick = function () {
          openImageViewer(allItems, idx);
        };
      } else if (sp.fileName && window.localFs && window.localFs.isSupported()) {
        window.localFs.getPhotoBlob(targetDrawing, sp.fileName).then(function (b) {
          var modalEl = document.getElementById('photo-modal');
          if (!modalEl || !modalEl.classList.contains('active') || !img || !img.isConnected) return;
          if (b) {
            sp.blob = b;
            if (window._photoBlobCache) window._photoBlobCache[sp.fileName] = b;
            if (dxfImageObjectUrl) URL.revokeObjectURL(dxfImageObjectUrl);
            dxfImageObjectUrl = URL.createObjectURL(b);
            img.src = dxfImageObjectUrl;
            img.onclick = function () {
              openImageViewer(allItems, idx);
            };
          }
        });
      }
    });

    thumbContainer.appendChild(thumbDiv);
  });
}

/** 신규 시설물 조사 모달 내 추가사진 등록 (메모리 버퍼링) */
function addSubPhotoToPendingNewSurvey(file) {
  if (!pendingFacilitySurvey || !pendingFacilitySurvey.isNew) return;
  var targetSize = getImageTargetSize();
  var nextIdx = pendingFacilitySurvey.subPhotos.length;

  var subItem = {
    subIndex: nextIdx,
    blob: file,
    file: file
  };
  pendingFacilitySurvey.subPhotos.push(subItem);

  if (targetSize != null) {
    subItem._compressPromise = compressImage(file, targetSize).then(function (compressedBlob) {
      subItem.blob = compressedBlob;
      subItem._compressPromise = null;
      renderPhotoModalThumbnails();
    }).catch(function () {
      subItem._compressPromise = null;
      renderPhotoModalThumbnails();
    });
  }

  isAddingSubPhoto = false;
  showToast('추가 사진이 등록되었습니다. (총 ' + pendingFacilitySurvey.subPhotos.length + '장)');
  renderPhotoModalThumbnails();
}

function showPhotoModal(photoId) {
  clearDomCache();
  editingDxfImageRef = null;

  var isNewSurvey = (!photoId && pendingFacilitySurvey && pendingFacilitySurvey.isNew);
  var isSamePhoto = (!isNewSurvey && editingPhotoId === photoId && photoId != null);
  if (!isSamePhoto) {
    if (dxfImageObjectUrl) {
      URL.revokeObjectURL(dxfImageObjectUrl);
      dxfImageObjectUrl = null;
    }
  }

  editingPhotoId = isNewSurvey ? null : photoId;
  var modal = getEl('photo-modal');
  var img = getEl('photo-modal-img');
  var memoInput = getEl('photo-modal-memo');
  var titleEl = document.getElementById('photo-modal-title');
  var actionsEl = document.getElementById('photo-modal-actions');
  var noFileEl = document.getElementById('photo-modal-no-file');
  var delBtn = document.getElementById('photo-modal-delete');
  var addBtn = getEl('photo-modal-add-btn');
  var thumbContainer = getEl('photo-modal-thumbnails');

  if (!modal || !img || !memoInput) return;

  var p = null;
  if (!isNewSurvey) {
    p = photos.filter(function (x) { return x.id === photoId; })[0];
    if (!p) { modal.classList.remove('active'); return; }
    pendingFacilitySurvey = {
      isNew: false,
      facilityId: photoId,
      newSubPhotos: []
    };
  }

  var hasSubPhotos = isNewSurvey
    ? (pendingFacilitySurvey.subPhotos && pendingFacilitySurvey.subPhotos.length > 0)
    : true;
  var currentFacilityType = (pendingFacilitySurvey && pendingFacilitySurvey.facilityType) || (p && p.facilityType) || pendingFacilityType || '일반시설물';

  if (titleEl) {
    if (isNewSurvey && !hasSubPhotos) {
      titleEl.textContent = '📝 ' + currentFacilityType + ' 글자만 등록';
    } else if (isNewSurvey) {
      titleEl.textContent = '📷 ' + currentFacilityType + ' 제원 입력';
    } else {
      titleEl.textContent = '사진 및 제원 (' + currentFacilityType + ')';
    }
  }

  pushModalHistoryState();

  if (actionsEl) actionsEl.style.display = 'flex';
  if (noFileEl) noFileEl.style.display = 'none';
  if (addBtn) addBtn.style.display = (isNewSurvey && !hasSubPhotos) ? 'none' : 'inline-block';
  if (delBtn) delBtn.style.display = isNewSurvey ? 'none' : 'inline-block';

  var relocateBtn = document.getElementById('photo-modal-relocate');
  if (relocateBtn) {
    relocateBtn.style.display = isNewSurvey ? 'none' : 'inline-block';
    relocateBtn.onclick = function () {
      if (editingPhotoId) {
        startRelocatingPhotoMarker(editingPhotoId);
      }
    };
  }

  memoInput.style.display = 'block';
  memoInput.value = (p && p.memo && !isAutoGeneratedMemo(p.memo)) ? p.memo : '';

  img.style.display = (isNewSurvey && !hasSubPhotos) ? 'none' : 'block';
  subPhotoObjectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
  subPhotoObjectUrls = [];
  isAddingSubPhoto = false;

  if (thumbContainer) {
    thumbContainer.innerHTML = '';
  }
  img.onclick = null;

  if (!isSamePhoto) {
    img.src = '';
  }

  var dynamicFieldsContainer = document.getElementById('photo-modal-dynamic-fields');
  if (dynamicFieldsContainer) {
    dynamicFieldsContainer.innerHTML = '';
    dynamicFieldsContainer.style.display = 'flex';
    dynamicFieldsContainer.style.flexDirection = 'column';
    dynamicFieldsContainer.style.gap = '8px';

    var numTextVal = '';
    if (isNewSurvey) {
      numTextVal = pendingFacilitySurvey.suggestedNum || getNextPhotoNumber();
    } else if (p) {
      numTextVal = resolvePhotoNumber(p);
    }

    // 1. 공통 사진번호 필드 추가
    var numGroup = document.createElement('div');
    numGroup.className = 'form-group';
    numGroup.innerHTML =
      '<label>사진 번호 (직접 입력/수정 가능)</label>' +
      '<input type="text" id="pm-form-num" value="' + escapeHtml(numTextVal) + '" placeholder="예: 100">';
    dynamicFieldsContainer.appendChild(numGroup);

    var numInput = numGroup.querySelector('input');
    if (numInput) {
      numInput.addEventListener('focus', function () {
        this.select();
      });
    }

    // 도면 수정 제원 일괄 미리보기 필드
    var previewGroup = document.createElement('div');
    previewGroup.className = 'form-group sticky-preview-box';
    previewGroup.innerHTML =
      '<label style="color:#5856D6; font-size:12px; font-weight:bold; margin-bottom:4px; display:block;">도면 수정 제원 일괄 미리보기</label>' +
      '<div id="pm-spec-preview" style="font-size:13px; font-weight:500; color:#1C1C1E; word-break:break-all; min-height:18px; white-space:pre-line; line-height:1.4;"></div>';
    dynamicFieldsContainer.appendChild(previewGroup);

    // 폼 카드를 담을 리스트 컨테이너
    var pmFormListContainer = document.createElement('div');
    pmFormListContainer.id = 'pm-dynamic-form-list';
    pmFormListContainer.style.display = 'flex';
    pmFormListContainer.style.flexDirection = 'column';
    pmFormListContainer.style.gap = '15px';
    // [V05] 기본 시설물(전력주·통신주 등) 기록 → 부시설물 판별과 /사진 규칙에 사용
    pmFormListContainer.setAttribute('data-base-type', isNewSurvey
      ? ((pendingFacilitySurvey && pendingFacilitySurvey.facilityType) || pendingFacilityType || '일반시설물')
      : ((p && p.facilityType) || ''));
    dynamicFieldsContainer.appendChild(pmFormListContainer);

    window.updateAllPreviewsPM = function () {
      var previewEl = document.getElementById('pm-spec-preview');
      if (!previewEl) return;
      var cards = pmFormListContainer.querySelectorAll('.attr-card');
      var previews = [];
      cards.forEach(function (card) {
        var sr = serializePmAttrCard(card, pmFormListContainer);
        if (sr && sr.result && sr.result.specText) {
          previews.push(sr.result.specText);
        }
      });

      var memoVal = memoInput ? memoInput.value.trim() : '';
      var htmlContent = '';
      if (previews.length > 0) {
        htmlContent = previews.map(function(pText) {
          return '<div>' + escapeHtml(pText) + '</div>';
        }).join('');
      } else {
        htmlContent = '<div style="color: #8E8E93;">추가된 속성이 없습니다.</div>';
      }

      if (memoVal !== '' && memoVal !== '선택' && !isAutoGeneratedMemo(memoVal)) {
        htmlContent += '<div style="color: #008000; font-weight: bold; margin-top: 6px;">[메모] ' + escapeHtml(memoVal) + '</div>';
      }

      previewEl.innerHTML = htmlContent;
    };

    // [글자만 등록 모드 안내 배너]
    if (isNewSurvey && !hasSubPhotos) {
      var textNotice = document.createElement('div');
      textNotice.style.background = '#e8eaf6';
      textNotice.style.border = '1.5px solid #3f51b5';
      textNotice.style.color = '#1a237e';
      textNotice.style.padding = '8px 12px';
      textNotice.style.borderRadius = '8px';
      textNotice.style.fontSize = '12px';
      textNotice.style.fontWeight = 'bold';
      textNotice.style.marginBottom = '6px';
      textNotice.innerHTML = '📝 <strong>글자만 등록 모드</strong> (사진 없이 도면 텍스트만 기록됩니다)';
      dynamicFieldsContainer.appendChild(textNotice);
    }

    // 2. 신규 조사 시: Primary(단독) 시설물 카드 1개 자동 렌더링 (단독 전용 기억공간 조회)
    if (isNewSurvey) {
      var primType = (pendingFacilitySurvey && pendingFacilitySurvey.facilityType) || pendingFacilityType || '일반시설물';
      if (primType && primType !== '일반시설물' && primType !== '일반사진' && !isPoleFacilityType(primType)) {
        var cardCached = getLastSavedSpecForFacility(primType, false) || {};
        var uniquePrefix = 'pm-primary-' + Date.now();
        renderMultiAttributeCard(pmFormListContainer, primType, cardCached, uniquePrefix);
      } else if (primType && isPoleFacilityType(primType)) {
        // [V05] 전력주·통신주 안내: 기둥 자체는 캐드 전개 없음, 부시설물만 입력
        var poleNotice = document.createElement('div');
        poleNotice.style.background = '#e8eaf6';
        poleNotice.style.border = '1.5px solid #3f51b5';
        poleNotice.style.color = '#1a237e';
        poleNotice.style.padding = '8px 12px';
        poleNotice.style.borderRadius = '8px';
        poleNotice.style.fontSize = '12px';
        poleNotice.style.fontWeight = 'bold';
        poleNotice.innerHTML = primType + '는 캐드에 전개되지 않습니다. 아래 <strong>[➕ 속성 추가 입력]</strong>에서 부착 시설물을 선택하세요. (첫 번째 부시설물에 /사진 자동 추가)';
        pmFormListContainer.appendChild(poleNotice);
      }
    } else if (p) {
      var textIds = p.specTextIds || [];
      if (textIds.length === 0 && p.specTextId) {
        textIds = [p.specTextId];
      }

      textIds.forEach(function (tId, idx) {
        var specTextObj = texts.filter(function (t) { return t.id === tId; })[0];
        if (specTextObj) {
          var fType = null;

          // [V05] 0순위: 도면 텍스트 객체에 기록된 정확한 시설물 타입 (카드 순서가 바뀌어도 안전)
          if (specTextObj.facilityType && FACILITY_CONFIG[specTextObj.facilityType] && !isPoleFacilityType(specTextObj.facilityType)) {
            fType = specTextObj.facilityType;
          }

          // 1순위: 사진 객체에 기록된 정확한 시설물 타입 우선 복원
          if (fType) {
            // 이미 결정됨
          } else if (idx === 0 && p.facilityType && p.facilityType !== '일반사진' && p.facilityType !== '일반시설물' && !isPoleFacilityType(p.facilityType)) {
            fType = p.facilityType;
          } else if (isPoleFacilityType(p.facilityType) && p.additionalTypes && p.additionalTypes[idx]) {
            fType = p.additionalTypes[idx];
          } else if (idx > 0 && p.additionalTypes && p.additionalTypes[idx - 1]) {
            fType = p.additionalTypes[idx - 1];
          }

          // 2순위: 도면 텍스트 객체 자체에 저장된 facilityType 복원
          if (!fType && specTextObj.facilityType) {
            fType = specTextObj.facilityType;
          }

          // 3순위: 도면 텍스트의 '+' 부속시설물 기호 및 접두어 지능형 분기 (map-editor와 100% 동일)
          if (!fType && specTextObj.text) {
            var rawText = String(specTextObj.text).trim();
            var parts = rawText.split('/');
            var rawPrefix = (parts[0] || '').trim();
            var isSubText = rawPrefix.startsWith('+');
            var cleanPrefix = isSubText ? rawPrefix.substring(1).trim() : rawPrefix;

            if (cleanPrefix === '가등') {
              fType = isSubText ? '가로등(부착)' : '가로등';
            } else if (cleanPrefix === '보등') {
              fType = isSubText ? '보안등(부착)' : '보안등';
            } else if (cleanPrefix === '차신') {
              fType = (rawText.indexOf('보신') !== -1 || parts.length >= 5) ? '신호등' : '신호등(차신)';
            } else if (cleanPrefix === '보신') {
              fType = '신호등(보신)';
            } else {
              var aliasMap = {
                '도경': '도로경계석', '경계석': '도로경계석', '보조': '보조표지',
                '사설': '사설표지', '지시': '지시표지', '규제': '규제표지',
                '주의': '주의표지', '기타': '기타표지', '방음': '소음방지책',
                '중분': '중앙분리대', '볼': '볼라드', '과방': '과속방지턱',
                '차진': '차량진입', '턱': '턱낮춤', '반사경': '도로반사경',
                '승강(버스)': '버스정류장', '차량방호': '차량방호시설',
                '낙석방지': '낙석방지시설', '무단횡단방지': '무단횡단방지시설',
                '미끄럼방지': '미끄럼방지시설'
              };
              if (aliasMap[cleanPrefix]) {
                fType = aliasMap[cleanPrefix];
              } else if (FACILITY_CONFIG[cleanPrefix]) {
                fType = cleanPrefix;
              } else {
                for (var key in FACILITY_CONFIG) {
                  var cfg = FACILITY_CONFIG[key];
                  if (cfg && cfg.prefix && cfg.prefix === cleanPrefix) {
                    fType = key;
                    break;
                  }
                }
              }
            }
          }

          // 4순위: 레이어명 기반 안전 매칭 (fallback)
          if (!fType) {
            fType = detectFacilityType('', specTextObj.layer);
          }
          if (!fType) {
            fType = (idx === 0) ? (p.facilityType || '일반시설물') : '일반시설물';
          }

          var fCfg = FACILITY_CONFIG[fType] || null;
          var textIsSub = (specTextObj.isSub === true) || String(specTextObj.text || '').trim().charAt(0) === '+';
          var rawVals = specTextObj.specValues || (p.specValuesList && p.specValuesList[idx]) || deserializeSpecText(specTextObj.text, fCfg, idx > 0 || textIsSub);
          var parsedValues = normalizeFacilityValues(fType, rawVals, specTextObj.text);
          var uniquePrefix = 'pm-old-' + idx + '-' + Date.now();
          renderMultiAttributeCard(pmFormListContainer, fType, parsedValues, uniquePrefix, textIsSub ? true : undefined);
        }
      });
    }

    // 입력 동기화 리스너 바인딩
    var initialInputs = pmFormListContainer.querySelectorAll('input, select');
    initialInputs.forEach(function (el) {
      el.addEventListener('input', window.updateAllPreviewsPM);
      el.addEventListener('change', window.updateAllPreviewsPM);
    });
    window.updateAllPreviewsPM();

    // 구분선 삽입 (속성 추가 선택기 위)
    var pmAddDivider = document.createElement('div');
    pmAddDivider.style.borderTop = '1.5px solid #8E8E93';
    pmAddDivider.style.marginTop = '15px';
    dynamicFieldsContainer.appendChild(pmAddDivider);

    // 3. 편집 모달 내 [속성 추가 선택기]
    var addSelectorGroup = document.createElement('div');
    addSelectorGroup.className = 'form-group';
    addSelectorGroup.style.marginTop = '15px';
    addSelectorGroup.innerHTML = '<label>➕ 속성 추가 입력</label>';

    var addSelect = document.createElement('select');
    addSelect.id = 'pm-attribute-adder';
    // [V05] 모바일 선택창 멈춤 방지: 첫 안내 항목을 disabled로 만들지 않고, 선택 후 selectedIndex=0으로 되돌림
    var cfgNow = window.FACILITY_CONFIG || (typeof FACILITY_CONFIG !== 'undefined' ? FACILITY_CONFIG : {});
    var adderKeys = Object.keys(cfgNow).filter(function (k) { return !isPoleFacilityType(k); });
    var adderGroups = getSortedFacilityGroups(adderKeys);
    var addOptsHtml = '<option value="" selected>-- 추가할 속성 선택 --</option>';
    if (adderGroups.recent.length > 0) {
      addOptsHtml += '<optgroup label="★ 최근 / 자주 사용">';
      adderGroups.recent.forEach(function (opt) {
        addOptsHtml += '<option value="' + escapeHtml(opt) + '">' + escapeHtml(opt) + '</option>';
      });
      addOptsHtml += '</optgroup>';
    }
    addOptsHtml += '<optgroup label="📋 전체 시설물 (가나다순)">';
    adderGroups.all.forEach(function (opt) {
      addOptsHtml += '<option value="' + escapeHtml(opt) + '">' + escapeHtml(opt) + '</option>';
    });
    addOptsHtml += '</optgroup>';
    addSelect.innerHTML = addOptsHtml;
    addSelectorGroup.appendChild(addSelect);
    dynamicFieldsContainer.appendChild(addSelectorGroup);

    var resetAdder = function (sel) {
      sel.selectedIndex = 0;
      try { sel.blur(); } catch (e) { }
    };

    addSelect.addEventListener('change', function () {
      var sel = this;
      var selectedType = sel.value;
      if (!selectedType || selectedType.indexOf('--') === 0) { resetAdder(sel); return; }

      var cards = pmFormListContainer.querySelectorAll('.attr-card');
      var isDuplicate = false;
      cards.forEach(function (c) {
        if (c.getAttribute('data-type') === selectedType) isDuplicate = true;
      });

      if (isDuplicate && !confirm(selectedType + ' 속성이 이미 추가되어 있습니다. 중복해서 추가하시겠습니까?')) {
        resetAdder(sel);
        return;
      }

      var uniquePrefix = 'pm-new-' + Date.now();
      var willBeSub = cards.length > 0 || isPoleFacilityType(pmFormListContainer.getAttribute('data-base-type'));
      var cardCached = getLastSavedSpecForFacility(selectedType, willBeSub) || {};
      var newCard = renderMultiAttributeCard(pmFormListContainer, selectedType, cardCached, uniquePrefix);

      // 새 카드의 입력칸에만 미리보기 동기화 연결 (중복 연결 방지)
      if (newCard) {
        newCard.querySelectorAll('input, select').forEach(function (el) {
          el.addEventListener('input', window.updateAllPreviewsPM);
          el.addEventListener('change', window.updateAllPreviewsPM);
        });
      }

      window.updateAllPreviewsPM();
      resetAdder(sel);

      // 새로 추가된 카드가 보이도록 화면 이동
      if (newCard && newCard.scrollIntoView) {
        setTimeout(function () {
          try { newCard.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { newCard.scrollIntoView(); }
        }, 60);
      }
    });

    window.updateAllPreviewsPM();
  }

  // 신규 조사 모드인 경우:
  if (isNewSurvey) {
    if (hasSubPhotos) {
      var firstBlob = pendingFacilitySurvey.subPhotos && pendingFacilitySurvey.subPhotos[0] && pendingFacilitySurvey.subPhotos[0].blob;
      if (firstBlob) {
        if (dxfImageObjectUrl) URL.revokeObjectURL(dxfImageObjectUrl);
        dxfImageObjectUrl = URL.createObjectURL(firstBlob);
        img.src = dxfImageObjectUrl;
        img.style.display = 'block';
      }
      img.onclick = function () {
        var subs = pendingFacilitySurvey.subPhotos || [];
        if (subs.length > 0) {
          openImageViewer(subs, 0);
        }
      };
      renderPhotoModalThumbnails();
    } else {
      img.style.display = 'none';
      if (thumbContainer) thumbContainer.style.display = 'none';
    }
    modal.classList.add('active');
    return;
  }

  // 기존 사진 조회/편집 모드: DB 및 로컬 파일시스템에서 안전하게 로드
  window.localStore.getPhotoById(photoId).then(async function (record) {
    if (editingPhotoId !== photoId) return;
    if (!record) record = p;
    if (!record) return;

    var targetDrawing = (record && record.dxfFile) || dxfFileFullName;

    if (!record.subPhotos || record.subPhotos.length === 0) {
      if (p && p.subPhotos && p.subPhotos.length > 0) {
        record.subPhotos = p.subPhotos;
      } else if (record.subPhotoFiles && record.subPhotoFiles.length > 0) {
        record.subPhotos = record.subPhotoFiles.map(function (fn, sIdx) {
          return { subIndex: sIdx, fileName: fn };
        });
      } else {
        var numTextObj = (p && p.numTextId) ? texts.filter(function (t) { return t.id === p.numTextId; })[0] : null;
        var numVal = numTextObj ? numTextObj.text : '';
        var baseFile = record.fileName || (p && p.fileName) || (numVal ? generatePhotoFileName(numVal) : '');
        var baseBlob = record.blob || (p && p.blob) || (baseFile && window._photoBlobCache ? window._photoBlobCache[baseFile] : null);
        record.subPhotos = [{ subIndex: 0, fileName: baseFile, blob: baseBlob }];
      }
    }

    var fileNamesRestored = false;
    if (record.subPhotos && record.subPhotos.length > 0) {
      for (var si = 0; si < record.subPhotos.length; si++) {
        var spObj = record.subPhotos[si];
        if (spObj.blob) continue;
        if (spObj.fileName && window._photoBlobCache && window._photoBlobCache[spObj.fileName]) {
          spObj.blob = window._photoBlobCache[spObj.fileName];
          continue;
        }
        if (spObj.fileName && window.localFs && window.localFs.isSupported()) {
          try {
            var b = await window.localFs.getPhotoBlob(targetDrawing, spObj.fileName);
            if (b) {
              spObj.blob = b;
              spObj.savedToFs = true;
              spObj._savedToFs = true;
              if (si === 0) {
                record.savedToFs = true;
                record._savedToFs = true;
                if (p) {
                  p.savedToFs = true;
                  p._savedToFs = true;
                }
              }
              if (b.actualFileName && !b.wasFallbackMatch && b.actualFileName !== spObj.fileName) {
                var oldFn = spObj.fileName;
                spObj.fileName = b.actualFileName;
                fileNamesRestored = true;
                if (si === 0) {
                  record.fileName = b.actualFileName;
                  if (p) p.fileName = b.actualFileName;
                }
                if (window._photoBlobCache) {
                  window._photoBlobCache[b.actualFileName] = b;
                  window._photoBlobCache[oldFn] = b;
                }
              } else if (window._photoBlobCache) {
                window._photoBlobCache[spObj.fileName] = b;
              }
            }
          } catch (e) {
            console.warn('[showPhotoModal] 서브사진 파일 읽기 예외:', spObj.fileName, e);
          }
        }
      }
    }

    if (fileNamesRestored) {
      window.localStore.savePhoto(targetDrawing, record).catch(function () {});
      saveMetadataToLocalFs(captureMetadataSnapshot(targetDrawing));
    }

    if (!record.blob && record.subPhotos && record.subPhotos.length > 0 && record.subPhotos[0].blob) {
      record.blob = record.subPhotos[0].blob;
    }
    if (p) {
      p.subPhotos = record.subPhotos;
      if (record.blob) p.blob = record.blob;
    }

    if (editingPhotoId !== photoId) return;

    if (record.blob) {
      if (!isSamePhoto || !img.src) {
        if (dxfImageObjectUrl) URL.revokeObjectURL(dxfImageObjectUrl);
        dxfImageObjectUrl = URL.createObjectURL(record.blob);
        img.src = dxfImageObjectUrl;
      }
      img.style.display = 'block';
      if (noFileEl) noFileEl.style.display = 'none';
    } else {
      if (!img.src) {
        img.style.display = 'none';
        if (noFileEl) {
          noFileEl.textContent = '사진 파일을 불러오는 중이거나 찾을 수 없습니다.';
          noFileEl.style.display = 'block';
        }
      }
    }

    img.onclick = function () {
      var allItems = (p && p.subPhotos) ? p.subPhotos : (record.subPhotos || []);
      if (allItems.length > 0) {
        openImageViewer(allItems, 0);
      } else if (record.blob) {
        openImageViewer([{ blob: record.blob, fileName: record.fileName }], 0);
      }
    };

    renderPhotoModalThumbnails();
  }).catch(function (err) {
    console.warn('사진 모달 이미지 비동기 로딩 실패:', err);
  });

  modal.classList.add('active');
}

function showDxfImageModal(ref) {
  editingPhotoId = null;
  editingDxfImageRef = ref;
  var modal = getEl('photo-modal');
  var img = getEl('photo-modal-img');
  var memo = getEl('photo-modal-memo');
  var titleEl = document.getElementById('photo-modal-title');
  var actionsEl = document.getElementById('photo-modal-actions');
  var noFileEl = document.getElementById('photo-modal-no-file');
  if (!modal || !img) return;
  if (titleEl) titleEl.textContent = '참조 이미지';
  if (actionsEl) actionsEl.style.display = 'none';
  var addBtn = getEl('photo-modal-add-btn');
  if (addBtn) addBtn.style.display = 'none';
  var thumbContainer = getEl('photo-modal-thumbnails');
  if (thumbContainer) thumbContainer.innerHTML = '';
  img.onclick = null;
  memo.style.display = 'none';
  if (ref.file) {
    if (dxfImageObjectUrl) URL.revokeObjectURL(dxfImageObjectUrl);
    dxfImageObjectUrl = URL.createObjectURL(ref.file);
    img.src = dxfImageObjectUrl;
    img.style.display = 'block';
    if (noFileEl) noFileEl.style.display = 'none';
  } else {
    if (dxfImageObjectUrl) { URL.revokeObjectURL(dxfImageObjectUrl); dxfImageObjectUrl = null; }
    img.src = '';
    img.style.display = 'none';
    if (noFileEl) {
      noFileEl.textContent = '이미지 파일을 찾을 수 없습니다. DXF와 같은 폴더를 선택하세요.';
      noFileEl.style.display = 'block';
    }
  }
  modal.classList.add('active');
}

function rollbackPendingPhoto() {
  if (isNewPhotoPending) {
    pendingFacilitySurvey = null;
    isNewPhotoPending = false;
    showToast('사진 등록이 취소되었습니다.');
  }
}

function hidePhotoModal() {
  clearDomCache();
  if (isNewPhotoPending) {
    pendingFacilitySurvey = null;
    isNewPhotoPending = false;
    showToast('사진 등록이 취소되었습니다.');
  }
  var closingPhoto = editingPhotoId
    ? (photos || []).filter(function (x) { return x && String(x.id) === String(editingPhotoId); })[0]
    : null;
  var modal = getEl('photo-modal');
  var img = getEl('photo-modal-img');
  if (modal) modal.classList.remove('active');
  if (img) { img.src = ''; img.onclick = null; }
  editingPhotoId = null;
  editingDxfImageRef = null;
  isAddingSubPhoto = false;
  pendingFacilitySurvey = null;
  // 기존 디스크 저장 완료 사진은 모달 닫을 때 RAM Blob 즉시 해제 (미저장 사진은 보호)
  if (closingPhoto && (closingPhoto.savedToFs === true || closingPhoto._savedToFs === true)) {
    cleanPhotoMemory(closingPhoto);
  }
  // 사진 메모리 캐시 제로화 (모달 닫힐 때 100% 가비지 컬렉션 유도)
  if (window._photoBlobCache) {
    window._photoBlobCache = {};
  }
  // subPhoto object URL 정리
  subPhotoObjectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
  subPhotoObjectUrls = [];
  var addBtn = getEl('photo-modal-add-btn');
  if (addBtn) addBtn.style.display = 'none';
  var thumbContainer = getEl('photo-modal-thumbnails');
  if (thumbContainer) thumbContainer.innerHTML = '';
  if (dxfImageObjectUrl) {
    URL.revokeObjectURL(dxfImageObjectUrl);
    dxfImageObjectUrl = null;
  }
}

function bindPhotoModal() {
  var modal = getEl('photo-modal');
  var closeBtn = document.getElementById('photo-modal-close');
  var saveBtn = document.getElementById('photo-modal-save');
  var delBtn = document.getElementById('photo-modal-delete');
  var memoInput = getEl('photo-modal-memo');
  var memoBtn = document.getElementById('photo-modal-memo-btn');
  var addBtn = getEl('photo-modal-add-btn');

  if (memoBtn && memoInput) {
    memoBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var suggestions = getPhotoMemoSuggestions();
      openSuggestionPickerModal('photo-modal-memo', '사진메모', suggestions, 'common_photo_memo', function (chosenVal) {
        if (typeof window.updateAllPreviewsPM === 'function') window.updateAllPreviewsPM();
      });
    });
  }

  if (memoInput) {
    memoInput.addEventListener('input', function () {
      if (typeof window.updateAllPreviewsPM === 'function') window.updateAllPreviewsPM();
    });
  }

  if (addBtn) {
    addBtn.addEventListener('click', function () {
      var isNewSurvey = (pendingFacilitySurvey && pendingFacilitySurvey.isNew);
      if (!editingPhotoId && !isNewSurvey) return;
      isAddingSubPhoto = true;
      triggerCameraCapture();
    });
  }

  if (closeBtn) closeBtn.addEventListener('click', hidePhotoModal);
  var isSavingPhotoModal = false;
  var releaseSaveBtn = function () {
    isSavingPhotoModal = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = '저장';
    }
  };
  if (saveBtn) {
    // [V05] 키보드가 열려 있을 때 첫 터치가 포커스 해제로 씹히는 현상 방지
    saveBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    saveBtn.addEventListener('click', async function () {
    if (isSavingPhotoModal) return;
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      try { document.activeElement.blur(); } catch (e) {}
    }
    if (!window.localStore || !dxfFileFullName) return;
    var isNewSurvey = (pendingFacilitySurvey && pendingFacilitySurvey.isNew);
    if (!isNewSurvey && !editingPhotoId) return;
    var p = isNewSurvey ? null : photos.filter(function (x) { return x.id === editingPhotoId; })[0];
    if (!isNewSurvey && !p) return;

    isSavingPhotoModal = true;
    saveBtn.disabled = true;
    saveBtn.textContent = '저장 중...';

    try {
    var memoVal = memoInput ? memoInput.value.trim() : '';
    var cleanMemo = (memoVal === '--' || memoVal === '선택' || memoVal === '') ? '' : memoVal;
    if (cleanMemo && !isAutoGeneratedMemo(cleanMemo)) {
      saveFieldCustomSuggestion('common_photo_memo', cleanMemo);
    }

    var newNum = '';
    var pmNumInput = document.getElementById('pm-form-num');
    if (pmNumInput) {
      newNum = pmNumInput.value.trim();
    }
    if (!newNum) {
      newNum = getNextPhotoNumber();
    }

    // 중복 및 누락 감지 경고 로직 적용
    if (!validatePhotoNumber(newNum, isNewSurvey ? null : editingPhotoId)) {
      return;
    }

    // 1. 모달창 내에 렌더링된 모든 속성 카드들 수집 및 직렬화
    var container = document.getElementById('pm-dynamic-form-list');
    var attributeDataList = [];
    var serializeSuccess = true;

    if (container) {
      var cards = container.querySelectorAll('.attr-card');
      cards.forEach(function (card) {
        // [V05] 카드별 부시설물 여부(data-is-sub)를 그대로 사용 (순서가 밀려도 +가 바뀌지 않음)
        var sr = serializePmAttrCard(card, container);
        if (!sr || !sr.type || sr.type === '일반시설물' || sr.type === '일반사진') return;
        var type = sr.type;
        var config = sr.config || { title: type, layer: type + '_T', color: 7, prefix: type, fields: [] };
        var result = sr.result;
        if (!result) {
          serializeSuccess = false;
          return;
        }

        attributeDataList.push({
          type: type,
          layer: result.layer,
          color: (config.color !== undefined && config.color !== null) ? Number(config.color) : 7,
          specText: result.specText,
          values: result.values,
          isSub: sr.isSub
        });
        recordRecentFacility(type);

        if (result.values) {
          for (var fId in result.values) {
            saveFieldCustomSuggestion((config.title || config.layer) + '_' + fId, result.values[fId]);
          }
        }
      });
    }

    if (!serializeSuccess) {
      alert('일부 제원 양식의 입력값을 확인해 주세요.');
      return;
    }

    // 압축이 아직 진행 중인 신규/추가 사진이 있으면 압축 완료 후 저장(5~10MB 원본 저장 방지)
    if (pendingFacilitySurvey) {
      var pendingCompressList = [];
      if (Array.isArray(pendingFacilitySurvey.subPhotos)) {
        pendingFacilitySurvey.subPhotos.forEach(function (sp) {
          if (sp && sp._compressPromise) pendingCompressList.push(sp._compressPromise);
        });
      }
      if (Array.isArray(pendingFacilitySurvey.newSubPhotos)) {
        pendingFacilitySurvey.newSubPhotos.forEach(function (sp) {
          if (sp && sp._compressPromise) pendingCompressList.push(sp._compressPromise);
        });
      }
      if (pendingCompressList.length > 0) {
        try { await Promise.all(pendingCompressList); } catch (e) {}
      }
    }

    // [V05] 사진의 대표 시설물 종류와 부시설물 목록 결정
    //  - 전력주·통신주: 대표 종류는 기둥 그대로, 모든 카드는 부시설물
    //  - 주시설물 카드가 있으면: 첫 카드가 대표, 나머지가 부시설물
    var pmBaseType = container ? (container.getAttribute('data-base-type') || '') : '';
    var resolvedFacilityType, resolvedAdditionalTypes;
    if (isPoleFacilityType(pmBaseType)) {
      resolvedFacilityType = pmBaseType;
      resolvedAdditionalTypes = attributeDataList.map(function (a) { return a.type; });
    } else if (attributeDataList[0] && !attributeDataList[0].isSub) {
      resolvedFacilityType = attributeDataList[0].type;
      resolvedAdditionalTypes = attributeDataList.slice(1).map(function (a) { return a.type; });
    } else {
      resolvedFacilityType = (pmBaseType && pmBaseType !== '일반시설물') ? pmBaseType : '일반사진';
      resolvedAdditionalTypes = attributeDataList.map(function (a) { return a.type; });
    }

    safeSetStorage('dmap:lastPhotoNumber', newNum);

    var targetDxfFile = dxfFileFullName;

    // ==========================================
    // BRANCH A: 신규 시설물 조사 원클릭 세트 저장
    // ==========================================
    if (isNewSurvey) {
      var facilityId = 'photo-' + Date.now();
      var numTextId = 'text-num-' + Date.now();
      var surveyX = pendingFacilitySurvey.x;
      var surveyY = pendingFacilitySurvey.y;

      var subPhotoObjects = (pendingFacilitySurvey.subPhotos || []).map(function (sp, idx) {
        var fn = generatePhotoFileName(newNum, idx);
        return {
          subIndex: idx,
          fileName: fn,
          blob: sp.blob,
          savedToFs: false,
          _savedToFs: false
        };
      });

      var isTextOnlyMode = (subPhotoObjects.length === 0);

      // 1) 글자만 등록 모드인 경우: 사진 파일 없이 제원 텍스트와 빨간색 마커 생성
      if (isTextOnlyMode) {
        var specTextIdsOnly = [];
        var primarySpecTextIdOnly = null;
        attributeDataList.forEach(function (attr, index) {
          var specTextId = 'text-spec-' + index + '-' + Date.now();
          specTextIdsOnly.push(specTextId);
          if (index === 0) primarySpecTextIdOnly = specTextId;
          var specTextObj = {
            id: specTextId,
            x: surveyX,
            y: surveyY,
            text: attr.specText,
            fontSize: 12,
            layer: attr.layer || '일반_T',
            color: attr.color !== undefined ? attr.color : 7,
            specValues: attr.values,
            facilityType: attr.type,
            isSub: attr.isSub === true
          };
          texts.push(specTextObj);
          recordSavedSpecForFacility(attr.type, attr.values, attr.isSub === true);
        });

        var primType = resolvedFacilityType || pendingFacilityType || '일반시설물';

        // ★ 빨간색 시설물 마커 생성을 위한 포토 객체 생성 (지도에 빨간 점 마커 표시 및 터치 시 수정/이동 지원)
        var newTextFacility = {
          id: facilityId,
          x: surveyX,
          y: surveyY,
          width: 1,
          height: 1,
          blob: null,
          memo: cleanMemo || (primType + ' (글자등록)'),
          fileName: '',
          subPhotos: [],
          photoNumber: '',
          numTextId: null,
          specTextId: primarySpecTextIdOnly,
          specTextIds: specTextIdsOnly,
          facilityType: primType,
          additionalTypes: resolvedAdditionalTypes,
          isTextOnly: true,
          targetGroupKey: pendingFacilitySurvey.targetGroupKey || null,
          uploaded: true
        };
        photos.push(newTextFacility);
        registerPhotoSurveyGroup(newTextFacility);
        syncGlobalCollections();

        var metaSnapOnly = captureMetadataSnapshot(targetDxfFile);

        // [V05] 저장 버튼 누르자마자 마커·제원 즉시 표시 (저장은 백그라운드 처리)
        syncPhotoMarker(newTextFacility);
        drawTextMarkers();
        isNewPhotoPending = false;
        pendingFacilitySurvey = null;
        hidePhotoModal();
        schedulePostModalMapRefresh();
        showToast('도면 제원 등록 및 완료 마커 생성이 완료되었습니다.');

        saveMetadataToLocalFs(metaSnapOnly);
        beginPendingSave();
        Promise.all([
          window.localStore.savePhoto(targetDxfFile, newTextFacility),
          window.localStore.saveProject(targetDxfFile, { texts: metaSnapOnly.texts, lastModified: new Date().toISOString() })
        ]).catch(function (err) {
          console.error('도면 텍스트 저장 실패:', err);
          showToast('⚠️ 저장소 기록 오류: ' + (err && err.message ? err.message : '다시 확인해 주세요.'));
        }).finally(function () {
          endPendingSave();
        });
        return;
      }

      var mainFileName = subPhotoObjects[0].fileName;

      // 1) 사진번호 텍스트 (정확한 위치 surveyX, surveyY)
      var numTextObj = {
        id: numTextId,
        x: surveyX,
        y: surveyY,
        text: newNum,
        fontSize: 12,
        layer: '사진번호',
        color: 7
      };
      texts.push(numTextObj);

      // 2) 제원 텍스트 마커들 (정확한 동일 위치 surveyX, surveyY)
      var newSpecTextIds = [];
      var primarySpecTextId = null;
      attributeDataList.forEach(function (attr, index) {
        var specTextId = 'text-spec-' + index + '-' + Date.now();
        newSpecTextIds.push(specTextId);
        if (index === 0) primarySpecTextId = specTextId;

        var specTextObj = {
          id: specTextId,
          x: surveyX,
          y: surveyY,
          text: attr.specText,
          fontSize: 12,
          layer: attr.layer || '일반_T',
          color: attr.color !== undefined ? attr.color : 7,
          specValues: attr.values,
          facilityType: attr.type,
          isSub: attr.isSub === true
        };
        texts.push(specTextObj);
        recordSavedSpecForFacility(attr.type, attr.values, attr.isSub === true);
      });

      var additionalTypes = resolvedAdditionalTypes;

      // 3) 사진 객체 생성 (정확한 동일 위치 surveyX, surveyY)
      var newPhoto = {
        id: facilityId,
        x: surveyX,
        y: surveyY,
        width: 1,
        height: 1,
        blob: subPhotoObjects[0].blob,
        memo: cleanMemo,
        fileName: mainFileName,
        createdAt: new Date().toISOString(),
        photoNumber: newNum,
        numTextId: numTextId,
        specTextId: primarySpecTextId,
        specTextIds: newSpecTextIds,
        specValuesList: attributeDataList.map(function (a) { return a.values; }),
        facilityType: resolvedFacilityType,
        additionalTypes: additionalTypes,
        targetGroupKey: pendingFacilitySurvey.targetGroupKey || null,
        subPhotos: subPhotoObjects,
        subPhotoFiles: subPhotoObjects.map(function (sp) { return sp.fileName; }),
        savedToFs: false,
        _savedToFs: false,
        _pendingSave: true
      };
      photos.push(newPhoto);
      registerPhotoSurveyGroup(newPhoto);
      syncGlobalCollections();

      var metaSnapNew = captureMetadataSnapshot(targetDxfFile);

      // [V05] 저장 즉시 지도에 완료 마커·번호·제원을 먼저 표시하고 모달을 닫음
      syncPhotoMarker(newPhoto);
      drawTextMarkers();
      isNewPhotoPending = false;
      pendingFacilitySurvey = null;
      hidePhotoModal();
      schedulePostModalMapRefresh();
      showToast('시설물 및 사진 저장이 완료되었습니다.');

      // 4) 로컬 파일시스템 및 IndexedDB 백그라운드 기록 (항목별 savedToFs 정확 추적)
      beginPendingSave();
      var fsAllSuccess = false;
      var fsPromise = Promise.resolve();
      if (window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir()) {
        fsAllSuccess = true;
        var saveChain = Promise.resolve();
        subPhotoObjects.forEach(function (sp) {
          if (sp.blob && sp.fileName) {
            saveChain = saveChain.then(function () {
              return window.localFs.savePhotoFile(targetDxfFile, sp.fileName, sp.blob).then(function (ok) {
                var itemOk = (ok === true);
                sp._savedToFs = itemOk;
                sp.savedToFs = itemOk;
                if (!itemOk) fsAllSuccess = false;
              }).catch(function (fsItemErr) {
                sp._savedToFs = false;
                sp.savedToFs = false;
                fsAllSuccess = false;
                console.warn('[localFs] 신규 사진 파일시스템 저장 실패:', sp.fileName, fsItemErr);
              });
            });
          } else {
            sp._savedToFs = false;
            sp.savedToFs = false;
          }
        });
        fsPromise = saveChain;
      }

      fsPromise.finally(function () {
        var mainSavedOk = !!(subPhotoObjects[0] && subPhotoObjects[0]._savedToFs === true);
        newPhoto._savedToFs = mainSavedOk;
        newPhoto.savedToFs = mainSavedOk;
        saveMetadataToLocalFs(metaSnapNew);

        var photoSavedToIdb = false;
        var savePhotoP = window.localStore.savePhoto(targetDxfFile, newPhoto).then(function () {
          photoSavedToIdb = true;
        });
        var saveProjectP = window.localStore.saveProject(targetDxfFile, {
          texts: metaSnapNew.texts,
          lastModified: new Date().toISOString()
        });

        Promise.all([savePhotoP, saveProjectP]).then(function () {
          if (!fsAllSuccess && window.localFs && window.localFs.isSupported()) {
            showToast('⚠️ 폴더 기록 실패로 내부저장소에 안전 백업되었습니다. 상단 폴더를 확인해주세요.');
            updateFileNameDisplay();
          }
        }).catch(function (err) {
          console.error('신규 사진 저장 실패:', err);
          showToast('⚠️ 저장소에 기록하는 도중 오류가 발생했습니다.');
        }).finally(function () {
          delete newPhoto._pendingSave;
          if (photoSavedToIdb || fsAllSuccess) {
            cleanPhotoMemory(newPhoto);
          }
          endPendingSave();
        });
      });
      return;
    }

    // ==========================================
    // BRANCH B: 기존 시설물 수정 및 추가 사진 첨부
    // ==========================================
    p.memo = cleanMemo;

    // 1) 기존 제원 텍스트 마커 정리
    var oldTextIds = p.specTextIds || [];
    if (oldTextIds.length === 0 && p.specTextId) {
      oldTextIds = [p.specTextId];
    }
    texts = texts.filter(function (t) {
      return oldTextIds.indexOf(t.id) === -1;
    });
    syncGlobalCollections();

    // 2) 새로 추가된 서브사진 여부 먼저 파악 (글자만 등록 -> 사진추가 승격 감지용)
    var newlyAddedSubs = (pendingFacilitySurvey && pendingFacilitySurvey.newSubPhotos) ? pendingFacilitySurvey.newSubPhotos : [];
    var hasAnyPhotoFile = !!((p.subPhotos && p.subPhotos.length > 0) || p.fileName || newlyAddedSubs.length > 0);

    // 3) 사진번호 동기화 및 자동 복구 (번호 변경 시 파일명 변경 작업 큐 수집)
    var renameTasks = [];
    if (newNum) {
      if (!p.isTextOnly || p.numTextId || hasAnyPhotoFile) {
        p.photoNumber = newNum;
        var numObj = p.numTextId ? texts.filter(function (x) { return x.id === p.numTextId; })[0] : null;
        if (numObj) {
          var oldNum = String(numObj.text || '').trim();
          numObj.text = newNum;

          if (oldNum && oldNum !== newNum) {
            if (p.subPhotos && p.subPhotos.length > 0) {
              var fsRenameEnabled = !!(window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir());
              p.subPhotos.forEach(function (sp, idx) {
                var oldFile = sp.fileName;
                var newFile = generatePhotoFileName(newNum, idx);
                if (fsRenameEnabled && oldFile) {
                  renameTasks.push({ sp: sp, idx: idx, oldFile: oldFile, newFile: newFile });
                } else {
                  sp.fileName = newFile;
                  if (idx === 0) p.fileName = newFile;
                  if (window._photoBlobCache && oldFile && window._photoBlobCache[oldFile]) {
                    window._photoBlobCache[newFile] = window._photoBlobCache[oldFile];
                  }
                }
              });
            }
          }
        } else {
          // 라벨이 유실되었거나 글자만 등록에서 사진을 새로 추가한 경우 파란색 번호 라벨 자동 재생성
          var recreatedNumId = p.numTextId || ('text-num-' + Date.now());
          p.numTextId = recreatedNumId;
          texts.push({
            id: recreatedNumId,
            x: p.x,
            y: p.y,
            text: newNum,
            fontSize: 12,
            layer: '사진번호',
            color: 7
          });
        }
      }
    }

    // 4) 새로 추가된 서브사진이 있다면 디스크에 저장 및 레코드에 첨부
    var newSavedItems = [];
    if (newlyAddedSubs.length > 0) {
      if (!p.subPhotos) p.subPhotos = [];
      var baseIndex = p.subPhotos.length;

      newlyAddedSubs.forEach(function (nsp, nIdx) {
        var realIdx = baseIndex + nIdx;
        var newFn = generatePhotoFileName(newNum, realIdx);
        var subObj = {
          subIndex: realIdx,
          fileName: newFn,
          blob: nsp.blob,
          savedToFs: false,
          _savedToFs: false,
          _pendingSave: true
        };
        p.subPhotos.push(subObj);
        newSavedItems.push(subObj);
        if (realIdx === 0 && !p.fileName) p.fileName = newFn;
        if (realIdx === 0 && !p.blob) p.blob = nsp.blob;
        if (window._photoBlobCache) window._photoBlobCache[newFn] = nsp.blob;
      });
      if (p.isTextOnly) p.isTextOnly = false;
    }

    // 5) 신규 제원 텍스트 마커 생성 (정확히 동일한 p.x, p.y 위치)
    var updatedSpecTextIds = [];
    var updatedPrimarySpecTextId = null;

    attributeDataList.forEach(function (attr, index) {
      var specTextId = 'text-spec-' + index + '-' + Date.now();
      updatedSpecTextIds.push(specTextId);
      if (index === 0) updatedPrimarySpecTextId = specTextId;

      var specTextObj = {
        id: specTextId,
        x: p.x,
        y: p.y,
        text: attr.specText,
        fontSize: 12,
        layer: attr.layer || '일반_T',
        color: attr.color !== undefined ? attr.color : 7,
        specValues: attr.values,
        facilityType: attr.type,
        isSub: attr.isSub === true
      };
      texts.push(specTextObj);
      recordSavedSpecForFacility(attr.type, attr.values, attr.isSub === true);
    });

    p.specTextId = updatedPrimarySpecTextId;
    p.specTextIds = updatedSpecTextIds;
    p.specValuesList = attributeDataList.map(function (a) { return a.values; });
    p.facilityType = resolvedFacilityType;
    p.additionalTypes = resolvedAdditionalTypes;
    if (p.subPhotos) {
      p.subPhotoFiles = p.subPhotos.map(function (sp) { return sp.fileName; });
    }
    syncGlobalCollections();

    var metaSnapEdit = captureMetadataSnapshot(targetDxfFile);

    // [V05] 수정 즉시 화면 마커와 제원 텍스트를 먼저 반영하고 모달 닫기
    p._pendingSave = true;
    syncPhotoMarker(p);
    drawTextMarkers();
    isNewPhotoPending = false;
    pendingFacilitySurvey = null;
    hidePhotoModal();
    schedulePostModalMapRefresh();
    showToast('제원 수정을 완료했습니다.');

    beginPendingSave();
    var subAllOk = true;
    var renameAnyFailed = false;
    var fsEditChain = Promise.resolve();

    // 6-1) 사진번호 변경에 따른 파일명 변경 (실제 성공 여부를 검증한 뒤에만 메타데이터 반영)
    if (renameTasks.length > 0 && window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir()) {
      renameTasks.forEach(function (task) {
        fsEditChain = fsEditChain.then(function () {
          return window.localFs.renamePhotoFile(targetDxfFile, task.oldFile, task.newFile).then(function (ok) {
            if (ok === true) {
              task.sp.fileName = task.newFile;
              if (task.idx === 0) p.fileName = task.newFile;
              if (window._photoBlobCache && window._photoBlobCache[task.oldFile]) {
                window._photoBlobCache[task.newFile] = window._photoBlobCache[task.oldFile];
              }
            } else {
              renameAnyFailed = true;
              console.warn('[photo-modal-save] 사진 파일명 변경 실패(기존 파일명 유지):', task.oldFile, '->', task.newFile);
            }
          }).catch(function (err) {
            renameAnyFailed = true;
            console.warn('[photo-modal-save] 사진 파일명 변경 예외(기존 파일명 유지):', err);
          });
        });
      });
    }

    // 6-2) 새로 추가된 서브사진 디스크 저장 (항목별 savedToFs 정확 추적)
    if (newSavedItems.length > 0) {
      if (window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir()) {
        newSavedItems.forEach(function (item) {
          fsEditChain = fsEditChain.then(function () {
            if (!item.blob || !item.fileName) {
              item._savedToFs = false;
              item.savedToFs = false;
              subAllOk = false;
              return;
            }
            return window.localFs.savePhotoFile(targetDxfFile, item.fileName, item.blob).then(function (ok) {
              var itemOk = (ok === true);
              item._savedToFs = itemOk;
              item.savedToFs = itemOk;
              if (item.subIndex === 0) {
                p._savedToFs = itemOk;
                p.savedToFs = itemOk;
              }
              if (!itemOk) subAllOk = false;
            }).catch(function (fsErr) {
              item._savedToFs = false;
              item.savedToFs = false;
              if (item.subIndex === 0) {
                p._savedToFs = false;
                p.savedToFs = false;
              }
              subAllOk = false;
              console.warn('[localFs] 추가 서브사진 저장 실패:', fsErr);
            });
          });
        });
      } else {
        subAllOk = false;
        newSavedItems.forEach(function (item) {
          item._savedToFs = false;
          item.savedToFs = false;
        });
      }
    }

    fsEditChain.finally(function () {
      if (p.subPhotos) {
        p.subPhotoFiles = p.subPhotos.map(function (sp) { return sp.fileName; });
      }
      // 리네임 결과를 미리 캡처된 스냅샷의 해당 사진 항목에만 동기화 (다른 도면 전환 영향 차단)
      if (renameTasks.length > 0 && metaSnapEdit && Array.isArray(metaSnapEdit.photos)) {
        for (var mi = 0; mi < metaSnapEdit.photos.length; mi++) {
          if (metaSnapEdit.photos[mi] && String(metaSnapEdit.photos[mi].id) === String(p.id)) {
            metaSnapEdit.photos[mi].fileName = p.fileName || '';
            metaSnapEdit.photos[mi].subPhotos = Array.isArray(p.subPhotos) ? p.subPhotos.map(function (s, sIdx) {
              return { subIndex: s.subIndex !== undefined ? s.subIndex : sIdx, fileName: s.fileName || '' };
            }) : null;
            break;
          }
        }
      }
      saveMetadataToLocalFs(metaSnapEdit);

      var photoSavedToIdb = false;
      var savePhotoP = window.localStore.savePhoto(targetDxfFile, p).then(function () {
        photoSavedToIdb = true;
      });
      var saveProjectP = window.localStore.saveProject(targetDxfFile, {
        texts: metaSnapEdit.texts,
        lastModified: new Date().toISOString()
      });

      Promise.all([savePhotoP, saveProjectP]).then(function () {
        if (renameAnyFailed) {
          showToast('⚠️ 일부 사진 파일명 변경에 실패하여 기존 파일명을 유지했습니다.');
        } else if (newSavedItems.length > 0 && !subAllOk && window.localFs && window.localFs.isSupported()) {
          showToast('⚠️ 폴더 기록 실패로 내부저장소에 안전 백업되었습니다. 상단 폴더를 확인해주세요.');
          updateFileNameDisplay();
        }
      }).catch(function (err) {
        console.error('수정 저장 실패:', err);
        showToast('⚠️ 저장소에 기록하는 도중 오류가 발생했습니다.');
      }).finally(function () {
        delete p._pendingSave;
        newSavedItems.forEach(function (item) { delete item._pendingSave; });
        if (photoSavedToIdb || (newSavedItems.length > 0 && subAllOk) || (newSavedItems.length === 0 && p.savedToFs === true)) {
          cleanPhotoMemory(p);
        }
        endPendingSave();
      });
    });
    } catch (saveUnexpectedErr) {
      console.error('[photo-modal-save] 예기치 못한 오류:', saveUnexpectedErr);
      showToast('⚠️ 저장 처리 중 오류가 발생했습니다.');
    } finally {
      releaseSaveBtn();
    }
  });
  }

  if (delBtn) {
    // [V05] 키보드 닫힘 첫 탭 씹힘 방지 + 비동기 콜백 전에 targetPhotoId·p 안전 보관
    delBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    delBtn.addEventListener('click', function () {
    var isNewSurvey = (pendingFacilitySurvey && pendingFacilitySurvey.isNew);
    if (isNewSurvey) {
      hidePhotoModal();
      return;
    }
    if (!editingPhotoId || !window.localStore || !dxfFileFullName) return;
    if (!confirm('이 사진을 삭제할까요?')) return;
    var targetPhotoId = editingPhotoId;
    var targetDxfFile = dxfFileFullName;
    var p = photos.filter(function (x) { return String(x.id) === String(targetPhotoId); })[0];

    // 1) 메모리 목록·텍스트 정리 및 즉시 조사완료 해제(CAD 객체 본래 색상 즉시 복구)
    photos = photos.filter(function (x) { return String(x.id) !== String(targetPhotoId); });
    if (p) {
      var idsToRemove = [p.numTextId];
      var textIds = p.specTextIds || [];
      if (textIds.length === 0 && p.specTextId) {
        textIds = [p.specTextId];
      }
      textIds.forEach(function (tid) {
        if (tid) idsToRemove.push(tid);
      });

      texts = texts.filter(function (x) {
        return idsToRemove.indexOf(x.id) === -1;
      });
    }
    syncGlobalCollections();
    if (p) {
      unregisterPhotoSurveyGroup(p);
    }
    removePhotoMarker(targetPhotoId);
    drawTextMarkers();
    hidePhotoModal();
    schedulePostModalMapRefresh();
    showToast(p && p.isTextOnly ? '시설물 제원 데이터를 삭제했습니다.' : '사진과 제원 데이터를 삭제했습니다.');

    var metaSnapDel = captureMetadataSnapshot(targetDxfFile);

    // 2) IndexedDB 및 로컬 파일시스템 백그라운드 삭제 (중복 파일명 Set 제거 후 1회씩 안전 삭제)
    if (window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir()) {
      var filesToDeleteSet = new Set();
      if (p && p.fileName) filesToDeleteSet.add(p.fileName);
      if (p && Array.isArray(p.subPhotos)) {
        p.subPhotos.forEach(function (sp) {
          if (sp && sp.fileName) filesToDeleteSet.add(sp.fileName);
        });
      }
      var uniqueDeleteFiles = Array.from(filesToDeleteSet);
      if (uniqueDeleteFiles.length > 0) {
        beginPendingSave();
        Promise.all(uniqueDeleteFiles.map(function (fn) {
          return window.localFs.deletePhotoFile(targetDxfFile, fn).catch(function () { return false; });
        })).finally(function () {
          endPendingSave();
        });
      }
      saveMetadataToLocalFs(metaSnapDel);
    }
    beginPendingSave();
    window.localStore.deletePhoto(targetPhotoId).then(function () {
      return window.localStore.saveProject(targetDxfFile, { texts: metaSnapDel.texts, lastModified: new Date().toISOString() });
    }).catch(function (err) {
      console.error('삭제 실패:', err);
      showToast('⚠️ 데이터 삭제 저장 중 오류가 발생했습니다.');
    }).finally(function () {
      endPendingSave();
    });
  });
  }
}

function showTextModal(textId) {
  editingTextId = textId;
  var modal = getEl('text-modal');
  var title = document.getElementById('text-modal-title');
  var input = document.getElementById('text-modal-input');
  var delBtn = document.getElementById('text-modal-delete');
  if (!modal || !input) return;
  if (textId) {
    var t = texts.filter(function (x) { return x.id === textId; })[0];
    if (t) {
      input.value = t.text || '';
      if (delBtn) delBtn.style.display = 'block';
    }
  } else {
    input.value = '';
    if (delBtn) delBtn.style.display = 'none';
  }
  title.textContent = textId ? '텍스트 편집' : '텍스트 입력';
  modal.classList.add('active');
}

function hideTextModal() {
  getEl('text-modal').classList.remove('active');
  editingTextId = null;
}

function bindTextModal() {
  var modal = getEl('text-modal');
  var closeBtn = document.getElementById('text-modal-close');
  var saveBtn = document.getElementById('text-modal-save');
  var delBtn = document.getElementById('text-modal-delete');
  var input = document.getElementById('text-modal-input');
  if (closeBtn) closeBtn.addEventListener('click', hideTextModal);
  if (saveBtn) {
    // [V05] 키보드 닫힘에 의한 첫 터치 씹힘 방지 + 즉시 화면 반영
    saveBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    saveBtn.addEventListener('click', function () {
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        try { document.activeElement.blur(); } catch (e) {}
      }
      var str = (input && input.value) || '';
      var targetDxfFile = dxfFileFullName;
      if (editingTextId) {
        var tid = editingTextId;
        var t = texts.filter(function (x) { return x.id === tid; })[0];
        if (t) {
          t.text = str;
          if (t.layer === '사진번호') {
            photos.forEach(function (ph) {
              if (ph && ph.numTextId === tid) {
                ph.photoNumber = str.trim();
                if (window.localStore && window.localStore.savePhoto) {
                  window.localStore.savePhoto(targetDxfFile, ph).catch(function () {});
                }
              }
            });
          }
          drawTextMarkers();
          hideTextModal();
          schedulePostModalMapRefresh();
          showToast('텍스트가 수정되었습니다.');

          var metaSnapT = captureMetadataSnapshot(targetDxfFile);
          saveMetadataToLocalFs(metaSnapT);
          beginPendingSave();
          window.localStore.saveProject(targetDxfFile, { texts: metaSnapT.texts, lastModified: new Date().toISOString() }).catch(function (err) {
            console.error('텍스트 저장 실패:', err);
            showToast('⚠️ 텍스트 저장 중 오류가 발생했습니다.');
          }).finally(function () {
            endPendingSave();
          });
        }
      } else if (pendingAddPosition && window.localStore) {
        addTextAtPosition(pendingAddPosition, str);
        hideTextModal();
        schedulePostModalMapRefresh();
      }
    });
  }
  if (delBtn) delBtn.addEventListener('click', function () {
    if (!editingTextId || !window.localStore || !dxfFileFullName) return;
    var targetTextId = editingTextId;
    var targetText = texts.filter(function (x) { return x.id === targetTextId; })[0];
    var ownerPhoto = photos.filter(function (ph) { return ph && ph.numTextId === targetTextId; })[0];
    if (ownerPhoto && targetText && targetText.layer === '사진번호') {
      if (!confirm('지도에서 사진번호 라벨만 지우시겠습니까?\n(모달창 안의 사진번호 기록은 유지됩니다.)')) return;
      if (!ownerPhoto.photoNumber && targetText.text) {
        ownerPhoto.photoNumber = String(targetText.text).trim();
        window.localStore.savePhoto(dxfFileFullName, ownerPhoto).catch(function () {});
      }
    } else {
      if (!confirm('이 텍스트를 삭제할까요?')) return;
    }
    texts = texts.filter(function (x) { return x.id !== targetTextId; });
    syncGlobalCollections();
    drawTextMarkers();
    hideTextModal();
    schedulePostModalMapRefresh();
    showToast('텍스트가 삭제되었습니다.');

    var targetDxfForTextDel = dxfFileFullName;
    var metaSnapTDel = captureMetadataSnapshot(targetDxfForTextDel);
    saveMetadataToLocalFs(metaSnapTDel);
    beginPendingSave();
    window.localStore.saveProject(targetDxfForTextDel, { texts: metaSnapTDel.texts, lastModified: new Date().toISOString() }).catch(function (err) {
      console.error('텍스트 삭제 후 저장 실패:', err);
      showToast('⚠️ 텍스트 삭제 저장 중 오류가 발생했습니다.');
    }).finally(function () {
      endPendingSave();
    });
  });
}

// DxfParser 전역 (dxf-parser.min.js가 DxfParser를 붙이지 않을 수 있음)
if (typeof DxfParser === 'undefined' && typeof window !== 'undefined') {
  window.DxfParser = window.dxfParser || null;
}

// --- 가로등/측구 자동 입력용 스마트 바텀 시트 흐름 구현 ---

function getMatchingFacilities(name, layer) {
  var n = String(name || '').trim();
  var l = String(layer || '').trim();
  var cleanL = l.replace(/_T$/i, '');
  var matched = [];

  var cfg = window.FACILITY_CONFIG || (typeof FACILITY_CONFIG !== 'undefined' ? FACILITY_CONFIG : {});

  // '안내표지' 특별 매칭
  if ((l.indexOf('안내표지') >= 0 || n.indexOf('안내표지') >= 0) && cfg['도로표지']) {
    matched.push('도로표지');
  }

  for (var key in cfg) {
    var itemCfg = cfg[key];
    var isMatch = false;

    // 1) detectionLayers 배열(엑셀 B열 감지 레이어) 매칭
    if (itemCfg.detectionLayers && itemCfg.detectionLayers.length > 0) {
      for (var i = 0; i < itemCfg.detectionLayers.length; i++) {
        var dLayer = itemCfg.detectionLayers[i].trim();
        if (dLayer && (cleanL.toLowerCase() === dLayer.toLowerCase() || l.toLowerCase() === dLayer.toLowerCase())) {
          isMatch = true;
          break;
        }
      }
    }

    // 2) 캐드 레이어명 매칭
    if (!isMatch && itemCfg.layer) {
      var cleanConfL = itemCfg.layer.replace(/_T$/i, '');
      if (cleanL.toLowerCase() === cleanConfL.toLowerCase() || l.toLowerCase() === itemCfg.layer.toLowerCase()) {
        isMatch = true;
      }
    }

    // 3) 시설물명/블록명 일치 매칭
    if (!isMatch && n) {
      if (key.toLowerCase() === n.toLowerCase() || n.indexOf(key) >= 0) {
        isMatch = true;
      }
    }

    if (isMatch && matched.indexOf(key) === -1) {
      matched.push(key);
    }
  }

  // [V05] 엑셀에 없어도 도면의 전력주·통신주 객체는 예외적으로 바텀시트에 표시 (부속시설물 전용)
  var poleType = (window.FacilitySpecEngine && typeof window.FacilitySpecEngine.matchPoleLayer === 'function')
    ? window.FacilitySpecEngine.matchPoleLayer(n, l)
    : null;
  if (poleType && matched.indexOf(poleType) === -1) {
    matched.push(poleType);
  }

  // 도로 감지 시 도로경계석 우선 정렬, 보도 감지 시 보도경계석 우선 정렬
  if (cleanL === '도로') {
    matched.sort(function (a, b) {
      if (a === '도로경계석') return -1;
      if (b === '도로경계석') return 1;
      return 0;
    });
  } else if (cleanL === '보도') {
    matched.sort(function (a, b) {
      if (a === '보도경계석') return -1;
      if (b === '보도경계석') return 1;
      return 0;
    });
  }

  return matched;
}

function detectFacilityType(name, layer) {
  var matches = getMatchingFacilities(name, layer);
  return matches.length > 0 ? matches[0] : null;
}

// 현재 도면 내 사진번호 레이어의 최대 숫자를 조회하고 일련번호로 가공하는 공통 함수
function getNextPhotoNumber() {
  var maxNum = 0;
  if (texts && texts.length > 0) {
    texts.forEach(function (t) {
      if (t.layer === '사진번호' && t.text) {
        var num = parseInt(t.text, 10);
        if (!isNaN(num) && num > maxNum) {
          maxNum = num;
        }
      }
    });
  }
  
  // 도면에 사진번호 텍스트가 1개 이상 존재한다면 도면 상의 실제 최대값 + 1 반환
  if (maxNum > 0) {
    return String(maxNum + 1);
  }
  
  // 새 도면이거나 사진이 없는 도면은 항상 1번부터 시작
  return '1';
}

// 신규 입력/수정될 사진번호가 기존 번호들과 중복되거나 중간 순서가 누락되었는지 검증 (confirm 경고)
function validatePhotoNumber(newNumStr, currentPhotoId) {
  var newNum = parseInt(newNumStr, 10);
  if (isNaN(newNum)) return true; // 숫자가 아닌 경우는 경고 제외

  // 1. 수정 중인 사진번호는 중복 검사 대상에서 제외하기 위한 텍스트 ID 획득
  var ignoreTextId = null;
  if (currentPhotoId && window.photos) {
    var p = window.photos.filter(function (x) { return x.id === currentPhotoId; })[0];
    if (p) ignoreTextId = p.numTextId;
  }

  var existingNums = [];
  if (window.texts) {
    window.texts.forEach(function (t) {
      if (t.layer === '사진번호' && t.text && t.id !== ignoreTextId) {
        var num = parseInt(t.text, 10);
        if (!isNaN(num)) {
          existingNums.push(num);
        }
      }
    });
  }

  // 중복 검사
  if (existingNums.indexOf(newNum) >= 0) {
    return confirm('⚠️ 사진번호 ' + newNum + '번은 이미 존재하는 중복 번호입니다.\n그래도 강제로 저장하시겠습니까?');
  }

  // 누락 검사
  if (existingNums.length > 0) {
    existingNums.sort(function (a, b) { return a - b; });
    var minNum = existingNums[0];
    var missingNums = [];
    for (var i = minNum; i < newNum; i++) {
      if (existingNums.indexOf(i) === -1) {
        missingNums.push(i);
      }
    }
    if (missingNums.length > 0) {
      var listStr = missingNums.slice(0, 5).join(', ') + (missingNums.length > 5 ? ' 외 ' + (missingNums.length - 5) + '개' : '');
      return confirm('⚠️ 이전 순번 중 누락된 사진번호(' + listStr + ')가 있습니다.\n이대로 강제로 저장하시겠습니까?');
    }
  }

  return true;
}

// 추천 단어 및 제외 목록(Blacklist) 로컬 저장소 관리
function getFieldBlacklist(fieldKey) {
  try {
    var raw = localStorage.getItem('dmap:blacklistSuggestions');
    var bl = raw ? JSON.parse(raw) : {};
    return bl[fieldKey] || [];
  } catch (e) {
    return [];
  }
}

function addFieldBlacklist(fieldKey, value) {
  try {
    var raw = localStorage.getItem('dmap:blacklistSuggestions');
    var bl = raw ? JSON.parse(raw) : {};
    if (!bl[fieldKey]) bl[fieldKey] = [];
    if (bl[fieldKey].indexOf(value) === -1) {
      bl[fieldKey].push(value);
    }
    localStorage.setItem('dmap:blacklistSuggestions', JSON.stringify(bl));
  } catch (e) {
    console.error('Blacklist save error:', e);
  }
}

function getFieldCustomSuggestions(fieldKey) {
  try {
    var raw = localStorage.getItem('dmap:customSuggestions');
    var cs = raw ? JSON.parse(raw) : {};
    return cs[fieldKey] || {};
  } catch (e) {
    return {};
  }
}

function saveFieldCustomSuggestion(fieldKey, value) {
  if (!value) return;
  var sVal = String(value).trim();
  if (sVal === '' || sVal === '--' || sVal === '선택' || sVal === '직접입력') return;
  try {
    var raw = localStorage.getItem('dmap:customSuggestions');
    var cs = raw ? JSON.parse(raw) : {};
    if (!cs[fieldKey]) cs[fieldKey] = {};
    cs[fieldKey][sVal] = (cs[fieldKey][sVal] || 0) + 1;
    localStorage.setItem('dmap:customSuggestions', JSON.stringify(cs));
  } catch (e) {
    console.error('Custom suggestion save error:', e);
  }
}

function removeFieldCustomSuggestion(fieldKey, value) {
  try {
    var raw = localStorage.getItem('dmap:customSuggestions');
    var cs = raw ? JSON.parse(raw) : {};
    if (cs[fieldKey] && cs[fieldKey][value] !== undefined) {
      delete cs[fieldKey][value];
      localStorage.setItem('dmap:customSuggestions', JSON.stringify(cs));
    }
  } catch (e) {}
}

// 추천 목록 팝업 모달 표시 및 롱프레스(400ms) 삭제 핸들러 (안내문구 없이 깔끔하게 표시)
function openSuggestionPickerModal(targetInputId, fieldTitle, suggestions, fieldKey, onSelect) {
  var modal = document.getElementById('suggestion-picker-modal');
  var titleEl = document.getElementById('suggestion-picker-title');
  var listEl = document.getElementById('suggestion-picker-list');
  var closeBtn = document.getElementById('suggestion-picker-close');
  var targetInput = document.getElementById(targetInputId);

  if (!modal || !listEl || !targetInput) return;

  if (titleEl) titleEl.textContent = (fieldTitle ? fieldTitle + ' ' : '') + '목록 선택';
  listEl.innerHTML = '';

  function closeModal() {
    modal.classList.remove('active');
  }

  if (closeBtn) {
    closeBtn.onclick = function (e) {
      if (e) e.stopPropagation();
      closeModal();
    };
  }
  modal.onclick = function (e) {
    e.stopPropagation();
    if (e.target === modal) closeModal();
  };
  if (!modal._pickerEventsBound) {
    modal._pickerEventsBound = true;
    modal.addEventListener('touchstart', function (e) {
      e.stopPropagation();
    }, { passive: true });
    modal.addEventListener('mousedown', function (e) {
      e.stopPropagation();
    });
  }
  if (!listEl._scrollTrackBound) {
    listEl._scrollTrackBound = true;
    listEl.addEventListener('scroll', function () {
      listEl._lastScrollTime = Date.now();
    }, { passive: true });
  }
  listEl.scrollTop = 0;
  listEl._lastScrollTime = 0;

  // 최상단 직접 입력 옵션 (방안 1: 이모지 제외, 깔끔한 텍스트만 표시)
  var directItem = document.createElement('div');
  directItem.className = 'suggestion-picker-item';
  directItem.style.color = '#007AFF';
  directItem.style.fontWeight = 'bold';
  directItem.style.background = '#F0F8FF';
  directItem.style.borderColor = '#B8D9FF';
  directItem.textContent = '직접 입력';
  directItem.addEventListener('click', function (e) {
    e.stopPropagation();
    closeModal();
    setTimeout(function () {
      targetInput.focus();
      targetInput.select();
    }, 50);
  });
  listEl.appendChild(directItem);

  function applySelection(chosenVal) {
    if (chosenVal === '입력생략' || chosenVal === '--' || chosenVal === '삭제' || chosenVal === '옵션생략') {
      chosenVal = '';
    }
    if (targetInput) {
      targetInput.value = chosenVal;
      try {
        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
        targetInput.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {}
    }
    if (onSelect) {
      try {
        onSelect(chosenVal);
      } catch (err) {
        console.warn('onSelect error:', err);
      }
    }
    if (typeof window.updateAllPreviews === 'function') {
      window.updateAllPreviews();
    }
    if (typeof window.updateAllPreviewsPM === 'function') {
      window.updateAllPreviewsPM();
    }
    closeModal();
  }

  // 공백 또는 초기화용 옵션 추가 (시설물 옵션은 '입력생략', 메모 필드는 '메모 비우기')
  var isMemoField = (targetInputId === 'sw-form-memo' || targetInputId === 'photo-modal-memo' || fieldTitle === '사진메모' || (fieldKey && fieldKey.indexOf('memo_') === 0));
  var clearItem = document.createElement('div');
  clearItem.className = 'suggestion-picker-item';
  clearItem.style.color = '#8E8E93';
  clearItem.textContent = isMemoField ? '메모 비우기 (초기화)' : '입력생략';
  clearItem.addEventListener('click', function (e) {
    e.stopPropagation();
    var clearVal = '';
    applySelection(clearVal);
  });
  listEl.appendChild(clearItem);

  if (!suggestions || suggestions.length === 0) {
    var emptyEl = document.createElement('div');
    emptyEl.style.padding = '15px';
    emptyEl.style.textAlign = 'center';
    emptyEl.style.color = '#999';
    emptyEl.style.fontSize = '12px';
    emptyEl.textContent = '등록된 추천 항목이 없습니다.';
    listEl.appendChild(emptyEl);
  } else {
    var currentTargetVal = '';
    if (targetInput && targetInput.value) {
      currentTargetVal = String(targetInput.value).trim();
    }

    suggestions.forEach(function (sug) {
      var val = (typeof sug === 'object' && sug !== null) ? sug.val : sug;
      var context = (typeof sug === 'object' && sug !== null) ? sug.context : null;

      var itemEl = document.createElement('div');
      itemEl.className = 'suggestion-picker-item';
      itemEl.style.display = 'flex';
      itemEl.style.alignItems = 'center';
      itemEl.style.justifyContent = 'space-between';
      itemEl.style.gap = '8px';

      // 좌측 본문 텍스트 (순수 값)
      var valSpan = document.createElement('span');
      valSpan.textContent = val;
      valSpan.style.flex = '1';
      valSpan.style.overflow = 'hidden';
      valSpan.style.textOverflow = 'ellipsis';
      valSpan.style.whiteSpace = 'nowrap';
      itemEl.appendChild(valSpan);

      // 우측 괄호 병기 텍스트 영역 (가독성 높은 은은한 회색)
      var rightSpan = document.createElement('span');
      rightSpan.style.display = 'inline-flex';
      rightSpan.style.alignItems = 'center';
      rightSpan.style.gap = '6px';
      rightSpan.style.flexShrink = '0';

      if (context) {
        var ctxSpan = document.createElement('span');
        ctxSpan.style.fontSize = '12px';
        ctxSpan.style.color = (context === '최근저장' ? '#b45309' : '#6b7280');
        ctxSpan.style.fontWeight = (context === '최근저장' ? '600' : 'normal');
        ctxSpan.textContent = '(' + context + ')';
        rightSpan.appendChild(ctxSpan);
      }

      if (currentTargetVal && val === currentTargetVal) {
        var curSpan = document.createElement('span');
        curSpan.style.fontSize = '12px';
        curSpan.style.color = '#2563eb';
        curSpan.style.fontWeight = 'bold';
        curSpan.textContent = '(현재)';
        rightSpan.appendChild(curSpan);
      }

      if (rightSpan.children.length > 0) {
        itemEl.appendChild(rightSpan);
      }

      var pressTimer = null;
      var isLongPressed = false;
      var isTouchMoved = false;
      var touchStartedWhileScrolling = false;
      var suppressNextClick = false;
      var startX = 0, startY = 0, startScrollTop = 0;

      var handlePressStart = function (e, isTouch) {
        isLongPressed = false;
        isTouchMoved = false;
        suppressNextClick = false;
        startScrollTop = listEl.scrollTop;
        touchStartedWhileScrolling = isTouch && !!(listEl._lastScrollTime && (Date.now() - listEl._lastScrollTime < 150));

        if (e.touches && e.touches[0]) {
          startX = e.touches[0].clientX;
          startY = e.touches[0].clientY;
        } else {
          startX = e.clientX || 0;
          startY = e.clientY || 0;
        }

        if (touchStartedWhileScrolling) return;

        pressTimer = setTimeout(function () {
          if (isTouchMoved || Math.abs(listEl.scrollTop - startScrollTop) > 2) return;
          isLongPressed = true;
          itemEl.classList.remove('is-pressed');
          if (navigator.vibrate) {
            try { navigator.vibrate(50); } catch (vErr) {}
          }
          if (confirm('"' + val + '" 항목을 추천 목록에서 삭제하시겠습니까?')) {
            addFieldBlacklist(fieldKey, val);
            removeFieldCustomSuggestion(fieldKey, val);
            itemEl.remove();
          }
        }, 600); // 600ms 길게 누르기
      };

      var handlePressEnd = function () {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
        itemEl.classList.remove('is-pressed');
      };

      itemEl.addEventListener('touchstart', function (e) {
        handlePressStart(e, true);
      }, { passive: true });

      itemEl.addEventListener('touchmove', function (e) {
        if (e.touches && e.touches[0]) {
          var dx = Math.abs(e.touches[0].clientX - startX);
          var dy = Math.abs(e.touches[0].clientY - startY);
          var dScroll = Math.abs(listEl.scrollTop - startScrollTop);
          if (dx > 8 || dy > 8 || dScroll > 2) {
            isTouchMoved = true;
            handlePressEnd(); // 스크롤 중 선택·롱프레스 모두 취소
          }
        }
      }, { passive: true });

      itemEl.addEventListener('touchcancel', function () {
        isTouchMoved = true;
        handlePressEnd();
      }, { passive: true });

      itemEl.addEventListener('touchend', function (e) {
        handlePressEnd();
        var endScrollMoved = Math.abs(listEl.scrollTop - startScrollTop) > 2;
        var recentlyScrolled = !!(listEl._lastScrollTime && (Date.now() - listEl._lastScrollTime < 150));
        if (isTouchMoved || endScrollMoved || touchStartedWhileScrolling || recentlyScrolled || isLongPressed) {
          suppressNextClick = true;
          setTimeout(function () { suppressNextClick = false; }, 400);
          return;
        }
        itemEl.classList.add('is-pressed');
        e.preventDefault(); // 고스트 클릭 방지
        applySelection(val);
      });

      itemEl.addEventListener('mousedown', function (e) {
        if (e.button === 0) {
          handlePressStart(e, false);
        }
      });

      itemEl.addEventListener('mouseup', function () {
        handlePressEnd();
      });

      itemEl.addEventListener('mouseleave', function () {
        handlePressEnd();
      });

      itemEl.addEventListener('click', function (e) {
        e.stopPropagation();
        if (isLongPressed || isTouchMoved || suppressNextClick) {
          isLongPressed = false;
          isTouchMoved = false;
          suppressNextClick = false;
          return;
        }
        applySelection(val);
      });

      listEl.appendChild(itemEl);
    });
  }

  modal.classList.add('active');
}

// 특정 텍스트 객체가 어떤 주시설물에 결합(부착)되어 있는지 실시간 추적하는 함수
function getTextAttachmentContext(txtObj) {
  if (!txtObj) return null;
  if (window.photos && window.photos.length > 0) {
    var photo = window.photos.find(function (p) {
      if (p.specTextIds && p.specTextIds.indexOf(txtObj.id) !== -1) return true;
      if (p.specTextId === txtObj.id) return true;
      return false;
    });

    if (photo) {
      var textIds = photo.specTextIds || (photo.specTextId ? [photo.specTextId] : []);
      var idx = textIds.indexOf(txtObj.id);
      if (idx === 0) {
        return '주시설물';
      } else if (idx > 0) {
        return photo.facilityType || '부속시설물';
      }
    }
  }

  // 사진 객체를 못 찾은 경우 텍스트 접두어(+)로 보조 판정
  if (txtObj.text && String(txtObj.text).trim().startsWith('+')) {
    if (window.texts) {
      var parentTxt = window.texts.find(function (ot) {
        return ot.id !== txtObj.id && Math.abs(ot.x - txtObj.x) < 0.0001 && Math.abs(ot.y - txtObj.y) < 0.0001 && !String(ot.text).trim().startsWith('+');
      });
      if (parentTxt) {
        if (parentTxt.facilityType) {
          return parentTxt.facilityType;
        }
        if (typeof deserializeSpecText === 'function') {
          var parsed = deserializeSpecText(parentTxt.text, parentTxt.layer);
          if (parsed && parsed.facilityType) {
            return parsed.facilityType;
          }
        }
      }
    }
    return '부속';
  }

  return '주시설물';
}

// 특정 시설물 및 필드 ID에 매칭되는 추천 목록을 데스크톱과 동일한 최신순(LIFO) 3단계 체계로 추출 (블랙리스트 제외, 피벗 기준 엄격 필터링 지원)
function getFieldSuggestions(fieldId, config, defaultOptions, pivotFilter, isSub) {
  var wantSub = !!isSub;
  var fType = (config && (config.title || config.layer)) ? (config.title || config.layer) : 'common';
  var fieldKey = fType + '_' + fieldId;
  var blacklist = getFieldBlacklist(fieldKey);

  var isPhotoField = (fieldId === 'photo' || /사진/.test(fieldKey) || (config && config.fields && config.fields.some(function (f) {
    return f.id === fieldId && (f.isPhoto || f.label === '사진' || /사진/.test(f.label));
  })));

  var isDoubleSidedField = (fieldId === 'doubleSided' || /양면/.test(fieldKey) || (config && config.fields && config.fields.some(function (f) {
    return f.id === fieldId && (/양면/.test(f.label) || /양면/.test(f.id));
  })));

  var isExcludedDeleteField = isPhotoField || isDoubleSidedField;

  var resultList = [];
  var addItem = function (vStr, ctx) {
    if (vStr === undefined || vStr === null) return;
    vStr = String(vStr).trim();
    if (vStr === '' || vStr === '직접입력' || vStr === '선택' || vStr === '--') return;
    if (isExcludedDeleteField && (vStr === '삭제' || vStr === '제외' || vStr === '미표기')) return;
    if (blacklist.indexOf(vStr) !== -1) return;

    for (var k = 0; k < resultList.length; k++) {
      var existingVal = typeof resultList[k] === 'object' ? resultList[k].val : resultList[k];
      if (existingVal === vStr) return;
    }
    resultList.push({ val: vStr, context: ctx || null });
  };

  // [1] 피벗 기준 필터링 (예: 내용이 '단속중'인 텍스트들에서만 최신 역순 추출)
  if (pivotFilter && pivotFilter.pivotFieldId && pivotFilter.pivotVal) {
    var targetPivotVal = String(pivotFilter.pivotVal).trim();
    if (window.texts && window.texts.length > 0 && config) {
      var confClean = String(config.layer || '').replace(/_T$/i, '').toLowerCase();
      var confTitle = String(config.title || '').toLowerCase();

      for (var i = window.texts.length - 1; i >= 0; i--) {
        var t = window.texts[i];
        if (!t || !t.text) continue;

        var tClean = String(t.layer || '').replace(/_T$/i, '').toLowerCase();
        var isMatching = (tClean === confClean || (confTitle && tClean === confTitle));
        if (t.facilityType) {
          isMatching = (String(t.facilityType).toLowerCase() === confTitle);
        }

        if (isMatching) {
          var pVal = '';
          var parsed = null;
          if (t.specValues && t.specValues[pivotFilter.pivotFieldId] !== undefined) {
            pVal = String(t.specValues[pivotFilter.pivotFieldId]).trim();
          } else if (typeof deserializeSpecText === 'function') {
            parsed = deserializeSpecText(t.text, config);
            if (parsed && parsed[pivotFilter.pivotFieldId] !== undefined) {
              pVal = String(parsed[pivotFilter.pivotFieldId]).trim();
            }
          }

          if (pVal && pVal === targetPivotVal) {
            var val = '';
            if (t.specValues && t.specValues[fieldId] !== undefined) {
              val = String(t.specValues[fieldId]).trim();
            } else if (parsed && parsed[fieldId] !== undefined) {
              val = String(parsed[fieldId]).trim();
            } else if (typeof deserializeSpecText === 'function') {
              parsed = parsed || deserializeSpecText(t.text, config);
              if (parsed && parsed[fieldId] !== undefined) {
                val = String(parsed[fieldId]).trim();
              }
            }

            if (val) {
              var ctx = getTextAttachmentContext(t);
              addItem(val, ctx);
            }
          }
        }
      }
    }

    // [방안 1 개선] 과거 일치값 뒤에 엑셀 기본 옵션 목록(defaultOptions)을 빠짐없이 덧붙임
    if (defaultOptions && defaultOptions.length > 0) {
      defaultOptions.forEach(function (opt) {
        addItem(opt, null);
      });
    }

    return resultList.slice(0, 20);
  }

  // [2] 일반 필드 (피벗 필터 없음): 3단계 최신순 체계 (단독/부속 분리 반영)
  // 2-1) 🥇 1순위: 직전 [저장]한 필드값 (최근저장) 최상단 배치
  var lastSavedVal = null;
  var bucket = (lastSpecs && (wantSub ? lastSpecs.sub : lastSpecs.primary)) || null;
  if (bucket && bucket[fType] && bucket[fType][fieldId] !== undefined) {
    lastSavedVal = bucket[fType][fieldId];
  } else if (typeof getLastSavedSpecForFacility === 'function') {
    var cachedSpec = getLastSavedSpecForFacility(fType, wantSub);
    if (cachedSpec && cachedSpec[fieldId] !== undefined) {
      lastSavedVal = cachedSpec[fieldId];
    }
  }

  if (lastSavedVal !== null && lastSavedVal !== undefined) {
    var sVal = String(lastSavedVal).trim();
    if (sVal !== '' && sVal !== '직접입력' && sVal !== '선택' && sVal !== '--') {
      if (!isExcludedDeleteField || (sVal !== '삭제' && sVal !== '제외' && sVal !== '미표기')) {
        if (blacklist.indexOf(sVal) === -1) {
          resultList.push({ val: sVal, context: '최근저장' });
        }
      }
    }
  }

  // 2-2) 🥈 2순위: 도면 텍스트(window.texts) 최신 역순(LIFO) 탐색 (단독/부속 일치 항목 우선)
  if (window.texts && window.texts.length > 0 && config) {
    var confClean2 = String(config.layer || '').replace(/_T$/i, '').toLowerCase();
    var confTitle2 = String(config.title || '').toLowerCase();

    for (var j = window.texts.length - 1; j >= 0; j--) {
      var txtObj = window.texts[j];
      if (!txtObj || !txtObj.text || txtObj.layer === '사진번호') continue;
      if (isTextSubFacility(txtObj) !== wantSub) continue;

      var tClean2 = String(txtObj.layer || '').replace(/_T$/i, '').toLowerCase();
      var isMatching2 = (tClean2 === confClean2 || (confTitle2 && tClean2 === confTitle2));
      if (txtObj.facilityType) {
        isMatching2 = (String(txtObj.facilityType).toLowerCase() === confTitle2);
      }

      if (isMatching2) {
        var tVal = '';
        if (txtObj.specValues && txtObj.specValues[fieldId] !== undefined) {
          tVal = String(txtObj.specValues[fieldId]).trim();
        } else if (typeof deserializeSpecText === 'function') {
          var pRes = deserializeSpecText(txtObj.text, config, wantSub);
          if (pRes && pRes[fieldId] !== undefined) {
            tVal = String(pRes[fieldId]).trim();
          }
        }

        if (tVal) {
          var tCtx = getTextAttachmentContext(txtObj);
          addItem(tVal, tCtx);
        }
      }
    }
  }

  // 2-3) 로컬 사용자 사전(localStorage) 추가 보완
  var customStore = getFieldCustomSuggestions(fieldKey);
  for (var cVal in customStore) {
    addItem(cVal, null);
  }

  // 2-4) 🥉 3순위: 기본 설정 옵션 목록(defaultOptions) 중 아직 없는 항목 후순위 추가
  if (defaultOptions && defaultOptions.length > 0) {
    defaultOptions.forEach(function (opt) {
      addItem(opt, null);
    });
  }

  return resultList.slice(0, 20);
}

// 그동안 입력된 사진메모들의 빈도수를 집계하여 빈도순으로 정렬된 추천 목록 반환
function getPhotoMemoSuggestions() {
  var counts = {};
  var blacklist = getFieldBlacklist('common_photo_memo');

  // 1. 현재 로드된 photos 배열에서 메모 집계
  if (window.photos && window.photos.length > 0) {
    window.photos.forEach(function (p) {
      if (p && p.memo) {
        var m = String(p.memo).trim();
        if (m && m !== '--' && blacklist.indexOf(m) === -1) {
          counts[m] = (counts[m] || 0) + 1;
        }
      }
      if (p && p.subPhotos && p.subPhotos.length > 0) {
        p.subPhotos.forEach(function (sp) {
          if (sp && sp.memo) {
            var sm = String(sp.memo).trim();
            if (sm && sm !== '--' && blacklist.indexOf(sm) === -1) {
              counts[sm] = (counts[sm] || 0) + 1;
            }
          }
        });
      }
    });
  }

  // 2. localStorage 사용자 사전(memo_*)에서 집계
  try {
    if (typeof localStorage !== 'undefined') {
      for (var i = 0; i < localStorage.length; i++) {
        var key = localStorage.key(i);
        if (key && (key.indexOf('dmap_custom_sugg_memo_') === 0 || key === 'dmap_custom_sugg_common_photo_memo')) {
          var itemStr = localStorage.getItem(key);
          if (itemStr) {
            var data = JSON.parse(itemStr);
            for (var val in data) {
              var cleanVal = String(val).trim();
              if (cleanVal && blacklist.indexOf(cleanVal) === -1) {
                counts[cleanVal] = (counts[cleanVal] || 0) + (data[cleanVal] || 1);
              }
            }
          }
        }
      }
    }
  } catch (e) {}

  var list = Object.keys(counts).map(function (k) {
    return { val: k, count: counts[k] };
  });

  // 빈도순 내림차순 정렬 (동일 빈도수 시 가나다순)
  list.sort(function (a, b) {
    if (b.count !== a.count) return b.count - a.count;
    return a.val.localeCompare(b.val, 'ko');
  });

  return list.slice(0, 15).map(function (item) { return item.val; });
}

// 속성 추가 선택기(드롭다운)의 옵션들을 사용자가 자주 입력한 시설물 빈도순으로 자동 정렬하여 반환하는 헬퍼 함수
// (엑셀 B열 글자색이 파란색인 부속시설물만 한정 노출)
function getAttributeAdderOptions(isBottomSheet) {
  var cfg = window.FACILITY_CONFIG || (typeof FACILITY_CONFIG !== 'undefined' ? FACILITY_CONFIG : {});
  var baseOpts = Object.keys(cfg).filter(function (k) { return !isPoleFacilityType(k); });
  var groups = getSortedFacilityGroups(baseOpts);
  var seen = {};
  var result = ['-- 추가할 속성 선택 --'];
  groups.recent.forEach(function (name) {
    if (!seen[name]) {
      seen[name] = true;
      result.push(name);
    }
  });
  groups.all.forEach(function (name) {
    if (!seen[name]) {
      seen[name] = true;
      result.push(name);
    }
  });
  return result;
}

function isAutoGeneratedMemo(memo) {
  if (!memo) return true;
  var s = String(memo).trim();
  return s === '' || s.indexOf('시설물 조사') >= 0 || s.indexOf('시설물조사') >= 0;
}

// 과거 사진 메모 이력에서 빈도순 상위 15개 추출 (시설물/일반사진 공통 메모 풀 공유)
function getMemoSuggestions(targetFacilityType) {
  return getPhotoMemoSuggestions();
}

// 과거 도면 데이터에서 역순으로 탐색하여 '부착'이 아닌 최근 지주형식 값을 알아내는 함수
function getLastNonAttachedSupport(facilityType) {
  if (!window.texts || window.texts.length === 0) return null;
  
  var config = FACILITY_CONFIG[facilityType];
  if (!config) return null;
  
  var confClean = String(config.layer || '').replace(/_T$/i, '').toLowerCase();
  
  // 가장 최신 데이터(맨 뒤)부터 역순으로 과거를 향해 탐색
  for (var i = window.texts.length - 1; i >= 0; i--) {
    var t = window.texts[i];
    var tClean = String(t.layer || '').replace(/_T$/i, '').toLowerCase();
    
    // 동일한 종류의 시설물인지 확인
    if ((tClean === confClean || tClean === facilityType.toLowerCase()) && t.text) {
      var parsed = deserializeSpecText(t.text, config);
      if (parsed && parsed.support) {
        var supVal = String(parsed.support).trim();
        // '부착'이나 빈 칸이 아닌 실질적인 지주형식(단주, 복주, 현수식 등)을 발견하면 즉시 반환하고 멈춤
        if (supVal !== '' && supVal !== '부착' && supVal !== '선택' && supVal !== '기타') {
          return supVal;
        }
      }
    }
  }
  return null;
}

// [방안 1: 스마트 자동 일괄 동기화] 시설물별 핵심 기준 항목 매핑 테이블
// 중앙분리대: '종류', 기타표지: '내용', 도로표지: '종류', 지시/규제/주의/보조표지: '내용'
var FACILITY_PIVOT_CRITERIA = {
  '중앙분리대': '종류',
  '기타표지': '내용',
  '도로표지': '종류',
  '지시표지': '내용',
  '규제표지': '내용',
  '주의표지': '내용',
  '보조표지': '내용'
};

// 과거 도면 데이터(texts)에서 시설물명과 특정 기준 항목(내용 또는 종류 등)의 값이 일치하는 가장 최근 제원 데이터를 역순 검색하는 함수 (단독/부속 일치 구분)
function getLastSpecByPivotField(facilityType, pivotFieldId, chosenVal, isSub) {
  if (!facilityType || !pivotFieldId || !chosenVal) return null;
  if (!window.texts || window.texts.length === 0) return null;
  var wantSub = !!isSub;

  var config = (typeof FACILITY_CONFIG !== 'undefined' ? FACILITY_CONFIG[facilityType] : null);
  if (!config) return null;

  var confLayer = String(config.layer || '').replace(/_T$/i, '').toLowerCase();
  var confPrefix = String(config.prefix || config.title || '').replace(/^\+/, '').toLowerCase();
  var targetValStr = String(chosenVal).trim();
  if (targetValStr === '' || targetValStr === '직접입력' || targetValStr === '선택' || targetValStr === '--') return null;

  for (var i = window.texts.length - 1; i >= 0; i--) {
    var t = window.texts[i];
    if (!t || !t.text || t.layer === '사진번호') continue;
    if (isTextSubFacility(t) !== wantSub) continue;

    var isMatchedFacility = false;
    if (t.facilityType) {
      isMatchedFacility = (t.facilityType === facilityType);
    } else {
      var tLayer = String(t.layer || '').replace(/_T$/i, '').toLowerCase();
      var firstWord = String(t.text.split('/')[0] || '').replace(/^\+/, '').toLowerCase();
      isMatchedFacility = (tLayer === confLayer || tLayer === facilityType.toLowerCase() || firstWord === confPrefix || firstWord === facilityType.toLowerCase());
    }
    if (!isMatchedFacility) continue;

    var parsed = null;
    if (t.specValues && Object.keys(t.specValues).length > 0) {
      parsed = normalizeFacilityValues(facilityType, t.specValues, t.text);
    } else {
      parsed = deserializeSpecText(t.text, config, wantSub);
    }

    if (parsed && parsed[pivotFieldId] !== undefined) {
      var curFieldVal = String(parsed[pivotFieldId]).trim();
      if (curFieldVal === targetValStr) {
        return parsed;
      }
    }
  }
  return null;
}

// 기준 항목 변경 시 과거 일치 제원으로 나머지 필드 동기화 (단독/부속 구분)
function triggerPivotAttributesSync(container, config, prefixId, pivotFieldId, chosenVal, isSub) {
  if (!container || !config || !pivotFieldId || !chosenVal) return;

  var lastSpec = getLastSpecByPivotField(config.title, pivotFieldId, chosenVal, isSub);
  if (!lastSpec) return;

  config.fields.forEach(function (field) {
    if (field.id === pivotFieldId) return;

    var inputId = prefixId + '-' + field.id;
    var inpEl = document.getElementById(inputId);
    var newVal = lastSpec[field.id];
    if (newVal === undefined || newVal === null) return;

    newVal = String(newVal).trim();
    if (inpEl) {
      inpEl.value = (newVal !== '직접입력' && newVal !== '선택') ? newVal : '';
    }
  });

  var previewEl = document.getElementById(prefixId + '-spec-preview');
  if (previewEl && typeof serializeFacilityForm === 'function') {
    var result = serializeFacilityForm(container, config, prefixId);
    if (result) previewEl.textContent = result.specText;
  }
  if (typeof window.updateAllPreviews === 'function') window.updateAllPreviews();
  if (typeof window.updateAllPreviewsPM === 'function') window.updateAllPreviewsPM();
}

// 과거 도면 데이터에서 대분류와 소분류가 일치하는 최근 제원 데이터 조회 (단독/부속 구분)
function getLastSpecBySubType(facilityType, subType, isSub) {
  if (!window.texts || window.texts.length === 0) return null;
  var wantSub = !!isSub;

  var config = FACILITY_CONFIG[facilityType];
  if (!config) return null;

  var confClean = String(config.layer || '').replace(/_T$/i, '').toLowerCase();

  for (var i = window.texts.length - 1; i >= 0; i--) {
    var t = window.texts[i];
    if (!t || !t.text || t.layer === '사진번호') continue;
    if (isTextSubFacility(t) !== wantSub) continue;

    var tClean = String(t.layer || '').replace(/_T$/i, '').toLowerCase();
    var isMatch = t.facilityType ? (t.facilityType === facilityType) : (tClean === confClean || tClean === facilityType.toLowerCase());

    if (isMatch) {
      var parsed = (t.specValues && Object.keys(t.specValues).length > 0)
        ? normalizeFacilityValues(facilityType, t.specValues, t.text)
        : deserializeSpecText(t.text, config, wantSub);
      if (parsed) {
        var primaryFieldId = config.fields[0] ? config.fields[0].id : null;
        if (primaryFieldId && String(parsed[primaryFieldId]).trim() === String(subType).trim()) {
          return parsed;
        }
      }
    }
  }
  return null;
}

// 상위 속성 종류 변경에 맞춰 하위 속성들의 과거 최근값 연동 (단독/부속 구분)
function triggerSubAttributesReset(container, config, prefixId, selectedSubType, isSub) {
  if (!container || !config || !selectedSubType) return;

  var lastSpec = getLastSpecBySubType(config.title, selectedSubType, isSub);
  if (!lastSpec) return;
  
  // 2. 첫 번째 필드를 제외한 나머지 필드들에 대해 화면 동기화 적용
  config.fields.forEach(function (field, idx) {
    if (idx === 0) return; // 상위 필드(종류)는 제외
    
    var inputId = prefixId + '-' + field.id;
    var inpEl = document.getElementById(inputId);
    var newVal = lastSpec[field.id];
    if (newVal === undefined) return;
    
    newVal = String(newVal).trim();
    if (inpEl) {
      inpEl.value = (newVal !== '직접입력' && newVal !== '선택') ? newVal : '';
    }
  });
  
  // 전체 미리보기 일괄 업데이트
  if (typeof window.updateAllPreviews === 'function') window.updateAllPreviews();
  if (typeof window.updateAllPreviewsPM === 'function') window.updateAllPreviewsPM();
}

// 디스크 DB(IndexedDB) 저장 완료 후 RAM 메모리 과부하 및 앱 재부팅 방지를 위한 메모리 정제
function cleanPhotoMemory(photo) {
  if (!photo) return;
  // 현재 모달창에서 편집/조회 중이거나 백그라운드 저장 대기 중인 사진은 즉시 해제하지 않음
  if (editingPhotoId && String(photo.id) === String(editingPhotoId)) return;
  if (photo._pendingSave) return;
  if (photo.blob) photo.blob = null;
  if (photo.subPhotos && photo.subPhotos.length > 0) {
    photo.subPhotos.forEach(function (sp) {
      if (sp && sp.blob && !sp._pendingSave) sp.blob = null;
    });
  }
}

// [V05] 전력주·통신주(캐드 본체 미전개 기둥) 판별
function isPoleFacilityType(type) {
  if (window.FacilitySpecEngine && typeof window.FacilitySpecEngine.isPoleType === 'function') {
    return window.FacilitySpecEngine.isPoleType(type);
  }
  return type === '전력주' || type === '통신주';
}

// [V05] 현재 모달의 조사에 사진이 있는지 (글자만 등록이면 /사진을 붙이지 않음)
function pmSurveyHasPhoto() {
  if (pendingFacilitySurvey && pendingFacilitySurvey.isNew) {
    return !!(pendingFacilitySurvey.subPhotos && pendingFacilitySurvey.subPhotos.length > 0);
  }
  if (pendingFacilitySurvey && pendingFacilitySurvey.newSubPhotos && pendingFacilitySurvey.newSubPhotos.length > 0) return true;
  var p = editingPhotoId ? photos.filter(function (x) { return x.id === editingPhotoId; })[0] : null;
  if (!p) return true;
  if ((p.subPhotos && p.subPhotos.length > 0) || p.fileName) return true;
  return p.isTextOnly !== true;
}

// [V05] 모달 속성 카드 1개를 제원 문자열로 변환 (미리보기와 저장이 같은 규칙 사용)
function serializePmAttrCard(card, container) {
  if (!card) return null;
  var type = card.getAttribute('data-type');
  var prefixIdUnique = card.getAttribute('data-prefix-id');
  var config = FACILITY_CONFIG[type] || null;
  var isSub = card.getAttribute('data-is-sub') === 'true';
  var formBody = card.querySelector('.attr-card-body') || card.querySelectorAll('div')[1] || card;

  // 전력주·통신주에 붙는 첫 번째 부시설물에만 /사진 한 번
  var photoSuffix = false;
  container = container || card.parentNode;
  if (isSub && container && isPoleFacilityType(container.getAttribute('data-base-type'))) {
    var firstCard = container.querySelector('.attr-card');
    photoSuffix = (firstCard === card) && pmSurveyHasPhoto();
  }

  var result = serializeFacilityForm(formBody, config || { title: type, fields: [] }, prefixIdUnique, { photoSuffix: photoSuffix });
  return { type: type, config: config, isSub: isSub, photoSuffix: photoSuffix, result: result };
}

// 개별 속성 카드(구분선, 타이틀, [X] 삭제 버튼 탑재)를 동적으로 생성하는 헬퍼 함수
function renderMultiAttributeCard(container, type, cachedVals, prefixIdUnique, forceIsSub) {
  // 전력주와 통신주는 캐드 전개 비대상 시설물이므로 속성 카드 노출을 원천 차단
  if (isPoleFacilityType(type)) return null;
  
  // [V05] 부시설물 판별: 앞에 카드가 있거나, 전력주·통신주에 붙는 경우, 또는 저장된 문자열이 '+'로 시작하는 경우
  var isSub = (forceIsSub === true) ||
    container.querySelectorAll('.attr-card').length > 0 ||
    isPoleFacilityType(container.getAttribute && container.getAttribute('data-base-type'));
  
  var card = document.createElement('div');
  card.className = 'attr-card';
  card.setAttribute('data-type', type);
  card.setAttribute('data-prefix-id', prefixIdUnique);
  card.setAttribute('data-is-sub', isSub ? 'true' : 'false');

  var header = document.createElement('div');
  header.className = 'attr-card-header';
  
  var title = document.createElement('span');
  title.className = 'attr-card-title';
  title.textContent = type + ' 제원 정보';
  
  var delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'attr-card-delete';
  delBtn.textContent = '×';
  delBtn.addEventListener('click', function () {
    if (confirm(type + ' 속성 폼을 삭제하시겠습니까?')) {
      var wasMain = card.getAttribute('data-is-sub') !== 'true';
      var parentList = card.parentNode;
      card.remove();
      // [V05] 주시설물 카드를 지우면 다음 카드를 주시설물로 승격 (입력값 유지, 지주·사진 항목 다시 표시)
      if (wasMain && parentList && !isPoleFacilityType(parentList.getAttribute && parentList.getAttribute('data-base-type'))) {
        var nextCard = parentList.querySelector('.attr-card');
        if (nextCard && nextCard.getAttribute('data-is-sub') === 'true') {
          var nType = nextCard.getAttribute('data-type');
          var nPrefix = nextCard.getAttribute('data-prefix-id');
          var nCfg = FACILITY_CONFIG[nType];
          var nBody = nextCard.querySelector('.attr-card-body');
          if (nCfg && nBody) {
            var keepVals = (serializeFacilityForm(nBody, nCfg, nPrefix) || {}).values || {};
            nextCard.setAttribute('data-is-sub', 'false');
            renderFacilityForm(nBody, nCfg, keepVals, nPrefix);
            nBody.querySelectorAll('input, select').forEach(function (el) {
              if (typeof window.updateAllPreviewsPM === 'function') {
                el.addEventListener('input', window.updateAllPreviewsPM);
                el.addEventListener('change', window.updateAllPreviewsPM);
              }
            });
          }
        }
      }
      // 전체 제원 미리보기 갱신 트리거
      var previewEl = document.getElementById('sw-spec-preview') || document.getElementById('pm-spec-preview');
      if (previewEl) {
        if (previewEl.id === 'pm-spec-preview') {
          if (typeof window.updateAllPreviewsPM === 'function') {
            window.updateAllPreviewsPM();
          }
        } else {
          if (typeof window.updateAllPreviews === 'function') {
            window.updateAllPreviews();
          }
        }
      }
    }
  });

  header.appendChild(title);
  header.appendChild(delBtn);
  card.appendChild(header);

  var formBody = document.createElement('div');
  formBody.className = 'attr-card-body';
  card.appendChild(formBody);
  container.appendChild(card);

  var config = FACILITY_CONFIG[type];
  if (!config) {
    config = {
      title: type,
      layer: '기타_T',
      prefix: type,
      fields: [
        { id: 'content', label: '내용 (직접 입력)', type: 'text', placeholder: '내용 입력', default: '' }
      ]
    };
  }

  renderFacilityForm(formBody, config, cachedVals, prefixIdUnique);
  return card;
}

// 다중 속성 일괄 제원 입력 바텀 시트 구현
// 선택한 도면 객체(블록 삽입점 또는 폴리선 최근접점)의 스냅 좌표 및 고유 그룹키(targetGroupKey) 통합 계산기
function resolveSnappedDxfTarget(item, fallbackDxfCoords) {
  var outX = (fallbackDxfCoords && typeof fallbackDxfCoords.x === 'number') ? fallbackDxfCoords.x : 0;
  var outY = (fallbackDxfCoords && typeof fallbackDxfCoords.y === 'number') ? fallbackDxfCoords.y : 0;
  var outGroupKey = null;

  if (item) {
    var feature = item.feature || null;
    if (item.bx != null && item.by != null && isFinite(parseFloat(item.bx)) && isFinite(parseFloat(item.by))) {
      outX = parseFloat(item.bx);
      outY = parseFloat(item.by);
    } else if (feature) {
      var fBx = feature.getProperty && feature.getProperty('blockInsertX');
      var fBy = feature.getProperty && feature.getProperty('blockInsertY');
      if (fBx != null && fBy != null && isFinite(parseFloat(fBx)) && isFinite(parseFloat(fBy))) {
        outX = parseFloat(fBx);
        outY = parseFloat(fBy);
      } else if (item.coord) {
        var backDxf = latLngToDxf(item.coord);
        if (backDxf) {
          outX = backDxf.x;
          outY = backDxf.y;
        }
      } else {
        var geom = feature.getGeometry && feature.getGeometry();
        if (geom && geom.getType && geom.getType() === 'Point') {
          var geomLatLng = geom.get();
          var ptDxf = latLngToDxf(geomLatLng);
          if (ptDxf) {
            outX = ptDxf.x;
            outY = ptDxf.y;
          }
        }
      }
    } else if (item.coord) {
      var coordDxf = latLngToDxf(item.coord);
      if (coordDxf) {
        outX = coordDxf.x;
        outY = coordDxf.y;
      }
    }

    outGroupKey = item.groupKey || (feature ? getFeatureGroupKey(feature) : null) || null;
  }

  if (!outGroupKey) {
    outGroupKey = findExactGroupKeyAtDxf(outX, outY);
  }

  return {
    x: outX,
    y: outY,
    targetGroupKey: outGroupKey
  };
}

// 다중 속성 일괄 제원 입력 바텀 시트 구현 (showPhotoModal과 단일 통합 엔진으로 연동하여 중복 제거 및 무결성 보장)
function showStreetlightInputForm(fileBlob, item, dxfCoords, latLng) {
  clearDomCache();
  var sheet = getEl('bottom-sheet-flow');
  if (sheet) sheet.classList.remove('active');

  var snapped = resolveSnappedDxfTarget(item, dxfCoords);
  var targetType = pendingFacilityType || (item && item.facilityType) || (item && item.type) || (item && item.name) || '일반시설물';
  var nextPhotoNum = getNextPhotoNumber();

  pendingFacilitySurvey = {
    isNew: true,
    x: snapped.x,
    y: snapped.y,
    targetGroupKey: snapped.targetGroupKey,
    facilityType: targetType,
    suggestedNum: nextPhotoNum,
    subPhotos: fileBlob ? [{ subIndex: 0, blob: fileBlob, file: fileBlob }] : []
  };
  pendingAddPosition = null;
  isNewPhotoPending = true;

  if (fileBlob) {
    var targetSize = getImageTargetSize();
    if (targetSize != null && pendingFacilitySurvey.subPhotos[0]) {
      var firstSubItem = pendingFacilitySurvey.subPhotos[0];
      firstSubItem._compressPromise = compressImage(fileBlob, targetSize).then(function (compressedBlob) {
        firstSubItem.blob = compressedBlob;
        firstSubItem._compressPromise = null;
      }).catch(function () {
        firstSubItem._compressPromise = null;
      });
    }
  }

  showPhotoModal(null);
}

function renderFacilityForm(container, config, cachedVals, prefixId) {
  if (!container || !config) return;
  container.innerHTML = '';
  container.style.display = 'flex';
  container.style.flexDirection = 'column';
  container.style.gap = '8px';

  // 1-2. 보라색 마커에 입력될 전체 제원 미리보기 필드 삽입 (수동 레이어 입력 필드는 제거됨)
  var previewGroup = document.createElement('div');
  previewGroup.className = 'form-group';
  previewGroup.style.background = '#F2F2F7';
  previewGroup.style.padding = '8px 12px';
  previewGroup.style.borderRadius = '8px';
  previewGroup.style.border = '1px solid #E5E5EA';
  previewGroup.style.display = 'none'; // 화면 중복 노출을 피하기 위해 보이지 않게 숨김 처리
  previewGroup.innerHTML = 
    '<label style="color:#5856D6; font-size:11px; margin-bottom:2px;">전체 제원 텍스트 미리보기</label>' +
    '<div id="' + prefixId + '-spec-preview" style="font-size:13px; font-weight:bold; color:#1C1C1E; word-break:break-all; min-height:16px;"></div>';
  container.appendChild(previewGroup);

  function updatePreview() {
    var previewEl = document.getElementById(prefixId + '-spec-preview');
    if (!previewEl) return;
    var result = serializeFacilityForm(container, config, prefixId);
    if (result) {
      previewEl.textContent = result.specText;
    }
  }

  // 부속시설물 여부 확인 (두 번째 이후 카드)
  var cardEl = container.parentNode;
  var isSub = false;
  if (cardEl && cardEl.getAttribute('data-is-sub') === 'true') {
    isSub = true;
  }

  // 2. 설정 테이블 필드 동적 생성 (datalist 통합 콤보박스 적용)
  var renderedFieldCount = 0;
  config.fields.forEach(function (field, idx) {
    // [사용자 요구사항] 부속시설물일 경우 지주 및 사진 항목 자동 생략
    if (isSub && (field.isSupport || field.isPhoto || /지주|사진/.test(field.label))) {
      return;
    }

    renderedFieldCount++;
    var group = document.createElement('div');
    group.className = 'form-group';

    var isPhotoField = field.isPhoto || field.label === '사진' || (field.options && field.options.indexOf('사진') !== -1 && (field.options.indexOf('삭제') !== -1 || field.options.indexOf('제외') !== -1 || field.options.indexOf('입력생략') !== -1));

    var val = '';
    // [V03] 강제 고정 규칙(신호등=측주, 새주소=현수식, 5종=부착, 표지판 특수고정, '기타' 삭제 등) 전면 해제!
    // 오직 동일 시설물(단독/부속 분리)의 직전 [저장] 값(cachedVals)을 1순위, 없으면 엑셀 기본값(field.default)을 정직하게 적용!
    var hasCache = !!(cachedVals && Object.prototype.hasOwnProperty.call(cachedVals, field.id) && cachedVals[field.id] !== undefined);
    var cachedVal = hasCache ? String(cachedVals[field.id]).trim() : '';

    if (hasCache) {
      if (cachedVal === '입력생략' || cachedVal === '옵션생략' || cachedVal === '--' || cachedVal === '선택' || cachedVal === '직접입력') {
        val = '';
      } else if (isPhotoField && (cachedVal === '양면' || cachedVal === '단면')) {
        val = '사진';
      } else {
        val = cachedVal; // '기타' 및 빈칸('') 포함 직전 [저장] 값 100% 보존
      }
    } else {
      val = (field.default !== undefined && field.default !== null) ? String(field.default).trim() : '';
      if (val === '입력생략' || val === '옵션생략' || val === '--' || val === '선택' || val === '직접입력') {
        val = '';
      }
      if (isPhotoField && !val) {
        val = '사진';
      }
    }

    var fieldLabel = field.label;
    var html = '<label>' + fieldLabel + '</label>';

    // 지능형 숫자형 필드 감지기
    var isNumericField = field.type === 'number' || field.isNumber || 
      /수량|높이|가로|세로|폭|경사|규격|각도|개수|갯수|차선|차로|연장/.test(field.label) ||
      /count|width|height|gradient|angle|spec|num|lane|length/.test(field.id);

    var inputId = prefixId + '-' + field.id;
    var listId = inputId + '-list';

    if (field.readonly) {
      html += '<input type="text" readonly id="' + inputId + '" value="' + val + '">';
      group.innerHTML = html;
      container.appendChild(group);
    } else {
      // 콤보 인풋 박스 생성 ('기타'는 실제 유효 데이터이므로 절대 지우지 않고 보존!)
      var strVal = String(val).trim();
      if (strVal === '선택' || strVal === '직접입력') strVal = '';

      var stepAttr = isNumericField ? ' inputmode="decimal"' : '';
      var placeholder = field.placeholder || (isPhotoField ? '사진 (또는 📋)' : (isNumericField ? '숫자 입력' : '직접 입력 (또는 📋 목록)'));
      var fieldKey = (config.title || config.layer || 'facility') + '_' + field.id;

      html += '<div class="combo-input-group">';
      html += '  <input type="text"' + stepAttr + ' id="' + inputId + '" class="combo-input" value="' + escapeHtml(strVal) + '" placeholder="' + placeholder + '">';
      html += '  <button type="button" id="' + inputId + '-btn" class="combo-list-btn" title="추천 목록 선택">📋</button>';
      html += '</div>';

      group.innerHTML = html;
      container.appendChild(group);

      var textInputEl = group.querySelector('input.combo-input');
      var listBtnEl = group.querySelector('button.combo-list-btn');

      var pivotLabel = (typeof FACILITY_PIVOT_CRITERIA !== 'undefined' ? FACILITY_PIVOT_CRITERIA[config.title] : null);
      var isPivotField = pivotLabel && (field.label === pivotLabel || field.label.indexOf(pivotLabel) !== -1);

      if (textInputEl && listBtnEl) {
        textInputEl.addEventListener('input', function () {
          updatePreview();
          if (typeof window.updateAllPreviews === 'function') window.updateAllPreviews();
          if (typeof window.updateAllPreviewsPM === 'function') window.updateAllPreviewsPM();
        });
        textInputEl.addEventListener('change', function () {
          updatePreview();
          if (typeof window.updateAllPreviews === 'function') window.updateAllPreviews();
          if (typeof window.updateAllPreviewsPM === 'function') window.updateAllPreviewsPM();
          if (isPivotField) {
            triggerPivotAttributesSync(container, config, prefixId, field.id, this.value.trim(), isSub);
          } else if (idx === 0 && /종류|분류|재질|형식|구분/.test(field.label)) {
            triggerSubAttributesReset(container, config, prefixId, this.value.trim(), isSub);
          }
        });
        textInputEl.addEventListener('focus', function () {
          if (!isNumericField) this.select();
        });

        listBtnEl.addEventListener('click', function () {
          var pivotFilter = null;
          var pivotLabel = (typeof FACILITY_PIVOT_CRITERIA !== 'undefined' ? FACILITY_PIVOT_CRITERIA[config.title] : null);
          var pivotField = null;
          if (pivotLabel && config.fields) {
            pivotField = config.fields.find(function (fld) {
              return fld.label === pivotLabel || fld.label.indexOf(pivotLabel) !== -1;
            });
          }

          var pivotVal = '';
          if (pivotField && container) {
            var pivotInput = container.querySelector('#' + prefixId + '-' + pivotField.id);
            if (pivotInput) {
              pivotVal = pivotInput.value.trim();
            }
          }

          if (pivotField && field.id !== pivotField.id && pivotVal && pivotVal !== '기타' && pivotVal !== '선택' && pivotVal !== '직접입력' && pivotVal !== '--') {
            pivotFilter = {
              pivotFieldId: pivotField.id,
              pivotVal: pivotVal
            };
          }

          var currentOpts = getFieldSuggestions(field.id, config, field.options, pivotFilter, isSub);
          openSuggestionPickerModal(inputId, field.label, currentOpts, fieldKey, function (chosenVal) {
            updatePreview();
            if (typeof window.updateAllPreviews === 'function') window.updateAllPreviews();
            if (typeof window.updateAllPreviewsPM === 'function') window.updateAllPreviewsPM();
            if (isPivotField) {
              triggerPivotAttributesSync(container, config, prefixId, field.id, chosenVal, isSub);
            } else if (idx === 0 && /종류|분류|재질|형식|구분/.test(field.label)) {
              triggerSubAttributesReset(container, config, prefixId, chosenVal, isSub);
            }
          });
        });
      }
    }

    // 신호등 종류가 '차량'인 경우 보행등 필드 숨기기
    if (config.title === '신호등' && (field.id === 'pedestrianType' || field.id === 'pedestrianCount')) {
      group.id = prefixId + '-group-' + field.id;
      var typeVal = cachedVals && cachedVals['type'] ? cachedVals['type'] : '차량';
      var pedTypeVal = cachedVals && cachedVals['pedestrianType'] ? cachedVals['pedestrianType'] : '보행등무';
      
      if (typeVal === '보행') {
        if (field.id === 'pedestrianCount') {
          group.style.display = (pedTypeVal !== '보행등무') ? 'flex' : 'none';
        } else {
          group.style.display = 'flex';
        }
      } else {
        group.style.display = 'none';
      }
    }

    // 도로표지 내용 필드 항상 노출
    if (config.title === '도로표지' && field.id === 'content') {
      group.id = prefixId + '-group-content';
      group.style.display = 'flex';
    }

    // 이벤트 리스너 바인딩 (동적 필드 제어용)
    var inputEl = group.querySelector('input.combo-input');
    if (!field.readonly && inputEl) {
      // 동적 필드 제어 (신호등 종류 변경 시)
      if (config.title === '신호등' && field.id === 'type') {
        var handleTypeChange = function () {
          var showPed = this.value.trim() === '보행';
          var pedTypeGrp = document.getElementById(prefixId + '-group-pedestrianType');
          var pedCountGrp = document.getElementById(prefixId + '-group-pedestrianCount');
          var pedTypeEl = document.getElementById(prefixId + '-pedestrianType');
          var pedTypeVal = pedTypeEl ? pedTypeEl.value.trim() : '보행등무';
          
          if (pedTypeGrp) pedTypeGrp.style.display = showPed ? 'flex' : 'none';
          if (pedCountGrp) pedCountGrp.style.display = (showPed && pedTypeVal !== '보행등무') ? 'flex' : 'none';
          updatePreview();
        };
        inputEl.addEventListener('input', handleTypeChange);
        inputEl.addEventListener('change', handleTypeChange);
      }

      // 동적 필드 제어 (신호등 보행등 구분 변경 시)
      if (config.title === '신호등' && field.id === 'pedestrianType') {
        var handlePedChange = function () {
          var pedCountGrp = document.getElementById(prefixId + '-group-pedestrianCount');
          if (pedCountGrp) {
            pedCountGrp.style.display = (this.value.trim() !== '보행등무') ? 'flex' : 'none';
          }
          updatePreview();
        };
        inputEl.addEventListener('input', handlePedChange);
        inputEl.addEventListener('change', handlePedChange);
      }

      // 도로표지 방향 변경 시 미리보기만 동기화
      if (config.title === '도로표지' && field.id === 'direction') {
        var handleDirChange = function () {
          updatePreview();
        };
        inputEl.addEventListener('input', handleDirChange);
        inputEl.addEventListener('change', handleDirChange);
      }
    }
  });

  if (renderedFieldCount === 0) {
    var emptyNotice = document.createElement('div');
    emptyNotice.style.fontSize = '12px';
    emptyNotice.style.color = '#6b7280';
    emptyNotice.style.padding = '6px 4px';
    emptyNotice.textContent = '추가 입력 항목 없음 (접두어만 기록)';
    container.appendChild(emptyNotice);
  }

  // 초기 렌더링 시점에 미리보기 1회 업데이트
  updatePreview();
}

// 동적 시설물 폼 데이터 취득 및 직렬화
// [V05] opts.photoSuffix: 전력주·통신주 첫 번째 부시설물일 때 끝에 '/사진' 추가
function serializeFacilityForm(container, config, prefixId, opts) {
  var res = serializeFacilityFormCore(container, config, prefixId);
  if (res && opts && opts.photoSuffix && res.specText) {
    var sp = String(res.specText).split('/');
    if (sp[sp.length - 1] !== '사진') res.specText = res.specText + '/사진';
  }
  return res;
}

function serializeFacilityFormCore(container, config, prefixId) {
  if (!container || !config) return null;
  var vals = {};

  config.fields.forEach(function (field) {
    var el = document.getElementById(prefixId + '-' + field.id);
    var etcEl = document.getElementById(prefixId + '-' + field.id + '-etc');
    var val = '';
    var isSelectEmpty = false;
    if (el) {
      if (el.tagName === 'SELECT') {
        if (el.value === '직접입력' && etcEl) {
          val = etcEl.value.trim();
        } else {
          val = el.value.trim();
          if (el.value === '--') {
            isSelectEmpty = true;
          }
        }
      } else {
        val = el.value.trim();
      }
    }

    // [방안 A 표준화] 사용자가 '입력생략'을 선택했거나 빈칸으로 비운 경우, 빈칸('')으로 통일하여 누락 없이 메타데이터(vals)에 보존
    // ※ '기타'는 실제 데이터이므로 절대 빈칸으로 치환하지 않고 값 그대로 보존!
    if (val === '' || val === '--' || val === '직접입력' || val === '입력생략' || val === '삭제' || val === '제외' || val === '미표기' || val === '없음' || val === '선택' || val === '옵션생략') {
      val = '';
    }
    vals[field.id] = val;
  });

  var customLayerInput = document.getElementById(prefixId + '-custom-layer');
  var finalLayer = (customLayerInput && customLayerInput.value.trim()) ? customLayerInput.value.trim() : config.layer;

  // 부속시설물 여부 확인
  var cardEl = (container.closest ? container.closest('.attr-card') : null) || container.parentNode;
  var isSub = false;
  if (cardEl && cardEl.getAttribute && cardEl.getAttribute('data-is-sub') === 'true') {
    isSub = true;
  } else if (prefixId && (prefixId.indexOf('-attr-') >= 0 || prefixId.startsWith('sw-attr-') || prefixId.startsWith('pm-attr-'))) {
    isSub = true;
  }

  // 제원 조립 처리 (포맷 규칙: 접두어 필수 포함, 부속시설물일 경우 앞에 + 자동 첨부)
  var prefixWord = (config.prefix !== undefined && config.prefix !== '') ? config.prefix : config.title;
  if (isSub && prefixWord) {
    if (!prefixWord.startsWith('+')) {
      prefixWord = '+' + prefixWord;
    }
  }

  // [주시설물 가로등(보안등) 방안 C 순서 전개]
  // 규격: 가등 / 종류 / 재질 / 형태 / 광원 / 높이 / 암길이 / +보안등 / 부착형태 / 부착광원 / 사진
  // 예: 가등/원형/철재/가오스형/LED/10.0/1.7/+보안등/가오스형/LED/사진 (한 줄로 표기)
  if (config.title === '가로등(보안등)') {
    var partsList = [prefixWord || '가등'];
    
    // 1. 종류, 재질 (f_1, f_2)
    ['f_1', 'f_2'].forEach(function(fid) {
      var v = vals[fid] ? String(vals[fid]).trim() : '';
      if (v && v !== '--' && v !== '입력생략' && v !== '선택' && v !== '삭제' && v !== '제외') partsList.push(v);
    });
    
    // 2. 가로등 본체 형태, 광원 (f_3, f_4)
    ['f_3', 'f_4'].forEach(function(fid) {
      var v = vals[fid] ? String(vals[fid]).trim() : '';
      if (v && v !== '--' && v !== '입력생략' && v !== '선택' && v !== '삭제' && v !== '제외') partsList.push(v);
    });

    // 3. 높이, 암길이 (f_5, f_6)
    var vH = vals['f_5'] ? String(vals['f_5']).trim() : '';
    if (vH && vH !== '--' && vH !== '입력생략' && vH !== '선택' && vH !== '삭제' && vH !== '제외') partsList.push(vH);

    var vArm = vals['f_6'] ? String(vals['f_6']).trim() : '';
    if (vArm && vArm !== '--' && vArm !== '입력생략' && vArm !== '선택' && vArm !== '삭제' && vArm !== '제외') {
      partsList.push(vArm.replace(/^\/+/, ''));
    }

    // 4. 보안등유무 (+보안등) (f_7)
    var vSec = vals['f_7'] ? String(vals['f_7']).trim() : '';
    if (vSec && vSec !== '--' && vSec !== '입력생략' && vSec !== '선택' && vSec !== '삭제' && vSec !== '제외' && vSec !== '없음') {
      partsList.push(vSec);
    }

    // 5. 부착 보안등 형태, 광원 (f_8, f_9)
    ['f_8', 'f_9'].forEach(function(fid) {
      var v = vals[fid] ? String(vals[fid]).trim() : '';
      if (v && v !== '--' && v !== '입력생략' && v !== '선택' && v !== '삭제' && v !== '제외') partsList.push(v);
    });

    // 6. 사진 (f_10)
    var vPhoto = vals['f_10'] ? String(vals['f_10']).trim() : '';
    if (vPhoto === '사진' || vPhoto === '입력') partsList.push('사진');

    return {
      layer: finalLayer,
      specText: partsList.join('/'),
      values: vals
    };
  }

  var parts = [];
  if (prefixWord) {
    parts.push(prefixWord);
  }

  var specText = '';

  // [V05] PC 편집기와 동일한 공통 조립기(FacilitySpecEngine) 사용 → '*높이' 결합 등 결과 100% 일치
  if (config.fields && config.fields.length > 0 && window.FacilitySpecEngine && typeof window.FacilitySpecEngine.serialize === 'function') {
    var engVals = {};
    config.fields.forEach(function (field) {
      var v = vals[field.id];
      if ((field.isPhoto || field.label === '사진') && v === '입력') v = '사진';
      engVals[field.id] = v;
    });
    specText = window.FacilitySpecEngine.serialize(config.title || '', engVals, { config: config, isSub: isSub });
  } else if (config.fields && config.fields.length > 0) {
    config.fields.forEach(function (field) {
      // 고정 레이어명 필드(name)는 직렬화에서 생략
      if (field.id === 'name') return;

      // [사용자 요구사항] 부속시설물일 경우 지주 및 사진 항목 자동 제외
      if (isSub && (field.isSupport || field.isPhoto || /지주|사진/.test(field.label))) {
        return;
      }

      var fieldVal = vals[field.id];
      if (fieldVal === undefined || fieldVal === null) return;
      fieldVal = String(fieldVal).trim();

      // [사용자 요구사항] 공란/빈칸('') 또는 '입력생략' 시 도면 조립에서 완전히 생략(skip)!
      // 레거시 기호('--', '삭제', '제외', '미표기', '없음', '선택')도 빈칸 취급하여 생략하되, '기타'는 실제 데이터이므로 생략하지 않고 전개!
      if (fieldVal === '' || fieldVal === '입력생략' || fieldVal === '삭제' || fieldVal === '제외' || fieldVal === '미표기' || fieldVal === '없음' || fieldVal === '--' || fieldVal === '선택') {
        return;
      }

      // 사진 필드일 경우 '입력'을 캐드 표준 형식인 '사진'으로 전개
      if ((field.isPhoto || field.label === '사진') && fieldVal === '입력') {
        fieldVal = '사진';
      }

      parts.push(fieldVal);
    });
    specText = parts.join('/');
  } else {
    specText = prefixWord || config.title;
  }

  // 통신주 및 전력주(체신주)는 오해 방지를 위해 미리보기 텍스트를 전개 제외로 표시
  if (config.title === '통신주' || config.title === '전력주') {
    specText = config.title + '(캐드제외)';
  }

  // [V03] 미리보기/조회 시에는 lastSpecs를 절대 갱신하지 않음 (오직 [저장] 버튼 클릭 시에만 갱신)
  return {
    layer: finalLayer,
    specText: specText,
    values: vals
  };
}

// HTML 특수문자 에스케이프 처리용 헬퍼 함수
function escapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// 점(P)과 선분(A-B) 사이의 최인접 점 좌표 및 최단 미터 거리 계산 헬퍼 함수
function getClosestPointOnSegment(p, a, b) {
  var lat1 = typeof a.lat === 'function' ? a.lat() : a.lat;
  var lng1 = typeof a.lng === 'function' ? a.lng() : a.lng;
  var lat2 = typeof b.lat === 'function' ? b.lat() : b.lat;
  var lng2 = typeof b.lng === 'function' ? b.lng() : b.lng;
  var latP = typeof p.lat === 'function' ? p.lat() : p.lat;
  var lngP = typeof p.lng === 'function' ? p.lng() : p.lng;

  var latRad = (latP * Math.PI) / 180;
  var metersPerDegLat = 111320;
  var metersPerDegLng = 111320 * Math.cos(latRad);

  var ax = lng1 * metersPerDegLng;
  var ay = lat1 * metersPerDegLat;
  var bx = lng2 * metersPerDegLng;
  var by = lat2 * metersPerDegLat;
  var px = lngP * metersPerDegLng;
  var py = latP * metersPerDegLat;

  var dx = bx - ax;
  var dy = by - ay;
  if (dx === 0 && dy === 0) {
    return {
      latLng: a,
      distance: getLatLngDistanceM(p, a)
    };
  }

  var t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy);
  t = Math.max(0, Math.min(1, t));

  var closestLng = (ax + t * dx) / metersPerDegLng;
  var closestLat = (ay + t * dy) / metersPerDegLat;
  var closestLatLng = new google.maps.LatLng(closestLat, closestLng);

  return {
    latLng: closestLatLng,
    distance: getLatLngDistanceM(p, closestLatLng)
  };
}

function getDistanceToSegmentM(p, a, b) {
  return getClosestPointOnSegment(p, a, b).distance;
}

function getLatLngDistanceM(p1, p2) {
  if (!p1 || !p2) return Infinity;
  var lat1 = typeof p1.lat === 'function' ? p1.lat() : p1.lat;
  var lng1 = typeof p1.lng === 'function' ? p1.lng() : p1.lng;
  var lat2 = typeof p2.lat === 'function' ? p2.lat() : p2.lat;
  var lng2 = typeof p2.lng === 'function' ? p2.lng() : p2.lng;

  var R = 6371000; // 지구 반지름 (m)
  var dLat = ((lat2 - lat1) * Math.PI) / 180;
  var dLng = ((lng2 - lng1) * Math.PI) / 180;
  var aVal =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  var c = 2 * Math.atan2(Math.sqrt(aVal), Math.sqrt(1 - aVal));
  return R * c;
}

function isDxfEntityStandaloneTextByGroupKey(gKey) {
  if (!gKey || gKey.indexOf('ent_') !== 0) return false;
  var entIdx = parseInt(gKey.substring(4), 10);
  if (entIdx >= 0 && dxfData && Array.isArray(dxfData.entities) && dxfData.entities[entIdx]) {
    var t = String(dxfData.entities[entIdx].type || '').toUpperCase();
    if (t === 'TEXT' || t === 'MTEXT' || t === 'ATTDEF' || t === 'ATTRIB') return true;
  }
  return false;
}

function isDxfFeatureHiddenOrExcluded(feature, gKey, geomType, onlyScreenVisible) {
  if (onlyScreenVisible) {
    if (map && typeof map.getZoom === 'function' && map.getZoom() < DXF_RENDER_MIN_ZOOM) {
      return true;
    }
    if (geomType === 'Point' && !dxfTextVisible) {
      return true;
    }
  }
  if (feature && feature.getProperty && feature.getProperty('visible') === false) {
    return true;
  }
  if (gKey && dxfData && Array.isArray(dxfData.entities)) {
    var entIdx = -1;
    if (gKey.indexOf('insert_') === 0) {
      entIdx = parseInt(gKey.substring(7), 10);
    } else if (gKey.indexOf('ent_') === 0) {
      entIdx = parseInt(gKey.substring(4), 10);
    }
    if (entIdx >= 0 && dxfData.entities[entIdx]) {
      var ent = dxfData.entities[entIdx];
      if (ent.visible === false || ent.inPaperSpace === true) return true;
    }
  }
  return false;
}

function resolveParentBlockInfo(gKey, fallbackLayer, fallbackBlockName, fallbackBx, fallbackBy) {
  var outLayer = fallbackLayer || '';
  var outBlock = fallbackBlockName || '';
  var outBx = fallbackBx != null ? parseFloat(fallbackBx) : null;
  var outBy = fallbackBy != null ? parseFloat(fallbackBy) : null;

  if (gKey && gKey.indexOf('insert_') === 0) {
    var entIdx = parseInt(gKey.substring(7), 10);
    if (entIdx >= 0 && dxfData && Array.isArray(dxfData.entities) && dxfData.entities[entIdx]) {
      var ent = dxfData.entities[entIdx];
      if (ent.layer && String(ent.layer).trim() !== '' && String(ent.layer).trim() !== '0') {
        outLayer = String(ent.layer).trim();
      } else if (!outLayer && ent.layer) {
        outLayer = String(ent.layer).trim();
      }
      if (ent.name && String(ent.type || '').toUpperCase() === 'INSERT') {
        var topBlockName = String(ent.name).trim();
        outBlock = topBlockName;
        // 중첩 블록 조각 대신 최상위 블록의 실제 월드 삽입점(blockInsertX/Y) 우선 확보
        var rawList = dxfRawGroupMap && dxfRawGroupMap[gKey];
        if (rawList && rawList.length > 0) {
          for (var rIdx = 0; rIdx < rawList.length; rIdx++) {
            var rp = rawList[rIdx] && rawList[rIdx].properties;
            if (rp && rp.blockName === topBlockName && rp.blockInsertX != null && rp.blockInsertY != null) {
              outBx = parseFloat(rp.blockInsertX);
              outBy = parseFloat(rp.blockInsertY);
              break;
            }
          }
        }
      }
    }
  }
  return {
    layer: outLayer,
    blockName: outBlock,
    bx: (outBx != null && isFinite(outBx)) ? outBx : null,
    by: (outBy != null && isFinite(outBy)) ? outBy : null
  };
}

function getMatchingFacilitiesForItem(item) {
  if (!item) return [];
  var matched = getMatchingFacilities(item.name, item.layer);
  if (matched.length === 0 && (item.rawBlockName || item.rawLayer)) {
    matched = getMatchingFacilities(item.rawBlockName || item.name, item.rawLayer || item.layer);
  }
  return matched;
}

function findNearbyFacilities(latLng, maxDistM, options) {
  if (!map || !map.data) return [];
  var excludeTextAndHidden = !!(options && options.excludeTextAndHidden);
  
  var list = [];
  var candidates = [];
  
  // 공간 인덱스가 아직 빌드되지 않은 경우 초기화
  if (!spatialIndex) {
    buildSpatialIndex();
  }
  if (excludeTextAndHidden && typeof map.getZoom === 'function' && map.getZoom() < DXF_RENDER_MIN_ZOOM) {
    return [];
  }
  
  var lat = typeof latLng.lat === 'function' ? latLng.lat() : latLng.lat;
  var lng = typeof latLng.lng === 'function' ? latLng.lng() : latLng.lng;
  
  // 검색 반경을 위경도 도(degree) 단위로 대략적 변환 (안전 마진 포함)
  var latBuffer = maxDistM / 111320;
  var lngBuffer = maxDistM / (111320 * Math.cos((lat * Math.PI) / 180));
  
  var startLatCell = Math.floor((lat - latBuffer) / spatialIndexCellSize);
  var endLatCell = Math.floor((lat + latBuffer) / spatialIndexCellSize);
  var startLngCell = Math.floor((lng - lngBuffer) / spatialIndexCellSize);
  var endLngCell = Math.floor((lng + lngBuffer) / spatialIndexCellSize);
  
  // 중복 제거 및 바운딩 박스 1차 고속 필터링 후, 근접 후보에 한해서만 지연 Feature 객체 획득
  var seenIds = {};
  var minCandLat = lat - latBuffer;
  var maxCandLat = lat + latBuffer;
  var minCandLng = lng - lngBuffer;
  var maxCandLng = lng + lngBuffer;

  function collectCandidateRaw(rawFeat) {
    if (!rawFeat) return;
    var fid = rawFeat._fid;
    if (!fid || seenIds[fid]) return;
    seenIds[fid] = true;

    if (excludeTextAndHidden) {
      if (isStandaloneRawDxfTextFeature(rawFeat)) return;
      var rawGKey = rawFeat._groupKey || (rawFeat.properties && rawFeat.properties._groupKey) || null;
      if (isDxfEntityStandaloneTextByGroupKey(rawGKey)) return;
      var rawGType = rawFeat.geometry && rawFeat.geometry.type;
      if (rawGType === 'Point' && !dxfTextVisible) return;
    }

    var b = rawFeat._bounds || getRawFeatureLatLngBounds(rawFeat);
    if (b) {
      if (b.maxLat < minCandLat || b.minLat > maxCandLat || b.maxLng < minCandLng || b.minLng > maxCandLng) {
        return; // 반경 바깥 도형은 Google Feature 생성 없이 0.0001ms 즉시 스킵!
      }
    }
    var gFeat = rawFeat._gFeature || ensureRawFeatureMaterializedOffMap(rawFeat);
    if (gFeat) {
      candidates.push(gFeat);
    }
  }

  for (var latCell = startLatCell; latCell <= endLatCell; latCell++) {
    for (var lngCell = startLngCell; lngCell <= endLngCell; lngCell++) {
      var key = latCell + ',' + lngCell;
      var cellFeatures = spatialIndex[key];
      if (cellFeatures) {
        for (var cIdx = 0; cIdx < cellFeatures.length; cIdx++) {
          collectCandidateRaw(cellFeatures[cIdx]);
        }
      }
    }
  }
  if (spatialIndexOversize && spatialIndexOversize.length > 0) {
    for (var oIdx = 0; oIdx < spatialIndexOversize.length; oIdx++) {
      collectCandidateRaw(spatialIndexOversize[oIdx]);
    }
  }
  
  var byGroupMap = {};

  // 후보군에 대해서만 거리 연산 실행 (전체 순회 대비 속도 비약적 향상)
  candidates.forEach(function (feature) {
    var geom = feature.getGeometry && feature.getGeometry();
    if (!geom || !geom.getType) return;
    var type = geom.getType();
    var gKey = getFeatureGroupKey(feature);

    if (excludeTextAndHidden) {
      if (isStandaloneDxfTextFeature(feature) || isDxfEntityStandaloneTextByGroupKey(gKey)) return;
      if (isDxfFeatureHiddenOrExcluded(feature, gKey, type, true)) return;
    }

    var dist = Infinity;
    var coords = [];

    if (type === 'Point') {
      var pt = geom.get();
      dist = getLatLngDistanceM(latLng, pt);
      coords.push(pt);
    } else if (type === 'LineString') {
      var arr = geom.getArray();
      var bestPt = null;
      for (var idx = 0; idx < arr.length - 1; idx++) {
        var res = getClosestPointOnSegment(latLng, arr[idx], arr[idx + 1]);
        if (res.distance < dist) {
          dist = res.distance;
          bestPt = res.latLng;
        }
      }
      if (bestPt) coords.push(bestPt);
      else coords = arr;
    } else if (type === 'Polygon') {
      var path = geom.getAt(0);
      if (path && path.getArray) {
        var arr = path.getArray();
        var bestPt = null;
        for (var idx = 0; idx < arr.length; idx++) {
          var nextIdx = (idx + 1) % arr.length;
          var res = getClosestPointOnSegment(latLng, arr[idx], arr[nextIdx]);
          if (res.distance < dist) {
            dist = res.distance;
            bestPt = res.latLng;
          }
        }
        if (bestPt) coords.push(bestPt);
        else coords = arr;
      }
    }

    if (dist <= maxDistM) {
      var rawLayerName = feature.getProperty('layer') || '';
      var rawBlockName = feature.getProperty('blockName') || '';
      var rawBx = feature.getProperty('blockInsertX');
      var rawBy = feature.getProperty('blockInsertY');
      var resolved = resolveParentBlockInfo(gKey, rawLayerName, rawBlockName, rawBx, rawBy);
      var layerName = resolved.layer;
      var blockName = resolved.blockName;
      var name = blockName || layerName || '알 수 없는 시설물';
      var closestCoord = coords[0] || latLng;

      // 객체 그룹(groupKey) 기준 최단 거리 및 최근접 스냅 지점으로 정확히 중복 통합
      if (gKey) {
        var prevItem = byGroupMap[gKey];
        if (!prevItem) {
          var newItem = {
            name: name,
            layer: layerName,
            blockName: blockName,
            rawLayer: rawLayerName,
            rawBlockName: rawBlockName,
            groupKey: gKey,
            distance: dist,
            feature: feature,
            coord: closestCoord,
            bx: resolved.bx,
            by: resolved.by
          };
          byGroupMap[gKey] = newItem;
          list.push(newItem);
        } else if (dist < prevItem.distance) {
          prevItem.distance = dist;
          prevItem.coord = closestCoord;
          prevItem.feature = feature;
          if (!prevItem.rawLayer && rawLayerName) prevItem.rawLayer = rawLayerName;
          if (!prevItem.rawBlockName && rawBlockName) prevItem.rawBlockName = rawBlockName;
        }
      } else {
        list.push({
          name: name,
          layer: layerName,
          blockName: blockName,
          rawLayer: rawLayerName,
          rawBlockName: rawBlockName,
          groupKey: null,
          distance: dist,
          feature: feature,
          coord: closestCoord,
          bx: resolved.bx,
          by: resolved.by
        });
      }
    }
  });

  list.sort(function (a, b) { return a.distance - b.distance; });
  return list;
}

function showStreetlightBottomSheet(list, dxfCoords, latLng) {
  isCameraCapturing = false;
  var sheet = getEl('bottom-sheet-flow');
  var content = getEl('bottom-sheet-content');
  var title = getEl('bottom-sheet-title');
  var closeBtn = document.getElementById('bottom-sheet-close');
  if (!sheet || !content) return;

  var hasDetectedObjects = !!(list && list.length > 0);

  if (hasDetectedObjects) {
    if (title) title.textContent = '🔍 감지된 도면 객체';
    content.innerHTML = '';

    var sectionTitle = document.createElement('div');
    sectionTitle.style.fontSize = '12px';
    sectionTitle.style.fontWeight = 'bold';
    sectionTitle.style.color = '#555';
    sectionTitle.style.marginBottom = '8px';
    sectionTitle.textContent = '거리순 · 빨간색: 엑셀 미등록';
    content.appendChild(sectionTitle);

    list.forEach(function (item) {
      var matchedFacilities = getMatchingFacilitiesForItem(item);

      if (matchedFacilities.length > 0) {
        // 1) 엑셀에 등록된 레이어/시설물: 기존 카드 디자인 그대로 표시
        matchedFacilities.forEach(function (facType) {
          var card = document.createElement('div');
          card.className = 'facility-list-item';
          card.style.display = 'flex';
          card.style.flexDirection = 'column';
          card.style.gap = '8px';
          card.style.padding = '10px 12px';
          card.style.marginBottom = '8px';
          card.style.background = '#f9f9fb';
          card.style.border = '1px solid #e5e5ea';
          card.style.borderRadius = '8px';

          var infoDiv = document.createElement('div');
          infoDiv.style.display = 'flex';
          infoDiv.style.justifyContent = 'space-between';
          infoDiv.style.alignItems = 'center';

          var nameSpan = document.createElement('span');
          nameSpan.style.fontWeight = 'bold';
          nameSpan.style.fontSize = '14px';
          nameSpan.style.color = '#1c1c1e';
          nameSpan.textContent = facType;

          var subSpan = document.createElement('span');
          subSpan.style.fontSize = '11px';
          subSpan.style.color = '#8e8e93';
          subSpan.textContent = (item.layer || item.rawLayer || '') + ' (' + item.distance.toFixed(1) + 'm)';

          infoDiv.appendChild(nameSpan);
          infoDiv.appendChild(subSpan);
          card.appendChild(infoDiv);

          // 액션 버튼 영역 (📷 사진촬영 vs 📝 글자만)
          var actRow = document.createElement('div');
          actRow.style.display = 'flex';
          actRow.style.gap = '8px';

          var photoBtn = document.createElement('button');
          photoBtn.type = 'button';
          photoBtn.className = 'btn';
          photoBtn.style.flex = '1';
          photoBtn.style.padding = '8px 4px';
          photoBtn.style.fontSize = '12px';
          photoBtn.style.fontWeight = 'bold';
          photoBtn.style.background = '#007AFF';
          photoBtn.style.color = '#fff';
          photoBtn.style.border = 'none';
          photoBtn.style.borderRadius = '6px';
          photoBtn.style.cursor = 'pointer';
          photoBtn.innerHTML = '📷 사진촬영';
          photoBtn.onclick = function (e) {
            e.stopPropagation();
            var customItem = Object.assign({}, item, { type: facType, name: facType });
            triggerStreetlightCamera(customItem, dxfCoords, latLng);
          };

          var textBtn = document.createElement('button');
          textBtn.type = 'button';
          textBtn.className = 'btn';
          textBtn.style.flex = '1';
          textBtn.style.padding = '8px 4px';
          textBtn.style.fontSize = '12px';
          textBtn.style.fontWeight = 'bold';
          textBtn.style.background = '#5856D6';
          textBtn.style.color = '#fff';
          textBtn.style.border = 'none';
          textBtn.style.borderRadius = '6px';
          textBtn.style.cursor = 'pointer';
          textBtn.innerHTML = '📝 글자만';
          textBtn.onclick = function (e) {
            e.stopPropagation();
            var customItem = Object.assign({}, item, { type: facType, name: facType });
            triggerStreetlightTextOnly(customItem, dxfCoords, latLng);
          };

          actRow.appendChild(photoBtn);
          actRow.appendChild(textBtn);
          card.appendChild(actRow);

          content.appendChild(card);
        });
      } else {
        // 2) [V04 방안 2] 엑셀에 없는 도면 레이어/블록 객체: 빨간색으로 표시 + [📷 일반사진] / [📋 시설물 선택]
        var card = document.createElement('div');
        card.className = 'facility-list-item';
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '8px';
        card.style.padding = '10px 12px';
        card.style.marginBottom = '8px';
        card.style.background = '#fff5f5';
        card.style.border = '1px solid #fca5a5';
        card.style.borderRadius = '8px';

        var infoDiv = document.createElement('div');
        infoDiv.style.display = 'flex';
        infoDiv.style.justifyContent = 'space-between';
        infoDiv.style.alignItems = 'center';
        infoDiv.style.gap = '8px';

        var dispLayer = item.layer || item.rawLayer || '';
        var dispBlock = item.blockName || '';
        if (dispBlock && (dispBlock.charAt(0) === '*' || /^A\$C/i.test(dispBlock))) {
          dispBlock = '';
        }
        var isBlockObj = (item.bx != null && item.by != null) || (item.groupKey && item.groupKey.indexOf('insert_') === 0);
        var mainRedLabel = (dispLayer && dispLayer !== '0')
          ? dispLayer
          : (dispBlock || dispLayer || '미등록 레이어');
        var subRedLabel = isBlockObj
          ? ((dispBlock && dispBlock !== mainRedLabel ? '블록: ' + dispBlock + ' ' : '블록 ') + '(' + item.distance.toFixed(1) + 'm)')
          : ('폴리선/도형 (' + item.distance.toFixed(1) + 'm)');

        var nameSpan = document.createElement('span');
        nameSpan.style.fontWeight = 'bold';
        nameSpan.style.fontSize = '14px';
        nameSpan.style.color = '#dc2626';
        nameSpan.style.wordBreak = 'break-all';
        nameSpan.textContent = mainRedLabel;

        var subSpan = document.createElement('span');
        subSpan.style.fontSize = '11px';
        subSpan.style.color = '#b91c1c';
        subSpan.style.whiteSpace = 'nowrap';
        subSpan.textContent = subRedLabel;

        infoDiv.appendChild(nameSpan);
        infoDiv.appendChild(subSpan);
        card.appendChild(infoDiv);

        var actRow = document.createElement('div');
        actRow.style.display = 'flex';
        actRow.style.gap = '8px';

        var genPhotoBtn = document.createElement('button');
        genPhotoBtn.type = 'button';
        genPhotoBtn.className = 'btn';
        genPhotoBtn.style.flex = '1';
        genPhotoBtn.style.padding = '8px 4px';
        genPhotoBtn.style.fontSize = '12px';
        genPhotoBtn.style.fontWeight = 'bold';
        genPhotoBtn.style.background = '#0284c7';
        genPhotoBtn.style.color = '#fff';
        genPhotoBtn.style.border = 'none';
        genPhotoBtn.style.borderRadius = '6px';
        genPhotoBtn.style.cursor = 'pointer';
        genPhotoBtn.innerHTML = '📷 일반사진';
        genPhotoBtn.onclick = function (e) {
          e.stopPropagation();
          triggerObjectGeneralPhotoCamera(item, dxfCoords, latLng);
        };

        var facSelectBtn = document.createElement('button');
        facSelectBtn.type = 'button';
        facSelectBtn.className = 'btn';
        facSelectBtn.style.flex = '1';
        facSelectBtn.style.padding = '8px 4px';
        facSelectBtn.style.fontSize = '12px';
        facSelectBtn.style.fontWeight = 'bold';
        facSelectBtn.style.background = '#5856D6';
        facSelectBtn.style.color = '#fff';
        facSelectBtn.style.border = 'none';
        facSelectBtn.style.borderRadius = '6px';
        facSelectBtn.style.cursor = 'pointer';
        facSelectBtn.innerHTML = '📋 시설물 선택';
        facSelectBtn.onclick = function (e) {
          e.stopPropagation();
          openFacilitySelectModal(dxfCoords, latLng, item);
        };

        actRow.appendChild(genPhotoBtn);
        actRow.appendChild(facSelectBtn);
        card.appendChild(actRow);

        content.appendChild(card);
      }
    });
  } else {
    if (title) title.textContent = '📍 기능 선택';
    content.innerHTML = '<p style="font-size:13px; color:#666; margin:0 0 10px 0;">수행할 기능을 선택하세요.</p>';

    // 가로 정렬을 위한 컨테이너 생성 (시설물 선택 / 사진 촬영 / 문자 삽입 3버튼 가로 평행 배치)
    var btnRow = document.createElement('div');
    btnRow.style.display = 'flex';
    btnRow.style.gap = '6px';
    btnRow.style.marginBottom = '12px';

    // 1. 시설물 선택 고정 메뉴 (다크 시설물 리스트 모달 즉시 오픈)
    var facilitySelectDiv = document.createElement('div');
    facilitySelectDiv.className = 'facility-list-item';
    facilitySelectDiv.style.flex = '1';
    facilitySelectDiv.style.minWidth = '0';
    facilitySelectDiv.style.margin = '0';
    facilitySelectDiv.style.padding = '10px 4px';
    facilitySelectDiv.style.fontSize = '12px';
    facilitySelectDiv.style.whiteSpace = 'nowrap';
    facilitySelectDiv.style.background = '#ede9fe';
    facilitySelectDiv.style.fontWeight = 'bold';
    facilitySelectDiv.style.color = '#4338ca';
    facilitySelectDiv.style.textAlign = 'center';
    facilitySelectDiv.textContent = '📋 시설물 선택';
    facilitySelectDiv.addEventListener('click', function () {
      openFacilitySelectModal(dxfCoords, latLng, null);
    });
    btnRow.appendChild(facilitySelectDiv);

    // 2. 사진 촬영 고정 메뉴 (바텀시트 즉시 닫고 동기 카메라 실행)
    var generalPhotoDiv = document.createElement('div');
    generalPhotoDiv.className = 'facility-list-item';
    generalPhotoDiv.style.flex = '1';
    generalPhotoDiv.style.minWidth = '0';
    generalPhotoDiv.style.margin = '0';
    generalPhotoDiv.style.padding = '10px 4px';
    generalPhotoDiv.style.fontSize = '12px';
    generalPhotoDiv.style.whiteSpace = 'nowrap';
    generalPhotoDiv.style.background = '#e3f2fd';
    generalPhotoDiv.style.fontWeight = 'bold';
    generalPhotoDiv.style.color = '#0d47a1';
    generalPhotoDiv.style.textAlign = 'center';
    generalPhotoDiv.textContent = '📷 사진 촬영';
    generalPhotoDiv.addEventListener('click', function () {
      hideStreetlightBottomSheet();
      if (!requireStorageReadySync()) {
        return;
      }
      pendingAddPosition = { x: dxfCoords.x, y: dxfCoords.y, targetGroupKey: null };
      pendingStreetlightItem = null;
      pendingStreetlightDxfCoords = null;
      pendingStreetlightLatLng = null;
      pendingFacilityType = null;
      isAddingSubPhoto = false;
      triggerCameraCapture();
    });
    btnRow.appendChild(generalPhotoDiv);

    // 3. 문자 삽입 고정 메뉴
    var generalTextDiv = document.createElement('div');
    generalTextDiv.className = 'facility-list-item';
    generalTextDiv.style.flex = '1';
    generalTextDiv.style.minWidth = '0';
    generalTextDiv.style.margin = '0';
    generalTextDiv.style.padding = '10px 4px';
    generalTextDiv.style.fontSize = '12px';
    generalTextDiv.style.whiteSpace = 'nowrap';
    generalTextDiv.style.background = '#efebe9';
    generalTextDiv.style.fontWeight = 'bold';
    generalTextDiv.style.color = '#4e342e';
    generalTextDiv.style.textAlign = 'center';
    generalTextDiv.textContent = '📝 문자 삽입';
    generalTextDiv.addEventListener('click', function () {
      if (!requireStorageReadySync()) {
        hideStreetlightBottomSheet();
        return;
      }
      pendingAddPosition = { x: dxfCoords.x, y: dxfCoords.y };
      hideStreetlightBottomSheet();
      showTextModal(null);
    });
    btnRow.appendChild(generalTextDiv);

    content.appendChild(btnRow);

    var emptyDiv = document.createElement('div');
    emptyDiv.style.fontSize = '12px';
    emptyDiv.style.color = '#999';
    emptyDiv.style.padding = '15px 5px';
    emptyDiv.style.textAlign = 'center';
    emptyDiv.textContent = '주변 2m 이내에 감지된 도면 객체가 없습니다.';
    content.appendChild(emptyDiv);
  }

  if (closeBtn && !closeBtn._bound) {
    closeBtn.addEventListener('click', function () {
      isCameraCapturing = false;
      hideStreetlightBottomSheet();
    });
    closeBtn._bound = true;
  }

  sheet.classList.add('active');
  pushModalHistoryState();
}

function hideStreetlightBottomSheet() {
  if (typeof isCameraCapturing !== 'undefined' && isCameraCapturing) {
    return; // 카메라 촬영 세션 중에는 바텀시트 데이터 및 상태 초기화 금지
  }
  var sheet = getEl('bottom-sheet-flow');
  if (sheet) sheet.classList.remove('active');
  pendingStreetlightItem = null;
  pendingStreetlightDxfCoords = null;
  pendingStreetlightLatLng = null;
  pendingFacilityType = null;
  isAddingSubPhoto = false;
  pendingStreetlightSubPhotos = [];
  if (window.swThumbUrls) {
    window.swThumbUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    window.swThumbUrls = [];
  }
  if (streetlightPreviewObjectUrl) {
    URL.revokeObjectURL(streetlightPreviewObjectUrl);
    streetlightPreviewObjectUrl = null;
  }
  clearDomCache();
}

function triggerStreetlightCamera(item, dxfCoords, latLng) {
  // 바텀시트 활성 클래스를 먼저 닫고 0.0ms 저장폴더 필수 검증 수행
  var sheet = getEl('bottom-sheet-flow');
  if (sheet) sheet.classList.remove('active');

  if (!requireStorageReadySync()) {
    return;
  }

  pendingStreetlightItem = item;
  pendingStreetlightDxfCoords = dxfCoords;
  pendingStreetlightLatLng = latLng;
  pendingFacilityType = item.type || detectFacilityType(item.name, item.layer) || item.name;
  isAddingSubPhoto = false;

  triggerCameraCapture();
}

function triggerStreetlightTextOnly(item, dxfCoords, latLng) {
  var sheet = getEl('bottom-sheet-flow');
  if (sheet) sheet.classList.remove('active');

  if (!requireStorageReadySync()) {
    return;
  }

  pendingStreetlightItem = item;
  pendingStreetlightDxfCoords = dxfCoords;
  pendingStreetlightLatLng = latLng;
  pendingFacilityType = item.type || detectFacilityType(item.name, item.layer) || item.name;

  // 기존 바텀시트 닫고 제원 입력 폼으로 전환 (pending 데이터 보존)
  showStreetlightInputForm(null, item, dxfCoords, latLng);
}

// [V04 방안 2] 엑셀 미등록(빨간색) 도면 객체에서 [📷 일반사진] 버튼 클릭 시 해당 객체에 스냅하여 즉시 카메라 실행
function triggerObjectGeneralPhotoCamera(item, dxfCoords, latLng) {
  var sheet = getEl('bottom-sheet-flow');
  if (sheet) sheet.classList.remove('active');

  if (!requireStorageReadySync()) {
    return;
  }

  var snapped = resolveSnappedDxfTarget(item, dxfCoords);
  pendingAddPosition = {
    x: snapped.x,
    y: snapped.y,
    targetGroupKey: snapped.targetGroupKey
  };
  pendingStreetlightItem = null;
  pendingStreetlightDxfCoords = null;
  pendingStreetlightLatLng = null;
  pendingFacilityType = null;
  isAddingSubPhoto = false;

  triggerCameraCapture();
}

// 시설물 직접 선택 다크 리스트 모달 (sourceItem 전달 시 해당 도면 객체로 자동 스냅 및 회색 연동)
function openFacilitySelectModal(dxfCoords, latLng, sourceItem) {
  hideStreetlightBottomSheet();

  var modal = document.getElementById('facility-select-modal');
  var closeBtn = document.getElementById('facility-select-close');
  var targetBadge = document.getElementById('facility-select-target-badge');
  var listEl = document.getElementById('facility-select-list');

  if (!modal || !listEl) return;

  if (targetBadge) {
    if (sourceItem) {
      var dispBlock = sourceItem.blockName || '';
      if (dispBlock && (dispBlock.charAt(0) === '*' || /^A\$C/i.test(dispBlock))) {
        dispBlock = '';
      }
      var targetLabel = (sourceItem.layer && sourceItem.layer !== '0')
        ? sourceItem.layer
        : (dispBlock || sourceItem.layer || '선택 객체');
      targetBadge.textContent = '🎯 대상 객체: [' + targetLabel + ']';
      targetBadge.style.display = 'block';
    } else {
      targetBadge.textContent = '';
      targetBadge.style.display = 'none';
    }
  }

  var cfg = window.FACILITY_CONFIG || (typeof FACILITY_CONFIG !== 'undefined' ? FACILITY_CONFIG : {});
  var facKeys = Object.keys(cfg);
  var facGroups = getSortedFacilityGroups(facKeys);

  function closeModal() {
    modal.classList.remove('active');
  }

  function buildTargetSurveyItem(sel) {
    return {
      name: sel,
      layer: (cfg[sel] && cfg[sel].layer) || (sel + '_T'),
      type: sel,
      distance: sourceItem ? sourceItem.distance : 0,
      coord: (sourceItem && sourceItem.coord) ? sourceItem.coord : latLng,
      feature: sourceItem ? sourceItem.feature : null,
      bx: sourceItem ? sourceItem.bx : null,
      by: sourceItem ? sourceItem.by : null,
      groupKey: sourceItem ? sourceItem.groupKey : null
    };
  }

  function appendGroupHeader(text, isRecent) {
    var header = document.createElement('div');
    header.className = 'facility-picker-group-label' + (isRecent ? ' recent' : '');
    header.textContent = text;
    listEl.appendChild(header);
  }

  function appendFacilityItem(sel) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'facility-picker-item';

    var nameSpan = document.createElement('span');
    nameSpan.className = 'facility-picker-item-name';
    nameSpan.textContent = sel;
    btn.appendChild(nameSpan);

    var prefix = (cfg[sel] && cfg[sel].prefix) ? String(cfg[sel].prefix).trim() : '';
    if (prefix && prefix !== sel) {
      var prefixSpan = document.createElement('span');
      prefixSpan.className = 'facility-picker-item-prefix';
      prefixSpan.textContent = '[' + prefix + ']';
      btn.appendChild(prefixSpan);
    }

    btn.addEventListener('click', function () {
      closeModal();
      if (sel && cfg[sel]) {
        var item = buildTargetSurveyItem(sel);
        triggerStreetlightCamera(item, dxfCoords, latLng);
      }
    });
    listEl.appendChild(btn);
  }

  listEl.innerHTML = '';
  listEl.scrollTop = 0;

  if (facGroups.recent.length > 0) {
    appendGroupHeader('★ 최근 / 자주 사용', true);
    facGroups.recent.forEach(appendFacilityItem);
  }

  if (facGroups.all.length > 0) {
    appendGroupHeader('📋 전체 시설물 (가나다순)', false);
    facGroups.all.forEach(appendFacilityItem);
  } else if (facGroups.recent.length === 0) {
    var emptyEl = document.createElement('div');
    emptyEl.className = 'facility-picker-empty';
    emptyEl.textContent = '등록된 시설물 항목이 없습니다.';
    listEl.appendChild(emptyEl);
  }

  if (closeBtn) {
    closeBtn.onclick = closeModal;
  }
  modal.onclick = function (e) {
    if (e.target === modal) {
      closeModal();
    }
  };

  modal.classList.add('active');
  pushModalHistoryState();
}

// 입력란 포커스 시 키보드 가림 방지 스크롤 자동 조정 (SELECT 드롭다운은 네이티브 선택창 간섭 방지를 위해 제외)
document.addEventListener('focusin', function (e) {
  var target = e.target;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
    setTimeout(function () {
      // [V05] 이미 저장 버튼 등을 눌러 포커스가 벗어났거나 모달이 닫혔으면 뒤늦게 스크롤하지 않음
      if (document.activeElement !== target) return;
      var modalAncestor = target.closest ? target.closest('.modal') : null;
      if (modalAncestor && !modalAncestor.classList.contains('active')) return;
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 300);
  }
}, true);

function tryAutoLoadLastProject() {
  var lastDxfFile = safeGetStorage('dmap:lastDxfFile', '');
  if (!lastDxfFile) return;

  showLoading(true);
  var safetyTimer = setTimeout(function () {
    showLoading(false);
    if (!dxfData) showFileList();
  }, 6000);

  Promise.race([
    window.localStore.loadProject(lastDxfFile),
    new Promise(function (_, reject) { setTimeout(function () { reject(new Error('로컬 저장소 응답 지연')); }, 3500); })
  ]).then(function (project) {
    if (project && project.dxfData) {
      if (isPolygonGrayMode) exitPolygonGrayMode(true);
      resetLastSpecs();
      manualGrayGroups = {};
      manualGrayCategories = {};
      polygonGrayUndoStack = [];
      // 데이터베이스에 저장되어 있는 도면 캐시 데이터로 복원
      var restoredImageRefs = (project.dxfImageRefs || []).map(function (r) {
        return { id: r.id, x: r.x, y: r.y, fileName: r.fileName, file: null };
      });
      
      dxfData = project.dxfData;
      dxfImageRefs = restoredImageRefs;
      dxfFileName = dxfFileFullName = lastDxfFile;
      
      showViewer();
      applyDxfToMap();
      updateFileNameDisplay();
      drawDxfImageMarkers();
      
      // 사진 및 텍스트 데이터 로딩 + 저장폴더 준비 (1.2초 안전 제한)
      texts = project.texts || [];
      syncGlobalCollections();
      var autoPrepPromise = (window.localFs && typeof window.localFs.prepareDrawingStorage === 'function')
        ? window.localFs.prepareDrawingStorage(lastDxfFile)
        : Promise.resolve('unsupported');
      return Promise.all([
        loadMetadataAndDisplay(lastDxfFile),
        autoPrepPromise
      ]).then(function () {
        fitDxfToView();
      });
    } else {
      // 도면 캐시가 비어있거나 수동 삭제되어 도면을 찾을 수 없는 경우
      safeRemoveStorage('dmap:lastDxfFile');
      showFileList();
    }
  }).catch(function (err) {
    console.warn('이전 도면 자동 로드 실패:', err);
    safeRemoveStorage('dmap:lastDxfFile');
    showFileList();
  }).finally(function () {
    clearTimeout(safetyTimer);
    updateFileNameDisplay();
    setTimeout(function () { 
      showLoading(false); 
      if (dxfData) checkPromptStorageFolder();
    }, 80);
  });
}

/** 서브 사진을 현재 편집 중인 메인 사진에 추가 (저장 버튼 누를 때까지 메모리 버퍼에만 유지) */
function addSubPhotoToCurrentPhoto(file) {
  if (!editingPhotoId || !window.localStore || !dxfFileFullName) return;
  var p = photos.filter(function (x) { return x.id === editingPhotoId; })[0];
  if (!p) return;

  if (!pendingFacilitySurvey || pendingFacilitySurvey.facilityId !== editingPhotoId) {
    pendingFacilitySurvey = {
      isNew: false,
      facilityId: editingPhotoId,
      newSubPhotos: []
    };
  }

  var targetSize = getImageTargetSize();
  var existingCount = (p.subPhotos && p.subPhotos.length > 0) ? p.subPhotos.length : 1;
  var nextIdx = existingCount + pendingFacilitySurvey.newSubPhotos.length;

  var subItem = {
    subIndex: nextIdx,
    blob: file,
    file: file,
    isNewInMemory: true
  };
  pendingFacilitySurvey.newSubPhotos.push(subItem);

  if (targetSize != null) {
    subItem._compressPromise = compressImage(file, targetSize).then(function (compressedBlob) {
      subItem.blob = compressedBlob;
      subItem._compressPromise = null;
      renderPhotoModalThumbnails();
    }).catch(function () {
      subItem._compressPromise = null;
      renderPhotoModalThumbnails();
    });
  }

  isAddingSubPhoto = false;
  var totalCount = existingCount + pendingFacilitySurvey.newSubPhotos.length;
  showToast('추가 사진이 등록되었습니다. (총 ' + totalCount + '장, [저장] 시 반영)');
  renderPhotoModalThumbnails();
}

/** 이미지 슬라이드 뷰어 열기 */
function openImageViewer(subs, startIndex) {
  imageViewerPhotos = subs || [];
  imageViewerIndex = startIndex >= 0 && startIndex < imageViewerPhotos.length ? startIndex : 0;
  
  var viewer = getEl('image-viewer-modal');
  if (!viewer) return;

  // 네비게이션 버튼 표시 여부
  var prevBtn = document.getElementById('image-viewer-prev');
  var nextBtn = document.getElementById('image-viewer-next');
  if (prevBtn && nextBtn) {
    if (imageViewerPhotos.length <= 1) {
      prevBtn.style.display = 'none';
      nextBtn.style.display = 'none';
    } else {
      prevBtn.style.display = 'block';
      nextBtn.style.display = 'block';
    }
  }

  viewer.classList.add('active');
  showImageViewerSlide(imageViewerIndex);
}

/** 이미지 슬라이더 닫기 */
function closeImageViewer() {
  var viewer = getEl('image-viewer-modal');
  if (viewer) viewer.classList.remove('active');
  if (imageViewerObjectUrl) {
    URL.revokeObjectURL(imageViewerObjectUrl);
    imageViewerObjectUrl = null;
  }
  imageViewerPhotos = [];
}

/** 특정 슬라이드 이미지 출력 및 인디케이터 갱신 */
function showImageViewerSlide(index) {
  if (index < 0 || index >= imageViewerPhotos.length) return;
  imageViewerIndex = index;

  var img = document.getElementById('image-viewer-img');
  var title = document.getElementById('image-viewer-title');
  var dots = document.getElementById('image-viewer-dots');
  if (!img) return;

  var item = imageViewerPhotos[index];
  if (imageViewerObjectUrl) {
    URL.revokeObjectURL(imageViewerObjectUrl);
    imageViewerObjectUrl = null;
  }

  var currentBlob = item.blob || (window._photoBlobCache && item.fileName ? window._photoBlobCache[item.fileName] : null);
  if (currentBlob) {
    imageViewerObjectUrl = URL.createObjectURL(currentBlob);
    img.src = imageViewerObjectUrl;
  } else if (item.fileName && window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir()) {
    var viewerDrawing = item.drawingFile || dxfFileFullName;
    window.localFs.getPhotoBlob(viewerDrawing, item.fileName).then(function (b) {
      if (b) {
        item.blob = b;
        if (window._photoBlobCache) window._photoBlobCache[item.fileName] = b;
        var imageViewerModal = getEl('image-viewer-modal');
        var isViewerVisible = !!(imageViewerModal && imageViewerModal.classList.contains('active') && imageViewerModal.style.display !== 'none');
        if (isViewerVisible && imageViewerIndex === index) {
          if (imageViewerObjectUrl) URL.revokeObjectURL(imageViewerObjectUrl);
          imageViewerObjectUrl = URL.createObjectURL(b);
          img.src = imageViewerObjectUrl;
        }
      }
    }).catch(function () {});
  }

  if (title) {
    title.textContent = (imageViewerIndex + 1) + ' / ' + imageViewerPhotos.length;
  }

  // 인디케이터 생성
  if (dots) {
    dots.innerHTML = '';
    imageViewerPhotos.forEach(function (_, i) {
      var dot = document.createElement('div');
      dot.className = 'viewer-dot' + (i === imageViewerIndex ? ' active' : '');
      dots.appendChild(dot);
    });
  }
  
  // 모달 썸네일 액티브 상태 동기화
  var thumbContainer = getEl('photo-modal-thumbnails');
  if (thumbContainer) {
    var thumbs = thumbContainer.querySelectorAll('.photo-thumb-item');
    thumbs.forEach(function (t, i) {
      if (i === index) {
        t.classList.add('active');
        t.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
      } else {
        t.classList.remove('active');
      }
    });
  }
}

// 뷰어 이벤트 리스너 초기화
document.addEventListener('DOMContentLoaded', function () {
  updateCameraModeMenuLabel();
  bindFastCameraEvents();
  var closeBtn = document.getElementById('image-viewer-close');
  if (closeBtn) closeBtn.addEventListener('click', closeImageViewer);

  var prevBtn = document.getElementById('image-viewer-prev');
  if (prevBtn) prevBtn.addEventListener('click', function () {
    if (imageViewerPhotos.length <= 1) return;
    var nextIdx = imageViewerIndex - 1;
    if (nextIdx < 0) nextIdx = imageViewerPhotos.length - 1;
    showImageViewerSlide(nextIdx);
  });

  var nextBtn = document.getElementById('image-viewer-next');
  if (nextBtn) nextBtn.addEventListener('click', function () {
    if (imageViewerPhotos.length <= 1) return;
    var nextIdx = imageViewerIndex + 1;
    if (nextIdx >= imageViewerPhotos.length) nextIdx = 0;
    showImageViewerSlide(nextIdx);
  });

  // 터치 스와이프 지원 (모바일 슬라이드)
  var startX = 0;
  var endX = 0;
  var viewer = getEl('image-viewer-modal');
  if (viewer) {
    viewer.addEventListener('touchstart', function (e) {
      startX = e.touches[0].clientX;
    }, { passive: true });
    viewer.addEventListener('touchend', function (e) {
      endX = e.changedTouches[0].clientX;
      var diff = startX - endX;
      if (Math.abs(diff) > 50) { // 50px 이상 쓸었을 때
        if (imageViewerPhotos.length <= 1) return;
        if (diff > 0) {
          // 왼쪽으로 쓸기 -> 다음 이미지
          var nextIdx = imageViewerIndex + 1;
          if (nextIdx >= imageViewerPhotos.length) nextIdx = 0;
          showImageViewerSlide(nextIdx);
        } else {
          // 오른쪽으로 쓸기 -> 이전 이미지
          var nextIdx = imageViewerIndex - 1;
          if (nextIdx < 0) nextIdx = imageViewerPhotos.length - 1;
          showImageViewerSlide(nextIdx);
        }
      }
    }, { passive: true });
  }
});

// ==========================================
// [마커 위치 재지정 및 스마트 자석 스냅(Snap) 시스템]
// ==========================================
function startRelocatingPhotoMarker(photoId) {
  if (!photoId) return;
  if (isPolygonGrayMode) exitPolygonGrayMode(true);
  var p = photos.filter(function (x) { return String(x.id) === String(photoId); })[0];
  if (!p) return;

  // 1. 현재 모달창 닫기 (ObjectURL 및 메모리 캐시 정상 해제 후 편집 상태 초기화)
  isNewPhotoPending = false;
  pendingFacilitySurvey = null;
  hidePhotoModal();

  isRelocatingMode = true;
  relocatingTarget = {
    photoId: photoId,
    photo: p,
    numTextId: p.numTextId,
    specTextIds: (p.specTextIds && p.specTextIds.length > 0) ? p.specTextIds : (p.specTextId ? [p.specTextId] : [])
  };

  // 2. 상단 안내 배너 노출
  var banner = document.getElementById('relocation-banner');
  if (banner) {
    banner.style.display = 'flex';
  }

  // 3. 지도 1회성 탭 이벤트 등록 (배터리/메모리 절약을 위해 필요할 때만 1회성 리스너 바인딩)
  if (relocatingMapClickListener) {
    google.maps.event.removeListener(relocatingMapClickListener);
    relocatingMapClickListener = null;
  }

  if (map) {
    relocatingMapClickListener = map.addListener('click', function (e) {
      if (!isRelocatingMode || !relocatingTarget || !e.latLng) return;
      executeRelocationAtLatLng(e.latLng);
    });
  }

  pushModalHistoryState();
  showToast('지도에서 이동할 새 위치를 터치하세요.');
}

function cancelRelocatingMode(silent) {
  isRelocatingMode = false;
  if (relocatingMapClickListener) {
    google.maps.event.removeListener(relocatingMapClickListener);
    relocatingMapClickListener = null;
  }
  var banner = document.getElementById('relocation-banner');
  if (banner) banner.style.display = 'none';
  relocatingTarget = null;
  if (!silent) {
    showToast('위치 변경이 취소되었습니다.');
  }
}

function executeRelocationAtLatLng(latLng) {
  if (!relocatingTarget || !relocatingTarget.photo) {
    cancelRelocatingMode();
    return;
  }

  var rawDxf = latLngToDxf(latLng);
  if (!rawDxf) {
    cancelRelocatingMode();
    return;
  }

  // 1. [V05] 지도 확대 배율에 맞는 탐색 반경 계산 및 도면 객체(블록/폴리선) 탐색 (순수 DXF 문자 Point 제외)
  var curZoom = (map && typeof map.getZoom === 'function') ? map.getZoom() : 20;
  var searchRadiusM = curZoom >= 21 ? 1.5 : curZoom >= 20 ? 2.0 : curZoom >= 19 ? 3.0 : curZoom >= 18 ? 4.5 : 6.0;
  var nearbyRaw = findNearbyFacilities(latLng, searchRadiusM);
  var nearby = (nearbyRaw || []).filter(function (item) {
    return item && item.feature && !isStandaloneDxfTextFeature(item.feature);
  });
  var finalX = rawDxf.x;
  var finalY = rawDxf.y;
  var snapLabel = '터치 위치';
  var newGroupKey = null;

  if (nearby.length > 0) {
    // A. 가장 가까운 블록 객체(중첩 블록 부모 좌표 포함)와 가장 가까운 선형(폴리선 등) 후보 분리 추출
    var blockItem = null;
    var polyItem = null;
    for (var i = 0; i < nearby.length; i++) {
      var item = nearby[i];
      var feat = item.feature;
      var bx = (item.bx != null && isFinite(parseFloat(item.bx))) ? parseFloat(item.bx) : (feat.getProperty ? feat.getProperty('blockInsertX') : null);
      var by = (item.by != null && isFinite(parseFloat(item.by))) ? parseFloat(item.by) : (feat.getProperty ? feat.getProperty('blockInsertY') : null);
      if (bx != null && by != null && isFinite(parseFloat(bx)) && isFinite(parseFloat(by))) {
        if (!blockItem) {
          blockItem = {
            x: parseFloat(bx),
            y: parseFloat(by),
            name: item.blockName || item.name || '심볼',
            distance: item.distance,
            feature: feat,
            groupKey: item.groupKey || getFeatureGroupKey(feat)
          };
        }
      } else if (!polyItem) {
        polyItem = item;
      }
      if (blockItem && polyItem) break;
    }

    // 거리 비례 스마트 스냅: 폴리선 바로 위(0.25m 이내)를 정확히 찍었으면 먼 블록에 끌려가지 않고 폴리선 우선
    var chooseBlock = false;
    if (blockItem && !polyItem) {
      chooseBlock = true;
    } else if (blockItem && polyItem) {
      if (polyItem.distance <= 0.25 && blockItem.distance > polyItem.distance + 0.25) {
        chooseBlock = false;
      } else {
        chooseBlock = (blockItem.distance <= 0.45) || (blockItem.distance <= polyItem.distance + 0.35);
      }
    }

    if (chooseBlock && blockItem) {
      finalX = blockItem.x;
      finalY = blockItem.y;
      snapLabel = '블록 삽입점 [' + blockItem.name + ']';
      newGroupKey = blockItem.groupKey || getFeatureGroupKey(blockItem.feature);
    } else if (polyItem && polyItem.coord) {
      var backDxf = latLngToDxf(polyItem.coord);
      if (backDxf) {
        finalX = backDxf.x;
        finalY = backDxf.y;
        snapLabel = '폴리선 [' + (polyItem.layer || polyItem.name) + ']';
        newGroupKey = polyItem.groupKey || getFeatureGroupKey(polyItem.feature);
      }
    }
  }

  // 2. 사진 객체 좌표 및 조사완료 도면 그룹(이전 객체 복구 → 새 객체 회색 적용) 갱신
  var p = relocatingTarget.photo;
  unregisterPhotoSurveyGroup(p);
  p.x = finalX;
  p.y = finalY;
  p.targetGroupKey = newGroupKey;
  registerPhotoSurveyGroup(p);

  // 3. 사진에 묶여 있는 사진번호 텍스트 및 제원 텍스트 마커 좌표 일괄 동기화
  if (relocatingTarget.numTextId) {
    var numT = texts.filter(function (t) { return t.id === relocatingTarget.numTextId; })[0];
    if (numT) { numT.x = finalX; numT.y = finalY; }
  }
  if (relocatingTarget.specTextIds && relocatingTarget.specTextIds.length > 0) {
    relocatingTarget.specTextIds.forEach(function (sId) {
      var sT = texts.filter(function (t) { return t.id === sId; })[0];
      if (sT) { sT.x = finalX; sT.y = finalY; }
    });
  }
  syncGlobalCollections();

  // 4. 화면 즉시 반영 (마커·제원) 및 백그라운드 영구 저장
  syncPhotoMarker(p);
  drawTextMarkers();
  schedulePostModalMapRefresh();

  var targetDxfFile = dxfFileFullName;
  var metaSnapReloc = captureMetadataSnapshot(targetDxfFile);
  saveMetadataToLocalFs(metaSnapReloc);
  if (window.localStore && targetDxfFile) {
    beginPendingSave();
    Promise.all([
      window.localStore.savePhoto(targetDxfFile, p).catch(function () {}),
      window.localStore.saveProject(targetDxfFile, { texts: metaSnapReloc.texts, lastModified: new Date().toISOString() }).catch(function () {})
    ]).finally(function () {
      endPendingSave();
    });
  }

  // 5. 모드 정리 및 안내
  cancelRelocatingMode(true);
  showToast('📍 마커 및 제원 위치가 ' + snapLabel + '으로 이동되었습니다.');
}

// ==========================================
// [안드로이드 하드웨어 뒤로가기 가로채기 리스너]
// ==========================================
window.addEventListener('popstate', function (e) {
  isBackHistoryPushed = false;

  // 0. 다각형 범위 회색 지정 모드 중이면 종료
  if (isPolygonGrayMode) {
    exitPolygonGrayMode(false);
    return;
  }

  // 1. 위치 변경 모드 중이면 취소
  if (isRelocatingMode) {
    cancelRelocatingMode();
    return;
  }

  // 2. 인앱 고속 즉시 촬영 모달이 열려 있으면 닫기
  var fastCamModal = document.getElementById('fast-camera-modal');
  if (fastCamModal && !fastCamModal.classList.contains('hidden')) {
    closeFastCameraModal(true);
    return;
  }

  // 3. 풀스크린 이미지 슬라이드 뷰어가 열려 있으면 닫기 (ObjectURL 해제 포함)
  var imgViewer = document.getElementById('image-viewer-modal');
  if (imgViewer && imgViewer.classList.contains('active')) {
    closeImageViewer();
    return;
  }

  // 4. 제원 입력/조회 모달창이 열려 있으면 닫기
  var photoModal = document.getElementById('photo-modal');
  if (photoModal && photoModal.classList.contains('active')) {
    hidePhotoModal();
    return;
  }

  // 5. 미감지 시설물 선택 모달이 열려 있으면 닫기
  var facSelectModal = document.getElementById('facility-select-modal');
  if (facSelectModal && facSelectModal.classList.contains('active')) {
    facSelectModal.classList.remove('active');
    return;
  }

  // 6. 바텀시트가 열려 있으면 닫기
  var bottomSheet = document.getElementById('bottom-sheet-flow');
  if (bottomSheet && bottomSheet.classList.contains('active')) {
    hideStreetlightBottomSheet();
    return;
  }

  // 7. 일반 텍스트 모달이 열려 있으면 닫기
  var textModal = document.getElementById('text-modal');
  if (textModal && textModal.classList.contains('active')) {
    textModal.classList.remove('active');
    return;
  }

  // 8. 기타 일반 모달들 닫기
  var otherModals = document.querySelectorAll('.modal.active');
  if (otherModals.length > 0) {
    otherModals.forEach(function (m) { m.classList.remove('active'); });
    return;
  }
});

// 위치 재지정 배너 취소 버튼 및 다각형 범위 회색 지정 컨트롤 바 이벤트 등록
document.addEventListener('DOMContentLoaded', function () {
  var cancelBtn = document.getElementById('relocation-cancel-btn');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', cancelRelocatingMode);
  }
  bindPolygonGrayBarEvents();
});

// ==========================================
// [V03 방안 2] 객체 표시(레이어·블록별 회색 지정) & 다각형 범위 회색 지정 시스템
// ==========================================
function saveManualGrayState() {
  if (!dxfFileFullName) return;
  var targetDxfFile = dxfFileFullName;
  var metaSnapGray = captureMetadataSnapshot(targetDxfFile);
  saveMetadataToLocalFs(metaSnapGray);
  if (!window.localStore) return;
  beginPendingSave();
  window.localStore.saveProject(targetDxfFile, {
    manualGrayGroups: metaSnapGray.manualGrayGroups,
    manualGrayCategories: metaSnapGray.manualGrayCategories,
    lastModified: new Date().toISOString()
  }).catch(function (err) {
    console.warn('[saveManualGrayState] 저장 오류:', err);
  }).finally(function () {
    endPendingSave();
  });
}

function ensureGrayDisplayEnabledForManualAction() {
  if (!surveyedGrayVisible) {
    surveyedGrayVisible = true;
    safeSetStorage('dmap:surveyedGray', true);
    var grayCb = document.getElementById('obj-vis-surveyed-gray');
    if (grayCb) grayCb.checked = true;
    if (typeof window.updateToggleStatuses === 'function') {
      window.updateToggleStatuses();
    }
    refreshAllPhotoMarkerIcons();
    refreshAllSurveyedStylesOnMap();
  }
}

function applyCategoryGrayStyleOnMap(catName) {
  if (!catName || !dxfCategoryGroupsMap[catName]) return;
  var gList = dxfCategoryGroupsMap[catName];
  for (var i = 0; i < gList.length; i++) {
    applySingleGroupStyleOnMap(gList[i]);
  }
}

function updatePolygonGraySummaryInModal() {
  var rowEl = document.getElementById('obj-poly-gray-row');
  var sumEl = document.getElementById('obj-poly-gray-summary');
  if (!rowEl || !sumEl) return;
  var keys = Object.keys(manualGrayGroups || {});
  var validCount = 0;
  var hasRaw = dxfRawGroupMap && Object.keys(dxfRawGroupMap).length > 0;
  for (var i = 0; i < keys.length; i++) {
    if (!hasRaw || dxfRawGroupMap[keys[i]]) validCount++;
  }
  if (validCount > 0) {
    rowEl.style.display = 'flex';
    sumEl.textContent = '다각형 범위 지정 회색: ' + validCount + '개';
  } else {
    rowEl.style.display = 'none';
  }
}

function renderObjectGrayLayerList(filterKeyword) {
  var listEl = document.getElementById('obj-gray-layer-list');
  if (!listEl) return;
  listEl.innerHTML = '';

  var allCats = Object.keys(dxfCategoryCounts || {});
  if (allCats.length === 0) {
    var emptyMsg = document.createElement('div');
    emptyMsg.style.cssText = 'font-size:12px; color:#888; text-align:center; padding:12px 0;';
    emptyMsg.textContent = dxfData ? '선택 가능한 도면 객체가 없습니다.' : '열려 있는 도면이 없습니다.';
    listEl.appendChild(emptyMsg);
    return;
  }

  var kw = String(filterKeyword || '').trim().toLowerCase();
  var filtered = allCats.filter(function (c) {
    return !kw || c.toLowerCase().indexOf(kw) !== -1;
  });

  // 체크된 항목 우선 -> 한글/가나다순 정렬
  filtered.sort(function (a, b) {
    var aChecked = manualGrayCategories[a] === true ? 0 : 1;
    var bChecked = manualGrayCategories[b] === true ? 0 : 1;
    if (aChecked !== bChecked) return aChecked - bChecked;
    return a.localeCompare(b, 'ko');
  });

  if (filtered.length === 0) {
    var noMatch = document.createElement('div');
    noMatch.style.cssText = 'font-size:12px; color:#888; text-align:center; padding:12px 0;';
    noMatch.textContent = '검색 결과가 없습니다.';
    listEl.appendChild(noMatch);
    return;
  }

  var frag = document.createDocumentFragment();
  filtered.forEach(function (catName) {
    var count = dxfCategoryCounts[catName] || 0;
    var lbl = document.createElement('label');
    lbl.style.cssText = 'display:flex; align-items:center; justify-content:space-between; gap:8px; padding:5px 4px; border-bottom:1px solid #f0f0f0; cursor:pointer; font-size:13px;';

    var leftWrap = document.createElement('div');
    leftWrap.style.cssText = 'display:flex; align-items:center; gap:8px; min-width:0; flex:1;';

    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = manualGrayCategories[catName] === true;
    cb.addEventListener('change', function () {
      if (cb.checked) {
        manualGrayCategories[catName] = true;
        ensureGrayDisplayEnabledForManualAction();
      } else {
        delete manualGrayCategories[catName];
      }
      applyCategoryGrayStyleOnMap(catName);
      saveManualGrayState();
      showToast('[' + catName + '] ' + (cb.checked ? '회색 지정됨' : '원래 색상 복구됨'));
    });

    var nameSpan = document.createElement('span');
    nameSpan.style.cssText = 'overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#1f2937;';
    nameSpan.textContent = catName;

    var cntSpan = document.createElement('span');
    cntSpan.style.cssText = 'font-size:11.5px; color:#6b7280; white-space:nowrap;';
    cntSpan.textContent = count + '개';

    leftWrap.appendChild(cb);
    leftWrap.appendChild(nameSpan);
    lbl.appendChild(leftWrap);
    lbl.appendChild(cntSpan);
    frag.appendChild(lbl);
  });
  listEl.appendChild(frag);
}

var _objectGrayModalBound = false;
function bindObjectGrayModalControls() {
  if (_objectGrayModalBound) return;
  _objectGrayModalBound = true;

  var searchEl = document.getElementById('obj-gray-layer-search');
  if (searchEl) {
    searchEl.addEventListener('input', function () {
      renderObjectGrayLayerList(searchEl.value);
    });
  }

  var clearLayerBtn = document.getElementById('obj-gray-layer-clear');
  if (clearLayerBtn) {
    clearLayerBtn.addEventListener('click', function () {
      var prevCats = Object.keys(manualGrayCategories || {});
      if (prevCats.length === 0) {
        showToast('해제할 레이어·블록 회색 지정 항목이 없습니다.');
        return;
      }
      manualGrayCategories = {};
      for (var i = 0; i < prevCats.length; i++) {
        applyCategoryGrayStyleOnMap(prevCats[i]);
      }
      saveManualGrayState();
      renderObjectGrayLayerList(searchEl ? searchEl.value : '');
      showToast('레이어·블록 회색 지정이 모두 해제되었습니다.');
    });
  }

  var clearPolyBtn = document.getElementById('obj-poly-gray-clear');
  if (clearPolyBtn) {
    clearPolyBtn.addEventListener('click', function () {
      var prevGroups = Object.keys(manualGrayGroups || {});
      if (prevGroups.length === 0) return;
      manualGrayGroups = {};
      for (var i = 0; i < prevGroups.length; i++) {
        applySingleGroupStyleOnMap(prevGroups[i]);
      }
      saveManualGrayState();
      updatePolygonGraySummaryInModal();
      showToast('다각형 범위 회색 지정(' + prevGroups.length + '개)이 초기화되었습니다.');
    });
  }
}

// --- 정밀 2D 다각형 내부 + 경계선 스침/교차 기하 판정 엔진 ---
var POLY_TOUCH_EPS_DEG = 2e-8; // 약 2mm 허용 오차 (경계선 스침 완벽 감지)

function isPointOnSegment2D(px, py, ax, ay, bx, by) {
  var dx = bx - ax;
  var dy = by - ay;
  var lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-24) {
    var d0 = (px - ax) * (px - ax) + (py - ay) * (py - ay);
    return d0 <= POLY_TOUCH_EPS_DEG * POLY_TOUCH_EPS_DEG;
  }
  var t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  var cx = ax + t * dx;
  var cy = ay + t * dy;
  var distSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
  return distSq <= POLY_TOUCH_EPS_DEG * POLY_TOUCH_EPS_DEG;
}

function isPointInOrOnPolygon2D(px, py, ring) {
  var n = ring.length;
  if (n < 3) return false;
  for (var e = 0; e < n; e++) {
    var a = ring[e];
    var b = ring[(e + 1) % n];
    if (isPointOnSegment2D(px, py, a[0], a[1], b[0], b[1])) return true;
  }
  var inside = false;
  for (var i = 0, j = n - 1; i < n; j = i++) {
    var xi = ring[i][0], yi = ring[i][1];
    var xj = ring[j][0], yj = ring[j][1];
    var intersect = ((yi > py) !== (yj > py)) &&
      (px < (xj - xi) * (py - yi) / ((yj - yi) || 1e-30) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function doSegmentsIntersectOrTouch2D(ax, ay, bx, by, cx, cy, dx, dy) {
  if (Math.max(ax, bx) + POLY_TOUCH_EPS_DEG < Math.min(cx, dx) ||
      Math.min(ax, bx) - POLY_TOUCH_EPS_DEG > Math.max(cx, dx) ||
      Math.max(ay, by) + POLY_TOUCH_EPS_DEG < Math.min(cy, dy) ||
      Math.min(ay, by) - POLY_TOUCH_EPS_DEG > Math.max(cy, dy)) {
    return false;
  }
  if (isPointOnSegment2D(ax, ay, cx, cy, dx, dy)) return true;
  if (isPointOnSegment2D(bx, by, cx, cy, dx, dy)) return true;
  if (isPointOnSegment2D(cx, cy, ax, ay, bx, by)) return true;
  if (isPointOnSegment2D(dx, dy, ax, ay, bx, by)) return true;

  var d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  var d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  var d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  var d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);

  return (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
          ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)));
}

function doesCoordChainTouchOrEnterPolygon(chain, polyRing) {
  if (!chain || chain.length === 0) return false;
  var pLen = polyRing.length;
  for (var i = 0; i < chain.length; i++) {
    var pt = chain[i];
    if (pt && isPointInOrOnPolygon2D(pt[0], pt[1], polyRing)) return true;
  }
  for (var s = 0; s < chain.length - 1; s++) {
    var p1 = chain[s];
    var p2 = chain[s + 1];
    if (!p1 || !p2) continue;
    for (var m = 0; m < pLen; m++) {
      var q1 = polyRing[m];
      var q2 = polyRing[(m + 1) % pLen];
      if (doSegmentsIntersectOrTouch2D(p1[0], p1[1], p2[0], p2[1], q1[0], q1[1], q2[0], q2[1])) {
        return true;
      }
    }
  }
  return false;
}

function doesRawFeatureTouchOrEnterPolygon(rawFeat, polyRing, polyBBox) {
  if (!rawFeat || !rawFeat.geometry || isStandaloneRawDxfTextFeature(rawFeat)) return false;

  // 블록 삽입점이 다각형 안/경계에 있으면 즉시 포함
  var props = rawFeat.properties || {};
  if (props.blockInsertX != null && props.blockInsertY != null) {
    if (!rawFeat._cachedInsLngLat && window.DxfToGeoJSON) {
      rawFeat._cachedInsLngLat = window.DxfToGeoJSON.dxfToLngLat(parseFloat(props.blockInsertX), parseFloat(props.blockInsertY));
    }
    var insLL = rawFeat._cachedInsLngLat;
    if (insLL && insLL[0] >= polyBBox.minLng - POLY_TOUCH_EPS_DEG && insLL[0] <= polyBBox.maxLng + POLY_TOUCH_EPS_DEG &&
        insLL[1] >= polyBBox.minLat - POLY_TOUCH_EPS_DEG && insLL[1] <= polyBBox.maxLat + POLY_TOUCH_EPS_DEG) {
      if (isPointInOrOnPolygon2D(insLL[0], insLL[1], polyRing)) return true;
    }
  }

  var b = getRawFeatureLatLngBounds(rawFeat);
  if (!b) return false;
  if (b.maxLng + POLY_TOUCH_EPS_DEG < polyBBox.minLng ||
      b.minLng - POLY_TOUCH_EPS_DEG > polyBBox.maxLng ||
      b.maxLat + POLY_TOUCH_EPS_DEG < polyBBox.minLat ||
      b.minLat - POLY_TOUCH_EPS_DEG > polyBBox.maxLat) {
    return false;
  }

  var gType = rawFeat.geometry.type;
  var coords = rawFeat.geometry.coordinates;
  if (!coords) return false;

  if (gType === 'Point') {
    return isPointInOrOnPolygon2D(coords[0], coords[1], polyRing);
  }
  if (gType === 'LineString') {
    return doesCoordChainTouchOrEnterPolygon(coords, polyRing);
  }
  if (gType === 'Polygon') {
    for (var r = 0; r < coords.length; r++) {
      if (doesCoordChainTouchOrEnterPolygon(coords[r], polyRing)) return true;
    }
    // 닫힌 대형 도면 폴리곤 내부에 사용자 다각형이 통째로 들어간 경우까지 포착
    if (coords[0] && coords[0].length >= 3 && polyRing[0]) {
      if (isPointInOrOnPolygon2D(polyRing[0][0], polyRing[0][1], coords[0])) return true;
    }
  }
  return false;
}

function computePolygonMatchedGroups() {
  var result = { groups: [], byCategory: {} };
  if (!polygonGrayVertices || polygonGrayVertices.length < 3 || !dxfRawFeaturesSource || !spatialIndex) {
    return result;
  }

  var polyRing = [];
  var minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (var i = 0; i < polygonGrayVertices.length; i++) {
    var v = polygonGrayVertices[i];
    polyRing.push([v.lng, v.lat]);
    if (v.lng < minLng) minLng = v.lng;
    if (v.lng > maxLng) maxLng = v.lng;
    if (v.lat < minLat) minLat = v.lat;
    if (v.lat > maxLat) maxLat = v.lat;
  }
  var polyBBox = { minLng: minLng, maxLng: maxLng, minLat: minLat, maxLat: maxLat };

  var startLatCell = Math.floor(minLat / spatialIndexCellSize);
  var endLatCell = Math.floor(maxLat / spatialIndexCellSize);
  var startLngCell = Math.floor(minLng / spatialIndexCellSize);
  var endLngCell = Math.floor(maxLng / spatialIndexCellSize);

  var matchedMap = {};
  function testRawList(list) {
    if (!list) return;
    for (var idx = 0; idx < list.length; idx++) {
      var rf = list[idx];
      if (!rf) continue;
      var gk = rf._groupKey;
      if (!gk || matchedMap[gk]) continue;
      if (doesRawFeatureTouchOrEnterPolygon(rf, polyRing, polyBBox)) {
        matchedMap[gk] = true;
      }
    }
  }

  var cellCount = (endLatCell - startLatCell + 1) * (endLngCell - startLngCell + 1);
  if (cellCount <= SPATIAL_MAX_CELL_LOOP) {
    for (var la = startLatCell; la <= endLatCell; la++) {
      for (var ln = startLngCell; ln <= endLngCell; ln++) {
        testRawList(spatialIndex[la + ',' + ln]);
      }
    }
  } else {
    Object.keys(spatialIndex).forEach(function (k) {
      var comma = k.indexOf(',');
      var la = parseInt(k.substring(0, comma), 10);
      var ln = parseInt(k.substring(comma + 1), 10);
      if (la >= startLatCell && la <= endLatCell && ln >= startLngCell && ln <= endLngCell) {
        testRawList(spatialIndex[k]);
      }
    });
  }
  if (spatialIndexOversize && spatialIndexOversize.length > 0) {
    testRawList(spatialIndexOversize);
  }

  var matchedKeys = Object.keys(matchedMap);
  result.groups = matchedKeys;
  for (var mIdx = 0; mIdx < matchedKeys.length; mIdx++) {
    var gKey = matchedKeys[mIdx];
    var cat = dxfGroupCategoryMap[gKey] || '기타';
    if (!result.byCategory[cat]) result.byCategory[cat] = [];
    result.byCategory[cat].push(gKey);
  }
  return result;
}

function clearPolygonGrayVisuals() {
  for (var i = 0; i < polygonGrayMarkers.length; i++) {
    if (polygonGrayMarkers[i] && polygonGrayMarkers[i].setMap) {
      polygonGrayMarkers[i].setMap(null);
    }
  }
  polygonGrayMarkers = [];
  if (polygonGrayShape) {
    polygonGrayShape.setMap(null);
    polygonGrayShape = null;
  }
}

function refreshPolygonGrayOverlayAndBar(customStatusMsg) {
  clearPolygonGrayVisuals();
  var statusEl = document.getElementById('poly-gray-status-text');
  var selectEl = document.getElementById('poly-gray-filter-select');
  var undoBtn = document.getElementById('poly-gray-undo-btn');

  var n = polygonGrayVertices.length;
  if (map && n > 0 && typeof google !== 'undefined' && google.maps) {
    var vertexSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">' +
      '<circle cx="8" cy="8" r="6" fill="#0284c7" stroke="#ffffff" stroke-width="2"/></svg>';
    var vIcon = {
      url: 'data:image/svg+xml,' + encodeURIComponent(vertexSvg),
      scaledSize: new google.maps.Size(13, 13),
      anchor: new google.maps.Point(6.5, 6.5)
    };
    for (var i = 0; i < n; i++) {
      var vm = new google.maps.Marker({
        map: map,
        position: polygonGrayVertices[i],
        icon: vIcon,
        clickable: false,
        zIndex: 9999
      });
      polygonGrayMarkers.push(vm);
    }

    if (n === 2) {
      polygonGrayShape = new google.maps.Polyline({
        map: map,
        path: polygonGrayVertices,
        strokeColor: '#0284c7',
        strokeOpacity: 0.9,
        strokeWeight: 2.5,
        clickable: false
      });
    } else if (n >= 3) {
      polygonGrayShape = new google.maps.Polygon({
        map: map,
        paths: polygonGrayVertices,
        strokeColor: '#0284c7',
        strokeOpacity: 0.95,
        strokeWeight: 2.5,
        fillColor: '#0284c7',
        fillOpacity: 0.14,
        clickable: false
      });
    }
  }

  if (undoBtn) {
    undoBtn.textContent = n > 0 ? '점 취소' : (polygonGrayUndoStack.length > 0 ? '되돌리기' : '점 취소');
  }

  if (n < 3) {
    if (statusEl) {
      if (customStatusMsg) {
        statusEl.textContent = customStatusMsg;
      } else if (n === 0) {
        statusEl.textContent = '지도 위 꼭짓점을 3개 이상 터치하세요';
      } else {
        statusEl.textContent = n + '개 점 선택됨 (' + (3 - n) + '개 더 터치하여 다각형 완성)';
      }
    }
    if (selectEl) {
      selectEl.innerHTML = '<option value="__ALL__">전체 객체 (점 3개 이상 선택)</option>';
    }
    return;
  }

  var matched = computePolygonMatchedGroups();
  var totalCnt = matched.groups.length;
  if (statusEl) {
    statusEl.textContent = customStatusMsg || (n + '개 점 · 범위 내/걸친 객체 ' + totalCnt + '개');
  }

  if (selectEl) {
    var prevVal = selectEl.value || '__ALL__';
    selectEl.innerHTML = '';

    var allOpt = document.createElement('option');
    allOpt.value = '__ALL__';
    allOpt.textContent = '전체 객체 (' + totalCnt + '개)';
    selectEl.appendChild(allOpt);

    var catNames = Object.keys(matched.byCategory);
    catNames.sort(function (a, b) {
      var diff = matched.byCategory[b].length - matched.byCategory[a].length;
      return diff !== 0 ? diff : a.localeCompare(b, 'ko');
    });
    catNames.forEach(function (cName) {
      var opt = document.createElement('option');
      opt.value = cName;
      opt.textContent = cName + ' (' + matched.byCategory[cName].length + '개)';
      selectEl.appendChild(opt);
    });

    if (prevVal !== '__ALL__' && matched.byCategory[prevVal]) {
      selectEl.value = prevVal;
    } else {
      selectEl.value = '__ALL__';
    }
  }
}

function startPolygonGrayMode() {
  if (!dxfData || !dxfRawFeaturesSource || dxfRawFeaturesSource.length === 0) {
    alert('열려 있는 도면이 없습니다. 먼저 DXF 도면을 열어주세요.');
    return;
  }
  ensureMap();
  if (!map) return;

  if (isRelocatingMode) cancelRelocatingMode();
  hideContextMenu();
  hideStreetlightBottomSheet();
  hideObjectVisibilityModal();
  if (mapTypeSelector) mapTypeSelector.classList.remove('show');

  isPolygonGrayMode = true;
  polygonGrayVertices = [];

  if (polygonGrayMapClickListener) {
    google.maps.event.removeListener(polygonGrayMapClickListener);
    polygonGrayMapClickListener = null;
  }
  polygonGrayMapClickListener = map.addListener('click', function (e) {
    if (!isPolygonGrayMode || !e || !e.latLng) return;
    addPolygonGrayVertex(e.latLng);
  });

  var bar = document.getElementById('polygon-gray-bar');
  if (bar) bar.style.display = 'flex';
  refreshPolygonGrayOverlayAndBar();
  pushModalHistoryState();
  showToast('다각형 꼭짓점을 3개 이상 터치해 범위를 지정하세요.');
}

function exitPolygonGrayMode(silent) {
  isPolygonGrayMode = false;
  polygonGrayVertices = [];
  clearPolygonGrayVisuals();
  if (polygonGrayMapClickListener) {
    google.maps.event.removeListener(polygonGrayMapClickListener);
    polygonGrayMapClickListener = null;
  }
  var bar = document.getElementById('polygon-gray-bar');
  if (bar) bar.style.display = 'none';
  if (!silent) {
    showToast('범위 회색 지정 모드를 종료했습니다.');
  }
}

function addPolygonGrayVertex(latLng) {
  if (!isPolygonGrayMode || !latLng) return;
  var lat = typeof latLng.lat === 'function' ? latLng.lat() : latLng.lat;
  var lng = typeof latLng.lng === 'function' ? latLng.lng() : latLng.lng;
  if (!isFinite(lat) || !isFinite(lng)) return;
  polygonGrayVertices.push({ lat: lat, lng: lng });
  refreshPolygonGrayOverlayAndBar();
}

function executePolygonGrayAction(makeGray) {
  if (!isPolygonGrayMode) return;
  if (polygonGrayVertices.length < 3) {
    showToast('먼저 지도에 꼭짓점을 3개 이상 터치해 다각형 범위를 만들어 주세요.');
    return;
  }

  var matched = computePolygonMatchedGroups();
  var selectEl = document.getElementById('poly-gray-filter-select');
  var selCat = selectEl ? selectEl.value : '__ALL__';
  var targetGroups = (selCat && selCat !== '__ALL__') ? (matched.byCategory[selCat] || []) : matched.groups;

  if (!targetGroups || targetGroups.length === 0) {
    showToast('지정한 다각형 범위에 걸친 대상 객체가 없습니다.');
    return;
  }

  if (makeGray) {
    ensureGrayDisplayEnabledForManualAction();
  }

  var undoChanges = [];
  var stillGrayByOtherReason = 0;
  for (var i = 0; i < targetGroups.length; i++) {
    var gk = targetGroups[i];
    var wasManual = manualGrayGroups[gk] === true;
    if (makeGray) {
      if (!wasManual) {
        manualGrayGroups[gk] = true;
        undoChanges.push({ groupKey: gk, prev: false });
        applySingleGroupStyleOnMap(gk);
      }
    } else {
      if (wasManual) {
        delete manualGrayGroups[gk];
        undoChanges.push({ groupKey: gk, prev: true });
        applySingleGroupStyleOnMap(gk);
      }
      if (isGroupCurrentlyGray(gk)) {
        stillGrayByOtherReason++;
      }
    }
  }

  if (undoChanges.length > 0) {
    polygonGrayUndoStack.push(undoChanges);
    if (polygonGrayUndoStack.length > 20) polygonGrayUndoStack.shift();
    saveManualGrayState();
  }

  polygonGrayVertices = [];
  var targetLabel = (selCat && selCat !== '__ALL__') ? ('[' + selCat + '] ') : '';
  var doneMsg;
  if (makeGray) {
    doneMsg = targetLabel + targetGroups.length + '개 회색 적용 완료 (추가 범위 터치 또는 닫기)';
    showToast(targetLabel + targetGroups.length + '개 객체를 회색으로 변경했습니다.');
  } else {
    doneMsg = targetLabel + undoChanges.length + '개 원색 복구 완료';
    if (stillGrayByOtherReason > 0) {
      showToast(undoChanges.length + '개 복구 완료 (' + stillGrayByOtherReason + '개는 조사마커·레이어 지정 상태 유지)');
    } else {
      showToast(targetLabel + targetGroups.length + '개 객체를 원래 색상으로 복구했습니다.');
    }
  }
  refreshPolygonGrayOverlayAndBar(doneMsg);
}

function handlePolygonGrayUndo() {
  if (!isPolygonGrayMode) return;
  if (polygonGrayVertices.length > 0) {
    polygonGrayVertices.pop();
    refreshPolygonGrayOverlayAndBar();
    return;
  }
  if (polygonGrayUndoStack.length === 0) {
    showToast('되돌릴 점이나 이전 작업이 없습니다.');
    return;
  }
  var lastBatch = polygonGrayUndoStack.pop();
  for (var i = 0; i < lastBatch.length; i++) {
    var item = lastBatch[i];
    if (item.prev) {
      manualGrayGroups[item.groupKey] = true;
    } else {
      delete manualGrayGroups[item.groupKey];
    }
    applySingleGroupStyleOnMap(item.groupKey);
  }
  saveManualGrayState();
  refreshPolygonGrayOverlayAndBar('이전 범위 작업(' + lastBatch.length + '개)을 되돌렸습니다.');
  showToast('이전 범위 작업(' + lastBatch.length + '개)을 되돌렸습니다.');
}

var _polygonGrayBarBound = false;
function bindPolygonGrayBarEvents() {
  if (_polygonGrayBarBound) return;
  var applyBtn = document.getElementById('poly-gray-apply-btn');
  var restoreBtn = document.getElementById('poly-gray-restore-btn');
  var undoBtn = document.getElementById('poly-gray-undo-btn');
  var closeBtn = document.getElementById('poly-gray-close-btn');
  if (!applyBtn && !closeBtn) return;
  _polygonGrayBarBound = true;

  if (applyBtn) {
    applyBtn.addEventListener('click', function () {
      executePolygonGrayAction(true);
    });
  }
  if (restoreBtn) {
    restoreBtn.addEventListener('click', function () {
      executePolygonGrayAction(false);
    });
  }
  if (undoBtn) {
    undoBtn.addEventListener('click', handlePolygonGrayUndo);
  }
  if (closeBtn) {
    closeBtn.addEventListener('click', function () {
      exitPolygonGrayMode(false);
    });
  }
}



