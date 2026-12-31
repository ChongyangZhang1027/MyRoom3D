'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fitPhoto, createCamera, clipNearCameraPoints, NEAR } = require('../utils/camera-projection');
const anchors = require('../utils/photo-anchors');

test('fitPhoto：cover 铺满视口、contain 完整容纳', () => {
  const cover = fitPhoto(360, 600, 800, 600, 'cover');
  assert.equal(cover.scale, 1);
  assert.equal(cover.drawH, 600);
  assert.equal(cover.offsetX, -220);
  assert.equal(cover.offsetY, 0);
  const contain = fitPhoto(360, 600, 800, 600, 'contain');
  assert.equal(contain.scale, 0.45);
  assert.equal(contain.drawW, 360);
  assert.equal(contain.offsetY, 165);
});

test('相机投影与 groundToImage 使用同一透视约定', () => {
  const anchor = anchors.normalizeAnchor({ x: 1, y: 1, z: 1.5, yaw: 0, fovDeg: 65, photoWidth: 800, photoHeight: 600 });
  const cam = createCamera(anchor, 800, 600, { width: 360, height: 600, fitMode: 'contain' });
  const ground = anchors.groundToImage(anchor, 6, 1, 800, 600);
  const pr = cam.project(6, 1, 0);
  assert.equal(pr.visible, true);
  assert.ok(Math.abs(pr.u - ground.u) < 0.5, 'u ' + pr.u + ' vs ' + ground.u);
  assert.ok(Math.abs(pr.v - ground.v) < 0.5, 'v ' + pr.v + ' vs ' + ground.v);
  // 视口 contain 偏移后，屏幕坐标相对像素坐标带缩放与留白（scale=0.45, offsetY=165）
  assert.ok(Math.abs(pr.sx - pr.u * 0.45) < 0.5);
  assert.ok(Math.abs(pr.sy - (165 + pr.v * 0.45)) < 0.5);
});

test('bboxToGround 反投影结果回投到相机后与 bbox 底边中点一致', () => {
  const anchor = anchors.normalizeAnchor({ x: 1, y: 2, z: 1.5, yaw: 0, fovDeg: 65, photoWidth: 800, photoHeight: 600 });
  const bbox = [0.46, 0.62, 0.56, 0.8];
  const ground = anchors.bboxToGround(anchor, bbox, 800, 600);
  assert.ok(ground);
  const cam = createCamera(anchor, 800, 600, { width: 800, height: 600 });
  const pr = cam.project(ground.x, ground.y, 0);
  assert.equal(pr.visible, true);
  assert.ok(Math.abs(pr.u - (bbox[0] + bbox[2]) / 2 * 800) < 6, 'u ' + pr.u);
  assert.ok(Math.abs(pr.v - bbox[3] * 600) < 6, 'v ' + pr.v);
});

test('yaw 旋转时画面右侧方向与平面图一致', () => {
  const anchor = anchors.normalizeAnchor({ x: 1, y: 1, z: 1.5, yaw: Math.PI / 2, fovDeg: 65, photoWidth: 800, photoHeight: 600 });
  const cam = createCamera(anchor, 800, 600, { width: 800, height: 600 });
  const ahead = cam.project(1, 5, 0); // yaw=90° 正前方为 +Y
  const right = cam.project(2, 5, 0); // yaw=90° 画面右侧为 +X
  assert.equal(ahead.visible, true);
  assert.equal(right.visible, true);
  assert.ok(Math.abs(ahead.u - 400) < 1);
  assert.ok(right.u > 400);
});

test('相机背后不可见；跨近平面多边形被裁剪，全背后返回 null', () => {
  const anchor = anchors.normalizeAnchor({ x: 2, y: 2, z: 1.5, yaw: 0, fovDeg: 65 });
  const cam = createCamera(anchor, 800, 600, { width: 800, height: 600 });
  assert.equal(cam.project(0, 2, 0).visible, false);
  assert.equal(cam.projectPolygon([[0, 1, 0], [1, 1, 0], [1, 2, 0]]), null);
  // 地板从相机脚下延伸到前方，跨近平面后仍应得到可见多边形
  const floor = cam.projectPolygon([[1.0, 1.0, 0], [6, 1.0, 0], [6, 3.0, 0], [1.0, 3.0, 0]]);
  assert.ok(floor && floor.length >= 3);
  for (let i = 0; i < floor.length; i++) {
    assert.ok(isFinite(floor[i].x) && isFinite(floor[i].y));
    assert.ok(floor[i].y > 300, '地面应位于地平线下方');
  }
  // 裁剪函数保留近平面内的点
  const clipped = clipNearCameraPoints(
    [{ x: 0, y: 0, z: -1 }, { x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 1 }],
    NEAR
  );
  assert.equal(clipped.length, 4);
});
