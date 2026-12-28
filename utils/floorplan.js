/**
 * 基于用户平面图的默认户型数据与校验工具
 * 坐标系：原点在左下角，X 向右为宽，Y 向上为深，单位米（与 utils/geometry.js 一致）。
 * 图纸顶部对应 Y = 13.4，底部对应 Y = 0。
 */
const { getModel, getDimensions } = require('./models');
const { getOBBCorners, obbOverlap } = require('./geometry');

const EPS = 0.005;
const COORD_EPS = 1e-4;

function roundCoord(v) {
  return Math.round(v * 10000) / 10000;
}

const ROOMS = [
  { id: 'activity', name: '活动室', x: 0, y: 0, width: 2.9, depth: 5.6, color: '#f6e7d7' },
  { id: 'living', name: '起居室', x: 2.9, y: 0, width: 3.7, depth: 5.6, color: '#e6f0fa' },
  { id: 'bedroom-south', name: '卧室(下)', x: 6.6, y: 0, width: 3.2, depth: 4.5, color: '#f1e8f7' },
  { id: 'bedroom-vestibule', name: '卧室入口前室', x: 6.6, y: 4.5, width: 2.4, depth: 1.1, color: '#eef2f7' },
  { id: 'stairs', name: '楼梯', x: 9.0, y: 4.5, width: 0.8, depth: 1.1, color: '#eceff3' },
  { id: 'shaft', name: '井道/电梯井', x: 0, y: 5.6, width: 2.3, depth: 2.2, color: '#edf1f5' },
  { id: 'dining', name: '餐厅', x: 2.3, y: 5.6, width: 4.13, depth: 4.45, color: '#f8eedb' },
  { id: 'utility', name: '家政', x: 6.43, y: 5.6, width: 1.02, depth: 2.2, color: '#edf2e4' },
  { id: 'bath-south', name: '卫生间(下)', x: 7.45, y: 5.6, width: 2.35, depth: 2.2, color: '#e3f4f1' },
  { id: 'bath-north', name: '卫生间(上)', x: 6.9, y: 7.8, width: 2.0, depth: 2.25, color: '#e3f4f1' },
  { id: 'kitchen', name: '厨房', x: 2.95, y: 10.05, width: 2.65, depth: 3.35, color: '#fbe9e7' },
  { id: 'bedroom-north', name: '卧室(上)', x: 5.6, y: 10.05, width: 3.3, depth: 3.35, color: '#f1e8f7' },
];

/**
 * 根据 CATALOG 中的真实尺寸构造默认家具实例
 * 坐标均为分区内的中心点，rotation = 0（局部 X 为宽，局部 Y 为深）。
 */
function makeDemoItem(id, modelId, x, y, rotation) {
  const model = getModel(modelId);
  const dims = getDimensions(modelId);
  if (!model || !dims) {
    throw new Error('DEMO_FLOORPLAN 引用了不存在的家具模型: ' + modelId);
  }
  return {
    id: id,
    modelId: modelId,
    name: model.name,
    dimensions: { width: dims.width, depth: dims.depth, height: dims.height },
    meshSource: model.mesh,
    x: x,
    y: y,
    rotation: rotation || 0,
  };
}

const DEMO_ITEMS = [
  // 活动室：书桌 + 椅子
  makeDemoItem('demo-activity-desk', 'desk', 1.1, 1.0),
  makeDemoItem('demo-activity-chair', 'chair', 1.1, 1.75),

  // 起居室：沙发 + 茶几 + 电视柜
  makeDemoItem('demo-living-sofa', 'sofa', 4.75, 1.2),
  makeDemoItem('demo-living-coffee-table', 'coffee-table', 4.75, 2.1),
  makeDemoItem('demo-living-tv-stand', 'tv-stand', 4.75, 3.0),

  // 卧室(下)：双人床 + 衣柜
  makeDemoItem('demo-bedroom-south-bed', 'bed', 7.75, 1.25),
  makeDemoItem('demo-bedroom-south-wardrobe', 'wardrobe', 7.65, 3.5),

  // 餐厅：餐桌 + 4 把餐椅
  makeDemoItem('demo-dining-table', 'dining-table', 4.35, 7.6),
  makeDemoItem('demo-dining-chair-north', 'chair', 4.35, 8.25),
  makeDemoItem('demo-dining-chair-south', 'chair', 4.35, 6.95),
  makeDemoItem('demo-dining-chair-west', 'chair', 3.4, 7.6),
  makeDemoItem('demo-dining-chair-east', 'chair', 5.3, 7.6),

  // 厨房：目录无橱柜，书架作为橱柜/储物柜替代
  makeDemoItem('demo-kitchen-bookshelf', 'bookshelf', 3.55, 12.5),

  // 卧室(上)：双人床 + 衣柜
  makeDemoItem('demo-bedroom-north-bed', 'bed', 7.25, 11.3),
  makeDemoItem('demo-bedroom-north-wardrobe', 'wardrobe', 7.75, 12.95),
];

