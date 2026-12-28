'use strict';

/**
 * 平面图户型 Demo 测试（Node 内置测试运行器，无额外依赖）
 * 运行方式：node --test tests/floorplan.test.js
 */
// 间接加载 Node 内置模块，避免小程序编译器把本测试文件当作业务代码静态解析
const nodeBuiltin = (name) => require('node:' + name);
const assert = nodeBuiltin('assert/strict');
const { test } = nodeBuiltin('test');

const floorplan = require('../utils/floorplan');
const geometry = require('../utils/geometry');
const models = require('../utils/models');

function assertClose(actual, expected, eps) {
  const tolerance = eps === undefined ? 1e-6 : eps;
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    'expected ' + actual + ' to be within ' + tolerance + ' of ' + expected
  );
}

test('floorplan: 户型数据完整、分区坐标与尺寸链闭合', () => {
  const fp = floorplan.getDemoFloorplan();
  assert.ok(fp && fp.id && fp.name && fp.sourceNote);
  assert.deepStrictEqual(fp.bounds, { width: 9.8, depth: 13.4, height: 2.9 });
  assert.equal(fp.rooms.length, 12);
  assert.match(fp.sourceNote, /7500/);
  assert.match(fp.sourceNote, /2\.30→2\.95→5\.60→8\.90→9\.80/);
  assert.match(fp.sourceNote, /楼梯/);
  assert.match(fp.sourceNote, /敞开连通/);

  const roomIds = {};
  for (const room of fp.rooms) {
    assert.ok(room.id && room.name && room.color);
    assert.ok(room.width > 0 && room.depth > 0);
    assert.equal(roomIds[room.id], undefined);
    roomIds[room.id] = true;
    const found = floorplan.getRoomAt(fp, room.x + room.width / 2, room.y + room.depth / 2);
    assert.ok(found && found.id === room.id, '分区中心应落在自身分区内: ' + room.name);
  }

  const expectedRooms = [
    { id: 'activity', name: '活动室', x: 0, y: 0, width: 2.9, depth: 5.6 },
    { id: 'living', name: '起居室', x: 2.9, y: 0, width: 3.7, depth: 5.6 },
    { id: 'bedroom-south', name: '卧室(下)', x: 6.6, y: 0, width: 3.2, depth: 4.5 },
    { id: 'bedroom-vestibule', name: '卧室入口前室', x: 6.6, y: 4.5, width: 2.4, depth: 1.1 },
    { id: 'stairs', name: '楼梯', x: 9.0, y: 4.5, width: 0.8, depth: 1.1 },
    { id: 'shaft', name: '井道/电梯井', x: 0, y: 5.6, width: 2.3, depth: 2.2 },
    { id: 'dining', name: '餐厅', x: 2.3, y: 5.6, width: 4.13, depth: 4.45 },
    { id: 'utility', name: '家政', x: 6.43, y: 5.6, width: 1.02, depth: 2.2 },
    { id: 'bath-south', name: '卫生间(下)', x: 7.45, y: 5.6, width: 2.35, depth: 2.2 },
    { id: 'bath-north', name: '卫生间(上)', x: 6.9, y: 7.8, width: 2.0, depth: 2.25 },
    { id: 'kitchen', name: '厨房', x: 2.95, y: 10.05, width: 2.65, depth: 3.35 },
    { id: 'bedroom-north', name: '卧室(上)', x: 5.6, y: 10.05, width: 3.3, depth: 3.35 },
  ];
  for (const expected of expectedRooms) {
    const room = fp.rooms.find((r) => r.id === expected.id);
    assert.ok(room, '缺少分区: ' + expected.name);
    assert.equal(room.name, expected.name);
    assertClose(room.x, expected.x);
    assertClose(room.y, expected.y);
    assertClose(room.width, expected.width);
    assertClose(room.depth, expected.depth);
  }

  // 任意两个分区不得重叠（相邻共边允许）
  for (let i = 0; i < fp.rooms.length; i++) {
    for (let j = i + 1; j < fp.rooms.length; j++) {
      const a = fp.rooms[i];
      const b = fp.rooms[j];
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.depth, b.y + b.depth) - Math.max(a.y, b.y);
      assert.ok(
        overlapX <= 1e-9 || overlapY <= 1e-9,
        '分区重叠: ' + a.name + ' 与 ' + b.name
      );
    }
  }

  // 底部尺寸链：2.30 + 0.65 + 2.65 + 3.30 + 0.90 = 9.80
  const xChain = [2.3, 2.95, 5.6, 8.9, 9.8];
  const xParts = [];
  for (let i = 1; i < xChain.length; i++) xParts.push(xChain[i] - xChain[i - 1]);
  assertClose(xParts[0], 0.65);
  assertClose(xParts[1], 2.65);
  assertClose(xParts[2], 3.3);
  assertClose(xParts[3], 0.9);
  assertClose(xChain[0] + xParts.reduce((sum, v) => sum + v, 0), 9.8);
  assertClose(fp.bounds.width, 9.8);
  assertClose(xChain[xChain.length - 1] - xChain[0], 7.5);

  // 纵向尺寸链：0 / 5.60 / 7.80 / 10.05 / 13.40
  const yChain = [0, 5.6, 7.8, 10.05, 13.4];
  assertClose(yChain[yChain.length - 1] - yChain[0], 13.4);
  assertClose(fp.bounds.depth, 13.4);

  // 中部左侧凹口与顶排右侧退台不属于任何分区
  assert.equal(floorplan.getRoomAt(fp, 2.0, 8.5), null);
  assert.equal(floorplan.getRoomAt(fp, 9.3, 11.5), null);
  // 整体外轮廓之外
  assert.equal(floorplan.getRoomAt(fp, -0.5, 1), null);
  assert.equal(floorplan.getRoomAt(fp, 10, 14), null);
});

