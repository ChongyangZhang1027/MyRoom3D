'use strict';

/**
 * 机位照片贴图核心几何（纯 CommonJS，不依赖 Node 内置模块）
 * -------------------------------------------------------------
 * 坐标约定与 SceneSpec 一致：原点在平面图左下角，X 向右、Y 向上、Z 向上，单位米。
 * 机位 anchor 表示站在 (x, y, z) 处、朝 yaw 方向（0 = +X，逆时针增加）拍摄的一张照片。
 * 图片 bbox 归一化到 0~1（x 向右、y 向下），取底边中点作为家具与地面接触点，
 * 通过针孔相机透视反投影换算为世界地面坐标。
 */
const { CATALOG, getModel, getItemDimensions } = require('./models');
const { resolvePlacement } = require('./placement-guard');

const DEFAULT_EYE_HEIGHT = 1.5;
const DEFAULT_FOV_DEG = 65;
const MIN_DISTANCE = 0.45;
const MAX_DISTANCE = 8;
const MIN_DEPRESSION = 0.08;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v) {
  const n = Number(v);
  if (!isFinite(n)) return 0;
  const r = Math.round((n + (n >= 0 ? 1e-9 : -1e-9)) * 100) / 100;
  return r === 0 ? 0 : r;
}

function wrapAngle(rad) {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function normalizeHexColor(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const m = /^#([0-9a-fA-F]{6})$/.exec(text);
  if (!m) return null;
  return '#' + m[1].toLowerCase();
}

function hexToRgb(hex) {
  const c = normalizeHexColor(hex);
  if (!c) return null;
  return [
    parseInt(c.slice(1, 3), 16),
    parseInt(c.slice(3, 5), 16),
    parseInt(c.slice(5, 7), 16),
  ];
}

function rgbToHex(rgb) {
  const parts = rgb.map(function (v) {
    return Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0');
  });
  return '#' + parts.join('');
}

function mixHex(a, b, ratio) {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  if (!ca || !cb) return normalizeHexColor(a) || normalizeHexColor(b) || '#f8f2e8';
  const t = clamp(Number(ratio) || 0, 0, 1);
  return rgbToHex([
    ca[0] * (1 - t) + cb[0] * t,
    ca[1] * (1 - t) + cb[1] * t,
    ca[2] * (1 - t) + cb[2] * t,
  ]);
}

function normalizePalette(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    floor: normalizeHexColor(src.floor) || normalizeHexColor(src.floorColor) || '#e8dfd2',
    wall: normalizeHexColor(src.wall) || normalizeHexColor(src.wallColor) || '#f2ece2',
    accent: normalizeHexColor(src.accent) || normalizeHexColor(src.accentColor) || '#8a6a4f',
  };
}

function normalizeAnchor(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const x = Number(src.x);
  const y = Number(src.y);
  const z = Number(src.z);
  const yaw = Number(src.yaw);
  const pitch = Number(src.pitch);
  const fovDeg = Number(src.fovDeg);
  return {
    id: typeof src.id === 'string' && src.id ? src.id : 'anchor-' + Date.now(),
    x: isFinite(x) ? round2(x) : 0,
    y: isFinite(y) ? round2(y) : 0,
    z: isFinite(z) && z > 0.5 && z < 3 ? round2(z) : DEFAULT_EYE_HEIGHT,
    yaw: isFinite(yaw) ? wrapAngle(yaw) : 0,
    pitch: isFinite(pitch) ? clamp(pitch, -0.5, 0.5) : 0,
    fovDeg: isFinite(fovDeg) ? clamp(fovDeg, 35, 100) : DEFAULT_FOV_DEG,
    imagePath: typeof src.imagePath === 'string' ? src.imagePath : '',
    photoWidth: Number(src.photoWidth) > 0 ? Number(src.photoWidth) : 0,
    photoHeight: Number(src.photoHeight) > 0 ? Number(src.photoHeight) : 0,
    palette: src.palette ? normalizePalette(src.palette) : null,
    items: Array.isArray(src.items) ? src.items : [],
    createdAt: Number(src.createdAt) || Date.now(),
  };
}

function yawFromPoints(cam, target) {
  if (!cam || !target) return 0;
  const dx = Number(target.x) - Number(cam.x);
  const dy = Number(target.y) - Number(cam.y);
  if (!isFinite(dx) || !isFinite(dy) || (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6)) {
    return 0;
  }
  return wrapAngle(Math.atan2(dy, dx));
}

function focalLength(imageWidth, fovDeg) {
  const fov = clamp(Number(fovDeg) || DEFAULT_FOV_DEG, 35, 100) * Math.PI / 180;
  return (Number(imageWidth) / 2) / Math.tan(fov / 2);
}

