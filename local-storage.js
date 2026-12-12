/**
 * new_dmap - 로컬 저장소 (IndexedDB, V06 안정화 버전)
 * ADMAP과 동일 API, DB 이름 'dmap-map' (v2: dxfCache 스토어 분리로 쓰기 증폭 제거)
 */
(function () {
  var DB_NAME = 'dmap-map';
  var DB_VERSION = 2;
  var PROJECT_STORE = 'projects';
  var PHOTO_STORE = 'photos';
  var DXF_CACHE_STORE = 'dxfCache';
  var dbPromise = null;
  var _projectTxQueue = Promise.resolve();
  var TX_TIMEOUT_MS = 10000;
  var CACHE_TX_TIMEOUT_MS = 15000;
  var DB_OPEN_TIMEOUT_MS = 10000;

  function enqueueProjectTx(fn) {
    var next = _projectTxQueue.then(fn, fn);
    _projectTxQueue = next.catch(function () {});
    return next;
  }

  // IndexedDB 저장 전 DataCloneError 원천 차단용 방어적 정제기
  // ('_' 접두사 런타임 캐시 키 및 함수 값 재귀 제거)
  function sanitizeValueForDb(val, depth) {
    if (val === null || val === undefined) return val;
    var t = typeof val;
    if (t === 'function' || t === 'symbol') return undefined;
    if (t !== 'object') return val;
    if (depth > 6) return undefined;

    if (val instanceof Date ||
        (typeof Blob !== 'undefined' && val instanceof Blob) ||
        (typeof ArrayBuffer !== 'undefined' && (val instanceof ArrayBuffer || ArrayBuffer.isView(val)))) {
      return val;
    }

    if (Array.isArray(val)) {
      var arr = [];
      for (var i = 0; i < val.length; i++) {
        var item = sanitizeValueForDb(val[i], depth + 1);
        if (item !== undefined) arr.push(item);
      }
      return arr;
    }

    var out = {};
    var keys = Object.keys(val);
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      if (!key || key.charAt(0) === '_') continue;
      var raw = val[key];
      if (typeof raw === 'function' || typeof raw === 'symbol') continue;
      var cleaned = sanitizeValueForDb(raw, depth + 1);
      if (cleaned !== undefined) {
        out[key] = cleaned;
      }
    }
    return out;
  }

  function sanitizeTextsForDb(texts) {
    if (!Array.isArray(texts)) return [];
    var result = [];
    for (var i = 0; i < texts.length; i++) {
      var item = texts[i];
      if (!item || typeof item !== 'object') continue;
      var cleanItem = sanitizeValueForDb(item, 0);
      if (cleanItem && typeof cleanItem === 'object') {
        result.push(cleanItem);
      }
    }
    return result;
  }

  function createTxTracker(tx, req, timeoutMs, label, resolveVal) {
    var failFn = null;
    var promise = new Promise(function (resolve, reject) {
      var settled = false;
      var ms = timeoutMs || TX_TIMEOUT_MS;
      var tag = label || 'idb_tx';
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        try { tx.abort(); } catch (e) {}
        reject(new Error(tag + ' timeout'));
      }, ms);

      function doneResolve() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        var val = typeof resolveVal === 'function' ? resolveVal() : (resolveVal !== undefined ? resolveVal : true);
        resolve(val);
      }

      function doneReject(err, fallbackMsg) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err || new Error(tag + ' ' + fallbackMsg));
      }

      failFn = function (err) {
        try { tx.abort(); } catch (e) {}
        doneReject(err, 'exception');
      };

      tx.oncomplete = doneResolve;
      tx.onerror = function () { doneReject(tx.error, 'error'); };
      tx.onabort = function () { doneReject(tx.error, 'aborted'); };
      if (req) {
        req.onerror = function () { doneReject(req.error, 'request error'); };
      }
    });
    return { promise: promise, fail: failFn };
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        dbPromise = null;
        reject(new Error('IndexedDB open timeout'));
      }, DB_OPEN_TIMEOUT_MS);

      var request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        settled = true;
        clearTimeout(timer);
        dbPromise = null;
        reject(err);
        return;
      }

      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(PROJECT_STORE)) {
          db.createObjectStore(PROJECT_STORE, { keyPath: 'dxfFile' });
        }
        if (!db.objectStoreNames.contains(PHOTO_STORE)) {
          var store = db.createObjectStore(PHOTO_STORE, { keyPath: 'id' });
          store.createIndex('dxfFile', 'dxfFile', { unique: false });
        }
        if (!db.objectStoreNames.contains(DXF_CACHE_STORE)) {
          db.createObjectStore(DXF_CACHE_STORE, { keyPath: 'dxfFile' });
        }
      };

      request.onblocked = function () {
        console.warn('[dmap] IndexedDB open blocked (다른 탭이나 연결이 DB를 점유 중입니다)');
      };

      request.onsuccess = function () {
        var db = request.result;
        if (settled) {
          try { db.close(); } catch (e) {}
          return;
        }
        settled = true;
        clearTimeout(timer);

        db.onversionchange = function () {
          console.warn('[dmap] IndexedDB versionchange 감지 -> 연결 종료');
          dbPromise = null;
          try { db.close(); } catch (e) {}
        };
        db.onclose = function () {
          console.warn('[dmap] IndexedDB 연결 종료(onclose) 감지 -> 다음 요청 시 재연결');
          dbPromise = null;
        };

        resolve(db);
      };

      request.onerror = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        dbPromise = null;
        reject(request.error || new Error('IndexedDB open error'));
      };
    });
  }

  function getDb() {
    if (!dbPromise) {
      dbPromise = openDb().catch(function (err) {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  }

  // 유휴 상태에서 브라우저가 DB 연결을 닫아 InvalidStateError가 발생하면 1회 자동 재연결
  function runWithDb(fn) {
    return getDb().then(function (db) {
      try {
        return fn(db);
      } catch (err) {
        if (err && err.name === 'InvalidStateError') {
          dbPromise = null;
          return getDb().then(function (freshDb) {
            return fn(freshDb);
          });
        }
        throw err;
      }
    });
  }

  function init() {
    return getDb().then(function () {
      // 브라우저가 저장소를 자동으로 삭제하지 않도록 영구 저장 요청 (iOS 15.2+, Chrome 등)
      if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().then(function (granted) {
          if (granted) console.log('[dmap] 영구 저장소 권한 허용됨');
          else console.log('[dmap] 영구 저장소 권한 미허용 (브라우저 정책)');
        }).catch(function () { });
      }
      return true;
    });
  }

  function saveProject(dxfFile, data) {
    return enqueueProjectTx(function () {
      return runWithDb(function (db) {
        var hasIncomingDxf = !!(data && (data.dxfData !== undefined || data.dxfImageRefs !== undefined));
        var storeNames = db.objectStoreNames.contains(DXF_CACHE_STORE)
          ? [PROJECT_STORE, DXF_CACHE_STORE]
          : [PROJECT_STORE];
        var tx = db.transaction(storeNames, 'readwrite');
        var projStore = tx.objectStore(PROJECT_STORE);
        var cacheStore = storeNames.length > 1 ? tx.objectStore(DXF_CACHE_STORE) : null;
        var req = projStore.get(dxfFile);
        var tracker = createTxTracker(tx, req, hasIncomingDxf ? CACHE_TX_TIMEOUT_MS : TX_TIMEOUT_MS, 'saveProject', true);

        function finalizeProjectRecord(record) {
          if (data && data.texts !== undefined) {
            record.texts = sanitizeTextsForDb(data.texts);
          } else if (Array.isArray(record.texts)) {
            record.texts = sanitizeTextsForDb(record.texts);
          } else {
            record.texts = [];
          }
          if (data && data.manualGrayGroups !== undefined) {
            record.manualGrayGroups = Array.isArray(data.manualGrayGroups) ? data.manualGrayGroups.slice() : [];
          }
          if (data && data.manualGrayCategories !== undefined) {
            record.manualGrayCategories = Array.isArray(data.manualGrayCategories) ? data.manualGrayCategories.slice() : [];
          }
          record.lastModified = (data && data.lastModified) || new Date().toISOString();
          projStore.put(record);
        }

        req.onsuccess = function () {
          try {
            var record = req.result || { dxfFile: dxfFile };
            var hasLegacyDxf = (record.dxfData !== undefined || record.dxfImageRefs !== undefined);

            if (cacheStore && hasIncomingDxf) {
              var cacheGetReq = cacheStore.get(dxfFile);
              cacheGetReq.onerror = function () { tracker.fail(cacheGetReq.error); };
              cacheGetReq.onsuccess = function () {
                try {
                  var existingCache = cacheGetReq.result || { dxfFile: dxfFile };
                  var nextCache = {
                    dxfFile: dxfFile,
                    dxfData: data.dxfData !== undefined
                      ? data.dxfData
                      : (existingCache.dxfData !== undefined ? existingCache.dxfData : record.dxfData),
                    dxfImageRefs: data.dxfImageRefs !== undefined
                      ? (data.dxfImageRefs || [])
                      : (existingCache.dxfImageRefs !== undefined ? existingCache.dxfImageRefs : (record.dxfImageRefs || [])),
                    fileSize: existingCache.fileSize != null ? existingCache.fileSize : null,
                    fileLastModified: existingCache.fileLastModified != null ? existingCache.fileLastModified : null,
                    cachedAt: new Date().toISOString()
                  };
                  cacheStore.put(nextCache);
                  delete record.dxfData;
                  delete record.dxfImageRefs;
                  finalizeProjectRecord(record);
                } catch (err) {
                  tracker.fail(err);
                }
              };
            } else if (cacheStore && hasLegacyDxf) {
              // 레거시 V05 프로젝트 레코드에 큰 dxfData가 남아 있으면 dxfCache로 안전 이관 후 projects 경량화
              var cntReq = cacheStore.count(dxfFile);
              cntReq.onerror = function () { tracker.fail(cntReq.error); };
              cntReq.onsuccess = function () {
                try {
                  if ((cntReq.result || 0) === 0) {
                    cacheStore.put({
                      dxfFile: dxfFile,
                      dxfData: record.dxfData,
                      dxfImageRefs: record.dxfImageRefs || [],
                      fileSize: null,
                      fileLastModified: null,
                      cachedAt: record.lastModified || new Date().toISOString()
                    });
                  }
                  delete record.dxfData;
                  delete record.dxfImageRefs;
                  finalizeProjectRecord(record);
                } catch (err) {
                  tracker.fail(err);
                }
              };
            } else {
              finalizeProjectRecord(record);
            }
          } catch (err) {
            tracker.fail(err);
          }
        };

        return tracker.promise;
      });
    });
  }

  function saveDxfCache(dxfFile, dxfData, dxfImageRefs, fileMeta) {
    return enqueueProjectTx(function () {
      return runWithDb(function (db) {
        var hasCacheStore = db.objectStoreNames.contains(DXF_CACHE_STORE);
        var storeNames = hasCacheStore ? [DXF_CACHE_STORE, PROJECT_STORE] : [PROJECT_STORE];
        var tx = db.transaction(storeNames, 'readwrite');
        var projStore = tx.objectStore(PROJECT_STORE);
        var cacheStore = hasCacheStore ? tx.objectStore(DXF_CACHE_STORE) : null;
        var req = projStore.get(dxfFile);
        var tracker = createTxTracker(tx, req, CACHE_TX_TIMEOUT_MS, 'saveDxfCache', true);

        req.onsuccess = function () {
          try {
            var nowIso = new Date().toISOString();
            var record = req.result || { dxfFile: dxfFile, texts: [] };

            if (cacheStore) {
              var cacheRecord = {
                dxfFile: dxfFile,
                dxfData: dxfData,
                dxfImageRefs: dxfImageRefs || [],
                fileSize: fileMeta && fileMeta.size != null ? fileMeta.size : null,
                fileLastModified: fileMeta && fileMeta.lastModified != null ? fileMeta.lastModified : null,
                cachedAt: nowIso
              };
              cacheStore.put(cacheRecord);
              // 레거시 projects 레코드에 남아있던 대용량 도면 캐시 제거(경량화 마이그레이션)
              if (record.dxfData !== undefined) delete record.dxfData;
              if (record.dxfImageRefs !== undefined) delete record.dxfImageRefs;
            } else {
              record.dxfData = dxfData;
              record.dxfImageRefs = dxfImageRefs || [];
            }

            if (!Array.isArray(record.texts)) record.texts = [];
            record.lastModified = nowIso;
            projStore.put(record);
          } catch (err) {
            tracker.fail(err);
          }
        };

        return tracker.promise;
      });
    });
  }

  function loadProject(dxfFile) {
    return runWithDb(function (db) {
      return new Promise(function (resolve, reject) {
        var hasCacheStore = db.objectStoreNames.contains(DXF_CACHE_STORE);
        var storeNames = hasCacheStore ? [PROJECT_STORE, DXF_CACHE_STORE] : [PROJECT_STORE];
        var tx = db.transaction(storeNames, 'readonly');
        var projResult = null;
        var cacheResult = null;

        var projReq = tx.objectStore(PROJECT_STORE).get(dxfFile);
        projReq.onsuccess = function () { projResult = projReq.result || null; };
        projReq.onerror = function () { reject(projReq.error); };

        if (hasCacheStore) {
          var cacheReq = tx.objectStore(DXF_CACHE_STORE).get(dxfFile);
          cacheReq.onsuccess = function () { cacheResult = cacheReq.result || null; };
          cacheReq.onerror = function () { reject(cacheReq.error); };
        }

        tx.oncomplete = function () {
          if (!projResult && !cacheResult) {
            resolve(null);
            return;
          }
          var hasCacheDxf = !!(cacheResult && cacheResult.dxfData !== undefined && cacheResult.dxfData !== null);
          var merged = {
            dxfFile: dxfFile,
            texts: (projResult && Array.isArray(projResult.texts)) ? projResult.texts : [],
            manualGrayGroups: (projResult && Array.isArray(projResult.manualGrayGroups)) ? projResult.manualGrayGroups : [],
            manualGrayCategories: (projResult && Array.isArray(projResult.manualGrayCategories)) ? projResult.manualGrayCategories : [],
            lastModified: (projResult && projResult.lastModified) || (cacheResult && cacheResult.cachedAt) || null,
            dxfData: hasCacheDxf
              ? cacheResult.dxfData
              : (projResult && projResult.dxfData !== undefined ? projResult.dxfData : undefined),
            dxfImageRefs: (cacheResult && cacheResult.dxfImageRefs !== undefined)
              ? cacheResult.dxfImageRefs
              : (projResult && projResult.dxfImageRefs !== undefined ? projResult.dxfImageRefs : undefined),
            dxfFileSize: (cacheResult && cacheResult.fileSize != null) ? cacheResult.fileSize : null,
            dxfFileLastModified: (cacheResult && cacheResult.fileLastModified != null) ? cacheResult.fileLastModified : null
          };
          resolve(merged);
        };
        tx.onerror = function () { reject(tx.error || new Error('loadProject error')); };
        tx.onabort = function () { reject(tx.error || new Error('loadProject aborted')); };
      });
    });
  }

  function savePhoto(dxfFile, photo) {
    return getPhotoById(photo.id).then(function (existingRecord) {
      return runWithDb(function (db) {
        var hasFs = !!(window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir());

        // [V06 안전장치] 메인 사진과 추가사진(subPhotos) 각각에 대해 FS 저장 완료 여부를 독립 추적하여
        // (1) 추가사진 저장 시 미저장 1번 사진 Blob이 증발하는 버그와
        // (2) 기존 FS 저장 사진(레거시 V05 포함) 편집 시 디스크 Blob이 IndexedDB로 역복사되는 용량 폭증 버그를 동시 차단
        var mainSavedToFs;
        if (photo._savedToFs === false || photo.savedToFs === false) {
          mainSavedToFs = false;
        } else if (photo._savedToFs === true || photo.savedToFs === true) {
          mainSavedToFs = true;
        } else if (existingRecord && existingRecord.savedToFs === true && (!photo.fileName || photo.fileName === existingRecord.fileName)) {
          mainSavedToFs = true;
        } else if (existingRecord && existingRecord.savedToFs === undefined && !existingRecord.blob && !!existingRecord.fileName && hasFs && (!photo.fileName || photo.fileName === existingRecord.fileName)) {
          mainSavedToFs = true;
        } else {
          mainSavedToFs = false;
        }

        var finalBlob = photo.blob;
        if (!finalBlob && existingRecord && existingRecord.blob) {
          finalBlob = existingRecord.blob;
        }
        var recordBlob = (hasFs && mainSavedToFs) ? null : (finalBlob || null);

        var existingSubs = (existingRecord && Array.isArray(existingRecord.subPhotos)) ? existingRecord.subPhotos : [];
        var sourceSubs = Array.isArray(photo.subPhotos)
          ? photo.subPhotos
          : (photo.subPhotos === undefined && existingRecord && Array.isArray(existingRecord.subPhotos)
            ? existingRecord.subPhotos
            : null);

        var recordSubPhotos = null;
        if (sourceSubs) {
          recordSubPhotos = sourceSubs.map(function (sp) {
            var oldSp = existingSubs.filter(function (x) {
              return (sp.fileName && x.fileName === sp.fileName) ||
                (sp.subIndex !== undefined && x.subIndex === sp.subIndex);
            })[0] || null;

            var spSaved;
            if (sp._savedToFs === false || sp.savedToFs === false) {
              spSaved = false;
            } else if (sp._savedToFs === true || sp.savedToFs === true) {
              spSaved = true;
            } else if (oldSp && typeof oldSp.savedToFs === 'boolean' && (!sp.fileName || sp.fileName === oldSp.fileName)) {
              spSaved = oldSp.savedToFs;
            } else if (oldSp && oldSp.savedToFs === undefined && !oldSp.blob && !!oldSp.fileName && hasFs && (!sp.fileName || sp.fileName === oldSp.fileName)) {
              spSaved = true;
            } else if (oldSp && oldSp.blob) {
              // 기존 V05 레코드에 IDB 백업 Blob이 남아 있으면 명시적 FS 저장 플래그 없이는 삭제하지 않음
              spSaved = false;
            } else if (photo._savedToFs === true && sp._savedToFs !== false && sp.savedToFs !== false) {
              spSaved = true;
            } else {
              spSaved = false;
            }

            var spBlob = sp.blob || (oldSp ? oldSp.blob : null) || null;
            return {
              subIndex: sp.subIndex,
              fileName: sp.fileName,
              savedToFs: Boolean(spSaved),
              blob: (hasFs && spSaved) ? null : spBlob
            };
          });
        }

        var record = {
          id: String(photo.id),
          dxfFile: dxfFile,
          fileName: photo.fileName || '',
          memo: photo.memo || '',
          x: photo.x, y: photo.y,
          width: photo.width, height: photo.height,
          savedToFs: Boolean(mainSavedToFs),
          blob: recordBlob,
          createdAt: photo.createdAt || (existingRecord ? existingRecord.createdAt : new Date().toISOString()),
          updatedAt: new Date().toISOString(),
          photoNumber: (photo.photoNumber !== undefined && photo.photoNumber !== null && String(photo.photoNumber).trim() !== '') ? String(photo.photoNumber).trim() : (existingRecord && existingRecord.photoNumber ? existingRecord.photoNumber : ''),
          numTextId: photo.numTextId || null,
          specTextId: photo.specTextId || null,
          specTextIds: photo.specTextIds || null,
          specValuesList: photo.specValuesList || (existingRecord ? existingRecord.specValuesList : null),
          additionalTypes: photo.additionalTypes || null,
          facilityType: photo.facilityType || null,
          isTextOnly: photo.isTextOnly === true || (photo.isTextOnly === undefined && existingRecord ? existingRecord.isTextOnly === true : false),
          targetGroupKey: photo.targetGroupKey !== undefined ? (photo.targetGroupKey || null) : (existingRecord ? (existingRecord.targetGroupKey || null) : null),
          subPhotos: recordSubPhotos
        };

        var tx = db.transaction(PHOTO_STORE, 'readwrite');
        var tracker = createTxTracker(tx, null, TX_TIMEOUT_MS, 'savePhoto', true);
        try {
          tx.objectStore(PHOTO_STORE).put(record);
        } catch (err) {
          tracker.fail(err);
        }
        return tracker.promise;
      });
    });
  }

  function loadPhotos(dxfFile) {
    return runWithDb(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PHOTO_STORE, 'readonly');
        var req = tx.objectStore(PHOTO_STORE).index('dxfFile').getAll(dxfFile);
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  function getPhotoById(id) {
    return runWithDb(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PHOTO_STORE, 'readonly');
        var req = tx.objectStore(PHOTO_STORE).get(String(id));
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  function updatePhotoMemo(id, memo) {
    return getPhotoById(id).then(function (record) {
      if (!record) return false;
      record.memo = memo || '';
      record.updatedAt = new Date().toISOString();
      return runWithDb(function (db) {
        var tx = db.transaction(PHOTO_STORE, 'readwrite');
        var tracker = createTxTracker(tx, null, TX_TIMEOUT_MS, 'updatePhotoMemo', true);
        try {
          tx.objectStore(PHOTO_STORE).put(record);
        } catch (err) {
          tracker.fail(err);
        }
        return tracker.promise;
      });
    });
  }

  function deletePhoto(id) {
    return runWithDb(function (db) {
      var tx = db.transaction(PHOTO_STORE, 'readwrite');
      var tracker = createTxTracker(tx, null, TX_TIMEOUT_MS, 'deletePhoto', true);
      try {
        tx.objectStore(PHOTO_STORE).delete(String(id));
      } catch (err) {
        tracker.fail(err);
      }
      return tracker.promise;
    });
  }

  function deleteProjectData(dxfFile) {
    return loadPhotos(dxfFile).then(function (photos) {
      if (!photos) photos = [];
      return runWithDb(function (db) {
        // 단일 트랜잭션으로 사진 + 프로젝트 데이터를 원자적으로 삭제 (dxfCache 도면 형상은 보존)
        var tx = db.transaction([PHOTO_STORE, PROJECT_STORE], 'readwrite');
        var photoStore = tx.objectStore(PHOTO_STORE);
        var projStore = tx.objectStore(PROJECT_STORE);

        // 사진 일괄 삭제
        photos.forEach(function (p) { photoStore.delete(String(p.id)); });

        // 프로젝트 텍스트 배열 및 수동 회색 지정 데이터 비우기 (도면 형상 캐시는 보존)
        var req = projStore.get(dxfFile);
        var tracker = createTxTracker(tx, req, TX_TIMEOUT_MS, 'deleteProjectData', function () { return photos.length; });
        req.onsuccess = function () {
          try {
            var project = req.result;
            if (project) {
              project.texts = [];
              project.manualGrayGroups = [];
              project.manualGrayCategories = [];
              // 도면 자체(DXF 형상 캐시)는 dxfCache에 별도 보존
              project.lastModified = new Date().toISOString();
              projStore.put(project);
            }
          } catch (err) {
            tracker.fail(err);
          }
        };

        return tracker.promise;
      });
    });
  }

  function dataUrlToBlob(dataUrl) {
    var parts = dataUrl.split(',');
    var mimeMatch = (parts[0] || '').match(/data:(.*?);base64/);
    var mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
    var binary = atob(parts[1] || '');
    var len = binary.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function listProjects() {
    return runWithDb(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PROJECT_STORE, 'readonly');
        var req = tx.objectStore(PROJECT_STORE).getAll();
        req.onsuccess = function () {
          var rows = Array.isArray(req.result) ? req.result : [];
          var list = [];
          for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            if (!r || !r.dxfFile) continue;
            list.push({
              dxfFile: r.dxfFile,
              lastModified: r.lastModified || null,
              textCount: Array.isArray(r.texts) ? r.texts.length : 0
            });
          }
          list.sort(function (a, b) {
            var ta = a.lastModified ? Date.parse(a.lastModified) : 0;
            var tb = b.lastModified ? Date.parse(b.lastModified) : 0;
            if (isNaN(ta)) ta = 0;
            if (isNaN(tb)) tb = 0;
            if (tb !== ta) return tb - ta;
            return String(b.dxfFile).localeCompare(String(a.dxfFile));
          });
          resolve(list);
        };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  window.localStore = {
    init: init,
    saveProject: saveProject,
    loadProject: loadProject,
    listProjects: listProjects,
    savePhoto: savePhoto,
    loadPhotos: loadPhotos,
    getPhotoById: getPhotoById,
    updatePhotoMemo: updatePhotoMemo,
    deletePhoto: deletePhoto,
    deleteProjectData: deleteProjectData,
    dataUrlToBlob: dataUrlToBlob,
    saveDxfCache: saveDxfCache
  };
})();
