'use strict';

/**
 * 平面图解析与几何自洽校验测试（Node 内置测试运行器，无额外依赖）
 * 运行方式：node --test tests/floorplan-parser.test.js
 */
// 间接加载 Node 内置模块，避免小程序编译器把本测试文件当作业务代码静态解析
const nodeBuiltin = (name) => require('node:' + name);
const assert = nodeBuiltin('assert/strict');
const { test } = nodeBuiltin('test');

const parser = require('../utils/floorplan-parser');
const sceneSpec = require('../utils/scene-spec');
const floorplan = require('../utils/floorplan');
const models = require('../utils/models');

function assertClose(actual, expected, eps) {
  const tolerance = eps === undefined ? 1e-6 : eps;
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    'expected ' + actual + ' to be within ' + tolerance + ' of ' + expected
  );
}

function makeRaw() {
  return {
    confidence: 0.9,
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 2, depth: 3 },
      { id: 'b', name: '卧室', x: 2, y: 0, width: 2, depth: 3 },
    ],
    dimensionChain: { x: [2, 2], y: [3] },
  };
}

test('floorplan-parser: normalizeRawFloorplan 2 位小数、生成墙段且可喂给摆放校验', () => {
  const raw = {
    bounds: { width: 4.004, depth: 3.0, height: 2.8 },
    rooms: [
      { id: 'a', name: 'A', x: 0.001, y: 0, width: 2.333, depth: 3 },
      { id: 'b', name: 'B', x: 2.333, y: 0, width: 1.667, depth: 3 },
    ],
    dimensionChain: { x: [2.333, 1.667], y: [3] },
  };
  const spec = parser.normalizeRawFloorplan(raw);
  assert.equal(spec.version, '1.0');
  assert.equal(spec.units, 'meter');
  assert.equal(spec.bounds.width, 4);
  assert.equal(spec.bounds.depth, 3);
  assert.equal(spec.bounds.height, 2.8);
  assert.equal(spec.rooms[0].x, 0);
  assert.equal(spec.rooms[0].width, 2.33);
  assert.equal(spec.rooms[1].x, 2.33);
  assert.equal(spec.rooms[1].width, 1.67);
  assert.deepStrictEqual(spec.dimensionChain, { x: [2.33, 1.67], y: [3] });
  assert.ok(spec.walls.length > 0);
  assert.equal(spec.sources.floorplan.status, 'validated');
  assert.equal(sceneSpec.validateSceneSpec(spec).valid, true);
  const geo = parser.validateGeometry(spec);
  assert.equal(geo.valid, true, JSON.stringify(geo.errors));
  assert.equal(geo.metrics.chainError, 0);
  assert.equal(geo.metrics.overlapCount, 0);
  assert.ok(geo.metrics.wallCount > 0);

  // 可直接喂给现有 checkFloorplanPlacement
  const fp = sceneSpec.toFloorplan(spec);
  assert.equal(fp.rooms.length, 2);
  const placement = floorplan.checkFloorplanPlacement(
    [],
    fp,
    models.getItemDimensions
  );
  assert.equal(placement.valid, true);

  // 支持 JSON 字符串 / Markdown 代码块
  const fromString = parser.normalizeRawFloorplan('```json\n' + JSON.stringify(raw) + '\n```');
  assert.equal(fromString.bounds.width, 4);
  assert.equal(fromString.rooms[0].width, 2.33);

  // 显式 walls 保留，degenerate 墙由 validateGeometry 检出
  const withWalls = parser.normalizeRawFloorplan({
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [{ id: 'a', name: 'A', x: 0, y: 0, width: 4, depth: 3 }],
    dimensionChain: { x: [4], y: [3] },
    walls: [{ x1: 0, y1: 0, x2: 0, y2: 0, exterior: true }],
  });
  assert.equal(withWalls.walls.length, 1);
  assert.equal(withWalls.sources.floorplan.status, 'needs_review');
  const wallGeo = parser.validateGeometry(withWalls);
  assert.equal(wallGeo.valid, false);
  assert.equal(wallGeo.metrics.wallCount, 1);
  assert.ok(wallGeo.errors.some((e) => /WALL_DEGENERATE/.test(e)));
});

