/**
 * local-fs.js - 안드로이드/PC 브라우저 File System Access API 기반 로컬 내부저장소 관리 모듈 (V02 안정화·고속화)
 *
 * 주요 개선사항 (V02):
 * 1. 파일별 비동기 순차 쓰기 대기열(Mutex) 및 메타데이터 병합(Coalescing) 저장으로 동시 쓰기 충돌(.crswap 에러/덮어쓰기) 원천 차단
 * 2. 폴더 내 사진 검색용 메모리 디렉토리 캐시 적용으로 수백 장 사진 매칭 시 디스크 반복 스캔(O(N^2)) 제거
 * 3. 자료 삭제 시 폴더 내 원본 도면(.dxf, .dwg, .xlsx) 영구 보존 및 무효 폴더 핸들 캐시 완벽 정리
 */
(function (window) {
  'use strict';

  var DB_NAME = 'SDMAP_LOCAL_FS';
  var DB_VERSION = 1;
  var HANDLE_STORE = 'handles';

  var _dbPromise = null;
  var _baseDirHandle = null;
  var _baseDirName = '';
  try {
    _baseDirName = localStorage.getItem('sdmap_base_dir_name') || '';
  } catch (e) {}

  // 파일별 비동기 순차 작업 대기열 (동시 createWritable 충돌 방지)
  var _fileWriteChains = {};
  // 메타데이터 연속 저장 병합용 상태 (key -> { latestMetadata, pendingPromise, resolveList })
  var _pendingMetaWrites = {};
  // 디렉토리 엔트리 단기 캐시 (폴더 스캔 반복 방지)
  var _dirEntriesCache = new WeakMap();
  var DIR_CACHE_TTL_MS = 8000;

  function enqueueFileOp(lockKey, taskFn) {
    var prev = _fileWriteChains[lockKey] || Promise.resolve();
    var next = prev.catch(function () {}).then(taskFn);
    _fileWriteChains[lockKey] = next;
    next.finally(function () {
      if (_fileWriteChains[lockKey] === next) {
        delete _fileWriteChains[lockKey];
      }
    });
    return next;
  }

  function invalidateDirCache(dirHandle) {
    if (dirHandle && _dirEntriesCache) {
      try { _dirEntriesCache.delete(dirHandle); } catch (e) {}
    }
  }

  async function getCachedDirFiles(dirHandle) {
    if (!dirHandle) return [];
    var now = Date.now();
    try {
      var cached = _dirEntriesCache.get(dirHandle);
      if (cached && (now - cached.ts) < DIR_CACHE_TTL_MS) {
        return cached.entries;
      }
    } catch (e) {}

    var entries = [];
    try {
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
      try {
        _dirEntriesCache.set(dirHandle, { ts: now, entries: entries });
      } catch (ce) {}
    } catch (e) {
      return [];
    }
    return entries;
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

  // IndexedDB 열기 (디렉토리 핸들 보관용)
  function openDb() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB를 지원하지 않는 브라우저입니다.'));
        return;
      }
      var request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(HANDLE_STORE)) {
          db.createObjectStore(HANDLE_STORE);
        }
      };
      request.onsuccess = function (e) {
        resolve(e.target.result);
      };
      request.onerror = function (e) {
        _dbPromise = null;
        reject(e.target.error);
      };
    });
    return _dbPromise;
  }

  // 저장된 루트 폴더 핸들 불러오기
  function loadSavedBaseDirHandle() {
    return openDb().then(function (db) {
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(HANDLE_STORE, 'readonly');
          var store = tx.objectStore(HANDLE_STORE);
          var req = store.get('baseDirHandle');
          req.onsuccess = function () {
            if (req.result) {
              _baseDirHandle = req.result;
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
    }).catch(function () { return null; });
  }

  // 루트 폴더 핸들 영구 저장
  function saveBaseDirHandle(handle) {
    _baseDirHandle = handle;
    _baseDirName = handle.name || '선택된 폴더';
    try {
      localStorage.setItem('sdmap_base_dir_name', _baseDirName);
    } catch (e) {}

    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(HANDLE_STORE, 'readwrite');
        var store = tx.objectStore(HANDLE_STORE);
        store.put(handle, 'baseDirHandle');
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function (e) { reject(e.target.error); };
      });
    });
  }

  // 루트 폴더 핸들 삭제 (디스크에서 삭제된 경우 등)
  function clearBaseDirHandle() {
    _baseDirHandle = null;
    _baseDirName = '';
    _drawingFolderHandles = {};
    try {
      localStorage.removeItem('sdmap_base_dir_name');
    } catch (e) {}
    openDb().then(function (db) {
      try {
        var tx = db.transaction(HANDLE_STORE, 'readwrite');
        tx.objectStore(HANDLE_STORE).clear();
      } catch (e) {}
    }).catch(function () {});
  }

  // 특정 도면 폴더 핸들 캐시만 안전 제거
  function removeDrawingFolderCache(drawingName) {
    if (!drawingName) return;
    var cleanName = sanitizeDrawingName(drawingName);
    var cached = _drawingFolderHandles[cleanName];
    if (cached) invalidateDirCache(cached);
    delete _drawingFolderHandles[cleanName];
    openDb().then(function (db) {
      try {
        var tx = db.transaction(HANDLE_STORE, 'readwrite');
        tx.objectStore(HANDLE_STORE).delete('folder_' + cleanName);
      } catch (e) {}
    }).catch(function () {});
  }

  // 폴더 읽기/쓰기 권한 검사 및 요청
  async function verifyPermission(handle, readWrite) {
    if (!handle) return false;
    var options = { mode: readWrite ? 'readwrite' : 'read' };
    try {
      if ((await handle.queryPermission(options)) === 'granted') {
        return true;
      }
      if ((await handle.requestPermission(options)) === 'granted') {
        return true;
      }
    } catch (e) {
      if (!readWrite) {
        try {
          if ((await handle.queryPermission({ mode: 'read' })) === 'granted') {
            return true;
          }
        } catch (qe) {}
      }
      console.warn('[localFs] 권한 요청 중 예외:', e);
    }
    return false;
  }

  // 사용자에게 저장소 루트 작업 폴더 선택 요청
  async function pickBaseDirectory() {
    if (!isSupported()) {
      alert('현재 브라우저에서는 실제 폴더 저장 기능(File System Access API)을 지원하지 않습니다.\n안드로이드 Chrome 최신 버전을 권장합니다.');
      return null;
    }
    try {
      var handle = await window.showDirectoryPicker({
        id: 'sdmap_survey_root',
        mode: 'readwrite',
        startIn: 'documents'
      });
      if (handle) {
        await saveBaseDirHandle(handle);
        alert(
          '저장 폴더가 성공적으로 설정되었습니다:\n📁 ' + handle.name + '\n\n' +
          '이제 도면을 열 때마다 [' + handle.name + '] 폴더 안에 [도면명] 전용 폴더가 자동 생성되어 사진과 제원 데이터가 안전하게 저장됩니다.'
        );
        return handle;
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('[localFs] 폴더 선택 실패:', err);
        var msg = (err.message || '').toLowerCase();
        if (err.name === 'SecurityError' || err.name === 'NotAllowedError' || msg.indexOf('not allowed') !== -1 || msg.indexOf('security') !== -1) {
          alert(
            '⚠️ 선택하신 폴더는 안드로이드 보안 정책에 의해 접근이 차단되었습니다.\n\n' +
            '• [다운로드(Download)] 폴더는 시스템 보안상 브라우저 접근이 금지되어 있습니다.\n' +
            '• 반드시 스마트폰의 [문서(Documents)] 폴더 안이나 [내장 메모리] 아래에 작업 폴더(예: 울진도로조사)를 생성하여 선택해 주세요.'
          );
        } else {
          alert('폴더를 선택하지 못했습니다:\n' + (err.message || err));
        }
      }
    }
    return null;
  }

  // 폴더/파일명 안전화 (확장자 제거 및 특수문자 변환)
  function sanitizeDrawingName(dxfFullName) {
    if (!dxfFullName) return '미지정도면';
    var clean = dxfFullName.replace(/\.[^/.]+$/, '');
    return clean.replace(/[\\/:*?"<>|]/g, '_').trim() || '미지정도면';
  }

  // 루트 폴더 핸들 가져오기 (권한 검증 포함)
  async function getBaseDirectory(readWrite) {
    if (readWrite === undefined) readWrite = true;
    if (!_baseDirHandle) {
      _baseDirHandle = await loadSavedBaseDirHandle();
    }
    if (!_baseDirHandle) return null;
    var hasPermission = await verifyPermission(_baseDirHandle, readWrite);
    if (!hasPermission) return null;
    return _baseDirHandle;
  }

  // 도면별 독립 폴더 핸들 맵 (도면명 -> DirectoryHandle)
  var _drawingFolderHandles = {};

  async function saveDrawingFolderHandle(drawingName, handle) {
    if (!drawingName || !handle) return;
    var cleanName = sanitizeDrawingName(drawingName);
    _drawingFolderHandles[cleanName] = handle;
    return openDb().then(function (db) {
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(HANDLE_STORE, 'readwrite');
          tx.objectStore(HANDLE_STORE).put(handle, 'folder_' + cleanName);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { resolve(); };
        } catch (e) { resolve(); }
      });
    }).catch(function () {});
  }

  async function loadDrawingFolderHandle(drawingName) {
    if (!drawingName) return null;
    var cleanName = sanitizeDrawingName(drawingName);
    if (_drawingFolderHandles[cleanName]) return _drawingFolderHandles[cleanName];

    return openDb().then(function (db) {
      return new Promise(function (resolve) {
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
    }).catch(function () { return null; });
  }

  // 도면별 서브폴더 핸들 가져오기 (없으면 부모 폴더에서 자동 생성/연결)
  async function getDrawingFolder(drawingName, autoCreate) {
    if (autoCreate === undefined) autoCreate = true;
    if (!drawingName) return null;

    var cleanName = sanitizeDrawingName(drawingName);
    var isWrite = !!autoCreate;

    var cached = _drawingFolderHandles[cleanName];
    if (!cached) {
      cached = await loadDrawingFolderHandle(cleanName);
    }
    if (cached) {
      if (!isWrite) {
        try {
          if (typeof cached.queryPermission === 'function') {
            var readPerm = await cached.queryPermission({ mode: 'read' });
            if (readPerm !== 'granted') return null;
          }
        } catch (pe) {
          return null;
        }
        return cached;
      }
      try {
        if (typeof cached.values === 'function') {
          var it = cached.values();
          await it.next();
        }
        return cached;
      } catch (e) {
        removeDrawingFolderCache(cleanName);
      }
    }

    var baseDir = null;
    if (!isWrite) {
      if (!_baseDirHandle) {
        _baseDirHandle = await loadSavedBaseDirHandle();
      }
      baseDir = _baseDirHandle;
      if (baseDir && typeof baseDir.queryPermission === 'function') {
        try {
          var baseReadPerm = await baseDir.queryPermission({ mode: 'read' });
          if (baseReadPerm !== 'granted') return null;
        } catch (bpe) {
          return null;
        }
      }
    } else {
      baseDir = await getBaseDirectory(true);
    }
    if (!baseDir) return null;

    try {
      var subFolder = await baseDir.getDirectoryHandle(cleanName, { create: autoCreate });
      if (subFolder) {
        _drawingFolderHandles[cleanName] = subFolder;
        saveDrawingFolderHandle(cleanName, subFolder).catch(function () {});
        return subFolder;
      }
    } catch (e) {
      if (e.name === 'NotFoundError') {
        removeDrawingFolderCache(cleanName);
      } else {
        console.warn('[localFs] 도면 폴더 접근/생성 실패:', e);
      }
      return null;
    }
    return null;
  }

  // 저장 환경 사전 철저 검사
  async function ensureStorageReady(drawingName) {
    if (!isSupported()) {
      return true; // File System Access API 미지원 환경(iOS 등)은 IndexedDB + ZIP 내보내기 모드로 허용
    }

    if (!drawingName) {
      alert('작업 대상 도면이 지정되지 않았습니다.');
      return false;
    }

    var cleanName = sanitizeDrawingName(drawingName);
    var baseDir = await getBaseDirectory(true);
    if (!baseDir) {
      var proceed = confirm(
        '⚠️ 사진 및 데이터를 저장할 상위 작업 폴더가 설정되지 않았거나 접근 권한이 필요합니다.\n\n' +
        '• 선택한 작업 폴더 바로 아래에 [' + cleanName + '] 전용 폴더가 자동 생성되어 저장됩니다.\n\n' +
        '⚠️ 중요: 안드로이드 보안 정책상 [다운로드] 폴더는 접근이 차단됩니다.\n' +
        '반드시 [문서(Documents)] 폴더 안이나 [내장 메모리] 아래의 폴더를 선택해 주세요.\n\n' +
        '작업 저장 폴더를 선택(또는 권한 허용)하시겠습니까?'
      );
      if (proceed) {
        baseDir = await pickBaseDirectory();
      }
      if (!baseDir) {
        alert('⚠️ 저장 폴더가 지정되지 않아 사진 촬영 및 저장을 진행할 수 없습니다.');
        return false;
      }
    }

    var folder = await getDrawingFolder(drawingName, true);
    if (!folder) {
      alert('⚠️ 도면 저장 폴더를 생성하거나 접근할 수 없습니다. 저장 폴더를 다시 지정해 주세요.');
      var newBase = await pickBaseDirectory();
      if (newBase) {
        folder = await getDrawingFolder(drawingName, true);
      }
      if (!folder) {
        alert('⚠️ 저장 폴더 환경이 준비되지 않아 작업을 진행할 수 없습니다.');
        return false;
      }
    }

    return true;
  }

  // 폴더 권한 및 상태 비동기 쿼리
  async function checkFolderStatus(drawingName) {
    if (!isSupported()) return 'unsupported';
    if (!drawingName) return 'no_drawing';
    var cleanName = sanitizeDrawingName(drawingName);

    if (!_baseDirHandle) {
      _baseDirHandle = await loadSavedBaseDirHandle();
    }
    if (!_baseDirHandle) return 'no_folder';

    var perm = 'prompt';
    try {
      perm = await _baseDirHandle.queryPermission({ mode: 'readwrite' });
    } catch (e) {
      perm = 'prompt';
    }
    if (perm !== 'granted') {
      return perm;
    }

    try {
      if (typeof _baseDirHandle.values === 'function') {
        var iter = _baseDirHandle.values();
        await iter.next();
      } else if (typeof _baseDirHandle.entries === 'function') {
        var iter2 = _baseDirHandle.entries();
        await iter2.next();
      }
    } catch (e) {
      if (e.name === 'NotFoundError') {
        clearBaseDirHandle();
        return 'no_folder';
      }
    }

    try {
      var sub = await _baseDirHandle.getDirectoryHandle(cleanName, { create: false });
      if (sub) {
        _drawingFolderHandles[cleanName] = sub;
        return 'granted';
      }
    } catch (e) {
      if (e.name === 'NotFoundError') {
        removeDrawingFolderCache(cleanName);
        return 'sub_not_created';
      }
    }

    return 'prompt';
  }

  // 사진 파일을 도면 폴더에 순차 안전 저장
  function savePhotoFile(drawingName, fileName, blob) {
    var cleanName = sanitizeDrawingName(drawingName);
    var lockKey = 'photo::' + cleanName + '::' + fileName;

    return enqueueFileOp(lockKey, async function () {
      var folderHandle = await getDrawingFolder(drawingName, true);
      if (!folderHandle) return false;

      try {
        var fileHandle = await folderHandle.getFileHandle(fileName, { create: true });
        var writable = await fileHandle.createWritable();
        await writable.write(blob);
        await writable.close();
        invalidateDirCache(folderHandle);
        return true;
      } catch (err) {
        console.error('[localFs] 사진 파일 저장 실패:', fileName, err);
        return false;
      }
    });
  }

  // 도면 폴더 내 메타데이터 JSON 파일 병합(Coalescing) 순차 안전 저장
  function saveMetadataFile(drawingName, metadata) {
    if (!drawingName || !metadata) return Promise.resolve(false);
    var cleanName = sanitizeDrawingName(drawingName);
    var metaFileName = cleanName + '_metadata.json';
    var lockKey = 'meta::' + cleanName;

    // 이미 대기 중인 메타데이터 쓰기가 있다면 최신 본으로 교체만 하고 동일 완료 신호 공유
    if (_pendingMetaWrites[lockKey]) {
      _pendingMetaWrites[lockKey].latestMetadata = metadata;
      return _pendingMetaWrites[lockKey].promise;
    }

    var state = {
      latestMetadata: metadata,
      promise: null
    };

    state.promise = enqueueFileOp(lockKey, async function () {
      var targetMeta = state.latestMetadata;
      delete _pendingMetaWrites[lockKey];

      var folderHandle = await getDrawingFolder(drawingName, true);
      if (!folderHandle) return false;

      try {
        var jsonStr = JSON.stringify(targetMeta, null, 2);
        var blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
        var fileHandle = await folderHandle.getFileHandle(metaFileName, { create: true });
        var writable = await fileHandle.createWritable();
        await writable.write(blob);
        await writable.close();
        invalidateDirCache(folderHandle);
        return true;
      } catch (err) {
        console.error('[localFs] 메타데이터 저장 실패:', err);
        return false;
      }
    });

    _pendingMetaWrites[lockKey] = state;
    return state.promise;
  }

  // 도면 폴더 내의 메타데이터 JSON 읽기 (진행 중인 쓰기 완료 후 읽기 보장)
  async function loadMetadataFile(drawingName) {
    var cleanName = sanitizeDrawingName(drawingName);
    var lockKey = 'meta::' + cleanName;
    if (_fileWriteChains[lockKey]) {
      try { await _fileWriteChains[lockKey]; } catch (e) {}
    }

    var folderHandle = await getDrawingFolder(drawingName, false);
    if (!folderHandle) return null;

    var metaFileName = cleanName + '_metadata.json';
    try {
      var fileHandle = null;
      try {
        fileHandle = await folderHandle.getFileHandle(metaFileName);
      } catch (e) {
        fileHandle = await folderHandle.getFileHandle('metadata.json');
      }
      var file = await fileHandle.getFile();
      var text = await file.text();
      return JSON.parse(text);
    } catch (err) {
      return null;
    }
  }

  // 디렉토리 핸들 내에서 타임스탬프 불일치/이전 파일명 패턴 고속 매칭 (메모리 캐시 활용)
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

    var entries = await getCachedDirFiles(dirHandle);
    if (!entries || entries.length === 0) return null;

    // 1단계: 대소문자 무시 일치
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].name.toLowerCase() === targetLower) {
        try {
          var f = await entries[i].getFile();
          if (f) {
            f.actualFileName = entries[i].name;
            return f;
          }
        } catch (e1) {}
      }
    }

    if (!targetNum) return null;

    var escapedNum = targetNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var mainRegex = isSub ? null : new RegExp('_photo_' + escapedNum + '_(\\d{10,14})\\.jpg$', 'i');
    var mainSimple = isSub ? null : new RegExp('^' + escapedNum + '\\.jpg$', 'i');
    var subCheckRegex = isSub ? null : new RegExp('_photo_' + escapedNum + '_(\\d+)_');

    // 2단계: 사진번호 및 서브인덱스 기반 스마트 패턴 매칭
    for (var j = 0; j < entries.length; j++) {
      var name = entries[j].name;
      var nameLower = name.toLowerCase();
      if (!nameLower.endsWith('.jpg') && !nameLower.endsWith('.jpeg')) continue;

      if (isSub) {
        var subPattern1 = '_photo_' + targetNum + '_' + targetSubIdx + '_';
        var subPattern2 = '_' + targetNum + '_' + targetSubIdx + '.';
        var subPattern3 = (targetNum + '_' + targetSubIdx + '.').toLowerCase();
        if (name.indexOf(subPattern1) !== -1 || nameLower.indexOf(subPattern2) !== -1 || nameLower.indexOf(subPattern3) === 0) {
          try {
            var sf = await entries[j].getFile();
            if (sf) {
              sf.actualFileName = name;
              return sf;
            }
          } catch (e2) {}
        }
      } else {
        if (mainRegex.test(name) || mainSimple.test(name)) {
          try {
            var mf = await entries[j].getFile();
            if (mf) {
              mf.actualFileName = name;
              return mf;
            }
          } catch (e3) {}
        } else if (name.indexOf('_photo_' + targetNum + '_') !== -1) {
          var checkSub = name.match(subCheckRegex);
          if (!checkSub || checkSub[1].length >= 10) {
            try {
              var mf2 = await entries[j].getFile();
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
  function renamePhotoFile(drawingName, oldFileName, newFileName) {
    if (!drawingName || !oldFileName || !newFileName || oldFileName === newFileName) return Promise.resolve(true);
    var cleanName = sanitizeDrawingName(drawingName);
    var lockKey = 'photo::' + cleanName + '::' + oldFileName;

    return enqueueFileOp(lockKey, async function () {
      var folderHandle = await getDrawingFolder(drawingName, true);
      if (!folderHandle) return false;
      try {
        var oldHandle = await folderHandle.getFileHandle(oldFileName, { create: false });
        if (typeof oldHandle.move === 'function') {
          await oldHandle.move(newFileName);
          invalidateDirCache(folderHandle);
          return true;
        }
        var oldFile = await oldHandle.getFile();
        var newHandle = await folderHandle.getFileHandle(newFileName, { create: true });
        var writable = await newHandle.createWritable();
        await writable.write(oldFile);
        await writable.close();
        await folderHandle.removeEntry(oldFileName);
        invalidateDirCache(folderHandle);
        return true;
      } catch (e) {
        console.warn('[localFs] 사진 파일 이름 변경 실패:', oldFileName, '->', newFileName, e);
        return false;
      }
    });
  }

  // 도면 폴더에서 사진 Blob 가져오기
  async function getPhotoBlob(drawingName, fileName) {
    if (!drawingName || !fileName) return null;

    var folderHandle = await getDrawingFolder(drawingName, false);
    if (folderHandle) {
      try {
        var fileHandle = await folderHandle.getFileHandle(fileName, { create: false });
        var file = await fileHandle.getFile();
        if (file) {
          file.actualFileName = fileName;
          return file;
        }
      } catch (err) {}

      try {
        var foundFile = await findMatchingPhotoInFolder(folderHandle, fileName);
        if (foundFile) {
          return foundFile;
        }
      } catch (scanErr) {
        console.warn('[localFs] 서브폴더 스마트 검색 예외:', scanErr);
      }
    }

    if (!_baseDirHandle) {
      _baseDirHandle = await loadSavedBaseDirHandle();
    }
    if (_baseDirHandle) {
      try {
        var rootFileHandle = await _baseDirHandle.getFileHandle(fileName, { create: false });
        var rootFile = await rootFileHandle.getFile();
        if (rootFile) {
          rootFile.actualFileName = fileName;
          return rootFile;
        }
      } catch (e) {}

      try {
        var rootFound = await findMatchingPhotoInFolder(_baseDirHandle, fileName);
        if (rootFound) {
          return rootFound;
        }
      } catch (scanErr2) {}
    }

    return null;
  }

  // 도면 폴더에서 사진 파일 삭제
  function deletePhotoFile(drawingName, fileName) {
    if (!drawingName || !fileName) return Promise.resolve(false);
    var cleanName = sanitizeDrawingName(drawingName);
    var lockKey = 'photo::' + cleanName + '::' + fileName;

    return enqueueFileOp(lockKey, async function () {
      var folderHandle = await getDrawingFolder(drawingName, false);
      if (!folderHandle) return false;

      try {
        await folderHandle.removeEntry(fileName);
        invalidateDirCache(folderHandle);
        return true;
      } catch (err) {
        console.warn('[localFs] 사진 파일 삭제 실패:', fileName, err);
        return false;
      }
    });
  }

  // 조사 자료 삭제 (원본 도면 .dxf/.dwg 및 엑셀 .xlsx 파일은 절대 삭제하지 않고 보존!)
  async function deleteDrawingFiles(drawingName) {
    var baseDir = await getBaseDirectory(true);
    if (!baseDir) return false;

    var cleanName = sanitizeDrawingName(drawingName);
    try {
      var folderHandle = null;
      try {
        folderHandle = await baseDir.getDirectoryHandle(cleanName, { create: false });
      } catch (nf) {
        removeDrawingFolderCache(cleanName);
        return true;
      }

      var hasPreservedFiles = false;
      if (folderHandle && typeof folderHandle.values === 'function') {
        var toDelete = [];
        var it = folderHandle.values();
        var next = await it.next();
        while (!next.done) {
          var entry = next.value;
          if (entry) {
            var lower = entry.name.toLowerCase();
            // 원본 도면(.dxf, .dwg) 및 설정 파일(.xlsx, .xls)은 안전하게 보존
            var isProtected = lower.endsWith('.dxf') || lower.endsWith('.dwg') || lower.endsWith('.xlsx') || lower.endsWith('.xls');
            if (isProtected) {
              hasPreservedFiles = true;
            } else if (entry.kind === 'file' && (lower.endsWith('.json') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png') || lower.endsWith('.webp'))) {
              toDelete.push(entry.name);
            }
          }
          next = await it.next();
        }

        for (var i = 0; i < toDelete.length; i++) {
          try {
            await folderHandle.removeEntry(toDelete[i]);
          } catch (delErr) {
            console.warn('[localFs] 조사 파일 삭제 실패:', toDelete[i], delErr);
          }
        }
        invalidateDirCache(folderHandle);
      }

      // 보존할 도면 파일이 없을 때만 빈 폴더 정리 시도
      if (!hasPreservedFiles && typeof baseDir.removeEntry === 'function') {
        try {
          await baseDir.removeEntry(cleanName, { recursive: false });
          removeDrawingFolderCache(cleanName);
        } catch (rmErr) {
          // 폴더 내 다른 사용자 파일이 남아 있으면 안전하게 폴더 유지
        }
      }

      return true;
    } catch (err) {
      console.warn('[localFs] 도면 조사자료 삭제 중 오류:', err);
      return false;
    }
  }

  function getBaseDirName() {
    if (_baseDirName) return _baseDirName;
    try {
      return localStorage.getItem('sdmap_base_dir_name') || '';
    } catch (e) {
      return '';
    }
  }

  window.localFs = {
    isSupported: isSupported,
    isIOS: isIOS,
    pickBaseDirectory: pickBaseDirectory,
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
    removeDrawingFolderCache: removeDrawingFolderCache,
    invalidateDirCache: invalidateDirCache,
    getBaseDirName: getBaseDirName,
    getBaseDirectory: getBaseDirectory,
    ensureStorageReady: ensureStorageReady,
    checkFolderStatus: checkFolderStatus,
    clearBaseDirHandle: clearBaseDirHandle,
    sanitizeDrawingName: sanitizeDrawingName,
    getDrawingFolderName: sanitizeDrawingName,
    hasBaseDir: function () {
      try {
        return !!(_baseDirHandle || localStorage.getItem('sdmap_base_dir_name'));
      } catch (e) {
        return !!_baseDirHandle;
      }
    }
  };

  if (isSupported()) {
    loadSavedBaseDirHandle().catch(function () {});
  }

})(window);
