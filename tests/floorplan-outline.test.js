'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const outlineLib = require('../utils/floorplan-outline');
const parser = require('../utils/floorplan-parser');
const recognizer = require('../utils/floorplan-recognizer');

// 9.8 × 13.4 最大外接框，右上角 0.9 × 5.6 室外缺角（x: 8.9~9.8, y: 7.8~13.4）
const L_OUTLINE = [
  { x: 0, y: 0 },
  { x: 9.8, y: 0 },
  { x: 9.8, y: 7.8 },
  { x: 8.9, y: 7.8 },
  { x: 8.9, y: 13.4 },
  { x: 0, y: 13.4 },
];

function makeResponse(obj) {
  return {
    statusCode: 200,
    data: {
      choices: [{ message: { content: JSON.stringify(obj) } }],
    },
  };
}

test('normalizeOutline：归一化 L 形轮廓、面积与外接框', () => {
  const info = outlineLib.normalizeOutline(L_OUTLINE);
  assert.equal(info.valid, true);
  assert.equal(info.points.length, 6);
  assert.equal(info.bounds.width, 9.8);
  assert.equal(info.bounds.depth, 13.4);
  assert.ok(Math.abs(info.area - (9.8 * 13.4 - 0.9 * 5.6)) < 0.001);
  assert.ok(outlineLib.signedArea(info.points) > 0, '顶点应为逆时针');
});

test('normalizeOutline：自交多边形被判无效', () => {
  const bowtie = [
    { x: 0, y: 0 },
    { x: 4, y: 4 },
    { x: 4, y: 0 },
    { x: 0, y: 4 },
  ];
  const info = outlineLib.normalizeOutline(bowtie);
  assert.equal(info.valid, false);
  assert.ok(info.errors.some((e) => e.indexOf('SELF_INTERSECT') >= 0));
});

test('pointInPolygon / outlineToCutouts：缺角属于室外', () => {
  const pts = outlineLib.normalizeOutline(L_OUTLINE).points;
  assert.equal(outlineLib.pointInPolygon(9.2, 10.0, pts), false);
  assert.equal(outlineLib.pointInPolygon(8.5, 10.0, pts), true);
  assert.equal(outlineLib.pointInPolygon(5.0, 3.0, pts), true);
  const cutouts = outlineLib.outlineToCutouts(pts, { width: 9.8, depth: 13.4 });
  assert.equal(cutouts.length, 1);
  assert.equal(cutouts[0].x, 8.9);
  assert.equal(cutouts[0].y, 7.8);
  assert.equal(cutouts[0].width, 0.9);
  assert.equal(cutouts[0].depth, 5.6);
});

