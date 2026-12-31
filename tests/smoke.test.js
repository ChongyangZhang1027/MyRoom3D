'use strict';

/**
 * 家具尺寸助手冒烟测试（Node 内置测试运行器，无额外依赖）
 * 运行方式：node --test tests/smoke.test.js
 */
// 间接加载 Node 内置模块，避免小程序编译器把本测试文件当作业务代码静态解析
const nodeBuiltin = (name) => require('node:' + name);
const assert = nodeBuiltin('assert/strict');
const fs = nodeBuiltin('fs');
const path = nodeBuiltin('path');
const { test } = nodeBuiltin('test');

const ROOT = path.resolve(__dirname, '..');

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

function assertClose(actual, expected, eps) {
  const tolerance = eps === undefined ? 1e-6 : eps;
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    'expected ' + actual + ' to be within ' + tolerance + ' of ' + expected
  );
}

function toArrayBuffer(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

test('工程结构、配置与页面注册', () => {
  const appConfig = readJson('app.json');
  assert.ok(Array.isArray(appConfig.pages) && appConfig.pages.length >= 2);
  assert.equal(appConfig.window.navigationBarTitleText, '家具尺寸助手');

  for (const pagePath of appConfig.pages) {
    for (const ext of ['.js', '.json', '.wxml', '.wxss']) {
      assert.ok(
        fs.existsSync(path.join(ROOT, pagePath + ext)),
        '缺少页面文件: ' + pagePath + ext
      );
    }
    assert.doesNotThrow(() => readJson(pagePath + '.json'));
  }

  const projectConfig = readJson('project.config.json');
  assert.equal(projectConfig.compileType, 'miniprogram');
  assert.ok(fs.existsSync(path.join(ROOT, 'app.js')));

  const prevPage = global.Page;
  const prevWx = global.wx;
  const defs = [];
  global.Page = function (def) {
    defs.push(def);
  };
  global.wx = {
    getStorageSync: function () {
      return '';
    },
    setStorageSync: function () {},
  };

  try {
    require('../pages/index/index.js');
    require('../pages/plans/plans.js');

    assert.equal(defs.length, 2);
    assert.equal(typeof defs[0].onLoad, 'function');
    assert.equal(typeof defs[0].onReady, 'function');
    assert.equal(typeof defs[1].onShow, 'function');
    assert.ok(Array.isArray(defs[0].data.catalog) && defs[0].data.catalog.length > 0);

    const indexCtx = Object.assign({}, defs[0], {
      data: JSON.parse(JSON.stringify(defs[0].data)),
      setData: function (patch) {
        Object.assign(this.data, patch);
      },
    });
    indexCtx.onLoad({});
    assert.deepStrictEqual(indexCtx.room, { width: 4.2, depth: 3.6, height: 2.8 });
    assert.deepStrictEqual(indexCtx.items, []);
    assert.equal(indexCtx.data.savedCount, 0);

    const plansCtx = Object.assign({}, defs[1], {
      data: { plans: [] },
      setData: function (patch) {
        Object.assign(this.data, patch);
      },
    });
    plansCtx.refresh();
    assert.deepStrictEqual(plansCtx.data.plans, []);
  } finally {
    if (prevPage === undefined) delete global.Page;
    else global.Page = prevPage;
    if (prevWx === undefined) delete global.wx;
    else global.wx = prevWx;
  }
});

test('geometry: 房间边界、碰撞与旋转判定', () => {
  const geo = require('../utils/geometry');
  const room = { width: 4, depth: 4, height: 2.8 };

  const inside = geo.checkPlacement(
    [{ id: 'a', name: 'A', x: 2, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } }],
    room
  );
  assert.equal(inside.valid, true);
  assert.equal(inside.itemStatus.a, 'ok');
  assert.equal(inside.issues.length, 0);
  assertClose(inside.clearances.a, 1.5);

  const boundary = geo.checkPlacement(
    [{ id: 'b', name: 'B', x: 0.3, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } }],
    room
  );
  assert.equal(boundary.valid, false);
  assert.equal(boundary.itemStatus.b, 'boundary');
  assert.equal(boundary.issues[0].type, 'boundary');
  assert.ok(boundary.clearances.b < 0);

  const overlap = geo.checkPlacement(
    [
      { id: 'a', name: 'A', x: 2, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } },
      { id: 'b', name: 'B', x: 2.5, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } },
    ],
    room
  );
  assert.equal(overlap.valid, false);
  assert.equal(overlap.itemStatus.a, 'collision');
  assert.equal(overlap.itemStatus.b, 'collision');
  assert.equal(overlap.issues[0].type, 'collision');

  const touching = geo.checkPlacement(
    [
      { id: 'a', name: 'A', x: 2, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } },
      { id: 'b', name: 'B', x: 3, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } },
    ],
    room
  );
  assert.equal(touching.valid, true);

  const axes = geo.getAxes(90);
  assertClose(axes.ux[0], 0);
  assertClose(axes.ux[1], 1);
  assertClose(axes.uy[0], -1);
  assertClose(axes.uy[1], 0);
  assertClose(geo.toRad(180), Math.PI);

  const rotated = { id: 'r', x: 2, y: 2, rotation: 90 };
  assert.equal(geo.pointInOBB(2, 2, rotated, { width: 2, depth: 0.5 }), true);
  assert.equal(geo.pointInOBB(2.8, 2, rotated, { width: 2, depth: 0.5 }), false);

  const customDims = geo.checkPlacement(
    [{ id: 'c', name: 'C', modelId: 'custom', x: 2, y: 2, rotation: 0 }],
    room,
    function () {
      return { width: 2, depth: 2 };
    }
  );
  assert.equal(customDims.valid, true);
  assertClose(customDims.clearances.c, 1);
});