test('floorplan: 墙段生成去重且区分内外墙', () => {
  const fp = floorplan.getDemoFloorplan();
  const segments = floorplan.buildWallSegments(fp);
  assert.ok(segments.length > 20);

  const seen = {};
  let exteriorCount = 0;
  let interiorCount = 0;
  for (const seg of segments) {
    assert.ok(Number.isFinite(seg.x1) && Number.isFinite(seg.y1));
    assert.ok(Number.isFinite(seg.x2) && Number.isFinite(seg.y2));
    assert.ok(seg.x1 <= seg.x2 && seg.y1 <= seg.y2);
    const horizontal = seg.y1 === seg.y2;
    const vertical = seg.x1 === seg.x2;
    assert.ok(horizontal || vertical, '墙段必须水平或垂直');
    assert.ok(seg.x1 !== seg.x2 || seg.y1 !== seg.y2, '墙段长度不能为 0');
    assert.equal(typeof seg.exterior, 'boolean');

    const key = [seg.x1, seg.y1, seg.x2, seg.y2].join(',');
    assert.equal(seen[key], undefined, '存在重复墙段: ' + key);
    seen[key] = true;
    if (seg.exterior) exteriorCount++;
    else interiorCount++;
  }
  assert.ok(exteriorCount > 0 && interiorCount > 0);

  // 起居室与餐厅在 y=5.60 的共享边只生成一段内墙
  const shared = segments.filter((s) =>
    s.x1 === 2.9 && s.x2 === 6.43 && s.y1 === 5.6 && s.y2 === 5.6
  );
  assert.equal(shared.length, 1);
  assert.equal(shared[0].exterior, false);

  // 餐厅与家政之间的共享墙 x=6.43, y=5.6~7.8 也是唯一内墙
  const sharedVertical = segments.filter((s) =>
    s.x1 === 6.43 && s.x2 === 6.43 && s.y1 === 5.6 && s.y2 === 7.8
  );
  assert.equal(sharedVertical.length, 1);
  assert.equal(sharedVertical[0].exterior, false);

  // 活动室与起居室之间的共享墙 x=2.9, y=0~5.6
  const activityLiving = segments.filter((s) =>
    s.x1 === 2.9 && s.x2 === 2.9 && s.y1 === 0 && s.y2 === 5.6
  );
  assert.equal(activityLiving.length, 1);
  assert.equal(activityLiving[0].exterior, false);

  // 卧室(下)与入口前室之间的共享墙 y=4.5, x=6.6~9.0
  const vestibuleWall = segments.filter((s) =>
    s.x1 === 6.6 && s.x2 === 9.0 && s.y1 === 4.5 && s.y2 === 4.5
  );
  assert.equal(vestibuleWall.length, 1);
  assert.equal(vestibuleWall[0].exterior, false);

  // 底部外墙
  const bottom = segments.filter((s) =>
    s.x1 === 0 && s.x2 === 2.9 && s.y1 === 0 && s.y2 === 0
  );
  assert.equal(bottom.length, 1);
  assert.equal(bottom[0].exterior, true);

  // 顶部外轮廓为厨房与卧室(上)两段外墙
  const topSegments = segments.filter((s) => s.y1 === 13.4 && s.y2 === 13.4);
  assert.equal(topSegments.length, 2);
  assert.ok(topSegments.every((s) => s.exterior === true));
});

