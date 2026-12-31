const { CATALOG, getModel, getItemDimensions, formatSize } = require('../../utils/models');
const { reconstructRoom, reconstructObject } = require('../../utils/reconstruction');
const { checkPlacement, pointInOBB } = require('../../utils/geometry');
const { getDemoFloorplan, checkFloorplanPlacement, getRoomAt } = require('../../utils/floorplan');
const { createRenderer } = require('../../utils/renderer');
const { loadModel, createFallbackMesh } = require('../../utils/glb-loader');
const planStore = require('../../utils/plan-store');
const { isPlacementValid, resolvePlacement, findFreeSpot } = require('../../utils/placement-guard');
const { toFloorplan } = require('../../utils/scene-spec');
const { recognizePhotoItems } = require('../../utils/photo-recognizer');
const {
  normalizeAnchor,
  normalizePalette,
  yawFromPoints,
  buildPhotoItems,
  applyPaletteToFloorplan,
  wallColorsFromPalette,
} = require('../../utils/photo-anchors');
const { APP_CONFIG, getRecognizeEndpoint } = require('../../utils/app-config');

const DEMO = getDemoFloorplan();

const PRESETS = [
  { name: '小卧室', width: 3.2, depth: 3.8, height: 2.8 },
  { name: '标准卧室', width: 3.6, depth: 4.2, height: 2.8 },
  { name: '客厅', width: 4.5, depth: 5.4, height: 2.9 },
  { name: '书房', width: 2.8, depth: 3.2, height: 2.8 },
];

const CATEGORY_ROOM_PREF = {
  '客厅': ['起居室', '活动室'],
  '餐厅': ['餐厅'],
  '卧室': ['卧室(下)', '卧室(上)'],
  '书房': ['活动室', '卧室(上)'],
};

function isMiniProgramRuntime() {
  return typeof wx !== 'undefined' && wx && (typeof wx.getSystemInfoSync === 'function' || typeof wx.getWindowInfo === 'function');
}

function pickFloorplanRoom(fp, model, dims) {
  const rooms = (fp && fp.rooms) || [];
  if (!rooms.length) return null;
  const width = dims && dims.width ? dims.width : 0;
  const depth = dims && dims.depth ? dims.depth : 0;
  const fits = function (room) {
    return width <= room.width + 0.001 && depth <= room.depth + 0.001;
  };
  const preference = (model && CATEGORY_ROOM_PREF[model.category]) || [];
  let chosen = null;
  for (let i = 0; i < preference.length && !chosen; i++) {
    for (let j = 0; j < rooms.length; j++) {
      if (rooms[j].name === preference[i] && fits(rooms[j])) {
        chosen = rooms[j];
        break;
      }
    }
  }
  if (!chosen) {
    for (let i = 0; i < rooms.length; i++) {
      if (!fits(rooms[i])) continue;
      if (!chosen || rooms[i].width * rooms[i].depth > chosen.width * chosen.depth) {
        chosen = rooms[i];
      }
    }
  }
  if (!chosen) {
    for (let i = 0; i < rooms.length; i++) {
      if (!chosen || rooms[i].width * rooms[i].depth > chosen.width * chosen.depth) {
        chosen = rooms[i];
      }
    }
  }
  return {
    x: chosen.x + chosen.width / 2,
    y: chosen.y + chosen.depth / 2,
  };
}