const DEMO_FLOORPLAN = {
  id: 'demo-floorplan',
  name: '默认户型 Demo',
  sourceNote: '依据用户平面图 9800×13400 mm 按 7500 尺寸链 2.30→2.95→5.60→8.90→9.80（2.30+0.65+2.65+3.30+0.90=9.80）标定；纵向 0/5.60/7.80/10.05/13.40，层高 2900 mm。楼梯位于右下卧室东北角，餐厅与起居室在 y=5.60 敞开连通。',
  bounds: { width: 9.8, depth: 13.4, height: 2.9 },
  rooms: ROOMS.map(function (room) {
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
  demoItems: DEMO_ITEMS,
};

function getDemoFloorplan() {
  return DEMO_FLOORPLAN;
}

/**
 * 返回坐标点所在分区；不在任何分区内返回 null。
 */
function getRoomAt(fp, x, y) {
  if (!fp || !Array.isArray(fp.rooms)) return null;
  for (let i = 0; i < fp.rooms.length; i++) {
    const room = fp.rooms[i];
    if (
      x >= room.x - EPS &&
      x <= room.x + room.width + EPS &&
      y >= room.y - EPS &&
      y <= room.y + room.depth + EPS
    ) {
      return room;
    }
  }
  return null;
}

function resolveDimensions(item, getDims) {
  if (getDims) return getDims(item);
  if (item && item.dimensions && item.dimensions.width && item.dimensions.depth) {
    return item.dimensions;
  }
  return item && item.modelId ? getDimensions(item.modelId) : null;
}

/**
 * 户型摆放校验：
 * 1. 每件家具的 OBB 必须完整落在某一个分区内，否则 boundary 冲突并给出超出量；
 * 2. 家具之间用 geometry.obbOverlap 检测碰撞；
 * 返回结构与 geometry.checkPlacement 一致。
 */
function checkFloorplanPlacement(items, fp, getDims) {
  const list = items || [];
  const rooms = (fp && fp.rooms) || [];
  const issues = [];
  const itemStatus = {};
  const clearances = {};

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const dims = resolveDimensions(item, getDims);
    if (!dims) continue;
    const corners = getOBBCorners(item, dims);
    let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    for (let j = 0; j < corners.length; j++) {
      xmin = Math.min(xmin, corners[j][0]);
      xmax = Math.max(xmax, corners[j][0]);
      ymin = Math.min(ymin, corners[j][1]);
      ymax = Math.max(ymax, corners[j][1]);
    }

    let bestClearance = -Infinity;
    for (let k = 0; k < rooms.length; k++) {
      const room = rooms[k];
      const clearance = Math.min(
        xmin - room.x,
        room.x + room.width - xmax,
        ymin - room.y,
        room.y + room.depth - ymax
      );
      if (clearance > bestClearance) bestClearance = clearance;
    }
    if (!Number.isFinite(bestClearance)) bestClearance = 0;

    clearances[item.id] = bestClearance;
    const overflow = -bestClearance;
    if (overflow > EPS) {
      itemStatus[item.id] = 'boundary';
      issues.push({
        type: 'boundary',
        itemIds: [item.id],
        message: item.name + ' 超出分区边界 ' + (Math.round(overflow * 100) / 100).toFixed(2) + ' m',
      });
    } else {
      itemStatus[item.id] = 'ok';
    }
  }

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      const da = resolveDimensions(a, getDims);
      const db = resolveDimensions(b, getDims);
      if (!da || !db) continue;
      const hit = obbOverlap(a, da, b, db);
      if (hit.overlap) {
        itemStatus[a.id] = 'collision';
        itemStatus[b.id] = 'collision';
        issues.push({
          type: 'collision',
          itemIds: [a.id, b.id],
          message: a.name + ' 与 ' + b.name + ' 重叠约 ' + (Math.round(hit.depth * 100) / 100).toFixed(2) + ' m',
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues: issues,
    itemStatus: itemStatus,
    clearances: clearances,
  };
}

/**
 * 从分区矩形边界生成去重后的墙段。
 * 同一线段上多个房间共享的边只保留一段；按相邻两侧是否均有房间区分外墙/内隔墙。
 * 返回 [{x1,y1,x2,y2,exterior}]，水平段 y1 === y2，垂直段 x1 === x2。
 */
function buildWallSegments(fp) {
  const rooms = (fp && fp.rooms) || [];
  const horizontalByY = {};
  const verticalByX = {};

  function pushInterval(map, key, a, b) {
    const lo = roundCoord(Math.min(a, b));
    const hi = roundCoord(Math.max(a, b));
    if (hi - lo <= COORD_EPS) return;
    if (!map[key]) map[key] = [];
    map[key].push([lo, hi]);
  }

  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i];
    const x1 = roundCoord(room.x);
    const y1 = roundCoord(room.y);
    const x2 = roundCoord(room.x + room.width);
    const y2 = roundCoord(room.y + room.depth);
    pushInterval(horizontalByY, String(y1), x1, x2);
    pushInterval(horizontalByY, String(y2), x1, x2);
    pushInterval(verticalByX, String(x1), y1, y2);
    pushInterval(verticalByX, String(x2), y1, y2);
  }

  const segments = [];
  const seen = {};

  function addSegment(x1, y1, x2, y2, exterior) {
    const seg = {
      x1: x1,
      y1: y1,
      x2: x2,
      y2: y2,
      exterior: !!exterior,
    };
    const key = seg.x1 + ',' + seg.y1 + ',' + seg.x2 + ',' + seg.y2;
    if (seen[key]) return;
    seen[key] = true;
    segments.push(seg);
  }

  function roomCoversX(room, x) {
    return x > room.x + COORD_EPS && x < room.x + room.width - COORD_EPS;
  }

  function roomCoversY(room, y) {
    return y > room.y + COORD_EPS && y < room.y + room.depth - COORD_EPS;
  }

  // 水平墙段
  const yKeys = Object.keys(horizontalByY);
  for (let ki = 0; ki < yKeys.length; ki++) {
    const y = roundCoord(Number(yKeys[ki]));
    const intervals = horizontalByY[yKeys[ki]];
    const endpoints = [];
    for (let i = 0; i < intervals.length; i++) {
      endpoints.push(intervals[i][0], intervals[i][1]);
    }
    endpoints.sort(function (a, b) { return a - b; });
    const unique = [];
    for (let i = 0; i < endpoints.length; i++) {
      if (!unique.length || Math.abs(endpoints[i] - unique[unique.length - 1]) > COORD_EPS) {
        unique.push(endpoints[i]);
      }
    }
    for (let i = 0; i + 1 < unique.length; i++) {
      const a = unique[i];
      const b = unique[i + 1];
      if (b - a <= COORD_EPS) continue;
      const mid = (a + b) / 2;
      let covered = false;
      for (let j = 0; j < intervals.length; j++) {
        if (mid > intervals[j][0] - COORD_EPS && mid < intervals[j][1] + COORD_EPS) {
          covered = true;
          break;
        }
      }
      if (!covered) continue;
      let above = false;
      let below = false;
      for (let j = 0; j < rooms.length; j++) {
        const room = rooms[j];
        const top = room.y + room.depth;
        const bottom = room.y;
        if (!roomCoversX(room, mid)) continue;
        if (Math.abs(bottom - y) <= COORD_EPS) above = true;
        if (Math.abs(top - y) <= COORD_EPS) below = true;
      }
      addSegment(a, y, b, y, !(above && below));
    }
  }

  // 垂直墙段
  const xKeys = Object.keys(verticalByX);
  for (let ki = 0; ki < xKeys.length; ki++) {
    const x = roundCoord(Number(xKeys[ki]));
    const intervals = verticalByX[xKeys[ki]];
    const endpoints = [];
    for (let i = 0; i < intervals.length; i++) {
      endpoints.push(intervals[i][0], intervals[i][1]);
    }
    endpoints.sort(function (a, b) { return a - b; });
    const unique = [];
    for (let i = 0; i < endpoints.length; i++) {
      if (!unique.length || Math.abs(endpoints[i] - unique[unique.length - 1]) > COORD_EPS) {
        unique.push(endpoints[i]);
      }
    }
    for (let i = 0; i + 1 < unique.length; i++) {
      const a = unique[i];
      const b = unique[i + 1];
      if (b - a <= COORD_EPS) continue;
      const mid = (a + b) / 2;
      let covered = false;
      for (let j = 0; j < intervals.length; j++) {
        if (mid > intervals[j][0] - COORD_EPS && mid < intervals[j][1] + COORD_EPS) {
          covered = true;
          break;
        }
      }
      if (!covered) continue;
      let left = false;
      let right = false;
      for (let j = 0; j < rooms.length; j++) {
        const room = rooms[j];
        const roomRight = room.x + room.width;
        const roomLeft = room.x;
        if (!roomCoversY(room, mid)) continue;
        if (Math.abs(roomRight - x) <= COORD_EPS) left = true;
        if (Math.abs(roomLeft - x) <= COORD_EPS) right = true;
      }
      addSegment(x, a, x, b, !(left && right));
    }
  }

  segments.sort(function (s1, s2) {
    if (s1.y1 !== s2.y1) return s1.y1 - s2.y1;
    if (s1.x1 !== s2.x1) return s1.x1 - s2.x1;
    if (s1.y2 !== s2.y2) return s1.y2 - s2.y2;
    return s1.x2 - s2.x2;
  });

  return segments;
}

module.exports = {
  DEMO_FLOORPLAN,
  getDemoFloorplan,
  getRoomAt,
  checkFloorplanPlacement,
  buildWallSegments,
};