test('floorplan: demoItems 默认无边界冲突且互不碰撞', () => {
  const fp = floorplan.getDemoFloorplan();
  assert.ok(Array.isArray(fp.demoItems) && fp.demoItems.length > 0);

  const ids = {};
  for (const item of fp.demoItems) {
    assert.equal(ids[item.id], undefined, 'demoItems id 重复: ' + item.id);
    ids[item.id] = true;
    const model = models.getModel(item.modelId);
    assert.ok(model, 'demoItems 引用了不存在的 modelId: ' + item.modelId);
    const dims = models.getDimensions(item.modelId);
    assert.deepStrictEqual(item.dimensions, dims);
    assert.equal(item.rotation, 0);
  }

  const result = floorplan.checkFloorplanPlacement(
    fp.demoItems,
    fp,
    models.getItemDimensions
  );
  assert.equal(result.valid, true, 'demoItems 默认应无冲突: ' + JSON.stringify(result.issues));
  assert.equal(result.issues.length, 0);
  for (const item of fp.demoItems) {
    assert.equal(result.itemStatus[item.id], 'ok');
    assert.ok(result.clearances[item.id] >= 0);
  }

  // 结构一致性：与 geometry.checkPlacement 相同的返回字段
  assert.deepStrictEqual(
    Object.keys(result).sort(),
    ['valid', 'issues', 'itemStatus', 'clearances'].sort()
  );

  // 双人床必须位于两个卧室分区内，不能落入入口前室或楼梯
  const beds = fp.demoItems.filter((item) => item.modelId === 'bed');
  assert.equal(beds.length, 2);
  for (const bed of beds) {
    const room = floorplan.getRoomAt(fp, bed.x, bed.y);
    assert.ok(room && /^卧室\(/.test(room.name), '双人床应位于卧室内: ' + bed.id);
  }
});

test('floorplan: 边界越界、跨分区与家具碰撞校验', () => {
  const fp = floorplan.getDemoFloorplan();

  // 跨越起居室与活动室分界墙：OBB 未完整落在任一单个分区内
  const crossing = floorplan.checkFloorplanPlacement(
    [{ id: 'cross', name: '跨墙家具', x: 2.9, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } }],
    fp
  );
  assert.equal(crossing.valid, false);
  assert.equal(crossing.itemStatus.cross, 'boundary');
  assert.equal(crossing.issues[0].type, 'boundary');
  assert.ok(crossing.clearances.cross < 0);
  assert.match(crossing.issues[0].message, /超出分区边界/);
  assertClose(crossing.clearances.cross, -0.5);

  // 位于中部凹口（墙外）
  const inVoid = floorplan.checkFloorplanPlacement(
    [{ id: 'void', name: '凹口家具', x: 2.0, y: 8.5, rotation: 0, dimensions: { width: 0.6, depth: 0.6 } }],
    fp
  );
  assert.equal(inVoid.valid, false);
  assert.equal(inVoid.itemStatus.void, 'boundary');
  assert.ok(inVoid.clearances.void < 0);

  // 同一分区内重叠碰撞
  const collision = floorplan.checkFloorplanPlacement(
    [
      { id: 'a', name: 'A', x: 4.5, y: 2.5, rotation: 0, dimensions: { width: 1, depth: 1 } },
      { id: 'b', name: 'B', x: 4.8, y: 2.5, rotation: 0, dimensions: { width: 1, depth: 1 } },
    ],
    fp
  );
  assert.equal(collision.valid, false);
  assert.equal(collision.itemStatus.a, 'collision');
  assert.equal(collision.itemStatus.b, 'collision');
  assert.ok(collision.issues.some((issue) => issue.type === 'collision'));

  // 自定义 getDims 与 geometry 一致可用
  const customDims = floorplan.checkFloorplanPlacement(
    [{ id: 'custom', name: '自定义', x: 4.5, y: 2.5, rotation: 0 }],
    fp,
    function () { return { width: 1, depth: 1 }; }
  );
  assert.equal(customDims.valid, true);
  assert.equal(customDims.itemStatus.custom, 'ok');

  // 旋转后的 OBB 仍在单个分区内应通过
  const rotated = floorplan.checkFloorplanPlacement(
    [{ id: 'rot', name: '旋转家具', x: 4.5, y: 2.5, rotation: 90, dimensions: { width: 2, depth: 0.8 } }],
    fp
  );
  assert.equal(rotated.valid, true);

  // 与 geometry 的基本判定一致
  const plain = geometry.checkPlacement(
    [{ id: 'p', name: 'P', x: 4.5, y: 2.5, rotation: 0, dimensions: { width: 1, depth: 1 } }],
    { width: 9.8, depth: 13.4, height: 2.9 }
  );
  assert.equal(plain.valid, true);
});

