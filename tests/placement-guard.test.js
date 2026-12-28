'use strict';

/**
 * 家具物理避让守卫测试（Node 内置测试运行器，无额外依赖）
 * 运行方式：node --test tests/placement-guard.test.js
 */
// 间接加载 Node 内置模块，避免小程序编译器把本测试文件当作业务代码静态解析
const nodeBuiltin = (name) => require('node:' + name);
const assert = nodeBuiltin('assert/strict');
const { test } = nodeBuiltin('test');

const guard = require('../utils/placement-guard');
const floorplan = require('../utils/floorplan');
const models = require('../utils/models');
const geometry = require('../utils/geometry');

function assertAllValid(items, room, fp, message) {
  for (let i = 0; i < items.length; i++) {
    const ok = guard.isPlacementValid(
      items[i],
      items,
      room,
      fp,
      models.getItemDimensions
    );
    assert.equal(
      ok,
      true,
      (message || '全部家具应合法') + ': ' + (items[i].name || items[i].id || i)
    );
  }
}

test('placement-guard: isPlacementValid 户型与单房间校验', () => {
  const fp = floorplan.getDemoFloorplan();
  assertAllValid(fp.demoItems, fp.bounds, fp, 'demoItems 默认全部合法');

  // 跨越活动室与起居室内隔墙（x=2.9）的餐桌被拒
  const crossing = {
    id: 'cross-table',
    modelId: 'dining-table',
    name: '餐桌',
    x: 2.9,
    y: 2,
    rotation: 0,
    dimensions: models.getDimensions('dining-table'),
  };
  assert.equal(guard.isPlacementValid(crossing, fp.demoItems, fp.bounds, fp, models.getItemDimensions), false);

  // 与卧室(下)双人床重叠的桌子被拒
  const bed = fp.demoItems.find((it) => it.id === 'demo-bedroom-south-bed');
  assert.ok(bed);
  const overlapDesk = {
    id: 'overlap-desk',
    modelId: 'desk',
    name: '书桌',
    x: bed.x,
    y: bed.y,
    rotation: 0,
    dimensions: models.getDimensions('desk'),
  };
  assert.equal(guard.isPlacementValid(overlapDesk, fp.demoItems, fp.bounds, fp, models.getItemDimensions), false);

  // 单房间超出边界被拒
  const room = { width: 4, depth: 4, height: 2.8 };
  const outside = {
    id: 'outside',
    name: '越界家具',
    x: 0.2,
    y: 2,
    rotation: 0,
    dimensions: { width: 1, depth: 1 },
  };
  assert.equal(guard.isPlacementValid(outside, [], room, null), false);

  // 单房间内不重叠则通过
  const a = { id: 'a', name: 'A', x: 1.2, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } };
  const b = { id: 'b', name: 'B', x: 3, y: 2, rotation: 0, dimensions: { width: 1, depth: 1 } };
  assert.equal(guard.isPlacementValid(a, [a, b], room, null), true);
  assert.equal(guard.isPlacementValid(b, [a, b], room, null), true);
  assert.equal(guard.isPlacementValid({ ...a, x: 2.2 }, [a, b], room, null), false);

  // 无 dims 返回 false
  assert.equal(guard.isPlacementValid({ id: 'nodims', x: 1, y: 1 }, [], room, null), false);

  // 不修改传入对象
  const snapshot = JSON.stringify(fp.demoItems);
  guard.isPlacementValid(crossing, fp.demoItems, fp.bounds, fp, models.getItemDimensions);
  assert.equal(JSON.stringify(fp.demoItems), snapshot);
});

