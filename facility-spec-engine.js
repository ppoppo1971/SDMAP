/**
 * facility-spec-engine.js (V02 신규 공통 코어)
 * 모바일 현장조사 앱(index.html/app.js) 및 사무실 PC 편집기(map-editor.html/map-editor_v3.js) 공용
 * 「엑셀 100% 범용 시설물 제원 조립·해석 & 브라우저 즉시 엑셀(.xlsx) 파서」 단일 엔진
 *
 * 핵심 원칙:
 * 1. 특정 시설물 이름(if fType === '가로등' 등) 하드코딩을 제거하고,
 *    오직 FACILITY_CONFIG(엑셀 시트 정의)의 fields 순서·옵션·속성만으로 직렬화/역직렬화 수행
 * 2. 중간 항목 생략('입력생략'/빈칸) 시에도 앵커 매칭으로 각 필드의 고유 열(f_1 ~ f_N) 위치를 100% 정확히 복원하여
 *    PC 검수 표(Grid)의 열 밀림 현상을 원천 차단
 * 3. 과거 현장(평택 등)에서 옛날 필드명(type1, spec, direction 등)이나 구형 순서로 저장된 JSON도
 *    필드 라벨·값 패턴 기반으로 자동 마이그레이션하여 100% 하위 호환 보장
 * 4. 파이썬 미설치 환경에서도 모바일/PC 브라우저에서 직접 .xlsx 파일을 0.1초 만에 파싱(테마 파란색 완벽 인식)
 */