/**
 * 图片归一化 bbox 的底边中点 → 世界地面坐标
 * 屏幕右方向在世界 XY 中为 (sin yaw, -cos yaw)，故方位为 yaw - theta。
 */
function bboxToGround(anchor, bbox, imageWidth, imageHeight) {
  const a = normalizeAnchor(anchor);
  const box = Array.isArray(bbox) ? bbox.map(Number) : [];
  if (box.length < 4 || box.some(function (v) { return !isFinite(v); })) return null;
  const W = Number(imageWidth) > 0 ? Number(imageWidth) : (a.photoWidth || 800);
  const H = Number(imageHeight) > 0 ? Number(imageHeight) : (a.photoHeight || 600);
  const x1 = clamp(box[0], 0, 1);
  const x2 = clamp(box[2], 0, 1);
  const y2 = clamp(box[3], 0, 1);
  const u = (x1 + x2) / 2 * W;
  const v = y2 * H;
  const f = focalLength(W, a.fovDeg);
  const theta = Math.atan((u - W / 2) / f);
  let alpha = Math.atan((v - H / 2) / f) + a.pitch;
  if (alpha < MIN_DEPRESSION) alpha = MIN_DEPRESSION;
  const distance = clamp(a.z / Math.tan(alpha), MIN_DISTANCE, MAX_DISTANCE);
  const bearing = wrapAngle(a.yaw - theta);
  return {
    x: round2(a.x + distance * Math.cos(bearing)),
    y: round2(a.y + distance * Math.sin(bearing)),
    distance: round2(distance),
    bearing: bearing,
    theta: theta,
  };
}

/** 世界地面点 → 归一化图片坐标（用于反投影自检与标注框回显） */
function groundToImage(anchor, worldX, worldY, imageWidth, imageHeight) {
  const a = normalizeAnchor(anchor);
  const W = Number(imageWidth) > 0 ? Number(imageWidth) : (a.photoWidth || 800);
  const H = Number(imageHeight) > 0 ? Number(imageHeight) : (a.photoHeight || 600);
  const dx = Number(worldX) - a.x;
  const dy = Number(worldY) - a.y;
  if (!isFinite(dx) || !isFinite(dy)) return null;
  const distance = Math.hypot(dx, dy);
  if (distance < 1e-6) return null;
  const bearing = Math.atan2(dy, dx);
  const theta = wrapAngle(a.yaw - bearing);
  if (Math.abs(theta) > Math.PI / 2) return null;
  const f = focalLength(W, a.fovDeg);
  const alpha = Math.atan(a.z / distance);
  const u = W / 2 + f * Math.tan(theta);
  const v = H / 2 + f * Math.tan(alpha - a.pitch);
  return {
    u: round2(u),
    v: round2(v),
    nx: round2(u / W),
    ny: round2(v / H),
    distance: round2(distance),
  };
}

const LABEL_RULES = [
  { id: 'sofa', words: ['沙发', 'sofa', 'couch'] },
  { id: 'coffee-table', words: ['茶几', 'coffee', '矮桌'] },
  { id: 'tv-stand', words: ['电视柜', '电视桌', 'tv', '影视柜'] },
  { id: 'dining-table', words: ['餐桌', '饭桌', 'dining'] },
  { id: 'chair', words: ['椅', '凳', 'chair', 'seat'] },
  { id: 'bed', words: ['床', 'bed'] },
  { id: 'wardrobe', words: ['衣柜', '衣橱', 'wardrobe', 'closet'] },
  { id: 'desk', words: ['书桌', '办公桌', 'desk'] },
  { id: 'bookshelf', words: ['书架', '书柜', 'book', 'shelf'] },
];

function matchModelId(label, modelId) {
  if (typeof modelId === 'string' && getModel(modelId.trim())) return modelId.trim();
  const text = String(label || '').trim().toLowerCase();
  if (!text) return null;
  for (let i = 0; i < LABEL_RULES.length; i++) {
    const rule = LABEL_RULES[i];
    for (let j = 0; j < rule.words.length; j++) {
      if (text.indexOf(rule.words[j]) >= 0) return rule.id;
    }
  }
  return null;
}

