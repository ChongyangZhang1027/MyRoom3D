/**
 * 家具摆放物理避让守卫
 * 与 checkPlacement / checkFloorplanPlacement 使用完全一致的 OBB 判定，
 * 保证家具不穿墙、不跨分区、不互相重叠。
 */
const { getOBBCorners, obbOverlap } = require('./geometry');
const { getRoomAt } = require('./floorplan');

const EPS = 0.005;
const PATH_STEP = 0.05;

const SPIRAL_RADII = [0.06, 0.12, 0.2, 0.32, 0.5, 0.75, 1.05, 1.45, 2.0];
const DIRECTION_COUNT = 16;
const GRID_STEP = 0.25;

function isPlacementValid(candidate, others, room, floorplan, getDims) {
  if (!candidate) return false;
  const dims = getDims ? getDims(candidate) : candidate.dimensions;
  if (!dims) return false;

  const corners = getOBBCorners(candidate, dims);
  let xmin = Infinity;
  let xmax = -Infinity;
  let ymin = Infinity;
  let ymax = -Infinity;
  for (let i = 0; i < corners.length; i++) {
    const cx = corners[i][0];
    const cy = corners[i][1];
    xmin = Math.min(xmin, cx);
    xmax = Math.max(xmax, cx);
    ymin = Math.min(ymin, cy);
    ymax = Math.max(ymax, cy);
  }

  if (floorplan && Array.isArray(floorplan.rooms) && floorplan.rooms.length) {
    let contained = false;
    for (let i = 0; i < floorplan.rooms.length; i++) {
      const roomRect = floorplan.rooms[i];
      if (!roomRect) continue;
      if (
        xmin >= roomRect.x - EPS &&
        xmax <= roomRect.x + roomRect.width + EPS &&
        ymin >= roomRect.y - EPS &&
        ymax <= roomRect.y + roomRect.depth + EPS
      ) {
        contained = true;
        break;
      }
    }
    if (!contained) return false;
  } else {
    if (!room) return false;
    if (
      xmin < -EPS ||
      xmax > room.width + EPS ||
      ymin < -EPS ||
      ymax > room.depth + EPS
    ) {
      return false;
    }
  }

  const list = Array.isArray(others) ? others : [];
  for (let i = 0; i < list.length; i++) {
    const other = list[i];
    if (!other) continue;
    if (candidate.id !== undefined && candidate.id === other.id) continue;
    const otherDims = getDims ? getDims(other) : other.dimensions;
    if (!otherDims) continue;
    if (obbOverlap(candidate, dims, other, otherDims).overlap) {
      return false;
    }
  }

  return true;
}

function resolvePlacement(candidate, targetX, targetY, others, room, floorplan, getDims) {
  if (!candidate) return null;

  // 起点本身非法（例如旋转后尚未撤销、旧方案数据）时没有连续合法路径可检查，
  // 此时退化为仅校验落点合法性与所在分区，避免返回 null。
  const startValid = isPlacementValid(candidate, others, room, floorplan, getDims);

  function checkReachable(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const tmp = Object.assign({}, candidate, { x: x, y: y });
    if (!isPlacementValid(tmp, others, room, floorplan, getDims)) return null;
    if (floorplan && Array.isArray(floorplan.rooms) && floorplan.rooms.length) {
      const currentRoom = getRoomAt(floorplan, candidate.x, candidate.y);
      if (currentRoom) {
        const targetRoom = getRoomAt(floorplan, x, y);
        if (!targetRoom || targetRoom.id !== currentRoom.id) return null;
      }
    }
    if (
      startValid &&
      !isPathClear(candidate, { x: x, y: y }, others, room, floorplan, getDims)
    ) {
      return null;
    }
    return { x: x, y: y };
  }

  // 1) 精确目标
  let resolved = checkReachable(targetX, targetY);
  if (resolved) return resolved;

  // 2) 沿轴滑行
  resolved = checkReachable(targetX, candidate.y);
  if (resolved) return resolved;
  resolved = checkReachable(candidate.x, targetY);
  if (resolved) return resolved;

  // 3) 环形/螺旋搜索
  let best = null;
  let bestDistSq = Infinity;
  for (let ri = 0; ri < SPIRAL_RADII.length; ri++) {
    const radius = SPIRAL_RADII[ri];
    for (let di = 0; di < DIRECTION_COUNT; di++) {
      const angle = (Math.PI * 2 * di) / DIRECTION_COUNT;
      const x = targetX + radius * Math.cos(angle);
      const y = targetY + radius * Math.sin(angle);
      const hit = checkReachable(x, y);
      if (!hit) continue;
      const dx = x - targetX;
      const dy = y - targetY;
      const distSq = dx * dx + dy * dy;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        best = hit;
      }
    }
  }
  if (best) return best;
  // 搜索范围内没有可达点时保持原地；原地本身不合法时返回 null
  return checkReachable(candidate.x, candidate.y);
}

/**
 * 检查家具从 from 到 to 的直线连续移动路径是否畅通。
 * from / to 为带 x、y 的家具候选对象，使用 from 的 rotation 与 id 构造采样候选。
 * 采样步长不超过 0.05m（包含起点与终点快照），任一点非法立即返回 false。
 */
