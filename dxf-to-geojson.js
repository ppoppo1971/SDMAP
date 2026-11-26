/**
 * new_dmap / NDMAP V02 - DXF → GeoJSON 변환 및 DXF ↔ WGS84 정밀 좌표 변환
 *
 * V02 주요 개선사항:
 * 1. 전국 평면직각좌표계 6종(EPSG:5185/5186/5187/5188/5181/5179) 완벽 내장 및 getCrs() 지원
 * 2. LWPOLYLINE / POLYLINE 곡률(bulge, 그룹코드 42) 정밀 원호(Arc) 보간 복원 (회전교차로·곡선 경계석 왜곡 해결)
 * 3. 블록(INSERT) 내부 객체의 OCS 기울기·대칭 반전(Mirror) 및 곡선 폴리선 완벽 변환
 * 4. 위성지도/다크모드 시 검은 도면선(#000000) 자동 밝기 보정용 색상 헬퍼(resolveStrokeColor) 및 스냅용 월드좌표 추출기 제공
 */
(function (global) {
  'use strict';

  var C = global.DMAP_CONFIG || {};
  var dxfCrs = C.DXF_CRS || null;
  var lat0 = C.MAP_ORIGIN_LAT != null ? C.MAP_ORIGIN_LAT : 36.3;
  var lng0 = C.MAP_ORIGIN_LNG != null ? C.MAP_ORIGIN_LNG : 127.8;
  var unitsPerMeter = C.DXF_UNITS_PER_METER != null ? C.DXF_UNITS_PER_METER : 1;

  var METERS_PER_DEG_LAT = 111320;
  function metersPerDegLng() {
    return 111320 * Math.cos((lat0 * Math.PI) / 180);
  }

  var proj4Defined = false;
  function ensureProj4Defs() {
    if (typeof proj4 === 'undefined') return;
    proj4.defs('EPSG:4326', '+proj=longlat +datum=WGS84 +no_defs');
    proj4.defs('EPSG:5185', '+proj=tmerc +lat_0=38 +lon_0=125 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');
    proj4.defs('EPSG:5186', '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');
    proj4.defs('EPSG:5187', '+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');
    proj4.defs('EPSG:5188', '+proj=tmerc +lat_0=38 +lon_0=131 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');
    proj4.defs('EPSG:5181', '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=500000 +ellps=GRS80 +units=m +no_defs');
    proj4.defs('EPSG:5179', '+proj=tmerc +lat_0=38 +lon_0=127.5 +k=0.9996 +x_0=1000000 +y_0=2000000 +ellps=GRS80 +units=m +no_defs');
    proj4Defined = true;
  }

  function isValidLngLat(coord) {
    if (!coord || coord.length < 2) return false;
    var lng = coord[0];
    var lat = coord[1];
    return typeof lng === 'number' && typeof lat === 'number' && isFinite(lng) && isFinite(lat);
  }

  function dxfToLngLat(x, y) {
    if (typeof x !== 'number' || typeof y !== 'number' || !isFinite(x) || !isFinite(y)) {
      return null;
    }
    if (dxfCrs && typeof proj4 !== 'undefined') {
      try {
        if (!proj4Defined) ensureProj4Defs();
        var out = proj4(dxfCrs, 'EPSG:4326', [x, y]);
        if (out && out.length >= 2 && isValidLngLat(out)) return [out[0], out[1]];
        return null;
      } catch (err) {
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('dxfToLngLat proj4 실패, 원점 모드 사용:', err.message);
        }
      }
    }
    var metersX = x / unitsPerMeter;
    var metersY = y / unitsPerMeter;
    var lng = lng0 + metersX / metersPerDegLng();
    var lat = lat0 + metersY / METERS_PER_DEG_LAT;
    var res = [lng, lat];
    return isValidLngLat(res) ? res : null;
  }

  function lngLatToDxf(lng, lat) {
    if (typeof lng !== 'number' || typeof lat !== 'number' || !isFinite(lng) || !isFinite(lat)) {
      return null;
    }
    if (dxfCrs && typeof proj4 !== 'undefined') {
      try {
        if (!proj4Defined) ensureProj4Defs();
        var out = proj4('EPSG:4326', dxfCrs, [lng, lat]);
        return out && out.length >= 2 ? { x: out[0], y: out[1] } : null;
      } catch (err) {
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('lngLatToDxf proj4 실패, 원점 모드 사용:', err.message);
        }
      }
    }
    var metersX = (lng - lng0) * metersPerDegLng();
    var metersY = (lat - lat0) * METERS_PER_DEG_LAT;
    return {
      x: metersX * unitsPerMeter,
      y: metersY * unitsPerMeter
    };
  }

  /** AutoCAD ACI 256색 → hex */
  var ACI_COLORS = [
    0x000000, 0xFF0000, 0xFFFF00, 0x00FF00, 0x00FFFF, 0x0000FF, 0xFF00FF, 0xFFFFFF,
    0x414141, 0x808080, 0xFF0000, 0xFFAAAA, 0xBD0000, 0xBD7E7E, 0x810000, 0x815656,
    0x680000, 0x684545, 0x4F0000, 0x4F3535, 0xFF3F00, 0xFFBFAA, 0xBD2E00, 0xBD8D7E,
    0x811F00, 0x816056, 0x681900, 0x684E45, 0x4F1300, 0x4F3B35, 0xFF7F00, 0xFFD4AA,
    0xBD5E00, 0xBD9D7E, 0x814000, 0x816B56, 0x683400, 0x685645, 0x4F2700, 0x4F4235,
    0xFFBF00, 0xFFEAAA, 0xBD8D00, 0xBDAD7E, 0x816000, 0x817656, 0x684E00, 0x685F45,
    0x4F3B00, 0x4F4935, 0xFFFF00, 0xFFFFAA, 0xBDBD00, 0xBDBD7E, 0x818100, 0x818156,
    0x686800, 0x686845, 0x4F4F00, 0x4F4F35, 0xBFFF00, 0xEAFFAA, 0x8DBD00, 0xADBD7E,
    0x608100, 0x768156, 0x4E6800, 0x5F6845, 0x3B4F00, 0x494F35, 0x7FFF00, 0xD4FFAA,
    0x5EBD00, 0x9DBD7E, 0x408100, 0x6B8156, 0x346800, 0x566845, 0x274F00, 0x424F35,
    0x3FFF00, 0xBFFFAA, 0x2EBD00, 0x8DBD7E, 0x1F8100, 0x608156, 0x196800, 0x4E6845,
    0x134F00, 0x3B4F35, 0x00FF00, 0xAAFFAA, 0x00BD00, 0x7EBD7E, 0x008100, 0x568156,
    0x006800, 0x456845, 0x004F00, 0x354F35, 0x00FF3F, 0xAAFFBF, 0x00BD2E, 0x7EBD8D,
    0x00811F, 0x568160, 0x006819, 0x45684E, 0x004F13, 0x354F3B, 0x00FF7F, 0xAAFFD4,
    0x00BD5E, 0x7EBD9D, 0x008140, 0x56816B, 0x006834, 0x456856, 0x004F27, 0x354F42,
    0x00FFBF, 0xAAFFEA, 0x00BD8D, 0x7EBDAD, 0x008160, 0x568176, 0x00684E, 0x45685F,
    0x4F3B00, 0x354F49, 0x00FFFF, 0xAAFFFF, 0x00BDBD, 0x7EBDBD, 0x008181, 0x568181,
    0x006868, 0x456868, 0x004F4F, 0x354F4F, 0x00BFFF, 0xAAEAFF, 0x008DBD, 0x7EADBD,
    0x006081, 0x567681, 0x004E68, 0x455F68, 0x003B4F, 0x35494F, 0x007FFF, 0xAAD4FF,
    0x005EBD, 0x7E9DBD, 0x004081, 0x566B81, 0x003468, 0x455668, 0x00274F, 0x35424F,
    0x003FFF, 0xAABFFF, 0x002EBD, 0x7E8DBD, 0x001F81, 0x566081, 0x001968, 0x454E68,
    0x00134F, 0x353B4F, 0x0000FF, 0xAAAAFF, 0x0000BD, 0x7E7EBD, 0x000081, 0x565681,
    0x000068, 0x454568, 0x00004F, 0x35354F, 0x3F00FF, 0xBFAAFF, 0x2E00BD, 0x8D7EBD,
    0x1F0081, 0x605681, 0x190068, 0x4E4568, 0x13004F, 0x3B354F, 0x7F00FF, 0xD4AAFF,
    0x5E00BD, 0x9D7EBD, 0x400081, 0x6B5681, 0x340068, 0x564568, 0x27004F, 0x42354F,
    0xBF00FF, 0xEAAAFF, 0x8D00BD, 0xAD7EBD, 0x600081, 0x765681, 0x4E0068, 0x5F4568,
    0x3B004F, 0x49354F, 0xFF00FF, 0xFFAAFF, 0xBD00BD, 0xBD7EBD, 0x810081, 0x815681,
    0x680068, 0x684568, 0x4F004F, 0x4F354F, 0xFF00BF, 0xFFAAEA, 0xBD008D, 0xBD7EAD,
    0x810060, 0x815676, 0x68004E, 0x68455F, 0x4F003B, 0x4F3549, 0xFF007F, 0xFFAAD4,
    0xBD005E, 0xBD7E9D, 0x810040, 0x81566B, 0x680034, 0x684556, 0x4F0027, 0x4F3542,
    0xFF003F, 0xFFAABF, 0xBD002E, 0xBD7E8D, 0x81001F, 0x815660, 0x680019, 0x68454E,
    0x4F0013, 0x4F353B, 0x333333, 0x505050, 0x696969, 0x828282, 0xBEBEBE, 0xFFFFFF
  ];

  function aciToHex(colorIndex) {
    if (typeof colorIndex !== 'number' || colorIndex < 0 || colorIndex > 255) return null;
    var rgb = ACI_COLORS[colorIndex];
    return rgb != null ? '#' + rgb.toString(16).padStart(6, '0').toUpperCase() : null;
  }

  function getEntityColor(entity, dxfData) {
    var color = null;
    if (entity.colorIndex === 256 || entity.colorIndex === undefined) {
      if (entity.layer && dxfData && dxfData.tables) {
        if (!dxfData._layerCacheBuilt) {
          var cache = {};
          var layersObj = dxfData.tables.layers || dxfData.tables.layer;
          if (layersObj) {
            var list = [];
            if (Array.isArray(layersObj)) {
              list = layersObj;
            } else if (layersObj.layers && Array.isArray(layersObj.layers)) {
              list = layersObj.layers;
            } else {
              var keys = Object.keys(layersObj);
              for (var c = 0; c < keys.length; c++) {
                var k = keys[c];
                if (k === 'layers') continue;
                if (layersObj[k] && typeof layersObj[k] === 'object' && layersObj[k].name) {
                  cache[layersObj[k].name] = layersObj[k];
                } else if (layersObj[k] && typeof layersObj[k] === 'object') {
                  cache[k] = layersObj[k];
                }
              }
              if (layersObj.layers && typeof layersObj.layers === 'object' && !Array.isArray(layersObj.layers)) {
                var lKeys = Object.keys(layersObj.layers);
                for (var d = 0; d < lKeys.length; d++) {
                  cache[lKeys[d]] = layersObj.layers[lKeys[d]];
                }
              }
            }
            for (var i = 0; i < list.length; i++) {
              if (list[i] && list[i].name) cache[list[i].name] = list[i];
            }
          }
          dxfData._layerCache = cache;
          dxfData._layerCacheBuilt = true;
        }

        var layer = dxfData._layerCache[entity.layer];
        if (layer) {
          if (layer.colorIndex !== undefined && layer.colorIndex != null) {
            color = aciToHex(layer.colorIndex);
          } else if (layer.color !== undefined && layer.color != null) {
            if (typeof layer.color === 'string') color = layer.color;
            else if (typeof layer.color === 'number') color = '#' + layer.color.toString(16).padStart(6, '0').toUpperCase();
          }
        }
      }
    } else if (entity.colorIndex >= 0 && entity.colorIndex < 256) {
      color = aciToHex(entity.colorIndex);
    }
    if (!color && entity.color !== undefined && entity.color != null) {
      if (typeof entity.color === 'string') color = entity.color;
      else if (typeof entity.color === 'number') color = '#' + entity.color.toString(16).padStart(6, '0').toUpperCase();
    }
    if (!color) color = '#000000';
    var upper = color.toUpperCase();
    if (upper === '#FFFFFF' || upper === '#FFF') color = '#000000';
    return color;
  }

  /**
   * 배경 모드(위성지도/하이브리드/다크 테마)에 맞춰 도면선 색상을 자동 보정하여 반환
   */
  function resolveStrokeColor(rawStrokeColor, isDarkOrSatellite) {
    var col = rawStrokeColor || '#000000';
    if (!isDarkOrSatellite) return col;
    var u = String(col).toUpperCase();
    if (u === '#000000' || u === '#000' || u === '#333333' || u === '#414141') {
      return '#F8FAFC'; // 위성지도/어두운 배경 위에서는 선명한 밝은 흰색으로 표시
    }
    if (u === '#0000FF' || u === '#0000BD' || u === '#000081') {
      return '#38BDF8'; // 진파랑 선은 위성지도에서 잘 보이는 밝은 하늘색으로 보정
    }
    return col;
  }

  function getEntityExtrusion(entity) {
    if (!entity) return null;
    if (entity.extrusionDirection && typeof entity.extrusionDirection.x === 'number') {
      return entity.extrusionDirection;
    }
    if (typeof entity.extrusionDirectionX === 'number' || typeof entity.extrusionDirectionY === 'number' || typeof entity.extrusionDirectionZ === 'number') {
      return {
        x: entity.extrusionDirectionX || 0,
        y: entity.extrusionDirectionY || 0,
        z: entity.extrusionDirectionZ != null ? entity.extrusionDirectionZ : 1
      };
    }
    return null;
  }

  /**
   * 오토캐드 공식 Arbitrary Axis Algorithm (임의 축 알고리즘)
   * nz < 0 (대칭 반전된 2D 객체: nx=0, ny=0, nz=-1)도 정확히 WCS(x 부호 반전)로 복원!
   */
  function ocsToWcs(xOcs, yOcs, elevation, ext) {
    if (!ext) return { x: xOcs, y: yOcs };
    var nx = ext.x != null ? ext.x : 0;
    var ny = ext.y != null ? ext.y : 0;
    var nz = ext.z != null ? ext.z : 1;

    if (Math.abs(nx) < 1e-6 && Math.abs(ny) < 1e-6) {
      return { x: nz < 0 ? -xOcs : xOcs, y: yOcs };
    }

    var elev = elevation || 0;
    var ax, ay, az;
    if (Math.abs(nx) < 1.0 / 64.0 && Math.abs(ny) < 1.0 / 64.0) {
      ax = nz; ay = 0.0; az = -nx;
    } else {
      ax = -ny; ay = nx; az = 0.0;
    }
    var lenA = Math.sqrt(ax * ax + ay * ay + az * az);
    if (lenA === 0) return { x: xOcs, y: yOcs };
    var xx = ax / lenA, xy = ay / lenA, xz = az / lenA;

    var yx = ny * xz - nz * xy;
    var yy = nz * xx - nx * xz;
    var yz = nx * xy - ny * xx;

    var lenN = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (lenN === 0) lenN = 1;
    var zx = nx / lenN, zy = ny / lenN, zz = nz / lenN;

    var wx = xOcs * xx + yOcs * yx + elev * zx;
    var wy = xOcs * xy + yOcs * yy + elev * zy;
    return { x: wx, y: wy };
  }

  /**
   * DXF LWPOLYLINE / POLYLINE 두 꼭짓점 사이의 곡률(bulge = tan(theta/4))을 원호 점열로 보간
   * p1은 이미 배열에 들어 있다고 가정하고 중간 보간점과 끝점 p2를 push합니다.
   */
  function appendBulgeArcPoints(outPts, p1, p2, bulge) {
    if (!bulge || Math.abs(bulge) < 1e-6) {
      outPts.push({ x: p2.x, y: p2.y });
      return;
    }
    var dx = p2.x - p1.x;
    var dy = p2.y - p1.y;
    var chord = Math.hypot(dx, dy);
    if (chord < 1e-7) {
      outPts.push({ x: p2.x, y: p2.y });
      return;
    }

    var theta = 4.0 * Math.atan(bulge); // 부호 포함 중심각(라디안): +면 반시계(CCW), -면 시계(CW)
    var absTheta = Math.abs(theta);
    var sinHalf = Math.sin(absTheta / 2.0);
    if (sinHalf < 1e-7) {
      outPts.push({ x: p2.x, y: p2.y });
      return;
    }

    var radius = chord / (2.0 * sinHalf);
    // 현 중점에서 원 중심까지의 수직 이동량: (chord / 2) * cot(theta / 2) = chord * (1 - b^2) / (4 * b)
    var offsetFactor = (1.0 - bulge * bulge) / (4.0 * bulge);
    var mx = (p1.x + p2.x) * 0.5;
    var my = (p1.y + p2.y) * 0.5;
    var cx = mx - dy * offsetFactor;
    var cy = my + dx * offsetFactor;

    var startAng = Math.atan2(p1.y - cy, p1.x - cx);
    // 원호 각도와 반지름 크기에 맞춰 분할 개수 결정 (최소 4, 최대 36)
    var segs = Math.max(4, Math.min(36, Math.ceil(absTheta / (Math.PI / 16))));

    for (var s = 1; s < segs; s++) {
      var ang = startAng + (s / segs) * theta;
      outPts.push({
        x: cx + radius * Math.cos(ang),
        y: cy + radius * Math.sin(ang)
      });
    }
    outPts.push({ x: p2.x, y: p2.y });
  }

  /**
   * 폴리선 엔티티의 꼭짓점 배열(bulge 및 OCS 포함)을 WCS 2D 점 배열로 정밀 전개
   * (렌더링 및 모바일 롱프레스 감지·PC 자석 스냅에서 공동 활용)
   */
  function expandPolylineWcsPoints(entity) {
    var verts = entity && entity.vertices;
    if (!verts || verts.length < 2) return [];

    var isLw = String(entity.type || '').toUpperCase() === 'LWPOLYLINE';
    var ext = isLw ? getEntityExtrusion(entity) : null;
    var elev = isLw ? (entity.elevation || 0) : 0;

    // OCS 상에서 먼저 원호(bulge)를 보간한 뒤 WCS로 투영해야 3D/반전 폴리선도 왜곡이 없음
    var ocsPts = [];
    ocsPts.push({ x: verts[0].x, y: verts[0].y });

    for (var i = 0; i < verts.length - 1; i++) {
      var cur = verts[i];
      var nxt = verts[i + 1];
      if (!cur || !nxt || typeof cur.x !== 'number' || typeof nxt.x !== 'number') continue;
      appendBulgeArcPoints(ocsPts, cur, nxt, cur.bulge || 0);
    }

    var isClosed = !!(entity.closed || entity.shape);
    var firstV = verts[0];
    var lastV = verts[verts.length - 1];
    if (isClosed && firstV && lastV) {
      var distEnds = Math.hypot(firstV.x - lastV.x, firstV.y - lastV.y);
      if (distEnds > 1e-6 || (lastV.bulge && Math.abs(lastV.bulge) > 1e-6)) {
        appendBulgeArcPoints(ocsPts, lastV, firstV, lastV.bulge || 0);
      }
    }

    if (!ext) return ocsPts;

    var wcsPts = new Array(ocsPts.length);
    for (var k = 0; k < ocsPts.length; k++) {
      wcsPts[k] = ocsToWcs(ocsPts[k].x, ocsPts[k].y, elev, ext);
    }
    return wcsPts;
  }

  function isThickLine(entity) {
    var cw = entity.constantWidth;
    var lw = entity.lineweight;
    if (typeof cw === 'number' && cw > 0) return true;
    if (typeof lw === 'number' && lw > 0) return true;
    return false;
  }

  function pt(x, y) {
    return dxfToLngLat(x, y);
  }

  function dxfToGeoJSON(dxfData) {
    if (!dxfData || !dxfData.entities || !Array.isArray(dxfData.entities)) {
      return { type: 'FeatureCollection', features: [] };
    }

    var features = [];
    var entities = dxfData.entities;

    for (var i = 0; i < entities.length; i++) {
      var entity = entities[i];
      try {
        if (String(entity.type || '').toUpperCase() === 'INSERT') {
          var expanded = insertToFeatures(entity, dxfData);
          for (var j = 0; j < expanded.length; j++) {
            if (expanded[j] && expanded[j].geometry && expanded[j].geometry.coordinates) {
              expanded[j].id = 'insert_' + i + '_' + j;
              features.push(expanded[j]);
            }
          }
        } else {
          var feature = entityToFeature(entity, dxfData);
          if (feature && feature.geometry && feature.geometry.coordinates) {
            feature.id = i;
            features.push(feature);
          }
        }
      } catch (entErr) {
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('엔티티 변환 건너뜀 (인덱스 ' + i + '):', entErr);
        }
      }
    }

    return {
      type: 'FeatureCollection',
      features: features
    };
  }

  function entityToFeature(entity, dxfData) {
    if (!entity || !entity.type) return null;
    var strokeColor = getEntityColor(entity, dxfData);
    var thick = isThickLine(entity);
    var t = String(entity.type).toUpperCase();

    switch (t) {
      case 'LINE':
        return lineToFeature(entity, strokeColor, thick);
      case 'LWPOLYLINE':
      case 'POLYLINE':
        return polylineToFeature(entity, strokeColor, thick);
      case 'CIRCLE':
        return circleToFeature(entity, strokeColor, thick);
      case 'ARC':
        return arcToFeature(entity, strokeColor, thick);
      case 'POINT':
        return pointToFeature(entity, strokeColor);
      case 'TEXT':
      case 'MTEXT':
      case 'INSERT':
        return positionToFeature(entity, strokeColor);
      case 'SPLINE':
        return splineToFeature(entity, strokeColor, thick);
      default:
        return null;
    }
  }

  function lineToFeature(entity, strokeColor, thick) {
    var sp = entity.startPoint || (entity.vertices && entity.vertices[0]);
    var ep = entity.endPoint || (entity.vertices && entity.vertices[1]);
    if (!sp || !ep || typeof sp.x !== 'number' || typeof ep.x !== 'number') return null;
    var c1 = pt(sp.x, sp.y);
    var c2 = pt(ep.x, ep.y);
    if (!c1 || !c2) return null;
    return {
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [c1, c2] },
      properties: { layer: entity.layer || '', strokeColor: strokeColor, thick: !!thick }
    };
  }

  function polylineToFeature(entity, strokeColor, thick) {
    var wcsPts = expandPolylineWcsPoints(entity);
    if (!wcsPts || wcsPts.length < 2) return null;

    var coords = [];
    for (var i = 0; i < wcsPts.length; i++) {
      var ll = pt(wcsPts[i].x, wcsPts[i].y);
      if (ll) coords.push(ll);
    }
    if (coords.length < 2) return null;

    var first = coords[0];
    var last = coords[coords.length - 1];
    var closed = !!(entity.closed || entity.shape || (first[0] === last[0] && first[1] === last[1]));

    if (closed && coords.length >= 4) {
      if (first[0] !== last[0] || first[1] !== last[1]) {
        coords.push(first);
      }
      return {
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [coords] },
        properties: { layer: entity.layer || '', strokeColor: strokeColor, fillColor: strokeColor, thick: !!thick }
      };
    }
    return {
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: { layer: entity.layer || '', strokeColor: strokeColor, thick: !!thick }
    };
  }

  function circleToFeature(entity, strokeColor, thick) {
    var cx = entity.center && entity.center.x;
    var cy = entity.center && entity.center.y;
    var r = entity.radius;
    if (typeof cx !== 'number' || typeof cy !== 'number' || typeof r !== 'number' || r <= 0) return null;
    var ext = getEntityExtrusion(entity);
    var cz = (entity.center && typeof entity.center.z === 'number') ? entity.center.z : 0;
    var segments = 24;
    var coords = [];
    for (var i = 0; i <= segments; i++) {
      var angle = (i / segments) * 2 * Math.PI;
      var px = cx + r * Math.cos(angle);
      var py = cy + r * Math.sin(angle);
      if (ext) {
        var w = ocsToWcs(px, py, cz, ext);
        px = w.x; py = w.y;
      }
      var ll = pt(px, py);
      if (ll) coords.push(ll);
    }
    if (coords.length < 4) return null;
    return {
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [coords] },
      properties: { layer: entity.layer || '', strokeColor: strokeColor, fillColor: strokeColor, thick: !!thick }
    };
  }

  function arcToFeature(entity, strokeColor, thick) {
    var cx = entity.center && entity.center.x;
    var cy = entity.center && entity.center.y;
    var r = entity.radius;
    var startAngle = entity.startAngle != null ? entity.startAngle : 0;
    var endAngle = entity.endAngle != null ? entity.endAngle : 2 * Math.PI;
    if (typeof cx !== 'number' || typeof cy !== 'number' || typeof r !== 'number' || r <= 0) return null;
    var ext = getEntityExtrusion(entity);
    var cz = (entity.center && typeof entity.center.z === 'number') ? entity.center.z : 0;

    var da = endAngle - startAngle;
    while (da <= 0) da += 2 * Math.PI;
    var segments = Math.max(6, Math.min(48, Math.ceil(da / (Math.PI / 16))));

    var coords = [];
    for (var i = 0; i <= segments; i++) {
      var t = i / segments;
      var angle = startAngle + t * da;
      var px = cx + r * Math.cos(angle);
      var py = cy + r * Math.sin(angle);
      if (ext) {
        var w = ocsToWcs(px, py, cz, ext);
        px = w.x; py = w.y;
      }
      var ll = pt(px, py);
      if (ll) coords.push(ll);
    }
    if (coords.length < 2) return null;
    return {
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: { layer: entity.layer || '', strokeColor: strokeColor, thick: !!thick }
    };
  }

  function pointToFeature(entity, strokeColor) {
    var pos = entity.startPoint || entity.position || entity.insertionPoint || entity.insert;
    if (!pos) return null;
    var ll = pt(pos.x, pos.y);
    if (!ll) return null;
    return {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: ll },
      properties: { layer: entity.layer || '', strokeColor: strokeColor }
    };
  }

  function getTextPosition(entity) {
    var t = String(entity.type || '').toUpperCase();
    if (t === 'TEXT') {
      var hasAlign = (entity.halign && entity.halign !== 0) || (entity.valign && entity.valign !== 0);
      if (hasAlign && entity.endPoint && typeof entity.endPoint.x === 'number' && typeof entity.endPoint.y === 'number') {
        return entity.endPoint;
      }
    }
    return entity.startPoint || entity.position || entity.insertionPoint || entity.insert;
  }

  function positionToFeature(entity, strokeColor) {
    var pos = getTextPosition(entity);
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return null;
    var ll = pt(pos.x, pos.y);
    if (!ll) return null;
    var textContent = '';
    if (entity.text != null && String(entity.text).trim() !== '') textContent = String(entity.text).trim();
    else if (entity.value != null && String(entity.value).trim() !== '') textContent = String(entity.value).trim();
    else if (entity.string != null && String(entity.string).trim() !== '') textContent = String(entity.string).trim();
    return {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: ll },
      properties: { layer: entity.layer || '', text: textContent, strokeColor: strokeColor }
    };
  }

  function splineToFeature(entity, strokeColor, thick) {
    var cps = entity.fitPoints && entity.fitPoints.length >= 2 ? entity.fitPoints : entity.controlPoints;
    if (!cps || cps.length < 2) return null;
    var coords = [];
    for (var k = 0; k < cps.length; k++) {
      var ll = pt(cps[k].x, cps[k].y);
      if (ll) coords.push(ll);
    }
    if (coords.length < 2) return null;
    return {
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: { layer: entity.layer || '', strokeColor: strokeColor, thick: !!thick }
    };
  }

  /** 블록 내부 엔티티를 변환된 좌표로 GeoJSON Feature로 생성 (OCS 반전 및 bulge 곡선 지원) */
  function blockEntityToFeature(blockEntity, tf, dxfData, parentInsert) {
    if (!blockEntity || !blockEntity.type) return null;
    // 블록 내부 엔티티가 ByBlock(0) 또는 미지정 레이어('0')일 경우 부모 INSERT 속성 상속 지원
    var effectiveEntity = blockEntity;
    if (parentInsert && (blockEntity.colorIndex === 0 || (blockEntity.layer === '0' && (blockEntity.colorIndex === 256 || blockEntity.colorIndex === undefined)))) {
      effectiveEntity = {
        layer: blockEntity.layer === '0' ? (parentInsert.layer || '0') : blockEntity.layer,
        colorIndex: blockEntity.colorIndex === 0 ? parentInsert.colorIndex : blockEntity.colorIndex,
        color: blockEntity.color != null ? blockEntity.color : parentInsert.color
      };
    }
    var strokeColor = getEntityColor(effectiveEntity, dxfData);
    var thick = isThickLine(blockEntity);
    var outLayer = (blockEntity.layer === '0' && parentInsert && parentInsert.layer) ? parentInsert.layer : (blockEntity.layer || '');
    var c1, c2, coords, closed;
    var bt = String(blockEntity.type).toUpperCase();
    var ext = getEntityExtrusion(blockEntity);

    switch (bt) {
      case 'LINE':
        var sp = blockEntity.startPoint || (blockEntity.vertices && blockEntity.vertices[0]);
        var ep = blockEntity.endPoint || (blockEntity.vertices && blockEntity.vertices[1]);
        if (!sp || !ep || typeof sp.x !== 'number' || typeof ep.x !== 'number') return null;
        c1 = tf(sp.x, sp.y);
        c2 = tf(ep.x, ep.y);
        if (!c1 || !c2) return null;
        return { type: 'Feature', geometry: { type: 'LineString', coordinates: [c1, c2] }, properties: { layer: outLayer, strokeColor: strokeColor, thick: thick } };

      case 'LWPOLYLINE':
      case 'POLYLINE':
        var bPts = expandPolylineWcsPoints(blockEntity);
        if (!bPts || bPts.length < 2) return null;
        coords = [];
        for (var v = 0; v < bPts.length; v++) {
          var ll = tf(bPts[v].x, bPts[v].y);
          if (ll) coords.push(ll);
        }
        if (coords.length < 2) return null;
        closed = !!(blockEntity.closed || blockEntity.shape);
        if (closed && coords.length >= 4) {
          if (coords[0][0] !== coords[coords.length - 1][0] || coords[0][1] !== coords[coords.length - 1][1]) {
            coords.push(coords[0]);
          }
          return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [coords] }, properties: { layer: outLayer, strokeColor: strokeColor, fillColor: strokeColor, thick: thick } };
        }
        return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { layer: outLayer, strokeColor: strokeColor, thick: thick } };

      case 'CIRCLE':
        var cx = blockEntity.center && blockEntity.center.x;
        var cy = blockEntity.center && blockEntity.center.y;
        var r = blockEntity.radius;
        if (typeof cx !== 'number' || typeof cy !== 'number' || typeof r !== 'number' || r <= 0) return null;
        var cz = (blockEntity.center && typeof blockEntity.center.z === 'number') ? blockEntity.center.z : 0;
        coords = [];
        for (var i = 0; i <= 20; i++) {
          var a = (i / 20) * 2 * Math.PI;
          var px = cx + r * Math.cos(a);
          var py = cy + r * Math.sin(a);
          if (ext) {
            var wc = ocsToWcs(px, py, cz, ext);
            px = wc.x; py = wc.y;
          }
          var llc = tf(px, py);
          if (llc) coords.push(llc);
        }
        if (coords.length < 4) return null;
        return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [coords] }, properties: { layer: outLayer, strokeColor: strokeColor, fillColor: strokeColor, thick: thick } };

      case 'ARC':
        var acx = blockEntity.center && blockEntity.center.x;
        var acy = blockEntity.center && blockEntity.center.y;
        var ar = blockEntity.radius;
        var startAngle = blockEntity.startAngle != null ? blockEntity.startAngle : 0;
        var endAngle = blockEntity.endAngle != null ? blockEntity.endAngle : 2 * Math.PI;
        if (typeof acx !== 'number' || typeof acy !== 'number' || typeof ar !== 'number' || ar <= 0) return null;
        var acz = (blockEntity.center && typeof blockEntity.center.z === 'number') ? blockEntity.center.z : 0;

        var da = endAngle - startAngle;
        while (da <= 0) da += 2 * Math.PI;
        var segs = Math.max(6, Math.min(36, Math.ceil(da / (Math.PI / 16))));

        coords = [];
        for (var j = 0; j <= segs; j++) {
          var t = j / segs;
          var ang = startAngle + t * da;
          var apx = acx + ar * Math.cos(ang);
          var apy = acy + ar * Math.sin(ang);
          if (ext) {
            var aw = ocsToWcs(apx, apy, acz, ext);
            apx = aw.x; apy = aw.y;
          }
          var lla = tf(apx, apy);
          if (lla) coords.push(lla);
        }
        if (coords.length < 2) return null;
        return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { layer: outLayer, strokeColor: strokeColor, thick: thick } };

      case 'SPLINE':
        var scps = blockEntity.fitPoints && blockEntity.fitPoints.length >= 2 ? blockEntity.fitPoints : blockEntity.controlPoints;
        if (!scps || scps.length < 2) return null;
        coords = [];
        for (var k = 0; k < scps.length; k++) {
          var lls = tf(scps[k].x, scps[k].y);
          if (lls) coords.push(lls);
        }
        if (coords.length < 2) return null;
        return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { layer: outLayer, strokeColor: strokeColor, thick: thick } };

      case 'POINT':
        var bpPoint = blockEntity.startPoint || blockEntity.position || blockEntity.insertionPoint || blockEntity.insert;
        if (!bpPoint || typeof bpPoint.x !== 'number' || typeof bpPoint.y !== 'number') return null;
        c1 = tf(bpPoint.x, bpPoint.y);
        if (!c1) return null;
        return { type: 'Feature', geometry: { type: 'Point', coordinates: c1 }, properties: { layer: outLayer, strokeColor: strokeColor } };

      case 'TEXT':
      case 'MTEXT': {
        var bp = getTextPosition(blockEntity);
        if (!bp || typeof bp.x !== 'number' || typeof bp.y !== 'number') return null;
        c1 = tf(bp.x, bp.y);
        if (!c1) return null;
        var bText = '';
        if (blockEntity.text != null && String(blockEntity.text).trim() !== '') bText = String(blockEntity.text).trim();
        else if (blockEntity.value != null && String(blockEntity.value).trim() !== '') bText = String(blockEntity.value).trim();
        else if (blockEntity.string != null && String(blockEntity.string).trim() !== '') bText = String(blockEntity.string).trim();
        return { type: 'Feature', geometry: { type: 'Point', coordinates: c1 }, properties: { layer: outLayer, text: bText, strokeColor: strokeColor } };
      }
      default:
        return null;
    }
  }

  function insertToFeatures(entity, dxfData, parentTf, depth) {
    if (!parentTf) parentTf = pt;
    var curDepth = depth || 0;
    if (curDepth > 8) return []; // 순환 블록 참조 무한루프 방지

    var entityPos = entity.position || entity.insertionPoint || entity.insert || { x: 0, y: 0 };
    var insExt = getEntityExtrusion(entity);
    if (insExt) {
      var insWcs = ocsToWcs(entityPos.x, entityPos.y, entityPos.z || 0, insExt);
      entityPos = { x: insWcs.x, y: insWcs.y };
    }

    if (typeof entityPos.x !== 'number' || typeof entityPos.y !== 'number' || !entity.name) {
      var bp1 = parentTf(entityPos.x, entityPos.y);
      if (!bp1) return [];
      var sc1 = getEntityColor(entity, dxfData);
      var text1 = entity.text || entity.value || entity.string || '';
      return [{ type: 'Feature', geometry: { type: 'Point', coordinates: bp1 }, properties: { layer: entity.layer || '', text: String(text1).trim(), strokeColor: sc1 } }];
    }

    var block = dxfData && dxfData.blocks && dxfData.blocks[entity.name];
    if (!block || !block.entities || block.entities.length === 0) {
      var bp2 = parentTf(entityPos.x, entityPos.y);
      if (!bp2) return [];
      var sc2 = getEntityColor(entity, dxfData);
      var text2 = entity.text || entity.value || entity.string || '';
      return [{ type: 'Feature', geometry: { type: 'Point', coordinates: bp2 }, properties: { layer: entity.layer || '', text: String(text2).trim(), strokeColor: sc2, blockName: entity.name } }];
    }

    var insertPos = entityPos;
    var blockBase = (block.position != null) ? { x: block.position.x || 0, y: block.position.y || 0 } : { x: 0, y: 0 };
    var xScale = entity.xScale != null ? entity.xScale : 1;
    var yScale = entity.yScale != null ? entity.yScale : 1;
    if (insExt && insExt.z < 0) {
      xScale = -xScale;
    }

    var rotationDeg = entity.rotation != null ? entity.rotation : 0;
    var rotationRad = rotationDeg * Math.PI / 180;
    var cosR = Math.cos(rotationRad);
    var sinR = Math.sin(rotationRad);

    var compositeTf = function (bx, by) {
      var dx = (bx - blockBase.x) * xScale;
      var dy = (by - blockBase.y) * yScale;
      var rx = dx * cosR - dy * sinR;
      var ry = dx * sinR + dy * cosR;
      var wx = rx + insertPos.x;
      var wy = ry + insertPos.y;
      return parentTf(wx, wy);
    };

    var features = [];
    for (var e = 0; e < block.entities.length; e++) {
      var child = block.entities[e];
      var bt = String(child.type).toUpperCase();
      if (bt === 'INSERT') {
        var childFeatures = insertToFeatures(child, dxfData, compositeTf, curDepth + 1);
        for (var c = 0; c < childFeatures.length; c++) {
          if (childFeatures[c].properties) {
            childFeatures[c].properties.blockName = childFeatures[c].properties.blockName || entity.name;
            childFeatures[c].properties.blockInsertX = childFeatures[c].properties.blockInsertX != null ? childFeatures[c].properties.blockInsertX : insertPos.x;
            childFeatures[c].properties.blockInsertY = childFeatures[c].properties.blockInsertY != null ? childFeatures[c].properties.blockInsertY : insertPos.y;
          }
          features.push(childFeatures[c]);
        }
      } else {
        var f = blockEntityToFeature(child, compositeTf, dxfData, entity);
        if (f) {
          if (!f.properties) f.properties = {};
          f.properties.blockName = entity.name;
          f.properties.blockInsertX = insertPos.x;
          f.properties.blockInsertY = insertPos.y;
          features.push(f);
        }
      }
    }
    return features;
  }

  function setCrs(newCrs) {
    dxfCrs = newCrs || null;
    proj4Defined = false;
    if (dxfCrs && typeof proj4 !== 'undefined') ensureProj4Defs();
  }

  function getCrs() {
    return dxfCrs;
  }

  global.DxfToGeoJSON = {
    dxfToLngLat: dxfToLngLat,
    lngLatToDxf: lngLatToDxf,
    dxfToGeoJSON: dxfToGeoJSON,
    expandPolylineWcsPoints: expandPolylineWcsPoints,
    resolveStrokeColor: resolveStrokeColor,
    setCrs: setCrs,
    getCrs: getCrs
  };
})(typeof window !== 'undefined' ? window : this);