function createMockContext() {
  const counts = {};
  function inc(name) {
    counts[name] = (counts[name] || 0) + 1;
  }
  const gradient = {
    addColorStop: function () {
      inc('addColorStop');
    },
  };
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: '',
    textBaseline: '',
    setTransform: function () { inc('setTransform'); },
    clearRect: function () { inc('clearRect'); },
    createLinearGradient: function () {
      inc('createLinearGradient');
      return gradient;
    },
    fillRect: function () { inc('fillRect'); },
    beginPath: function () { inc('beginPath'); },
    moveTo: function () { inc('moveTo'); },
    lineTo: function () { inc('lineTo'); },
    closePath: function () { inc('closePath'); },
    quadraticCurveTo: function () { inc('quadraticCurveTo'); },
    fill: function () { inc('fill'); },
    stroke: function () { inc('stroke'); },
    arc: function () { inc('arc'); },
    measureText: function (text) {
      inc('measureText');
      return { width: String(text).length * 7 };
    },
    fillText: function () { inc('fillText'); },
  };
  return { ctx: ctx, counts: counts };
}

test('floorplan: 3D 轴测与 2D 平面两种视图渲染不抛错', () => {
  const { createRenderer } = require('../utils/renderer');
  const fp = floorplan.getDemoFloorplan();
  const mock = createMockContext();
  const canvas = { width: 0, height: 0 };
  const renderer = createRenderer(canvas, mock.ctx, 375, 667);

  renderer.setViewport(375, 667, 2);
  assert.equal(canvas.width, 750);
  assert.equal(canvas.height, 1334);
  renderer.fitToRoom(fp.bounds, false);

  const scene = {
    room: fp.bounds,
    floorplan: fp,
    items: fp.demoItems,
    meshes: {},
    itemStatus: {},
    selectedId: fp.demoItems[0].id,
  };
  for (const item of fp.demoItems) scene.itemStatus[item.id] = 'ok';

  renderer.setMode('iso');
  renderer.render(scene);
  const isoFillText = mock.counts.fillText || 0;
  assert.ok(isoFillText > 0);

  renderer.setMode('top');
  renderer.render({
    room: fp.bounds,
    floorplan: fp,
    items: fp.demoItems,
    meshes: {},
    itemStatus: { [fp.demoItems[0].id]: 'boundary' },
    selectedId: fp.demoItems[0].id,
  });
  const topFillText = mock.counts.fillText || 0;
  assert.ok(topFillText > isoFillText, '2D 平面应额外绘制分区名与尺寸');

  const topScaleBeforeZoom = renderer.state.scale;
  renderer.zoomBy(1.2);
  assert.ok(renderer.state.scale > topScaleBeforeZoom, '2D 模式下 zoomBy 应放大 scale');
  const topScaleAfterZoom = renderer.state.scale;
  const topYaw = renderer.state.yaw;
  renderer.rotateView(15);
  assertClose(renderer.state.scale, topScaleAfterZoom, 1e-9);
  assertClose(renderer.state.yaw, topYaw - 15 * Math.PI / 180, 1e-9);
  renderer.render(scene);
  renderer.setMode('iso');
  renderer.rotateView(15);
  renderer.zoomBy(1.2);
  renderer.render(scene);

  assert.ok(mock.counts.setTransform >= 1);
  assert.ok(mock.counts.clearRect >= 4);
  assert.ok(mock.counts.fillRect >= 4);
  assert.ok(mock.counts.fill > 0);
  assert.ok(mock.counts.stroke > 0);
  assert.ok(mock.counts.arc >= 1);

  // 不传 floorplan 时仍走原单房间渲染分支
  const plainScene = {
    room: { width: 4.2, depth: 3.6, height: 2.8 },
    items: [
      { id: 'a', name: '沙发', modelId: 'sofa', x: 2.1, y: 1.8, rotation: 0 },
    ],
    meshes: {},
    itemStatus: { a: 'ok' },
    selectedId: 'a',
  };
  assert.doesNotThrow(() => renderer.render(plainScene));
});