test('normalizeRawFloorplan：outline 优先派生 bounds/cutouts 并裁掉缺角内房间', () => {
  const raw = {
    bounds: { width: 9.8, depth: 13.4, height: 2.9 },
    outline: L_OUTLINE,
    rooms: [
      { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
      { id: 'top', name: '卧室', x: 0, y: 7.8, width: 8.9, depth: 5.6 },
      { id: 'wrong', name: '不应存在', x: 8.9, y: 7.8, width: 0.9, depth: 5.6 },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  assert.equal(spec.bounds.width, 9.8);
  assert.equal(spec.bounds.depth, 13.4);
  assert.equal(spec.outline.length, 6);
  assert.equal(spec.cutouts.length, 1);
  assert.equal(spec.rooms.length, 2, '整个落在缺角内的房间应被删除');
  assert.deepEqual(
    spec.rooms.map((r) => r.id),
    ['main', 'top']
  );
  const cov = parser.computeCoverage(spec);
  assert.equal(cov.gapArea, 0);
  assert.equal(cov.coverage, 1);
  assert.equal(cov.cutoutArea, 0.9 * 5.6);
  assert.ok(Math.abs(cov.totalArea - (9.8 * 13.4 - 0.9 * 5.6)) < 0.001);
});

test('fillFloorplanGaps：只补室内空隙，不往缺角填房间', () => {
  const raw = {
    bounds: { width: 9.8, depth: 13.4, height: 2.9 },
    outline: L_OUTLINE,
    rooms: [
      { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
      { id: 'top', name: '卧室', x: 0, y: 7.8, width: 8.9, depth: 5.6 },
    ],
  };
  const spec = parser.normalizeRawFloorplan(raw);
  const filled = parser.fillFloorplanGaps(spec);
  assert.equal(filled.coverage, 1);
  assert.equal(filled.gapArea, 0);
  for (const room of filled.spec.rooms) {
    assert.equal(outlineLib.pointInPolygon(room.x + room.width - 0.01, room.y + room.depth - 0.01, filled.spec.outline), true);
  }
});

test('reconcileOutline：部分侵入缺角的房间被裁切', () => {
  const raw = {
    bounds: { width: 9.8, depth: 13.4 },
    outline: L_OUTLINE,
    rooms: [
      { id: 'top', name: '卧室', x: 0, y: 7.8, width: 9.8, depth: 5.6 },
    ],
  };
  const result = parser.reconcileOutline(raw);
  assert.equal(result.clippedRooms, 1);
  assert.equal(result.spec.rooms[0].width, 8.9);
});

test('alignRoomsToBounds：同时缩放 outline 顶点与房间', () => {
  const raw = {
    bounds: { width: 9.8, depth: 13.4 },
    outline: L_OUTLINE.map((p) => ({ x: p.x * 0.9, y: p.y * 0.9 })),
    rooms: [
      { id: 'main', name: '起居室', x: 0, y: 0, width: 8.82, depth: 7.02 },
      { id: 'top', name: '卧室', x: 0, y: 7.02, width: 8.01, depth: 5.04 },
    ],
  };
  const result = parser.alignRoomsToBounds(raw, {});
  assert.equal(result.aligned, true);
  const maxX = Math.max(...result.spec.outline.map((p) => p.x));
  const maxY = Math.max(...result.spec.outline.map((p) => p.y));
  assert.ok(Math.abs(maxX - 9.8) < 0.1);
  assert.ok(Math.abs(maxY - 13.4) < 0.1);
});

test('recognizeFloorplanStaged：阶段 1 只定轮廓，阶段 2 只在轮廓内分割', async () => {
  const calls = [];
  const requestFn = (opts) => {
    const parsed = JSON.parse(opts.data);
    calls.push(parsed);
    if (calls.length === 1) {
      return makeResponse({
        confidence: 0.9,
        outline: L_OUTLINE,
        bounds: { width: 9.8, depth: 13.4, height: 2.9 },
        dimensionChain: { x: [8.9, 0.9], y: [7.8, 5.6] },
      });
    }
    return makeResponse({
      confidence: 0.85,
      rooms: [
        { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
        { id: 'top', name: '卧室', x: 0, y: 7.8, width: 8.9, depth: 5.6 },
      ],
    });
  };
  const result = await recognizer.recognizeFloorplanStaged({
    imagePath: 'data:image/jpeg;base64,AAAA',
    endpoint: 'https://example.test/v1/chat/completions',
    requestFn,
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(result.degraded, false);
  assert.equal(result.outline.length, 6);
  assert.match(calls[0].messages[0].content, /外轮廓识别助手/);
  assert.doesNotMatch(calls[0].messages[1].content[0].text, /rooms/);
  assert.match(calls[1].messages[0].content, /室内分区识别助手/);
  assert.match(calls[1].messages[1].content[0].text, /8\.90,13\.40/);
  assert.equal(result.raw.rooms.length, 2);
  assert.equal(result.raw.cutouts.length, 1);
  const spec = parser.normalizeRawFloorplan(result.raw);
  assert.equal(parser.computeCoverage(spec).gapArea, 0);
});

test('recognizeFloorplanStaged：504 超时自动换轻量图重试一次并回报进度', async () => {
  const calls = [];
  const progress = [];
  const requestFn = (opts) => {
    calls.push(opts);
    if (calls.length === 1) {
      return { statusCode: 504, data: '<html>504 Gateway Time-out</html>' };
    }
    if (calls.length === 2) {
      return makeResponse({
        confidence: 0.9,
        outline: L_OUTLINE,
        bounds: { width: 9.8, depth: 13.4, height: 2.9 },
      });
    }
    return makeResponse({
      confidence: 0.85,
      rooms: [
        { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
        { id: 'top', name: '卧室', x: 0, y: 7.8, width: 8.9, depth: 5.6 },
      ],
    });
  };
  const result = await recognizer.recognizeFloorplanStaged({
    imagePath: 'data:image/jpeg;base64,AAAA',
    lightImagePath: 'data:image/jpeg;base64,BBBB',
    endpoint: 'https://example.test/v1/chat/completions',
    timeoutMs: 120000,
    requestFn,
    onProgress: (p) => progress.push(p.message),
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].timeout <= 55000, '单次请求须低于托管网关 60s 硬限');
  assert.ok(calls[1].data.includes('BBBB'), '重试须使用轻量图');
  assert.equal(progress[0], '步骤 1/2：正在识别外墙轮廓…');
  assert.match(progress[1], /轻量图重试/);
  assert.equal(progress[2], '步骤 2/2：轮廓已定，正在分割房间…');
});

test('recognizeFloorplanStaged：用户取消后不再重试', async () => {
  const abortSignal = { aborted: false };
  const calls = [];
  const requestFn = (opts) => {
    calls.push(opts);
    abortSignal.aborted = true;
    return { statusCode: 504, data: '504 Gateway Time-out' };
  };
  const result = await recognizer.recognizeFloorplanStaged({
    imagePath: 'data:image/jpeg;base64,AAAA',
    lightImagePath: 'data:image/jpeg;base64,BBBB',
    endpoint: 'https://example.test/v1/chat/completions',
    abortSignal,
    requestFn,
  });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
  assert.match(result.error, /识别已取消/);
});

test('recognizeFloorplanStaged：两轮轮廓均超时后降级为单次精简轮廓优先识别', async () => {
  const calls = [];
  const progress = [];
  const requestFn = (opts) => {
    calls.push(opts);
    if (calls.length < 3) {
      return { statusCode: 504, data: '504 Gateway Time-out' };
    }
    return makeResponse({
      confidence: 0.7,
      outline: L_OUTLINE,
      bounds: { width: 9.8, depth: 13.4, height: 2.9 },
      rooms: [
        { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
        { id: 'top', name: '卧室', x: 0, y: 7.8, width: 8.9, depth: 5.6 },
      ],
    });
  };
  const result = await recognizer.recognizeFloorplanStaged({
    imagePath: 'data:image/jpeg;base64,AAAA',
    lightImagePath: 'data:image/jpeg;base64,BBBB',
    endpoint: 'https://example.test/v1/chat/completions',
    timeoutMs: 120000,
    requestFn,
    onProgress: (p) => progress.push(p.message),
  });
  assert.equal(result.ok, true);
  assert.equal(result.degraded, true);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].data.includes('BBBB'));
  assert.match(JSON.parse(calls[2].data).messages[0].content, /步骤1先沿粗黑外墙走一圈/);
  assert.match(progress[2], /单次精简识别/);
  assert.equal(result.outline.length, 6);
  assert.equal(result.raw.rooms.length, 2);
});

test('recognizeFloorplanAsync：提交任务后轮询结果，保留 sharecode 查询参数', async () => {
  const calls = [];
  const progress = [];
  const requestFn = (opts) => {
    calls.push(opts);
    if (opts.method === 'POST') {
      return makeResponse({ task_id: 'task-abc', status: 'pending' });
    }
    if (calls.length === 2) {
      return makeResponse({ task_id: 'task-abc', status: 'pending', elapsed_s: 3 });
    }
    return makeResponse({
      task_id: 'task-abc',
      status: 'done',
      result: {
        choices: [{
          message: {
            content: JSON.stringify({
              confidence: 0.8,
              outline: L_OUTLINE,
              bounds: { width: 9.8, depth: 13.4, height: 2.9 },
              rooms: [
                { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
                { id: 'top', name: '卧室', x: 0, y: 7.8, width: 8.9, depth: 5.6 },
              ],
            }),
          },
        }],
      },
    });
  };
  const result = await recognizer.recognizeFloorplanAsync({
    imagePath: 'data:image/jpeg;base64,AAAA',
    endpoint: 'https://example.test/v1/chat/completions?sharecode=DWX3',
    requestFn,
    onProgress: (p) => progress.push(p.message),
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'async');
  assert.equal(result.outline, undefined);
  assert.equal(result.raw.outline.length, 6);
  assert.equal(result.raw.rooms.length, 2);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://example.test/v1/tasks?sharecode=DWX3');
  assert.equal(calls[1].url, 'https://example.test/v1/tasks/task-abc?sharecode=DWX3');
  assert.equal(calls[1].method, 'GET');
  assert.match(progress[0], /已提交识别任务/);
});

test('recognizeFloorplanAsync：取消时发送 DELETE 不再继续轮询', async () => {
  const abortSignal = { aborted: false };
  const calls = [];
  const requestFn = (opts) => {
    calls.push(opts);
    if (opts.method === 'POST') {
      return makeResponse({ task_id: 'task-xyz', status: 'pending' });
    }
    if (opts.method === 'DELETE') {
      return makeResponse({ task_id: 'task-xyz', status: 'cancelled' });
    }
    abortSignal.aborted = true;
    return makeResponse({ task_id: 'task-xyz', status: 'pending' });
  };
  const result = await recognizer.recognizeFloorplanAsync({
    imagePath: 'data:image/jpeg;base64,AAAA',
    endpoint: 'https://example.test/v1/chat/completions?sharecode=DWX3',
    abortSignal,
    requestFn,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /识别已取消/);
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1);
});

test('recognizeFloorplanAsync：线上服务无异步接口时自动降级为同步两阶段', async () => {
  const calls = [];
  const requestFn = (opts) => {
    calls.push(opts);
    if (opts.url.indexOf('/v1/tasks') >= 0 && opts.method === 'POST') {
      return { statusCode: 404, data: '{"error":{"message":"Not Found"}}' };
    }
    if (calls.length === 2) {
      return makeResponse({
        confidence: 0.9,
        outline: L_OUTLINE,
        bounds: { width: 9.8, depth: 13.4, height: 2.9 },
      });
    }
    return makeResponse({
      confidence: 0.85,
      rooms: [
        { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
        { id: 'top', name: '卧室', x: 0, y: 7.8, width: 8.9, depth: 5.6 },
      ],
    });
  };
  const result = await recognizer.recognizeFloorplanAsync({
    imagePath: 'data:image/jpeg;base64,AAAA',
    endpoint: 'https://example.test/v1/chat/completions?sharecode=DWX3',
    requestFn,
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'staged-fallback');
  assert.equal(calls.length, 3);
});

test('recognizeFloorplanAsync：单次轮询超时自动重连，不中断识别', async () => {
  const calls = [];
  const progress = [];
  let gets = 0;
  const requestFn = (opts) => {
    calls.push(opts);
    if (opts.method === 'POST') {
      return makeResponse({ task_id: 'task-retry', status: 'pending' });
    }
    gets += 1;
    if (gets === 1) {
      return Promise.reject(new Error('识别请求超时（超过 25 秒）'));
    }
    if (gets === 2) {
      return makeResponse({ task_id: 'task-retry', status: 'pending' });
    }
    return makeResponse({
      task_id: 'task-retry',
      status: 'done',
      result: {
        choices: [{
          message: {
            content: JSON.stringify({
              confidence: 0.8,
              outline: L_OUTLINE,
              bounds: { width: 9.8, depth: 13.4, height: 2.9 },
              rooms: [
                { id: 'main', name: '起居室', x: 0, y: 0, width: 9.8, depth: 7.8 },
              ],
            }),
          },
        }],
      },
    });
  };
  const result = await recognizer.recognizeFloorplanAsync({
    imagePath: 'data:image/jpeg;base64,AAAA',
    endpoint: 'https://example.test/v1/chat/completions?sharecode=DWX3',
    requestFn,
    onProgress: (p) => progress.push(p.message),
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'async');
  assert.equal(gets, 3);
  assert.ok(progress.some((m) => /重连/.test(m)));
});

test('recognizeFloorplanAsync：连续轮询失败后自动停止并取消服务端任务', async () => {
  const calls = [];
  const requestFn = (opts) => {
    calls.push(opts);
    if (opts.method === 'POST') {
      return makeResponse({ task_id: 'task-fail', status: 'pending' });
    }
    if (opts.method === 'DELETE') {
      return makeResponse({ task_id: 'task-fail', status: 'cancelled' });
    }
    return Promise.reject(new Error('识别请求超时（超过 25 秒）'));
  };
  const result = await recognizer.recognizeFloorplanAsync({
    imagePath: 'data:image/jpeg;base64,AAAA',
    endpoint: 'https://example.test/v1/chat/completions?sharecode=DWX3',
    requestFn,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /识别连接中断/);
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1);
});