test('floorplan-parser: validateGeometry 9.8x13.4 golden case 100% 通过', () => {
  const fp = floorplan.getDemoFloorplan();
  const spec = sceneSpec.fromFloorplan(fp);
  const base = parser.validateGeometry(spec);
  assert.equal(base.valid, true, JSON.stringify(base.errors));
  assert.deepStrictEqual(base.errors, []);
  assert.deepStrictEqual(Object.keys(base.metrics).sort(), [
    'areaError',
    'chainError',
    'overlapCount',
    'wallCount',
  ]);
  assert.equal(base.metrics.chainError, 0);
  assert.equal(base.metrics.overlapCount, 0);
  assert.equal(base.metrics.wallCount, 43);
  // 非矩形轮廓存在凹口/井道：净房间面积 110.165，外框 131.32
  assertClose(base.metrics.areaError, 21.155, 1e-3);
  assert.ok(base.warnings.some((w) => /AREA_UNDERCOVERAGE/.test(w)));
  assert.ok(base.warnings.some((w) => /MISSING_DIMENSION_CHAIN/.test(w)));

  // 挂上 demo 的两条尺寸链后闭合误差为 0
  const withChain = sceneSpec.normalizeSceneSpec(spec);
  withChain.dimensionChain = {
    x: [2.3, 0.65, 2.65, 3.3, 0.9],
    y: [5.6, 2.2, 2.25, 3.35],
  };
  const golden = parser.validateGeometry(withChain);
  assert.equal(golden.valid, true, JSON.stringify(golden.errors));
  assert.equal(golden.metrics.chainError, 0);
  assert.equal(
    golden.warnings.some((w) => /MISSING_DIMENSION_CHAIN/.test(w)),
    false
  );

  // 绝对坐标形式尺寸链（2.30→2.95→5.60→8.90→9.80）同样闭合
  const absolute = sceneSpec.normalizeSceneSpec(withChain);
  absolute.dimensionChain = {
    x: [2.3, 2.95, 5.6, 8.9, 9.8],
    y: [0, 5.6, 7.8, 10.05, 13.4],
  };
  const absoluteGeo = parser.validateGeometry(absolute);
  assert.equal(absoluteGeo.valid, true);
  assert.equal(absoluteGeo.metrics.chainError, 0);
});

