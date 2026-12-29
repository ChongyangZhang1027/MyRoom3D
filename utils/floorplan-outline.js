'use strict';

/**
 * 平面图外轮廓多边形（outline）几何工具
 * -------------------------------------------------------------
 * 设计原则：
 * 1) 外轮廓是平面图识别的第一真值：先沿粗黑外墙确定多边形，再只在轮廓内部
 *    做房间识别与分割；轮廓外的缺角/凹口天然不存在，不需要事后补洞。
 * 2) bounds 是从 outline 派生的最大外接矩形；cutouts 是 bounds 减去 outline
 *    的矩形分解，仅用于兼容旧渲染/旧数据，不参与室内面积判定。
 * 3) 坐标系与 SceneSpec 一致：原点在外轮廓左下角，x 向右、y 向上，单位米。
 * 4) 纯 CommonJS，零 Node 内置依赖，可在小程序中直接运行。
 */

const EPS = 0.005;
const DUP_EPS = 0.02;

function round2(value) {
  return Math.round(value * 100) / 100;
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function toNumber(value) {
  if (typeof value === 'number') return isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return isFinite(n) ? n : null;
  }
  return null;
}

function clone(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach(function (key) {
      out[key] = clone(value[key]);
    });
    return out;
  }
  return value;
}

/** 鞋带公式：有向面积，逆时针为正（x 右、y 上） */
function signedArea(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

function polygonArea(points) {
  return Math.abs(signedArea(points));
}

function polygonBounds(points) {
  if (!Array.isArray(points) || points.length === 0) {
    return { x: 0, y: 0, width: 0, depth: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p) continue;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!isFinite(minX)) return { x: 0, y: 0, width: 0, depth: 0 };
  return {
    x: round2(minX),
    y: round2(minY),
    width: round2(maxX - minX),
    depth: round2(maxY - minY),
  };
}

/** 射线法：点是否在多边形内（边界按内处理） */
function pointInPolygon(px, py, points) {
  if (!Array.isArray(points) || points.length < 3) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[j];
    const b = points[i];
    if (!a || !b) continue;
    // 边界判定
    const cross = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
    if (
      Math.abs(cross) <= 1e-6 &&
      px >= Math.min(a.x, b.x) - 1e-6 &&
      px <= Math.max(a.x, b.x) + 1e-6 &&
      py >= Math.min(a.y, b.y) - 1e-6 &&
      py <= Math.max(a.y, b.y) + 1e-6
    ) {
      return true;
    }
    const intersect =
      (a.y > py) !== (b.y > py) &&
      px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y) + a.x;
    if (intersect) inside = !inside;
  }
  return inside;
}

function segmentsIntersect(a, b, c, d) {
  function orient(p, q, r) {
    return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  }
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return (
    ((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
    ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))
  );
}

/** 非相邻边不自交（允许共端点） */
function isSimplePolygon(points) {
  if (!Array.isArray(points) || points.length < 3) return false;
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const a1 = points[i];
    const a2 = points[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const b1 = points[j];
      const b2 = points[(j + 1) % n];
      if (segmentsIntersect(a1, a2, b1, b2)) return false;
    }
  }
  return true;
}

function extractPoints(raw) {
  if (!raw) return [];
  let list = raw;
  if (!Array.isArray(list) && typeof list === 'object') {
    list = raw.points || raw.vertices || raw.outline || [];
  }
  if (!Array.isArray(list)) return [];
  // 扁平数字数组 [x1,y1,x2,y2,...]
  if (list.length > 0 && typeof list[0] === 'number') {
    const flat = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      const x = toNumber(list[i]);
      const y = toNumber(list[i + 1]);
      if (x !== null && y !== null) flat.push({ x: x, y: y });
    }
    return flat;
  }
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item) continue;
    let x = null;
    let y = null;
    if (Array.isArray(item)) {
      x = toNumber(item[0]);
      y = toNumber(item[1]);
    } else if (typeof item === 'object') {
      x = toNumber(item.x !== undefined ? item.x : item.X);
      y = toNumber(item.y !== undefined ? item.y : item.Y);
    }
    if (x !== null && y !== null) out.push({ x: x, y: y });
  }
  return out;
}

