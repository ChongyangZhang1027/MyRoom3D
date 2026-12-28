'use strict';

/**
 * SceneSpec 契约与双向转换测试（Node 内置测试运行器，无额外依赖）
 * 运行方式：node --test tests/scene-spec.test.js
 */
// 间接加载 Node 内置模块，避免小程序编译器把本测试文件当作业务代码静态解析
const nodeBuiltin = (name) => require('node:' + name);
const assert = nodeBuiltin('assert/strict');
const { test } = nodeBuiltin('test');

const sceneSpec = require('../utils/scene-spec');
const floorplan = require('../utils/floorplan');
const models = require('../utils/models');

test('scene-spec: 契约字段、校验与稳定序列化', () => {
  const empty = sceneSpec.createSceneSpec();
  assert.equal(empty.version, '1.0');
  assert.equal(empty.units, 'meter');
  assert.deepStrictEqual(empty.coordinate, {
    origin: 'floorplan(0,0)',
    x: 'width→right',
    y: 'depth→up',
    z: 'height',
  });
  assert.deepStrictEqual(Object.keys(empty.sources).sort(), [
    'floorplan',
    'furniture',
    'photo',
    'roomVisual',
  ]);
  assert.ok(Array.isArray(empty.rooms));
  assert.ok(Array.isArray(empty.walls));
  assert.ok(Array.isArray(empty.furniture));
  assert.ok(Array.isArray(empty.textures));
  assert.ok(Array.isArray(empty.provenance));
  assert.equal(empty.lighting.keyDirection.length, 3);

  // 空模板缺少几何，应判为无效
  assert.equal(sceneSpec.validateSceneSpec(empty).valid, false);
  assert.equal(sceneSpec.validateSceneSpec(null).valid, false);

  const fp = floorplan.getDemoFloorplan();
  const spec = sceneSpec.fromFloorplan(fp);
  const validated = sceneSpec.validateSceneSpec(spec);
  assert.equal(validated.valid, true, JSON.stringify(validated.errors));
  assert.deepStrictEqual(validated.errors, []);
  assert.equal(validated.warnings.length, 0);

  const serialized = sceneSpec.serializeSceneSpec(spec);
  assert.equal(typeof serialized, 'string');
  assert.deepStrictEqual(
    JSON.parse(serialized),
    sceneSpec.normalizeSceneSpec(spec)
  );
  // 稳定序列化：字段顺序不同但内容一致时输出相同
  const a = { bounds: { height: 2.9, depth: 3, width: 4 }, rooms: [] };
  const b = { rooms: [], bounds: { width: 4, depth: 3, height: 2.9 } };
  assert.equal(
    sceneSpec.stableStringify(a),
    sceneSpec.stableStringify(b)
  );

  // 非法契约字段
  const badUnits = sceneSpec.normalizeSceneSpec(spec);
  badUnits.units = 'cm';
  assert.equal(sceneSpec.validateSceneSpec(badUnits).valid, false);
  const badCoord = sceneSpec.normalizeSceneSpec(spec);
  badCoord.coordinate.x = 'left';
  assert.equal(sceneSpec.validateSceneSpec(badCoord).valid, false);
  const badBounds = sceneSpec.normalizeSceneSpec(spec);
  badBounds.bounds.width = -1;
  assert.equal(sceneSpec.validateSceneSpec(badBounds).valid, false);
  const badVersion = sceneSpec.normalizeSceneSpec(spec);
  badVersion.version = '2.0';
  assert.equal(sceneSpec.validateSceneSpec(badVersion).valid, false);

  // 归一化不修改入参
  const raw = {
    version: '0',
    units: 'cm',
    bounds: { width: '4.2', depth: 3.649, height: 2.8 },
    rooms: [{ id: 'r1', name: '房间', x: '0', y: 0, width: 4.2, depth: 3.649 }],
  };
  const snapshot = JSON.stringify(raw);
  const normalized = sceneSpec.normalizeSceneSpec(raw);
  assert.equal(JSON.stringify(raw), snapshot);
  assert.equal(normalized.version, '1.0');
  assert.equal(normalized.units, 'meter');
  assert.equal(normalized.bounds.depth, 3.65);
  assert.equal(normalized.rooms[0].depth, 3.65);
});