function estimateItemSize(model, bbox, ground, anchor, imageWidth) {
  const catalog = getModel(model);
  if (!catalog || !ground || !Array.isArray(bbox)) return null;
  const W = Number(imageWidth) > 0 ? Number(imageWidth) : 800;
  const f = focalLength(W, anchor.fovDeg);
  const angularWidth = Math.max(0, Number(bbox[2]) - Number(bbox[0])) * W / f;
  const estWidth = ground.distance * angularWidth / Math.max(0.4, Math.cos(ground.theta || 0));
  const width = clamp(estWidth, catalog.width * 0.7, catalog.width * 1.3);
  return {
    width: Math.round(width * 20) / 20,
    depth: catalog.depth,
    height: catalog.height,
  };
}

function rotationFromBearing(bearing) {
  const deg = bearing * 180 / Math.PI + 180;
  const snapped = Math.round(deg / 90) * 90;
  return ((snapped % 360) + 360) % 360;
}

/**
 * 把识别出的照片物品换算为场景家具实例，并逐件通过摆放守卫避让墙体与已有家具。
 * 按距离由远到近落位，减少近处家具抢占远处家具位置的情况。
 */
function buildPhotoItems(anchor, rawItems, existingItems, room, floorplan) {
  const a = normalizeAnchor(anchor);
  const list = Array.isArray(rawItems) ? rawItems : [];
  const placed = [];
  const skipped = [];
  const others = (Array.isArray(existingItems) ? existingItems : []).slice();
  const candidates = [];

  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (!raw || typeof raw !== 'object') continue;
    const modelId = matchModelId(raw.label, raw.modelId);
    if (!modelId) {
      skipped.push({ label: raw.label || '', reason: 'unknown-model' });
      continue;
    }
    const bbox = raw.bbox;
    const ground = bboxToGround(a, bbox, a.photoWidth, a.photoHeight);
    if (!ground) {
      skipped.push({ label: raw.label || '', reason: 'bad-bbox' });
      continue;
    }
    const catalog = getModel(modelId);
    const dimensions = estimateItemSize(modelId, bbox, ground, a, a.photoWidth) || {
      width: catalog.width,
      depth: catalog.depth,
      height: catalog.height,
    };
    candidates.push({
      raw: raw,
      modelId: modelId,
      ground: ground,
      dimensions: dimensions,
    });
  }

  candidates.sort(function (p, q) { return q.ground.distance - p.ground.distance; });

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const candidate = {
      id: 'photo-' + Date.now() + '-' + i + '-' + Math.floor(Math.random() * 1000),
      name: (typeof c.raw.label === 'string' && c.raw.label.trim())
        ? c.raw.label.trim().slice(0, 12)
        : getModel(c.modelId).name,
      modelId: c.modelId,
      x: c.ground.x,
      y: c.ground.y,
      rotation: rotationFromBearing(c.ground.bearing),
      dimensions: c.dimensions,
      source: 'photo',
      photoId: a.id,
      bbox: Array.isArray(c.raw.bbox) ? c.raw.bbox.slice(0, 4) : null,
    };
    const resolved = resolvePlacement(
      candidate,
      candidate.x,
      candidate.y,
      others,
      room,
      floorplan,
      getItemDimensions
    );
    if (!resolved) {
      skipped.push({ label: candidate.name, reason: 'no-space' });
      continue;
    }
    candidate.x = round2(resolved.x);
    candidate.y = round2(resolved.y);
    placed.push(candidate);
    others.push(candidate);
  }

  return { items: placed, skipped: skipped };
}

/** 将照片主色调柔和融入各分区地面颜色，保留原有分区微差 */
function applyPaletteToFloorplan(floorplan, palette) {
  if (!floorplan || typeof floorplan !== 'object') return floorplan;
  const p = normalizePalette(palette);
  const out = JSON.parse(JSON.stringify(floorplan));
  const rooms = Array.isArray(out.rooms) ? out.rooms : [];
  for (let i = 0; i < rooms.length; i++) {
    const base = rooms[i].color || '#f8f2e8';
    let color = mixHex(base, p.floor, 0.65);
    if (i % 3 === 0) color = mixHex(color, p.accent, 0.06);
    rooms[i].color = color;
  }
  out.photoPalette = p;
  return out;
}

function wallColorsFromPalette(palette) {
  const p = normalizePalette(palette);
  return {
    wallColor: mixHex(p.wall, '#ffffff', 0.3),
    innerWallColor: mixHex(p.wall, '#d8cfc2', 0.28),
  };
}

module.exports = {
  DEFAULT_EYE_HEIGHT,
  DEFAULT_FOV_DEG,
  normalizeAnchor,
  normalizePalette,
  normalizeHexColor,
  mixHex,
  yawFromPoints,
  bboxToGround,
  groundToImage,
  matchModelId,
  estimateItemSize,
  rotationFromBearing,
  buildPhotoItems,
  applyPaletteToFloorplan,
  wallColorsFromPalette,
};