test('placement-guard: resolvePlacement 拖拽避让、占用避让与无解', () => {
  const fp = floorplan.getDemoFloorplan();
  const desk = fp.demoItems.find((it) => it.id === 'demo-activity-desk');
  assert.ok(desk);
  const before = JSON.stringify(desk);

  // 拖向墙体/外墙：返回位置不穿墙且不重叠
  const wallTargets = [
    { x: 0.05, y: 0.05 },
    { x: 2.9, y: 2.0 },
    { x: -1.2, y: 3.0 },
  ];
  for (const target of wallTargets) {
    const spot = guard.resolvePlacement(
      desk,
      target.x,
      target.y,
      fp.demoItems,
      fp.bounds,
      fp,
      models.getItemDimensions
    );
    assert.ok(spot, '应能找到避让位置');
    const moved = Object.assign({}, desk, { x: spot.x, y: spot.y });
    assert.equal(
      guard.isPlacementValid(moved, fp.demoItems, fp.bounds, fp, models.getItemDimensions),
      true,
      '避让结果不得穿墙或重叠'
    );
    assert.equal(moved.rotation, desk.rotation);
  }

  // 目标被其它家具占据：返回位置不与其它家具重叠
  const sofa = fp.demoItems.find((it) => it.id === 'demo-living-sofa');
  assert.ok(sofa);
  const occupiedSpot = guard.resolvePlacement(
    desk,
    sofa.x,
    sofa.y,
    fp.demoItems,
    fp.bounds,
    fp,
    models.getItemDimensions
  );
  assert.ok(occupiedSpot);
  const movedToFree = Object.assign({}, desk, { x: occupiedSpot.x, y: occupiedSpot.y });
  assert.equal(
    guard.isPlacementValid(movedToFree, fp.demoItems, fp.bounds, fp, models.getItemDimensions),
    true
  );
  assert.equal(
    geometry.obbOverlap(movedToFree, desk.dimensions, sofa, sofa.dimensions).overlap,
    false
  );

  // 无解返回 null
  const tinyRoom = { width: 0.2, depth: 0.2, height: 2.8 };
  const huge = {
    id: 'huge',
    name: '巨型家具',
    x: 0.1,
    y: 0.1,
    rotation: 0,
    dimensions: { width: 1, depth: 1 },
  };
  assert.equal(
    guard.resolvePlacement(huge, 0.1, 0.1, [], tinyRoom, null),
    null
  );

  // 旋转角保持不变，且不修改 candidate
  const rotatedDesk = Object.assign({}, desk, { rotation: 45 });
  const resolvedRot = guard.resolvePlacement(
    rotatedDesk,
    -0.5,
    2.5,
    fp.demoItems,
    fp.bounds,
    fp,
    models.getItemDimensions
  );
  assert.ok(resolvedRot);
  assert.equal(rotatedDesk.rotation, 45);
  assert.equal(JSON.stringify(desk), before);
});

test('placement-guard: isPathClear 与快速拖拽防穿墙、防穿越家具', () => {
  const fp = floorplan.getDemoFloorplan();
  const sofa = fp.demoItems.find((it) => it.id === 'demo-living-sofa');
  assert.ok(sofa);

  // 直接越过 x=2.9 内隔墙的直线路径应被判定不可通行
  assert.equal(
    guard.isPathClear(
      sofa,
      { x: 1.0, y: sofa.y },
      fp.demoItems,
      fp.bounds,
      fp,
      models.getItemDimensions
    ),
    false,
    '跨内隔墙的直线路径必须为 false'
  );

  // 户型模式：起居室家具快速拖向活动室（越过 x=2.9 甚至到 x=1.0）
  const wallTargets = [
    { x: 2.9, y: 2.0 },
    { x: 1.0, y: 1.2 },
    { x: 1.0, y: 3.2 },
  ];
  let foundLivingSpot = false;
  for (const target of wallTargets) {
    const spot = guard.resolvePlacement(
      sofa,
      target.x,
      target.y,
      fp.demoItems,
      fp.bounds,
      fp,
      models.getItemDimensions
    );
    if (!spot) continue;
    foundLivingSpot = true;
    const roomAt = floorplan.getRoomAt(fp, spot.x, spot.y);
    assert.ok(roomAt, '落点应在某个分区内');
    assert.equal(roomAt.id, 'living', '快速拖拽不得离开起居室');
    assert.notEqual(roomAt.id, 'activity', '不允许瞬移到活动室');
    assert.equal(
      guard.isPathClear(
        sofa,
        spot,
        fp.demoItems,
        fp.bounds,
        fp,
        models.getItemDimensions
      ),
      true,
      '起点到落点的连续路径必须全部合法'
    );
    const moved = Object.assign({}, sofa, { x: spot.x, y: spot.y });
    assert.equal(
      guard.isPlacementValid(moved, fp.demoItems, fp.bounds, fp, models.getItemDimensions),
      true,
      '落点不得穿墙或与家具重叠'
    );
  }
  assert.equal(foundLivingSpot, true, '应至少返回一个起居室内的安全落点');

  // 单房间模式：把桌子快速拖到床的另一侧，路径不得穿过床
  const room = { width: 8, depth: 6, height: 2.8 };
  const table = {
    id: 'drag-table',
    name: '桌子',
    x: 1.5,
    y: 1.5,
    rotation: 0,
    dimensions: { width: 1, depth: 1 },
  };
  const bed = {
    id: 'block-bed',
    name: '床',
    x: 3.5,
    y: 1.5,
    rotation: 0,
    dimensions: { width: 1.6, depth: 2.2 },
  };
  const others = [table, bed];
  const acrossBed = { x: 5.5, y: 4.0 };
  assert.equal(
    guard.isPathClear(table, acrossBed, others, room, null),
    false,
    '穿过床的直线路径必须为 false'
  );
  const spot = guard.resolvePlacement(
    table,
    acrossBed.x,
    acrossBed.y,
    others,
    room,
    null
  );
  assert.ok(spot, '应能找到不穿过床的安全落点');
  assert.equal(
    guard.isPathClear(table, spot, others, room, null),
    true,
    '返回落点的移动路径必须全程无遮挡'
  );
  const movedTable = Object.assign({}, table, { x: spot.x, y: spot.y });
  assert.equal(
    guard.isPlacementValid(movedTable, others, room, null),
    true,
    '结果不得与任何家具重叠或越界'
  );
  assert.equal(
    geometry.obbOverlap(movedTable, table.dimensions, bed, bed.dimensions).overlap,
    false,
    '结果不得与床重叠'
  );
  assert.ok(
    spot.x <= bed.x - bed.dimensions.width / 2,
    '结果不得出现在床的另一侧'
  );
  assert.equal(table.x, 1.5, '不得修改传入对象');
  assert.equal(table.y, 1.5, '不得修改传入对象');
});