/**
 * 归一化外轮廓多边形：
 * - 去重复点、去共线点、去末尾闭合点
 * - 统一逆时针方向
 * - 平移到左下角原点（同时返回 shiftX/shiftY 供房间坐标同步平移）
 * - 校验面积、自交、顶点数
 * 返回 { points, bounds, area, shiftX, shiftY, valid, errors }
 */
function normalizeOutline(raw, bounds) {
  let points = extractPoints(raw).map(function (p) {
    return { x: round2(p.x), y: round2(p.y) };
  });
  const errors = [];
  if (points.length < 3) {
    return {
      points: [],
      bounds: { x: 0, y: 0, width: 0, depth: 0 },
      area: 0,
      shiftX: 0,
      shiftY: 0,
      valid: false,
      errors: ['OUTLINE_TOO_FEW_POINTS: 外轮廓至少需要 3 个顶点'],
    };
  }
  // 去掉闭合重复点
  const first = points[0];
  const last = points[points.length - 1];
  if (Math.abs(first.x - last.x) < DUP_EPS && Math.abs(first.y - last.y) < DUP_EPS) {
    points.pop();
  }
  // 去连续重复点
  const dedup = [];
  for (let i = 0; i < points.length; i++) {
    const prev = dedup.length > 0 ? dedup[dedup.length - 1] : null;
    if (prev && Math.abs(prev.x - points[i].x) < DUP_EPS && Math.abs(prev.y - points[i].y) < DUP_EPS) {
      continue;
    }
    dedup.push(points[i]);
  }
  points = dedup;
  // 去共线中间点
  let changed = true;
  while (changed && points.length >= 3) {
    changed = false;
    const next = [];
    for (let i = 0; i < points.length; i++) {
      const prev = points[(i - 1 + points.length) % points.length];
      const cur = points[i];
      const nxt = points[(i + 1) % points.length];
      const cross = (cur.x - prev.x) * (nxt.y - cur.y) - (cur.y - prev.y) * (nxt.x - cur.x);
      if (Math.abs(cross) <= EPS && (nxt.x - prev.x) * (cur.x - prev.x) >= 0) {
        changed = true;
        continue;
      }
      next.push(cur);
    }
    points = next;
  }
  if (points.length < 3) {
    return {
      points: [],
      bounds: { x: 0, y: 0, width: 0, depth: 0 },
      area: 0,
      shiftX: 0,
      shiftY: 0,
      valid: false,
      errors: ['OUTLINE_DEGENERATE: 外轮廓顶点共线'],
    };
  }
  const area = polygonArea(points);
  if (area < 0.05) {
    errors.push('OUTLINE_TOO_SMALL: 外轮廓面积过小');
  }
  if (!isSimplePolygon(points)) {
    errors.push('OUTLINE_SELF_INTERSECT: 外轮廓存在自交');
  }
  if (signedArea(points) < 0) points.reverse();
  const b = polygonBounds(points);
  const shiftX = -b.x;
  const shiftY = -b.y;
  if (shiftX !== 0 || shiftY !== 0) {
    points = points.map(function (p) {
      return { x: round2(p.x + shiftX), y: round2(p.y + shiftY) };
    });
  }
  const finalBounds = { width: b.width, depth: b.depth, height: bounds && bounds.height > 0 ? bounds.height : 2.9 };
  return {
    points: points,
    bounds: finalBounds,
    area: round4(polygonArea(points)),
    shiftX: shiftX,
    shiftY: shiftY,
    valid: errors.length === 0,
    errors: errors,
  };
}

/**
 * 正交切片：把 rect 按 outline 顶点坐标切成小格，中心落在多边形内的归为
 * inside，其余归为 outside，再把相邻小格合并为不重叠矩形。
 * 对正交轮廓（L 形/凹形/阶梯形）结果是精确值；含斜边时细分可逼近。
 */
