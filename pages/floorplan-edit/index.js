const { getDemoFloorplan } = require('../../utils/floorplan');
const {
  normalizeRawFloorplan,
  validateGeometry,
  computeCoverage,
  fillFloorplanGaps,
  alignRoomsToBounds,
  reconcileCutouts,
  reconcileOutline,
} = require('../../utils/floorplan-parser');
const { normalizeSceneSpec } = require('../../utils/scene-spec');
const {
  detectMirror,
  buildAmbiguityReport,
  applyRoomEdit,
  applyRoomResizeFree,
  rebuildDerivedWalls,
} = require('../../utils/floorplan-ambiguity');
const { recognizeFloorplanAsync } = require('../../utils/floorplan-recognizer');
const { APP_CONFIG, getRecognizeEndpoint } = require('../../utils/app-config');
const planStore = require('../../utils/plan-store');

const SERVICE_UNAVAILABLE_MESSAGE =
  '识别服务暂不可用，可使用「载入示例户型」或手动录入继续';
const DEMO_CHAIN = {
  x: [2.3, 0.65, 2.65, 3.3, 0.9],
  y: [5.6, 2.2, 2.25, 3.35],
};
const ROOM_COLORS = [
  '#e6f0fa',
  '#f6e7d7',
  '#f1e8f7',
  '#f8eedb',
  '#e3f4f1',
  '#edf2e4',
  '#eef2f7',
  '#fbe9e7',
];

function round2(value) {
  const n = Number(value);
  if (!isFinite(n)) return 0;
  const r = Math.round((n + (n >= 0 ? 1e-9 : -1e-9)) * 100) / 100;
  return r === 0 ? 0 : r;
}

function formatNum2(value) {
  const n = Number(value);
  if (!isFinite(n)) return '0.00';
  return round2(n).toFixed(2);
}

function formatTime(ts) {
  const d = new Date(ts || Date.now());
  const pad = function (n) {
    return n < 10 ? '0' + n : '' + n;
  };
  return (
    d.getFullYear() +
    '-' +
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes())
  );
}

function formatDiffValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number') return formatNum2(value);
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    try {
      const text = JSON.stringify(value);
      return text.length > 70 ? text.slice(0, 67) + '...' : text;
    } catch (e) {
      return '—';
    }
  }
  if (typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      return text.length > 70 ? text.slice(0, 67) + '...' : text;
    } catch (e) {
      return '—';
    }
  }
  return String(value);
}

function buildDemoSpec() {
  const demo = getDemoFloorplan();
  const raw = {
    confidence: 0.95,
    bounds: {
      width: demo.bounds.width,
      depth: demo.bounds.depth,
      height: demo.bounds.height,
    },
    rooms: demo.rooms.map(function (room) {
      return {
        id: room.id,
        name: room.name,
        x: room.x,
        y: room.y,
        width: room.width,
        depth: room.depth,
        color: room.color,
      };
    }),
    dimensionChain: DEMO_CHAIN,
    meta: {
      name: demo.name,
      sourceNote: demo.sourceNote || '',
    },
  };
  return normalizeRawFloorplan(raw);
}

function buildManualSpec() {
  return normalizeRawFloorplan({
    confidence: 0.5,
    bounds: { width: 6, depth: 5, height: 2.9 },
    rooms: [
      {
        id: 'room-1',
        name: '房间 1',
        x: 0,
        y: 0,
        width: 6,
        depth: 5,
        color: ROOM_COLORS[0],
      },
    ],
    dimensionChain: { x: [6], y: [5] },
  });
}