test('floorplan-parser: 尺寸链不闭合、重叠、越界、面积偏差与退化墙', () => {
  // 尺寸链不闭合：2+1=3 ≠ 4 → 仅警告，不阻塞
  const badChainRaw = makeRaw();
  badChainRaw.dimensionChain = { x: [2, 1], y: [3] };
  const badChain = parser.validateGeometry(
    parser.normalizeRawFloorplan(badChainRaw)
  );
  assert.equal(badChain.valid, true);
  assertClose(badChain.metrics.chainError, 1);
  assert.deepStrictEqual(badChain.errors, []);
  assert.ok(badChain.warnings.some((w) => /CHAIN_CLOSURE/.test(w)));

  // 分区重叠：A 0~2.5 与 B 2~4 重叠 0.5×3=1.5 m² → 仅警告，允许不规则房型
  const overlapRaw = makeRaw();
  overlapRaw.rooms = [
    { id: 'a', name: 'A', x: 0, y: 0, width: 2.5, depth: 3 },
    { id: 'b', name: 'B', x: 2, y: 0, width: 2, depth: 3 },
  ];
  const overlap = parser.validateGeometry(parser.normalizeRawFloorplan(overlapRaw));
  assert.equal(overlap.valid, true);
  assert.equal(overlap.metrics.overlapCount, 1);
  assert.deepStrictEqual(overlap.errors, []);
  assert.ok(overlap.warnings.some((w) => /ROOM_OVERLAP/.test(w)));

  // 相邻共边允许
  const touching = parser.validateGeometry(parser.normalizeRawFloorplan(makeRaw()));
  assert.equal(touching.valid, true);
  assert.equal(touching.metrics.overlapCount, 0);

  // 房间越界：仅警告
  const outRaw = makeRaw();
  outRaw.rooms = [
    { id: 'a', name: 'A', x: 3, y: 0, width: 2, depth: 3 },
  ];
  outRaw.dimensionChain = { x: [2], y: [3] };
  const outOfBounds = parser.validateGeometry(parser.normalizeRawFloorplan(outRaw));
  assert.equal(outOfBounds.valid, true);
  assert.deepStrictEqual(outOfBounds.errors, []);
  assert.ok(outOfBounds.warnings.some((w) => /ROOM_OUT_OF_BOUNDS/.test(w)));
  assert.ok(outOfBounds.warnings.some((w) => /AREA_MISMATCH/.test(w)));

  // 严重面积缺失：5×5 填 10×10 外框 → 仅警告，metrics 仍准确
  const areaRaw = {
    bounds: { width: 10, depth: 10, height: 2.8 },
    rooms: [{ id: 'tiny', name: '小间', x: 0, y: 0, width: 5, depth: 5 }],
    dimensionChain: { x: [5, 5], y: [5, 5] },
  };
  const areaResult = parser.validateGeometry(parser.normalizeRawFloorplan(areaRaw));
  assert.equal(areaResult.valid, true);
  assertClose(areaResult.metrics.areaError, 75);
  assert.equal(areaResult.metrics.chainError, 0);
  assert.deepStrictEqual(areaResult.errors, []);
  assert.ok(areaResult.warnings.some((w) => /AREA_MISMATCH/.test(w)));

  // 房间宽深非法仍为结构错误
  const invalidRoomRaw = {
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [{ id: 'bad', name: '坏房间', x: 0, y: 0, width: -1, depth: 3 }],
  };
  const invalidRoom = parser.validateGeometry(
    parser.normalizeRawFloorplan(invalidRoomRaw)
  );
  assert.equal(invalidRoom.valid, false);
  assert.ok(invalidRoom.errors.some((e) => /INVALID_ROOM/.test(e)));
});

test('floorplan-parser: 保留模型返回的空房间名，仅缺失/非字符串时回退为房间 N', () => {
  const spec = parser.normalizeRawFloorplan({
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'shaft', name: '', x: 0, y: 0, width: 1, depth: 3 },
      { id: 'missing', x: 1, y: 0, width: 1, depth: 3 },
      { id: 'numeric', name: 123, x: 2, y: 0, width: 1, depth: 3 },
      { id: 'named', name: '客厅', x: 3, y: 0, width: 1, depth: 3 },
    ],
    dimensionChain: { x: [4], y: [3] },
  });
  assert.equal(spec.rooms[0].name, '');
  assert.equal(spec.rooms[1].name, '房间 2');
  assert.equal(spec.rooms[2].name, '房间 3');
  assert.equal(spec.rooms[3].name, '客厅');
  // 经过 SceneSpec 归一化后空名称仍保留
  assert.equal(sceneSpec.normalizeSceneSpec(spec).rooms[0].name, '');
});

