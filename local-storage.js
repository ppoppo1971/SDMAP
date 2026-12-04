/**
 * new_dmap - 로컬 저장소 (IndexedDB)
 * ADMAP과 동일 API, DB 이름만 'dmap-map' 으로 분리
 */
(function () {
  var DB_NAME = 'dmap-map';
  var DB_VERSION = 1;
  var PROJECT_STORE = 'projects';
  var PHOTO_STORE = 'photos';
  var dbPromise = null;
  var _projectTxQueue = Promise.resolve();
  var TX_TIMEOUT_MS = 10000;

  function enqueueProjectTx(fn) {
    var next = _projectTxQueue.then(fn, fn);
    _projectTxQueue = next.catch(function () {});
    return next;
  }

  function bindTxPromise(tx, req, timeoutMs, label, resolveVal) {
    return new Promise(function (resolve, reject) {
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

      tx.oncomplete = doneResolve;
      tx.onerror = function () { doneReject(tx.error, 'error'); };
      tx.onabort = function () { doneReject(tx.error, 'aborted'); };
      if (req) {
        req.onerror = function () { doneReject(req.error, 'request error'); };
      }
    });
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      var request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(PROJECT_STORE)) {
          db.createObjectStore(PROJECT_STORE, { keyPath: 'dxfFile' });
        }
        if (!db.objectStoreNames.contains(PHOTO_STORE)) {
          var store = db.createObjectStore(PHOTO_STORE, { keyPath: 'id' });
          store.createIndex('dxfFile', 'dxfFile', { unique: false });
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  function getDb() {
    if (!dbPromise) dbPromise = openDb();
    return dbPromise;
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
      return getDb().then(function (db) {
        var tx = db.transaction(PROJECT_STORE, 'readwrite');
        var store = tx.objectStore(PROJECT_STORE);
        var req = store.get(dxfFile);
        var txPromise = bindTxPromise(tx, req, TX_TIMEOUT_MS, 'saveProject', true);
        req.onsuccess = function () {
          var record = req.result || { dxfFile: dxfFile };
          if (data && data.texts !== undefined) {
            record.texts = data.texts || [];
          } else if (!record.texts) {
            record.texts = [];
          }
          if (data && data.manualGrayGroups !== undefined) {
            record.manualGrayGroups = Array.isArray(data.manualGrayGroups) ? data.manualGrayGroups : [];
          }
          if (data && data.manualGrayCategories !== undefined) {
            record.manualGrayCategories = Array.isArray(data.manualGrayCategories) ? data.manualGrayCategories : [];
          }
          record.lastModified = (data && data.lastModified) || new Date().toISOString();
          store.put(record);
        };
        return txPromise;
      });
    });
  }

  function saveDxfCache(dxfFile, dxfData, dxfImageRefs) {
    return enqueueProjectTx(function () {
      return getDb().then(function (db) {
        var tx = db.transaction(PROJECT_STORE, 'readwrite');
        var store = tx.objectStore(PROJECT_STORE);
        var req = store.get(dxfFile);
        var txPromise = bindTxPromise(tx, req, TX_TIMEOUT_MS, 'saveDxfCache', true);
        req.onsuccess = function () {
          var record = req.result || { dxfFile: dxfFile, texts: [] };
          record.dxfData = dxfData;
          record.dxfImageRefs = dxfImageRefs;
          record.lastModified = new Date().toISOString();
          store.put(record);
        };
        return txPromise;
      });
    });
  }

  function loadProject(dxfFile) {
    return getDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PROJECT_STORE, 'readonly');
        var req = tx.objectStore(PROJECT_STORE).get(dxfFile);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  function savePhoto(dxfFile, photo) {
    return getDb().then(function (db) {
      return getPhotoById(photo.id).then(function (existingRecord) {
        var finalBlob = photo.blob;
        if (!finalBlob && existingRecord && existingRecord.blob) {
          finalBlob = existingRecord.blob;
        }

        var finalSubPhotos = photo.subPhotos;
        if (finalSubPhotos && existingRecord && existingRecord.subPhotos) {
          finalSubPhotos = finalSubPhotos.map(function (sp) {
            if (!sp.blob) {
              var oldSp = existingRecord.subPhotos.filter(function (x) {
                return (x.subIndex === sp.subIndex) || (x.fileName === sp.fileName);
              })[0];
              if (oldSp && oldSp.blob) {
                return {
                  subIndex: sp.subIndex,
                  fileName: sp.fileName,
                  blob: oldSp.blob
                };
              }
            }
            return sp;
          });
        } else if (!finalSubPhotos && existingRecord && existingRecord.subPhotos) {
          finalSubPhotos = existingRecord.subPhotos;
        }

        // [V02 안전장치] 실제 파일시스템 쓰기가 100% 성공한 경우(_savedToFs === true)에만 IndexedDB Blob을 생략하고,
        // 만일 폴더 쓰기에 실패했거나 미지원 기기라면 IndexedDB에 원본 Blob을 그대로 백업 보존하여 사진 증발 원천 차단!
        var useLocalFs = (photo._savedToFs === true) && (window.localFs && window.localFs.isSupported() && window.localFs.hasBaseDir());

        var recordBlob = useLocalFs ? null : finalBlob;
        var recordSubPhotos = finalSubPhotos;
        if (useLocalFs && recordSubPhotos) {
          recordSubPhotos = recordSubPhotos.map(function (sp) {
            return {
              subIndex: sp.subIndex,
              fileName: sp.fileName,
              blob: null  // Blob은 파일시스템에만 저장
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
          subPhotos: recordSubPhotos || null
        };

        var tx = db.transaction(PHOTO_STORE, 'readwrite');
        var txPromise = bindTxPromise(tx, null, TX_TIMEOUT_MS, 'savePhoto', true);
        tx.objectStore(PHOTO_STORE).put(record);
        return txPromise;
      });
    });
  }

  function loadPhotos(dxfFile) {
    return getDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PHOTO_STORE, 'readonly');
        var req = tx.objectStore(PHOTO_STORE).index('dxfFile').getAll(dxfFile);
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  function getPhotoById(id) {
    return getDb().then(function (db) {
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
      return getDb().then(function (db) {
        var tx = db.transaction(PHOTO_STORE, 'readwrite');
        var txPromise = bindTxPromise(tx, null, TX_TIMEOUT_MS, 'updatePhotoMemo', true);
        tx.objectStore(PHOTO_STORE).put(record);
        return txPromise;
      });
    });
  }

  function deletePhoto(id) {
    return getDb().then(function (db) {
      var tx = db.transaction(PHOTO_STORE, 'readwrite');
      var txPromise = bindTxPromise(tx, null, TX_TIMEOUT_MS, 'deletePhoto', true);
      tx.objectStore(PHOTO_STORE).delete(String(id));
      return txPromise;
    });
  }

  function deleteProjectData(dxfFile) {
    return loadPhotos(dxfFile).then(function (photos) {
      if (!photos) photos = [];
      return getDb().then(function (db) {
        // 단일 트랜잭션으로 사진 + 프로젝트 데이터를 원자적으로 삭제
        var tx = db.transaction([PHOTO_STORE, PROJECT_STORE], 'readwrite');
        var photoStore = tx.objectStore(PHOTO_STORE);
        var projStore = tx.objectStore(PROJECT_STORE);

        // 사진 일괄 삭제
        photos.forEach(function (p) { photoStore.delete(String(p.id)); });

        // 프로젝트 텍스트 배열 및 수동 회색 지정 데이터 비우기 (도면 형상 캐시는 보존)
        var req = projStore.get(dxfFile);
        var txPromise = bindTxPromise(tx, req, TX_TIMEOUT_MS, 'deleteProjectData', function () { return photos.length; });
        req.onsuccess = function () {
          var project = req.result;
          if (project) {
            project.texts = [];
            project.manualGrayGroups = [];
            project.manualGrayCategories = [];
            // 도면 자체(DXF 형상 캐시)는 보존하여 도면 유지를 보장
            project.lastModified = new Date().toISOString();
            projStore.put(project);
          }
        };

        return txPromise;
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

  window.localStore = {
    init: init,
    saveProject: saveProject,
    loadProject: loadProject,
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