test('placement-guard: findFreeSpot 户型与单房间找空位及无空位', () => {
  const fp = floorplan.getDemoFloorplan();

  // 户型模式：在已被餐桌占据的餐厅中心附近找到合法空位
  const diningTable = fp.demoItems.find((it) => it.id === 'demo-dining-table');
  assert.ok(diningTable);
  const candidate = {
    id: 'new-chair',
    modelId: 'chair',
    name: '餐椅',
    x: 0,
    y: 0,
    rotation: 0,
    dimensions: models.getDimensions('chair'),
  };
  const fpSpot = guard.findFreeSpot(
    candidate,
    fp.demoItems,
    fp.bounds,
    fp,
    models.getItemDimensions,
    { x: diningTable.x, y: diningTable.y }
  );
  assert.ok(fpSpot);
  const placedFp = Object.assign({}, candidate, { x: fpSpot.x, y: fpSpot.y });
  assert.equal(
    guard.isPlacementValid(placedFp, fp.demoItems, fp.bounds, fp, models.getItemDimensions),
    true
  );

  // 单房间模式：找到合法空位
  const room = { width: 4, depth: 4, height: 2.8 };
  const existing = {
    id: 'existing',
    name: '已有家具',
    x: 2,
    y: 2,
    rotation: 0,
    dimensions: { width: 1.5, depth: 1.5 },
  };
  const singleCandidate = {
    id: 'single-new',
    name: '新家具',
    x: 0,
    y: 0,
    rotation: 0,
    dimensions: { width: 1, depth: 1 },
  };
  const singleSpot = guard.findFreeSpot(
    singleCandidate,
    [existing],
    room,
    null,
    undefined,
    { x: 2, y: 2 }
  );
  assert.ok(singleSpot);
  const placedSingle = Object.assign({}, singleCandidate, { x: singleSpot.x, y: singleSpot.y });
  assert.equal(
    guard.isPlacementValid(placedSingle, [existing], room, null),
    true
  );

  // 放不下时返回 null
  assert.equal(
    guard.findFreeSpot(
      { id: 'big', name: '大件', x: 0, y: 0, rotation: 0, dimensions: { width: 1, depth: 1 } },
      [],
      { width: 0.5, depth: 0.5, height: 2.8 },
      null,
      undefined,
      { x: 0.25, y: 0.25 }
    ),
    null
  );

  // 户型模式放不下也返回 null
  assert.equal(
    guard.findFreeSpot(
      { id: 'giant', name: '巨大', x: 0, y: 0, rotation: 0, dimensions: { width: 20, depth: 20 } },
      fp.demoItems,
      fp.bounds,
      fp,
      models.getItemDimensions,
      { x: 4.9, y: 6.7 }
    ),
    null
  );

  // 不修改传入 items 与 candidate
  const candidateSnapshot = JSON.stringify(candidate);
  const itemsSnapshot = JSON.stringify(fp.demoItems);
  guard.findFreeSpot(candidate, fp.demoItems, fp.bounds, fp, models.getItemDimensions, { x: 4.35, y: 7.6 });
  assert.equal(JSON.stringify(candidate), candidateSnapshot);
  assert.equal(JSON.stringify(fp.demoItems), itemsSnapshot);
});

function createMockRenderer() {
  return {
    state: { panX: 0, panY: 0, scale: 100, yaw: 0 },
    screenToWorld: function (sx, sy) {
      return { x: sx / 100, y: sy / 100 };
    },
    render: function () {},
    fitToRoom: function () {},
    setViewport: function () {},
    setMode: function () {},
    rotateView: function () {},
    zoomBy: function () {},
  };
}