test('floorplan-parser: crossCheckResults 一致时无 diff，分歧项降级置信度', () => {
  const baseRaw = makeRaw();
  const same = parser.crossCheckResults(baseRaw, makeRaw());
  assert.equal(same.agree, true);
  assert.equal(same.diffCount, 0);
  assert.deepStrictEqual(same.diffs, []);
  assert.equal(same.downgrades.length, 0);
  assert.equal(same.confidence, 0.9);
  assert.equal(same.matchRate, 1);
  assert.deepStrictEqual(same.fieldConfidence, {});

  // 尺寸/位置分歧：bound width 4 -> 4.2，B.x 2 -> 2.2，尺寸链 x 2+2 -> 2.2+2
  const secondaryRaw = makeRaw();
  secondaryRaw.confidence = 0.7;
  secondaryRaw.bounds.width = 4.2;
  secondaryRaw.rooms[1].x = 2.2;
  secondaryRaw.dimensionChain.x = [2.2, 2];
  const diff = parser.crossCheckResults(baseRaw, secondaryRaw);
  assert.equal(diff.agree, false);
  assert.ok(diff.diffCount >= 2);
  assert.equal(diff.diffs.length, diff.diffCount);
  assert.deepStrictEqual(diff.disagreements, diff.diffs);
  assert.equal(diff.downgrades.length, diff.diffCount);
  assert.equal(diff.confidenceDowngrades.length, diff.diffCount);

  const boundsDiff = diff.diffs.find((d) => d.field === 'bounds.width');
  assert.ok(boundsDiff);
  assert.equal(boundsDiff.primary, 4);
  assert.equal(boundsDiff.secondary, 4.2);
  assertClose(boundsDiff.delta, 0.2);
  assert.equal(boundsDiff.category, 'bounds');

  const roomDiff = diff.diffs.find((d) => d.field === 'rooms.b.x');
  assert.ok(roomDiff, JSON.stringify(diff.diffs));
  assert.equal(roomDiff.primary, 2);
  assert.equal(roomDiff.secondary, 2.2);
  assertClose(roomDiff.delta, 0.2);
  assert.equal(roomDiff.category, 'rooms');

  assert.equal(diff.primaryConfidence, 0.9);
  assert.equal(diff.secondaryConfidence, 0.7);
  assert.ok(diff.confidence < 0.8);
  assert.ok(diff.fieldConfidence['bounds.width'] < 0.8);
  for (let i = 0; i < diff.downgrades.length; i++) {
    const item = diff.downgrades[i];
    assert.ok(item.to >= 0.05 && item.to <= 1);
    assert.ok(item.to < item.from);
    assert.equal(typeof item.reason, 'string');
  }

  // 缺房间：主模型有 b，第二模型没有
  const missingRoomRaw = makeRaw();
  missingRoomRaw.confidence = 0.7;
  missingRoomRaw.rooms = [missingRoomRaw.rooms[0]];
  missingRoomRaw.dimensionChain = { x: [2], y: [3] };
  const missing = parser.crossCheckResults(baseRaw, missingRoomRaw);
  assert.equal(missing.agree, false);
  const missingDiff = missing.diffs.find((d) => d.field === 'rooms.b');
  assert.ok(missingDiff);
  assert.equal(missingDiff.secondary, null);
  assert.equal(missingDiff.severity, 'high');
  assert.ok(missing.matchRate < 1);
  assert.ok(missing.downgrades.some((d) => d.field === 'rooms.b'));

  // 字符串 JSON 输入也可校验
  assert.equal(
    parser.crossCheckResults(JSON.stringify(baseRaw), makeRaw()).agree,
    true
  );
});

test('floorplan-parser: 非法输入不抛错并返回可判定的无效结果', () => {
  const nullSpec = parser.normalizeRawFloorplan(null);
  assert.equal(typeof nullSpec, 'object');
  assert.equal(nullSpec.version, '1.0');
  assert.deepStrictEqual(nullSpec.rooms, []);
  assert.equal(nullSpec.sources.floorplan.status, 'needs_review');
  assert.equal(parser.validateGeometry(nullSpec).valid, false);
  assert.equal(parser.validateGeometry(null).valid, false);
  assert.equal(parser.validateGeometry('not-a-spec').valid, false);

  const badJsonSpec = parser.normalizeRawFloorplan('{bad json');
  assert.equal(badJsonSpec.sources.floorplan.status, 'needs_review');
  assert.equal(parser.validateGeometry(badJsonSpec).valid, false);

  const empty = parser.validateGeometry(parser.normalizeRawFloorplan({}));
  assert.equal(empty.valid, false);
  assert.ok(empty.errors.some((e) => /NO_ROOMS/.test(e)));
  assert.ok(empty.errors.some((e) => /INVALID_BOUNDS/.test(e)));
  assert.equal(typeof empty.metrics.chainError, 'number');
  assert.equal(typeof empty.metrics.areaError, 'number');
  assert.equal(typeof empty.metrics.overlapCount, 'number');
  assert.equal(typeof empty.metrics.wallCount, 'number');

  const nullCheck = parser.crossCheckResults(null, makeRaw());
  assert.equal(nullCheck.agree, false);
  assert.ok(nullCheck.diffCount > 0);
  assert.ok(nullCheck.confidence <= 0.8);
});