function isPathClear(from, to, others, room, floorplan, getDims) {
  if (!from || !to) return false;
  const fromX = from.x;
  const fromY = from.y;
  const toX = to.x;
  const toY = to.y;
  if (
    !Number.isFinite(fromX) ||
    !Number.isFinite(fromY) ||
    !Number.isFinite(toX) ||
    !Number.isFinite(toY)
  ) {
    return false;
  }
  const dx = toX - fromX;
  const dy = toY - fromY;
  const dist = Math.sqrt(dx * dx + dy * dy);
  const steps = Math.max(1, Math.ceil(dist / PATH_STEP));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = fromX + dx * t;
    const y = fromY + dy * t;
    const sample = Object.assign({}, from, { x: x, y: y });
    if (!isPlacementValid(sample, others, room, floorplan, getDims)) {
      return false;
    }
  }
  return true;
}

function resolveDims(candidate, getDims) {
  if (!candidate) return null;
  return getDims ? getDims(candidate) : candidate.dimensions;
}

function getBBoxHalfExtents(candidate, dims) {
  const probe = Object.assign({}, candidate, { x: 0, y: 0 });
  const corners = getOBBCorners(probe, dims);
  let hx = 0;
  let hy = 0;
  for (let i = 0; i < corners.length; i++) {
    hx = Math.max(hx, Math.abs(corners[i][0]));
    hy = Math.max(hy, Math.abs(corners[i][1]));
  }
  return { hx: hx, hy: hy };
}

function findFreeSpot(candidate, others, room, floorplan, getDims, preferred) {
  if (!candidate) return null;
  const dims = resolveDims(candidate, getDims);
  if (!dims) return null;

  function check(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const tmp = Object.assign({}, candidate, { x: x, y: y });
    return isPlacementValid(tmp, others, room, floorplan, getDims) ? { x: x, y: y } : null;
  }

  if (
    preferred &&
    Number.isFinite(preferred.x) &&
    Number.isFinite(preferred.y)
  ) {
    const preferredSpot = check(preferred.x, preferred.y);
    if (preferredSpot) return preferredSpot;
  }

  const prefX = preferred && Number.isFinite(preferred.x)
    ? preferred.x
    : (Number.isFinite(candidate.x) ? candidate.x : 0);
  const prefY = preferred && Number.isFinite(preferred.y)
    ? preferred.y
    : (Number.isFinite(candidate.y) ? candidate.y : 0);

  const half = getBBoxHalfExtents(candidate, dims);
  const hx = half.hx;
  const hy = half.hy;

  const points = [];
  function addPoint(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    points.push({ x: x, y: y });
  }

  function addGrid(x0, y0, x1, y1) {
    if (x1 < x0 - 1e-9 || y1 < y0 - 1e-9) return;
    const nx = Math.floor((x1 - x0) / GRID_STEP + 1e-9);
    const ny = Math.floor((y1 - y0) / GRID_STEP + 1e-9);
    const xs = [];
    const ys = [];
    for (let ix = 0; ix <= nx; ix++) xs.push(x0 + ix * GRID_STEP);
    if (nx * GRID_STEP < x1 - x0 - 1e-9) xs.push(x1);
    for (let iy = 0; iy <= ny; iy++) ys.push(y0 + iy * GRID_STEP);
    if (ny * GRID_STEP < y1 - y0 - 1e-9) ys.push(y1);
    for (let i = 0; i < xs.length; i++) {
      for (let j = 0; j < ys.length; j++) {
        addPoint(xs[i], ys[j]);
      }
    }
  }

  function addRectCandidates(x0, y0, width, depth) {
    if (!(width > 0) || !(depth > 0)) return;
    // 中心
    addPoint(x0 + width / 2, y0 + depth / 2);
    // 按 0.25m 步长铺满分区的网格
    addGrid(x0, y0, x0 + width, y0 + depth);
    // 四角内缩半个家具尺寸，并沿内缩边界补点，确保贴墙位置可达
    if (width >= hx * 2 - 1e-9 && depth >= hy * 2 - 1e-9) {
      const left = x0 + hx;
      const right = x0 + width - hx;
      const bottom = y0 + hy;
      const top = y0 + depth - hy;
      addPoint(left, bottom);
      addPoint(right, bottom);
      addPoint(left, top);
      addPoint(right, top);
      addGrid(left, bottom, right, top);
    }
  }

  if (floorplan && Array.isArray(floorplan.rooms) && floorplan.rooms.length) {
    for (let i = 0; i < floorplan.rooms.length; i++) {
      const roomRect = floorplan.rooms[i];
      if (!roomRect) continue;
      addRectCandidates(roomRect.x, roomRect.y, roomRect.width, roomRect.depth);
    }
  } else {
    if (!room) return null;
    addRectCandidates(0, 0, room.width, room.depth);
  }

  for (let i = 0; i < points.length; i++) {
    const dx = points[i].x - prefX;
    const dy = points[i].y - prefY;
    points[i].distSq = dx * dx + dy * dy;
  }
  points.sort(function (a, b) {
    return a.distSq - b.distSq;
  });

  for (let i = 0; i < points.length; i++) {
    const found = check(points[i].x, points[i].y);
    if (found) return found;
  }
  return null;
}

module.exports = {
  isPlacementValid,
  isPathClear,
  resolvePlacement,
  findFreeSpot,
};