test('placement-guard: 页面拖拽、旋转与添加家具集成避让', async () => {
  const prevPage = global.Page;
  const prevWx = global.wx;
  const rendererPath = require.resolve('../utils/renderer');
  const pagePath = require.resolve('../pages/index/index.js');
  const prevRendererCache = require.cache[rendererPath];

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

  const mockRenderer = createMockRenderer();
  require.cache[rendererPath] = {
    id: rendererPath,
    filename: rendererPath,
    loaded: true,
    exports: {
      createRenderer: function () { return mockRenderer; },
    },
  };

  try {
    delete require.cache[pagePath];
    require(pagePath);
    assert.equal(defs.length, 1);

    const indexCtx = Object.assign({}, defs[0], {
      data: JSON.parse(JSON.stringify(defs[0].data)),
      setData: function (patch) {
        Object.assign(this.data, patch);
      },
    });
    indexCtx.onLoad({});
    assert.ok(indexCtx.floorplan, '有 createSelectorQuery 时应载入户型 Demo');
    indexCtx.renderer = mockRenderer;
    indexCtx.redraw();
    assertAllValid(indexCtx.items, indexCtx.room, indexCtx.floorplan, '初始 demoItems 合法');

    const sofa = indexCtx.items.find((it) => it.id === 'demo-living-sofa');
    assert.ok(sofa);
    indexCtx.dragItem = sofa;
    indexCtx.dragOffset = { x: 0, y: 0 };

    // 连续拖向墙体、其它家具、凹口与户型外
    const targets = [
      { x: 2.9, y: 2.0 },
      { x: 4.75, y: 2.1 },
      { x: 0.05, y: 0.05 },
      { x: 7.2, y: 11.3 },
      { x: 9.5, y: 12.5 },
      { x: 2.0, y: 8.5 },
      { x: 4.2, y: 1.5 },
    ];
    for (const target of targets) {
      indexCtx.onTouchMove({ touches: [{ x: target.x * 100, y: target.y * 100 }] });
      assertAllValid(
        indexCtx.items,
        indexCtx.room,
        indexCtx.floorplan,
        '拖拽到 (' + target.x + ',' + target.y + ') 后全部合法'
      );
    }

    // 旋转遇到穿墙：角度应被撤销并提示
    sofa.x = 4.75;
    sofa.y = 0.43;
    sofa.rotation = 0;
    assert.equal(
      guard.isPlacementValid(sofa, indexCtx.items, indexCtx.room, indexCtx.floorplan, models.getItemDimensions),
      true,
      '旋转测试前家具应合法'
    );
    indexCtx.selectedId = sofa.id;
    indexCtx.dragItem = null;
    toasts.length = 0;
    indexCtx.onRotateSelected({ currentTarget: { dataset: { delta: 90 } } });
    assert.equal(sofa.rotation, 0, '穿墙旋转应恢复到原角度');
    assert.ok(
      toasts.some((t) => t.title === '旋转会穿墙或与其它家具重叠'),
      '旋转失败应弹出提示'
    );
    assertAllValid(indexCtx.items, indexCtx.room, indexCtx.floorplan, '旋转被撤销后全部合法');

    // 拖动角度滑块遇到穿墙：静默恢复上一个合法角度
    toasts.length = 0;
    indexCtx.onAngleChanging({ detail: { value: 90 } });
    assert.equal(sofa.rotation, 0, '滑块穿墙角度应被静默撤销');
    assert.equal(toasts.length, 0, '滑块避让不应刷屏弹 toast');

    // 添加家具（异步 reconstructObject）后仍然全部合法
    const countBeforeAdd = indexCtx.items.length;
    toasts.length = 0;
    indexCtx.onAddFurniture({ currentTarget: { dataset: { model: 'chair' } } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(indexCtx.items.length, countBeforeAdd + 1, '应新增一件家具');
    assert.ok(
      toasts.some((t) => /已添加/.test(t.title)),
      '添加成功应提示'
    );
    assertAllValid(indexCtx.items, indexCtx.room, indexCtx.floorplan, '添加家具后全部合法');

    // 复制家具后同样全部合法
    const addedChair = indexCtx.items[indexCtx.items.length - 1];
    indexCtx.selectedId = addedChair.id;
    toasts.length = 0;
    indexCtx.onDuplicateSelected();
    assert.equal(indexCtx.items.length, countBeforeAdd + 2, '应复制一件家具');
    assertAllValid(indexCtx.items, indexCtx.room, indexCtx.floorplan, '复制家具后全部合法');
  } finally {
    if (prevRendererCache === undefined) delete require.cache[rendererPath];
    else require.cache[rendererPath] = prevRendererCache;
    delete require.cache[pagePath];
    if (prevPage === undefined) delete global.Page;
    else global.Page = prevPage;
    if (prevWx === undefined) delete global.wx;
    else global.wx = prevWx;
  }
});