test('floorplan-parser: computeCoverage 与 fillFloorplanGaps 铺满外框且不修改输入', () => {
  const raw = {
    confidence: 0.7,
    bounds: { width: 6, depth: 4, height: 2.9 },
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 3, depth: 2 },
      { id: 'b', name: '卧室', x: 3, y: 2, width: 3, depth: 2 },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  const before = parser.computeCoverage(spec);
  assert.ok(before.gapArea > 10, '稀疏分区应检出明显空隙');
  assert.ok(before.gapBoxes.length > 0);
  assert.ok(before.coverage < 0.6);
  const snapshot = JSON.stringify(spec.rooms);

  const filled = parser.fillFloorplanGaps(spec);
  assert.equal(JSON.stringify(spec.rooms), snapshot, '输入 spec 不得被修改');
  assert.ok(filled.filledCount + filled.addedRooms > 0);
  assert.ok(filled.coverage >= 0.99, '填补后覆盖率应接近 100%');
  assert.ok(filled.gapArea <= 0.05);
  assert.equal(parser.computeCoverage(filled.spec).gapArea, filled.gapArea);
});

test('floorplan-parser: fillFloorplanGaps 合并未命名极小零碎分区', () => {
  const raw = {
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: '起居室', x: 0, y: 0, width: 3.9, depth: 3 },
      { id: 'tiny', name: '', x: 3.9, y: 0, width: 0.1, depth: 0.2 },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  const filled = parser.fillFloorplanGaps(spec);
  assert.equal(filled.mergedCount, 1);
  assert.equal(filled.spec.rooms.length, 1);
  assert.equal(filled.spec.rooms[0].name, '起居室');
  assert.ok(filled.coverage >= 0.99);
});

test('floorplan-parser: normalizeRawFloorplan 支持 fillGaps 选项且已铺满户型幂等', () => {
  const gapped = parser.normalizeRawFloorplan(
    {
      bounds: { width: 4, depth: 3, height: 2.8 },
      rooms: [
        { id: 'a', name: '客厅', x: 0, y: 0, width: 2, depth: 1.5 },
        { id: 'b', name: '卧室', x: 2, y: 1.5, width: 2, depth: 1.5 },
      ],
    },
    { fillGaps: true }
  );
  assert.ok(parser.computeCoverage(gapped).coverage >= 0.99);

  const full = parser.normalizeRawFloorplan(makeRaw());
  assert.equal(parser.computeCoverage(full).gapArea, 0);
  const filledFull = parser.fillFloorplanGaps(full);
  assert.equal(filledFull.filledCount, 0);
  assert.equal(filledFull.mergedCount, 0);
  assert.deepStrictEqual(filledFull.spec.rooms, full.rooms);
});