test('models: 家具目录与尺寸查询', () => {
  const models = require('../utils/models');
  const ids = {};

  for (const model of models.CATALOG) {
    assert.ok(model.id && model.name, '家具缺少 id/name');
    assert.equal(ids[model.id], undefined, '家具 id 重复: ' + model.id);
    ids[model.id] = true;
    for (const key of ['width', 'depth', 'height']) {
      assert.ok(Number.isFinite(model[key]) && model[key] > 0, model.id + ' 尺寸无效');
    }
    assert.ok(model.mesh.indexOf('/assets/models/') === 0);
    const meshRel = model.mesh.replace(/^\/+/, '');
    assert.ok(fs.existsSync(path.join(ROOT, meshRel)), '缺少模型文件: ' + model.mesh);
  }

  assert.equal(models.getModel('sofa'), models.CATALOG_MAP.sofa);
  assert.equal(models.getModel('not-exist'), null);
  assert.equal(models.getDimensions('not-exist'), null);
  assert.deepStrictEqual(models.getDimensions('sofa'), {
    width: 1.7,
    depth: 0.85,
    height: 0.8,
  });

  const override = { width: 2, depth: 1, height: 0.9 };
  assert.strictEqual(
    models.getItemDimensions({ modelId: 'sofa', dimensions: override }),
    override
  );
  assert.deepStrictEqual(
    models.getItemDimensions({ modelId: 'sofa' }),
    models.getDimensions('sofa')
  );
  assert.deepStrictEqual(
    models.getItemDimensions({ modelId: 'sofa', dimensions: { width: 2 } }),
    models.getDimensions('sofa')
  );
  assert.equal(models.formatSize(1.234), '1.23');
  assert.equal(models.formatSize(1), '1.00');
});