test('scene-spec: golden 9.8x13.4 户型 fromFloorplan/toFloorplan 精确往返', () => {
  const fp = floorplan.getDemoFloorplan();
  const spec = sceneSpec.fromFloorplan(fp);

  assert.deepStrictEqual(spec.bounds, { width: 9.8, depth: 13.4, height: 2.9 });
  assert.equal(spec.rooms.length, 12);
  assert.equal(spec.walls.length, 43);
  assert.equal(spec.sources.floorplan.status, 'validated');
  assert.ok(spec.sources.floorplan.confidence > 0);
  assert.equal(typeof spec.sources.floorplan.parsedAt, 'string');
  assert.equal(spec.sources.floorplan.assetId, fp.id);
  assert.ok(spec.provenance.length >= 1);
  assert.equal(spec.provenance[0].step, 'fromFloorplan');
  assert.ok(/^[0-9a-f]{8}$/.test(spec.provenance[0].inputHash));
  assert.ok(/^[0-9a-f]{8}$/.test(spec.provenance[0].outputHash));
  assert.equal(spec.furniture.length, fp.demoItems.length);
  assert.equal(spec.furniture[0].mesh.uri, fp.demoItems[0].meshSource);

  const back = sceneSpec.toFloorplan(spec);
  assert.equal(back.id, fp.id);
  assert.equal(back.name, fp.name);
  assert.equal(back.sourceNote, fp.sourceNote);
  assert.deepStrictEqual(back.bounds, fp.bounds);
  assert.deepStrictEqual(back.rooms, fp.rooms);
  assert.deepStrictEqual(back.walls, floorplan.buildWallSegments(fp));
  assert.deepStrictEqual(back.demoItems, fp.demoItems);

  // 转换结果可直接喂给现有 floorplan 摆放校验
  const placement = floorplan.checkFloorplanPlacement(
    fp.demoItems,
    back,
    models.getItemDimensions
  );
  assert.equal(placement.valid, true, JSON.stringify(placement.issues));

  // 非空门窗洞口应保留
  const withOpening = floorplan.getDemoFloorplan();
  const specOpening = sceneSpec.fromFloorplan(withOpening);
  specOpening.walls[0].openings = [
    { type: 'door', offset: 0.5, width: 0.9, height: 2.1 },
  ];
  const backOpening = sceneSpec.toFloorplan(specOpening);
  assert.deepStrictEqual(backOpening.walls[0].openings, [
    { type: 'door', offset: 0.5, width: 0.9, height: 2.1 },
  ]);

  assert.throws(() => sceneSpec.fromFloorplan(null), /bounds/);
  assert.throws(() => sceneSpec.fromFloorplan({ rooms: [] }), /bounds/);
});