test('floorplan-parser: alignRoomsToBounds 对齐整体缩小的房间群并提升覆盖率', () => {
  const raw = {
    confidence: 0.8,
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 1.8, depth: 2.7, color: '#e6f0fa' },
      { id: 'b', name: '卧室', x: 1.8, y: 0, width: 1.8, depth: 2.7, color: '#f6e7d7' },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  const snapshot = JSON.stringify(spec);
  const before = parser.computeCoverage(spec);
  assert.ok(before.coverage < 0.85, '缩小后的房间群覆盖率应明显不足');

  const result = parser.alignRoomsToBounds(spec, {});
  assert.equal(result.aligned, true);
  assertClose(result.scaleX, 4 / 3.6, 1e-3);
  assertClose(result.scaleY, 3 / 2.7, 1e-3);
  assert.equal(JSON.stringify(spec), snapshot, 'alignRoomsToBounds 不得修改输入 spec');
  assert.equal(result.spec.rooms.length, 2);
  assert.equal(result.spec.rooms[0].name, '客厅');
  assert.equal(result.spec.rooms[0].color, '#e6f0fa');
  assert.equal(result.spec.rooms[1].id, 'b');
  assert.equal(result.spec.bounds.width, 4);
  assert.equal(result.spec.bounds.depth, 3);
  assert.ok(result.spec.walls.length > 0);

  const after = parser.computeCoverage(result.spec);
  assert.ok(after.coverage > before.coverage, '对齐后覆盖率应提升');
  assert.ok(after.coverage >= 0.99, '对齐后应铺满外框');

  // 已对齐后再次调用应幂等
  const again = parser.alignRoomsToBounds(result.spec, {});
  assert.equal(again.aligned, false);
  assert.deepStrictEqual(again.spec.rooms, result.spec.rooms);
});

test('floorplan-parser: alignRoomsToBounds 不拉伸比例失真布局且不修改输入', () => {
  const raw = {
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 1.8, depth: 2.25 },
      { id: 'b', name: '卧室', x: 1.8, y: 0, width: 1.8, depth: 2.25 },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  const snapshot = JSON.stringify(spec);
  // ratioX = 4/3.6 ≈ 1.111，ratioY = 3/2.25 ≈ 1.333，差值 > 0.15
  const result = parser.alignRoomsToBounds(spec, {});
  assert.equal(result.aligned, false);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
  assert.equal(JSON.stringify(spec), snapshot, '不得修改输入 spec');
  assert.equal(result.spec, spec);
  assert.equal(result.scaleX, 1);
  assert.equal(result.scaleY, 1);
});

test('floorplan-parser: normalizeRawFloorplan alignBounds+fillGaps 铺满且 golden makeRaw 不变', () => {
  const shrunkRaw = {
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 1.8, depth: 2.7 },
      { id: 'b', name: '卧室', x: 1.8, y: 0, width: 1.8, depth: 2.7 },
    ],
  };
  // 默认两个选项均为 false
  const defaultSpec = parser.normalizeRawFloorplan(shrunkRaw);
  assert.ok(parser.computeCoverage(defaultSpec).coverage < 0.99);
  const combined = parser.normalizeRawFloorplan(shrunkRaw, {
    alignBounds: true,
    fillGaps: true,
  });
  assert.ok(parser.computeCoverage(combined).coverage >= 0.99);

  // golden makeRaw() 行为不变
  const golden = parser.normalizeRawFloorplan(makeRaw());
  assert.deepStrictEqual(golden.rooms, [
    { id: 'a', name: '客厅', x: 0, y: 0, width: 2, depth: 3, color: '#e6f0fa' },
    { id: 'b', name: '卧室', x: 2, y: 0, width: 2, depth: 3, color: '#f6e7d7' },
  ]);
  assert.equal(golden.bounds.width, 4);
  assert.equal(golden.bounds.depth, 3);
  assert.equal(golden.bounds.height, 2.8);
  assert.equal(parser.computeCoverage(golden).gapArea, 0);
  assert.equal(parser.validateGeometry(golden).valid, true);
});