test('reconstruction: 房间校验、模型重建与适配器替换', async () => {
  const recon = require('../utils/reconstruction');
  const models = require('../utils/models');

  const valid = recon.normalizeRoom({ width: '4.2', depth: 3.649, height: 2.8 });
  assert.equal(valid.error, null);
  assertClose(valid.data.width, 4.2);
  assertClose(valid.data.depth, 3.65);
  assertClose(valid.data.height, 2.8);
  assert.equal(valid.data.source, 'manual-dimensions');
  assert.equal(valid.data.confidence, 'exact');

  assert.ok(recon.normalizeRoom(null).error);
  assert.ok(recon.normalizeRoom({ width: 'abc', depth: 3, height: 2.8 }).error);
  assert.match(recon.normalizeRoom({ width: 0.5, depth: 3, height: 2.8 }).error, /1 ~ 20/);
  assert.match(recon.normalizeRoom({ width: 4, depth: 21, height: 2.8 }).error, /1 ~ 20/);
  assert.match(recon.normalizeRoom({ width: 4, depth: 3, height: 1.5 }).error, /2 ~ 6/);
  assert.equal(recon.normalizeRoom({ width: 1, depth: 20, height: 2 }).error, null);

  const roomRes = await recon.reconstructRoom({ width: 4.2, depth: 3.6, height: 2.8 });
  assert.equal(roomRes.error, null);
  assert.equal(roomRes.data.source, 'manual-dimensions');

  const objectRes = await recon.reconstructObject({ modelId: 'sofa' });
  assert.equal(objectRes.error, null);
  assert.equal(objectRes.data.modelId, 'sofa');
  assert.deepStrictEqual(objectRes.data.dimensions, models.getDimensions('sofa'));
  assert.equal(objectRes.data.meshSource, models.getModel('sofa').mesh);
  assert.equal(objectRes.data.source, 'preset-glb');

  const missingRes = await recon.reconstructObject({ modelId: 'not-exist' });
  assert.equal(missingRes.data, null);
  assert.equal(missingRes.error, '未找到该家具模型');

  const originalRoom = recon.getRoomReconstructor();
  const originalObject = recon.getObjectReconstructor();
  try {
    assert.throws(() => recon.setRoomReconstructor(null), /reconstructRoom/);
    assert.throws(() => recon.setRoomReconstructor({}), /reconstructRoom/);
    assert.throws(() => recon.setObjectReconstructor(null), /reconstructObject/);

    const customRoom = {
      id: 'custom-room',
      reconstructRoom: function () {
        return Promise.resolve({
          data: { width: 3, depth: 3, height: 2.5, source: 'custom-room' },
          error: null,
        });
      },
    };
    const customObject = {
      id: 'custom-object',
      reconstructObject: function () {
        return Promise.resolve({
          data: { modelId: 'custom', source: 'custom-object' },
          error: null,
        });
      },
    };
    recon.setRoomReconstructor(customRoom);
    recon.setObjectReconstructor(customObject);
    assert.equal(recon.getRoomReconstructor(), customRoom);
    assert.equal(recon.getObjectReconstructor(), customObject);
    assert.equal((await recon.reconstructRoom({})).data.source, 'custom-room');
    assert.equal((await recon.reconstructObject({})).data.source, 'custom-object');
  } finally {
    recon.setRoomReconstructor(originalRoom);
    recon.setObjectReconstructor(originalObject);
  }
  assert.equal(recon.getRoomReconstructor(), originalRoom);
  assert.equal(recon.getObjectReconstructor(), originalObject);
});

test('glb-loader: 解析预置模型、回退网格与异步加载', async () => {
  const loader = require('../utils/glb-loader');
  const models = require('../utils/models');

  for (const model of models.CATALOG) {
    const meshRel = model.mesh.replace(/^\/+/, '');
    const buffer = fs.readFileSync(path.join(ROOT, meshRel));
    const parsed = loader.parseGLB(toArrayBuffer(buffer));
    assert.ok(parsed.primitives.length > 0, model.id + ' 没有图元');
    for (const key of ['width', 'depth', 'height']) {
      assert.ok(Number.isFinite(parsed.dimensions[key]), model.id + ' 尺寸非有限数');
      assert.ok(parsed.dimensions[key] > 0, model.id + ' 尺寸应大于 0');
      assert.ok(
        Math.abs(parsed.dimensions[key] - model[key]) < 0.2,
        model.id + ' 模型尺寸与目录偏差过大: ' + key
      );
    }
    for (let i = 0; i < 3; i++) {
      assert.ok(parsed.bounds.min[i] <= parsed.bounds.max[i]);
    }
  }

  assert.throws(() => loader.parseGLB(new ArrayBuffer(8)), /GLB/);
  assert.throws(() => loader.parseGLB(new ArrayBuffer(24)), /GLB/);

  const dims = { width: 1.2, depth: 0.6, height: 0.75 };
  const fallback = loader.createFallbackMesh(dims, '#6b8093');
  assert.strictEqual(fallback.dimensions, dims);
  assert.equal(fallback.primitives.length, 5);
  for (const prim of fallback.primitives) {
    assert.equal(prim.positions.length, 12);
    assert.equal(prim.normals.length, 12);
    assert.equal(prim.indices.length, 6);
    assert.equal(prim.color.length, 3);
  }
  assertClose(fallback.bounds.min[0], -0.6);
  assertClose(fallback.bounds.max[0], 0.6);
  assertClose(fallback.bounds.min[1], -0.3);
  assertClose(fallback.bounds.max[1], 0.3);
  assertClose(fallback.bounds.min[2], 0);
  assertClose(fallback.bounds.max[2], 0.75);

  const prevWx = global.wx;
  const prevWarn = console.warn;
  const readyBuffer = fs.readFileSync(path.join(ROOT, 'assets', 'models', 'sofa.glb'));
  const readyArrayBuffer = toArrayBuffer(readyBuffer);
  let readyCalls = 0;
  let failCalls = 0;
  global.wx = {
    getFileSystemManager: function () {
      return {
        readFile: function (options) {
          if (options.filePath === '/mock/ready.glb') {
            readyCalls += 1;
            options.success({ data: readyArrayBuffer });
          } else if (options.filePath === '/mock/bad.glb') {
            options.success({ data: new ArrayBuffer(4) });
          } else {
            failCalls += 1;
            options.fail({ errMsg: 'file not found' });
          }
        },
      };
    },
  };
  console.warn = function () {};

  try {
    const loaded = await loader.loadModel('/mock/ready.glb');
    assert.ok(loaded && loaded.primitives.length > 0);
    const cached = await loader.loadModel('/mock/ready.glb');
    assert.strictEqual(cached, loaded);
    assert.equal(readyCalls, 1);

    assert.equal(await loader.loadModel('/mock/bad.glb'), null);
    assert.equal(await loader.loadModel('/mock/missing.glb'), null);
    assert.equal(failCalls, 1);
  } finally {
    console.warn = prevWarn;
    if (prevWx === undefined) delete global.wx;
    else global.wx = prevWx;
  }
});