(function (global) {
  'use strict';

  var OMITTED_TOKENS = {
    '': true,
    '--': true,
    '입력생략': true,
    '옵션생략': true,
    '삭제': true,
    '제외': true,
    '미표기': true,
    '없음': true,
    '선택': true,
    '직접입력': true
  };

  // 과거 축약 접두어 호환 사전 (엑셀에 없는 옛날 접두어로 저장된 구형 데이터 복원 보조용)
  var LEGACY_PREFIX_ALIASES = {
    '도경': '도로경계석',
    '경계석': '도로경계석',
    '보경': '보도경계석',
    '보조': '보조표지',
    '사설': '사설표지',
    '지시': '지시표지',
    '규제': '규제표지',
    '주의': '주의표지',
    '기타': '기타표지',
    '방음': '소음방지책',
    '중분': '중앙분리대',
    '볼': '볼라드',
    '과방': '과속방지턱',
    '차진': '차량진입',
    '턱': '턱낮춤',
    '반사경': '도로반사경',
    '승강(버스)': '버스정류장',
    '충읍': '차량충격흡수시설',
    '가펜': '가드펜스',
    '가일': '가드레일',
    '미방': '미끄럼방지',
    '자도': '자전거도로',
    '장편': '장애인편의시설',
    '가점': '가로등제어기',
    '신제': '신호등제어기',
    '자보': '자전거보관대'
  };

  function isOmittedValue(val) {
    if (val === undefined || val === null) return true;
    var s = String(val).trim();
    return !!OMITTED_TOKENS[s];
  }

  function cleanValue(val) {
    if (isOmittedValue(val)) return '';
    return String(val).trim();
  }

  function isSubSkippedField(field) {
    if (!field) return false;
    return !!(field.isSupport || field.isPhoto || /지주|사진/.test(field.label || ''));
  }

  function getActiveFields(config, isSub) {
    if (!config || !Array.isArray(config.fields)) return [];
    if (!isSub) return config.fields.slice();
    return config.fields.filter(function (f) {
      return !isSubSkippedField(f);
    });
  }

  function isPureNumber(s) {
    if (!s) return false;
    return /^\/?\d+(\.\d+)?(~?\d*(\.\d+)?)?$/.test(String(s).trim());
  }

  function isDimensionLike(s) {
    if (!s) return false;
    var str = String(s).trim();
    return /%%C|삼각|오각|팔각|역삼각|\*/i.test(str);
  }

  function isSupportLike(s) {
    if (!s) return false;
    return /^(단주|복주|측주|편지|현수|부착|전주|강관|강판|가로등주|L형|F형)$/.test(String(s).trim());
  }

  /**
   * 구형 필드 키(direction, type1, spec, width, height 등) 및 과거 순서 변경 데이터를
   * 현재 엑셀 config.fields(f_1, f_2...) 규격에 맞춰 범용 자동 정규화
   */
  function normalizeValues(fType, rawVals, configMap) {
    var cfgMap = configMap || global.FACILITY_CONFIG || {};
    var config = cfgMap[fType];
    if (!rawVals || typeof rawVals !== 'object') return {};

    var vals = {};
    var hasLegacyKeys = false;
    var legacyKeysMap = {
      type1: ['종류', '분류', '형식'],
      type2: ['재질', '형태'],
      type3: ['높이', '암길이'],
      lightSource: ['광원'],
      support: ['지주', '지주형식'],
      direction: ['종류', '방향'],
      content: ['내용'],
      spec: ['제원', '규격', '구경'],
      width: ['폭', '가로'],
      height: ['높이', '세로'],
      length: ['연장', '시설길이', '길이'],
      material: ['재질'],
      wing: ['날개벽'],
      sump: ['집수정'],
      traffic: ['차선']
    };

    for (var k in rawVals) {
      if (!Object.prototype.hasOwnProperty.call(rawVals, k)) continue;
      vals[k] = cleanValue(rawVals[k]);
      if (legacyKeysMap[k] !== undefined && vals[k] !== '') {
        hasLegacyKeys = true;
      }
    }

    if (!config || !Array.isArray(config.fields)) return vals;

    // 1) 구형 영문 키 -> 현재 엑셀 f_1..f_N 자동 이관
    if (hasLegacyKeys) {
      for (var lk in legacyKeysMap) {
        if (!vals[lk]) continue;
        var targetLabels = legacyKeysMap[lk];
        for (var fi = 0; fi < config.fields.length; fi++) {
          var cf = config.fields[fi];
          if (!vals[cf.id] && targetLabels.some(function (lb) { return (cf.label || '').indexOf(lb) !== -1; })) {
            vals[cf.id] = vals[lk];
            break;
          }
        }
      }
    }

    // 2) 필드 라벨 의미 기반 순서 교정 (과거 엑셀 열 순서가 달랐던 데이터 호환: 지주 <-> 높이 <-> 제원)
    var supportField = null;
    var heightField = null;
    var specField = null;
    config.fields.forEach(function (f) {
      var lb = f.label || '';
      if (!supportField && (f.isSupport || lb.indexOf('지주') !== -1)) supportField = f;
      else if (!heightField && lb === '높이') heightField = f;
      else if (!specField && (lb === '제원' || lb === '규격')) specField = f;
    });

    if (supportField && heightField) {
      var vSupp = vals[supportField.id] || '';
      var vHeight = vals[heightField.id] || '';
      // 지주 칸에 순수 숫자가 들어 있고 높이 칸에 지주 단어가 들어 있으면 자동 맞교환
      if (isPureNumber(vSupp) && isSupportLike(vHeight)) {
        vals[supportField.id] = vHeight;
        vals[heightField.id] = vSupp;
      }
    }
    if (heightField && specField) {
      var curH = vals[heightField.id] || '';
      var curS = vals[specField.id] || '';
      // 높이 칸에 곱하기/파이 치수(%%C600, 1.0*1.0)가 있고 제원 칸에 순수 높이 숫자(2.5)가 있으면 자동 맞교환
      if (isDimensionLike(curH) && isPureNumber(curS) && !isDimensionLike(curS)) {
        vals[heightField.id] = curS;
        vals[specField.id] = curH;
      }
    }

    // 엑셀 정의된 모든 f_1..f_N 키가 객체에 존재하도록 보장
    config.fields.forEach(function (f) {
      if (vals[f.id] === undefined) vals[f.id] = '';
      // 옵션이 '/1.7' 처럼 슬래시 포함인데 값에 슬래시가 빠진 경우 옵션 표기와 일치화
      if (vals[f.id] && Array.isArray(f.options)) {
        var slashVariant = '/' + vals[f.id].replace(/^\/+/, '');
        if (f.options.indexOf(vals[f.id]) === -1 && f.options.indexOf(slashVariant) !== -1) {
          vals[f.id] = slashVariant;
        }
      }
    });

    return vals;
  }

  /**
   * 엑셀 설정(config) 기반 100% 범용 제원 문자열 조립기
   * @param {string} fType 시설물 종류명
   * @param {Object} rawValues { f_1: '...', f_2: '...' }
   * @param {Object} opts { config, isSub, configMap }
   * @returns {string} 예: "가등/원형/철재/가오스형/LED/10.0/1.7/사진"
   */
  function serialize(fType, rawValues, opts) {
    opts = opts || {};
    var cfgMap = opts.configMap || global.FACILITY_CONFIG || {};
    var config = opts.config || cfgMap[fType] || { title: fType, prefix: fType, fields: [] };
    var isSub = !!opts.isSub;
    var values = rawValues || {};

    var prefixWord = (config.prefix !== undefined && config.prefix !== '') ? String(config.prefix).trim() : String(fType || '').trim();
    if (isSub && prefixWord && prefixWord.charAt(0) !== '+') {
      prefixWord = '+' + prefixWord;
    }

    var tokens = [];
    if (prefixWord) {
      tokens.push(prefixWord);
    }

    // [V05] 전력주·통신주에 붙는 첫 번째 부시설물: 끝에 '/사진'을 한 번 붙임
    var appendPhotoSuffix = function (str) {
      if (!opts.photoSuffix) return str;
      var parts = str.split('/');
      if (parts[parts.length - 1] === '사진') return str;
      return str + '/사진';
    };

    if (!config.fields || config.fields.length === 0) {
      return appendPhotoSuffix(tokens.join('/'));
    }

    for (var i = 0; i < config.fields.length; i++) {
      var f = config.fields[i];
      if (!f || f.id === 'name') continue;
      if (isSub && isSubSkippedField(f)) continue;

      var val = cleanValue(values[f.id]);
      if (!val) continue;

      // 선행 슬래시('/1.7') 중복('//1.7') 자동 제거 (필드명 하드코딩 불필요)
      val = val.replace(/^\/+/, '');
      if (!val) continue;

      // 엑셀에서 '*높이' 처럼 이전 항목과 곱하기(*)로 결합하도록 지정된 경우
      if (f.joinWithPrev === '*' && tokens.length > (prefixWord ? 1 : 0)) {
        tokens[tokens.length - 1] = tokens[tokens.length - 1] + '*' + val;
      } else {
        tokens.push(val);
      }
    }

    return appendPhotoSuffix(tokens.join('/'));
  }

  // [V05] 캐드에 본체 문자열을 전개하지 않는 기둥(부시설물만 전개)
  var POLE_TYPES = { '전력주': true, '통신주': true };
  var POLE_LAYER_ALIASES = {
    '전력주': ['전력주', '한전주', '전주', '배전주'],
    '통신주': ['통신주', '통신전주', '체신주']
  };
  function isPoleType(fType) {
    return !!POLE_TYPES[String(fType || '').trim()];
  }
  function matchPoleLayer(name, layer) {
    var l = String(layer || '').trim();
    var cleanL = l.replace(/_T$/i, '').trim().toLowerCase();
    var rawL = l.toLowerCase();
    var n = String(name || '').trim().toLowerCase();
    var poleKeys = ['전력주', '통신주'];
    for (var i = 0; i < poleKeys.length; i++) {
      var pKey = poleKeys[i];
      var aliases = POLE_LAYER_ALIASES[pKey];
      for (var j = 0; j < aliases.length; j++) {
        var al = aliases[j].toLowerCase();
        if ((cleanL && cleanL === al) || (rawL && rawL === al) || (n && n === al)) {
          return pKey;
        }
      }
    }
    return null;
  }

  /**
   * [V05] 사용자가 불러온 엑셀 설정만 정직하게 검증·정리 (기본 템플릿 병합·강제 주입 없음)
   */
  function sanitizeCustomConfig(custom) {
    if (!custom || typeof custom !== 'object') return null;
    var keys = Object.keys(custom);
    if (keys.length === 0) return null;

    var result = {};
    keys.forEach(function (k) {
      var c = custom[k];
      var validFields = c && typeof c === 'object' && Array.isArray(c.fields) &&
        c.fields.every(function (f) { return f && typeof f === 'object' && f.id && f.label !== undefined; });
      if (!validFields) {
        return;
      }
      var copy = {};
      for (var p in c) { if (Object.prototype.hasOwnProperty.call(c, p)) copy[p] = c[p]; }
      if (!copy.title) copy.title = k;
      result[k] = copy;
    });

    return Object.keys(result).length > 0 ? result : null;
  }

  /**
   * 접두어·토큰·레이어명을 종합하여 FACILITY_CONFIG에서 최적의 시설물 키(fType)를 범용 추론
   */
  function resolveFacilityType(prefix, partsAfterPrefix, layerName, isSub, configMap) {
    var cfgMap = configMap || global.FACILITY_CONFIG || {};
    var cleanPrefix = String(prefix || '').replace(/^\++/, '').trim();
    var cleanLayer = layerName ? String(layerName).replace(/_T$/i, '').trim() : '';

    // 1) 동일 접두어를 가진 후보 시설물들을 모두 수집하여 점수 비교 (쌍둥이 접두어 하드코딩 제거!)
    var candidates = [];
    for (var key in cfgMap) {
      if (!Object.prototype.hasOwnProperty.call(cfgMap, key)) continue;
      var cfg = cfgMap[key];
      if (!cfg) continue;
      if (cfg.prefix === cleanPrefix || cfg.title === cleanPrefix || key === cleanPrefix) {
        candidates.push(key);
      }
    }

    if (candidates.length === 0 && LEGACY_PREFIX_ALIASES[cleanPrefix] && cfgMap[LEGACY_PREFIX_ALIASES[cleanPrefix]]) {
      candidates.push(LEGACY_PREFIX_ALIASES[cleanPrefix]);
    }

    // 레이어 일치 후보 보강
    if (candidates.length === 0 && cleanLayer) {
      if (cfgMap[cleanLayer]) {
        candidates.push(cleanLayer);
      } else {
        for (var lKey in cfgMap) {
          if (cfgMap[lKey] && cfgMap[lKey].layer === layerName) {
            candidates.push(lKey);
          }
        }
      }
    }

    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];

    // 복수 후보(예: 가로등 vs 가로등(보안등) vs 가로등(부착), 신호등 vs 신호등(차신)) 범용 스코어링
    var bestKey = candidates[0];
    var bestScore = -Infinity;

    for (var cIdx = 0; cIdx < candidates.length; cIdx++) {
      var cKey = candidates[cIdx];
      var cCfg = cfgMap[cKey];
      var score = 0;
      var isAttachVariant = cKey.indexOf('(부착)') !== -1;

      // 부속(+) 여부에 따른 (부착) 변형 우선순위
      if (isSub && isAttachVariant) score += 25;
      if (!isSub && !isAttachVariant) score += 15;

      // 레이어명 일치 가산점
      if (layerName && cCfg.layer === layerName) score += 8;
      if (cleanLayer && cKey === cleanLayer) score += 6;

      var activeFields = getActiveFields(cCfg, isSub);

      // 후보 시설물의 고유 옵션(예: '+보안등', '보신' 등)이 토큰에 등장하는지 검사
      for (var p = 0; p < partsAfterPrefix.length; p++) {
        var tok = partsAfterPrefix[p];
        var matchedInCandidate = false;
        for (var f = 0; f < activeFields.length; f++) {
          var fld = activeFields[f];
          if (Array.isArray(fld.options)) {
            if (fld.options.indexOf(tok) !== -1 || fld.options.indexOf('/' + tok) !== -1) {
              matchedInCandidate = true;
              // '+' 기호가 붙은 복합 구분자나 단일 고정 구분자('보신' 등)가 일치하면 강력한 가산점 부여
              if (tok.charAt(0) === '+' || fld.options.length === 1) {
                score += 40;
              } else {
                score += 4;
              }
              break;
            }
          }
        }
        if (!matchedInCandidate && tok.charAt(0) === '+') {
          score -= 20;
        }
      }

      // 활성 필드 개수와 실제 입력 토큰 개수의 근접도 반영
      var countDiff = Math.abs(activeFields.length - partsAfterPrefix.length);
      score -= countDiff * 2.5;

      if (score > bestScore) {
        bestScore = score;
        bestKey = cKey;
      }
    }

    return bestKey;
  }

  /**
   * 토큰이 특정 필드에 얼마나 잘 들어맞는지 적합도 판별 (중간 항목 생략 시 열 밀림 방지용)
   */
  function doesTokenMatchField(token, field) {
    if (!token || !field) return false;
    var tok = String(token).trim();
    var slashTok = '/' + tok.replace(/^\/+/, '');
    var label = field.label || '';

    // 1) 사진 필드는 오직 '사진' 계열만 허용
    if (field.isPhoto || label.indexOf('사진') !== -1) {
      return tok === '사진' || tok === '입력생략';
    }
    if (tok === '사진') {
      return false; // '사진' 토큰이 일반 내용/높이 칸으로 밀려 들어가는 것 원천 차단!
    }

    // 2) 선택지(options)가 있는 경우 선택지 일치 확인
    if (Array.isArray(field.options) && field.options.length > 0) {
      if (field.options.indexOf(tok) !== -1 || field.options.indexOf(slashTok) !== -1) {
        return true;
      }
      // 선택지에 '기타'가 있으면 자유 입력값일 수 있으나, 명확히 다른 타입(예: '+보안등'이 높이 칸에 오거나 '양면'이 내용 칸에 오는 경우)은 구분
      if (tok.charAt(0) === '+') return false;
    }

    // 3) 필드 성격별 휴리스틱 일치
    if (field.type === 'number' || label === '높이' || label === '폭' || label === '암길이' || label === '기초높이' || label === '흉고' || label === '간격' || label === '시설길이') {
      return isPureNumber(tok);
    }
    if (field.isSupport || label.indexOf('지주') !== -1) {
      return isSupportLike(tok);
    }
    if (label === '양면유무') {
      return tok === '양면' || tok === '단면';
    }
    if (label === '제원' || label === '규격') {
      return isDimensionLike(tok) || isPureNumber(tok);
    }

    return false;
  }

  /**
   * 특정 필드의 고유 선택지에 정확히 등재된 토큰인지(강한 앵커) 확인
   */
  function isStrongOptionMatch(token, field) {
    if (!token || !field) return false;
    var tok = String(token).trim();
    var slashTok = '/' + tok.replace(/^\/+/, '');
    if (field.isPhoto || (field.label || '').indexOf('사진') !== -1) {
      return tok === '사진';
    }
    if (Array.isArray(field.options) && field.options.length > 0) {
      if (tok !== '기타' && (field.options.indexOf(tok) !== -1 || field.options.indexOf(slashTok) !== -1)) {
        return true;
      }
    }
    return false;
  }

  /**
   * 제원 문자열(text)을 엑셀 설정 기반으로 역직렬화하여 { facilityType, values, isSub } 반환
   */
  function deserialize(text, layerName, configMap, explicitFacilityType) {
    if (!text || typeof text !== 'string') return null;
    var cfgMap = configMap || global.FACILITY_CONFIG || {};

    var rawParts = text.split('/');
    var firstToken = String(rawParts[0] || '').trim();
    var isSub = firstToken.charAt(0) === '+';
    var cleanFirst = firstToken.replace(/^\++/, '').trim();

    var fType = (explicitFacilityType && cfgMap[explicitFacilityType]) ? explicitFacilityType : null;
    var hasPrefixToken = true;

    if (!fType) {
      fType = resolveFacilityType(cleanFirst, rawParts.slice(1), layerName, isSub, cfgMap);
    } else {
      var expCfg = cfgMap[fType];
      var expPrefix = (expCfg.prefix !== undefined && expCfg.prefix !== '') ? expCfg.prefix : fType;
      if (cleanFirst !== expPrefix && cleanFirst !== fType && LEGACY_PREFIX_ALIASES[cleanFirst] !== fType) {
        // 과거 접두어 없이 저장된 문자열 호환 (예: 석축 0.2/0.5~1.0/사진)
        hasPrefixToken = false;
      }
    }

    if (!fType) return null;
    var config = cfgMap[fType];
    if (!config) return null;

    var tokens = hasPrefixToken ? rawParts.slice(1) : rawParts.slice(0);
    // [V05] 부시설물 끝의 '/사진'(전력주·통신주 부착물)은 제원 값이 아니므로 분리
    var photoSuffix = false;
    if (isSub && tokens.length > 0 && String(tokens[tokens.length - 1]).trim() === '사진') {
      tokens = tokens.slice(0, -1);
      photoSuffix = true;
    }
    var values = {};
    if (Array.isArray(config.fields)) {
      config.fields.forEach(function (f) { values[f.id] = ''; });
    }

    var activeFields = getActiveFields(config, isSub);
    if (activeFields.length === 0 || tokens.length === 0) {
      return { facilityType: fType, values: normalizeValues(fType, values, cfgMap), isSub: isSub, photoSuffix: photoSuffix };
    }

    // 1) '*높이' 등 곱하기 결합 필드가 있으면 토큰의 '가로*세로'를 분리 전개
    var expandedTokens = [];
    var approxFieldCursor = 0;
    for (var ti = 0; ti < tokens.length; ti++) {
      var curT = String(tokens[ti] || '').trim();
      var nextField = activeFields[approxFieldCursor + 1];
      if (curT.indexOf('*') !== -1 && nextField && nextField.joinWithPrev === '*') {
        var starParts = curT.split('*');
        expandedTokens.push(starParts[0] || '');
        expandedTokens.push(starParts.slice(1).join('*') || '');
        approxFieldCursor += 2;
      } else {
        expandedTokens.push(curT);
        approxFieldCursor += 1;
      }
    }

    // 2) 범용 앵커 정렬 매칭 (중간 필드가 생략되어도 뒤쪽 고유 옵션 필드가 자기 열을 정확히 찾아감!)
    var tIdx = 0;
    for (var fIdx = 0; fIdx < activeFields.length && tIdx < expandedTokens.length; fIdx++) {
      var field = activeFields[fIdx];
      var tok = expandedTokens[tIdx];

      if (isOmittedValue(tok)) {
        values[field.id] = '';
        tIdx++;
        continue;
      }

      var remainingTokens = expandedTokens.length - tIdx;
      var remainingFields = activeFields.length - fIdx;

      // 남은 토큰 수보다 남은 필드 수가 더 많고(즉, 중간에 생략된 필드가 있고),
      // 현재 토큰이 현재 필드에는 안 맞는데 뒤쪽 필드의 고유 선택지와 정확히 일치한다면 현재 필드는 빈칸(생략) 처리!
      if (remainingTokens < remainingFields && !isStrongOptionMatch(tok, field) && !doesTokenMatchField(tok, field)) {
        var matchedAhead = false;
        var maxLookahead = Math.min(activeFields.length - 1, fIdx + (remainingFields - remainingTokens));
        for (var ahead = fIdx + 1; ahead <= maxLookahead; ahead++) {
          if (isStrongOptionMatch(tok, activeFields[ahead]) || doesTokenMatchField(tok, activeFields[ahead])) {
            matchedAhead = true;
            break;
          }
        }
        if (matchedAhead) {
          values[field.id] = '';
          continue; // tIdx는 증가시키지 않고 다음 필드로 이동
        }
      }

      values[field.id] = tok;
      tIdx++;
    }

    // 3) 만약 내용(자유 텍스트) 안에 슬래시('/')가 포함되어 토큰이 남았다면 마지막 텍스트 필드에 안전 병합
    if (tIdx < expandedTokens.length) {
      var extra = expandedTokens.slice(tIdx).filter(function (x) { return !isOmittedValue(x); });
      if (extra.length > 0) {
        // 뒤쪽에 '사진' 토큰이 남아 있으면 사진 필드로 우선 배정
        var photoField = activeFields.filter(function (f) { return f.isPhoto || (f.label || '').indexOf('사진') !== -1; })[0];
        if (photoField && extra[extra.length - 1] === '사진' && !values[photoField.id]) {
          values[photoField.id] = extra.pop();
        }
        if (extra.length > 0) {
          var fallbackField = activeFields[activeFields.length - 1];
          for (var r = activeFields.length - 1; r >= 0; r--) {
            var rf = activeFields[r];
            if (!rf.isPhoto && !rf.isSupport && (rf.label === '내용' || rf.type === 'text' || (Array.isArray(rf.options) && rf.options.indexOf('기타') !== -1))) {
              fallbackField = rf;
              break;
            }
          }
          if (fallbackField) {
            values[fallbackField.id] = values[fallbackField.id]
              ? (values[fallbackField.id] + '/' + extra.join('/'))
              : extra.join('/');
          }
        }
      }
    }

    return {
      facilityType: fType,
      values: normalizeValues(fType, values, cfgMap),
      isSub: isSub,
      photoSuffix: photoSuffix
    };
  }

  /**
   * PC 검수 표(Grid) 전용: 텍스트 객체를 엑셀 정의 열(config.fields) 순서와 1:1 정렬된 셀 배열로 변환
   * (중간 항목이 비어 있어도 절대 왼쪽으로 열이 밀리지 않음!)
   */
  function toOrderedFieldCells(textObj, fType, isSub, configMap) {
    var cfgMap = configMap || global.FACILITY_CONFIG || {};
    var config = cfgMap[fType];
    if (!config || !Array.isArray(config.fields) || config.fields.length === 0) {
      var raw = (textObj && textObj.text) ? String(textObj.text) : '';
      var sp = raw.split('/');
      return sp.length > 1 ? sp.slice(1) : [];
    }

    var parsedVals = null;
    if (textObj && textObj.specValues && typeof textObj.specValues === 'object' && Object.keys(textObj.specValues).length > 0) {
      parsedVals = normalizeValues(fType, textObj.specValues, cfgMap);
    } else if (textObj && textObj.text) {
      var ds = deserialize(textObj.text, textObj.layer, cfgMap, fType);
      if (ds && ds.values) parsedVals = ds.values;
    }
    parsedVals = parsedVals || {};

    return config.fields.map(function (f) {
      if (isSub && isSubSkippedField(f)) return '';
      var v = cleanValue(parsedVals[f.id]);
      return v ? v.replace(/^\/+/, '') : '';
    });
  }

  /**
   * 브라우저 메모리 내 엑셀(.xlsx) 즉시 파서 (모바일 & PC 편집기 공용, JSZip 활용)
   * 표준 RGB 파란색 및 엑셀 테마 파란색(theme="4", "8", "10") 모두 완벽 인식!
   */
  async function parseExcelBufferToConfig(arrayBuffer) {
    if (typeof JSZip === 'undefined') {
      throw new Error('엑셀 압축 해제 라이브러리(JSZip)가 로드되지 않았습니다.');
    }
    var zip = await JSZip.loadAsync(arrayBuffer);

    function parseXml(str) {
      return new DOMParser().parseFromString(str, 'application/xml');
    }

    // 1. 공유 문자열(sharedStrings.xml) 추출
    var sharedStrings = [];
    var ssFile = zip.file('xl/sharedStrings.xml');
    if (ssFile) {
      var ssDoc = parseXml(await ssFile.async('string'));
      var siNodes = ssDoc.getElementsByTagName('si');
      for (var i = 0; i < siNodes.length; i++) {
        var tNodes = siNodes[i].getElementsByTagName('t');
        var combined = '';
        for (var j = 0; j < tNodes.length; j++) {
          combined += (tNodes[j].textContent || '');
        }
        sharedStrings.push(combined);
      }
    }

    // 2. 스타일(styles.xml)에서 파란색 폰트(표준 RGB + 테마 파란색) 인덱스 판별
    var blueStyleIndices = {};
    var stFile = zip.file('xl/styles.xml');
    if (stFile) {
      var stDoc = parseXml(await stFile.async('string'));
      var fontsParent = stDoc.getElementsByTagName('fonts')[0];
      var isFontBlue = [];
      if (fontsParent) {
        var fontNodes = fontsParent.getElementsByTagName('font');
        for (var fi = 0; fi < fontNodes.length; fi++) {
          var colorNode = fontNodes[fi].getElementsByTagName('color')[0];
          var blue = false;
          if (colorNode) {
            var themeAttr = colorNode.getAttribute('theme');
            var rgbAttr = (colorNode.getAttribute('rgb') || '').toUpperCase();
            if (themeAttr === '4' || themeAttr === '8' || themeAttr === '10') {
              blue = true;
            } else if (rgbAttr) {
              if (/0070C0|0000FF|2563EB|1E40AF|3B82F6|4472C4|5B9BD5|00B0F0/.test(rgbAttr)) {
                blue = true;
              } else {
                var hex = rgbAttr.replace(/[^0-9A-F]/g, '');
                if (hex.length === 8) hex = hex.substring(2);
                if (hex.length === 6) {
                  var r = parseInt(hex.substring(0, 2), 16);
                  var g = parseInt(hex.substring(2, 4), 16);
                  var b = parseInt(hex.substring(4, 6), 16);
                  if (b >= 140 && b > r + 40 && b >= g) blue = true;
                }
              }
            }
          }
          isFontBlue.push(blue);
        }
      }

      var cellXfs = stDoc.getElementsByTagName('cellXfs')[0];
      if (cellXfs) {
        var xfNodes = cellXfs.getElementsByTagName('xf');
        for (var xi = 0; xi < xfNodes.length; xi++) {
          var fontId = parseInt(xfNodes[xi].getAttribute('fontId') || '0', 10);
          if (isFontBlue[fontId]) {
            blueStyleIndices[xi] = true;
          }
        }
      }
    }

    // 3. 시트 경로 탐색 ('시설물_조사옵션' 우선, 없으면 첫 시트 폴백)
    var targetSheetPath = 'xl/worksheets/sheet1.xml';
    var wbFile = zip.file('xl/workbook.xml');
    var relsFile = zip.file('xl/_rels/workbook.xml.rels');
    if (wbFile && relsFile) {
      var wbDoc = parseXml(await wbFile.async('string'));
      var relsDoc = parseXml(await relsFile.async('string'));
      var relMap = {};
      var relNodes = relsDoc.getElementsByTagName('Relationship');
      for (var ri = 0; ri < relNodes.length; ri++) {
        relMap[relNodes[ri].getAttribute('Id')] = relNodes[ri].getAttribute('Target');
      }
      var sheetNodes = wbDoc.getElementsByTagName('sheet');
      var chosenRelId = null;
      for (var si = 0; si < sheetNodes.length; si++) {
        var sName = sheetNodes[si].getAttribute('name') || '';
        var rId = sheetNodes[si].getAttribute('r:id') || sheetNodes[si].getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
        if (sName === '시설물_조사옵션') {
          chosenRelId = rId;
          break;
        }
        if (!chosenRelId && (sName.indexOf('조사옵션') !== -1 || sName.indexOf('시설물') !== -1)) {
          chosenRelId = rId;
        }
      }
      if (!chosenRelId && sheetNodes.length > 0) {
        chosenRelId = sheetNodes[0].getAttribute('r:id') || sheetNodes[0].getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
      }
      if (chosenRelId && relMap[chosenRelId]) {
        var relTarget = relMap[chosenRelId].replace(/^\/+/, '');
        targetSheetPath = relTarget.indexOf('xl/') === 0 ? relTarget : ('xl/' + relTarget);
      }
    }

    var sheetFile = zip.file(targetSheetPath) || zip.file('xl/worksheets/sheet1.xml');
    if (!sheetFile) {
      throw new Error('엑셀 파일 내부의 시트 데이터를 찾을 수 없습니다.');
    }

    var sheetDoc = parseXml(await sheetFile.async('string'));
    var rowNodes = sheetDoc.getElementsByTagName('row');

    function colLettersToIndex(cellRef) {
      var m = String(cellRef || '').match(/^[A-Z]+/);
      if (!m) return 0;
      var letters = m[0];
      var col = 0;
      for (var k = 0; k < letters.length; k++) {
        col = col * 26 + (letters.charCodeAt(k) - 64);
      }
      return col; // 1-based (A=1)
    }

    function readCellValue(cNode) {
      var cType = cNode.getAttribute('t');
      if (cType === 'inlineStr') {
        var tEls = cNode.getElementsByTagName('t');
        var s = '';
        for (var i = 0; i < tEls.length; i++) s += (tEls[i].textContent || '');
        return s;
      }
      var vNode = cNode.getElementsByTagName('v')[0];
      if (!vNode) return '';
      var raw = vNode.textContent || '';
      if (cType === 's') {
        var idx = parseInt(raw, 10);
        return sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
      }
      return raw;
    }

    function parseFieldSpec(fieldStr, fIdx) {
      var trimmed = String(fieldStr || '').trim();
      if (!trimmed) return null;
      var m = trimmed.match(/^([^\[]+)\[(.*)\]$/);
      var label = m ? m[1].trim() : trimmed;
      var optsRaw = m ? m[2].trim() : '';

      var joinWithPrev = null;
      if (label.charAt(0) === '*') {
        label = label.substring(1).trim();
        joinWithPrev = '*';
      }

      var fieldObj = {
        id: 'f_' + fIdx,
        label: label,
        isSupport: label.indexOf('지주') !== -1,
        isPhoto: label.indexOf('사진') !== -1
      };
      if (joinWithPrev) fieldObj.joinWithPrev = joinWithPrev;

      if (optsRaw) {
        if (optsRaw.indexOf('숫자:') === 0 || optsRaw.indexOf('숫자 :') === 0) {
          fieldObj.type = 'number';
          fieldObj.default = optsRaw.split(':')[1] ? optsRaw.split(':')[1].trim() : '';
        } else if (optsRaw === '직접입력' || optsRaw === '텍스트' || optsRaw === '문자') {
          fieldObj.type = 'text';
          fieldObj.default = '';
        } else {
          var opts = optsRaw.split(',').map(function (o) { return o.trim(); }).filter(Boolean);
          var defVal = opts[0] || '';
          if (defVal === '입력생략') defVal = '--';
          fieldObj.type = 'select';
          fieldObj.options = opts;
          fieldObj.default = defVal;
        }
      } else {
        fieldObj.type = 'text';
        fieldObj.default = '';
      }
      return fieldObj;
    }

    var parsedConfig = {};
    for (var rIdx = 0; rIdx < rowNodes.length; rIdx++) {
      var rNode = rowNodes[rIdx];
      var rowNum = parseInt(rNode.getAttribute('r') || '0', 10);
      if (rowNum < 5) continue;

      var cNodes = rNode.getElementsByTagName('c');
      var rowCells = {};
      var bColStyleIdx = -1;

      for (var ci = 0; ci < cNodes.length; ci++) {
        var cNode = cNodes[ci];
        var colIdx = colLettersToIndex(cNode.getAttribute('r'));
        if (!colIdx) continue;
        rowCells[colIdx] = readCellValue(cNode);
        if (colIdx === 2) {
          bColStyleIdx = parseInt(cNode.getAttribute('s') || '-1', 10);
        }
      }

      var name = String(rowCells[1] || '').trim();
      if (!name || name === '시설물명' || name === '구분') continue;

      var detStr = String(rowCells[2] || '').trim();
      var detLayers = detStr ? detStr.split(',').map(function (x) { return x.trim(); }).filter(Boolean) : [];
      var isSubAttachable = !!(bColStyleIdx >= 0 && blueStyleIndices[bColStyleIdx]);

      var cadLayer = String(rowCells[3] || '').trim();
      if (!cadLayer || cadLayer === 'None') cadLayer = name + '_T';

      var colorMatch = String(rowCells[4] || '').match(/\d+/);
      var colorNum = colorMatch ? parseInt(colorMatch[0], 10) : 7;

      var prefix = String(rowCells[5] || '').trim();
      if (!prefix || prefix === 'None') prefix = name;

      var fields = [];
      var fCounter = 1;
      var maxCol = Math.max.apply(null, Object.keys(rowCells).map(Number).concat([5]));
      for (var col = 6; col <= maxCol; col++) {
        if (rowCells[col] !== undefined && String(rowCells[col]).trim() !== '') {
          var pf = parseFieldSpec(rowCells[col], fCounter);
          if (pf) {
            fields.push(pf);
            fCounter++;
          }
        }
      }

      parsedConfig[name] = {
        title: name,
        layer: cadLayer,
        color: colorNum,
        prefix: prefix,
        detectionLayers: detLayers,
        isSubAttachable: isSubAttachable,
        fields: fields
      };
    }

    if (Object.keys(parsedConfig).length === 0) {
      throw new Error('엑셀 파일에서 시설물 조사 항목을 찾지 못했습니다 (5행부터 데이터 필요).');
    }

    return parsedConfig;
  }

  global.FacilitySpecEngine = {
    isOmittedValue: isOmittedValue,
    cleanValue: cleanValue,
    isSubSkippedField: isSubSkippedField,
    getActiveFields: getActiveFields,
    normalizeValues: normalizeValues,
    serialize: serialize,
    resolveFacilityType: resolveFacilityType,
    deserialize: deserialize,
    toOrderedFieldCells: toOrderedFieldCells,
    parseExcelBufferToConfig: parseExcelBufferToConfig,
    isPoleType: isPoleType,
    matchPoleLayer: matchPoleLayer,
    sanitizeCustomConfig: sanitizeCustomConfig
  };

})(typeof window !== 'undefined' ? window : this);