test('floorplan-parser: 室外缺角 cutouts 不被铺满、不计入室内空隙', () => {
  // 9.8×13.4 外接框，右上角缺 2.3×5.6 = 12.88 ㎡
  const raw = {
    bounds: { width: 9.8, depth: 13.4, height: 2.9 },
    cutouts: [{ x: 7.5, y: 7.8, width: 2.3, depth: 5.6 }],
    rooms: [
      { id: 'a', name: '活动室', x: 0, y: 0, width: 2.9, depth: 5.6 },
      { id: 'b', name: '起居室', x: 2.9, y: 0, width: 3.7, depth: 5.6 },
      { id: 'c', name: '卧室', x: 6.6, y: 0, width: 3.2, depth: 5.6 },
      { id: 'd', name: '餐厅', x: 2.9, y: 5.6, width: 4.6, depth: 2.2 },
      { id: 'e', name: '卫生间', x: 6.0, y: 5.6, width: 1.5, depth: 2.2 },
      { id: 'f', name: '厨房', x: 0.65, y: 10.05, width: 2.65, depth: 3.35 },
      { id: 'g', name: '卧室', x: 3.3, y: 10.05, width: 4.2, depth: 3.35 },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  const cov = parser.computeCoverage(spec);
  assert.equal(cov.envelopeArea, 131.32);
  assert.equal(cov.cutoutArea, 12.88);
  assert.equal(cov.totalArea, 118.44);
  assert.ok(cov.coverage > 0.7, '室内已覆盖主要区域');

  const filled = parser.fillFloorplanGaps(spec);
  const cutout = filled.spec.cutouts[0];
  assert.ok(cutout, '缺角必须保留');
  assert.equal(cutout.width, 2.3);
  assert.equal(cutout.depth, 5.6);
  const overlapping = filled.spec.rooms.filter(function (r) {
    const ox = Math.min(r.x + r.width, cutout.x + cutout.width) - Math.max(r.x, cutout.x);
    const oy = Math.min(r.y + r.depth, cutout.y + cutout.depth) - Math.max(r.y, cutout.y);
    return ox > 0.05 && oy > 0.05;
  });
  assert.equal(overlapping.length, 0, '铺满绝不能把房间填进室外缺角');
});

test('floorplan-parser: 识别误把缺角填成房间时自动裁掉，并按室内面积校验', () => {
  const raw = {
    bounds: { width: 9.8, depth: 13.4, height: 2.9 },
    cutouts: [{ x: 7.5, y: 7.8, width: 2.3, depth: 5.6 }],
    rooms: [
      { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
      { id: 'wrong', name: '卧室', x: 7.5, y: 7.8, width: 2.3, depth: 5.6 },
      { id: 'mid', name: '餐厅', x: 0, y: 7.8, width: 7.5, depth: 2.25 },
      { id: 'top', name: '厨房', x: 0, y: 10.05, width: 7.5, depth: 3.35 },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  assert.equal(spec.rooms.length, 3, '整个落在缺角内的房间应被删除');
  assert.equal(spec.rooms[0].id, 'main');
  assert.equal(spec.rooms[2].id, 'top');
  const geo = parser.validateGeometry(spec);
  assert.equal(geo.valid, true);
  assert.equal(
    geo.warnings.some(function (w) { return w.indexOf('AREA_MISMATCH') === 0; }),
    false,
    '室内面积基准下不应误报面积超限'
  );
  const cov = parser.computeCoverage(spec);
  assert.equal(cov.cutoutArea, 12.88);
  assert.equal(cov.gapArea, 0);
});

test('floorplan-parser: alignRoomsToBounds 同时缩放 rooms 与 cutouts，保留缺角', () => {
  const raw = {
    bounds: { width: 9.8, depth: 13.4, height: 2.9 },
    cutouts: [{ x: 6.0, y: 6.24, width: 1.84, depth: 4.48 }],
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 6.0, depth: 6.24 },
      { id: 'b', name: '厨房', x: 0.52, y: 8.04, width: 5.48, depth: 2.68 },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  const result = parser.alignRoomsToBounds(spec, {});
  assert.equal(result.aligned, true);
  assert.equal(result.spec.cutouts.length, 1);
  assert.ok(Math.abs(result.spec.cutouts[0].x - 7.5) < 0.05);
  assert.ok(Math.abs(result.spec.cutouts[0].width - 2.3) < 0.05);
  assert.ok(Math.abs(result.spec.cutouts[0].y - 7.8) < 0.05);
  assert.ok(Math.abs(result.spec.cutouts[0].depth - 5.6) < 0.05);
  assert.equal(parser.computeCoverage(result.spec).cutoutArea, 12.88);
});