Page({
  data: {
    room: Object.assign({}, DEMO.bounds),
    roomInput: { width: '9.80', depth: '13.40', height: '2.90' },
    presets: PRESETS,
    catalog: CATALOG,
    filteredCatalog: CATALOG,
    categories: ['全部', '客厅', '餐厅', '卧室', '书房'],
    activeCategory: '全部',
    viewMode: 'iso',
    panelTab: 'furniture',
    panelCollapsed: false,
    floorplanName: DEMO.name,
    appBuildTag: 'v13-photo-camera',
    anchorMode: '',
    anchorDraft: null,
    anchors: [],
    photoViewId: '',
    photoViewAnchor: null,
    cameraAnchorId: '',
    cameraTitle: '',
    photoRecognizing: false,
    photoStatus: '',
    photoElapsed: 0,
    photoError: '',
    photoPaletteEnabled: true,
    selectedId: null,
    selectedItem: null,
    hasIssues: false,
    statusHeadline: '房间已就绪，从下方家具库添加家具',
    issueList: [],
    issueExpanded: false,
    savedCount: 0,
    savedPlans: [],
  },

  onLoad: function (options) {
    this.room = { width: 4.2, depth: 3.6, height: 2.8 };
    this.items = [];
    this.floorplan = null;
    this.meshes = {};
    this.selectedId = null;
    this.placement = null;
    this.renderer = null;
    this.dragItem = null;
    this.dragOffset = { x: 0, y: 0 };
    this.panStart = null;
    this.lastPinch = null;
    this.canvasLeft = 0;
    this.canvasTop = 0;
    this.anchors = [];
    this.anchorDraft = null;
    this.directionDrag = false;
    this.photoPalette = null;
    this.photoAbortSignal = null;
    this.photoRequestTask = null;
    this.photoTimer = null;
    this.photoStartedAt = 0;
    this.anchorImages = {};
    this.lastStatusSig = '';
    this.refreshSaved();
    if (options && options.planId) {
      const res = planStore.getPlan(options.planId);
      if (res.data) {
        this._skipActiveFloorplanOnce = true;
        this.applyPlanData(res.data);
        return;
      }
    }
    // 真实小程序运行时默认载入平面图 Demo；Node 冒烟测试桩无小程序运行时 API 时保留单房间初值
    if (this.applyActiveFloorplan()) {
      this.setData({ appBuildTag: 'v13-photo-camera' });
    } else if (isMiniProgramRuntime() || (typeof wx !== 'undefined' && wx && typeof wx.createSelectorQuery === 'function')) {
      this.loadDemoFloorplan();
      this.setData({ appBuildTag: 'v13-photo-camera' });
    } else {
      this.room = { width: 4.2, depth: 3.6, height: 2.8 };
      this.items = [];
      this.floorplan = null;
      this.setData({
        room: this.room,
        roomInput: { width: '4.20', depth: '3.60', height: '2.80' },
        floorplanName: '',
        appBuildTag: '',
      });
    }
  },

  onShow: function () {
    if (this._skipActiveFloorplanOnce) {
      this._skipActiveFloorplanOnce = false;
      return;
    }
    if (this.applyActiveFloorplan()) return;
    if (this.floorplan || this.room) return;
    if (
      typeof wx !== 'undefined' &&
      wx &&
      (typeof wx.getSystemInfoSync === 'function' ||
        typeof wx.getWindowInfo === 'function')
    ) {
      this.loadDemoFloorplan();
      this.setData({ appBuildTag: 'v13-photo-camera' });
    }
  },

  applyActiveFloorplan: function () {
    if (typeof wx === 'undefined' || !wx) return false;
    const activeRes = planStore.getActiveFloorplanVersion();
    const active = activeRes && activeRes.data ? activeRes.data : null;
    if (!active || !active.id) return false;
    const stamp = active.id + '@' + (active.updatedAt || active.createdAt || '');
    if (
      this._activeFloorplanStamp === stamp &&
      this.floorplan &&
      this.floorplan.id === active.id
    ) {
      return true;
    }
    const loaded = planStore.loadFloorplanVersion(active.id);
    if (!loaded || loaded.error || !loaded.data || !loaded.data.spec) return false;
    let fp;
    try {
      fp = toFloorplan(loaded.data.spec);
    } catch (e) {
      return false;
    }
    if (!fp || !fp.bounds || !Array.isArray(fp.rooms) || fp.rooms.length === 0) {
      return false;
    }
    const bounds = {
      width: Number(fp.bounds.width),
      depth: Number(fp.bounds.depth),
      height: Number(fp.bounds.height),
    };
    if (
      !(Number.isFinite(bounds.width) && bounds.width > 0) ||
      !(Number.isFinite(bounds.depth) && bounds.depth > 0)
    ) {
      return false;
    }
    if (!(Number.isFinite(bounds.height) && bounds.height > 0)) {
      bounds.height = 2.9;
    }
    fp.id = active.id;
    fp.name = loaded.data.name || fp.name || '修正平面图';
    // 过滤既有 demo 家具（或当前家具），保证不穿墙/不跨分区；无合法项则保持空列表
    const sourceItems = this.floorplan
      ? (this.items || [])
      : (getDemoFloorplan().demoItems || []);
    const candidates = sourceItems.map(function (item) {
      return JSON.parse(JSON.stringify(item));
    });
    const validItems = candidates.filter(function (item) {
      return isPlacementValid(item, [], bounds, fp, getItemDimensions);
    });
    this.floorplan = fp;
    this.room = bounds;
    this.items = validItems;
    this.selectedId = null;
    this._activeFloorplanStamp = stamp;
    this.lastStatusSig = '';
    this.setData({
      floorplanName: loaded.data.name || fp.name || '修正平面图',
      appBuildTag: 'v13-photo-camera',
      room: this.room,
      roomInput: {
        width: formatSize(this.room.width),
        depth: formatSize(this.room.depth),
        height: formatSize(this.room.height),
      },
      selectedId: null,
      selectedItem: null,
    });
    if (this.renderer) {
      this.renderer.fitToRoom(this.room, false);
      this.redraw();
    }
    return true;
  },

  loadDemoFloorplan: function () {
    const demo = getDemoFloorplan();
    this.floorplan = demo;
    this.room = {
      width: demo.bounds.width,
      depth: demo.bounds.depth,
      height: demo.bounds.height,
    };
    this.items = JSON.parse(JSON.stringify(demo.demoItems || []));
    this.selectedId = null;
    this.lastStatusSig = '';
    this.setData({
      floorplanName: demo.name,
      appBuildTag: 'v13-photo-camera',
      room: this.room,
      roomInput: {
        width: formatSize(this.room.width),
        depth: formatSize(this.room.depth),
        height: formatSize(this.room.height),
      },
      selectedId: null,
      selectedItem: null,
    });
    if (this.renderer) {
      this.renderer.fitToRoom(this.room, false);
    }
    this.redraw();
  },

  onLoadDemoFloorplan: function () {
    this.loadDemoFloorplan();
    if (typeof wx !== 'undefined' && wx.showToast) {
      wx.showToast({ title: '已载入平面图 Demo', icon: 'none' });
    }
  },

  onUseSingleRoom: function () {
    if (!this.floorplan) {
      if (typeof wx !== 'undefined' && wx.showToast) {
        wx.showToast({ title: '当前已是单房间模式', icon: 'none' });
      }
      return;
    }
    this.floorplan = null;
    this.selectedId = null;
    this.lastStatusSig = '';
    this.setData({ floorplanName: '', selectedId: null, selectedItem: null });
    if (this.renderer) {
      this.renderer.fitToRoom(this.room, false);
    }
    this.redraw();
    if (typeof wx !== 'undefined' && wx.showToast) {
      wx.showToast({ title: '已切回单房间模式', icon: 'none' });
    }
  },

  onReady: function () {
    const self = this;
    const query = wx.createSelectorQuery().in(this);
    query.select('#scene').fields({ node: true, size: true, rect: true }).exec(function (res) {
      const info = res && res[0];
      if (!info || !info.node) return;
      self.canvas = info.node;
      self.ctx = info.node.getContext('2d');
      self.canvasLeft = info.rect ? info.rect.left : 0;
      self.canvasTop = info.rect ? info.rect.top : 0;
      let dpr = 2;
      try {
        const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
        dpr = win.pixelRatio || 2;
      } catch (e) {
        dpr = 2;
      }
      self.renderer = createRenderer(self.canvas, self.ctx, info.width, info.height);
      self.renderer.setViewport(info.width, info.height, dpr);
      self.renderer.fitToRoom(self.room, false);
      self.loadMeshes();
      self.redraw();
    });
  },

  onShareAppMessage: function () {
    const room = this.room;
    const count = this.items.length;
    return {
      title: '家具尺寸助手：' + formatSize(room.width) + '×' + formatSize(room.depth) + 'm 房间摆放了 ' + count + ' 件家具，帮我看看放不放得下',
      path: '/pages/index/index',
    };
  },

  loadMeshes: function () {
    const self = this;
    const tasks = CATALOG.map(function (model) {
      return loadModel(model.mesh).then(function (mesh) {
        self.meshes[model.id] = mesh || createFallbackMesh(model, model.color);
      });
    });
    Promise.all(tasks).then(function () {
      self.redraw();
    });
  },

  refreshSaved: function () {
    const res = planStore.listPlans();
    const plans = res.data || [];
    this.setData({
      savedPlans: plans.slice(0, 5),
      savedCount: plans.length,
    });
  },

  applyPlanData: function (plan) {
    this.floorplan = null;
    this.room = {
      width: Number(plan.room.width),
      depth: Number(plan.room.depth),
      height: Number(plan.room.height),
    };
    this.items = (plan.items || []).map(function (it) { return Object.assign({}, it); });
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      const resolved = resolvePlacement(
        it,
        it.x,
        it.y,
        this.items,
        this.room,
        this.floorplan,
        getItemDimensions
      );
      if (resolved) {
        it.x = resolved.x;
        it.y = resolved.y;
      }
    }
    this.selectedId = null;
    this.anchors = (plan.anchors || []).map(function (a) { return normalizeAnchor(a); });
    this.photoPalette = plan.photoPalette ? normalizePalette(plan.photoPalette) : null;
    this.anchorDraft = null;
    this.anchorImages = {};
    this.setData({
      floorplanName: '',
      anchors: this.anchors.map(this.anchorListItemView.bind(this)),
      photoViewId: '',
      photoViewAnchor: null,
      anchorMode: '',
      anchorDraft: null,
      room: this.room,
      roomInput: {
        width: formatSize(this.room.width),
        depth: formatSize(this.room.depth),
        height: formatSize(this.room.height),
      },
      selectedId: null,
    });
    if (this.renderer) {
      this.renderer.fitToRoom(this.room, false);
      this.redraw();
    }
  },

  buildSelectedInfo: function () {
    if (!this.selectedId) return null;
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      if (it.id !== this.selectedId) continue;
      const model = getModel(it.modelId);
      const dims = getItemDimensions(it);
      if (!model || !dims) return null;
      const clearance = this.placement && this.placement.clearances
        ? this.placement.clearances[it.id]
        : 0;
      return {
        id: it.id,
        name: it.name,
        width: formatSize(dims.width),
        depth: formatSize(dims.depth),
        rotation: it.rotation || 0,
        clearance: formatSize(Math.max(0, clearance)),
      };
    }
    return null;
  },

  redraw: function () {
    if (!this.renderer) return;
    const placement = this.floorplan
      ? checkFloorplanPlacement(this.items, this.floorplan, getItemDimensions)
      : checkPlacement(this.items, this.room, getItemDimensions);
    this.placement = placement;
    const issues = placement.issues || [];
    let headline;
    if (this.items.length === 0) {
      headline = this.floorplan
        ? '户型已就绪，从下方家具库添加家具'
        : '房间已就绪，从下方家具库添加家具';
    } else if (placement.valid) {
      headline = '尺寸匹配 · ' + this.items.length + ' 件家具均可放下';
    } else {
      headline = '发现 ' + issues.length + ' 处尺寸冲突 · ' + issues[0].message;
    }
    const selected = this.buildSelectedInfo();
    const sig = JSON.stringify([headline, selected, issues.length]);
    if (sig !== this.lastStatusSig) {
      this.lastStatusSig = sig;
      this.setData({
        hasIssues: !placement.valid,
        statusHeadline: headline,
        issueList: issues.slice(0, 5),
        selectedItem: selected,
      });
    }
    const wallTone = this.photoPaletteEnabled && this.photoPalette
      ? wallColorsFromPalette(this.photoPalette)
      : {};
    let anchorCamera = null;
    if (this.data.cameraAnchorId) {
      let camAnchor = null;
      if (this.anchorDraft && this.anchorDraft.id === this.data.cameraAnchorId) {
        camAnchor = this.anchorDraft;
      } else {
        for (let i = 0; i < this.anchors.length; i++) {
          if (this.anchors[i].id === this.data.cameraAnchorId) {
            camAnchor = this.anchors[i];
            break;
          }
        }
      }
      const camImg = this.anchorImages[this.data.cameraAnchorId];
      if (camAnchor && camImg) {
        anchorCamera = { anchor: camAnchor, image: camImg };
      }
    }
    this.renderer.render({
      room: this.room,
      floorplan: this.floorplan,
      items: this.items,
      meshes: this.meshes,
      selectedId: this.selectedId,
      itemStatus: placement.itemStatus,
      anchors: this.anchors,
      anchorDraft: this.anchorDraft,
      activeAnchorId: this.data.cameraAnchorId || '',
      anchorImages: this.anchorImages,
      anchorCamera: anchorCamera,
      wallColor: wallTone.wallColor,
      innerWallColor: wallTone.innerWallColor,
    });
  },

  getTouchPos: function (e, index) {
    const list = e.touches && e.touches.length ? e.touches : e.changedTouches;
    const t = list && list[index];
    if (!t) return null;
    if (typeof t.x === 'number' && typeof t.y === 'number') {
      return { x: t.x, y: t.y };
    }
    return { x: t.clientX - this.canvasLeft, y: t.clientY - this.canvasTop };
  },

  onTouchStart: function (e) {
    if (!this.renderer) return;
    if (this.data.cameraAnchorId) {
      if (e.touches && e.touches.length === 1) {
        const tap = this.getTouchPos(e, 0);
        const hitId = tap && this.renderer.pickCameraItem
          ? this.renderer.pickCameraItem(tap.x, tap.y)
          : null;
        if (hitId) {
          this.selectedId = hitId;
          this.setData({ selectedId: hitId });
          this.redraw();
        }
      }
      return;
    }
    if (e.touches && e.touches.length >= 2) {
      const p1 = this.getTouchPos(e, 0);
      const p2 = this.getTouchPos(e, 1);
      if (p1 && p2) {
        this.lastPinch = {
          dist: Math.sqrt(Math.pow(p2.x - p1.x, 2) + Math.pow(p2.y - p1.y, 2)),
          angle: Math.atan2(p2.y - p1.y, p2.x - p1.x),
        };
      }
      this.dragItem = null;
      this.panStart = null;
      return;
    }
    const pos = this.getTouchPos(e, 0);
    if (!pos) return;
    const world = this.renderer.screenToWorld(pos.x, pos.y);
    if (this.data.anchorMode === 'pick') {
      const cx = Math.max(0.2, Math.min(this.room.width - 0.2, world.x));
      const cy = Math.max(0.2, Math.min(this.room.depth - 0.2, world.y));
      this.anchorDraft = normalizeAnchor({ x: cx, y: cy, z: 1.5, yaw: 0 });
      this.setData({
        anchorDraft: this.anchorDraftView(),
        anchorMode: 'direction',
        photoError: '',
      });
      this.redraw();
      return;
    }
    if (this.data.anchorMode === 'direction' && this.anchorDraft) {
      this.directionDrag = true;
      this.updateAnchorDirection(world);
      return;
    }
    let hit = null;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      const dims = getItemDimensions(it);
      if (dims && pointInOBB(world.x, world.y, it, dims)) {
        hit = it;
        break;
      }
    }
    this.selectedId = hit ? hit.id : null;
    this.setData({ selectedId: this.selectedId, issueExpanded: false });
    if (hit) {
      this.dragItem = hit;
      this.dragOffset = { x: hit.x - world.x, y: hit.y - world.y };
    } else {
      this.panStart = { sx: pos.x, sy: pos.y, panX: this.renderer.state.panX, panY: this.renderer.state.panY };
    }
    this.redraw();
  },

  onTouchMove: function (e) {
    if (!this.renderer) return;
    if (this.data.cameraAnchorId) return;
    if (e.touches && e.touches.length >= 2) {
      const p1 = this.getTouchPos(e, 0);
      const p2 = this.getTouchPos(e, 1);
      if (p1 && p2) {
        const dist = Math.sqrt(Math.pow(p2.x - p1.x, 2) + Math.pow(p2.y - p1.y, 2));
        const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x);
        if (this.lastPinch && this.lastPinch.dist > 5) {
          this.renderer.zoomBy(dist / this.lastPinch.dist);
          let delta = (angle - this.lastPinch.angle) * 180 / Math.PI;
          if (delta > 180) delta -= 360;
          if (delta < -180) delta += 360;
          this.renderer.rotateView(delta);
        }
        this.lastPinch = { dist: dist, angle: angle };
        this.redraw();
      }
      return;
    }
    const pos = this.getTouchPos(e, 0);
    if (!pos) return;
    if (this.data.anchorMode === 'direction' && this.directionDrag && this.anchorDraft) {
      this.updateAnchorDirection(this.renderer.screenToWorld(pos.x, pos.y));
      return;
    }
    if (this.dragItem) {
      const world = this.renderer.screenToWorld(pos.x, pos.y);
      const targetX = Math.max(-1.5, Math.min(this.room.width + 1.5, world.x + this.dragOffset.x));
      const targetY = Math.max(-1.5, Math.min(this.room.depth + 1.5, world.y + this.dragOffset.y));
      const resolved = resolvePlacement(
        this.dragItem,
        targetX,
        targetY,
        this.items,
        this.room,
        this.floorplan,
        getItemDimensions
      );
      if (resolved) {
        this.dragItem.x = resolved.x;
        this.dragItem.y = resolved.y;
      }
      this.redraw();
    } else if (this.panStart) {
      this.renderer.state.panX = this.panStart.panX + (pos.x - this.panStart.sx);
      this.renderer.state.panY = this.panStart.panY + (pos.y - this.panStart.sy);
      this.redraw();
    }
  },

  onTouchEnd: function (e) {
    if (!e.touches || e.touches.length === 0) {
      this.dragItem = null;
      this.panStart = null;
      this.lastPinch = null;
      this.directionDrag = false;
    } else if (e.touches.length < 2) {
      this.lastPinch = null;
    }
  },

  onSwitchView: function (e) {
    const mode = e.currentTarget.dataset.mode;
    if (!this.renderer) return;
    this.renderer.setMode(mode);
    this.setData({ viewMode: mode });
    this.redraw();
  },

  onRotateViewLeft: function () {
    if (this.renderer) { this.renderer.rotateView(-15); this.redraw(); }
  },

  onRotateViewRight: function () {
    if (this.renderer) { this.renderer.rotateView(15); this.redraw(); }
  },

  onZoomIn: function () {
    if (this.renderer) { this.renderer.zoomBy(1.2); this.redraw(); }
  },

  onZoomOut: function () {
    if (this.renderer) { this.renderer.zoomBy(1 / 1.2); this.redraw(); }
  },

  onResetView: function () {
    if (this.renderer) { this.renderer.fitToRoom(this.room, false); this.redraw(); }
  },

  onToggleIssues: function () {
    this.setData({ issueExpanded: !this.data.issueExpanded });
  },

  onTogglePanel: function () {
    const self = this;
    const next = !this.data.panelCollapsed;
    this.setData({ panelCollapsed: next }, function () {
      if (typeof wx === 'undefined' || typeof wx.createSelectorQuery !== 'function') {
        return;
      }
      const query = wx.createSelectorQuery();
      if (!query || typeof query.in !== 'function' || typeof query.select !== 'function') {
        return;
      }
      query.in(self).select('#scene').fields({ node: true, size: true, rect: true }).exec(function (res) {
        const info = res && res[0];
        if (!info) return;
        self.canvasLeft = info.rect ? info.rect.left : 0;
        self.canvasTop = info.rect ? info.rect.top : 0;
        if (info.node) self.canvas = info.node;
        if (!self.renderer) return;
        let dpr = 2;
        try {
          const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
          dpr = (win && win.pixelRatio) || 2;
        } catch (e) {
          dpr = 2;
        }
        self.renderer.setViewport(info.width, info.height, dpr);
        self.renderer.fitToRoom(self.room, false);
        self.redraw();
      });
    });
  },

  onSwitchTab: function (e) {
    const tab = e.currentTarget.dataset.tab;
    this.setData({ panelTab: tab });
    if (tab === 'saved') this.refreshSaved();
  },

  onSelectCategory: function (e) {
    const cat = e.currentTarget.dataset.category;
    const list = cat === '全部'
      ? CATALOG
      : CATALOG.filter(function (m) { return m.category === cat; });
    this.setData({ activeCategory: cat, filteredCatalog: list });
  },

  onAddFurniture: function (e) {
    const self = this;
      const modelId = e.currentTarget.dataset.model;
      reconstructObject({ modelId: modelId }).then(function (res) {
      if (res.error || !res.data) {
        wx.showToast({ title: res.error || '添加失败', icon: 'none' });
        return;
      }
      const data = res.data;
      const count = self.items.length;
      const offset = (count % 4) * 0.18 - 0.27;
      let x = self.room.width / 2 + offset;
      let y = self.room.depth / 2 + offset;
      if (self.floorplan) {
        const center = pickFloorplanRoom(self.floorplan, getModel(modelId), data.dimensions);
        if (center) {
          x = center.x;
          y = center.y;
        }
      }
      const item = {
        id: 'f' + Date.now() + '_' + Math.floor(Math.random() * 1000),
        modelId: data.modelId,
        name: data.name,
        dimensions: data.dimensions,
        meshSource: data.meshSource,
        x: x,
        y: y,
        rotation: 0,
      };
      const preferred = { x: x, y: y };
      const spot = findFreeSpot(
        item,
        self.items,
        self.room,
        self.floorplan,
        getItemDimensions,
        preferred
      );
      if (!spot) {
        wx.showToast({ title: '空间不足，请先挪开或删除家具', icon: 'none' });
        return;
      }
      item.x = spot.x;
      item.y = spot.y;
      self.items.push(item);
      self.selectedId = item.id;
      self.lastStatusSig = '';
      self.redraw();
      wx.showToast({
        title: '已添加 ' + data.name + ' ' + formatSize(data.dimensions.width) + '×' + formatSize(data.dimensions.depth) + ' m',
        icon: 'none',
      });
    });
  },

  findSelected: function () {
    for (let i = 0; i < this.items.length; i++) {
      if (this.items[i].id === this.selectedId) return this.items[i];
    }
    return null;
  },

  rotateItemTo: function (item, targetRotation) {
    if (!item) return false;
    const prevRotation = item.rotation || 0;
    const prevX = item.x;
    const prevY = item.y;
    item.rotation = ((Number(targetRotation) || 0) % 360 + 360) % 360;
    if (isPlacementValid(item, this.items, this.room, this.floorplan, getItemDimensions)) {
      this.redraw();
      return true;
    }
    // 若旋转后的家具当前已经越出房间/分区边界（贴墙穿墙），保持原有行为直接撤销
    if (!isPlacementValid(item, [], this.room, this.floorplan, getItemDimensions)) {
      item.rotation = prevRotation;
      item.x = prevX;
      item.y = prevY;
      this.redraw();
      return false;
    }
    const radii = [0.06, 0.12, 0.2, 0.3, 0.45, 0.65, 0.85, 1.1, 1.4];
    const directionCount = 24;
    const hasRooms = !!(this.floorplan && Array.isArray(this.floorplan.rooms) && this.floorplan.rooms.length);
    const originRoom = hasRooms ? getRoomAt(this.floorplan, prevX, prevY) : null;
    const originRoomId = originRoom ? originRoom.id : null;
    const maxX = (this.room ? this.room.width : 0) + 1.5;
    const maxY = (this.room ? this.room.depth : 0) + 1.5;
    let best = null;
    let bestDistSq = Infinity;
    for (let ri = 0; ri < radii.length; ri++) {
      const r = radii[ri];
      for (let di = 0; di < directionCount; di++) {
        const angle = (Math.PI * 2 * di) / directionCount;
        const cx = prevX + r * Math.cos(angle);
        const cy = prevY + r * Math.sin(angle);
        if (cx < -1.5 || cx > maxX || cy < -1.5 || cy > maxY) continue;
        if (hasRooms) {
          const candidateRoom = getRoomAt(this.floorplan, cx, cy);
          const candidateRoomId = candidateRoom ? candidateRoom.id : null;
          if (candidateRoomId !== originRoomId) continue;
        }
        const candidate = Object.assign({}, item, { x: cx, y: cy });
        if (!isPlacementValid(candidate, this.items, this.room, this.floorplan, getItemDimensions)) continue;
        const dx = cx - prevX;
        const dy = cy - prevY;
        const distSq = dx * dx + dy * dy;
        if (distSq < bestDistSq) {
          bestDistSq = distSq;
          best = { x: cx, y: cy };
        }
      }
    }
    if (best) {
      item.x = best.x;
      item.y = best.y;
      this.redraw();
      return true;
    }
    const fallbackSpot = findFreeSpot(
      item,
      this.items,
      this.room,
      this.floorplan,
      getItemDimensions,
      { x: prevX, y: prevY }
    );
    if (fallbackSpot && Number.isFinite(fallbackSpot.x) && Number.isFinite(fallbackSpot.y)) {
      const fdx = fallbackSpot.x - prevX;
      const fdy = fallbackSpot.y - prevY;
      const nearEnough = fdx * fdx + fdy * fdy <= 1.6 * 1.6;
      let sameRoom = true;
      if (hasRooms) {
        const fallbackRoom = getRoomAt(this.floorplan, fallbackSpot.x, fallbackSpot.y);
        sameRoom = !!(fallbackRoom && fallbackRoom.id === originRoomId);
      }
      if (nearEnough && sameRoom) {
        item.x = fallbackSpot.x;
        item.y = fallbackSpot.y;
        this.redraw();
        return true;
      }
    }
    item.rotation = prevRotation;
    item.x = prevX;
    item.y = prevY;
    this.redraw();
    return false;
  },

  onRotateSelected: function (e) {
    const item = this.findSelected();
    if (!item) return;
    const delta = Number(e.currentTarget.dataset.delta) || 0;
    const ok = this.rotateItemTo(item, (item.rotation || 0) + delta);
    if (!ok && typeof wx !== 'undefined' && wx.showToast) {
      wx.showToast({ title: '旋转会穿墙或与其它家具重叠', icon: 'none' });
    }
  },

  onAngleChanging: function (e) {
    const item = this.findSelected();
    if (!item) return;
    this.rotateItemTo(item, Number(e.detail.value) || 0);
  },

  onDuplicateSelected: function () {
    const item = this.findSelected();
    if (!item) return;
    const copy = Object.assign({}, item, {
      id: 'f' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      x: item.x + 0.45,
      y: item.y + 0.35,
    });
    const spot = findFreeSpot(
      copy,
      this.items,
      this.room,
      this.floorplan,
      getItemDimensions,
      { x: item.x + 0.45, y: item.y + 0.35 }
    );
    if (!spot) {
      wx.showToast({ title: '附近没有空位可复制', icon: 'none' });
      return;
    }
    copy.x = spot.x;
    copy.y = spot.y;
    this.items.push(copy);
    this.selectedId = copy.id;
    this.redraw();
  },

  onDeleteSelected: function () {
    const selectedId = this.selectedId;
    if (!selectedId) return;
    this.items = this.items.filter(function (it) { return it.id !== selectedId; });
    this.selectedId = null;
    this.lastStatusSig = '';
    this.redraw();
  },

  onClearItems: function () {
    const self = this;
    if (!this.items.length) return;
    wx.showModal({
      title: '清空房间',
      content: '确定移除当前所有 ' + this.items.length + ' 件家具吗？',
      success: function (res) {
        if (res.confirm) {
          self.items = [];
          self.selectedId = null;
          self.lastStatusSig = '';
          self.redraw();
        }
      },
    });
  },

  onRoomInput: function (e) {
    const field = e.currentTarget.dataset.field;
    const patch = {};
    patch[field] = e.detail.value;
    this.setData({ roomInput: Object.assign({}, this.data.roomInput, patch) });
  },

  onApplyRoom: function () {
    const self = this;
    reconstructRoom(this.data.roomInput).then(function (res) {
      if (res.error) {
        wx.showToast({ title: res.error, icon: 'none' });
        return;
      }
      self.room = res.data;
      self.floorplan = null;
      self.setData({
        floorplanName: '',
        room: self.room,
        roomInput: {
          width: formatSize(self.room.width),
          depth: formatSize(self.room.depth),
          height: formatSize(self.room.height),
        },
      });
      if (self.renderer) self.renderer.fitToRoom(self.room, false);
      self.lastStatusSig = '';
      self.redraw();
      wx.showToast({ title: '已生成 ' + formatSize(self.room.width) + '×' + formatSize(self.room.depth) + ' m 房间', icon: 'none' });
    });
  },

  onUsePreset: function (e) {
    const idx = Number(e.currentTarget.dataset.index);
    const p = PRESETS[idx];
    if (!p) return;
    this.floorplan = null;
    this.setData({
      floorplanName: '',
      roomInput: {
        width: formatSize(p.width),
        depth: formatSize(p.depth),
        height: formatSize(p.height),
      },
    });
    this.onApplyRoom();
  },

  onSavePlan: function () {
    const now = new Date();
    const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    const name = '方案 ' + (pad(now.getMonth() + 1)) + '-' + pad(now.getDate()) + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
    const summary = formatSize(this.room.width) + '×' + formatSize(this.room.depth) + ' m · ' + this.items.length + ' 件家具 · ' + (this.placement && this.placement.valid ? '无冲突' : '有冲突');
    const res = planStore.savePlan({
      name: name,
      room: this.room,
      items: this.items,
      anchors: this.anchors,
      photoPalette: this.photoPalette,
      summary: summary,
    });
    if (res.error) {
      wx.showToast({ title: '保存失败，请重试', icon: 'none' });
      return;
    }
    this.refreshSaved();
    wx.showToast({ title: '已保存到本地', icon: 'success' });
  },

  onLoadPlan: function (e) {
    const res = planStore.getPlan(e.currentTarget.dataset.id);
    if (!res.data) {
      wx.showToast({ title: '方案不存在', icon: 'none' });
      return;
    }
    this.applyPlanData(res.data);
    wx.showToast({ title: '已载入 ' + res.data.name, icon: 'none' });
  },

  onGoPlans: function () {
    wx.navigateTo({ url: '/pages/plans/plans' });
  },

  onGoFloorplanEdit: function () {
    wx.navigateTo({ url: '/pages/floorplan-edit/index' });
  },

  onSharePlan: function () {
    wx.showToast({ title: '点击右上角「···」转发分享', icon: 'none', duration: 2200 });
  },

  /* ---------------------------------------------------------------- */
  /* 机位照片贴图：标定机位 → 画镜头朝向 → 上传实景 → 识别物品并落位      */
  /* ---------------------------------------------------------------- */

  anchorDraftView: function () {
    const a = this.anchorDraft;
    if (!a) return null;
    return {
      id: a.id,
      x: a.x,
      y: a.y,
      z: a.z,
      yawDeg: Math.round(a.yaw * 180 / Math.PI),
      hasPhoto: !!a.imagePath,
      imagePath: a.imagePath || '',
      photoWidth: a.photoWidth || 0,
      photoHeight: a.photoHeight || 0,
      items: (a.items || []).map(function (it) {
        const b = Array.isArray(it.bbox) ? it.bbox : [0, 0, 0, 0];
        return {
          label: it.label || it.name || '',
          left: (b[0] * 100).toFixed(2),
          top: (b[1] * 100).toFixed(2),
          w: ((b[2] - b[0]) * 100).toFixed(2),
          h: ((b[3] - b[1]) * 100).toFixed(2),
        };
      }),
      palette: a.palette || null,
      target: a.target || null,
    };
  },

  anchorListItemView: function (a) {
    return {
      id: a.id,
      x: a.x,
      y: a.y,
      yawDeg: Math.round((a.yaw || 0) * 180 / Math.PI),
      hasPhoto: !!a.imagePath,
      imagePath: a.imagePath || '',
      itemCount: (a.items || []).length,
    };
  },

  anchorPhotoView: function (a) {
    if (!a || !a.imagePath) return null;
    const boxes = (a.items || []).map(function (it) {
      const dims = getItemDimensions(it) || {};
      const b = Array.isArray(it.bbox) ? it.bbox : [0, 0, 0, 0];
      return {
        id: it.id,
        label: it.name || '',
        left: (b[0] * 100).toFixed(2),
        top: (b[1] * 100).toFixed(2),
        w: ((b[2] - b[0]) * 100).toFixed(2),
        h: ((b[3] - b[1]) * 100).toFixed(2),
        sizeText: dims.width ? formatSize(dims.width) + '×' + formatSize(dims.depth) + 'm' : '',
      };
    });
    return { id: a.id, imagePath: a.imagePath, items: boxes };
  },

  updateAnchorDirection: function (world) {
    if (!this.anchorDraft || !world) return;
    const draft = normalizeAnchor(Object.assign({}, this.anchorDraft, {
      target: { x: world.x, y: world.y },
    }));
    draft.yaw = yawFromPoints(draft, world);
    this.anchorDraft = draft;
    this.setData({ anchorDraft: this.anchorDraftView() });
    this.redraw();
  },

  onStartAnchor: function () {
    this.stopPhotoTimer();
    this.anchorDraft = null;
    this.setData({
      anchorMode: 'pick',
      anchorDraft: null,
      photoViewId: '',
      photoViewAnchor: null,
      cameraAnchorId: '',
      cameraTitle: '',
      photoError: '',
      photoStatus: '',
    });
    this.redraw();
  },

  onCancelAnchor: function () {
    this.stopPhotoTimer();
    if (this.photoAbortSignal) this.photoAbortSignal.aborted = true;
    this.photoAbortSignal = null;
    this.directionDrag = false;
    this.anchorDraft = null;
    this.setData({
      anchorMode: '',
      anchorDraft: null,
      cameraAnchorId: '',
      cameraTitle: '',
      photoRecognizing: false,
      photoStatus: '',
      photoError: '',
    });
    this.redraw();
  },

  onChooseAnchorPhoto: function () {
    const self = this;
    if (!this.anchorDraft) {
      this.showToast('请先点击画布标定机位');
      return;
    }
    if (typeof wx === 'undefined' || !wx) {
      this.showToast('当前环境不支持选择照片');
      return;
    }
    function apply(path, width, height) {
      if (!path) return;
      self.anchorDraft.imagePath = path;
      self.anchorDraft.photoWidth = width || 800;
      self.anchorDraft.photoHeight = height || 600;
      self.anchorDraft.items = [];
      self.anchorDraft.palette = null;
      self.setData({
        anchorDraft: self.anchorDraftView(),
        cameraAnchorId: self.anchorDraft.id,
        cameraTitle: '机位实景预览 · 照片已投影到墙面与地面',
        photoError: '',
        photoStatus: '照片已投影为实景，点「识别已有家具」提取沙发、茶几等物品',
      });
      self.loadAnchorImage(self.anchorDraft);
    }
    function compress(path) {
      if (typeof wx.getImageInfo !== 'function') {
        apply(path, 800, 600);
        return;
      }
      wx.getImageInfo({
        src: path,
        success: function (info) {
          const w = info.width || 800;
          const h = info.height || 600;
          const side = Math.max(w, h);
          if (side <= 900 || typeof wx.compressImage !== 'function') {
            apply(path, w, h);
            return;
          }
          const ratio = 900 / side;
          wx.compressImage({
            src: path,
            quality: 55,
            compressedWidth: Math.round(w * ratio),
            compressedHeight: Math.round(h * ratio),
            success: function (res) {
              const out = res && res.tempFilePath ? res.tempFilePath : path;
              if (out === path) {
                apply(path, w, h);
                return;
              }
              wx.getImageInfo({
                src: out,
                success: function (i2) { apply(out, i2.width || w, i2.height || h); },
                fail: function () { apply(out, Math.round(w * ratio), Math.round(h * ratio)); },
              });
            },
            fail: function () { apply(path, w, h); },
          });
        },
        fail: function () { apply(path, 800, 600); },
      });
    }
    if (typeof wx.chooseMedia === 'function') {
      wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: ['album', 'camera'],
        success: function (res) {
          const file = res && res.tempFiles && res.tempFiles[0];
          compress(file && (file.tempFilePath || file.path));
        },
        fail: function () {},
      });
    } else if (typeof wx.chooseImage === 'function') {
      wx.chooseImage({
        count: 1,
        sizeType: ['compressed'],
        sourceType: ['album', 'camera'],
        success: function (res) {
          compress(res && res.tempFilePaths && res.tempFilePaths[0]);
        },
        fail: function () {},
      });
    } else {
      this.showToast('当前环境不支持拍照/选图');
    }
  },

  loadAnchorImage: function (anchor) {
    if (!anchor || !anchor.imagePath || typeof wx === 'undefined') return;
    const id = anchor.id;
    const path = anchor.imagePath;
    let img = null;
    try {
      if (this.canvas && typeof this.canvas.createImage === 'function') {
        img = this.canvas.createImage();
      }
    } catch (e) {
      img = null;
    }
    if (!img) {
      if (typeof wx.createImage !== 'function') return;
      img = wx.createImage();
    }
    img.onload = function () {
      if (!this.anchorImages) return;
      this.anchorImages[id] = img;
      this.redraw();
    }.bind(this);
    img.onerror = function () {};
    img.src = path;
  },

  stopPhotoTimer: function () {
    if (this.photoTimer !== null) {
      clearInterval(this.photoTimer);
      this.photoTimer = null;
    }
  },

  onCancelPhotoRecognize: function () {
    if (!this.data.photoRecognizing) return;
    if (this.photoAbortSignal) this.photoAbortSignal.aborted = true;
    if (this.photoRequestTask && typeof this.photoRequestTask.abort === 'function') {
      try { this.photoRequestTask.abort(); } catch (e) {}
    }
    this.stopPhotoTimer();
    this.setData({ photoRecognizing: false, photoStatus: '', photoError: '已取消照片识别' });
  },

  onRecognizePhoto: function () {
    const self = this;
    const draft = this.anchorDraft;
    if (!draft || !draft.imagePath) {
      this.showToast('请先上传该机位的照片');
      return;
    }
    if (this.data.photoRecognizing) return;
    const abortSignal = { aborted: false };
    this.photoAbortSignal = abortSignal;
    this.photoStartedAt = Date.now();
    this.stopPhotoTimer();
    this.photoTimer = setInterval(function () {
      self.setData({ photoElapsed: Math.floor((Date.now() - self.photoStartedAt) / 1000) });
    }, 1000);
    this.setData({
      photoRecognizing: true,
      photoStatus: '已提交照片识别任务，正在提取家具与配色…',
      photoElapsed: 0,
      photoError: '',
    });
    recognizePhotoItems({
      imagePath: draft.imagePath,
      endpoint: getRecognizeEndpoint(),
      model: APP_CONFIG.recognizeModel,
      totalTimeoutMs: 240000,
      abortSignal: abortSignal,
      onRequestTask: function (task) { self.photoRequestTask = task; },
      onProgress: function (p) {
        if (p && p.message) self.setData({ photoStatus: p.message });
      },
    }).then(function (res) {
      self.stopPhotoTimer();
      self.photoAbortSignal = null;
      self.photoRequestTask = null;
      self.setData({ photoRecognizing: false, photoStatus: '' });
      if (!res || !res.ok) {
        self.setData({ photoError: (res && res.error) || '照片识别失败，可重试或手动在实景图上框选' });
        return;
      }
      draft.items = res.items;
      draft.palette = res.palette;
      self.setData({
        anchorDraft: self.anchorDraftView(),
        photoError: '',
      });
      wx.showToast({ title: '识别到 ' + res.items.length + ' 件家具', icon: 'none' });
    });
  },

  onCommitAnchor: function () {
    const draft = this.anchorDraft;
    if (!draft || !draft.imagePath) {
      this.showToast('请先上传该机位的照片');
      return;
    }
    const built = buildPhotoItems(draft, draft.items || [], this.items, this.room, this.floorplan);
    for (let i = 0; i < built.items.length; i++) {
      this.items.push(built.items[i]);
    }
    draft.items = built.items;
    const anchor = normalizeAnchor(draft);
    this.anchors.push(anchor);
    this.loadAnchorImage(anchor);

    let paletteApplied = false;
    if (this.data.photoPaletteEnabled && anchor.palette) {
      this.photoPalette = anchor.palette;
      if (this.floorplan) {
        this.floorplan = applyPaletteToFloorplan(this.floorplan, anchor.palette);
      }
      paletteApplied = true;
    }

    this.anchorDraft = null;
    this.setData({
      anchorMode: '',
      anchorDraft: null,
      cameraAnchorId: '',
      cameraTitle: '',
      anchors: this.anchors.map(this.anchorListItemView.bind(this)),
      photoStatus: '',
      photoError: '',
    });
    this.redraw();
    const msg = '机位已保存 · 落位 ' + built.items.length + ' 件家具' +
      (built.skipped.length ? ' · ' + built.skipped.length + ' 件无空间跳过' : '') +
      (paletteApplied ? ' · 配色已同步' : '');
    wx.showToast({ title: msg, icon: 'none', duration: 2600 });
  },

  onDeleteAnchor: function (e) {
    const id = e.currentTarget.dataset.id;
    this.anchors = this.anchors.filter(function (a) { return a.id !== id; });
    delete this.anchorImages[id];
    if (this.data.photoViewId === id) {
      this.setData({ photoViewId: '', photoViewAnchor: null });
    }
    if (this.data.cameraAnchorId === id) {
      this.setData({ cameraAnchorId: '', cameraTitle: '' });
    }
    this.setData({ anchors: this.anchors.map(this.anchorListItemView.bind(this)) });
    this.redraw();
  },

  onOpenPhotoView: function (e) {
    const id = e.currentTarget.dataset.id;
    let found = null;
    for (let i = 0; i < this.anchors.length; i++) {
      if (this.anchors[i].id === id) { found = this.anchors[i]; break; }
    }
    if (!found || !found.imagePath) {
      this.showToast('该机位还没有绑定照片');
      return;
    }
    if (!this.anchorImages[id]) this.loadAnchorImage(found);
    this.setData({
      photoViewId: id,
      photoViewAnchor: null,
      cameraAnchorId: id,
      cameraTitle: '机位实景 · 朝 ' + Math.round(((found.yaw || 0) * 180 / Math.PI)) + '°',
    });
    this.redraw();
  },

  onClosePhotoView: function () {
    this.setData({ photoViewId: '', photoViewAnchor: null, cameraAnchorId: '', cameraTitle: '' });
    this.redraw();
  },

  onTogglePhotoPalette: function (e) {
    const enabled = !!(e && e.detail && e.detail.value);
    this.setData({ photoPaletteEnabled: enabled });
    this.redraw();
  },

  onPhotoBoxTap: function (e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    this.selectedId = id;
    this.setData({ selectedId: id, photoViewId: '', photoViewAnchor: null });
    this.redraw();
  },
});
