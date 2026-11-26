/**
 * new_dmap / NDMAP V02 - 지도 엔진 및 전국 평면직각좌표계(CRS) 통합 설정
 */
(function (global) {
  'use strict';

  // Google Maps API 키
  var GMAPS_API_KEY = 'AIzaSyDVwJrvIcbqAOX24g9JODhD7DGtTz7z2Pg';

  // 기본 좌표계 (도면 로드 시 선택하거나 metadata.json의 crs 값으로 자동 전환됨)
  var DXF_CRS = 'EPSG:5186';

  // DXF_CRS가 null(로컬 임의좌표)일 때만 사용: 도면 원점 (0,0) 위경도
  var MAP_ORIGIN_LAT = 36.3;
  var MAP_ORIGIN_LNG = 127.8;
  var DXF_UNITS_PER_METER = 1;

  // 배경 지도 기본값: 'none' | 'roadmap' | 'satellite' | 'hybrid'
  var DEFAULT_MAP_TYPE = 'none';

  // 배경 없음일 때 적용할 스타일
  var BLANK_MAP_STYLE = [
    { featureType: 'all', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels.text', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
    { featureType: 'water', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'road', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'road', elementType: 'labels', stylers: [{ visibility: 'off' }] },
    { featureType: 'transit', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'poi', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'landscape', elementType: 'geometry', stylers: [{ visibility: 'off' }] }
  ];

  // 도로(구글) 선택 시 상호·POI·라벨 숨기고 도로만 간결하게 표시
  var ROAD_ONLY_STYLE = [
    { featureType: 'poi', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'poi', elementType: 'labels', stylers: [{ visibility: 'off' }] },
    { featureType: 'transit', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
    { featureType: 'transit', elementType: 'labels', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels.text', stylers: [{ visibility: 'off' }] },
    { featureType: 'all', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
    { featureType: 'road', elementType: 'geometry', stylers: [{ visibility: 'simplified' }] }
  ];

  global.DMAP_CONFIG = {
    GMAPS_API_KEY: GMAPS_API_KEY,
    DXF_CRS: DXF_CRS,
    MAP_ORIGIN_LAT: MAP_ORIGIN_LAT,
    MAP_ORIGIN_LNG: MAP_ORIGIN_LNG,
    DXF_UNITS_PER_METER: DXF_UNITS_PER_METER,
    DEFAULT_MAP_TYPE: DEFAULT_MAP_TYPE,
    BLANK_MAP_STYLE: BLANK_MAP_STYLE,
    ROAD_ONLY_STYLE: ROAD_ONLY_STYLE,
    CRS_OPTIONS: [
      { code: 'EPSG:5186', label: '중부원점 (5186)', detail: '경기·충청·강원서부·전라·경남서부 (127°)' },
      { code: 'EPSG:5187', label: '동부원점 (5187)', detail: '경북(울진 등)·경남동부·강원동부 (129°)' },
      { code: 'EPSG:5185', label: '서부원점 (5185)', detail: '서해 도서·인천 서부 (125°)' },
      { code: 'EPSG:5188', label: '동해원점 (5188)', detail: '울릉도·독도 (131°)' },
      { code: 'EPSG:5181', label: '중부 구형 50만 (5181)', detail: 'y_0=500,000 구수치지도' },
      { code: 'EPSG:5179', label: 'UTM-K 통합 (5179)', detail: '전국 단일 통합좌표계' }
    ]
  };
})(typeof window !== 'undefined' ? window : this);
