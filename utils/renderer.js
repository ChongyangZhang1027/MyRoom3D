/**
 * 轻量 3D 轴测 / 2D 平面渲染器（Canvas 2D，无第三方依赖）
 * 将 GLB 三角网格按真实米制坐标投影到手机屏幕，支持房间、网格、墙体、
 * 家具着色、选中/冲突高亮和尺寸标注。
 */
const { getOBBCorners, getAxes } = require('./geometry');
const { getModel, getItemDimensions, formatSize } = require('./models');
const { createFallbackMesh } = require('./glb-loader');

const LIGHT = (function () {
  const x = -0.45, y = -0.55, z = 0.85;
  const len = Math.sqrt(x * x + y * y + z * z);
  return [x / len, y / len, z / len];
})();

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function createRenderer(canvas, ctx, width, height) {
  const r = {
    canvas: canvas,
    ctx: ctx,
    width: width,
    height: height,
    mode: 'iso',
    yaw: -35 * Math.PI / 180,
    pitch: 35 * Math.PI / 180,
    scale: 80,
    panX: 0,
    panY: 0,
    originX: 0,
    originY: 0,
    room: { width: 4.2, depth: 3.6, height: 2.8 },
  };

  function cosA() { return Math.cos(r.yaw); }
  function sinA() { return Math.sin(r.yaw); }
  function sinP() { return Math.sin(r.pitch); }
  function cosP() { return Math.cos(r.pitch); }

  function groundDepth(x, y) {
    return x * sinA() + y * cosA();
  }

  function groundU(x, y) {
    return x * cosA() - y * sinA();
  }

  function updateOrigin() {
    const W = r.room.width;
    const D = r.room.depth;
    const H = r.room.height;
    const uCenter = groundU(W / 2, D / 2);
    const vCenter = groundDepth(W / 2, D / 2);
    r.originX = r.width / 2 + r.panX - uCenter * r.scale;
    r.originY = r.height / 2 + r.panY - vCenter * r.scale * sinP() + (H / 2) * r.scale * cosP();
  }

  function project(x, y, z) {
    return {
      x: r.originX + groundU(x, y) * r.scale,
      y: r.originY + groundDepth(x, y) * r.scale * sinP() - z * r.scale * cosP(),
      depth: groundDepth(x, y) * cosP() + z * sinP(),
    };
  }

  function screenToWorld(sx, sy) {
    const u = (sx - r.originX) / r.scale;
    const v = (sy - r.originY) / (r.scale * sinP());
    return {
      x: u * cosA() + v * sinA(),
      y: -u * sinA() + v * cosA(),
    };
  }

  function fitToRoom(room, keepPan) {
    r.room = room;
    r.pitch = r.mode === 'top' ? Math.PI / 2 : 35 * Math.PI / 180;
    if (!keepPan) {
      r.panX = 0;
      r.panY = 0;
    }
    const W = room.width;
    const D = room.depth;
    const H = room.height;
    const pts = [
      [0, 0, 0], [W, 0, 0], [W, D, 0], [0, D, 0],
      [0, 0, H], [W, 0, H], [W, D, H], [0, D, H],
    ];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const u = groundU(pts[i][0], pts[i][1]);
      const v = groundDepth(pts[i][0], pts[i][1]);
      const sx = u;
      const sy = v * sinP() - pts[i][2] * cosP();
      minX = Math.min(minX, sx);
      maxX = Math.max(maxX, sx);
      minY = Math.min(minY, sy);
      maxY = Math.max(maxY, sy);
    }
    const availW = Math.max(120, r.width - 72);
    const availH = Math.max(120, r.height - 96);
    const s = Math.min(availW / Math.max(0.5, maxX - minX), availH / Math.max(0.5, maxY - minY));
    r.scale = clamp(s, 22, 190);
    updateOrigin();
  }

  function setViewport(w, h, dpr) {
    r.width = w;
    r.height = h;
    if (r.canvas) {
      r.canvas.width = Math.round(w * dpr);
      r.canvas.height = Math.round(h * dpr);
    }
    if (r.ctx) {
      r.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    fitToRoom(r.room, true);
  }

  function setMode(mode) {
    r.mode = mode;
    fitToRoom(r.room, false);
  }

  function rotateView(deltaDeg) {
    r.yaw += deltaDeg * Math.PI / 180;
    fitToRoom(r.room, true);
  }

  function zoomBy(factor) {
    r.scale = clamp(r.scale * factor, 22, 190);
    updateOrigin();
  }

  function fillPoly(pts, fill, stroke, lineWidth) {
    const ctx = r.ctx;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth || 1; ctx.stroke(); }
  }

  function drawPill(x, y, text, bg, fg) {
    const ctx = r.ctx;
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const w = ctx.measureText(text).width + 14;
    const h = 20;
    roundRectPath(ctx, x - w / 2, y - h / 2, w, h, 9);
    ctx.fillStyle = bg || 'rgba(33,43,59,0.84)';
    ctx.fill();
    ctx.fillStyle = fg || '#ffffff';
    ctx.fillText(text, x, y + 0.5);
  }

  function drawFloorAndWalls(scene) {
    const ctx = r.ctx;
    const room = scene.room;
    const W = room.width;
    const D = room.depth;
    const H = room.height;
    const floor = [project(0, 0, 0), project(W, 0, 0), project(W, D, 0), project(0, D, 0)];
    fillPoly(floor, r.mode === 'top' ? '#f8f2e8' : '#f3eadb', '#d6c6ae', 1.4);

    // 网格：0.5m 细线，1m 主线
    const step = r.scale > 55 ? 0.5 : 1.0;
    for (let x = step; x < W - 0.001; x += step) {
      const major = Math.abs(x - Math.round(x)) < 0.01;
      const p1 = project(x, 0, 0);
      const p2 = project(x, D, 0);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = major ? 'rgba(160,138,110,0.38)' : 'rgba(160,138,110,0.16)';
      ctx.lineWidth = major ? 1 : 0.6;
      ctx.stroke();
    }
    for (let y = step; y < D - 0.001; y += step) {
      const major = Math.abs(y - Math.round(y)) < 0.01;
      const p1 = project(0, y, 0);
      const p2 = project(W, y, 0);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = major ? 'rgba(160,138,110,0.38)' : 'rgba(160,138,110,0.16)';
      ctx.lineWidth = major ? 1 : 0.6;
      ctx.stroke();
    }

    if (r.mode === 'top') {
      ctx.strokeStyle = '#9a876d';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      return;
    }

    // 选择离相机最远的两面墙作为背景墙
    const walls = [
      { name: 'y0', depth: groundDepth(W / 2, 0), pts: [[0, 0], [W, 0]], shade: '#fbf7f0' },
      { name: 'yD', depth: groundDepth(W / 2, D), pts: [[0, D], [W, D]], shade: '#efe7d9' },
      { name: 'x0', depth: groundDepth(0, D / 2), pts: [[0, 0], [0, D]], shade: '#f5eee2' },
      { name: 'xW', depth: groundDepth(W, D / 2), pts: [[W, 0], [W, D]], shade: '#ebe1d0' },
    ].sort(function (a, b) { return a.depth - b.depth; });

    for (let i = 0; i < 2; i++) {
      const wall = walls[i];
      const a = wall.pts[0];
      const b = wall.pts[1];
      const quad = [
        project(a[0], a[1], 0),
        project(b[0], b[1], 0),
        project(b[0], b[1], H),
        project(a[0], a[1], H),
      ];
      fillPoly(quad, wall.shade, '#cbbba3', 1.2);
      const base1 = project(a[0], a[1], 0.08);
      const base2 = project(b[0], b[1], 0.08);
      ctx.beginPath();
      ctx.moveTo(base1.x, base1.y);
      ctx.lineTo(base2.x, base2.y);
      ctx.strokeStyle = 'rgba(150,130,105,0.45)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  function drawRoomDimensions(scene) {
    const room = scene.room;
    const W = room.width;
    const D = room.depth;
    const H = room.height;
    const pW = project(W / 2, -0.28, 0);
    const pD = project(-0.28, D / 2, 0);
    drawPill(pW.x, pW.y, '宽 ' + formatSize(W) + ' m', 'rgba(46,61,82,0.88)');
    drawPill(pD.x, pD.y, '深 ' + formatSize(D) + ' m', 'rgba(46,61,82,0.88)');
    if (r.mode === 'iso') {
      const pH = project(-0.22, D + 0.22, H / 2);
      drawPill(pH.x, pH.y, '高 ' + formatSize(H) + ' m', 'rgba(46,61,82,0.72)');
    }
  }

  function drawFurniture(scene) {
    const ctx = r.ctx;
    const tris = [];
    const items = scene.items || [];
    const meshes = scene.meshes || {};
    const cA = cosA();
    const sA = sinA();
    const cP = cosP();
    const sP = sinP();
    const viewX = sA * cP;
    const viewY = cA * cP;
    const viewZ = sP;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const model = getModel(item.modelId);
      const dims = getItemDimensions(item);
      if (!model || !dims) continue;
      const mesh = meshes[item.modelId] || createFallbackMesh(dims, model.color);
      const rad = (item.rotation || 0) * Math.PI / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const bad = scene.itemStatus && scene.itemStatus[item.id] && scene.itemStatus[item.id] !== 'ok';
      const selected = scene.selectedId === item.id;

      for (let p = 0; p < mesh.primitives.length; p++) {
        const prim = mesh.primitives[p];
        const pos = prim.positions;
        const idx = prim.indices;
        const triCount = idx ? idx.length / 3 : pos.length / 9;
        for (let t = 0; t < triCount; t++) {
          const i0 = idx ? idx[t * 3] : t * 3;
          const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
          const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
          const wx = [
            item.x + pos[i0 * 3] * c - pos[i0 * 3 + 1] * s,
            item.x + pos[i1 * 3] * c - pos[i1 * 3 + 1] * s,
            item.x + pos[i2 * 3] * c - pos[i2 * 3 + 1] * s,
          ];
          const wy = [
            item.y + pos[i0 * 3] * s + pos[i0 * 3 + 1] * c,
            item.y + pos[i1 * 3] * s + pos[i1 * 3 + 1] * c,
            item.y + pos[i2 * 3] * s + pos[i2 * 3 + 1] * c,
          ];
          const wz = [pos[i0 * 3 + 2], pos[i1 * 3 + 2], pos[i2 * 3 + 2]];

          // 由变换后顶点计算法线，避免绕序假设
          const e1x = wx[1] - wx[0], e1y = wy[1] - wy[0], e1z = wz[1] - wz[0];
          const e2x = wx[2] - wx[0], e2y = wy[2] - wy[0], e2z = wz[2] - wz[0];
          let nx = e1y * e2z - e1z * e2y;
          let ny = e1z * e2x - e1x * e2z;
          let nz = e1x * e2y - e1y * e2x;
          const nlen = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
          nx /= nlen; ny /= nlen; nz /= nlen;
          if (nx * viewX + ny * viewY + nz * viewZ <= 0.001) continue;

          const shade = 0.56 + 0.44 * Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
          let cr = prim.color[0] * shade;
          let cg = prim.color[1] * shade;
          let cb = prim.color[2] * shade;
          if (bad) {
            cr = cr * 0.55 + 235 * 0.45;
            cg = cg * 0.55 + 75 * 0.45;
            cb = cb * 0.55 + 75 * 0.45;
          }
          const pts = [project(wx[0], wy[0], wz[0]), project(wx[1], wy[1], wz[1]), project(wx[2], wy[2], wz[2])];
          tris.push({
            pts: pts,
            depth: (pts[0].depth + pts[1].depth + pts[2].depth) / 3,
            fill: 'rgb(' + Math.round(clamp(cr, 0, 255)) + ',' + Math.round(clamp(cg, 0, 255)) + ',' + Math.round(clamp(cb, 0, 255)) + ')',
            stroke: selected ? 'rgba(37,99,235,0.28)' : 'rgba(60,50,40,0.12)',
          });
        }
      }
    }
    tris.sort(function (a, b) { return a.depth - b.depth; });
    for (let i = 0; i < tris.length; i++) {
      fillPoly(tris[i].pts, tris[i].fill, tris[i].stroke, 0.6);
    }
  }

  function drawOverlays(scene) {
    const ctx = r.ctx;
    const items = scene.items || [];
    const z = 0.015;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const model = getModel(item.modelId);
      const dims = getItemDimensions(item);
      if (!model || !dims) continue;
      const status = scene.itemStatus ? scene.itemStatus[item.id] : 'ok';
      const selected = scene.selectedId === item.id;
      if (status === 'ok' && !selected) continue;
      const corners = getOBBCorners(item, dims);
      const pts = [];
      for (let k = 0; k < corners.length; k++) pts.push(project(corners[k][0], corners[k][1], z));
      const color = status === 'ok' ? '#2563eb' : '#dc2626';
      fillPoly(pts, status === 'ok' ? 'rgba(37,99,235,0.08)' : 'rgba(220,38,38,0.14)', color, selected ? 2.2 : 1.8);
      if (selected) {
        for (let k = 0; k < pts.length; k++) {
          ctx.beginPath();
          ctx.arc(pts[k].x, pts[k].y, 3, 0, Math.PI * 2);
          ctx.fillStyle = color;
          ctx.fill();
        }
      }
      const center = project(item.x, item.y, dims.height + 0.12);
      const label = item.name + ' ' + formatSize(dims.width) + '×' + formatSize(dims.depth);
      drawPill(center.x, center.y, label, status === 'ok' ? 'rgba(37,99,235,0.9)' : 'rgba(220,38,38,0.92)');
    }
  }

  function render(scene) {
    if (!r.ctx) return;
    const ctx = r.ctx;
    if (r.room.width !== scene.room.width || r.room.depth !== scene.room.depth || r.room.height !== scene.room.height) {
      fitToRoom(scene.room, true);
    } else {
      updateOrigin();
    }
    ctx.clearRect(0, 0, r.width, r.height);
    const grad = ctx.createLinearGradient(0, 0, 0, r.height);
    grad.addColorStop(0, '#eef3f8');
    grad.addColorStop(1, '#e3eaf3');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, r.width, r.height);
    drawFloorAndWalls(scene);
    drawFurniture(scene);
    drawOverlays(scene);
    drawRoomDimensions(scene);
  }

  return {
    state: r,
    setViewport: setViewport,
    setMode: setMode,
    fitToRoom: fitToRoom,
    rotateView: rotateView,
    zoomBy: zoomBy,
    project: project,
    screenToWorld: screenToWorld,
    render: render,
  };
}

module.exports = {
  createRenderer,
};
