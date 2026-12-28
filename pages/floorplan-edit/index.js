const { getDemoFloorplan } = require('../../utils/floorplan');
const { normalizeRawFloorplan, validateGeometry } = require('../../utils/floorplan-parser');
const { normalizeSceneSpec } = require('../../utils/scene-spec');
const {
  detectMirror,
  buildAmbiguityReport,
  applyRoomEdit,
  applyRoomResize,
  rebuildDerivedWalls,
} = require('../../utils/floorplan-ambiguity');
const { recognizeFloorplanDual } = require('../../utils/floorplan-recognizer');
const planStore = require('../../utils/plan-store');

const ENDPOINT_KEY = 'floorplan_vlm_endpoint';
const API_KEY_KEY = 'floorplan_vlm_api_key';
const MODEL_KEY = 'floorplan_vlm_model';
const DEFAULT_MODEL = 'deepseek-flash';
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
    endpoint: '',
    apiKey: '',
    model: DEFAULT_MODEL,
    settingsExpanded: false,
    imagePath: '',
    recognizing: false,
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
    this.loadSettings();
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

  /* ------------------------- 设置与识别 ------------------------- */

  loadSettings: function () {
    try {
      const endpoint =
        typeof wx !== 'undefined' && wx ? wx.getStorageSync(ENDPOINT_KEY) : '';
      const apiKey =
        typeof wx !== 'undefined' && wx ? wx.getStorageSync(API_KEY_KEY) : '';
      const model =
        typeof wx !== 'undefined' && wx ? wx.getStorageSync(MODEL_KEY) : '';
      this.setData({
        endpoint: typeof endpoint === 'string' ? endpoint : '',
        apiKey: typeof apiKey === 'string' ? apiKey : '',
        model:
          typeof model === 'string' && model.trim()
            ? model
            : DEFAULT_MODEL,
      });
    } catch (e) {
      this.setData({ endpoint: '', apiKey: '', model: DEFAULT_MODEL });
    }
  },

  persistSettings: function () {
    try {
      if (typeof wx === 'undefined' || !wx) return;
      wx.setStorageSync(ENDPOINT_KEY, this.data.endpoint || '');
      wx.setStorageSync(API_KEY_KEY, this.data.apiKey || '');
      wx.setStorageSync(MODEL_KEY, this.data.model || DEFAULT_MODEL);
    } catch (e) {
      // 本地存储失败时仅提示，不影响后续手动录入
    }
  },

  onToggleSettings: function () {
    this.setData({ settingsExpanded: !this.data.settingsExpanded });
  },

  onUseDeepSeekPreset: function () {
    this.setData({
      endpoint: 'https://api.deepseek.com/chat/completions',
      model: DEFAULT_MODEL,
      settingsExpanded: true,
    });
    this.persistSettings();
    this.showToast('已填好 DeepSeek 官方地址，请粘贴 API Key 后点开始识别');
  },

  onEndpointInput: function (e) {
    this.setData({ endpoint: e.detail.value || '' });
  },

  onModelInput: function (e) {
    this.setData({ model: e.detail.value || '' });
  },

  onApiKeyInput: function (e) {
    this.setData({ apiKey: e.detail.value || '' });
  },

  onSaveSettings: function () {
    this.persistSettings();
    this.showToast('设置已保存到本机');
  },

  onClearSettings: function () {
    this.setData({ endpoint: '', apiKey: '' });
    this.persistSettings();
    this.showToast('已清空识别服务设置');
  },

  onChooseImage: function () {
    const self = this;
    function picked(path) {
      if (!path) return;
      self.setData({ imagePath: path, recognizeError: '' });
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
    this.setData({ imagePath: '', recognizeError: '' });
  },

  onRecognize: function () {
    const self = this;
    if (!this.data.imagePath) {
      this.showToast('请先选择平面图图片');
      return;
    }
    const endpoint = String(this.data.endpoint || '').trim();
    if (!endpoint) {
      this.setData({
        settingsExpanded: true,
        recognizeError:
          '未配置识别服务端点：请展开「识别服务设置」，点「一键填入 DeepSeek 官方服务」并粘贴你的 API Key；或使用手动录入 / 载入示例户型',
      });
      this.showToast('请先配置识别服务，已为你展开设置');
      return;
    }
    if (this.data.recognizing) return;
    this.persistSettings();
    this.setData({ recognizing: true, recognizeError: '' });
    recognizeFloorplanDual({
      imagePath: this.data.imagePath,
      endpoint: endpoint,
      apiKey: this.data.apiKey || '',
      model: this.data.model || DEFAULT_MODEL,
      timeoutMs: 60000,
    })
      .then(function (res) {
        if (!res || !res.ok || !res.primary) {
          const msg = (res && res.error) || '识别失败';
          self.setData({ recognizing: false, recognizeError: msg });
          self.showToast('识别失败，已降级为手动录入');
          return;
        }
        self.spec = normalizeRawFloorplan(res.primary);
        self.primaryRaw = res.primary;
        self.secondaryRaw = res.secondary || null;
        self.crossCheck = res.crossCheck || null;
        self.currentVersionId = null;
        self.currentVersionName = '';
        self.setData({
          recognizing: false,
          selectedRoomId: null,
          currentVersionName: '',
        });
        self.updateDiffViews();
        self.refreshDerived();
        self.syncRoomsFromSpec();
        if (!res.secondary) {
          self.showToast('第二模型复核失败，已降级为单模型结果');
        } else {
          self.showToast('识别完成，请核对并修正');
        }
      })
      .catch(function (err) {
        const msg = err && err.message ? err.message : String(err);
        self.setData({ recognizing: false, recognizeError: msg });
        self.showToast('识别失败，已降级为手动录入');
      });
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

  getLayout: function () {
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
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.strokeRect(
      topLeft.x,
      topLeft.y,
      bounds.width * layout.scale,
      bounds.depth * layout.scale
    );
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
      ctx.fillRect(x1, y1, wpx, hpx);
      const selected = room.id === selectedId;
      ctx.strokeStyle = selected ? '#2563eb' : '#64748b';
      ctx.lineWidth = selected ? 2.5 : 1;
      ctx.strokeRect(x1, y1, wpx, hpx);
      if (wpx > 26 && hpx > 16) {
        ctx.fillStyle = '#1e293b';
        ctx.font =
          (selected ? 'bold ' : '') +
          (wpx > 70 ? 12 : 10) +
          'px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const label = String(room.name || room.id || '');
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
        ctx.fillStyle = '#2563eb';
        const rightMid = this.worldToCanvas(
          layout,
          room.x + room.width,
          room.y + room.depth / 2
        );
        ctx.fillRect(rightMid.x - 5, rightMid.y - 5, 10, 10);
        const bottomMid = this.worldToCanvas(
          layout,
          room.x + room.width / 2,
          room.y
        );
        ctx.fillRect(bottomMid.x - 5, bottomMid.y - 5, 10, 10);
      }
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

  onCanvasTouchStart: function (e) {
    if (!this.spec) return;
    const layout = this.getLayout();
    if (!layout) return;
    const pos = this.getTouchPoint(e);
    if (!pos) return;
    const world = this.canvasToWorld(layout, pos.x, pos.y);
    const rooms = Array.isArray(this.spec.rooms) ? this.spec.rooms : [];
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
    this.resizeDrag = null;
    if (!hit) {
      if (this.data.selectedRoomId !== null) {
        this.setData({ selectedRoomId: null });
        this.syncRoomsFromSpec();
        this.drawCanvas();
      }
      return;
    }
    if (this.data.selectedRoomId !== hit.id) {
      this.setData({ selectedRoomId: hit.id });
      this.syncRoomsFromSpec();
    }
    const bounds = layout.bounds;
    const rightX = layout.offX + (hit.x + hit.width) * layout.scale;
    const leftX = layout.offX + hit.x * layout.scale;
    const topY =
      layout.offY + (bounds.depth - (hit.y + hit.depth)) * layout.scale;
    const bottomY =
      layout.offY + (bounds.depth - hit.y) * layout.scale;
    const threshold = 16;
    const nearRight =
      Math.abs(pos.x - rightX) <= threshold &&
      pos.y >= topY - threshold &&
      pos.y <= bottomY + threshold;
    const nearBottom =
      Math.abs(pos.y - bottomY) <= threshold &&
      pos.x >= leftX - threshold &&
      pos.x <= rightX + threshold;
    if (
      nearRight &&
      (!nearBottom ||
        Math.abs(pos.x - rightX) <= Math.abs(pos.y - bottomY))
    ) {
      this.resizeDrag = { roomId: hit.id, edge: 'right' };
    } else if (nearBottom) {
      this.resizeDrag = { roomId: hit.id, edge: 'bottom' };
    }
    this.drawCanvas();
  },

  onCanvasTouchMove: function (e) {
    if (!this.resizeDrag) return;
    const layout = this.getLayout();
    if (!layout) return;
    const pos = this.getTouchPoint(e);
    if (!pos) return;
    const world = this.canvasToWorld(layout, pos.x, pos.y);
    const rawValue =
      this.resizeDrag.edge === 'right' ? world.x : world.y;
    const newValue = round2(rawValue);
    const next = applyRoomResize(
      this.spec,
      this.resizeDrag.roomId,
      this.resizeDrag.edge,
      newValue
    );
    if (!next) return;
    this.spec = next;
    this.refreshDerived();
    this.syncRoomsFromSpec();
    this.drawCanvas();
  },

  onCanvasTouchEnd: function () {
    this.resizeDrag = null;
  },
});
