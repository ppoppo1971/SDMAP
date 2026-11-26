/**
 * dxf-worker.js
 * DXF 도면 파싱 및 이미지 압축을 백그라운드 스레드에서 처리하는 Web Worker 스크립트.
 */
'use strict';

// 외부 DXF 파서 라이브러리 로드
importScripts('libs/dxf-parser.min.js');

// alternating lines를 한 쌍씩 스캔하여 메모리 복사를 방지하는 그룹 스캐너
function iterateDxfGroups(text, callback) {
  var pos = 0;
  var len = text.length;
  var groupCode = null;
  
  while (pos < len) {
    var nextNewline = text.indexOf('\n', pos);
    var lineEnd = nextNewline === -1 ? len : nextNewline;
    var line = text.substring(pos, lineEnd).trim();
    pos = lineEnd + 1;
    
    if (line.charCodeAt(line.length - 1) === 13) { // \r 처리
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

// 1. 다중 꼭짓점 constantWidth 매칭 알고리즘 (이진 탐색 적용)
function extractConstantWidths(dxfData, text) {
  if (!dxfData || !dxfData.entities) return;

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

// 2. 단일 패스 참조 이미지 정보 추출
function extractDxfImageRefs(text) {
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

// 3. OffscreenCanvas를 활용한 이미지 백그라운드 압축 (메인 스레드 멈춤 현상 제거 및 불필요한 업스케일링 제거)
function compressImageWorker(file, targetSize) {
  return createImageBitmap(file).then(function (bitmap) {
    var maxDim = targetSize <= 500 * 1024 ? 960 : targetSize <= 1024 * 1024 ? 1440 : targetSize <= 2 * 1024 * 1024 ? 1920 : 2400;
    var w = bitmap.width;
    var h = bitmap.height;

    // 이미 목표 용량 및 해상도 이하인 JPEG 파일은 재인코딩/업스케일 없이 즉시 반환 (화질 열화·배터리 소모 차단)
    if (file && file.type === 'image/jpeg' && file.size > 0 && file.size <= targetSize && w <= maxDim && h <= maxDim) {
      if (bitmap && bitmap.close) bitmap.close();
      return file;
    }

    if (w > maxDim || h > maxDim) {
      if (w > h) {
        h = Math.floor((h / w) * maxDim);
        w = maxDim;
      } else {
        w = Math.floor((w / h) * maxDim);
        h = maxDim;
      }
    }

    var canvas = new OffscreenCanvas(w, h);
    var ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, w, h);

    var adjustedTarget = targetSize * 2.2;
    var pixelCount = w * h;
    var quality = Math.pow(adjustedTarget / (pixelCount * 0.25), 1 / 1.6);
    quality = Math.max(0.45, Math.min(0.92, quality));

    function toBlob(q) {
      return canvas.convertToBlob({ type: 'image/jpeg', quality: q });
    }

    var cleanedUp = false;
    function cleanup() {
      if (cleanedUp) return;
      cleanedUp = true;
      if (bitmap && bitmap.close) bitmap.close();
      ctx = null;
      canvas = null;
    }

    return toBlob(quality).then(function (firstBlob) {
      var compressedBlob = firstBlob;
      var minQ = 0.35, maxQ = quality, q = quality;
      var tolerance = 0.12, maxIter = 3, iter = 0;

      function next() {
        // 이미 목표 용량 이하이거나 허용 오차 이내면 업스케일 없이 즉시 반환
        if (compressedBlob.size <= targetSize * (1 + tolerance) || iter >= maxIter) {
          cleanup();
          return compressedBlob;
        }
        iter++;
        maxQ = q;
        q = Math.max(0.35, (minQ + maxQ) / 2);
        return toBlob(q).then(function (newBlob) {
          compressedBlob = newBlob;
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

// 메인 스레드로부터 메시지 수신 리스너 (요청 ID 에코 지원으로 단일 워커 영구 재사용 가능)
self.onmessage = function (e) {
  var data = e.data || {};
  var reqId = data.reqId;

  if (data.type === 'parse_dxf') {
    var text = data.text;
    if (!text) {
      self.postMessage({ reqId: reqId, error: 'DXF 데이터가 비어 있습니다.' });
      return;
    }

    try {
      if (typeof DxfParser === 'undefined') {
        throw new Error('DXF 파서 라이브러리가 로드되지 않았습니다.');
      }

      var parser = new DxfParser();
      var parsedData = parser.parseSync(text);
      if (!parsedData) throw new Error('DXF 파싱에 실패했습니다.');

      extractConstantWidths(parsedData, text);
      var rawRefs = extractDxfImageRefs(text);

      self.postMessage({ reqId: reqId, type: 'parse_dxf_success', dxfData: parsedData, rawImageRefs: rawRefs });
    } catch (err) {
      self.postMessage({ reqId: reqId, error: err.message || String(err) });
    }
  }
  else if (data.type === 'compress_image') {
    var file = data.file;
    var targetSize = data.targetSize;

    if (typeof OffscreenCanvas === 'undefined') {
      self.postMessage({ reqId: reqId, error: 'OffscreenCanvas를 지원하지 않는 브라우저입니다.' });
      return;
    }

    compressImageWorker(file, targetSize).then(function (compressedBlob) {
      self.postMessage({ reqId: reqId, type: 'compress_image_success', blob: compressedBlob });
    }).catch(function (err) {
      self.postMessage({ reqId: reqId, error: err.message || String(err) });
    });
  }
};
