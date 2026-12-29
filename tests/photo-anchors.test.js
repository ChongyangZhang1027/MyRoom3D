'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const anchors = require('../utils/photo-anchors');
const { parsePhotoRecognition, recognizePhotoItems } = require('../utils/photo-recognizer');
const { getDemoFloorplan } = require('../utils/floorplan');

test('normalizeAnchor：默认值与安全夹紧', () => {
  const a = anchors.normalizeAnchor({ x: 1.2, y: 3.4, yaw: 4 * Math.PI });
  assert.equal(a.z, 1.5);
  assert.equal(a.fovDeg, 65);
  assert.ok(Math.abs(a.yaw) < Math.PI);
  assert.equal(a.x, 1.2);
  assert.equal(a.y, 3.4);
});

test('yawFromPoints / bboxToGround / groundToImage：透视反投影往返一致', () => {
  const anchor = anchors.normalizeAnchor({ x: 1.0, y: 1.0, z: 1.5, yaw: 0, fovDeg: 65 });
  assert.equal(anchors.yawFromPoints(anchor, { x: 4.0, y: 1.0 }), 0);
  assert.equal(anchors.yawFromPoints(anchor, { x: 1.0, y: 4.0 }), Math.PI / 2);

  const world = { x: 4.2, y: 0.6 };
  const proj = anchors.groundToImage(anchor, world.x, world.y, 800, 600);
  assert.ok(proj);
  const back = anchors.bboxToGround(
    anchor,
    [proj.nx - 0.08, proj.ny - 0.25, proj.nx + 0.08, proj.ny],
    800,
    600
  );
  assert.ok(back);
  assert.ok(Math.abs(back.x - world.x) < 0.05, 'x ' + back.x + ' vs ' + world.x);
  assert.ok(Math.abs(back.y - world.y) < 0.05, 'y ' + back.y + ' vs ' + world.y);
});

test('bboxToGround：画面右侧对应世界 -Y（yaw=0 时右手方向）', () => {
  const anchor = anchors.normalizeAnchor({ x: 0, y: 3, z: 1.5, yaw: 0, fovDeg: 65 });
  const left = anchors.bboxToGround(anchor, [0.35, 0.6, 0.45, 0.8], 800, 600);
  const right = anchors.bboxToGround(anchor, [0.55, 0.6, 0.65, 0.8], 800, 600);
  assert.ok(left.y > right.y);
  assert.ok(right.x > 0);
});

test('matchModelId：中英文家具别名映射到预置目录', () => {
  assert.equal(anchors.matchModelId('双人沙发'), 'sofa');
  assert.equal(anchors.matchModelId('', 'coffee-table'), 'coffee-table');
  assert.equal(anchors.matchModelId('电视柜'), 'tv-stand');
  assert.equal(anchors.matchModelId('餐桌'), 'dining-table');
  assert.equal(anchors.matchModelId('绿植'), null);
});

test('parsePhotoRecognition：过滤无效框与未知类别，归一化 bbox 与配色', () => {
  const parsed = parsePhotoRecognition({
    items: [
      { label: '沙发', modelId: 'sofa', bbox: [0.8, 0.7, 0.2, 0.4], confidence: 0.9 },
      { label: '茶几', modelId: 'coffee-table', bbox: [0.4, 0.65, 0.6, 0.8] },
      { label: '绿植', bbox: [0.1, 0.1, 0.3, 0.3] },
      { label: '灯具', bbox: [0.01, 0.01, 0.02, 0.02] },
    ],
    palette: { floor: '#E8DFD2', wall: '#F2ECE2', accent: '#8A6A4F' },
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.items.length, 2);
  assert.deepEqual(parsed.items[0].bbox, [0.2, 0.4, 0.8, 0.7]);
  assert.equal(parsed.palette.floor, '#e8dfd2');
});

test('buildPhotoItems：按 bbox 透视落位并避让墙体与已有家具', () => {
  const fp = getDemoFloorplan();
  const anchor = anchors.normalizeAnchor({
    x: 2.0,
    y: 3.0,
    z: 1.5,
    yaw: 0,
    fovDeg: 65,
    photoWidth: 800,
    photoHeight: 600,
    items: [
      { label: '沙发', modelId: 'sofa', bbox: [0.35, 0.62, 0.62, 0.84], confidence: 0.9 },
      { label: '茶几', modelId: 'coffee-table', bbox: [0.42, 0.72, 0.56, 0.82], confidence: 0.8 },
    ],
  });
  const built = anchors.buildPhotoItems(anchor, anchor.items, [], fp.bounds, fp);
  assert.equal(built.items.length, 2);
  const ids = built.items.map(function (it) { return it.modelId; }).sort();
  assert.deepEqual(ids, ['coffee-table', 'sofa']);
  for (const it of built.items) {
    assert.equal(it.source, 'photo');
    assert.ok(it.x > 0 && it.x < fp.bounds.width);
    assert.ok(it.y > 0 && it.y < fp.bounds.depth);
    assert.ok(it.dimensions.width >= 0.7);
    assert.ok(it.dimensions.depth > 0);
    assert.ok(it.rotation % 90 === 0);
  }
});

test('applyPaletteToFloorplan / wallColorsFromPalette：主色柔和同步', () => {
  const fp = getDemoFloorplan();
  const palette = { floor: '#d9c8b4', wall: '#f3eadc', accent: '#8a6a4f' };
  const tinted = anchors.applyPaletteToFloorplan(fp, palette);
  assert.equal(tinted.rooms.length, fp.rooms.length);
  assert.notEqual(tinted.rooms[0].color, fp.rooms[0].color);
  assert.deepEqual(tinted.photoPalette, anchors.normalizePalette(palette));
  const walls = anchors.wallColorsFromPalette(palette);
  assert.match(walls.wallColor, /^#[0-9a-f]{6}$/);
  assert.match(walls.innerWallColor, /^#[0-9a-f]{6}$/);
  assert.notEqual(walls.wallColor, walls.innerWallColor);
});

test('recognizePhotoItems：复用异步任务接口并解析家具框与配色', async () => {
  const calls = [];
  const requestFn = (opts) => {
    calls.push(opts);
    if (opts.method === 'POST') {
      return { statusCode: 202, data: JSON.stringify({ task_id: 'photo-task-1', status: 'pending' }) };
    }
    return {
      statusCode: 200,
      data: JSON.stringify({
        task_id: 'photo-task-1',
        status: 'done',
        result: {
          choices: [{
            message: {
              content: JSON.stringify({
                items: [
                  { label: '沙发', modelId: 'sofa', bbox: [0.2, 0.55, 0.6, 0.85], confidence: 0.9 },
                  { label: '茶几', modelId: 'coffee-table', bbox: [0.35, 0.7, 0.52, 0.82], confidence: 0.8 },
                ],
                palette: { floor: '#d9c8b4', wall: '#f3eadc', accent: '#8a6a4f' },
              }),
            },
          }],
        },
      }),
    };
  };
  const res = await recognizePhotoItems({
    imagePath: 'data:image/jpeg;base64,AAAA',
    endpoint: 'https://example.test/v1/chat/completions?sharecode=DWX3',
    requestFn,
  });
  assert.equal(res.ok, true);
  assert.equal(res.items.length, 2);
  assert.equal(res.palette.floor, '#d9c8b4');
  assert.equal(calls[0].url, 'https://example.test/v1/tasks?sharecode=DWX3');
  const body = JSON.parse(calls[0].data);
  assert.match(body.messages[0].content, /bbox/);
  assert.match(body.messages[0].content, /palette/);
});