Page({
  data: {
    imagePath: '',
    recognizing: false,
    recognizeStatus: '',
    recognizeElapsed: 0,
    recognizeError: '',
    rooms: [],
    selectedRoomId: null,
    issues: [],
    diffs: [],
    confidence: 0,
    confidencePercent: 0,
    confidenceLabel: '-',
    summary: '',
    readyToLoad: false,
    stats: { errors: 0, warnings: 0, infos: 0 },
    primaryConfidenceText: '',
    secondaryConfidenceText: '',
    chainText: '',
    versions: [],
    activeVersionId: '',
    versionName: '',
    currentVersionName: '',
    canvasReady: false,
    canvasZoomText: '100%',
    showUnderlay: false,
    boundsWidth: '',
    boundsDepth: '',
    cutoutMode: false,
    cutoutCount: 0,
    outlineVertexCount: 0,
    gapStats: { gapArea: 0, coverage: 1, cutoutArea: 0, totalArea: 0, envelopeArea: 0 },
  },

  onLoad: function () {
    this.spec = null;
    this.validation = null;
    this.report = null;
    this.crossCheck = null;
    this.primaryRaw = null;
    this.secondaryRaw = null;
    this.currentVersionId = null;
    this.currentVersionName = '';
    this.canvas = null;
    this.ctx = null;
    this.canvasWidth = 0;
    this.canvasHeight = 0;
    this.canvasRect = { left: 0, top: 0 };
    this.dpr = 2;
    this.layout = null;
    this.resizeDrag = null;
    this.roomDrag = null;
    this.panDrag = null;
    this.pinch = null;
    this.cutoutDrag = null;
    this.outlineDrag = null;
    this.canvasZoom = 1;
    this.canvasPanX = 0;
    this.canvasPanY = 0;
    this.underlayImage = null;
    this.underlayImageSrc = '';
    this.underlayReady = false;
    this.refreshVersions();
    const activeRes = planStore.getActiveFloorplanVersion();
    if (activeRes && activeRes.data) {
      if (this.restoreVersionRecord(activeRes.data, { silent: true })) return;
    }
    this.loadDemoFloorplan();
  },

  onReady: function () {
    this.initCanvas();
  },

  onShow: function () {
    this.refreshVersions();
    if (this.ctx) this.drawCanvas();
  },

  showToast: function (title) {
    if (typeof wx !== 'undefined' && wx && typeof wx.showToast === 'function') {
      wx.showToast({ title: title, icon: 'none' });
    }
  },

  /* ------------------------- 图片选择与识别 ------------------------- */

  onChooseImage: function () {
    const self = this;
    function picked(path) {
      if (!path) return;
      function apply(finalPath) {
        const chosen = finalPath || path;
        self.underlayImage = null;
        self.underlayImageSrc = '';
        self.underlayReady = false;
        self.lightImagePath = chosen;
        self.setData({ imagePath: chosen, recognizeError: '' });
        if (self.data.showUnderlay) self.loadUnderlayImage();
        // 为超时自动重试预生成轻量图（640px/q40），避免二次压缩等待
        compressAndApply(chosen, 40, 640, function (lightPath) {
          self.lightImagePath = lightPath || chosen;
        });
      }
      if (typeof wx.compressImage !== 'function') {
        apply(path);
        return;
      }
      function compressAndApply(src, quality, maxSide, onDone) {
        try {
          wx.compressImage({
            src: src,
            quality: quality,
            compressedWidth: maxSide,
            compressedHeight: maxSide,
            success: function (res) {
              onDone(res && res.tempFilePath ? res.tempFilePath : src);
            },
            fail: function () {
              onDone(src);
            },
          });
        } catch (e) {
          onDone(src);
        }
      }
      function getFileSize(filePath, cb) {
        try {
          const fsm =
            typeof wx.getFileSystemManager === 'function'
              ? wx.getFileSystemManager()
              : null;
          if (!fsm || typeof fsm.stat !== 'function') {
            cb(0);
            return;
          }
          fsm.stat({
            path: filePath,
            success: function (res) {
              const size =
                res && typeof res.size === 'number'
                  ? res.size
                  : res && res.stats && typeof res.stats.size === 'number'
                    ? res.stats.size
                    : 0;
              cb(size);
            },
            fail: function () {
              cb(0);
            },
          });
        } catch (e) {
          cb(0);
        }
      }
      // 两阶段识别需在同一张图上推理两次，单次须低于托管网关 60s 限时：
      // 首档压到 900px/q50，超过 220KB 再压到 760px/q45。
      compressAndApply(path, 50, 900, function (firstPath) {
        if (!firstPath || firstPath === path) {
          apply(path);
          return;
        }
        getFileSize(firstPath, function (size) {
          if (!(size > 220 * 1024)) {
            apply(firstPath);
            return;
          }
          compressAndApply(firstPath, 45, 760, function (secondPath) {
            apply(secondPath || firstPath);
          });
        });
      });
    }
    if (typeof wx === 'undefined' || !wx) {
      this.showToast('当前环境不支持选择图片');
      return;
    }
    if (typeof wx.chooseMedia === 'function') {
      wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: ['album', 'camera'],
        success: function (res) {
          const file = res && res.tempFiles && res.tempFiles[0];
          picked(file && (file.tempFilePath || file.path));
        },
        fail: function () {},
      });
    } else if (typeof wx.chooseImage === 'function') {
      wx.chooseImage({
        count: 1,
        sizeType: ['compressed'],
        sourceType: ['album', 'camera'],
        success: function (res) {
          picked(res && res.tempFilePaths && res.tempFilePaths[0]);
        },
        fail: function () {},
      });
    } else {
      this.showToast('当前环境不支持选择图片');
    }
  },

  onClearImage: function () {
    this.underlayImage = null;
    this.underlayImageSrc = '';
    this.underlayReady = false;
    this.setData({ imagePath: '', recognizeError: '' });
  },

  onRecognize: function () {
    const self = this;
    function failureMessage(errorText, stageText) {
      const text = String(errorText || '');
      const stage = stageText ? '（' + stageText.replace(/…$/, '') + '）' : '';
      if (/识别已取消/.test(text)) return '已取消识别';
      if (/识别连接中断/.test(text)) {
        return '识别连接中断，已自动停止（后台任务已取消）。可稍后重试，或点「载入示例户型 / 手动录入」继续。';
      }
      if (/504|网关超时|超时|timeout/i.test(text)) {
        return (
          '识别超时' + stage +
          '：已自动停止，未继续空等。可稍后重试，或点「载入示例户型 / 手动录入」继续。'
        );
      }
      if (/网络/.test(text)) {
        return (
          SERVICE_UNAVAILABLE_MESSAGE +
          '（网络未连通，请确认已加入合法域名后重新进入小程序）'
        );
      }
      if (/402|Insufficient Balance|余额|额度/i.test(text)) {
        return '识别服务额度不足，暂时无法识别，可使用「载入示例户型」或手动录入继续';
      }
      return SERVICE_UNAVAILABLE_MESSAGE + stage;
    }
    function finishRecognize() {
      if (self.recognizeTimer !== null) {
        clearInterval(self.recognizeTimer);
        self.recognizeTimer = null;
      }
      self.abortSignal = null;
      self.recognizeRequestTask = null;
      self.setData({ recognizing: false, recognizeStatus: '' });
    }
    if (!this.data.imagePath) {
      this.showToast('请先选择平面图图片');
      return;
    }
    if (this.data.recognizing) return;
    const abortSignal = { aborted: false };
    this.abortSignal = abortSignal;
    this.recognizeStartedAt = Date.now();
    this.recognizeTimer = setInterval(function () {
      self.setData({
        recognizeElapsed: Math.floor((Date.now() - self.recognizeStartedAt) / 1000),
      });
    }, 1000);
    this.setData({
      recognizing: true,
      recognizeStatus: '已提交识别任务，正在识别外墙轮廓与房间…',
      recognizeElapsed: 0,
      recognizeError: '',
    });
    recognizeFloorplanAsync({
      imagePath: this.data.imagePath,
      endpoint: getRecognizeEndpoint(),
      model: APP_CONFIG.recognizeModel,
      totalTimeoutMs: 240000,
      abortSignal: abortSignal,
      onRequestTask: function (task) {
        self.recognizeRequestTask = task;
      },
      onProgress: function (progress) {
        if (progress && progress.message) {
          self.setData({ recognizeStatus: progress.message });
        }
      },
    })
      .then(function (res) {
        const stageText = self.data.recognizeStatus;
        finishRecognize();
        if (!res || !res.ok || !res.raw) {
          self.setData({ recognizeError: failureMessage(res && res.error, stageText) });
          self.showToast('识别失败，已降级为手动录入');
          return;
        }
        const normalized = normalizeRawFloorplan(res.raw);
        const alignedResult = alignRoomsToBounds(normalized, {});
        const aligned = alignedResult.aligned === true;
        const alignedSpec = aligned ? alignedResult.spec : normalized;
        const filled = fillFloorplanGaps(alignedSpec);
        self.spec = filled.spec;
        self.primaryRaw = res.raw;
        self.secondaryRaw = null;
        self.crossCheck = null;
        self.currentVersionId = null;
        self.currentVersionName = '';
        self.setData({
          selectedRoomId: null,
          currentVersionName: '',
        });
        self.resetCanvasView();
        self.syncBoundsFromSpec();
        self.updateDiffViews();
        self.refreshDerived();
        self.syncRoomsFromSpec();
        const fixedCount = filled.filledCount + filled.mergedCount + filled.addedRooms;
        const vertices = Array.isArray(filled.spec.outline) ? filled.spec.outline.length : 0;
        const cutoutCount = Array.isArray(filled.spec.cutouts) ? filled.spec.cutouts.length : 0;
        self.showToast(
          '已定外轮廓（' + vertices + ' 顶点）并在轮廓内分割 ' +
            filled.spec.rooms.length + ' 个房间' +
            (cutoutCount > 0 ? '，保留 ' + cutoutCount + ' 处室外缺角' : '') +
            (fixedCount > 0 ? '，补齐 ' + fixedCount + ' 处室内空隙' : '') +
            (res.degraded ? '（内部分割已降级）' : '')
        );
      })
      .catch(function (err) {
        const stageText = self.data.recognizeStatus;
        finishRecognize();
        self.setData({
          recognizeError: failureMessage(err && err.message, stageText),
        });
        self.showToast('识别失败，已降级为手动录入');
      });
  },

  onCancelRecognize: function () {
    if (!this.data.recognizing) return;
    if (this.abortSignal) this.abortSignal.aborted = true;
    if (this.recognizeRequestTask && typeof this.recognizeRequestTask.abort === 'function') {
      try {
        this.recognizeRequestTask.abort();
      } catch (e) {}
    }
    this.setData({ recognizeError: '已取消识别' });
  },

  /* ------------------------- 示例 / 手动 / 版本 ------------------------- */

  loadDemoFloorplan: function () {
    this.spec = buildDemoSpec();
    this.crossCheck = null;
    this.primaryRaw = null;
    this.secondaryRaw = null;
    this.currentVersionId = null;
    this.currentVersionName = '';
    this.setData({
      diffs: [],
      selectedRoomId: null,
      currentVersionName: '',
    });
    this.resetCanvasView();
    this.syncBoundsFromSpec();
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
  },

  onLoadDemo: function () {
    this.loadDemoFloorplan();
    this.showToast('已载入示例户型');
  },

  onManualInput: function () {
    this.spec = buildManualSpec();
    this.crossCheck = null;
    this.primaryRaw = null;
    this.secondaryRaw = null;
    this.currentVersionId = null;
    this.currentVersionName = '';
    this.setData({
      diffs: [],
      selectedRoomId: null,
      currentVersionName: '',
    });
    this.resetCanvasView();
    this.syncBoundsFromSpec();
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
    this.showToast('已创建手动录入户型草稿');
  },

  restoreVersionRecord: function (record, opts) {
    if (!record || !record.spec) return false;
    let spec;
    try {
      spec = normalizeSceneSpec(record.spec);
    } catch (e) {
      return false;
    }
    if (!spec.bounds || !Array.isArray(spec.rooms) || spec.rooms.length === 0) {
      return false;
    }
    this.spec = spec;
    this.crossCheck = null;
    this.primaryRaw = null;
    this.secondaryRaw = null;
    this.currentVersionId = record.id || null;
    this.currentVersionName = record.name || '';
    this.setData({
      diffs: [],
      selectedRoomId: null,
      currentVersionName: this.currentVersionName,
    });
    this.resetCanvasView();
    this.syncBoundsFromSpec();
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
    if (!opts || !opts.silent) {
      this.showToast('已载入版本：' + (record.name || record.id));
    }
    return true;
  },

  refreshVersions: function () {
    const listRes = planStore.listFloorplanVersions();
    const list = listRes && Array.isArray(listRes.data) ? listRes.data : [];
    const activeRes = planStore.getActiveFloorplanVersion();
    const active = activeRes && activeRes.data ? activeRes.data : null;
    const activeId = active ? active.id : '';
    const self = this;
    const versions = list.map(function (item) {
      return {
        id: item.id,
        name: item.name || '未命名版本',
        summary: item.summary || '',
        timeText: formatTime(item.updatedAt || item.createdAt),
        isActive: item.id === activeId,
        isCurrent: item.id === self.currentVersionId,
      };
    });
    this.setData({ versions: versions, activeVersionId: activeId });
  },

  onVersionNameInput: function (e) {
    this.setData({ versionName: e.detail.value || '' });
  },

  onSaveVersion: function () {
    if (!this.spec) return;
    const name =
      String(this.data.versionName || '').trim() ||
      '平面图 ' + formatTime(Date.now());
    const res = planStore.saveFloorplanVersion({
      name: name,
      spec: this.spec,
      summary: this.data.summary || '',
    });
    if (res.error || !res.data) {
      this.showToast('版本保存失败，请重试');
      return;
    }
    this.currentVersionId = res.data.id;
    this.currentVersionName = res.data.name;
    this.setData({ versionName: '', currentVersionName: res.data.name });
    this.refreshVersions();
    this.showToast('已保存平面图版本');
  },

  onLoadVersion: function (e) {
    const id = e.currentTarget.dataset.id;
    const res = planStore.loadFloorplanVersion(id);
    if (res.error || !res.data) {
      this.showToast('版本不存在或已删除');
      return;
    }
    this.restoreVersionRecord(res.data);
    this.refreshVersions();
  },

  onDeleteVersion: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    const doDelete = function () {
      const res = planStore.deleteFloorplanVersion(id);
      if (res.error) {
        self.showToast('删除版本失败');
        return;
      }
      if (self.currentVersionId === id) {
        self.currentVersionId = null;
        self.currentVersionName = '';
        self.setData({ currentVersionName: '' });
      }
      self.refreshVersions();
      self.showToast('已删除版本');
    };
    if (typeof wx !== 'undefined' && wx && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '删除平面图版本',
        content: '确定删除这个版本吗？此操作不可恢复。',
        success: function (res) {
          if (res.confirm) doDelete();
        },
      });
    } else {
      doDelete();
    }
  },

  onLoadToMain: function () {
    if (!this.spec) return;
    if (!this.data.readyToLoad) {
      this.showToast('仍有错误未修正，暂不能载入主场景');
      return;
    }
    const name =
      this.currentVersionName ||
      String(this.data.versionName || '').trim() ||
      '平面图 ' + formatTime(Date.now());
    const saved = planStore.saveFloorplanVersion({
      id: this.currentVersionId || undefined,
      name: name,
      spec: this.spec,
      summary: this.data.summary || '',
    });
    if (saved.error || !saved.data) {
      this.showToast('保存当前修正版本失败，无法载入');
      return;
    }
    const activeRes = planStore.setActiveFloorplanVersion(saved.data.id);
    if (activeRes.error) {
      this.showToast('设置当前平面图失败，请重试');
      return;
    }
    this.currentVersionId = saved.data.id;
    this.currentVersionName = saved.data.name;
    this.setData({ currentVersionName: saved.data.name });
    this.refreshVersions();
    this.showToast('已载入主场景');
    if (typeof wx !== 'undefined' && wx && typeof wx.navigateBack === 'function') {
      wx.navigateBack({
        delta: 1,
        fail: function () {
          if (wx && typeof wx.reLaunch === 'function') {
            wx.reLaunch({ url: '/pages/index/index' });
          }
        },
      });
    }
  },

  /* ------------------------- 派生报告与差异显示 ------------------------- */

  updateDiffViews: function () {
    const diffs =
      this.crossCheck && Array.isArray(this.crossCheck.diffs)
        ? this.crossCheck.diffs
        : [];
    const views = diffs.map(function (diff, index) {
      const d = diff && typeof diff === 'object' ? diff : {};
      const severity = d.severity || 'medium';
      return {
        key: index + '_' + (d.field || ''),
        field: d.field || '',
        category: d.category || '',
        message: d.message || '两次识别结果不一致',
        severity: severity,
        severityText:
          severity === 'high'
            ? '高'
            : severity === 'medium'
              ? '中'
              : severity === 'low'
                ? '低'
                : '差异',
        primaryText: formatDiffValue(d.primary),
        secondaryText: formatDiffValue(d.secondary),
      };
    });
    this.setData({ diffs: views });
  },

  describeChain: function () {
    const chain = this.spec && this.spec.dimensionChain;
    if (!chain || typeof chain !== 'object') return '未提供尺寸链';
    function axisText(entry) {
      if (!Array.isArray(entry) || entry.length === 0) return '—';
      const nums = entry.map(function (v) {
        return round2(v);
      });
      const sum = round2(
        nums.reduce(function (acc, v) {
          return acc + v;
        }, 0)
      );
      return nums.join(' + ') + ' = ' + formatNum2(sum) + ' m';
    }
    return 'X: ' + axisText(chain.x) + '；Y: ' + axisText(chain.y);
  },

  refreshDerived: function () {
    if (!this.spec) return;
    let coverageInfo = { gapArea: 0, coverage: 1, totalArea: 0, gapBoxes: [] };
    try {
      coverageInfo = computeCoverage(this.spec);
    } catch (e) {
      // 覆盖率计算失败不影响主流程
    }
    this.gapInfo = coverageInfo;
    const validation = validateGeometry(this.spec);
    let crossForReport = null;
    if (
      this.crossCheck ||
      (this.primaryRaw && this.secondaryRaw)
    ) {
      crossForReport = Object.assign({}, this.crossCheck || {});
      if (this.primaryRaw && this.secondaryRaw) {
        crossForReport.primary = this.primaryRaw;
        crossForReport.secondary = this.secondaryRaw;
        try {
          crossForReport.mirror = detectMirror(this.primaryRaw, this.secondaryRaw);
        } catch (e) {
          // 忽略镜像检测异常，不影响其他校验
        }
      }
    }
    const report = buildAmbiguityReport(this.spec, validation, crossForReport);
    this.validation = validation;
    this.report = report;
    try {
      this.spec.sources.floorplan.status = report.readyToLoad
        ? 'validated'
        : 'needs_review';
    } catch (e) {
      // 忽略状态写回异常
    }
    const issueViews = report.issues.map(function (issue, index) {
      return Object.assign({}, issue, {
        key: index + '_' + issue.code,
        severityText:
          issue.severity === 'error'
            ? '错误'
            : issue.severity === 'warning'
              ? '警告'
              : '提示',
      });
    });
    const confidence = report.confidence;
    const confidenceLabel =
      confidence >= 0.75 ? '高' : confidence >= 0.5 ? '中' : '低';
    this.setData({
      issues: issueViews,
      confidence: confidence,
      confidencePercent: Math.round(confidence * 100),
      confidenceLabel: confidenceLabel,
      summary: report.summary,
      gapStats: {
        gapArea: coverageInfo.gapArea,
        coverage: coverageInfo.coverage,
        cutoutArea: coverageInfo.cutoutArea || 0,
        totalArea: coverageInfo.totalArea || 0,
        envelopeArea: coverageInfo.envelopeArea || 0,
      },
      cutoutCount: (coverageInfo.cutoutBoxes || []).length,
      outlineVertexCount:
        this.spec && Array.isArray(this.spec.outline) ? this.spec.outline.length : 0,
      readyToLoad: report.readyToLoad,
      stats: report.stats || { errors: 0, warnings: 0, infos: 0 },
      chainText: this.describeChain(),
      primaryConfidenceText:
        this.crossCheck && this.crossCheck.primaryConfidence !== undefined
          ? Math.round(this.crossCheck.primaryConfidence * 100) + '%'
          : '',
      secondaryConfidenceText:
        this.crossCheck && this.crossCheck.secondaryConfidence !== undefined
          ? Math.round(this.crossCheck.secondaryConfidence * 100) + '%'
          : '',
    });
    this.drawCanvas();
  },

  buildRoomsView: function () {
    const rooms =
      this.spec && Array.isArray(this.spec.rooms) ? this.spec.rooms : [];
    const diffSet = {};
    if (this.crossCheck && Array.isArray(this.crossCheck.diffs)) {
      this.crossCheck.diffs.forEach(function (diff) {
        if (diff && diff.field) diffSet[diff.field] = true;
      });
    }
    const selectedId = this.data.selectedRoomId;
    return rooms.map(function (room, index) {
      let hasDiff = false;
      Object.keys(diffSet).forEach(function (field) {
        if (
          field === 'rooms.' + room.id ||
          field.indexOf('rooms.' + room.id + '.') === 0
        ) {
          hasDiff = true;
        }
      });
      return {
        id: room.id,
        name: typeof room.name === 'string' ? room.name : '',
        x: formatNum2(room.x),
        y: formatNum2(room.y),
        width: formatNum2(room.width),
        depth: formatNum2(room.depth),
        color: room.color || ROOM_COLORS[index % ROOM_COLORS.length],
        selected: room.id === selectedId,
        hasDiff: hasDiff,
        index: index,
      };
    });
  },

  syncRoomsFromSpec: function () {
    this.setData({ rooms: this.buildRoomsView() });
  },

  findRoomIndex: function (id) {
    const rooms =
      this.spec && Array.isArray(this.spec.rooms) ? this.spec.rooms : [];
    for (let i = 0; i < rooms.length; i++) {
      if (rooms[i] && rooms[i].id === id) return i;
    }
    return -1;
  },

  /* ------------------------- 房间编辑 ------------------------- */

  onSelectRoom: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    this.setData({ selectedRoomId: id });
    this.syncRoomsFromSpec();
    this.drawCanvas();
  },

  onRoomFieldInput: function (e) {
    if (!this.spec) return;
    const id = e.currentTarget.dataset.id;
    const field = e.currentTarget.dataset.field;
    const value = e.detail.value;
    const index = this.findRoomIndex(id);
    if (index < 0) return;
    const rawPatch = {};
    rawPatch['rooms[' + index + '].' + field] = value;
    this.setData(rawPatch);
    let applied = false;
    if (field === 'name') {
      this.spec = applyRoomEdit(this.spec, id, { name: value });
      applied = true;
    } else {
      const trimmed = String(value === undefined || value === null ? '' : value).trim();
      if (trimmed !== '' && isFinite(Number(trimmed))) {
        const patch = {};
        patch[field] = Number(trimmed);
        this.spec = applyRoomEdit(this.spec, id, patch);
        applied = true;
      }
    }
    if (applied) this.refreshDerived();
  },

  onRoomFieldBlur: function () {
    this.syncRoomsFromSpec();
  },

  syncBoundsFromSpec: function () {
    const bounds = this.spec && this.spec.bounds;
    if (!bounds) {
      this.setData({ boundsWidth: '', boundsDepth: '' });
      return;
    }
    this.setData({
      boundsWidth: formatNum2(bounds.width),
      boundsDepth: formatNum2(bounds.depth),
    });
  },

  onBoundsInput: function (e) {
    if (!this.spec) return;
    const field = e && e.currentTarget && e.currentTarget.dataset
      ? e.currentTarget.dataset.field
      : '';
    if (field !== 'width' && field !== 'depth') return;
    const value = e && e.detail ? e.detail.value : '';
    if (field === 'width') this.setData({ boundsWidth: value });
    else this.setData({ boundsDepth: value });
    const text = String(value === undefined || value === null ? '' : value).trim();
    if (text === '') return;
    const n = Number(text);
    if (!isFinite(n) || !(n > 0)) return;
    const rounded = round2(n);
    if (!(rounded > 0)) return;
    const prev = this.spec;
    const bounds = Object.assign({}, prev.bounds || {});
    bounds[field] = rounded;
    const rooms = (Array.isArray(prev.rooms) ? prev.rooms : []).map(function (room) {
      return room && typeof room === 'object' ? Object.assign({}, room) : room;
    });
    this.spec = Object.assign({}, prev, { bounds: bounds, rooms: rooms });
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
  },

  onBoundsBlur: function () {
    this.syncBoundsFromSpec();
  },

  onAddRoom: function () {
    if (!this.spec) return;
    const bounds = this.spec.bounds;
    if (!bounds || !(bounds.width > 0) || !(bounds.depth > 0)) {
      this.showToast('外框尺寸无效，无法添加房间');
      return;
    }
    const rooms = Array.isArray(this.spec.rooms) ? this.spec.rooms : [];
    const usedIds = {};
    rooms.forEach(function (room) {
      if (room && room.id) usedIds[room.id] = true;
    });
    let n = rooms.length + 1;
    let id = 'room-' + n;
    while (usedIds[id]) {
      n += 1;
      id = 'room-' + n;
    }
    const defaultWidth = Math.min(
      bounds.width,
      Math.min(2, Math.max(0.5, round2(bounds.width / 2)))
    );
    const defaultDepth = Math.min(
      bounds.depth,
      Math.min(2, Math.max(0.5, round2(bounds.depth / 2)))
    );
    let candidate = null;
    const step = 0.25;
    const maxCols = Math.max(0, Math.floor((bounds.width - defaultWidth) / step + 1e-9));
    const maxRows = Math.max(0, Math.floor((bounds.depth - defaultDepth) / step + 1e-9));
    for (let iy = 0; iy <= maxRows && !candidate; iy++) {
      for (let ix = 0; ix <= maxCols && !candidate; ix++) {
        const rect = {
          x: round2(ix * step),
          y: round2(iy * step),
          width: round2(defaultWidth),
          depth: round2(defaultDepth),
        };
        let overlaps = false;
        for (let i = 0; i < rooms.length; i++) {
          const r = rooms[i];
          if (!r) continue;
          const ox =
            Math.min(rect.x + rect.width, r.x + r.width) -
            Math.max(rect.x, r.x);
          const oy =
            Math.min(rect.y + rect.depth, r.y + r.depth) -
            Math.max(rect.y, r.y);
          if (ox > 0.005 && oy > 0.005) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) candidate = rect;
      }
    }
    if (!candidate) {
      candidate = {
        x: 0,
        y: 0,
        width: Math.min(0.5, bounds.width),
        depth: Math.min(0.5, bounds.depth),
      };
    }
    const next = normalizeSceneSpec(this.spec);
    next.rooms.push({
      id: id,
      name: '房间 ' + (rooms.length + 1),
      x: round2(candidate.x),
      y: round2(candidate.y),
      width: round2(candidate.width),
      depth: round2(candidate.depth),
      color: ROOM_COLORS[rooms.length % ROOM_COLORS.length],
    });
    rebuildDerivedWalls(next);
    this.spec = next;
    this.setData({ selectedRoomId: id });
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
    this.showToast('已添加房间，可继续修改名称与尺寸');
  },

  deleteRoomById: function (id) {
    if (!this.spec || !id) return;
    const next = normalizeSceneSpec(this.spec);
    next.rooms = next.rooms.filter(function (room) {
      return room && room.id !== id;
    });
    rebuildDerivedWalls(next);
    this.spec = next;
    if (this.data.selectedRoomId === id) {
      this.setData({ selectedRoomId: null });
    }
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
  },

  onDeleteRoom: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!this.spec || !id) return;
    if (this.spec.rooms.length <= 1) {
      this.showToast('至少保留一个房间');
      return;
    }
    const self = this;
    if (typeof wx !== 'undefined' && wx && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '删除房间',
        content: '确定删除这个房间吗？',
        success: function (res) {
          if (res.confirm) self.deleteRoomById(id);
        },
      });
    } else {
      this.deleteRoomById(id);
    }
  },

  onDeleteSelectedRoom: function () {
    const id = this.data.selectedRoomId;
    if (!this.spec || !id) {
      this.showToast('请先点选一个分区');
      return;
    }
    if (this.spec.rooms.length <= 1) {
      this.showToast('至少保留一个房间');
      return;
    }
    this.deleteRoomById(id);
    this.showToast('已删除该分区');
  },

  onFillGaps: function () {
    if (!this.spec) return;
    const filled = fillFloorplanGaps(this.spec);
    this.spec = filled.spec;
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
    const fixedCount = filled.filledCount + filled.mergedCount + filled.addedRooms;
    if (fixedCount > 0) {
      this.showToast('已补齐 ' + fixedCount + ' 处室内空隙，室外缺角保持不变');
    } else {
      this.showToast('室内已铺满，无需填补');
    }
  },

  /* ------------------------- 室外缺角标注 ------------------------- */

  onToggleCutoutMode: function () {
    if (this.spec && Array.isArray(this.spec.outline) && this.spec.outline.length >= 3) {
      this.showToast('外墙轮廓模式：直接拖动蓝色顶点调整缺角即可');
      return;
    }
    const next = !this.data.cutoutMode;
    this.cutoutDrag = null;
    this.setData({ cutoutMode: next });
    this.drawCanvas();
    if (next) this.showToast('标缺角模式：拖动框选室外缺角，点已有缺角可取消');
  },

  onClearCutouts: function () {
    if (!this.spec) return;
    const next = normalizeSceneSpec(this.spec);
    if (Array.isArray(next.outline) && next.outline.length >= 3) {
      const b = next.bounds || { width: 0, depth: 0 };
      next.outline = [
        { x: 0, y: 0 },
        { x: round2(b.width), y: 0 },
        { x: round2(b.width), y: round2(b.depth) },
        { x: 0, y: round2(b.depth) },
      ];
      next.cutouts = [];
      this.spec = reconcileOutline(next).spec;
      this.cutoutDrag = null;
      this.refreshDerived();
      this.syncRoomsFromSpec();
      this.drawCanvas();
      this.showToast('已恢复矩形外框，拖动蓝色顶点可重新收进缺角');
      return;
    }
    next.cutouts = [];
    this.spec = next;
    this.cutoutDrag = null;
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
    this.showToast('已清除所有缺角标记');
  },

  addCutoutRect: function (rect) {
    if (!this.spec || !rect) return;
    const n = round2(rect.width);
    const d = round2(rect.depth);
    if (!(n >= 0.15) || !(d >= 0.15)) return;
    const next = normalizeSceneSpec(this.spec);
    const cutouts = Array.isArray(next.cutouts) ? next.cutouts.slice() : [];
    const bounds = next.bounds || { width: 0, depth: 0 };
    const x = round2(Math.max(0, Math.min(bounds.width - 0.05, rect.x)));
    const y = round2(Math.max(0, Math.min(bounds.depth - 0.05, rect.y)));
    const width = round2(Math.min(bounds.width - x, n));
    const depth = round2(Math.min(bounds.depth - y, d));
    cutouts.push({
      id: 'cutout-' + (cutouts.length + 1),
      x: x,
      y: y,
      width: width,
      depth: depth,
    });
    next.cutouts = cutouts;
    const reconciled = reconcileCutouts(next);
    this.spec = reconciled.spec;
    this.cutoutDrag = null;
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
    this.showToast(
      '已标为室外缺角，裁掉 ' +
        (reconciled.removedRooms + reconciled.clippedRooms) +
        ' 个误填房间'
    );
  },

  removeCutoutAt: function (world) {
    if (!this.spec || !world) return false;
    const cutouts = Array.isArray(this.spec.cutouts) ? this.spec.cutouts : [];
    for (let i = 0; i < cutouts.length; i++) {
      const c = cutouts[i];
      if (
        world.x >= c.x - 0.01 &&
        world.x <= c.x + c.width + 0.01 &&
        world.y >= c.y - 0.01 &&
        world.y <= c.y + c.depth + 0.01
      ) {
        const next = normalizeSceneSpec(this.spec);
        next.cutouts = next.cutouts.filter(function (item, idx) {
          return idx !== i;
        });
        this.spec = next;
        this.cutoutDrag = null;
        this.refreshDerived();
        this.syncRoomsFromSpec();
        this.drawCanvas();
        this.showToast('已取消该缺角标记');
        return true;
      }
    }
    return false;
  },

  onRecomputeChain: function () {
    if (!this.spec || !this.spec.bounds) return;
    const bounds = this.spec.bounds;
    const rooms = Array.isArray(this.spec.rooms) ? this.spec.rooms : [];
    function axisSegments(maxValue, coords) {
      const set = {};
      set[0] = true;
      set[round2(maxValue)] = true;
      coords.forEach(function (value) {
        const r = round2(value);
        if (r >= -1e-6 && r <= maxValue + 1e-6) set[r] = true;
      });
      const points = Object.keys(set)
        .map(function (key) {
          return round2(key);
        })
        .filter(function (value) {
          return isFinite(value) && value >= -1e-6 && value <= maxValue + 1e-6;
        })
        .sort(function (a, b) {
          return a - b;
        });
      const segments = [];
      for (let i = 1; i < points.length; i++) {
        const diff = round2(points[i] - points[i - 1]);
        if (diff > 0.005) segments.push(diff);
      }
      return segments;
    }
    const xs = [];
    const ys = [];
    rooms.forEach(function (room) {
      if (!room) return;
      if (isFinite(Number(room.x)) && isFinite(Number(room.width))) {
        xs.push(Number(room.x), Number(room.x) + Number(room.width));
      }
      if (isFinite(Number(room.y)) && isFinite(Number(room.depth))) {
        ys.push(Number(room.y), Number(room.y) + Number(room.depth));
      }
    });
    const next = normalizeSceneSpec(this.spec);
    next.dimensionChain = {
      x: axisSegments(bounds.width, xs),
      y: axisSegments(bounds.depth, ys),
    };
    this.spec = next;
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.showToast('已按当前房间边界重算尺寸链');
  },

  /* ------------------------- Canvas 2D 预览 ------------------------- */

  initCanvas: function () {
    const self = this;
    if (
      typeof wx === 'undefined' ||
      !wx ||
      typeof wx.createSelectorQuery !== 'function'
    ) {
      return;
    }
    const query = wx.createSelectorQuery().in(this);
    query
      .select('#fpCanvas')
      .fields({ node: true, size: true, rect: true })
      .exec(function (res) {
        const info = res && res[0];
        if (!info || !info.node) return;
        self.canvas = info.node;
        self.ctx = info.node.getContext('2d');
        self.canvasWidth = info.width || 0;
        self.canvasHeight = info.height || 0;
        self.canvasRect = info.rect || { left: 0, top: 0 };
        let dpr = 2;
        try {
          const win = wx.getWindowInfo
            ? wx.getWindowInfo()
            : wx.getSystemInfoSync
              ? wx.getSystemInfoSync()
              : null;
          dpr = (win && win.pixelRatio) || 2;
        } catch (e) {
          dpr = 2;
        }
        self.dpr = dpr;
        try {
          info.node.width = Math.round(self.canvasWidth * dpr);
          info.node.height = Math.round(self.canvasHeight * dpr);
        } catch (e) {
          // 忽略个别基础库的尺寸设置异常
        }
        self.setData({ canvasReady: true });
        self.drawCanvas();
      });
  },

  getFitLayout: function () {
    const bounds = this.spec && this.spec.bounds;
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    if (
      !bounds ||
      !(bounds.width > 0) ||
      !(bounds.depth > 0) ||
      !(width > 0) ||
      !(height > 0)
    ) {
      return null;
    }
    const pad = Math.max(12, Math.min(width, height) * 0.07);
    const scale = Math.min(
      (width - pad * 2) / bounds.width,
      (height - pad * 2) / bounds.depth
    );
    if (!(scale > 0)) return null;
    const offX = (width - bounds.width * scale) / 2;
    const offY = (height - bounds.depth * scale) / 2;
    return {
      scale: scale,
      offX: offX,
      offY: offY,
      bounds: bounds,
      width: width,
      height: height,
    };
  },

  getLayout: function () {
    const fit = this.getFitLayout();
    if (!fit) return null;
    const zoom = this.canvasZoom > 0 ? this.canvasZoom : 1;
    const panX = isFinite(Number(this.canvasPanX)) ? Number(this.canvasPanX) : 0;
    const panY = isFinite(Number(this.canvasPanY)) ? Number(this.canvasPanY) : 0;
    const scale = fit.scale * zoom;
    const offX = fit.offX + panX;
    const offY = fit.offY + panY;
    return {
      scale: scale,
      offX: offX,
      offY: offY,
      bounds: fit.bounds,
      width: fit.width,
      height: fit.height,
      zoom: zoom,
    };
  },

  resetCanvasView: function () {
    this.canvasZoom = 1;
    this.canvasPanX = 0;
    this.canvasPanY = 0;
    this.roomDrag = null;
    this.resizeDrag = null;
    this.panDrag = null;
    this.pinch = null;
    this.cutoutDrag = null;
    this.setData({
      canvasZoomText: '100%',
    });
  },

  setCanvasZoom: function (nextZoom, anchorCanvasX, anchorCanvasY) {
    const prevZoom = this.canvasZoom > 0 ? this.canvasZoom : 1;
    const clamped = Math.max(1, Math.min(8, Number(nextZoom) || 1));
    const fit = this.getFitLayout();
    const anchorX =
      typeof anchorCanvasX === 'number' && isFinite(anchorCanvasX)
        ? anchorCanvasX
        : this.canvasWidth / 2;
    const anchorY =
      typeof anchorCanvasY === 'number' && isFinite(anchorCanvasY)
        ? anchorCanvasY
        : this.canvasHeight / 2;
    if (fit) {
      const curOffX = fit.offX + (Number(this.canvasPanX) || 0);
      const curOffY = fit.offY + (Number(this.canvasPanY) || 0);
      const ratio = clamped / prevZoom;
      const nextOffX = anchorX - (anchorX - curOffX) * ratio;
      const nextOffY = anchorY - (anchorY - curOffY) * ratio;
      this.canvasZoom = clamped;
      this.canvasPanX = nextOffX - fit.offX;
      this.canvasPanY = nextOffY - fit.offY;
    } else {
      this.canvasZoom = clamped;
      if (clamped <= 1) {
        this.canvasPanX = 0;
        this.canvasPanY = 0;
      }
    }
    this.setData({
      canvasZoomText: Math.round(this.canvasZoom * 100) + '%',
    });
    this.drawCanvas();
  },

  onZoomIn: function () {
    this.setCanvasZoom((this.canvasZoom || 1) * 1.5);
  },

  onZoomOut: function () {
    this.setCanvasZoom((this.canvasZoom || 1) / 1.5);
  },

  onZoomReset: function () {
    this.canvasZoom = 1;
    this.canvasPanX = 0;
    this.canvasPanY = 0;
    this.setData({ canvasZoomText: '100%' });
    this.drawCanvas();
  },

  loadUnderlayImage: function () {
    const path = this.data && this.data.imagePath;
    if (!path) return;
    if (
      this.underlayImage &&
      this.underlayImageSrc === path &&
      this.underlayReady
    ) {
      return;
    }
    const self = this;
    try {
      let img = null;
      if (this.canvas && typeof this.canvas.createImage === 'function') {
        img = this.canvas.createImage();
      } else if (
        typeof wx !== 'undefined' &&
        wx &&
        typeof wx.createImage === 'function'
      ) {
        img = wx.createImage();
      }
      if (!img) return;
      this.underlayImage = img;
      this.underlayImageSrc = path;
      this.underlayReady = false;
      img.onload = function () {
        self.underlayReady = true;
        self.drawCanvas();
      };
      img.onerror = function () {
        self.underlayReady = false;
      };
      img.src = path;
    } catch (e) {
      this.underlayImage = null;
      this.underlayImageSrc = '';
      this.underlayReady = false;
    }
  },

  onToggleUnderlay: function () {
    const next = !this.data.showUnderlay;
    this.setData({ showUnderlay: next });
    if (next) {
      if (!this.data.imagePath) {
        this.showToast('请先选择平面图图片作为底图');
      } else {
        this.loadUnderlayImage();
      }
    }
    this.drawCanvas();
  },

  worldToCanvas: function (layout, x, y) {
    return {
      x: layout.offX + x * layout.scale,
      y: layout.offY + (layout.bounds.depth - y) * layout.scale,
    };
  },

  canvasToWorld: function (layout, x, y) {
    return {
      x: (x - layout.offX) / layout.scale,
      y: layout.bounds.depth - (y - layout.offY) / layout.scale,
    };
  },

  getResizeHandles: function (layout, room) {
    if (!layout || !room) return [];
    const midX = room.x + room.width / 2;
    const midY = room.y + room.depth / 2;
    return [
      { edge: 'left', point: this.worldToCanvas(layout, room.x, midY) },
      {
        edge: 'right',
        point: this.worldToCanvas(layout, room.x + room.width, midY),
      },
      {
        edge: 'top',
        point: this.worldToCanvas(layout, midX, room.y + room.depth),
      },
      { edge: 'bottom', point: this.worldToCanvas(layout, midX, room.y) },
    ];
  },

  hitResizeHandle: function (layout, room, pos, threshold) {
    if (!layout || !room || !pos) return null;
    const maxDist = typeof threshold === 'number' ? threshold : 24;
    const handles = this.getResizeHandles(layout, room);
    let bestEdge = null;
    let bestDist = Infinity;
    for (let i = 0; i < handles.length; i++) {
      const p = handles[i].point;
      const dx = pos.x - p.x;
      const dy = pos.y - p.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= maxDist && dist < bestDist) {
        bestDist = dist;
        bestEdge = handles[i].edge;
      }
    }
    return bestEdge;
  },

  drawCanvas: function () {
    const ctx = this.ctx;
    if (!ctx) return;
    const width = this.canvasWidth;
    const height = this.canvasHeight;
    if (!(width > 0) || !(height > 0)) return;
    try {
      ctx.setTransform(this.dpr || 1, 0, 0, this.dpr || 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 0, width, height);
    } catch (e) {
      return;
    }
    const rooms =
      this.spec && Array.isArray(this.spec.rooms) ? this.spec.rooms : [];
    const layout = this.getLayout();
    this.layout = layout;
    if (!layout) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        rooms.length > 0 ? '外框尺寸无效，无法预览' : '暂无房间分区，请载入示例户型或手动添加',
        width / 2,
        height / 2
      );
      return;
    }
    const bounds = layout.bounds;
    const topLeft = this.worldToCanvas(layout, 0, bounds.depth);
    const underlayVisible = !!(
      this.data.showUnderlay &&
      this.underlayImage &&
      this.underlayReady
    );
    if (underlayVisible) {
      try {
        ctx.save();
        ctx.globalAlpha = 0.3;
        ctx.drawImage(
          this.underlayImage,
          topLeft.x,
          topLeft.y,
          bounds.width * layout.scale,
          bounds.depth * layout.scale
        );
        ctx.restore();
      } catch (e) {
        try {
          ctx.restore();
        } catch (e2) {
          // 忽略恢复画布状态异常
        }
      }
    }
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.strokeRect(
      topLeft.x,
      topLeft.y,
      bounds.width * layout.scale,
      bounds.depth * layout.scale
    );
    // 灰色交叉斜线：室外缺角（cutouts，不属于房子）；红色斜线：室内未覆盖空隙
    try {
      const gapInfo = this.gapInfo || computeCoverage(this.spec);
      const cutoutBoxes = gapInfo.cutoutBoxes || [];
      for (let c = 0; c < cutoutBoxes.length; c++) {
        const cut = cutoutBoxes[c];
        const cx = layout.offX + cut.x * layout.scale;
        const cy =
          layout.offY + (bounds.depth - (cut.y + cut.depth)) * layout.scale;
        const cw = cut.width * layout.scale;
        const ch = cut.depth * layout.scale;
        ctx.save();
        ctx.fillStyle = 'rgba(148, 163, 184, 0.18)';
        ctx.fillRect(cx, cy, cw, ch);
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(cx, cy, cw, ch);
        ctx.clip();
        for (let s = -ch; s < cw + ch; s += 9) {
          ctx.moveTo(cx + s, cy + ch);
          ctx.lineTo(cx + s + ch, cy);
          ctx.moveTo(cx + s, cy);
          ctx.lineTo(cx + s + ch, cy + ch);
        }
        ctx.stroke();
        ctx.restore();
        ctx.save();
        ctx.strokeStyle = '#64748b';
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.4;
        ctx.strokeRect(cx, cy, cw, ch);
        ctx.restore();
        if (cw > 44 && ch > 22) {
          ctx.fillStyle = '#475569';
          ctx.font = '10px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('缺角（室外）', cx + cw / 2, cy + ch / 2 - 6);
          ctx.fillText(formatNum2(cut.area) + '㎡', cx + cw / 2, cy + ch / 2 + 7);
        }
      }
      const gapBoxes = gapInfo.gapBoxes || [];
      for (let g = 0; g < gapBoxes.length; g++) {
        const gap = gapBoxes[g];
        if (!(gap.area > 0.02)) continue;
        const gx = layout.offX + gap.x * layout.scale;
        const gy =
          layout.offY + (bounds.depth - (gap.y + gap.depth)) * layout.scale;
        const gw = gap.width * layout.scale;
        const gh = gap.depth * layout.scale;
        ctx.save();
        ctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
        ctx.fillRect(gx, gy, gw, gh);
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.75)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(gx, gy, gw, gh);
        ctx.clip();
        for (let s = -gh; s < gw + gh; s += 10) {
          ctx.moveTo(gx + s, gy + gh);
          ctx.lineTo(gx + s + gh, gy);
        }
        ctx.stroke();
        ctx.restore();
        if (gw > 44 && gh > 22) {
          ctx.fillStyle = '#b91c1c';
          ctx.font = '10px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('室内空隙', gx + gw / 2, gy + gh / 2 - 6);
          ctx.fillText(formatNum2(gap.area) + '㎡', gx + gw / 2, gy + gh / 2 + 7);
        }
      }
    } catch (e) {
      try { ctx.restore(); } catch (e2) {}
    }
    if (rooms.length === 0) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('暂无房间分区，请载入示例户型或手动添加', width / 2, height / 2);
      return;
    }
    const selectedId = this.data.selectedRoomId;
    for (let i = 0; i < rooms.length; i++) {
      const room = rooms[i];
      if (
        !room ||
        !isFinite(Number(room.x)) ||
        !isFinite(Number(room.y)) ||
        !isFinite(Number(room.width)) ||
        !isFinite(Number(room.depth))
      ) {
        continue;
      }
      const x1 = layout.offX + room.x * layout.scale;
      const y1 =
        layout.offY + (bounds.depth - (room.y + room.depth)) * layout.scale;
      const wpx = room.width * layout.scale;
      const hpx = room.depth * layout.scale;
      if (!(wpx > 0) || !(hpx > 0)) continue;
      ctx.fillStyle =
        room.color || ROOM_COLORS[i % ROOM_COLORS.length] || '#e6f0fa';
      if (underlayVisible) {
        try {
          ctx.save();
          ctx.globalAlpha = 0.55;
          ctx.fillRect(x1, y1, wpx, hpx);
          ctx.restore();
        } catch (e) {
          try {
            ctx.restore();
          } catch (e2) {
            // 忽略恢复画布状态异常
          }
        }
      } else {
        ctx.fillRect(x1, y1, wpx, hpx);
      }
      const selected = room.id === selectedId;
      ctx.strokeStyle = selected ? '#2563eb' : '#64748b';
      ctx.lineWidth = selected ? 2.5 : 1;
      ctx.strokeRect(x1, y1, wpx, hpx);
      if (wpx > 26 && hpx > 16) {
        const rawName = typeof room.name === 'string' ? room.name : '';
        const unnamed = rawName.trim() === '';
        const label = unnamed ? '（未命名）' : rawName;
        ctx.fillStyle = unnamed ? '#94a3b8' : '#1e293b';
        ctx.font =
          (selected ? 'bold ' : '') +
          (wpx > 70 ? 12 : 10) +
          'px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x1 + wpx / 2, y1 + hpx / 2 - (hpx > 36 ? 7 : 0));
        if (hpx > 36) {
          ctx.fillStyle = '#475569';
          ctx.font = '10px sans-serif';
          ctx.fillText(
            formatNum2(room.width) + '×' + formatNum2(room.depth) + 'm',
            x1 + wpx / 2,
            y1 + hpx / 2 + 9
          );
        }
      }
      if (selected) {
        const handles = this.getResizeHandles(layout, room);
        for (let h = 0; h < handles.length; h++) {
          const p = handles[h].point;
          const half = 9;
          ctx.fillStyle = '#2563eb';
          ctx.fillRect(p.x - half, p.y - half, 18, 18);
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.strokeRect(p.x - half + 1, p.y - half + 1, 16, 16);
        }
      }
    }
    // 外轮廓多边形（第一真值）：粗蓝线 + 可拖动顶点
    const outline = this.spec && Array.isArray(this.spec.outline) ? this.spec.outline : [];
    if (outline.length >= 3) {
      ctx.save();
      ctx.beginPath();
      for (let v = 0; v < outline.length; v++) {
        const vx = layout.offX + outline[v].x * layout.scale;
        const vy = layout.offY + (bounds.depth - outline[v].y) * layout.scale;
        if (v === 0) ctx.moveTo(vx, vy);
        else ctx.lineTo(vx, vy);
      }
      ctx.closePath();
      ctx.strokeStyle = '#1d4ed8';
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.restore();
      for (let v = 0; v < outline.length; v++) {
        const vx = layout.offX + outline[v].x * layout.scale;
        const vy = layout.offY + (bounds.depth - outline[v].y) * layout.scale;
        ctx.save();
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#1d4ed8';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(vx, vy, 6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }
    if (this.cutoutDrag && this.cutoutDrag.startWorld && this.cutoutDrag.endWorld) {
      const a = this.cutoutDrag.startWorld;
      const b = this.cutoutDrag.endWorld;
      const x1 = layout.offX + Math.min(a.x, b.x) * layout.scale;
      const y1 = layout.offY + (bounds.depth - Math.max(a.y, b.y)) * layout.scale;
      const w = Math.abs(b.x - a.x) * layout.scale;
      const h = Math.abs(b.y - a.y) * layout.scale;
      ctx.save();
      ctx.fillStyle = 'rgba(100, 116, 139, 0.2)';
      ctx.fillRect(x1, y1, w, h);
      ctx.strokeStyle = '#475569';
      ctx.setLineDash([5, 3]);
      ctx.lineWidth = 2;
      ctx.strokeRect(x1, y1, w, h);
      ctx.restore();
    }
  },

  getTouchPoint: function (e) {
    const list =
      e && e.touches && e.touches.length
        ? e.touches
        : e && e.changedTouches
          ? e.changedTouches
          : null;
    const touch = list && list[0];
    if (!touch) return null;
    if (typeof touch.x === 'number' && typeof touch.y === 'number') {
      return { x: touch.x, y: touch.y };
    }
    if (typeof touch.clientX === 'number') {
      return {
        x: touch.clientX - (this.canvasRect ? this.canvasRect.left : 0),
        y: touch.clientY - (this.canvasRect ? this.canvasRect.top : 0),
      };
    }
    return null;
  },

  getTouchPoints: function (e) {
    const list = e && e.touches && e.touches.length ? e.touches : null;
    if (!list) return [];
    const out = [];
    const rect = this.canvasRect || { left: 0, top: 0 };
    for (let i = 0; i < list.length; i++) {
      const touch = list[i];
      if (!touch) continue;
      if (typeof touch.x === 'number' && typeof touch.y === 'number') {
        out.push({ x: touch.x, y: touch.y });
      } else if (typeof touch.clientX === 'number') {
        out.push({
          x: touch.clientX - (rect.left || 0),
          y: touch.clientY - (rect.top || 0),
        });
      }
    }
    return out;
  },

  hitOutlineVertex: function (layout, pos) {
    const outline = this.spec && Array.isArray(this.spec.outline) ? this.spec.outline : [];
    const bounds = this.spec && this.spec.bounds ? this.spec.bounds : { depth: 0 };
    for (let i = 0; i < outline.length; i++) {
      const vx = layout.offX + outline[i].x * layout.scale;
      const vy = layout.offY + (bounds.depth - outline[i].y) * layout.scale;
      const dx = pos.x - vx;
      const dy = pos.y - vy;
      if (dx * dx + dy * dy <= 22 * 22) return i;
    }
    return -1;
  },

  startPinchFromTouches: function (points) {
    if (!points || points.length < 2) return false;
    const layout = this.getLayout();
    if (!layout) return false;
    const p1 = points[0];
    const p2 = points[1];
    const dx = p1.x - p2.x;
    const dy = p1.y - p2.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (!(dist > 0)) return false;
    const midX = (p1.x + p2.x) / 2;
    const midY = (p1.y + p2.y) / 2;
    this.roomDrag = null;
    this.resizeDrag = null;
    this.panDrag = null;
    this.outlineDrag = null;
    this.pinch = {
      startDist: dist,
      startZoom: this.canvasZoom > 0 ? this.canvasZoom : 1,
      startWorld: this.canvasToWorld(layout, midX, midY),
    };
    return true;
  },

  updatePinchFromTouches: function (points) {
    if (!this.pinch || !points || points.length < 2) return false;
    const fit = this.getFitLayout();
    if (!fit || !(this.pinch.startDist > 0)) return false;
    const p1 = points[0];
    const p2 = points[1];
    const dx = p1.x - p2.x;
    const dy = p1.y - p2.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    let z = (this.pinch.startZoom || 1) * (dist / this.pinch.startDist);
    z = Math.max(1, Math.min(8, z));
    const midX = (p1.x + p2.x) / 2;
    const midY = (p1.y + p2.y) / 2;
    const scale = fit.scale * z;
    const world = this.pinch.startWorld;
    this.canvasZoom = z;
    this.canvasPanX = midX - fit.offX - world.x * scale;
    this.canvasPanY =
      midY - fit.offY - (fit.bounds.depth - world.y) * scale;
    this.setData({
      canvasZoomText: Math.round(z * 100) + '%',
    });
    this.drawCanvas();
    return true;
  },

  onCanvasTouchStart: function (e) {
    if (!this.spec) return;
    const layout = this.getLayout();
    if (!layout) return;
    if (e && e.touches && e.touches.length >= 2) {
      this.startPinchFromTouches(this.getTouchPoints(e));
      return;
    }
    this.pinch = null;
    const pos = this.getTouchPoint(e);
    if (!pos) return;
    this.resizeDrag = null;
    this.roomDrag = null;
    this.panDrag = null;
    this.cutoutDrag = null;
    this.outlineDrag = null;
    const selectedId = this.data.selectedRoomId;
    const world = this.canvasToWorld(layout, pos.x, pos.y);
    if (this.data.cutoutMode) {
      this.cutoutDrag = { startWorld: world, endWorld: world };
      return;
    }
    // 0) 外轮廓顶点优先命中（拖动即可修正缺角，自动裁掉越界房间）
    const outlineIndex = this.hitOutlineVertex(layout, pos);
    if (outlineIndex >= 0) {
      this.outlineDrag = { index: outlineIndex, moved: false };
      this.drawCanvas();
      return;
    }
    const rooms = Array.isArray(this.spec.rooms) ? this.spec.rooms : [];

    // 1) 选中的房间：先判断是否点中四条边的 18px 手柄（命中阈值 24px）
    let selectedRoom = null;
    for (let i = 0; i < rooms.length; i++) {
      if (rooms[i] && rooms[i].id === selectedId) {
        selectedRoom = rooms[i];
        break;
      }
    }
    if (selectedRoom) {
      const edge = this.hitResizeHandle(layout, selectedRoom, pos, 24);
      if (edge) {
        this.resizeDrag = { roomId: selectedRoom.id, edge: edge };
        this.drawCanvas();
        return;
      }
    }

    // 2) 点选房间（从上层到下层）
    let hit = null;
    for (let i = rooms.length - 1; i >= 0; i--) {
      const room = rooms[i];
      if (!room) continue;
      if (
        world.x >= room.x - 0.01 &&
        world.x <= room.x + room.width + 0.01 &&
        world.y >= room.y - 0.01 &&
        world.y <= room.y + room.depth + 0.01
      ) {
        hit = room;
        break;
      }
    }
    if (!hit) {
      // 3) 空白区域：单指拖动平移画布
      this.panDrag = {
        startCanvasX: pos.x,
        startCanvasY: pos.y,
        origPanX: Number(this.canvasPanX) || 0,
        origPanY: Number(this.canvasPanY) || 0,
      };
      if (this.data.selectedRoomId !== null) {
        this.setData({ selectedRoomId: null });
        this.syncRoomsFromSpec();
      }
      this.drawCanvas();
      return;
    }
    if (selectedId !== hit.id) {
      this.setData({ selectedRoomId: hit.id });
      this.syncRoomsFromSpec();
      this.drawCanvas();
      return;
    }

    // 4) 已选中的房间内部（且未点中手柄）：开始拖动房间位置
    this.roomDrag = {
      roomId: hit.id,
      startWorld: world,
      origX: hit.x,
      origY: hit.y,
    };
    this.drawCanvas();
  },

  onCanvasTouchMove: function (e) {
    if (!this.spec) return;
    const touchCount = e && e.touches ? e.touches.length : 0;
    if (this.pinch) {
      if (touchCount >= 2) {
        const points = this.getTouchPoints(e);
        if (this.updatePinchFromTouches(points)) return;
      }
      this.pinch = null;
      if (touchCount < 2) return;
    }
    if (this.cutoutDrag && touchCount < 2) {
      const layout0 = this.getLayout();
      const pos0 = this.getTouchPoint(e);
      if (layout0 && pos0) {
        this.cutoutDrag.endWorld = this.canvasToWorld(layout0, pos0.x, pos0.y);
        this.drawCanvas();
      }
      return;
    }
    if (touchCount >= 2) {
      if (this.startPinchFromTouches(this.getTouchPoints(e))) return;
    }
    const layout = this.getLayout();
    if (!layout) return;
    const pos = this.getTouchPoint(e);
    if (!pos) return;

    if (this.outlineDrag && touchCount < 2) {
      const world = this.canvasToWorld(layout, pos.x, pos.y);
      const b = this.spec.bounds || { width: 0, depth: 0 };
      const next = normalizeSceneSpec(this.spec);
      const pts = next.outline.slice();
      pts[this.outlineDrag.index] = {
        x: round2(Math.max(0, Math.min(b.width, world.x))),
        y: round2(Math.max(0, Math.min(b.depth, world.y))),
      };
      next.outline = pts;
      const reconciled = reconcileOutline(next);
      if (reconciled.spec.outline && reconciled.spec.outline.length >= 3) {
        this.spec = reconciled.spec;
        this.outlineDrag.moved = true;
        this.refreshDerived();
        this.syncRoomsFromSpec();
        this.drawCanvas();
      }
      return;
    }

    if (this.panDrag) {
      this.canvasPanX =
        this.panDrag.origPanX + (pos.x - this.panDrag.startCanvasX);
      this.canvasPanY =
        this.panDrag.origPanY + (pos.y - this.panDrag.startCanvasY);
      this.drawCanvas();
      return;
    }

    if (this.roomDrag) {
      const world = this.canvasToWorld(layout, pos.x, pos.y);
      const nextX = round2(
        this.roomDrag.origX + (world.x - this.roomDrag.startWorld.x)
      );
      const nextY = round2(
        this.roomDrag.origY + (world.y - this.roomDrag.startWorld.y)
      );
      const roomId = this.roomDrag.roomId;
      const prevSpec = this.spec;
      const prevRooms = Array.isArray(prevSpec.rooms) ? prevSpec.rooms : [];
      const nextRooms = prevRooms.map(function (room) {
        if (!room || typeof room !== 'object') return room;
        if (room.id !== roomId) return Object.assign({}, room);
        return Object.assign({}, room, { x: nextX, y: nextY });
      });
      const nextSpec = Object.assign({}, prevSpec, {
        bounds: Object.assign({}, prevSpec.bounds || {}),
        rooms: nextRooms,
      });
      this.spec = applyRoomEdit(nextSpec, roomId, { x: nextX, y: nextY });
      this.refreshDerived();
      this.syncRoomsFromSpec();
      this.drawCanvas();
      return;
    }

    if (this.resizeDrag) {
      const world = this.canvasToWorld(layout, pos.x, pos.y);
      const edge = this.resizeDrag.edge;
      const rawValue = edge === 'right' || edge === 'left' ? world.x : world.y;
      const newValue = round2(rawValue);
      const next = applyRoomResizeFree(
        this.spec,
        this.resizeDrag.roomId,
        edge,
        newValue
      );
      if (!next) return;
      this.spec = next;
      this.refreshDerived();
      this.syncRoomsFromSpec();
      this.drawCanvas();
    }
  },

  onCanvasTouchEnd: function (e) {
    const remaining = e && e.touches ? e.touches.length : 0;
    if (remaining >= 2) return;
    if (this.cutoutDrag) {
      const a = this.cutoutDrag.startWorld;
      const b = this.cutoutDrag.endWorld || a;
      const rect = {
        x: round2(Math.min(a.x, b.x)),
        y: round2(Math.min(a.y, b.y)),
        width: round2(Math.abs(b.x - a.x)),
        depth: round2(Math.abs(b.y - a.y)),
      };
      this.cutoutDrag = null;
      if (rect.width >= 0.15 && rect.depth >= 0.15) {
        this.addCutoutRect(rect);
      } else if (!this.removeCutoutAt(a)) {
        let hitGap = null;
        const boxes = (this.gapInfo && this.gapInfo.gapBoxes) || [];
        for (let i = 0; i < boxes.length; i++) {
          const g = boxes[i];
          if (
            a.x >= g.x - 0.01 &&
            a.x <= g.x + g.width + 0.01 &&
            a.y >= g.y - 0.01 &&
            a.y <= g.y + g.depth + 0.01
          ) {
            hitGap = g;
            break;
          }
        }
        if (hitGap) {
          this.addCutoutRect(hitGap);
        } else {
          this.drawCanvas();
          this.showToast('拖动框选室外缺角，或点选红色空隙 / 已有缺角');
        }
      }
      return;
    }
    this.pinch = null;
    this.resizeDrag = null;
    this.roomDrag = null;
    this.panDrag = null;
    const moved = !!(this.outlineDrag && this.outlineDrag.moved);
    this.outlineDrag = null;
    if (moved) this.showToast('外轮廓顶点已更新，房间已按新轮廓裁切');
  },
});
