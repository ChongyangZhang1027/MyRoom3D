'use strict';

/**
 * 机位相机投影（纯几何，不依赖 Canvas）
 * -------------------------------------------------------------
 * 与 photo-anchors.js 的 bboxToGround / groundToImage 使用同一套约定：
 *   - 机位位于 (x, y, z)，yaw 为朝向（0 = +X，逆时针增加）
 *   - 画面右方向在世界 XY 中为 (sin yaw, -cos yaw)
 *   - pitch 为俯仰角，正值为镜头向下俯视（与 bboxToGround 一致）
 *   - fovDeg 为水平视场角，焦距 f = (photoWidth / 2) / tan(fov / 2)
 * 平面图上的任意三维点 (x, y, z) 都可投影到照片像素坐标，再映射到画布视口，
 * 从而把机位照片当作纹理贴到地面、墙面对应的屏幕区域上。
 */
const { normalizeAnchor } = require('./photo-anchors');

const NEAR = 0.08;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/** 照片在视口内等比铺满（cover）或完整容纳（contain）的映射参数 */
function fitPhoto(viewWidth, viewHeight, photoWidth, photoHeight, mode) {
  const vw = Math.max(1, Number(viewWidth) || 1);
  const vh = Math.max(1, Number(viewHeight) || 1);
  const pw = Math.max(1, Number(photoWidth) || 1);
  const ph = Math.max(1, Number(photoHeight) || 1);
  const sx = vw / pw;
  const sy = vh / ph;
  const scale = mode === 'contain' ? Math.min(sx, sy) : Math.max(sx, sy);
  const drawW = pw * scale;
  const drawH = ph * scale;
  return {
    scale: scale,
    offsetX: (vw - drawW) / 2,
    offsetY: (vh - drawH) / 2,
    drawW: drawW,
    drawH: drawH,
  };
}

/** 对相机空间多边形做近平面裁剪（z >= near），Sutherland–Hodgman */
function clipNearCameraPoints(points, near) {
  const list = Array.isArray(points) ? points : [];
  const n = near > 0 ? near : NEAR;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const b = list[(i + 1) % list.length];
    const aIn = a && a.z >= n;
    const bIn = b && b.z >= n;
    if (aIn && bIn) {
      out.push({ x: b.x, y: b.y, z: b.z });
    } else if (aIn && !bIn) {
      const t = (n - a.z) / ((b.z - a.z) || 1e-6);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: n });
    } else if (!aIn && bIn) {
      const t = (n - a.z) / ((b.z - a.z) || 1e-6);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: n });
      out.push({ x: b.x, y: b.y, z: b.z });
    }
  }
  return out;
}

/**
 * 创建机位相机。
 * @param {object} rawAnchor 机位（x,y,z,yaw,pitch,fovDeg,photoWidth,photoHeight）
 * @param {object} view { width, height, fitMode }
 */
function createCamera(rawAnchor, photoWidth, photoHeight, view) {
  const anchor = normalizeAnchor(rawAnchor);
  const pw = Number(photoWidth) > 0 ? Number(photoWidth) : (anchor.photoWidth || 800);
  const ph = Number(photoHeight) > 0 ? Number(photoHeight) : (anchor.photoHeight || 600);
  const vw = Math.max(1, Number(view && view.width) || 360);
  const vh = Math.max(1, Number(view && view.height) || 480);
  const fit = fitPhoto(vw, vh, pw, ph, (view && view.fitMode) || 'cover');
  const fov = clamp(Number(anchor.fovDeg) || 65, 35, 100) * Math.PI / 180;
  const focal = (pw / 2) / Math.tan(fov / 2);
  const yaw = anchor.yaw;
  const pitch = anchor.pitch || 0;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  function toCamera(wx, wy, wz) {
    const dx = Number(wx) - anchor.x;
    const dy = Number(wy) - anchor.y;
    const dz = Number(wz) - anchor.z;
    const right = dx * sy - dy * cy;
    const fwdH = dx * cy + dy * sy;
    return {
      x: right,
      y: fwdH * sp + dz * cp,
      z: fwdH * cp - dz * sp,
    };
  }

  /** 相机空间点 → 屏幕坐标（视口像素） */
  function projectCameraPoint(p) {
    const z = p.z || 1e-6;
    const u = pw / 2 + focal * p.x / z;
    const v = ph / 2 - focal * p.y / z;
    return {
      u: u,
      v: v,
      sx: fit.offsetX + u * fit.scale,
      sy: fit.offsetY + v * fit.scale,
    };
  }

  /** 世界点 → 屏幕坐标 */
  function project(wx, wy, wz) {
    const cam = toCamera(wx, wy, wz);
    if (cam.z < NEAR) {
      return { x: wx, y: wy, z: wz, cam: cam, depth: cam.z, visible: false, sx: 0, sy: 0, u: 0, v: 0 };
    }
    const p = projectCameraPoint(cam);
    return {
      x: wx, y: wy, z: wz,
      cam: cam,
      depth: cam.z,
      visible: true,
      u: p.u, v: p.v,
      sx: p.sx, sy: p.sy,
    };
  }

  /** 世界三维多边形 → 近平面裁剪后的屏幕多边形；完全不可见返回 null */
  function projectPolygon(points3, near) {
    const list = Array.isArray(points3) ? points3 : [];
    if (list.length < 3) return null;
    const camPts = list.map(function (p) {
      return toCamera(p[0], p[1], p[2]);
    });
    const clipped = clipNearCameraPoints(camPts, near > 0 ? near : NEAR);
    if (clipped.length < 3) return null;
    return clipped.map(function (p) {
      const q = projectCameraPoint(p);
      return { x: q.sx, y: q.sy, u: q.u, v: q.v, depth: p.z };
    });
  }

  return {
    anchor: anchor,
    photoWidth: pw,
    photoHeight: ph,
    focal: focal,
    view: { width: vw, height: vh },
    fit: fit,
    toCamera: toCamera,
    projectCameraPoint: projectCameraPoint,
    project: project,
    projectPolygon: projectPolygon,
  };
}

module.exports = {
  NEAR,
  fitPhoto,
  clipNearCameraPoints,
  createCamera,
};