function sliceRects(rect, points, refine) {
  const rx1 = rect.x;
  const ry1 = rect.y;
  const rx2 = rect.x + rect.width;
  const ry2 = rect.y + rect.depth;
  if (!(rx2 > rx1 + 1e-6) || !(ry2 > ry1 + 1e-6)) {
    return { inside: [], outside: [] };
  }
  const xs = [rx1, rx2];
  const ys = [ry1, ry2];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.x > rx1 + 1e-4 && p.x < rx2 - 1e-4) xs.push(p.x);
    if (p.y > ry1 + 1e-4 && p.y < ry2 - 1e-4) ys.push(p.y);
  }
  if (refine && refine > 1) {
    const sx = xs.slice();
    const sy = ys.slice();
    for (let i = 0; i + 1 < sx.length; i++) {
      const step = (sx[i + 1] - sx[i]) / refine;
      if (step > 0.02) for (let k = 1; k < refine; k++) xs.push(round4(sx[i] + step * k));
    }
    for (let i = 0; i + 1 < sy.length; i++) {
      const step = (sy[i + 1] - sy[i]) / refine;
      if (step > 0.02) for (let k = 1; k < refine; k++) ys.push(round4(sy[i] + step * k));
    }
  }
  xs.sort(function (a, b) { return a - b; });
  ys.sort(function (a, b) { return a - b; });
  const ux = [xs[0]];
  const uy = [ys[0]];
  for (let i = 1; i < xs.length; i++) if (xs[i] - ux[ux.length - 1] > 1e-4) ux.push(xs[i]);
  for (let i = 1; i < ys.length; i++) if (ys[i] - uy[uy.length - 1] > 1e-4) uy.push(ys[i]);

  function mergeCells(cells) {
    // 先按 y 区间分组横向合并
    const rows = [];
    for (let j = 0; j < uy.length - 1; j++) {
      let cur = null;
      for (let i = 0; i < ux.length - 1; i++) {
        const key = j * (ux.length - 1) + i;
        if (!cells[key]) {
          cur = null;
          continue;
        }
        const x1 = ux[i];
        const y1 = uy[j];
        const x2 = ux[i + 1];
        const y2 = uy[j + 1];
        if (cur && Math.abs(cur.y - y1) < 1e-4 && Math.abs(cur.y + cur.depth - y2) < 1e-4 &&
            Math.abs(cur.x + cur.width - x1) < 1e-4) {
          cur.width = round4(x2 - cur.x);
        } else {
          cur = { x: round4(x1), y: round4(y1), width: round4(x2 - x1), depth: round4(y2 - y1) };
          rows.push(cur);
        }
      }
    }
    // 再纵向合并 x 区间与宽度完全一致的相邻行
    let merged = true;
    while (merged) {
      merged = false;
      for (let a = 0; a < rows.length; a++) {
        for (let b = a + 1; b < rows.length; b++) {
          const r1 = rows[a];
          const r2 = rows[b];
          if (!r1 || !r2) continue;
          if (Math.abs(r1.x - r2.x) < 1e-4 && Math.abs(r1.width - r2.width) < 1e-4) {
            if (Math.abs(r1.y + r1.depth - r2.y) < 1e-4) {
              r1.depth = round4(r2.y + r2.depth - r1.y);
              rows[b] = null;
              merged = true;
              break;
            }
            if (Math.abs(r2.y + r2.depth - r1.y) < 1e-4) {
              r2.depth = round4(r1.y + r1.depth - r2.y);
              rows[a] = null;
              merged = true;
              break;
            }
          }
        }
        if (merged) break;
      }
      for (let k = rows.length - 1; k >= 0; k--) if (!rows[k]) rows.splice(k, 1);
    }
    return rows
      .map(function (r) {
        return {
          x: round2(r.x),
          y: round2(r.y),
          width: round2(r.width),
          depth: round2(r.depth),
        };
      })
      .filter(function (r) { return r.width >= 0.02 && r.depth >= 0.02; });
  }

  const insideCells = new Array((ux.length - 1) * (uy.length - 1)).fill(0);
  const outsideCells = new Array((ux.length - 1) * (uy.length - 1)).fill(0);
  for (let j = 0; j < uy.length - 1; j++) {
    const cy = (uy[j] + uy[j + 1]) / 2;
    for (let i = 0; i < ux.length - 1; i++) {
      const cx = (ux[i] + ux[i + 1]) / 2;
      const idx = j * (ux.length - 1) + i;
      if (pointInPolygon(cx, cy, points)) insideCells[idx] = 1;
      else outsideCells[idx] = 1;
    }
  }
  return { inside: mergeCells(insideCells), outside: mergeCells(outsideCells) };
}

