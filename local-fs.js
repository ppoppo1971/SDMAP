/**
 * local-fs.js - 안드로이드/PC 브라우저 File System Access API 기반 로컬 내부저장소 관리 모듈 (V02 안정화 버전)
 *
 * 핵심 안정화 사항:
 * 1. 모든 비대화형 IndexedDB / FileSystem 호출에 1.0~1.2초 타임아웃 적용 (안드로이드 구형/죽은 핸들 무한대기 원천 차단)
 * 2. 응답 없는 손상 핸들 감지 시 즉시 자동 초기화(Self-Healing)로 앱 멈춤 방지
 * 3. 도면별 실제 쓰기 준비 완료 상태(isReadySync) 메모리 캐싱 -> 촬영 버튼 터치 시 0.0초 동기 실행 보장
 * 4. showDirectoryPicker / requestPermission 호출 시 비동기 선행 대기 제거 -> 안드로이드 사용자 터치 제스처 100% 보존
 */
(function (window) {
  'use strict';

  var DB_NAME = 'SDMAP_LOCAL_FS';
  var DB_VERSION = 1;
  var HANDLE_STORE = 'handles';
  var FAST_TIMEOUT_MS = 1200;
  var WRITE_TIMEOUT_MS = 5000;
  var META_WRITE_TIMEOUT_MS = 10000;

  var _dbInstance = null;
  var _dbPromise = null;
  var _baseDirHandle = null;
  var _baseDirName = '';
  try {
    _baseDirName = localStorage.getItem('sdmap_base_dir_name') || '';
  } catch (e) {}

  // 세션 내 실시간 검증 상태 캐시 (0.0ms 동기 조회용)
  var _basePermissionGranted = false;
  var _drawingFolderHandles = {};
  var _verifiedDrawings = {};
  var _lastBaseStatus = 'unknown';

  // 공통 타임아웃 래퍼 (무한 대기 절대 방지)
  function withTimeout(promise, ms, timeoutVal, onTimeout) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        if (typeof onTimeout === 'function') {
          try { onTimeout(); } catch (e) {}
        }
        resolve(timeoutVal);
      }, ms);

      Promise.resolve(promise).then(function (val) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      }).catch(function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(timeoutVal);
      });
    });
  }

  // File System Access API 지원 여부 확인
  function isSupported() {
    return typeof window.showDirectoryPicker === 'function';
  }

  // iOS 기기 판별 (File System API 미지원)
  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  // 폴더/파일명 안전화 (확장자 제거 및 특수문자 변환)
  function sanitizeDrawingName(dxfFullName) {
    if (!dxfFullName) return '미지정도면';
    var clean = String(dxfFullName).replace(/\.[^/.]+$/, '');
    return clean.replace(/[\\/:*?"<>|]/g, '_').trim() || '미지정도면';
  }

  // 손상되거나 응답 없는 폴더 핸들 및 DB 완전 초기화 (자동 복구)
  function purgeDeadStorage(reason) {
    console.warn('[localFs] 응답 없는 폴더 핸들 자동 초기화:', reason || '');
    _baseDirHandle = null;
    _baseDirName = '';
    _basePermissionGranted = false;
    _drawingFolderHandles = {};
    _verifiedDrawings = {};
    _lastBaseStatus = 'no_folder';

    try {
      localStorage.removeItem('sdmap_base_dir_name');
    } catch (e) {}

    try {
      if (_dbInstance && typeof _dbInstance.close === 'function') {
        _dbInstance.close();
      }
    } catch (e2) {}
    _dbInstance = null;
    _dbPromise = null;

    try {
      if (window.indexedDB) {
        indexedDB.deleteDatabase(DB_NAME);
      }
    } catch (e3) {}
  }

  // 루트 폴더 핸들 삭제 (사용자 초기화 또는 폴더 삭제 감지 시)
  function clearBaseDirHandle() {
    _baseDirHandle = null;
    _baseDirName = '';
    _basePermissionGranted = false;
    _drawingFolderHandles = {};
    _verifiedDrawings = {};
    _lastBaseStatus = 'no_folder';

    try {
      localStorage.removeItem('sdmap_base_dir_name');
    } catch (e) {}

    openDbSafe().then(function (db) {
      if (!db) return;
      try {
        var tx = db.transaction(HANDLE_STORE, 'readwrite');
        tx.objectStore(HANDLE_STORE).clear();
      } catch (e) {}
    });
  }

  // IndexedDB 열기 (타임아웃 보호 포함)
  function openDbSafe() {
    if (_dbInstance) return Promise.resolve(_dbInstance);
    if (!_dbPromise) {
      _dbPromise = new Promise(function (resolve) {
        if (!window.indexedDB) {
          resolve(null);
          return;
        }
        var request;
        try {
          request = indexedDB.open(DB_NAME, DB_VERSION);
        } catch (err) {
          resolve(null);
          return;
        }
        request.onupgradeneeded = function (e) {
          try {
            var db = e.target.result;
            if (!db.objectStoreNames.contains(HANDLE_STORE)) {
              db.createObjectStore(HANDLE_STORE);
            }
          } catch (ue) {}
        };
        request.onsuccess = function (e) {
          _dbInstance = e.target.result;
          resolve(_dbInstance);
        };
        request.onerror = function () {
          _dbPromise = null;
          resolve(null);
        };
        request.onblocked = function () {
          _dbPromise = null;
          resolve(null);
        };
      });
    }
    return withTimeout(_dbPromise, FAST_TIMEOUT_MS, null, function () {
      purgeDeadStorage('openDb timeout');
    });
  }

  // 저장된 루트 폴더 핸들 불러오기 (타임아웃 및 자동 복구 포함)
  function loadSavedBaseDirHandle() {
    if (_baseDirHandle) return Promise.resolve(_baseDirHandle);
    return openDbSafe().then(function (db) {
      if (!db) return null;
      var readPromise = new Promise(function (resolve) {
        try {
          var tx = db.transaction(HANDLE_STORE, 'readonly');
          var store = tx.objectStore(HANDLE_STORE);
          var req = store.get('baseDirHandle');
          req.onsuccess = function () {
            if (req.result) {
              _baseDirHandle = req.result;
              if (_baseDirHandle.name && !_baseDirName) {
                _baseDirName = _baseDirHandle.name;
                try { localStorage.setItem('sdmap_base_dir_name', _baseDirName); } catch (e) {}
              }
              resolve(_baseDirHandle);
            } else {
              resolve(null);
            }
          };
          req.onerror = function () { resolve(null); };
        } catch (e) {
          resolve(null);
        }
      });
      return withTimeout(readPromise, FAST_TIMEOUT_MS, '__timeout__').then(function (res) {
        if (res === '__timeout__') {
          purgeDeadStorage('loadSavedBaseDirHandle timeout');
          return null;
        }
        if (!res && _baseDirName) {
          // 핸들이 없는데 이름만 남은 불일치 상태 정리
          _baseDirName = '';
          try { localStorage.removeItem('sdmap_base_dir_name'); } catch (e) {}
        }
        return res;
      });
    });
  }

  // 루트 폴더 핸들 영구 저장 (메모리 즉시 반영 + 백그라운드 DB 기록)
  function saveBaseDirHandle(handle) {
    _baseDirHandle = handle;
    _baseDirName = (handle && handle.name) ? handle.name : '선택된 폴더';
    _basePermissionGranted = true;
    _drawingFolderHandles = {};
    _verifiedDrawings = {};
    _lastBaseStatus = 'granted';

    try {
      localStorage.setItem('sdmap_base_dir_name', _baseDirName);
    } catch (e) {}

    return openDbSafe().then(function (db) {
      if (!db) return;
      var writePromise = new Promise(function (resolve) {
        try {
          var tx = db.transaction(HANDLE_STORE, 'readwrite');
          var store = tx.objectStore(HANDLE_STORE);
          store.put(handle, 'baseDirHandle');
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (err) {
          resolve(false);
        }
      });
      return withTimeout(writePromise, FAST_TIMEOUT_MS, false);
    });
  }

  // 안전한 queryPermission (무한 대기 시 죽은 핸들로 판정)
  async function queryPermissionSafe(handle, readWrite) {
    if (!handle || typeof handle.queryPermission !== 'function') return 'granted';
    var mode = readWrite ? 'readwrite' : 'read';
    var permPromise;
    try {
      permPromise = handle.queryPermission({ mode: mode });
    } catch (e) {
      return 'prompt';
    }
    var res = await withTimeout(permPromise, 1000, '__timeout__');
    if (res === '__timeout__') {
      purgeDeadStorage('queryPermission timeout');
      return 'dead';
    }
    return res || 'prompt';
  }

  // 실제 디스크 상에 폴더가 살아있는지 빠르게 점검 (1초 제한)
  async function probeDirectoryAlive(handle) {
    if (!handle) return false;
    var probePromise = (async function () {
      if (typeof handle.values === 'function') {
        var iter = handle.values();
        await iter.next();
      } else if (typeof handle.entries === 'function') {
        var iter2 = handle.entries();
        await iter2.next();
      }
      return 'alive';
    })();

    var status = await withTimeout(
      probePromise.catch(function (err) {
        if (err && err.name === 'NotFoundError') return 'not_found';
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) return 'not_allowed';
        return 'error';
      }),
      1000,
      '__timeout__'
    );

    if (status === '__timeout__' || status === 'not_found') {
      purgeDeadStorage('directory probe: ' + status);
      return false;
    }
    if (status === 'not_allowed') {
      _basePermissionGranted = false;
      _lastBaseStatus = 'prompt';
      return false;
    }
    return status === 'alive';
  }

  // 폴더 읽기/쓰기 권한 검사 및 요청
  async function verifyPermission(handle, readWrite) {
    if (!handle) return false;
    var perm = await queryPermissionSafe(handle, readWrite);
    if (perm === 'dead') return false;
    if (perm === 'granted') {
      if (readWrite && handle === _baseDirHandle) _basePermissionGranted = true;
      return true;
    }
    try {
      if (typeof handle.requestPermission === 'function') {
        var reqPerm = await withTimeout(
          handle.requestPermission({ mode: readWrite ? 'readwrite' : 'read' }),
          15000,
          'denied'
        );
        if (reqPerm === 'granted') {
          if (readWrite && handle === _baseDirHandle) _basePermissionGranted = true;
          return true;
        }
      }
    } catch (e) {
      if (!readWrite) {
        var rPerm = await queryPermissionSafe(handle, false);
        if (rPerm === 'granted') return true;
      }
    }
    return false;
  }

  /**
   * [사용자 버튼 터치 직후 동기 호출 전용 #1]
   * 기존에 저장된 _baseDirHandle에 대해 선행 await 없이 첫 줄에서 즉시 requestPermission 실행
   */
  async function requestExistingBasePermission(drawingName) {
    if (!_baseDirHandle || typeof _baseDirHandle.requestPermission !== 'function') {
      return false;
    }
    try {
      // ★ 안드로이드 크롬 User Activation 유지를 위해 선행 await 없이 즉시 호출!
      var permPromise = _baseDirHandle.requestPermission({ mode: 'readwrite' });
      var perm = await withTimeout(permPromise, 15000, '__timeout__');
      if (perm === '__timeout__') {
        purgeDeadStorage('requestPermission timeout');
        return false;
      }
      if (perm !== 'granted') {
        _basePermissionGranted = false;
        _lastBaseStatus = perm || 'prompt';
        return false;
      }

      var alive = await probeDirectoryAlive(_baseDirHandle);
      if (!alive) return false;

      _basePermissionGranted = true;
      _baseDirName = _baseDirHandle.name || _baseDirName || '작업폴더';
      try { localStorage.setItem('sdmap_base_dir_name', _baseDirName); } catch (e) {}

      if (drawingName) {
        var folder = await ensureDrawingSubfolderInternal(drawingName);
        if (!folder) return false;
      }
      _lastBaseStatus = 'granted';
      return true;
    } catch (err) {
      console.warn('[localFs] 기존 폴더 권한 승인 실패:', err);
      if (err && err.name === 'NotFoundError') {
        clearBaseDirHandle();
      }
      return false;
    }
  }

  /**
   * [사용자 버튼 터치 직후 동기 호출 전용 #2]
   * 선행 await 없이 첫 줄에서 즉시 window.showDirectoryPicker 실행 (안드로이드 보안 차단 원천 해결)
   */
  async function pickBaseDirectory(drawingName) {
    if (!isSupported()) {
      alert('현재 브라우저에서는 실제 폴더 저장 기능(File System Access API)을 지원하지 않습니다.\n안드로이드 Chrome 최신 버전을 권장합니다.');
      return null;
    }
    try {
      // ★ 안드로이드 크롬 User Activation 유지를 위해 선행 await 없이 즉시 호출!
      var handle = await window.showDirectoryPicker({
        id: 'sdmap_survey_root',
        mode: 'readwrite',
        startIn: 'documents'
      });
      if (handle) {
        await saveBaseDirHandle(handle);
        if (drawingName) {
          await ensureDrawingSubfolderInternal(drawingName);
        }
        return handle;
      }
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        console.error('[localFs] 폴더 선택 실패:', err);
        var msg = String((err && err.message) || '').toLowerCase();
        if (err.name === 'SecurityError' || err.name === 'NotAllowedError' || msg.indexOf('not allowed') !== -1 || msg.indexOf('security') !== -1 || msg.indexOf('gesture') !== -1) {
          alert(
            '⚠️ 선택하신 폴더는 안드로이드 보안 정책에 의해 접근이 차단되었습니다.\n\n' +
            '• [다운로드(Download)] 폴더나 시스템 루트는 보안상 브라우저 접근이 금지되어 있습니다.\n' +
            '• 반드시 스마트폰의 [문서(Documents)] 폴더 안이나 [내장 메모리] 아래에 새 작업 폴더(예: 평택)를 만들어 선택해 주세요.'
          );
        } else {
          alert('폴더를 선택하지 못했습니다:\n' + (err.message || err));
        }
      }
    }
    return null;
  }

  // 내부 전용: 이미 권한이 승인된 _baseDirHandle 아래에 [도면명] 서브폴더 생성/연결
  async function ensureDrawingSubfolderInternal(drawingName) {
    if (!drawingName || !_baseDirHandle) return null;
    var cleanName = sanitizeDrawingName(drawingName);
    try {
      var subPromise = _baseDirHandle.getDirectoryHandle(cleanName, { create: true });
      var subFolder = await withTimeout(subPromise, FAST_TIMEOUT_MS, null);
      if (subFolder) {
        _drawingFolderHandles[cleanName] = subFolder;
        _verifiedDrawings[cleanName] = true;
        _lastBaseStatus = 'granted';
        saveDrawingFolderHandle(cleanName, subFolder).catch(function () {});
        return subFolder;
      }
    } catch (e) {
      console.warn('[localFs] 도면 서브폴더 생성 실패:', cleanName, e);
    }
    delete _verifiedDrawings[cleanName];
    return null;
  }

  // 루트 폴더 핸들 가져오기 (권한 검증 포함)
  async function getBaseDirectory(readWrite) {
    if (readWrite === undefined) readWrite = true;
    if (!_baseDirHandle) {
      _baseDirHandle = await loadSavedBaseDirHandle();
    }
    if (!_baseDirHandle) return null;

    if (readWrite && _basePermissionGranted) {
      return _baseDirHandle;
    }

    var hasPermission = await verifyPermission(_baseDirHandle, readWrite);
    if (!hasPermission) return null;
    return _baseDirHandle;
  }

  // 도면별 폴더 핸들 영구 저장
  async function saveDrawingFolderHandle(drawingName, handle) {
    if (!drawingName || !handle) return;
    var cleanName = sanitizeDrawingName(drawingName);
    _drawingFolderHandles[cleanName] = handle;
    return openDbSafe().then(function (db) {
      if (!db) return;
      var p = new Promise(function (resolve) {
        try {
          var tx = db.transaction(HANDLE_STORE, 'readwrite');
          tx.objectStore(HANDLE_STORE).put(handle, 'folder_' + cleanName);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { resolve(); };
        } catch (e) { resolve(); }
      });
      return withTimeout(p, FAST_TIMEOUT_MS, undefined);
    });
  }

  // 도면별 폴더 핸들 불러오기
  async function loadDrawingFolderHandle(drawingName) {
    if (!drawingName) return null;
    var cleanName = sanitizeDrawingName(drawingName);
    if (_drawingFolderHandles[cleanName]) return _drawingFolderHandles[cleanName];

    return openDbSafe().then(function (db) {
      if (!db) return null;
      var p = new Promise(function (resolve) {
        try {
          var tx = db.transaction(HANDLE_STORE, 'readonly');
          var req = tx.objectStore(HANDLE_STORE).get('folder_' + cleanName);
          req.onsuccess = function () {
            if (req.result) {
              _drawingFolderHandles[cleanName] = req.result;
              resolve(req.result);
            } else {
              resolve(null);
            }
          };
          req.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
      return withTimeout(p, FAST_TIMEOUT_MS, null);
    });
  }

  // 도면별 서브폴더 핸들 가져오기 (autoCreate=false일 때는 절대 권한 팝업을 띄우지 않고 타임아웃 내 반환)
  async function getDrawingFolder(drawingName, autoCreate) {
    if (autoCreate === undefined) autoCreate = true;
    if (!drawingName) return null;

    var cleanName = sanitizeDrawingName(drawingName);
    var isWrite = !!autoCreate;

    if (isWrite && _baseDirHandle && _basePermissionGranted && _drawingFolderHandles[cleanName] && _verifiedDrawings[cleanName]) {
      return _drawingFolderHandles[cleanName];
    }

    if (!_baseDirHandle) {
      _baseDirHandle = await loadSavedBaseDirHandle();
    }
    if (!_baseDirHandle) return null;

    if (!isWrite) {
      var rPerm = await queryPermissionSafe(_baseDirHandle, false);
      if (rPerm !== 'granted') return null;
      try {
        var subRead = await withTimeout(_baseDirHandle.getDirectoryHandle(cleanName, { create: false }), FAST_TIMEOUT_MS, null);
        if (subRead) {
          _drawingFolderHandles[cleanName] = subRead;
          return subRead;
        }
      } catch (re) {}
      return null;
    }

    // 쓰기 모드: 이미 권한이 있는지 먼저 확인
    var wPerm = _basePermissionGranted ? 'granted' : await queryPermissionSafe(_baseDirHandle, true);
    if (wPerm === 'dead') return null;
    if (wPerm !== 'granted') {
      var ok = await verifyPermission(_baseDirHandle, true);
      if (!ok) return null;
    }
    _basePermissionGranted = true;
    return await ensureDrawingSubfolderInternal(drawingName);
  }

  /**
   * 도면 로드 직후 호출되는 비대화형 준비 함수:
   * - 응답 없는 핸들은 1.2초 내 자동 청소
   * - 이미 쓰기 권한이 허용된 기준 폴더가 있다면 [도면명] 서브폴더까지 즉시 자동 생성하여 0초 촬영 대기 상태로 전환!
   */
  async function prepareDrawingStorage(drawingName) {
    if (!isSupported()) {
      _lastBaseStatus = 'unsupported';
      return 'unsupported';
    }
    if (!drawingName) {
      _lastBaseStatus = 'no_drawing';
      return 'no_drawing';
    }

    var status = await checkFolderStatus(drawingName);
    if (status === 'sub_not_created' && _baseDirHandle && _basePermissionGranted) {
      var created = await ensureDrawingSubfolderInternal(drawingName);
      if (created) {
        _lastBaseStatus = 'granted';
        return 'granted';
      }
    }
    return status;
  }

  // 폴더 권한 및 디스크 존재 여부 비동기 점검 (최대 1.2초 내 100% 종료 보장)
  async function checkFolderStatus(drawingName) {
    if (!isSupported()) {
      _lastBaseStatus = 'unsupported';
      return 'unsupported';
    }
    if (!drawingName) {
      _lastBaseStatus = 'no_drawing';
      return 'no_drawing';
    }
    var cleanName = sanitizeDrawingName(drawingName);

    if (!_baseDirHandle) {
      _baseDirHandle = await loadSavedBaseDirHandle();
    }
    if (!_baseDirHandle) {
      _basePermissionGranted = false;
      delete _verifiedDrawings[cleanName];
      _lastBaseStatus = 'no_folder';
      return 'no_folder';
    }

    // 1. 루트 작업 폴더 권한 확인 (1초 타임아웃)
    var perm = await queryPermissionSafe(_baseDirHandle, true);
    if (perm === 'dead' || !_baseDirHandle) {
      _basePermissionGranted = false;
      delete _verifiedDrawings[cleanName];
      _lastBaseStatus = 'no_folder';
      return 'no_folder';
    }
    if (perm !== 'granted') {
      _basePermissionGranted = false;
      delete _verifiedDrawings[cleanName];
      _lastBaseStatus = perm; // 'prompt' 또는 'denied'
      return perm;
    }

    // 2. 루트 폴더 실제 디스크 존재 여부 확인 (1초 타임아웃)
    var alive = await probeDirectoryAlive(_baseDirHandle);
    if (!alive || !_baseDirHandle) {
      _basePermissionGranted = false;
      delete _verifiedDrawings[cleanName];
      _lastBaseStatus = _baseDirHandle ? 'prompt' : 'no_folder';
      return _lastBaseStatus;
    }

    _basePermissionGranted = true;
    if (_baseDirHandle.name && _baseDirName !== _baseDirHandle.name) {
      _baseDirName = _baseDirHandle.name;
      try { localStorage.setItem('sdmap_base_dir_name', _baseDirName); } catch (e) {}
    }

    // 3. 도면 서브폴더 존재 확인
    try {
      var subCheckPromise = _baseDirHandle.getDirectoryHandle(cleanName, { create: false }).then(
        function (sub) { return { ok: true, sub: sub }; },
        function (err) { return { ok: false, err: err }; }
      );
      var subRes = await withTimeout(subCheckPromise, FAST_TIMEOUT_MS, { ok: false, timeout: true });
      if (subRes && subRes.ok && subRes.sub) {
        _drawingFolderHandles[cleanName] = subRes.sub;
        _verifiedDrawings[cleanName] = true;
        _lastBaseStatus = 'granted';
        return 'granted';
      }
      if (subRes && subRes.err && subRes.err.name === 'NotFoundError') {
        delete _drawingFolderHandles[cleanName];
        delete _verifiedDrawings[cleanName];
        _lastBaseStatus = 'sub_not_created';
        return 'sub_not_created';
      }
    } catch (e) {}

    delete _verifiedDrawings[cleanName];
    _lastBaseStatus = 'prompt';
    return 'prompt';
  }

  // 기존 호환용 ensureStorageReady
  async function ensureStorageReady(drawingName) {
    if (!isSupported()) return true;
    if (!drawingName) return false;
    if (isReadySync(drawingName)) return true;
    var st = await prepareDrawingStorage(drawingName);
    return st === 'granted';
  }

  // 0.0ms 동기 준비 상태 조회 (촬영/조사 시작 게이트 전용)
  function isReadySync(drawingName) {
    if (!isSupported()) return true;
    if (!drawingName) return false;
    var cleanName = sanitizeDrawingName(drawingName);
    return !!(_baseDirHandle && _basePermissionGranted && _verifiedDrawings[cleanName]);
  }

  // 기존 폴더 핸들이 메모리에 로드되어 있고 권한 재승인('prompt')만 필요한지 동기 조회
  function hasPendingHandleSync() {
    return !!(_baseDirHandle && !_basePermissionGranted);
  }

  function getLastStatus() {
    return _lastBaseStatus;
  }

  // 타임아웃·오류 시 미완성 writable(.crswap) 잠금을 반드시 abort 정리하는 공통 파일 쓰기 도우미
  async function _writeBlobSafely(folderHandle, fileName, blob, timeoutMs, logLabel) {
    if (!folderHandle || !fileName || !blob) return false;
    var writable = null;
    var timedOut = false;

    var writeOp = (async function () {
      try {
        var fileHandle = await folderHandle.getFileHandle(fileName, { create: true });
        if (timedOut) return false;
        writable = await fileHandle.createWritable();
        if (timedOut) {
          try { await writable.abort(); } catch (e) {}
          writable = null;
          return false;
        }
        await writable.write(blob);
        await writable.close();
        writable = null;
        return !timedOut;
      } catch (err) {
        console.error('[localFs] ' + logLabel + ' 저장 실패:', fileName, err);
        if (writable) {
          try { await writable.abort(); } catch (e) {}
          writable = null;
        }
        return false;
      }
    })();

    var ok = await withTimeout(
      writeOp,
      timeoutMs || WRITE_TIMEOUT_MS,
      false,
      function () {
        timedOut = true;
        if (writable) {
          try { Promise.resolve(writable.abort()).catch(function () {}); } catch (e) {}
        }
      }
    );
    return ok === true;
  }

  // 사진 파일을 도면 폴더에 직접 저장
  async function savePhotoFile(drawingName, fileName, blob) {
    if (!drawingName || !fileName || !blob) return false;
    var folderHandle = await getDrawingFolder(drawingName, true);
    if (!folderHandle) return false;
    return await _writeBlobSafely(folderHandle, fileName, blob, WRITE_TIMEOUT_MS, '사진 파일');
  }

  // 도면별 메타데이터 JSON 순차 쓰기 대기열 및 최신 스냅샷 병합 상태 (연속 저장 시 파일 충돌·중복 I/O 원천 차단)
  var _metaWriteQueues = {};

  async function _writeMetadataSnapshotOnce(drawingName, metadata) {
    var folderHandle = await getDrawingFolder(drawingName, true);
    if (!folderHandle) return false;

    var cleanName = sanitizeDrawingName(drawingName);
    var metaFileName = cleanName + '_metadata.json';
    var jsonStr = JSON.stringify(metadata, null, 2);
    var blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    return await _writeBlobSafely(folderHandle, metaFileName, blob, META_WRITE_TIMEOUT_MS, '메타데이터');
  }

  // 일시적 파일 잠금·SAF 지연 시 자동 재시도 (더 최신 스냅샷이 대기 중이면 즉시 반환해 최신본 우선 기록)
  async function _writeMetadataSnapshotWithRetry(drawingName, metadata, maxAttempts) {
    var total = maxAttempts || 3;
    var cleanName = sanitizeDrawingName(drawingName);
    for (var attempt = 1; attempt <= total; attempt++) {
      var ok = await _writeMetadataSnapshotOnce(drawingName, metadata);
      if (ok) return true;
      var qState = _metaWriteQueues[cleanName];
      if (qState && qState.latestMeta !== null) {
        return false;
      }
      if (attempt < total) {
        await new Promise(function (resolve) { setTimeout(resolve, 350 * attempt); });
        qState = _metaWriteQueues[cleanName];
        if (qState && qState.latestMeta !== null) {
          return false;
        }
      }
    }
    return false;
  }

  // 도면 폴더 내의 메타데이터 JSON 파일 저장 (직렬 순차 잠금 + 대기 중 중복 요청 최신본 자동 병합 + 자동 재시도)
  function saveMetadataFile(drawingName, metadata) {
    if (!drawingName || !metadata) return Promise.resolve(false);
    var cleanName = sanitizeDrawingName(drawingName);
    var state = _metaWriteQueues[cleanName];
    if (!state) {
      state = { latestMeta: null, running: false, waiters: [] };
      _metaWriteQueues[cleanName] = state;
    }
    state.latestMeta = metadata;

    return new Promise(function (resolve) {
      state.waiters.push(resolve);
      if (state.running) return;
      state.running = true;

      (async function drain() {
        var lastOk = false;
        try {
          while (state.latestMeta !== null) {
            var payload = state.latestMeta;
            state.latestMeta = null;
            lastOk = await _writeMetadataSnapshotWithRetry(drawingName, payload, 3);
          }
        } catch (err) {
          console.error('[localFs] 메타데이터 저장 대기열 오류:', err);
          lastOk = false;
        } finally {
          state.running = false;
          var callbacks = state.waiters.splice(0, state.waiters.length);
          for (var i = 0; i < callbacks.length; i++) {
            try { callbacks[i](lastOk); } catch (e) {}
          }
        }
      })();
    });
  }

  // 도면 폴더 내의 메타데이터 JSON 읽기
  async function loadMetadataFile(drawingName) {
    var folderHandle = await getDrawingFolder(drawingName, false);
    if (!folderHandle) return null;

    var cleanName = sanitizeDrawingName(drawingName);
    var metaFileName = cleanName + '_metadata.json';

    var readOp = (async function () {
      var fileHandle = null;
      try {
        fileHandle = await folderHandle.getFileHandle(metaFileName);
      } catch (e) {
        fileHandle = await folderHandle.getFileHandle('metadata.json');
      }
      var file = await fileHandle.getFile();
      var text = await file.text();
      return JSON.parse(text);
    })();

    return await withTimeout(readOp.catch(function () { return null; }), 2000, null);
  }

  // 디렉토리 핸들 내에서 타임스탬프 불일치/이전 파일명 패턴 자동 감지 및 스마트 복구 검색
  async function findMatchingPhotoInFolder(dirHandle, targetFileName) {
    if (!dirHandle || !targetFileName) return null;
    var targetLower = targetFileName.toLowerCase();

    var isSub = false;
    var targetNum = '';
    var targetSubIdx = null;

    var mSub = targetFileName.match(/_photo_([^_]+)_(\d{1,4})_\d{10,14}\.jpg$/i) || targetFileName.match(/_photo_([^_]+)_(\d{1,4})\.jpg$/i);
    if (mSub) {
      isSub = true;
      targetNum = mSub[1];
      targetSubIdx = mSub[2];
    } else {
      var mMain = targetFileName.match(/_photo_([^_]+)_\d{10,14}\.jpg$/i) || targetFileName.match(/_photo_([^_]+)\.jpg$/i);
      if (mMain) {
        targetNum = mMain[1];
      } else {
        var mSimpleSub = targetFileName.match(/^([^_]+)_(\d{1,4})\.jpg$/i);
        if (mSimpleSub) {
          isSub = true;
          targetNum = mSimpleSub[1];
          targetSubIdx = mSimpleSub[2];
        } else {
          var mSimpleNum = targetFileName.match(/^([^_]+)\.jpg$/i);
          if (mSimpleNum) targetNum = mSimpleNum[1];
        }
      }
    }

    var entries = [];
    var scanOk = await withTimeout((async function () {
      if (typeof dirHandle.values === 'function') {
        var it = dirHandle.values();
        var next = await it.next();
        while (!next.done) {
          if (next.value && next.value.kind === 'file') {
            entries.push(next.value);
          }
          next = await it.next();
        }
      }
      return true;
    })().catch(function () { return false; }), 2000, false);

    if (!scanOk) return null;

    for (var i = 0; i < entries.length; i++) {
      if (entries[i].name.toLowerCase() === targetLower) {
        try {
          var f = await withTimeout(entries[i].getFile(), 1500, null);
          if (f) {
            f.actualFileName = entries[i].name;
            return f;
          }
        } catch (e1) {}
      }
    }

    if (!targetNum) return null;

    for (var j = 0; j < entries.length; j++) {
      var name = entries[j].name;
      var nameLower = name.toLowerCase();
      if (!nameLower.endsWith('.jpg') && !nameLower.endsWith('.jpeg')) continue;

      if (isSub) {
        var subPattern1 = '_photo_' + targetNum + '_' + targetSubIdx + '_';
        var subPattern2 = '_' + targetNum + '_' + targetSubIdx + '.';
        var subPattern3 = targetNum + '_' + targetSubIdx + '.';
        if (name.indexOf(subPattern1) !== -1 || nameLower.indexOf(subPattern2) !== -1 || nameLower.indexOf(subPattern3) === 0) {
          try {
            var sf = await withTimeout(entries[j].getFile(), 1500, null);
            if (sf) {
              sf.actualFileName = name;
              return sf;
            }
          } catch (e2) {}
        }
      } else {
        var mainRegex = new RegExp('_photo_' + targetNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '_(\\d{10,14})\\.jpg$', 'i');
        var mainSimple = new RegExp('^' + targetNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.jpg$', 'i');
        if (mainRegex.test(name) || mainSimple.test(name)) {
          try {
            var mf = await withTimeout(entries[j].getFile(), 1500, null);
            if (mf) {
              mf.actualFileName = name;
              return mf;
            }
          } catch (e3) {}
        } else if (name.indexOf('_photo_' + targetNum + '_') !== -1) {
          var checkSub = name.match(new RegExp('_photo_' + targetNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '_(\\d+)_'));
          if (!checkSub || checkSub[1].length >= 10) {
            try {
              var mf2 = await withTimeout(entries[j].getFile(), 1500, null);
              if (mf2) {
                mf2.actualFileName = name;
                return mf2;
              }
            } catch (e4) {}
          }
        }
      }
    }

    return null;
  }

  // 도면 폴더 내의 사진 파일 이름 변경
  async function renamePhotoFile(drawingName, oldFileName, newFileName) {
    if (!drawingName || !oldFileName || !newFileName || oldFileName === newFileName) return true;
    var folderHandle = await getDrawingFolder(drawingName, true);
    if (!folderHandle) return false;
    try {
      var oldHandle = await withTimeout(folderHandle.getFileHandle(oldFileName, { create: false }), FAST_TIMEOUT_MS, null);
      if (!oldHandle) return false;
      if (typeof oldHandle.move === 'function') {
        await withTimeout(oldHandle.move(newFileName), WRITE_TIMEOUT_MS, null);
        return true;
      }
      var oldFile = await withTimeout(oldHandle.getFile(), FAST_TIMEOUT_MS, null);
      if (!oldFile) return false;
      var newHandle = await folderHandle.getFileHandle(newFileName, { create: true });
      var writable = await newHandle.createWritable();
      await writable.write(oldFile);
      await writable.close();
      await folderHandle.removeEntry(oldFileName);
      return true;
    } catch (e) {
      console.warn('[localFs] 사진 파일 이름 변경 실패:', oldFileName, '->', newFileName, e);
      return false;
    }
  }

  // 도면 폴더에서 사진 Blob 가져오기
  async function getPhotoBlob(drawingName, fileName) {
    if (!drawingName || !fileName) return null;

    var folderHandle = await getDrawingFolder(drawingName, false);
    if (folderHandle) {
      try {
        var fileHandle = await withTimeout(folderHandle.getFileHandle(fileName, { create: false }), FAST_TIMEOUT_MS, null);
        if (fileHandle) {
          var file = await withTimeout(fileHandle.getFile(), FAST_TIMEOUT_MS, null);
          if (file) {
            file.actualFileName = fileName;
            return file;
          }
        }
      } catch (err) {}

      try {
        var foundFile = await findMatchingPhotoInFolder(folderHandle, fileName);
        if (foundFile) return foundFile;
      } catch (scanErr) {}
    }

    if (!_baseDirHandle) {
      _baseDirHandle = await loadSavedBaseDirHandle();
    }
    if (_baseDirHandle) {
      var rPerm = await queryPermissionSafe(_baseDirHandle, false);
      if (rPerm === 'granted') {
        try {
          var rootFileHandle = await withTimeout(_baseDirHandle.getFileHandle(fileName, { create: false }), FAST_TIMEOUT_MS, null);
          if (rootFileHandle) {
            var rootFile = await withTimeout(rootFileHandle.getFile(), FAST_TIMEOUT_MS, null);
            if (rootFile) {
              rootFile.actualFileName = fileName;
              return rootFile;
            }
          }
        } catch (e) {}

        try {
          var rootFound = await findMatchingPhotoInFolder(_baseDirHandle, fileName);
          if (rootFound) return rootFound;
        } catch (scanErr2) {}
      }
    }

    return null;
  }

  // 도면 폴더에서 사진 파일 삭제
  async function deletePhotoFile(drawingName, fileName) {
    var folderHandle = await getDrawingFolder(drawingName, false);
    if (!folderHandle) return false;
    try {
      await withTimeout(folderHandle.removeEntry(fileName), WRITE_TIMEOUT_MS, null);
      return true;
    } catch (err) {
      return false;
    }
  }

  // 도면 폴더 전체(사진 및 메타데이터 일괄) 삭제
  async function deleteDrawingFiles(drawingName) {
    var baseDir = await getBaseDirectory(true);
    if (!baseDir) return false;

    var cleanName = sanitizeDrawingName(drawingName);
    delete _verifiedDrawings[cleanName];
    delete _drawingFolderHandles[cleanName];

    try {
      if (typeof baseDir.removeEntry === 'function') {
        try {
          await withTimeout(baseDir.removeEntry(cleanName, { recursive: true }), WRITE_TIMEOUT_MS, null);
          return true;
        } catch (subErr) {}
      }
      var folderHandle = await getDrawingFolder(drawingName, false);
      if (folderHandle && folderHandle.values) {
        for await (var entry of folderHandle.values()) {
          try {
            await folderHandle.removeEntry(entry.name, { recursive: entry.kind === 'directory' });
          } catch (delErr) {}
        }
      }
      return true;
    } catch (err) {
      return false;
    }
  }

  // 현재 루트 저장소 이름 반환
  function getBaseDirName() {
    if (_baseDirHandle && _baseDirHandle.name) return _baseDirHandle.name;
    try {
      return _baseDirName || localStorage.getItem('sdmap_base_dir_name') || '';
    } catch (e) {
      return _baseDirName || '';
    }
  }

  // 외부 공개 API
  window.localFs = {
    isSupported: isSupported,
    isIOS: isIOS,
    pickBaseDirectory: pickBaseDirectory,
    requestExistingBasePermission: requestExistingBasePermission,
    prepareDrawingStorage: prepareDrawingStorage,
    isReadySync: isReadySync,
    hasPendingHandleSync: hasPendingHandleSync,
    getLastStatus: getLastStatus,
    loadSavedBaseDirHandle: loadSavedBaseDirHandle,
    verifyPermission: verifyPermission,
    getDrawingFolder: getDrawingFolder,
    savePhotoFile: savePhotoFile,
    saveMetadataFile: saveMetadataFile,
    loadMetadataFile: loadMetadataFile,
    getPhotoBlob: getPhotoBlob,
    deletePhotoFile: deletePhotoFile,
    renamePhotoFile: renamePhotoFile,
    deleteDrawingFiles: deleteDrawingFiles,
    getBaseDirName: getBaseDirName,
    getBaseDirectory: getBaseDirectory,
    ensureStorageReady: ensureStorageReady,
    checkFolderStatus: checkFolderStatus,
    clearBaseDirHandle: clearBaseDirHandle,
    sanitizeDrawingName: sanitizeDrawingName,
    getDrawingFolderName: sanitizeDrawingName,
    hasBaseDir: function () {
      try {
        return !!(_baseDirHandle || _baseDirName || localStorage.getItem('sdmap_base_dir_name'));
      } catch (e) {
        return !!(_baseDirHandle || _baseDirName);
      }
    }
  };

  // 앱 시작 시 백그라운드에서 저장 핸들 사전 워밍업 (죽은 핸들이면 1.2초 내 선제 청소)
  if (isSupported()) {
    loadSavedBaseDirHandle().then(function (h) {
      if (h) {
        queryPermissionSafe(h, true).then(function (perm) {
          if (perm === 'granted') {
            probeDirectoryAlive(h).then(function (ok) {
              if (ok) _basePermissionGranted = true;
            });
          }
        });
      }
    }).catch(function () {});
  }

})(window);
