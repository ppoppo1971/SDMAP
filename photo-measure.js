/**
 * photo-measure.js (V02 정밀·편의 강화판)
 * 모바일 현장 & 사무실 PC 공용 사진 정밀 실측 모듈
 *
 * V02 주요 개선사항:
 * 1. 수평/준수평 촬영 시 가로폭(W) 단위 오류(/f 중복 나눗셈 및 c3≈0 수치 폭주) 완벽 교정
 * 2. 확대 상태 화면 이동(Pan) 완벽 지원:
 *    - 툴바 [✋ 화면 이동] 토글 버튼 (모바일 1손가락 / PC 좌클릭 드래그 이동)
 *    - PC 마우스 우클릭 드래그 / 휠클릭 드래그 / Space+드래그 즉시 화면 이동
 *    - 모바일 2손가락 핀치 줌 종료 시 오동작 점 찍힘 원천 차단
 * 3. 측정된 높이(H)·폭(W)을 현재 열린 시설물 제원 입력칸(높이·폭·제원·규격)으로 원클릭 자동 입력 연동
 * 4. isOpen() 상태 조회 지원(안드로이드 뒤로가기 시 사진 삭제 방지) 및 ObjectURL 메모리 누수 제거
 */
(function (global) {
  'use strict';

  class PhotoMeasureMath {
    constructor() {
      this.c1 = null;
      this.c3 = null;
      this.p0 = null;
      this.p1 = null;
      this.p2 = null;
      this.z0 = 0.0;
      this.z1 = 2.0;
      this.z2 = 4.0;
      this.axis = { x: 0, y: -1 };
      this.imgWidth = 1920;
      this.imgHeight = 1080;
    }

    calibrate(p0, p1, p2, z0 = 0.0, z1 = 2.0, z2 = 4.0, imgW = 1920, imgH = 1080) {
      if (!p0 || !p1 || !p2) return false;
      if (z0 >= z1 || z1 >= z2) return false;

      this.p0 = p0;
      this.p1 = p1;
      this.p2 = p2;
      this.z0 = z0;
      this.z1 = z1;
      this.z2 = z2;
      this.imgWidth = imgW;
      this.imgHeight = imgH;

      const ax = p2.x - p0.x;
      const ay = p2.y - p0.y;
      const len = Math.hypot(ax, ay);
      if (len < 5) return false;
      this.axis = { x: ax / len, y: ay / len };

      const u1 = this._project(p1);
      const u2 = this._project(p2);
      if (u1 <= 0 || u2 <= 0 || Math.abs(u1 - u2) < 2) return false;

      const rz1 = z1 - z0;
      const rz2 = z2 - z0;
      const det = u1 * u2 * (rz1 - rz2);
      if (Math.abs(det) < 1e-6) return false;

      this.c1 = (rz1 * rz2 * (u1 - u2)) / det;
      this.c3 = (u1 * rz2 - u2 * rz1) / det;
      return true;
    }

    _project(pt) {
      return (pt.x - this.p0.x) * this.axis.x + (pt.y - this.p0.y) * this.axis.y;
    }

    isCalibrated() {
      return this.c1 !== null && this.c3 !== null && this.p0 !== null;
    }

    getElevation(pt) {
      if (!this.isCalibrated()) return null;
      const u = this._project(pt);
      const denom = this.c3 * u + 1;
      if (Math.abs(denom) < 1e-6 || denom <= 0) return null;
      return this.z0 + (this.c1 * u) / denom;
    }

    calculateMeasurement(pt1, pt2) {
      if (!this.isCalibrated()) return null;

      const zA = this.getElevation(pt1);
      const zB = this.getElevation(pt2);
      if (zA === null || zB === null) return null;

      const vertical = Math.abs(zA - zB);

      // 정밀 수평(가로) 스케일 계산 (m / px)
      const uAvg = (this._project(pt1) + this._project(pt2)) / 2;
      const localDenom = Math.max(0.15, this.c3 * uAvg + 1);
      // 기본 국소 투영 미분 스케일 dz/du = |c1| / (c3 * u + 1)^2 [m/px]
      const fallbackLocalScale = Math.abs(this.c1) / (localDenom * localDenom);

      let hScale = fallbackLocalScale;
      const perspStrength = Math.abs(this.c3 * this.imgHeight);

      // 원근 수렴이 충분히 존재하는 경사 촬영일 때만 틸트각 역산 적용 (c3≈0 수치 폭주 원천 차단)
      if (perspStrength > 0.025 && Math.abs(this.c1) > 1e-6) {
        const f = this.imgWidth * 1.25;
        const Zinf = this.z0 + (this.c1 / this.c3);
        const centerPt = { x: this.imgWidth / 2, y: this.imgHeight / 2 };
        const Zc = this.getElevation(centerPt);
        const zRef = (Zc !== null && isFinite(Zc)) ? Zc : (zA + zB) / 2;

        const tanTheta = ((zRef - Zinf) * this.c3 * this.c3 * f) / this.c1;
        if (isFinite(tanTheta)) {
          const sinTheta = Math.abs(Math.sin(Math.atan(tanTheta)));
          const zAvg = (zA + zB) / 2;
          const tiltedScale = Math.abs(sinTheta * (Zinf - zAvg)) / f;
          if (isFinite(tiltedScale) && tiltedScale > fallbackLocalScale * 0.25 && tiltedScale < fallbackLocalScale * 4.0) {
            hScale = tiltedScale;
          }
        }
      }

      // 스타프 축에 수직인 성분(횡방향 픽셀 거리) 추출
      const perpX = -this.axis.y;
      const perpY = this.axis.x;
      const dPerp = Math.abs((pt2.x - pt1.x) * perpX + (pt2.y - pt1.y) * perpY);
      const horizontal = dPerp * (hScale || 0.001);
      const direct = Math.sqrt(vertical * vertical + horizontal * horizontal);

      return {
        vertical: Number(vertical.toFixed(2)),
        horizontal: Number(horizontal.toFixed(2)),
        direct: Number(direct.toFixed(2)),
        zA: Number(zA.toFixed(2)),
        zB: Number(zB.toFixed(2))
      };
    }
  }

  class PhotoMeasureModal {
    constructor() {
      this.math = new PhotoMeasureMath();
      this.overlay = null;
      this.canvas = null;
      this.ctx = null;
      this.img = null;
      this.rawImageSrc = null;

      this.transform = { x: 0, y: 0, scale: 1 };

      this.state = 'CALIBRATE';
      this.refPoints = [];
      this.measurePoints = [];
      this.measureHistory = [];

      // 이동(Pan) 모드 및 입력 제스처 상태
      this.isPanMode = false;
      this.isSpacePressed = false;
      this.isPanning = false;
      this.panLastPos = null;
      this.wasMultiTouch = false;

      this.isInteracting = false;
      this.activeTouchPos = null;
      this.activeWorldPos = null;
      this.draggedPointRef = null;
      this.lastPinchDist = 0;
      this.lastPinchCenter = null;

      this.currentResult = null;
      this.onSaveSubPhotoCallback = null;
      this.onApplyValueCallback = null;
      this.renderPending = false;

      this.isMaximized = false;
      this.preMaxCoords = { left: '70px', top: '76px', width: '680px', height: '610px' };

      this.initDom();
    }

    isOpen() {
      return !!(this.overlay && this.overlay.style.display !== 'none');
    }

    initDom() {
      if (document.getElementById('phm-overlay')) return;

      const div = document.createElement('div');
      div.id = 'phm-overlay';
      div.style.display = 'none';

      const savedZ = this.getSavedStaffValues();

      div.innerHTML = `
        <div class="phm-header" id="phm-drag-handle">
          <div class="phm-title-box">
            <span class="phm-title">📏 사진 정밀 실측</span>
            <span id="phm-step-badge" class="phm-step-badge">1. 스타프 보정</span>
          </div>
          <div class="phm-header-actions">
            <button id="phm-btn-save-photo" class="phm-btn phm-btn-primary" title="치수선이 각인된 증빙사진 서브사진 저장">
              📸 치수사진 저장
            </button>
            <button id="phm-btn-reset-view-header" class="phm-win-ctrl-btn" title="화면 크기에 맞춤">⛶</button>
            <button id="phm-btn-maximize" class="phm-win-ctrl-btn" title="도면 영역 크기로 최대화">🗖</button>
            <button id="phm-btn-close" class="phm-win-ctrl-btn phm-win-close" title="닫기">✕</button>
          </div>
        </div>

        <div class="phm-canvas-viewport" id="phm-viewport">
          <div id="phm-guide-banner" class="phm-guide-banner">
            📍 스타프 점 1 (${savedZ[0]}m)을 터치하세요.
          </div>

          <div class="phm-canvas-toolbar">
            <button id="phm-btn-pan" class="phm-tool-btn" title="화면 이동 모드 전환 (PC: 우클릭/스페이스 드래그도 가능)">✋</button>
            <button id="phm-btn-undo" class="phm-tool-btn" title="한 점 되돌리기">↶</button>
            <button id="phm-btn-recalibrate" class="phm-tool-btn" title="스타프 다시 보정">🔄</button>
            <button id="phm-btn-reset-view" class="phm-tool-btn" title="화면 크기 맞추기">🔍</button>
          </div>

          <canvas id="phm-canvas"></canvas>
          <div id="phm-toast" class="phm-toast">복사되었습니다!</div>
        </div>

        <div class="phm-bottom-panel">
          <div class="phm-staff-row">
            <span class="phm-staff-title">스타프 눈금(3점):</span>
            <div class="phm-staff-inputs">
              <input type="number" id="phm-inp-z0" value="${savedZ[0]}" step="0.5">m
              <span>─</span>
              <input type="number" id="phm-inp-z1" value="${savedZ[1]}" step="0.5">m
              <span>─</span>
              <input type="number" id="phm-inp-z2" value="${savedZ[2]}" step="0.5">m
            </div>
          </div>

          <div class="phm-result-row">
            <div class="phm-result-card">
              <div>
                <div class="phm-result-label">높이 (H)</div>
                <div class="phm-result-val v-val" id="phm-res-v">0.00 m</div>
              </div>
              <div class="phm-card-btns">
                <button class="phm-apply-btn" id="phm-apply-v" title="현재 열린 제원 입력칸(높이)에 바로 넣기">📥 제원입력</button>
                <button class="phm-copy-btn" id="phm-copy-v" title="클립보드 복사">📋</button>
              </div>
            </div>
            <div class="phm-result-card">
              <div>
                <div class="phm-result-label">가로 / 폭 (W)</div>
                <div class="phm-result-val h-val" id="phm-res-h">0.00 m</div>
              </div>
              <div class="phm-card-btns">
                <button class="phm-apply-btn" id="phm-apply-h" title="현재 열린 제원 입력칸(폭/제원)에 바로 넣기">📥 제원입력</button>
                <button class="phm-copy-btn" id="phm-copy-h" title="클립보드 복사">📋</button>
              </div>
            </div>
          </div>

          <div class="phm-history-box" id="phm-history-box"></div>
        </div>

        <div class="phm-resize-handle" id="phm-resize-handle" title="드래그하여 창 크기 조절"></div>
      `;

      document.body.appendChild(div);
      this.overlay = div;
      this.canvas = div.querySelector('#phm-canvas');
      this.ctx = this.canvas.getContext('2d');

      this.bindEvents();
    }

    getSavedStaffValues() {
      try {
        const raw = localStorage.getItem('dmap:phm_staff_z');
        if (raw) {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr) && arr.length === 3) return arr;
        }
      } catch (e) {}
      return ['0.0', '2.0', '4.0'];
    }

    saveStaffValues(z0, z1, z2) {
      try {
        localStorage.setItem('dmap:phm_staff_z', JSON.stringify([String(z0), String(z1), String(z2)]));
      } catch (e) {}
    }

    getStaffInputs() {
      const z0 = parseFloat(this.overlay.querySelector('#phm-inp-z0').value);
      const z1 = parseFloat(this.overlay.querySelector('#phm-inp-z1').value);
      const z2 = parseFloat(this.overlay.querySelector('#phm-inp-z2').value);
      return [
        isFinite(z0) ? z0 : 0.0,
        isFinite(z1) ? z1 : 2.0,
        isFinite(z2) ? z2 : 4.0
      ];
    }

    setPanMode(enabled) {
      this.isPanMode = !!enabled;
      const panBtn = this.overlay && this.overlay.querySelector('#phm-btn-pan');
      const vp = this.overlay && this.overlay.querySelector('#phm-viewport');
      if (panBtn) {
        panBtn.classList.toggle('active', this.isPanMode);
      }
      if (vp) {
        vp.style.cursor = (this.isPanMode || this.isSpacePressed) ? 'grab' : 'crosshair';
      }
    }

    bindEvents() {
      this.overlay.querySelector('#phm-btn-close').onclick = () => this.close();

      const resetView = () => this.fitToScreen();
      this.overlay.querySelector('#phm-btn-reset-view').onclick = resetView;
      const headerResetBtn = this.overlay.querySelector('#phm-btn-reset-view-header');
      if (headerResetBtn) headerResetBtn.onclick = resetView;

      const maxBtn = this.overlay.querySelector('#phm-btn-maximize');
      if (maxBtn) maxBtn.onclick = () => this.toggleMaximize();

      const panBtn = this.overlay.querySelector('#phm-btn-pan');
      if (panBtn) {
        panBtn.onclick = () => {
          this.setPanMode(!this.isPanMode);
          this.showToast(this.isPanMode ? '✋ 화면 이동 모드 (드래그하여 이동)' : '📍 점 찍기 모드로 전환됨');
        };
      }

      this.overlay.querySelector('#phm-btn-recalibrate').onclick = () => {
        this.setPanMode(false);
        this.startCalibration();
      };
      this.overlay.querySelector('#phm-btn-undo').onclick = () => this.undoLastPoint();

      this.overlay.querySelector('#phm-copy-v').onclick = () => this.copyToClipboard('v');
      this.overlay.querySelector('#phm-copy-h').onclick = () => this.copyToClipboard('h');
      this.overlay.querySelector('#phm-apply-v').onclick = () => this.applyMeasurementToForm('v');
      this.overlay.querySelector('#phm-apply-h').onclick = () => this.applyMeasurementToForm('h');

      this.overlay.querySelector('#phm-btn-save-photo').onclick = () => this.saveAnnotatedPhoto();

      ['#phm-inp-z0', '#phm-inp-z1', '#phm-inp-z2'].forEach(sel => {
        const el = this.overlay.querySelector(sel);
        el.addEventListener('change', () => this.onStaffValuesChanged());
      });

      // Space 키 누르는 동안 임시 화면 이동(Pan) 지원
      window.addEventListener('keydown', (e) => {
        if (!this.isOpen()) return;
        if (e.code === 'Space' && document.activeElement && document.activeElement.tagName !== 'INPUT') {
          e.preventDefault();
          this.isSpacePressed = true;
          const vp = this.overlay.querySelector('#phm-viewport');
          if (vp && !this.isPanning) vp.style.cursor = 'grab';
        } else if (e.key === 'Escape') {
          this.close();
        }
      });

      window.addEventListener('keyup', (e) => {
        if (e.code === 'Space' && this.isSpacePressed) {
          this.isSpacePressed = false;
          const vp = this.overlay && this.overlay.querySelector('#phm-viewport');
          if (vp && !this.isPanning) vp.style.cursor = this.isPanMode ? 'grab' : 'crosshair';
        }
      });

      this.bindCanvasGestures();
      this.bindFloatingWindowControls();

      window.addEventListener('resize', () => {
        if (this.isOpen()) {
          this.resizeCanvas();
        }
      });
    }

    /**
     * 측정된 높이(v) 또는 폭(h)을 열려 있는 제원 입력 폼(PC 편집기 또는 모바일 모달)에 자동 기입
     */
    applyMeasurementToForm(type) {
      if (!this.currentResult) {
        this.showToast('먼저 치수를 측정해주세요.');
        return;
      }
      const numVal = type === 'v' ? this.currentResult.vertical : this.currentResult.horizontal;
      const strVal = Number(numVal).toFixed(1).replace(/\.0$/, '.0'); // 도로대장 표준 소수 첫째자리 우선, 필요시 정밀값
      const exactStr = (Math.round(numVal * 100) % 10 === 0) ? numVal.toFixed(1) : numVal.toFixed(2);

      if (typeof this.onApplyValueCallback === 'function') {
        const applied = this.onApplyValueCallback(type, exactStr, this.currentResult);
        if (applied) {
          this.showToast(`📥 [${type === 'v' ? '높이' : '폭'}] ${exactStr}m 제원칸 입력 완료!`);
          return;
        }
      }

      // 1) PC 웹 편집기(#attribute-cards-container 토큰 입력칸) 자동 탐색
      const pcContainer = document.getElementById('attribute-cards-container');
      if (pcContainer && pcContainer.offsetParent !== null) {
        const inputs = pcContainer.querySelectorAll('input.token-input[data-field-id]');
        const keywords = type === 'v' ? ['높이', '고', '연장'] : ['폭', '가로', '제원', '규격', '직경', '암길이'];
        for (let i = 0; i < inputs.length; i++) {
          const inp = inputs[i];
          const label = (inp.title || inp.placeholder || '').trim();
          if (keywords.some(kw => label.indexOf(kw) !== -1)) {
            inp.value = exactStr;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            this.showToast(`📥 [${label || (type === 'v' ? '높이' : '폭')}] 칸에 ${exactStr}m 자동 입력됨!`);
            return;
          }
        }
      }

      // 2) 모바일 앱(#photo-modal 또는 #streetlight-modal 내부 필드) 자동 탐색
      const mobileContainers = [
        document.getElementById('photo-modal-facility-form'),
        document.getElementById('streetlight-form-container')
      ];
      const mKeywords = type === 'v' ? ['높이', '고'] : ['폭', '가로', '제원', '규격'];
      for (const mc of mobileContainers) {
        if (!mc || mc.offsetParent === null) continue;
        const groups = mc.querySelectorAll('.form-group, .attr-field-row, label');
        for (let g = 0; g < groups.length; g++) {
          const grp = groups[g];
          const txt = grp.textContent || '';
          if (mKeywords.some(kw => txt.indexOf(kw) !== -1)) {
            const parent = grp.tagName === 'LABEL' ? grp.parentElement : grp;
            if (!parent) continue;
            const sel = parent.querySelector('select');
            const inp = parent.querySelector('input[type="text"], input[type="number"]');
            if (sel) {
              let matchedOpt = false;
              for (let o = 0; o < sel.options.length; o++) {
                if (sel.options[o].value === exactStr) {
                  sel.value = exactStr;
                  matchedOpt = true;
                  break;
                }
              }
              if (!matchedOpt) {
                for (let o = 0; o < sel.options.length; o++) {
                  if (sel.options[o].value === '직접입력') {
                    sel.value = '직접입력';
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                    const etcInp = parent.querySelector('input[id$="-etc"]');
                    if (etcInp) {
                      etcInp.value = exactStr;
                      etcInp.dispatchEvent(new Event('input', { bubbles: true }));
                    }
                    matchedOpt = true;
                    break;
                  }
                }
              } else {
                sel.dispatchEvent(new Event('change', { bubbles: true }));
              }
              if (matchedOpt) {
                this.showToast(`📥 제원 칸에 ${exactStr}m 자동 입력됨!`);
                return;
              }
            } else if (inp) {
              inp.value = exactStr;
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              inp.dispatchEvent(new Event('change', { bubbles: true }));
              this.showToast(`📥 제원 칸에 ${exactStr}m 자동 입력됨!`);
              return;
            }
          }
        }
      }

      // 일치하는 입력칸이 없으면 클립보드로 안전 복사 안내
      this.copyToClipboard(type);
    }

    toggleMaximize() {
      const win = this.overlay;
      const maxBtn = win.querySelector('#phm-btn-maximize');
      if (!win) return;

      if (!this.isMaximized) {
        this.preMaxCoords = {
          width: win.style.width || (win.offsetWidth + 'px'),
          height: win.style.height || (win.offsetHeight + 'px'),
          left: win.style.left || (win.offsetLeft + 'px'),
          top: win.style.top || (win.offsetTop + 'px')
        };

        const canvasContainer = document.querySelector('.canvas-container');
        if (canvasContainer) {
          const rect = canvasContainer.getBoundingClientRect();
          win.style.left = rect.left + 'px';
          win.style.top = rect.top + 'px';
          win.style.width = rect.width + 'px';
          win.style.height = rect.height + 'px';
        } else {
          win.style.left = '0px';
          win.style.top = '0px';
          win.style.width = window.innerWidth + 'px';
          win.style.height = window.innerHeight + 'px';
        }

        win.classList.add('phm-maximized');
        this.isMaximized = true;
        if (maxBtn) {
          maxBtn.textContent = '❐';
          maxBtn.title = '이전 크기로 복원';
        }
      } else {
        win.style.width = this.preMaxCoords.width;
        win.style.height = this.preMaxCoords.height;
        win.style.left = this.preMaxCoords.left;
        win.style.top = this.preMaxCoords.top;

        win.classList.remove('phm-maximized');
        this.isMaximized = false;
        if (maxBtn) {
          maxBtn.textContent = '🗖';
          maxBtn.title = '도면 영역 크기로 최대화';
        }
      }

      setTimeout(() => {
        this.resizeCanvas();
        this.fitToScreen();
      }, 50);
    }

    bindFloatingWindowControls() {
      const win = this.overlay;
      const dragHandle = win.querySelector('#phm-drag-handle');
      const resizeHandle = win.querySelector('#phm-resize-handle');

      win.addEventListener('mousedown', () => {
        win.style.zIndex = '1008';
      });

      let isWinDragging = false;
      let winStartX = 0, winStartY = 0;

      dragHandle.addEventListener('mousedown', (e) => {
        if (e.target.closest('button') || e.target.closest('input')) return;
        if (this.isMaximized) {
          this.toggleMaximize();
        }
        isWinDragging = true;
        winStartX = e.clientX - win.offsetLeft;
        winStartY = e.clientY - win.offsetTop;
        document.body.style.userSelect = 'none';
      });

      let isResizing = false;
      let startWidth = 0, startHeight = 0;
      let startResizeX = 0, startResizeY = 0;

      if (resizeHandle) {
        resizeHandle.addEventListener('mousedown', (e) => {
          e.preventDefault();
          if (this.isMaximized) {
            this.toggleMaximize();
          }
          isResizing = true;
          startWidth = win.offsetWidth;
          startHeight = win.offsetHeight;
          startResizeX = e.clientX;
          startResizeY = e.clientY;
          document.body.style.userSelect = 'none';
        });
      }

      window.addEventListener('mousemove', (e) => {
        if (isWinDragging) {
          let newLeft = e.clientX - winStartX;
          let newTop = e.clientY - winStartY;
          newLeft = Math.max(0, Math.min(window.innerWidth - win.offsetWidth, newLeft));
          newTop = Math.max(0, Math.min(window.innerHeight - win.offsetHeight, newTop));
          win.style.left = newLeft + 'px';
          win.style.top = newTop + 'px';
        }

        if (isResizing) {
          const diffX = e.clientX - startResizeX;
          const diffY = e.clientY - startResizeY;
          const newWidth = Math.max(360, startWidth + diffX);
          const newHeight = Math.max(320, startHeight + diffY);
          win.style.width = newWidth + 'px';
          win.style.height = newHeight + 'px';
          this.resizeCanvas();
        }
      });

      window.addEventListener('mouseup', () => {
        if (isWinDragging || isResizing) {
          if (isResizing) {
            this.resizeCanvas();
            this.requestRender();
          }
          isWinDragging = false;
          isResizing = false;
          document.body.style.userSelect = '';
        }
      });
    }

    onStaffValuesChanged() {
      const [z0, z1, z2] = this.getStaffInputs();
      this.saveStaffValues(z0, z1, z2);

      if (this.refPoints.length === 3 && this.img) {
        this.math.calibrate(this.refPoints[0], this.refPoints[1], this.refPoints[2], z0, z1, z2, this.img.width, this.img.height);
        this.recalculateHistory();
      } else {
        this.updateCalibrationGuide();
      }
      this.requestRender();
    }

    recalculateHistory() {
      for (const m of this.measureHistory) {
        m.res = this.math.calculateMeasurement(m.p1, m.p2);
      }
      if (this.measureHistory.length > 0) {
        const last = this.measureHistory[this.measureHistory.length - 1];
        this.currentResult = last.res;
        this.updateResultDisplay(last.res);
      }
      this.renderHistoryChips();
    }

    bindCanvasGestures() {
      const cvs = this.canvas;
      const vp = this.overlay.querySelector('#phm-viewport');

      // 우클릭 기본 컨텍스트 메뉴 차단 (우클릭 드래그 화면 이동 지원)
      cvs.addEventListener('contextmenu', (e) => e.preventDefault());

      // 마우스 휠 확대/축소
      cvs.addEventListener('wheel', (e) => {
        e.preventDefault();
        if (!this.img) return;
        const zoom = e.deltaY < 0 ? 1.15 : 0.85;
        this.zoomAt(e.offsetX, e.offsetY, zoom);
      }, { passive: false });

      // 터치 시작
      cvs.addEventListener('touchstart', (e) => {
        e.preventDefault();
        if (e.touches.length === 1 && !this.wasMultiTouch) {
          const t = e.touches[0];
          const rect = cvs.getBoundingClientRect();
          const sx = t.clientX - rect.left;
          const sy = t.clientY - rect.top;

          if (this.isPanMode) {
            this.isPanning = true;
            this.panLastPos = { x: sx, y: sy };
            return;
          }

          const wPt = this.screenToWorld(sx, sy);
          this.isInteracting = true;
          this.activeTouchPos = { x: sx, y: sy };
          this.activeWorldPos = wPt;
          this.draggedPointRef = this.findNearbyPoint(wPt, 28 / this.transform.scale);
          this.requestRender();
        } else if (e.touches.length >= 2) {
          // 2손가락 터치 진입 시 진행 중이던 점 찍기를 즉시 취소하여 오동작 방지
          this.wasMultiTouch = true;
          this.isInteracting = false;
          this.isPanning = false;
          this.draggedPointRef = null;
          this.activeTouchPos = null;
          this.activeWorldPos = null;
          const t1 = e.touches[0];
          const t2 = e.touches[1];
          this.lastPinchDist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
          const rect = cvs.getBoundingClientRect();
          this.lastPinchCenter = {
            x: ((t1.clientX + t2.clientX) / 2) - rect.left,
            y: ((t1.clientY + t2.clientY) / 2) - rect.top
          };
          this.requestRender();
        }
      }, { passive: false });

      // 터치 이동
      cvs.addEventListener('touchmove', (e) => {
        e.preventDefault();
        const rect = cvs.getBoundingClientRect();

        if (e.touches.length === 1 && !this.wasMultiTouch) {
          const t = e.touches[0];
          const sx = t.clientX - rect.left;
          const sy = t.clientY - rect.top;

          if (this.isPanning && this.panLastPos) {
            this.transform.x += sx - this.panLastPos.x;
            this.transform.y += sy - this.panLastPos.y;
            this.panLastPos = { x: sx, y: sy };
            this.requestRender();
            return;
          }

          if (this.isInteracting) {
            const wPt = this.screenToWorld(sx, sy);
            this.activeTouchPos = { x: sx, y: sy };
            this.activeWorldPos = wPt;
            if (this.draggedPointRef) {
              this.draggedPointRef.x = wPt.x;
              this.draggedPointRef.y = wPt.y;
            }
            this.requestRender();
          }
        } else if (e.touches.length >= 2) {
          const t1 = e.touches[0];
          const t2 = e.touches[1];
          const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
          const center = {
            x: ((t1.clientX + t2.clientX) / 2) - rect.left,
            y: ((t1.clientY + t2.clientY) / 2) - rect.top
          };

          if (this.lastPinchDist > 0) {
            const zoom = dist / this.lastPinchDist;
            this.zoomAt(center.x, center.y, zoom);
            if (this.lastPinchCenter) {
              this.transform.x += center.x - this.lastPinchCenter.x;
              this.transform.y += center.y - this.lastPinchCenter.y;
            }
          }
          this.lastPinchDist = dist;
          this.lastPinchCenter = center;
          this.requestRender();
        }
      }, { passive: false });

      // 터치 종료
      cvs.addEventListener('touchend', (e) => {
        e.preventDefault();
        if (e.touches.length === 0) {
          if (!this.wasMultiTouch && !this.isPanning && this.isInteracting && this.activeWorldPos) {
            if (this.draggedPointRef) {
              this.onPointModified();
            } else {
              this.commitPoint(this.activeWorldPos);
            }
          }
          this.wasMultiTouch = false;
          this.isPanning = false;
          this.panLastPos = null;
          this.isInteracting = false;
          this.draggedPointRef = null;
          this.activeTouchPos = null;
          this.activeWorldPos = null;
          this.lastPinchDist = 0;
          this.lastPinchCenter = null;
          this.requestRender();
        }
      }, { passive: false });

      // PC 마우스 조작 (좌클릭: 점 찍기/점 이동 | 우클릭·휠클릭·이동모드·Space: 화면 드래그 이동)
      let isMouseDown = false;
      cvs.addEventListener('mousedown', (e) => {
        if (!this.img) return;
        const rect = cvs.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        // 우클릭(2), 휠클릭(1), 이동 모드, 또는 Space 키 누른 상태면 화면 이동(Pan)
        if (e.button === 1 || e.button === 2 || this.isPanMode || this.isSpacePressed) {
          e.preventDefault();
          this.isPanning = true;
          this.panLastPos = { x: sx, y: sy };
          if (vp) vp.style.cursor = 'grabbing';
          return;
        }

        if (e.button === 0) {
          isMouseDown = true;
          this.isInteracting = true;
          const wPt = this.screenToWorld(sx, sy);
          this.activeTouchPos = { x: sx, y: sy };
          this.activeWorldPos = wPt;
          this.draggedPointRef = this.findNearbyPoint(wPt, 20 / this.transform.scale);
          this.requestRender();
        }
      });

      window.addEventListener('mousemove', (e) => {
        if (!this.isOpen()) return;
        const rect = cvs.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        if (this.isPanning && this.panLastPos) {
          this.transform.x += sx - this.panLastPos.x;
          this.transform.y += sy - this.panLastPos.y;
          this.panLastPos = { x: sx, y: sy };
          this.requestRender();
          return;
        }

        if (isMouseDown) {
          const wPt = this.screenToWorld(sx, sy);
          this.activeTouchPos = { x: sx, y: sy };
          this.activeWorldPos = wPt;
          if (this.draggedPointRef) {
            this.draggedPointRef.x = wPt.x;
            this.draggedPointRef.y = wPt.y;
          }
          this.requestRender();
        }
      });

      window.addEventListener('mouseup', () => {
        if (this.isPanning) {
          this.isPanning = false;
          this.panLastPos = null;
          if (vp) vp.style.cursor = (this.isPanMode || this.isSpacePressed) ? 'grab' : 'crosshair';
          return;
        }
        if (isMouseDown) {
          isMouseDown = false;
          if (this.activeWorldPos) {
            if (this.draggedPointRef) {
              this.onPointModified();
            } else {
              this.commitPoint(this.activeWorldPos);
            }
          }
          this.isInteracting = false;
          this.draggedPointRef = null;
          this.activeTouchPos = null;
          this.activeWorldPos = null;
          this.requestRender();
        }
      });
    }

    findNearbyPoint(wPt, threshold) {
      for (let i = this.measureHistory.length - 1; i >= 0; i--) {
        const m = this.measureHistory[i];
        if (Math.hypot(m.p2.x - wPt.x, m.p2.y - wPt.y) <= threshold) return m.p2;
        if (Math.hypot(m.p1.x - wPt.x, m.p1.y - wPt.y) <= threshold) return m.p1;
      }
      for (const p of this.refPoints) {
        if (Math.hypot(p.x - wPt.x, p.y - wPt.y) <= threshold) return p;
      }
      return null;
    }

    onPointModified() {
      const [z0, z1, z2] = this.getStaffInputs();
      if (this.refPoints.length === 3 && this.img) {
        this.math.calibrate(this.refPoints[0], this.refPoints[1], this.refPoints[2], z0, z1, z2, this.img.width, this.img.height);
      }
      this.recalculateHistory();
      this.showToast('점 위치가 수정되었습니다.');
    }

    commitPoint(pt) {
      if (this.state === 'CALIBRATE') {
        if (this.refPoints.length < 3) {
          this.refPoints.push({ x: pt.x, y: pt.y });

          if (this.refPoints.length === 3) {
            const [z0, z1, z2] = this.getStaffInputs();
            const ok = this.math.calibrate(this.refPoints[0], this.refPoints[1], this.refPoints[2], z0, z1, z2, this.img.width, this.img.height);

            if (ok) {
              this.state = 'MEASURE';
              this.updateStepBadge('2. 치수 측정');
              this.setGuide('✅ 보정 완료! 시설물 끝점 2개를 찍으세요 (우클릭/✋버튼: 화면 이동)');
            } else {
              alert('스타프 3개 점의 순서가 올바르지 않습니다. 아래 눈금부터 순서대로 다시 찍어주세요.');
              this.refPoints = [];
              this.updateCalibrationGuide();
            }
          } else {
            this.updateCalibrationGuide();
          }
        }
      } else if (this.state === 'MEASURE') {
        this.measurePoints.push({ x: pt.x, y: pt.y });

        if (this.measurePoints.length === 2) {
          const res = this.math.calculateMeasurement(this.measurePoints[0], this.measurePoints[1]);
          if (res) {
            this.currentResult = res;
            this.measureHistory.push({
              p1: this.measurePoints[0],
              p2: this.measurePoints[1],
              res: res
            });
            this.updateResultDisplay(res);
            this.renderHistoryChips();
            this.setGuide(`측정완료! 높이: ${res.vertical}m / 가로: ${res.horizontal}m (하단 [제원입력] 클릭 시 자동 기입)`);
          }
          this.measurePoints = [];
        } else {
          this.setGuide('📍 측정할 두 번째 끝점을 찍으세요.');
        }
      }
      this.requestRender();
    }

    undoLastPoint() {
      if (this.state === 'MEASURE') {
        if (this.measurePoints.length > 0) {
          this.measurePoints = [];
          this.setGuide('시설물의 끝점 2개를 터치하세요.');
        } else if (this.measureHistory.length > 0) {
          this.measureHistory.pop();
          if (this.measureHistory.length > 0) {
            const prev = this.measureHistory[this.measureHistory.length - 1];
            this.currentResult = prev.res;
            this.updateResultDisplay(prev.res);
          } else {
            this.currentResult = null;
            this.updateResultDisplay(null);
          }
          this.renderHistoryChips();
          this.showToast('마지막 측정이 취소되었습니다.');
        } else {
          this.startCalibration();
        }
      } else if (this.state === 'CALIBRATE') {
        if (this.refPoints.length > 0) {
          this.refPoints.pop();
          this.updateCalibrationGuide();
          this.showToast('스타프 점이 취소되었습니다.');
        }
      }
      this.requestRender();
    }

    updateCalibrationGuide() {
      const [z0, z1, z2] = this.getStaffInputs();
      const len = this.refPoints.length;
      if (len === 0) {
        this.setGuide(`📍 스타프 점 1 (${z0}m)을 찍으세요 (확대 후 우클릭/✋버튼으로 이동)`);
      } else if (len === 1) {
        this.setGuide(`📍 스타프 점 2 (${z1}m)를 찍으세요.`);
      } else if (len === 2) {
        this.setGuide(`📍 스타프 점 3 (${z2}m)를 찍으세요.`);
      }
    }

    updateStepBadge(text) {
      const badge = this.overlay.querySelector('#phm-step-badge');
      if (badge) badge.textContent = text;
    }

    setGuide(text) {
      const banner = this.overlay.querySelector('#phm-guide-banner');
      if (banner) banner.textContent = text;
    }

    updateResultDisplay(res) {
      const vEl = this.overlay.querySelector('#phm-res-v');
      const hEl = this.overlay.querySelector('#phm-res-h');
      if (!vEl || !hEl) return;

      if (res) {
        vEl.textContent = res.vertical.toFixed(2) + ' m';
        hEl.textContent = res.horizontal.toFixed(2) + ' m';
      } else {
        vEl.textContent = '0.00 m';
        hEl.textContent = '0.00 m';
      }
    }

    renderHistoryChips() {
      const box = this.overlay.querySelector('#phm-history-box');
      if (!box) return;
      box.innerHTML = '';

      this.measureHistory.forEach((m, idx) => {
        const chip = document.createElement('div');
        chip.className = 'phm-chip';
        chip.innerHTML = `<span>#${idx + 1} H:${m.res.vertical}m W:${m.res.horizontal}m</span>`;
        chip.onclick = () => {
          this.currentResult = m.res;
          this.updateResultDisplay(m.res);
          this.showToast(`#${idx + 1}번 측정 결과가 선택되었습니다.`);
        };
        box.appendChild(chip);
      });
    }

    copyToClipboard(type) {
      if (!this.currentResult) {
        this.showToast('먼저 치수를 측정해주세요.');
        return;
      }
      const val = type === 'v' ? this.currentResult.vertical : this.currentResult.horizontal;
      const strVal = String(val);

      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(strVal).then(() => {
          this.showToast(`[${type === 'v' ? '높이' : '가로'}] ${strVal}m 복사 완료!`);
        }).catch(() => {
          this.fallbackCopy(strVal, type);
        });
      } else {
        this.fallbackCopy(strVal, type);
      }
    }

    fallbackCopy(val, type) {
      const ta = document.createElement('textarea');
      ta.value = val;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        this.showToast(`[${type === 'v' ? '높이' : '가로'}] ${val}m 복사 완료!`);
      } catch (e) {
        prompt('수치를 복사하세요:', val);
      }
      document.body.removeChild(ta);
    }

    showToast(msg) {
      const toast = this.overlay.querySelector('#phm-toast');
      if (!toast) return;
      toast.textContent = msg;
      toast.classList.add('show');
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => toast.classList.remove('show'), 1800);
    }

    startCalibration() {
      this.state = 'CALIBRATE';
      this.refPoints = [];
      this.measurePoints = [];
      this.measureHistory = [];
      this.currentResult = null;
      this.updateResultDisplay(null);
      this.renderHistoryChips();
      this.updateStepBadge('1. 스타프 보정');
      this.updateCalibrationGuide();
      this.requestRender();
    }

    zoomAt(cx, cy, factor) {
      const newScale = Math.max(0.08, Math.min(20, this.transform.scale * factor));
      const actualFactor = newScale / this.transform.scale;
      this.transform.x = cx - (cx - this.transform.x) * actualFactor;
      this.transform.y = cy - (cy - this.transform.y) * actualFactor;
      this.transform.scale = newScale;
      this.requestRender();
    }

    screenToWorld(sx, sy) {
      return {
        x: (sx - this.transform.x) / this.transform.scale,
        y: (sy - this.transform.y) / this.transform.scale
      };
    }

    resizeCanvas() {
      const vp = this.overlay.querySelector('#phm-viewport');
      if (!vp || vp.clientWidth === 0 || vp.clientHeight === 0) return;
      this.canvas.width = vp.clientWidth;
      this.canvas.height = vp.clientHeight;
      this.requestRender();
    }

    fitToScreen() {
      if (!this.img) return;
      this.resizeCanvas();
      const cw = this.canvas.width;
      const ch = this.canvas.height;
      const iw = this.img.width;
      const ih = this.img.height;
      if (!cw || !ch || !iw || !ih) return;

      const scale = Math.min(cw / iw, ch / ih) * 0.95;
      this.transform.scale = scale;
      this.transform.x = (cw - iw * scale) / 2;
      this.transform.y = (ch - ih * scale) / 2;
      this.requestRender();
    }

    requestRender() {
      if (this.renderPending) return;
      this.renderPending = true;
      requestAnimationFrame(() => {
        this.renderPending = false;
        this.render();
      });
    }

    render() {
      const ctx = this.ctx;
      const cw = this.canvas.width;
      const ch = this.canvas.height;

      ctx.clearRect(0, 0, cw, ch);
      if (!this.img) return;

      ctx.save();
      ctx.translate(this.transform.x, this.transform.y);
      ctx.scale(this.transform.scale, this.transform.scale);

      ctx.drawImage(this.img, 0, 0);
      const rScale = 1 / this.transform.scale;

      for (const m of this.measureHistory) {
        this.drawMeasureLine(ctx, m.p1, m.p2, m.res, rScale);
      }

      if (this.state === 'MEASURE' && this.measurePoints.length === 1 && this.activeWorldPos) {
        this.drawMeasureLine(ctx, this.measurePoints[0], this.activeWorldPos, null, rScale, true);
      }

      if (this.refPoints.length > 0) {
        ctx.strokeStyle = '#3b82f6';
        ctx.lineWidth = 3 * rScale;
        ctx.setLineDash([6 * rScale, 4 * rScale]);
        ctx.beginPath();
        ctx.moveTo(this.refPoints[0].x, this.refPoints[0].y);
        for (let i = 1; i < this.refPoints.length; i++) {
          ctx.lineTo(this.refPoints[i].x, this.refPoints[i].y);
        }
        if (this.state === 'CALIBRATE' && this.refPoints.length < 3 && this.activeWorldPos) {
          ctx.lineTo(this.activeWorldPos.x, this.activeWorldPos.y);
        }
        ctx.stroke();
        ctx.setLineDash([]);

        const colors = ['#ef4444', '#eab308', '#22c55e'];
        const [z0, z1, z2] = this.getStaffInputs();
        const labels = [`${z0}m`, `${z1}m`, `${z2}m`];

        this.refPoints.forEach((p, idx) => {
          ctx.fillStyle = colors[idx] || '#3b82f6';
          ctx.beginPath();
          ctx.arc(p.x, p.y, 7 * rScale, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2 * rScale;
          ctx.stroke();

          ctx.font = `bold ${13 * rScale}px sans-serif`;
          ctx.fillStyle = '#ffffff';
          ctx.fillText(labels[idx], p.x + 10 * rScale, p.y + 4 * rScale);
        });
      }

      ctx.restore();

      if (this.isInteracting && !this.isPanning && this.activeTouchPos && this.activeWorldPos) {
        this.drawLoupe(ctx, this.activeTouchPos, this.activeWorldPos);
      }
    }

    drawMeasureLine(ctx, p1, p2, res, rScale, isPreview = false) {
      const dx = Math.abs(p2.x - p1.x);
      const dy = Math.abs(p2.y - p1.y);

      if (dx > 4 && dy > 4) {
        const corner = { x: p1.x, y: p2.y };
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
        ctx.lineWidth = 1.8 * rScale;
        ctx.setLineDash([4 * rScale, 4 * rScale]);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(corner.x, corner.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.strokeStyle = isPreview ? 'rgba(244, 63, 94, 0.65)' : '#f43f5e';
      ctx.lineWidth = (isPreview ? 2 : 3) * rScale;
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#f43f5e';
      ctx.lineWidth = 2 * rScale;
      [p1, p2].forEach(p => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 5 * rScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      });

      if (res && !isPreview) {
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        const txt = `H:${res.vertical}m | W:${res.horizontal}m`;
        const fSize = 13 * rScale;
        ctx.font = `bold ${fSize}px sans-serif`;
        const tWidth = ctx.measureText(txt).width;
        const pad = 4 * rScale;

        ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
        ctx.fillRect(midX - tWidth / 2 - pad, midY - fSize / 2 - pad, tWidth + pad * 2, fSize + pad * 2);
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 1 * rScale;
        ctx.strokeRect(midX - tWidth / 2 - pad, midY - fSize / 2 - pad, tWidth + pad * 2, fSize + pad * 2);

        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, midX, midY);
      }
    }

    drawLoupe(ctx, touchPos, worldPos) {
      const radius = 56;
      const loupeOffset = 85;
      const lx = touchPos.x;
      const ly = Math.max(radius + 10, touchPos.y - loupeOffset);
      const mag = 3.6;

      ctx.save();
      ctx.beginPath();
      ctx.arc(lx, ly, radius, 0, Math.PI * 2);
      ctx.clip();

      ctx.fillStyle = '#000';
      ctx.fill();

      const sW = (radius * 2) / mag;
      const sH = (radius * 2) / mag;
      const sX = worldPos.x - sW / 2;
      const sY = worldPos.y - sH / 2;

      ctx.drawImage(this.img, sX, sY, sW, sH, lx - radius, ly - radius, radius * 2, radius * 2);

      ctx.strokeStyle = 'rgba(239, 68, 68, 0.95)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(lx - radius, ly); ctx.lineTo(lx - 5, ly);
      ctx.moveTo(lx + 5, ly); ctx.lineTo(lx + radius, ly);
      ctx.moveTo(lx, ly - radius); ctx.lineTo(lx, ly - 5);
      ctx.moveTo(lx, ly + 5); ctx.lineTo(lx, ly + radius);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(lx, ly, 3, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(lx, ly, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    open(imageSource, onSaveCallback, options) {
      this.initDom();
      if (this.rawImageSrc) {
        URL.revokeObjectURL(this.rawImageSrc);
        this.rawImageSrc = null;
      }
      this.onSaveSubPhotoCallback = onSaveCallback || null;
      this.onApplyValueCallback = (options && typeof options.onApplyValue === 'function') ? options.onApplyValue : null;
      this.setPanMode(false);

      const img = new Image();
      img.onload = () => {
        const maxDim = 2400;
        let finalCanvas = null;

        if (img.width > maxDim || img.height > maxDim) {
          const ratio = Math.min(maxDim / img.width, maxDim / img.height);
          const nw = Math.round(img.width * ratio);
          const nh = Math.round(img.height * ratio);

          const off = document.createElement('canvas');
          off.width = nw;
          off.height = nh;
          const octx = off.getContext('2d');
          octx.drawImage(img, 0, 0, nw, nh);
          finalCanvas = off;
        }

        this.img = finalCanvas || img;
        this.overlay.style.display = 'flex';

        if (window.innerWidth <= 768) {
          this.overlay.style.left = '0px';
          this.overlay.style.top = '0px';
          this.overlay.style.width = '100vw';
          this.overlay.style.height = '100dvh';
        } else if (!this.overlay.style.width || this.overlay.style.width === '100vw') {
          this.overlay.style.width = '680px';
          this.overlay.style.height = '610px';
          this.overlay.style.left = '70px';
          this.overlay.style.top = '76px';
        }
        this.overlay.style.zIndex = '1008';

        this.startCalibration();
        setTimeout(() => {
          this.fitToScreen();
        }, 60);
      };

      if (typeof imageSource === 'string') {
        img.src = imageSource;
      } else if (imageSource instanceof Blob || imageSource instanceof File) {
        this.rawImageSrc = URL.createObjectURL(imageSource);
        img.src = this.rawImageSrc;
      }
    }

    close() {
      if (this.overlay) {
        this.overlay.style.display = 'none';
      }
      if (this.rawImageSrc) {
        URL.revokeObjectURL(this.rawImageSrc);
        this.rawImageSrc = null;
      }
      this.setPanMode(false);
      this.isSpacePressed = false;
      this.img = null;
    }

    saveAnnotatedPhoto() {
      if (!this.img || this.measureHistory.length === 0) {
        alert('먼저 치수를 1개 이상 측정한 후 저장해주세요.');
        return;
      }

      const iw = this.img.width;
      const ih = this.img.height;
      const offCanvas = document.createElement('canvas');
      offCanvas.width = iw;
      offCanvas.height = ih;
      const oCtx = offCanvas.getContext('2d');

      oCtx.drawImage(this.img, 0, 0);
      const exportScale = Math.max(1.0, Math.min(3.0, Math.max(iw, ih) / 1600));

      if (this.refPoints.length === 3) {
        oCtx.strokeStyle = '#3b82f6';
        oCtx.lineWidth = 4 * exportScale;
        oCtx.setLineDash([8 * exportScale, 5 * exportScale]);
        oCtx.beginPath();
        oCtx.moveTo(this.refPoints[0].x, this.refPoints[0].y);
        oCtx.lineTo(this.refPoints[1].x, this.refPoints[1].y);
        oCtx.lineTo(this.refPoints[2].x, this.refPoints[2].y);
        oCtx.stroke();
        oCtx.setLineDash([]);
      }

      for (const m of this.measureHistory) {
        this.drawMeasureLine(oCtx, m.p1, m.p2, m.res, exportScale);
      }

      offCanvas.toBlob((blob) => {
        if (!blob) return;
        if (typeof this.onSaveSubPhotoCallback === 'function') {
          this.onSaveSubPhotoCallback(blob);
          this.showToast('📸 치수사진이 서브사진으로 저장되었습니다!');
        } else {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = '치수실측_' + Date.now() + '.jpg';
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 5000);
          this.showToast('📸 치수사진이 다운로드되었습니다!');
        }
      }, 'image/jpeg', 0.9);
    }
  }

  global.PhotoMeasure = new PhotoMeasureModal();

})(window);