test('plan-store: 方案保存、读取、更新与删除', () => {
  const store = require('../utils/plan-store');
  const prevWx = global.wx;
  const prevWarn = console.warn;
  const mem = new Map();
  let lastKey = null;

  global.wx = {
    getStorageSync: function (key) {
      return mem.has(key) ? mem.get(key) : '';
    },
    setStorageSync: function (key, value) {
      lastKey = key;
      mem.set(key, JSON.parse(JSON.stringify(value)));
    },
  };

  try {
    assert.deepStrictEqual(store.listPlans(), { data: [], error: null });

    const room = { width: 4.2, depth: 3.6, height: 2.8 };
    const items = [{ id: 'item-1', modelId: 'sofa', x: 2, y: 1.8, rotation: 0 }];
    const created = store.savePlan({
      id: 'plan-1',
      name: '方案 A',
      room: room,
      items: items,
      summary: '1 件家具',
      createdAt: 100,
    });
    assert.equal(created.error, null);
    assert.equal(created.data.id, 'plan-1');
    assert.equal(created.data.name, '方案 A');
    assert.equal(created.data.createdAt, 100);
    assert.ok(typeof lastKey === 'string' && lastKey.length > 0);
    assert.equal(store.listPlans().data.length, 1);

    const updated = store.savePlan({
      id: 'plan-1',
      name: '方案 A2',
      room: room,
      items: items,
      summary: '更新后',
      createdAt: 100,
    });
    assert.equal(updated.error, null);
    assert.equal(updated.data.name, '方案 A2');
    assert.equal(updated.data.createdAt, 100);
    assert.equal(store.listPlans().data.length, 1);
    assert.equal(store.getPlan('plan-1').data.name, '方案 A2');
    assert.deepStrictEqual(store.getPlan('missing'), { data: null, error: 'NOT_FOUND' });

    const raw = mem.get(lastKey);
    mem.set(lastKey, JSON.stringify(raw));
    assert.equal(store.listPlans().data.length, 1);

    mem.set(lastKey, '{bad json');
    console.warn = function () {};
    assert.deepStrictEqual(store.listPlans(), { data: [], error: null });
    console.warn = prevWarn;

    mem.clear();
    const saved = store.savePlan({ id: 'plan-2', room: room, items: [] });
    assert.equal(saved.error, null);
    assert.match(saved.data.name, /^摆放方案 /);
    const removed = store.removePlan('plan-2');
    assert.equal(removed.error, null);
    assert.deepStrictEqual(removed.data, []);
    assert.deepStrictEqual(store.removePlan('plan-2'), { data: null, error: 'NOT_FOUND' });

    global.wx.setStorageSync = function () {
      throw new Error('storage quota exceeded');
    };
    const failed = store.savePlan({ id: 'plan-3', room: room, items: [] });
    assert.equal(failed.data, null);
    assert.equal(failed.error, 'STORAGE_WRITE_FAILED');
  } finally {
    console.warn = prevWarn;
    if (prevWx === undefined) delete global.wx;
    else global.wx = prevWx;
  }
});