test('scene-spec: mergeSource 几何保护、置信度与 provenance 记录', () => {
  const fp = floorplan.getDemoFloorplan();
  const spec = sceneSpec.fromFloorplan(fp);
  const geometrySnapshot = JSON.stringify({
    bounds: spec.bounds,
    rooms: spec.rooms,
    walls: spec.walls,
  });
  const sourceProvenanceCount = spec.provenance.length;
  const patchRooms = [
    { id: 'hacked', name: '被覆盖', x: 0, y: 0, width: 1, depth: 1 },
  ];

  // 低置信度视觉来源不能覆盖已验证几何
  const low = sceneSpec.mergeSource(spec, 'photo', {
    confidence: 0.4,
    rooms: patchRooms,
    bounds: { width: 1, depth: 1 },
  });
  assert.equal(
    JSON.stringify({ bounds: low.bounds, rooms: low.rooms, walls: low.walls }),
    geometrySnapshot
  );
  assert.equal(low.sources.photo.confidence, 0.4);
  assert.equal(low.provenance.length, sourceProvenanceCount + 1);
  assert.deepStrictEqual(low.provenance[low.provenance.length - 1].rejectedFields, [
    'bounds',
    'rooms',
  ]);
  assert.equal(low.provenance[low.provenance.length - 1].applied, false);

  // 高置信度但未 force，仍不能覆盖
  const noForce = sceneSpec.mergeSource(spec, 'photo', {
    confidence: 0.99,
    rooms: patchRooms,
  });
  assert.equal(noForce.rooms.length, 12);
  assert.equal(noForce.rooms[0].id, 'activity');
  assert.deepStrictEqual(
    noForce.provenance[noForce.provenance.length - 1].rejectedFields,
    ['rooms']
  );

  // force=true 但置信度不高于现有 floorplan（0.95），仍拒绝
  const lowForce = sceneSpec.mergeSource(
    spec,
    'photo',
    { confidence: 0.5, bounds: { width: 1, depth: 1 } },
    { force: true }
  );
  assert.equal(lowForce.bounds.width, 9.8);

  // force=true 且 confidence 显式更高才允许覆盖
  const forced = sceneSpec.mergeSource(
    spec,
    'photo',
    {
      confidence: 0.99,
      bounds: { width: 4, depth: 3 },
      rooms: [{ id: 'single', name: '单间', x: 0, y: 0, width: 4, depth: 3 }],
    },
    { force: true, timestamp: '2026-01-01T00:00:00.000Z' }
  );
  assert.equal(forced.bounds.width, 4);
  assert.equal(forced.bounds.depth, 3);
  assert.equal(forced.rooms.length, 1);
  assert.equal(forced.rooms[0].id, 'single');
  assert.equal(forced.sources.photo.confidence, 0.99);
  assert.ok(
    forced.provenance[forced.provenance.length - 1].acceptedFields.indexOf('rooms') >= 0
  );
  assert.equal(
    forced.provenance[forced.provenance.length - 1].timestamp,
    '2026-01-01T00:00:00.000Z'
  );

  // 非几何内容（照片识别家具）可直接合并并携带 source/confidence
  const withFurniture = sceneSpec.mergeSource(spec, 'photo', {
    confidence: 0.7,
    furniture: [
      {
        id: 'photo-chair-1',
        modelId: 'chair',
        name: '照片识别椅子',
        x: 1,
        y: 1,
        rotation: 0,
        dimensions: { width: 0.5, depth: 0.5, height: 0.8 },
      },
    ],
  });
  assert.equal(withFurniture.furniture.length, spec.furniture.length + 1);
  const added = withFurniture.furniture[withFurniture.furniture.length - 1];
  assert.equal(added.id, 'photo-chair-1');
  assert.equal(added.source, 'photo');
  assert.equal(added.appearance.confidence, 0.7);
  assert.equal(
    JSON.stringify({
      bounds: withFurniture.bounds,
      rooms: withFurniture.rooms,
      walls: withFurniture.walls,
    }),
    geometrySnapshot
  );

  // 不修改入参；非法来源抛错
  assert.equal(spec.furniture.length, fp.demoItems.length);
  assert.equal(spec.provenance.length, sourceProvenanceCount);
  assert.equal(
    JSON.stringify({ bounds: spec.bounds, rooms: spec.rooms, walls: spec.walls }),
    geometrySnapshot
  );
  assert.throws(
    () => sceneSpec.mergeSource(spec, 'unknown-source', {}),
    /未知 SceneSpec 来源/
  );

  // 新鲜（未验证锁定）的 SceneSpec 允许直接写入几何
  const fresh = sceneSpec.createSceneSpec();
  const filled = sceneSpec.mergeSource(fresh, 'floorplan', {
    confidence: 0.8,
    bounds: { width: 3, depth: 2, height: 2.8 },
    rooms: [{ id: 'r1', name: '房间', x: 0, y: 0, width: 3, depth: 2 }],
  });
  assert.equal(filled.bounds.width, 3);
  assert.equal(filled.rooms.length, 1);
  assert.equal(filled.sources.floorplan.status, 'merged');
});

test('scene-spec: provenance 哈希确定性与 lighting/textures 合并', () => {
  assert.equal(
    sceneSpec.hashString(sceneSpec.stableStringify({ a: 1, b: 2 })),
    sceneSpec.hashString(sceneSpec.stableStringify({ b: 2, a: 1 }))
  );
  assert.notEqual(
    sceneSpec.hashString(sceneSpec.stableStringify({ a: 1, b: 2 })),
    sceneSpec.hashString(sceneSpec.stableStringify({ a: 1, b: 3 }))
  );
  assert.equal(sceneSpec.hashString(''), '811c9dc5');

  const fp = floorplan.getDemoFloorplan();
  const spec = sceneSpec.fromFloorplan(fp);
  const withLight = sceneSpec.mergeSource(spec, 'photo', {
    confidence: 0.8,
    lighting: {
      keyDirection: [0.1, 0.2, -1],
      colorTemp: 4200,
      ambient: 0.4,
    },
    textures: [
      {
        surface: 'floor',
        targetId: 'living',
        uri: 'wxfile://floor.jpg',
        uvMapping: { repeat: [2, 2] },
      },
    ],
  });
  assert.deepStrictEqual(withLight.lighting.keyDirection, [0.1, 0.2, -1]);
  assert.equal(withLight.lighting.colorTemp, 4200);
  assert.equal(withLight.lighting.confidence, 0.8);
  assert.equal(withLight.textures.length, 1);
  assert.equal(withLight.textures[0].confidence, 0.8);
  assert.equal(withLight.textures[0].uri, 'wxfile://floor.jpg');
});
