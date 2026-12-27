/**
 * 2D 平面几何与尺寸校验（OBB + 分离轴定理 SAT）
 * 房间坐标系：左下角为 (0,0)，X 轴向右为宽，Y 轴向上为深，单位米。
 */
const EPS = 0.005;

function toRad(deg) {
  return (deg || 0) * Math.PI / 180;
}

function getAxes(rotation) {
  const r = toRad(rotation);
  const c = Math.cos(r);
  const s = Math.sin(r);
  return { ux: [c, s], uy: [-s, c] };
}

function getOBBCorners(item, dims) {
  const w = dims.width / 2;
  const d = dims.depth / 2;
  const axes = getAxes(item.rotation);
  const locals = [[-w, -d], [w, -d], [w, d], [-w, d]];
  const out = [];
  for (let i = 0; i < locals.length; i++) {
    const lx = locals[i][0];
    const ly = locals[i][1];
    out.push([
      item.x + lx * axes.ux[0] + ly * axes.uy[0],
      item.y + lx * axes.ux[1] + ly * axes.uy[1],
    ]);
  }
  return out;
}

function pointInOBB(px, py, item, dims) {
  const dx = px - item.x;
  const dy = py - item.y;
  const axes = getAxes(item.rotation);
  const lx = dx * axes.ux[0] + dy * axes.ux[1];
  const ly = dx * axes.uy[0] + dy * axes.uy[1];
  return Math.abs(lx) <= dims.width / 2 + 0.02 && Math.abs(ly) <= dims.depth / 2 + 0.02;
}

function projectExtent(center, axes, dims, axis) {
  const c = Math.abs(axis[0] * axes.ux[0] + axis[1] * axes.ux[1]) * dims.width / 2;
  const d = Math.abs(axis[0] * axes.uy[0] + axis[1] * axes.uy[1]) * dims.depth / 2;
  const centerProj = center[0] * axis[0] + center[1] * axis[1];
  return { center: centerProj, extent: c + d };
}

function obbOverlap(a, aDims, b, bDims) {
  const axA = getAxes(a.rotation);
  const axB = getAxes(b.rotation);
  const axes = [axA.ux, axA.uy, axB.ux, axB.uy];
  const ca = [a.x, a.y];
  const cb = [b.x, b.y];
  let minOverlap = Infinity;
  for (let i = 0; i < axes.length; i++) {
    const pa = projectExtent(ca, axA, aDims, axes[i]);
    const pb = projectExtent(cb, axB, bDims, axes[i]);
    const overlap = pa.extent + pb.extent - Math.abs(pa.center - pb.center);
    if (overlap <= EPS) {
      return { overlap: false, depth: 0 };
    }
    if (overlap < minOverlap) {
      minOverlap = overlap;
    }
  }
  return { overlap: true, depth: minOverlap };
}

function checkPlacement(items, room, getDims) {
  const issues = [];
  const itemStatus = {};
  const clearances = {};
  const W = room.width;
  const D = room.depth;
  const resolveDims = getDims || function (item) { return item.dimensions; };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const dims = resolveDims(item);
    if (!dims) continue;
    const corners = getOBBCorners(item, dims);
    let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    for (let j = 0; j < corners.length; j++) {
      xmin = Math.min(xmin, corners[j][0]);
      xmax = Math.max(xmax, corners[j][0]);
      ymin = Math.min(ymin, corners[j][1]);
      ymax = Math.max(ymax, corners[j][1]);
    }
    const clearance = Math.min(xmin, W - xmax, ymin, D - ymax);
    clearances[item.id] = clearance;
    const overflow = -clearance;
    if (overflow > EPS) {
      itemStatus[item.id] = 'boundary';
      issues.push({
        type: 'boundary',
        itemIds: [item.id],
        message: item.name + ' 超出房间边界 ' + (Math.round(overflow * 100) / 100).toFixed(2) + ' m',
      });
    } else {
      itemStatus[item.id] = 'ok';
    }
  }

  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      const da = resolveDims(a);
      const db = resolveDims(b);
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

module.exports = {
  toRad,
  getAxes,
  getOBBCorners,
  pointInOBB,
  obbOverlap,
  checkPlacement,
};