test('floorplan: 2D 模式双指缩放后 rotateView 不重置 scale', () => {
  const { createRenderer } = require('../utils/renderer');
  const fp = floorplan.getDemoFloorplan();
  const mock = createMockContext();
  const renderer = createRenderer({ width: 0, height: 0 }, mock.ctx, 375, 667);
  renderer.setViewport(375, 667, 2);
  renderer.fitToRoom(fp.bounds, false);
  renderer.setMode('top');

  const initialScale = renderer.state.scale;
  renderer.zoomBy(1.2);
  const zoomedScale = renderer.state.scale;
  assert.ok(zoomedScale > initialScale, 'zoomBy(1.2) 后 scale 应增大');
  assertClose(zoomedScale, initialScale * 1.2, 1e-6);

  const yawAfterZoom = renderer.state.yaw;
  renderer.rotateView(45);
  assertClose(renderer.state.scale, zoomedScale, 1e-9);
  assertClose(renderer.state.yaw, yawAfterZoom - 45 * Math.PI / 180, 1e-9);

  renderer.render({
    room: fp.bounds,
    floorplan: fp,
    items: fp.demoItems,
    meshes: {},
    itemStatus: {},
    selectedId: null,
  });

  // 放大上限放宽至 600，缩小下限为 8
  renderer.zoomBy(100);
  assertClose(renderer.state.scale, 600);
  renderer.zoomBy(0.001);
  assertClose(renderer.state.scale, 8);
});

test('floorplan: project/screenToWorld 在 3D 与 2D 视图下往返精确', () => {
  const { createRenderer } = require('../utils/renderer');
  const fp = floorplan.getDemoFloorplan();
  const mock = createMockContext();
  const renderer = createRenderer({ width: 0, height: 0 }, mock.ctx, 375, 667);
  renderer.setViewport(375, 667, 2);
  renderer.fitToRoom(fp.bounds, false);

  const points = [
    [0, 0],
    [9.8, 13.4],
    [2.9, 5.6],
    [6.6, 10.05],
    [4.75, 7.4],
  ];

  for (const mode of ['iso', 'top']) {
    renderer.setMode(mode);
    for (const point of points) {
      const projected = renderer.project(point[0], point[1], 0);
      assert.ok(Number.isFinite(projected.x) && Number.isFinite(projected.y));
      assert.ok(Number.isFinite(projected.depth));
      const world = renderer.screenToWorld(projected.x, projected.y);
      assertClose(world.x, point[0], 1e-6);
      assertClose(world.y, point[1], 1e-6);
    }
  }

  renderer.setMode('iso');
  renderer.rotateView(27);
  renderer.zoomBy(1.35);
  for (const point of points) {
    const projected = renderer.project(point[0], point[1], 0);
    const world = renderer.screenToWorld(projected.x, projected.y);
    assertClose(world.x, point[0], 1e-6);
    assertClose(world.y, point[1], 1e-6);
  }

  const screenOrigin = renderer.project(0, 0, 0);
  const worldOrigin = renderer.screenToWorld(screenOrigin.x, screenOrigin.y);
  assertClose(worldOrigin.x, 0);
  assertClose(worldOrigin.y, 0);
});