function rectArea(rect) {
  return rect && rect.width > 0 && rect.depth > 0 ? rect.width * rect.depth : 0;
}

/** 矩形与多边形交集的面积 */
function rectPolygonIntersectionArea(rect, points, options) {
  if (!rect || !points || points.length < 3) return 0;
  const sliced = sliceRects(rect, points, options && options.refine);
  return round4(sliced.inside.reduce(function (sum, r) { return sum + rectArea(r); }, 0));
}

/**
 * 把房间矩形裁到外轮廓内部：
 * - 返回最大连通内接矩形；若交集不足 40% 或面积过小则返回 null（整间删除）
 * - 返回 { rect, ratio, pieces }
 */
function clipRectToOutline(rect, points, options) {
  if (!rect || !points || points.length < 3) return null;
  const sliced = sliceRects(rect, points, options && options.refine);
  const pieces = sliced.inside.sort(function (a, b) { return rectArea(b) - rectArea(a); });
  if (pieces.length === 0) return null;
  const totalInside = pieces.reduce(function (sum, r) { return sum + rectArea(r); }, 0);
  const ratio = rectArea(rect) > 0 ? totalInside / rectArea(rect) : 0;
  if (ratio < 0.4 || totalInside < 0.05) return null;
  return { rect: pieces[0], ratio: round4(ratio), pieces: pieces };
}

/** 外接矩形减去外轮廓多边形，返回室外缺角矩形列表（兼容旧 cutouts 字段） */
function outlineToCutouts(points, bounds) {
  const b = bounds && bounds.width > 0 && bounds.depth > 0
    ? { x: 0, y: 0, width: bounds.width, depth: bounds.depth }
    : polygonBounds(points);
  if (!(b.width > 0) || !(b.depth > 0) || !points || points.length < 3) return [];
  const sliced = sliceRects(b, points);
  return sliced.outside
    .filter(function (r) { return rectArea(r) >= 0.02; })
    .map(function (r, index) {
      return Object.assign({ id: 'cutout-' + (index + 1), area: round2(rectArea(r)) }, r);
    });
}

/** 给识别提示词用的轮廓坐标描述 */
function describeOutline(points) {
  if (!Array.isArray(points) || points.length < 3) return '';
  const parts = points.map(function (p) {
    return '(' + p.x.toFixed(2) + ',' + p.y.toFixed(2) + ')';
  });
  const b = polygonBounds(points);
  return (
    '已确定的真实外墙轮廓：' + points.length + ' 个顶点（逆时针闭合，单位米，左下角为原点）：' +
    parts.join(' → ') + ' → 闭合。' +
    '外接矩形宽 ' + b.width.toFixed(2) + ' m、深 ' + b.depth.toFixed(2) + ' m，' +
    '轮廓内面积 ' + polygonArea(points).toFixed(2) + ' m²。' +
    '轮廓外的空白区域全是室外，绝不属于房子。'
  );
}

module.exports = {
  normalizeOutline,
  signedArea,
  polygonArea,
  polygonBounds,
  pointInPolygon,
  isSimplePolygon,
  sliceRects,
  rectPolygonIntersectionArea,
  clipRectToOutline,
  outlineToCutouts,
  describeOutline,
  rectArea,
  clone,
};
