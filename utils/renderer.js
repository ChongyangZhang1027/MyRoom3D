/**
 * 轻量 3D 轴测 / 2D 平面渲染器（Canvas 2D，无第三方依赖）
 * 将 GLB 三角网格按真实米制坐标投影到手机屏幕，支持房间、网格、墙体、
 * 家具着色、选中/冲突高亮和尺寸标注。
 */
const { getOBBCorners, getAxes } = require('./geometry');
const { getModel, getItemDimensions, formatSize } = require('./models');
const { createFallbackMesh } = require('./glb-loader');
const { buildWallSegments } = require('./floorplan');
const { createCamera, clipNearCameraPoints, NEAR } = require('./camera-projection');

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

function colorWithAlpha(hex, alpha) {
  if (typeof hex !== 'string' || hex.charAt(0) !== '#') return hex;
  let s = hex.slice(1);
  if (s.length === 3) {
    s = s.charAt(0) + s.charAt(0) + s.charAt(1) + s.charAt(1) + s.charAt(2) + s.charAt(2);
  }
  if (s.length !== 6) return hex;
  const num = parseInt(s, 16);
  if (!Number.isFinite(num)) return hex;
  return 'rgba(' + ((num >> 16) & 255) + ',' + ((num >> 8) & 255) + ',' + (num & 255) + ',' + alpha + ')';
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
    cameraView: null,
  };

  function cosA() { return Math.cos(r.yaw); }
  function sinA() { return Math.sin(r.yaw); }
  function sinP() { return Math.sin(r.pitch); }
  function cosP() { return Math.cos(r.pitch); }
  function groundSign() { return r.mode === 'top' ? -1 : 1; }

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
    r.originY = r.height / 2 + r.panY - groundSign() * vCenter * r.scale * sinP() + (H / 2) * r.scale * cosP();
  }

  function project(x, y, z) {
    return {
      x: r.originX + groundU(x, y) * r.scale,
      y: r.originY + groundSign() * groundDepth(x, y) * r.scale * sinP() - z * r.scale * cosP(),
      depth: groundDepth(x, y) * cosP() + z * sinP(),
    };
  }

  function screenToWorld(sx, sy) {
    const u = (sx - r.originX) / r.scale;
    const v = groundSign() * (sy - r.originY) / (r.scale * sinP());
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
      if (r.mode === 'top') r.yaw = 0;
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
    r.scale = clamp(s, 12, 240);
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
    if (mode === 'top') r.yaw = 0;
    fitToRoom(r.room, false);
  }

  function rotateView(deltaDeg) {
    r.yaw += groundSign() * deltaDeg * Math.PI / 180;
    updateOrigin();
  }

  function zoomBy(factor) {
    r.scale = clamp(r.scale * factor, 8, 600);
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
    fillPoly(
      floor,
      scene.floorColor || (r.mode === 'top' ? '#f8f2e8' : '#f3eadb'),
      '#d6c6ae',
      1.4
    );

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
      fillPoly(quad, scene.wallColor && i === 0 ? scene.wallColor : (scene.innerWallColor && i === 1 ? scene.innerWallColor : wall.shade), '#cbbba3', 1.2);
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

  function drawFloorplanBaseAndGrid(scene, fp) {
    const ctx = r.ctx;
    const bounds = fp.bounds || scene.room;
    const W = bounds.width;
    const D = bounds.depth;

    // 整体底板
    const base = [
      project(0, 0, 0),
      project(W, 0, 0),
      project(W, D, 0),
      project(0, D, 0),
    ];
    fillPoly(
      base,
      r.mode === 'top' ? '#f4efe6' : '#e9e0d1',
      '#cfc0a9',
      1.4
    );

    // 各分区浅色地面
    const rooms = fp.rooms || [];
    for (let i = 0; i < rooms.length; i++) {
      const room = rooms[i];
      const z = 0.008;
      const quad = [
        project(room.x, room.y, z),
        project(room.x + room.width, room.y, z),
        project(room.x + room.width, room.y + room.depth, z),
        project(room.x, room.y + room.depth, z),
      ];
      fillPoly(
        quad,
        colorWithAlpha(room.color || '#f8f2e8', 0.92),
        'rgba(160,140,112,0.35)',
        0.8
      );
    }

    // 保留网格线：0.5m 细线，1m 主线
    const zGrid = 0.012;
    const step = r.scale > 55 ? 0.5 : 1.0;
    for (let x = step; x < W - 0.001; x += step) {
      const major = Math.abs(x - Math.round(x)) < 0.01;
      const p1 = project(x, 0, zGrid);
      const p2 = project(x, D, zGrid);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = major ? 'rgba(160,138,110,0.34)' : 'rgba(160,138,110,0.14)';
      ctx.lineWidth = major ? 1 : 0.6;
      ctx.stroke();
    }
    for (let y = step; y < D - 0.001; y += step) {
      const major = Math.abs(y - Math.round(y)) < 0.01;
      const p1 = project(0, y, zGrid);
      const p2 = project(W, y, zGrid);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = major ? 'rgba(160,138,110,0.34)' : 'rgba(160,138,110,0.14)';
      ctx.lineWidth = major ? 1 : 0.6;
      ctx.stroke();
    }
  }

  function drawFloorplanRoomLabels(fp) {
    const ctx = r.ctx;
    const rooms = fp.rooms || [];
    const isTop = r.mode === 'top';
    for (let i = 0; i < rooms.length; i++) {
      const room = rooms[i];
      const center = project(
        room.x + room.width / 2,
        room.y + room.depth / 2,
        0.02
      );
      if (isTop) {
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#334155';
        ctx.fillText(room.name, center.x, center.y - 6);
        ctx.font = '9px sans-serif';
        ctx.fillStyle = '#64748b';
        ctx.fillText(
          formatSize(room.width) + '×' + formatSize(room.depth) + 'm',
          center.x,
          center.y + 7
        );
      } else {
        ctx.font = 'bold 9px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(51,65,85,0.78)';
        ctx.fillText(room.name, center.x, center.y);
      }
    }
  }

  function drawFloorplanWalls(scene, fp) {
    const ctx = r.ctx;
    const bounds = fp.bounds || scene.room;
    const H = bounds.height || 2.9;
    const segments = buildWallSegments(fp);

    if (r.mode === 'top') {
      // 2D 平面：加粗墙段，先内墙后外墙
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i];
          if (pass === 0 && seg.exterior) continue;
          if (pass === 1 && !seg.exterior) continue;
          const p1 = project(seg.x1, seg.y1, 0.02);
          const p2 = project(seg.x2, seg.y2, 0.02);
          ctx.beginPath();
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
          ctx.strokeStyle = seg.exterior ? '#475569' : '#64748b';
          ctx.lineWidth = seg.exterior ? 4 : 2.2;
          ctx.stroke();
        }
      }
      return;
    }

    // 3D 轴测：按深度从远到近绘制立体墙面
    const ordered = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const midX = (seg.x1 + seg.x2) / 2;
      const midY = (seg.y1 + seg.y2) / 2;
      const h = seg.exterior ? H : H * 0.45;
      ordered.push({ seg: seg, height: h, depth: groundDepth(midX, midY) });
    }
    ordered.sort(function (a, b) { return a.depth - b.depth; });

    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i];
      const seg = entry.seg;
      const h = entry.height;
      const quad = [
        project(seg.x1, seg.y1, 0),
        project(seg.x2, seg.y2, 0),
        project(seg.x2, seg.y2, h),
        project(seg.x1, seg.y1, h),
      ];
      if (seg.exterior) {
        fillPoly(quad, scene.wallColor || '#f5efe4', 'rgba(120,105,88,0.55)', 1);
      } else {
        fillPoly(
          quad,
          scene.innerWallColor ? colorWithAlpha(scene.innerWallColor, 0.72) : 'rgba(226,216,200,0.72)',
          'rgba(140,124,104,0.45)',
          0.8
        );
      }
    }
  }

  function drawFloorplanScene(scene, fp) {
    drawFloorplanBaseAndGrid(scene, fp);
    drawFloorplanRoomLabels(fp);
    drawFloorplanWalls(scene, fp);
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

  function drawPhotoAnchors(scene) {
    if (!scene || (!scene.anchors && !scene.anchorDraft)) return;
    const ctx = r.ctx;
    const anchors = Array.isArray(scene.anchors) ? scene.anchors.slice() : [];
    if (scene.anchorDraft) {
      anchors.push(Object.assign({ draft: true }, scene.anchorDraft));
    }
    const images = scene.anchorImages || {};
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      if (!a) continue;
      const active = a.draft || scene.activeAnchorId === a.id;
      const fov = (Number(a.fovDeg) || 65) * Math.PI / 180;
      const yaw = Number(a.yaw) || 0;
      const rayLen = active ? 3.4 : 2.6;
      const ground = project(a.x, a.y, 0.02);
      const eye = project(a.x, a.y, Number(a.z) || 1.5);
      const left = project(
        a.x + rayLen * Math.cos(yaw + fov / 2),
        a.y + rayLen * Math.sin(yaw + fov / 2),
        0.02
      );
      const right = project(
        a.x + rayLen * Math.cos(yaw - fov / 2),
        a.y + rayLen * Math.sin(yaw - fov / 2),
        0.02
      );
      fillPoly(
        [ground, left, right],
        active ? 'rgba(37,99,235,0.20)' : 'rgba(16,185,129,0.13)',
        active ? '#2563eb' : '#059669',
        1
      );

      const tip = project(a.x + 1.2 * Math.cos(yaw), a.y + 1.2 * Math.sin(yaw), 0.02);
      ctx.beginPath();
      ctx.moveTo(eye.x, eye.y);
      ctx.lineTo(tip.x, tip.y);
      ctx.strokeStyle = active ? '#2563eb' : '#059669';
      ctx.lineWidth = 2;
      ctx.stroke();

      if (a.target) {
        const targetPt = project(a.target.x, a.target.y, 0.02);
        ctx.save();
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(ground.x, ground.y);
        ctx.lineTo(targetPt.x, targetPt.y);
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
      }

      ctx.beginPath();
      ctx.arc(eye.x, eye.y, active ? 6 : 5, 0, Math.PI * 2);
      ctx.fillStyle = active ? '#2563eb' : '#059669';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      const label = (a.draft ? '新机位' : '机位' + (i + 1)) +
        (a.imagePath ? ' · 已绑照片' : ' · 待上传');
      drawPill(eye.x + 8, eye.y - 14, label, active ? '#2563eb' : '#059669');

      const img = a.id && images[a.id];
      if (img) {
        try {
          const tw = 46, th = 34;
          const tx = eye.x - tw / 2, ty = eye.y - 54;
          ctx.fillStyle = 'rgba(255,255,255,0.95)';
          ctx.fillRect(tx - 2, ty - 2, tw + 4, th + 4);
          ctx.drawImage(img, tx, ty, tw, th);
          ctx.strokeStyle = active ? '#2563eb' : '#059669';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(tx - 2, ty - 2, tw + 4, th + 4);
        } catch (e) {
          // 图片未就绪时忽略缩略图
        }
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* 机位实景相机视图：照片按机位投影贴到地面与墙面，并叠加家具模型      */
  /* ---------------------------------------------------------------- */

  function getSceneBounds(scene) {
    const fp = scene && scene.floorplan;
    const b = (fp && fp.bounds) || (scene && scene.room) || {};
    return {
      width: Number(b.width) > 0 ? Number(b.width) : 4,
      depth: Number(b.depth) > 0 ? Number(b.depth) : 3,
      height: Number(b.height) > 0 ? Number(b.height) : 2.8,
    };
  }

  function buildCameraSurfaces(scene) {
    const fp = scene && scene.floorplan;
    const bounds = getSceneBounds(scene);
    const H = bounds.height;
    const surfaces = [];
    let floor;
    if (fp && Array.isArray(fp.outline) && fp.outline.length >= 3) {
      floor = fp.outline.map(function (p) { return [p.x, p.y, 0]; });
    } else {
      floor = [
        [0, 0, 0],
        [bounds.width, 0, 0],
        [bounds.width, bounds.depth, 0],
        [0, bounds.depth, 0],
      ];
    }
    surfaces.push({ kind: 'floor', exterior: true, points: floor });

    let segments;
    if (fp) {
      segments = buildWallSegments(fp);
    } else {
      segments = [
        { x1: 0, y1: 0, x2: bounds.width, y2: 0, exterior: true },
        { x1: bounds.width, y1: 0, x2: bounds.width, y2: bounds.depth, exterior: true },
        { x1: bounds.width, y1: bounds.depth, x2: 0, y2: bounds.depth, exterior: true },
        { x1: 0, y1: bounds.depth, x2: 0, y2: 0, exterior: true },
      ];
    }
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const h = seg.exterior ? H : H * 0.62;
      surfaces.push({
        kind: 'wall',
        exterior: !!seg.exterior,
        points: [
          [seg.x1, seg.y1, 0],
          [seg.x2, seg.y2, 0],
          [seg.x2, seg.y2, h],
          [seg.x1, seg.y1, h],
        ],
      });
    }
    return surfaces;
  }

  function drawPhotoCover(ctx, img, cam) {
    const fit = cam.fit;
    try {
      ctx.drawImage(img, fit.offsetX, fit.offsetY, fit.drawW, fit.drawH);
    } catch (e) {
      // 图片尚未解码完成时跳过
    }
  }

  function pathFromPoints(ctx, pts) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
  }

  function drawCameraSurfaces(scene, cam, img) {
    const ctx = r.ctx;
    const surfaces = buildCameraSurfaces(scene);
    for (let i = 0; i < surfaces.length; i++) {
      const s = surfaces[i];
      const pts = cam.projectPolygon(s.points, NEAR);
      if (!pts || pts.length < 3) continue;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let k = 0; k < pts.length; k++) {
        minX = Math.min(minX, pts[k].x);
        maxX = Math.max(maxX, pts[k].x);
        minY = Math.min(minY, pts[k].y);
        maxY = Math.max(maxY, pts[k].y);
      }
      if (maxX < 0 || minX > r.width || maxY < 0 || minY > r.height) continue;

      // 用同一张照片裁出该表面区域：照片本身就是该表面在相机视角下的纹理
      ctx.save();
      pathFromPoints(ctx, pts);
      ctx.clip();
      drawPhotoCover(ctx, img, cam);
      if (s.kind === 'floor') {
        ctx.fillStyle = 'rgba(255,255,255,0.03)';
      } else if (s.exterior) {
        ctx.fillStyle = 'rgba(0,0,0,0.05)';
      } else {
        ctx.fillStyle = 'rgba(255,255,255,0.10)';
      }
      ctx.fillRect(0, 0, r.width, r.height);
      ctx.restore();

      pathFromPoints(ctx, pts);
      ctx.strokeStyle = s.kind === 'floor'
        ? 'rgba(255,255,255,0.58)'
        : (s.exterior ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.28)');
      ctx.lineWidth = s.exterior ? 1.6 : 1;
      ctx.stroke();
    }
  }

  function drawCameraFurniture(scene, cam) {
    const ctx = r.ctx;
    const items = scene.items || [];
    const meshes = scene.meshes || {};
    const camPos = cam.anchor;
    const tris = [];
    const markers = [];
    const view = { markers: markers };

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

          const e1x = wx[1] - wx[0], e1y = wy[1] - wy[0], e1z = wz[1] - wz[0];
          const e2x = wx[2] - wx[0], e2y = wy[2] - wy[0], e2z = wz[2] - wz[0];
          let nx = e1y * e2z - e1z * e2y;
          let ny = e1z * e2x - e1x * e2z;
          let nz = e1x * e2y - e1y * e2x;
          const nlen = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
          nx /= nlen; ny /= nlen; nz /= nlen;
          const cx = (wx[0] + wx[1] + wx[2]) / 3;
          const cyc = (wy[0] + wy[1] + wy[2]) / 3;
          const cz = (wz[0] + wz[1] + wz[2]) / 3;
          if (nx * (camPos.x - cx) + ny * (camPos.y - cyc) + nz * (camPos.z - cz) <= 0.001) continue;

          const camPts = [
            cam.toCamera(wx[0], wy[0], wz[0]),
            cam.toCamera(wx[1], wy[1], wz[1]),
            cam.toCamera(wx[2], wy[2], wz[2]),
          ];
          const clipped = clipNearCameraPoints(camPts, NEAR);
          if (clipped.length < 3) continue;
          const pts = [];
          let depth = 0;
          for (let k = 0; k < clipped.length; k++) {
            const q = cam.projectCameraPoint(clipped[k]);
            pts.push({ x: q.sx, y: q.sy });
            depth += clipped[k].z;
          }
          depth /= clipped.length;

          const shade = 0.56 + 0.44 * Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
          let cr = prim.color[0] * shade;
          let cg = prim.color[1] * shade;
          let cb = prim.color[2] * shade;
          if (bad) {
            cr = cr * 0.55 + 235 * 0.45;
            cg = cg * 0.55 + 75 * 0.45;
            cb = cb * 0.55 + 75 * 0.45;
          }
          tris.push({
            pts: pts,
            depth: depth,
            fill: 'rgb(' + Math.round(clamp(cr, 0, 255)) + ',' + Math.round(clamp(cg, 0, 255)) + ',' + Math.round(clamp(cb, 0, 255)) + ')',
            stroke: selected ? 'rgba(37,99,235,0.35)' : 'rgba(30,24,18,0.16)',
          });
        }
      }

      const h = dims.height || 0.5;
      const center = cam.project(item.x, item.y, h * 0.5);
      const top = cam.project(item.x, item.y, h + 0.12);
      if (center.visible) {
        markers.push({
          id: item.id,
          name: item.name,
          sx: center.sx,
          sy: center.sy,
          topX: top.visible ? top.sx : center.sx,
          topY: top.visible ? top.sy : center.sy,
          depth: center.depth,
          selected: selected,
          photo: item.source === 'photo',
        });
      }
    }

    tris.sort(function (a, b) { return b.depth - a.depth; });
    for (let i = 0; i < tris.length; i++) {
      fillPoly(tris[i].pts, tris[i].fill, tris[i].stroke, 0.6);
    }

    markers.sort(function (a, b) { return b.depth - a.depth; });
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      if (m.sx < -50 || m.sx > r.width + 50 || m.sy < -50 || m.sy > r.height + 50) continue;
      if (m.selected) {
        ctx.beginPath();
        ctx.arc(m.sx, m.sy, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#2563eb';
        ctx.fill();
      }
      if (m.selected || m.photo) {
        drawPill(
          clamp(m.topX, 44, Math.max(44, r.width - 44)),
          clamp(m.topY, 20, Math.max(20, r.height - 20)),
          m.name || '',
          m.selected ? '#2563eb' : 'rgba(5,150,105,0.92)'
        );
      }
    }
    view.markers = markers;
    if (r.cameraView) r.cameraView.markers = markers;
  }

  function drawCameraView(scene) {
    const ctx = r.ctx;
    const spec = scene.anchorCamera;
    if (!spec || !spec.anchor || !spec.image) return false;
    const cam = createCamera(spec.anchor, spec.anchor.photoWidth, spec.anchor.photoHeight, {
      width: r.width,
      height: r.height,
      fitMode: 'cover',
    });
    r.cameraView = { camera: cam, markers: [] };

    ctx.clearRect(0, 0, r.width, r.height);
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, r.width, r.height);

    // 底图：照片完整覆盖视口，房间表面以外区域压暗
    drawPhotoCover(ctx, spec.image, cam);
    ctx.fillStyle = 'rgba(8,13,22,0.66)';
    ctx.fillRect(0, 0, r.width, r.height);

    // 地面 / 墙面：按机位投影裁剪，把照片实景贴到对应表面
    drawCameraSurfaces(scene, cam, spec.image);
    // 家具模型按同一相机投影叠加
    drawCameraFurniture(scene, cam);
    return true;
  }

  function pickCameraItem(sx, sy) {
    const view = r.cameraView;
    if (!view || !view.markers || !view.markers.length) return null;
    let best = null;
    let bestD = Infinity;
    const limit = Math.max(36, Math.min(r.width, r.height) * 0.16);
    for (let i = 0; i < view.markers.length; i++) {
      const m = view.markers[i];
      const d = Math.hypot(m.sx - sx, m.sy - sy);
      if (d < limit && d < bestD) {
        bestD = d;
        best = m.id;
      }
    }
    return best;
  }

  function render(scene) {
    if (!r.ctx) return;
    const ctx = r.ctx;
    if (scene && scene.anchorCamera && scene.anchorCamera.image) {
      if (drawCameraView(scene)) return;
    }
    r.cameraView = null;
    if (scene && scene.floorplan) {
      const fp = scene.floorplan;
      const fpScene = scene.room
        ? scene
        : Object.assign({}, scene, { room: fp.bounds });
      const room = fpScene.room;
      if (r.room.width !== room.width || r.room.depth !== room.depth || r.room.height !== room.height) {
        fitToRoom(room, true);
      } else {
        updateOrigin();
      }
      ctx.clearRect(0, 0, r.width, r.height);
      const fpGrad = ctx.createLinearGradient(0, 0, 0, r.height);
      fpGrad.addColorStop(0, '#eef3f8');
      fpGrad.addColorStop(1, '#e3eaf3');
      ctx.fillStyle = fpGrad;
      ctx.fillRect(0, 0, r.width, r.height);
      drawFloorplanScene(fpScene, fp);
      drawFurniture(fpScene);
      drawOverlays(fpScene);
      drawPhotoAnchors(fpScene);
      drawRoomDimensions(fpScene);
      return;
    }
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
    drawPhotoAnchors(scene);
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
    pickCameraItem: pickCameraItem,
    render: render,
  };
}

module.exports = {
  createRenderer,
};