test('floorplan: 2D 平面不再上下镜像且旋转后仍精确往返', () => {
  const { createRenderer } = require('../utils/renderer');
  const fp = floorplan.getDemoFloorplan();
  const mock = createMockContext();
  const renderer = createRenderer({ width: 0, height: 0 }, mock.ctx, 375, 667);
  renderer.setViewport(375, 667, 2);
  renderer.fitToRoom(fp.bounds, false);
  renderer.setMode('top');

  // 2D 默认正北朝上（yaw 归零）
  assert.equal(renderer.state.yaw, 0);

  const p00 = renderer.project(0, 0, 0);
  const pTop = renderer.project(0, 13.4, 0);
  const pRight = renderer.project(9.8, 0, 0);
  // 图纸顶部（Y=13.4）在屏幕上方，X 正方向在屏幕右侧
  assert.ok(pTop.y < p00.y, 'Y 正向应朝屏幕上方，厨房/上卧室在上方');
  assert.ok(pRight.x > p00.x, 'X 正向应朝屏幕右侧');

  // 厨房中心投影应在活动室中心上方（屏幕 y 更小）
  const kitchen = fp.rooms.find((room) => room.id === 'kitchen');
  const activity = fp.rooms.find((room) => room.id === 'activity');
  assert.ok(kitchen && activity);
  const kitchenCenter = renderer.project(
    kitchen.x + kitchen.width / 2,
    kitchen.y + kitchen.depth / 2,
    0
  );
  const activityCenter = renderer.project(
    activity.x + activity.width / 2,
    activity.y + activity.depth / 2,
    0
  );
  assert.ok(
    kitchenCenter.y < activityCenter.y,
    '厨房中心应位于活动室中心上方（屏幕 y 更小）'
  );

  // 2D 下旋转 -90° 后 scale 不变，且 project/screenToWorld 仍精确往返
  const scaleBeforeRotate = renderer.state.scale;
  renderer.rotateView(-90);
  assertClose(renderer.state.scale, scaleBeforeRotate, 1e-9);
  assertClose(renderer.state.yaw, 90 * Math.PI / 180, 1e-9);
  const points = [
    [0, 0],
    [9.8, 13.4],
    [2.9, 5.6],
    [6.6, 10.05],
    [4.75, 7.4],
  ];
  for (const point of points) {
    const projected = renderer.project(point[0], point[1], 0);
    const world = renderer.screenToWorld(projected.x, projected.y);
    assertClose(world.x, point[0], 1e-6);
    assertClose(world.y, point[1], 1e-6);
  }
});

test('floorplan: 首页载入户型 Demo 并可切回单房间', () => {
  const prevPage = global.Page;
  const prevWx = global.wx;
  const defs = [];
  const toasts = [];
  global.Page = function (def) {
    defs.push(def);
  };
  global.wx = {
    getStorageSync: function () { return ''; },
    setStorageSync: function () {},
    createSelectorQuery: function () { return {}; },
    showToast: function (opts) { toasts.push(opts); },
  };

  try {
    require('../pages/index/index.js');
    assert.equal(defs.length, 1);
    const indexCtx = Object.assign({}, defs[0], {
      data: JSON.parse(JSON.stringify(defs[0].data)),
      setData: function (patch) {
        Object.assign(this.data, patch);
      },
    });
    indexCtx.onLoad({});

    const fp = floorplan.getDemoFloorplan();
    assert.ok(indexCtx.floorplan);
    assert.equal(indexCtx.floorplan.id, fp.id);
    assert.deepStrictEqual(indexCtx.room, fp.bounds);
    assert.equal(indexCtx.items.length, fp.demoItems.length);
    assert.notStrictEqual(indexCtx.items, fp.demoItems);
    assert.notStrictEqual(indexCtx.items[0], fp.demoItems[0]);
    assert.equal(indexCtx.data.floorplanName, fp.name);

    assert.equal(typeof indexCtx.onLoadDemoFloorplan, 'function');
    assert.equal(typeof indexCtx.onUseSingleRoom, 'function');

    indexCtx.onUseSingleRoom();
    assert.equal(indexCtx.floorplan, null);
    assert.equal(indexCtx.data.floorplanName, '');

    indexCtx.onLoadDemoFloorplan();
    assert.ok(indexCtx.floorplan);
    assert.equal(indexCtx.data.floorplanName, fp.name);

    indexCtx.applyPlanData({
      room: { width: 4.2, depth: 3.6, height: 2.8 },
      items: [],
    });
    assert.equal(indexCtx.floorplan, null);
    assert.equal(indexCtx.data.floorplanName, '');
    assert.deepStrictEqual(indexCtx.room, { width: 4.2, depth: 3.6, height: 2.8 });
  } finally {
    if (prevPage === undefined) delete global.Page;
    else global.Page = prevPage;
    if (prevWx === undefined) delete global.wx;
    else global.wx = prevWx;
  }
});