test('renderer: 轴测与俯视场景渲染不抛错', () => {
  const { createRenderer } = require('../utils/renderer');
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
    setTransform: function () {
      inc('setTransform');
    },
    clearRect: function () {
      inc('clearRect');
    },
    createLinearGradient: function () {
      inc('createLinearGradient');
      return gradient;
    },
    fillRect: function () {
      inc('fillRect');
    },
    beginPath: function () {
      inc('beginPath');
    },
    moveTo: function () {
      inc('moveTo');
    },
    lineTo: function () {
      inc('lineTo');
    },
    closePath: function () {
      inc('closePath');
    },
    quadraticCurveTo: function () {
      inc('quadraticCurveTo');
    },
    fill: function () {
      inc('fill');
    },
    stroke: function () {
      inc('stroke');
    },
    arc: function () {
      inc('arc');
    },
    measureText: function (text) {
      inc('measureText');
      return { width: String(text).length * 7 };
    },
    fillText: function () {
      inc('fillText');
    },
  };
  const canvas = { width: 0, height: 0 };
  const renderer = createRenderer(canvas, ctx, 375, 667);

  renderer.setViewport(375, 667, 2);
  assert.equal(canvas.width, 750);
  assert.equal(canvas.height, 1334);

  const room = { width: 4.2, depth: 3.6, height: 2.8 };
  const scene = {
    room: room,
    items: [
      { id: 'a', name: '沙发', modelId: 'sofa', x: 2.1, y: 1.8, rotation: 0 },
      { id: 'b', name: '茶几', modelId: 'coffee-table', x: 2.1, y: 1.8, rotation: 0 },
    ],
    meshes: {},
    itemStatus: { a: 'collision', b: 'collision' },
    selectedId: 'a',
  };

  renderer.render(scene);
  renderer.setMode('top');
  renderer.render(scene);
  renderer.rotateView(15);
  renderer.zoomBy(1.2);
  renderer.render(scene);

  assert.ok(counts.setTransform >= 1);
  assert.ok(counts.clearRect >= 3);
  assert.ok(counts.fillRect >= 3);
  assert.ok(counts.fill > 0);
  assert.ok(counts.fillText > 0);
  assert.ok(counts.arc >= 1);

  const projected = renderer.project(1, 1, 0);
  assert.ok(Number.isFinite(projected.x) && Number.isFinite(projected.y));
  assert.ok(Number.isFinite(projected.depth));
  const world = renderer.screenToWorld(renderer.state.originX, renderer.state.originY);
  assertClose(world.x, 0);
  assertClose(world.y, 0);
});

test('renderer: 机位实景视图把照片投影到墙面地面并叠加家具', () => {
  const { createRenderer } = require('../utils/renderer');
  const { getDemoFloorplan } = require('../utils/floorplan');
  const counts = { drawImage: 0, clip: 0, save: 0, restore: 0 };
  const gradient = { addColorStop: function () {} };
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: '', textBaseline: '',
    setTransform: function () {},
    clearRect: function () {},
    createLinearGradient: function () { return gradient; },
    fillRect: function () {},
    beginPath: function () {},
    moveTo: function () {},
    lineTo: function () {},
    closePath: function () {},
    quadraticCurveTo: function () {},
    arc: function () {},
    fill: function () {},
    stroke: function () {},
    measureText: function (t) { return { width: String(t).length * 7 }; },
    fillText: function () {},
    save: function () { counts.save++; },
    restore: function () { counts.restore++; },
    clip: function () { counts.clip++; },
    drawImage: function () { counts.drawImage++; },
    setLineDash: function () {},
  };
  const canvas = { width: 0, height: 0 };
  const renderer = createRenderer(canvas, ctx, 375, 667);
  renderer.setViewport(375, 667, 2);

  const fp = getDemoFloorplan();
  const anchor = {
    id: 'cam-1', x: 4, y: 4, z: 1.5, yaw: 0, pitch: 0, fovDeg: 65,
    photoWidth: 800, photoHeight: 624, imagePath: 'fake.jpg', items: [],
  };
  const scene = {
    room: fp.bounds,
    floorplan: fp,
    items: [
      { id: 'sofa-1', name: '沙发', modelId: 'sofa', x: 6.4, y: 4, rotation: 0, source: 'photo' },
    ],
    meshes: {},
    selectedId: 'sofa-1',
    anchorCamera: { anchor: anchor, image: { width: 800, height: 624 } },
  };
  renderer.render(scene);

  // 底图 + 地面 + 多面墙都执行了照片裁剪贴图
  assert.ok(counts.drawImage >= 3, 'drawImage=' + counts.drawImage);
  assert.ok(counts.clip >= 2, 'clip=' + counts.clip);
  assert.ok(counts.save >= 2 && counts.restore >= 2);
  assert.ok(renderer.state.cameraView);
  const markers = renderer.state.cameraView.markers;
  assert.equal(markers.length, 1);
  assert.equal(renderer.pickCameraItem(markers[0].sx, markers[0].sy), 'sofa-1');
  assert.equal(renderer.pickCameraItem(2, 2), null);

  // 退出机位视图后恢复轴测渲染
  const plainScene = Object.assign({}, scene, { anchorCamera: null });
  renderer.render(plainScene);
  assert.equal(renderer.state.cameraView, null);
});
