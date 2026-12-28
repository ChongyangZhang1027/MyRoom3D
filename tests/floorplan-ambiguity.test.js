'use strict';

/**
 * Phase 1 P1-4 / P1-5 测试：歧义检测、人工修正、VLM 识别接线与版本持久化
 * 运行方式：node --test tests/floorplan-ambiguity.test.js
 */
// 间接加载 Node 内置模块，避免小程序编译器把测试文件当作业务代码静态解析
const nodeBuiltin = (name) => require('node:' + name);
const assert = nodeBuiltin('assert/strict');
const { test } = nodeBuiltin('test');

const parser = require('../utils/floorplan-parser');
const sceneSpec = require('../utils/scene-spec');
const floorplan = require('../utils/floorplan');
const ambiguity = require('../utils/floorplan-ambiguity');
const recognizer = require('../utils/floorplan-recognizer');
const planStore = require('../utils/plan-store');

function makeTwoRoomRaw() {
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

function makeGoldenRaw() {
  const demo = floorplan.getDemoFloorplan();
  return {
    confidence: 0.95,
    bounds: {
      width: demo.bounds.width,
      depth: demo.bounds.depth,
      height: demo.bounds.height,
    },
    rooms: demo.rooms.map((room) => ({
      id: room.id,
      name: room.name,
      x: room.x,
      y: room.y,
      width: room.width,
      depth: room.depth,
      color: room.color,
    })),
    dimensionChain: {
      x: [2.3, 0.65, 2.65, 3.3, 0.9],
      y: [5.6, 2.2, 2.25, 3.35],
    },
  };
}

test('floorplan-ambiguity: detectMirror 识别水平/垂直镜像，正常结果不误报', () => {
  const primary = makeTwoRoomRaw();

  const horizontalRaw = JSON.parse(JSON.stringify(primary));
  horizontalRaw.rooms[0].x = 2;
  horizontalRaw.rooms[1].x = 0;
  const horizontal = ambiguity.detectMirror(primary, horizontalRaw);
  assert.equal(horizontal.mirror, 'horizontal');
  assert.ok(horizontal.confidence > 0.9 && horizontal.confidence <= 1);

  const verticalRaw = {
    confidence: 0.9,
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 4, depth: 1 },
      { id: 'b', name: '卧室', x: 0, y: 1, width: 4, depth: 2 },
    ],
    dimensionChain: { x: [4], y: [1, 2] },
  };
  const verticalMirrored = JSON.parse(JSON.stringify(verticalRaw));
  verticalMirrored.rooms[0].y = 2;
  verticalMirrored.rooms[1].y = 0;
  const vertical = ambiguity.detectMirror(verticalRaw, verticalMirrored);
  assert.equal(vertical.mirror, 'vertical');
  assert.ok(vertical.confidence > 0.9 && vertical.confidence <= 1);

  const identical = ambiguity.detectMirror(primary, primary);
  assert.equal(identical.mirror, null);
  assert.equal(identical.confidence, 0);

  const unrelated = JSON.parse(JSON.stringify(primary));
  unrelated.bounds.width = 5;
  const none = ambiguity.detectMirror(primary, unrelated);
  assert.equal(none.mirror, null);
  assert.equal(none.confidence, 0);
});

test('floorplan-ambiguity: buildAmbiguityReport 覆盖几何错误与 golden case', () => {
  // NO_CHAIN
  const noChainRaw = makeTwoRoomRaw();
  delete noChainRaw.dimensionChain;
  const noChainSpec = parser.normalizeRawFloorplan(noChainRaw);
  const noChainReport = ambiguity.buildAmbiguityReport(
    noChainSpec,
    parser.validateGeometry(noChainSpec),
    null
  );
  const noChainIssue = noChainReport.issues.find((item) => item.code === 'NO_CHAIN');
  assert.ok(noChainIssue);
  assert.equal(noChainIssue.severity, 'warning');
  assert.match(noChainIssue.message, /尺寸链/);

  // CHAIN_MISMATCH
  const badChainRaw = makeTwoRoomRaw();
  badChainRaw.dimensionChain = { x: [2, 1], y: [3] };
  const badChainSpec = parser.normalizeRawFloorplan(badChainRaw);
  const badChainReport = ambiguity.buildAmbiguityReport(
    badChainSpec,
    parser.validateGeometry(badChainSpec),
    null
  );
  const chainIssue = badChainReport.issues.find(
    (item) => item.code === 'CHAIN_MISMATCH'
  );
  assert.ok(chainIssue);
  assert.equal(chainIssue.severity, 'warning');
  assert.equal(badChainReport.readyToLoad, true);
  assert.equal(badChainReport.stats.errors, 0);
  assert.ok(badChainReport.stats.warnings >= 1);

  // AREA_GAP（严重缺口）→ 仅警告，不拦截
  const areaRaw = {
    confidence: 0.9,
    bounds: { width: 10, depth: 10, height: 2.8 },
    rooms: [{ id: 'tiny', name: '小间', x: 0, y: 0, width: 5, depth: 5 }],
    dimensionChain: { x: [5, 5], y: [5, 5] },
  };
  const areaSpec = parser.normalizeRawFloorplan(areaRaw);
  const areaReport = ambiguity.buildAmbiguityReport(
    areaSpec,
    parser.validateGeometry(areaSpec),
    null
  );
  const areaIssue = areaReport.issues.find((item) => item.code === 'AREA_GAP');
  assert.ok(areaIssue);
  assert.equal(areaIssue.severity, 'warning');
  assert.equal(areaReport.readyToLoad, true);
  assert.equal(areaReport.stats.errors, 0);

  // ROOM_OVERLAP → 仅警告，不拦截
  const overlapRaw = makeTwoRoomRaw();
  overlapRaw.rooms = [
    { id: 'a', name: 'A', x: 0, y: 0, width: 2.5, depth: 3 },
    { id: 'b', name: 'B', x: 2, y: 0, width: 2, depth: 3 },
  ];
  overlapRaw.dimensionChain = { x: [2.5, 1.5], y: [3] };
  const overlapSpec = parser.normalizeRawFloorplan(overlapRaw);
  const overlapReport = ambiguity.buildAmbiguityReport(
    overlapSpec,
    parser.validateGeometry(overlapSpec),
    null
  );
  const overlapIssue = overlapReport.issues.find(
    (item) => item.code === 'ROOM_OVERLAP'
  );
  assert.ok(overlapIssue);
  assert.equal(overlapIssue.severity, 'warning');
  assert.equal(overlapReport.readyToLoad, true);
  assert.equal(overlapReport.stats.errors, 0);

  // OUT_OF_BOUNDS → 仅警告，不拦截
  const outRaw = makeTwoRoomRaw();
  outRaw.rooms = [{ id: 'a', name: '越界间', x: 3, y: 0, width: 2, depth: 3 }];
  outRaw.dimensionChain = { x: [2, 2], y: [3] };
  const outSpec = parser.normalizeRawFloorplan(outRaw);
  const outReport = ambiguity.buildAmbiguityReport(
    outSpec,
    parser.validateGeometry(outSpec),
    null
  );
  const outIssue = outReport.issues.find((item) => item.code === 'OUT_OF_BOUNDS');
  assert.ok(outIssue);
  assert.equal(outIssue.severity, 'warning');
  assert.equal(outReport.readyToLoad, true);
  assert.equal(outReport.stats.errors, 0);

  // 墙段退化等结构错误仍进入报告并阻塞载入
  const wallRaw = makeTwoRoomRaw();
  wallRaw.walls = [{ x1: 0, y1: 0, x2: 0, y2: 0, exterior: true }];
  const wallSpec = parser.normalizeRawFloorplan(wallRaw);
  const wallReport = ambiguity.buildAmbiguityReport(
    wallSpec,
    parser.validateGeometry(wallSpec),
    null
  );
  assert.ok(
    wallReport.issues.some(
      (item) => item.severity === 'error' && /墙段|退化/.test(item.message)
    )
  );
  assert.equal(wallReport.readyToLoad, false);

  // golden 9.8x13.4 带尺寸链 + 双模型一致 → readyToLoad=true
  const goldenRaw = makeGoldenRaw();
  const goldenSpec = parser.normalizeRawFloorplan(goldenRaw);
  const goldenValidation = parser.validateGeometry(goldenSpec);
  const goldenCross = parser.crossCheckResults(goldenRaw, goldenRaw);
  const goldenReport = ambiguity.buildAmbiguityReport(
    goldenSpec,
    goldenValidation,
    goldenCross
  );
  assert.equal(goldenReport.readyToLoad, true);
  assert.equal(goldenReport.stats.errors, 0);
  assert.equal(goldenValidation.metrics.chainError, 0);
  assert.equal(goldenValidation.metrics.overlapCount, 0);
  assert.ok(goldenReport.confidence > 0.7 && goldenReport.confidence <= 1);
  assert.equal(typeof goldenReport.summary, 'string');
  assert.ok(goldenReport.summary.length > 0);
});

test('floorplan-ambiguity: 交叉校验差异、疑似镜像与低置信度提示均为中文', () => {
  const primary = makeTwoRoomRaw();
  primary.confidence = 0.4;
  const mirroredSecondary = JSON.parse(JSON.stringify(primary));
  mirroredSecondary.rooms[0].x = 2;
  mirroredSecondary.rooms[1].x = 0;
  const spec = parser.normalizeRawFloorplan(primary);
  const validation = parser.validateGeometry(spec);
  const cross = parser.crossCheckResults(primary, mirroredSecondary);
  const mirror = ambiguity.detectMirror(primary, mirroredSecondary);
  const report = ambiguity.buildAmbiguityReport(
    spec,
    validation,
    Object.assign({}, cross, { mirror: mirror })
  );
  const codes = report.issues.map((item) => item.code);
  assert.ok(codes.includes('CROSS_CHECK_DIFF'));
  assert.ok(codes.includes('MIRROR_SUSPECT'));
  assert.ok(codes.includes('LOW_CONFIDENCE'));
  for (const issue of report.issues) {
    assert.equal(typeof issue.code, 'string');
    assert.ok(['error', 'warning', 'info'].includes(issue.severity));
    assert.equal(typeof issue.message, 'string');
    assert.match(issue.message, /[\u4e00-\u9fa5]/);
    assert.equal(typeof issue.suggestion, 'string');
    assert.match(issue.suggestion, /[\u4e00-\u9fa5]/);
    assert.ok(issue.roomId === null || typeof issue.roomId === 'string');
  }
  // 也支持直接传入 primary/secondary 让报告自行计算镜像
  const report2 = ambiguity.buildAmbiguityReport(
    spec,
    validation,
    Object.assign({}, cross, {
      primary: primary,
      secondary: mirroredSecondary,
    })
  );
  assert.ok(report2.issues.some((item) => item.code === 'MIRROR_SUSPECT'));
});

test('floorplan-ambiguity: applyRoomEdit 不可变、2 位小数并重算墙段', () => {
  const base = parser.normalizeRawFloorplan(makeTwoRoomRaw());
  const snapshot = JSON.stringify(base);
  const edited = ambiguity.applyRoomEdit(base, 'a', {
    name: '主卧',
    x: '0.126',
    y: '0.004',
    width: 1.237,
    depth: 3,
  });
  assert.notStrictEqual(edited, base);
  assert.equal(JSON.stringify(base), snapshot);
  assert.equal(edited.rooms[0].name, '主卧');
  assert.equal(edited.rooms[0].x, 0.13);
  assert.equal(edited.rooms[0].y, 0);
  assert.equal(edited.rooms[0].width, 1.24);
  assert.equal(edited.rooms[0].depth, 3);
  assert.equal(edited.rooms[1].x, 2);

  const expectedWalls = floorplan.buildWallSegments({
    rooms: edited.rooms,
    bounds: edited.bounds,
  });
  assert.equal(edited.walls.length, expectedWalls.length);
  assert.notDeepEqual(edited.walls, base.walls);

  const missing = ambiguity.applyRoomEdit(base, 'not-exist', { width: 1 });
  assert.notStrictEqual(missing, base);
  assert.equal(JSON.stringify(base), snapshot);
  assert.deepEqual(missing.rooms, base.rooms);

  // 空房间名（未知空间）允许保留为空字符串
  const unnamed = ambiguity.applyRoomEdit(base, 'a', { name: '' });
  assert.equal(unnamed.rooms[0].name, '');
  const unnamedAgain = ambiguity.applyRoomEdit(unnamed, 'a', { x: 0.1 });
  assert.equal(unnamedAgain.rooms[0].name, '');
});

test('floorplan-ambiguity: applyRoomResize 联动唯一相邻房间并保持外框不变', () => {
  const base = parser.normalizeRawFloorplan(makeTwoRoomRaw());
  const snapshot = JSON.stringify(base);

  const right = ambiguity.applyRoomResize(base, 'a', 'right', 2.5);
  assert.ok(right);
  assert.equal(JSON.stringify(base), snapshot);
  assert.equal(right.bounds.width, 4);
  assert.equal(right.rooms[0].width, 2.5);
  assert.equal(right.rooms[1].x, 2.5);
  assert.equal(right.rooms[1].width, 1.5);
  const expectedWalls = floorplan.buildWallSegments({
    rooms: right.rooms,
    bounds: right.bounds,
  });
  assert.equal(right.walls.length, expectedWalls.length);

  const left = ambiguity.applyRoomResize(base, 'b', 'left', 2.4);
  assert.ok(left);
  assert.equal(left.rooms[1].x, 2.4);
  assert.equal(left.rooms[1].width, 1.6);
  assert.equal(left.rooms[0].width, 2.4);
  assert.equal(left.bounds.width, 4);

  const verticalRaw = {
    confidence: 0.9,
    bounds: { width: 4, depth: 4, height: 2.8 },
    rooms: [
      { id: 'a', name: 'A', x: 0, y: 0, width: 4, depth: 2 },
      { id: 'b', name: 'B', x: 0, y: 2, width: 4, depth: 2 },
    ],
    dimensionChain: { x: [4], y: [2, 2] },
  };
  const verticalBase = parser.normalizeRawFloorplan(verticalRaw);
  const top = ambiguity.applyRoomResize(verticalBase, 'a', 'top', 2.5);
  assert.ok(top);
  assert.equal(top.rooms[0].depth, 2.5);
  assert.equal(top.rooms[1].y, 2.5);
  assert.equal(top.rooms[1].depth, 1.5);
  assert.equal(top.bounds.depth, 4);

  assert.equal(ambiguity.applyRoomResize(base, 'a', 'right', 4.5), null);
  assert.equal(ambiguity.applyRoomResize(base, 'a', 'left', -0.5), null);
  assert.equal(ambiguity.applyRoomResize(base, 'missing', 'right', 2), null);
  assert.equal(ambiguity.applyRoomResize(base, 'a', 'middle', 2), null);
  assert.equal(ambiguity.applyRoomResize(base, 'a', 'right', 'abc'), null);

  const multiRaw = {
    confidence: 0.9,
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: 'A', x: 0, y: 0, width: 2, depth: 3 },
      { id: 'b', name: 'B', x: 2, y: 0, width: 2, depth: 1.5 },
      { id: 'c', name: 'C', x: 2, y: 1.5, width: 2, depth: 1.5 },
    ],
    dimensionChain: { x: [2, 2], y: [3] },
  };
  const multiBase = parser.normalizeRawFloorplan(multiRaw);
  assert.equal(ambiguity.applyRoomResize(multiBase, 'a', 'right', 2.5), null);
});

test('floorplan-ambiguity: applyRoomResizeFree 可自由编辑单房间边界（允许重叠/越界，不联动、不夹取外框）', () => {
  const base = parser.normalizeRawFloorplan(makeTwoRoomRaw());
  const snapshot = JSON.stringify(base);

  // 右边界超过外框并与相邻房间重叠：仅改 a，不联动 b，不夹取 bounds
  const overlapOutside = ambiguity.applyRoomResizeFree(base, 'a', 'right', 5);
  assert.ok(overlapOutside);
  assert.equal(JSON.stringify(base), snapshot);
  assert.equal(overlapOutside.bounds.width, 4);
  assert.equal(overlapOutside.rooms[0].x, 0);
  assert.equal(overlapOutside.rooms[0].width, 5);
  assert.equal(overlapOutside.rooms[1].x, 2);
  assert.equal(overlapOutside.rooms[1].width, 2);
  const expectedWalls = floorplan.buildWallSegments({
    rooms: overlapOutside.rooms,
    bounds: overlapOutside.bounds,
  });
  assert.equal(overlapOutside.walls.length, expectedWalls.length);

  // 左边界拖到负坐标（越界到外框左侧），直接生效
  const leftOut = ambiguity.applyRoomResizeFree(base, 'a', 'left', -1);
  assert.ok(leftOut);
  assert.equal(leftOut.rooms[0].x, -1);
  assert.equal(leftOut.rooms[0].width, 3);
  assert.equal(leftOut.rooms[1].x, 2);

  // 上边界越出外框深度，底边界同样支持
  const topOut = ambiguity.applyRoomResizeFree(base, 'b', 'top', 4.5);
  assert.ok(topOut);
  assert.equal(topOut.rooms[1].depth, 4.5);
  assert.equal(topOut.rooms[1].y, 0);
  const bottomOut = ambiguity.applyRoomResizeFree(base, 'b', 'bottom', -0.5);
  assert.ok(bottomOut);
  assert.equal(bottomOut.rooms[1].y, -0.5);
  assert.equal(bottomOut.rooms[1].depth, 3.5);

  // 结果保留 2 位小数，且最小尺寸为 0.05m
  const minSize = ambiguity.applyRoomResizeFree(base, 'a', 'right', -2);
  assert.ok(minSize);
  assert.equal(minSize.rooms[0].width, 0.05);
  const rounded = ambiguity.applyRoomResizeFree(base, 'a', 'right', 1.237);
  assert.ok(rounded);
  assert.equal(rounded.rooms[0].width, 1.24);

  // 非法输入返回 null
  assert.equal(ambiguity.applyRoomResizeFree(base, 'missing', 'right', 2), null);
  assert.equal(ambiguity.applyRoomResizeFree(base, 'a', 'middle', 2), null);
  assert.equal(ambiguity.applyRoomResizeFree(base, 'a', 'right', 'abc'), null);
  assert.equal(ambiguity.applyRoomResizeFree(null, 'a', 'right', 2), null);
});

test('floorplan-recognizer: 注入 requestFn 的失败降级、请求头与代码块 JSON 解析', async () => {
  const missing = await recognizer.recognizeFloorplan({
    imagePath: '/mock/plan.png',
    endpoint: '',
    apiKey: 'unit-test-secret-key',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.fallback, 'manual');
  assert.match(missing.error, /暂不可用/);
  assert.equal(/端点|配置|密钥|API Key/i.test(missing.error), false);

  let seen = null;
  const netFail = await recognizer.recognizeFloorplan({
    imagePath: '/mock/plan.png',
    endpoint: 'https://example.invalid/v1/chat/completions',
    apiKey: 'unit-test-secret-key',
    timeoutMs: 500,
    requestFn: function (options) {
      seen = options;
      options.fail({ errMsg: 'mock network down' });
    },
  });
  assert.equal(netFail.ok, false);
  assert.equal(netFail.fallback, 'manual');
  assert.ok(seen);
  assert.equal(seen.method, 'POST');
  assert.equal(seen.header.Authorization, 'Bearer unit-test-secret-key');
  assert.equal(JSON.stringify(netFail).includes('unit-test-secret-key'), false);
  const body = JSON.parse(seen.data);
  assert.equal(Array.isArray(body.messages), true);
  assert.ok(JSON.stringify(body.messages).includes('/mock/plan.png'));

  const httpFail = await recognizer.recognizeFloorplan({
    imagePath: '/mock/plan.png',
    endpoint: 'https://example.invalid/v1/chat/completions',
    apiKey: 'unit-test-secret-key',
    timeoutMs: 500,
    requestFn: function () {
      return Promise.resolve({
        statusCode: 500,
        data: { error: { message: 'mock server error' } },
      });
    },
  });
  assert.equal(httpFail.ok, false);
  assert.equal(httpFail.fallback, 'manual');
  assert.match(httpFail.error, /HTTP 500/);
  assert.equal(JSON.stringify(httpFail).includes('unit-test-secret-key'), false);

  const thrown = await recognizer.recognizeFloorplan({
    imagePath: '/mock/plan.png',
    endpoint: 'https://example.invalid/v1/chat/completions',
    apiKey: 'unit-test-secret-key',
    timeoutMs: 500,
    requestFn: function () {
      throw new Error('mock boom');
    },
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.fallback, 'manual');

  const fenced = JSON.stringify(makeTwoRoomRaw());
  const okResult = await recognizer.recognizeFloorplan({
    imagePath: '/mock/plan.png',
    endpoint: 'https://example.invalid/v1/chat/completions',
    apiKey: 'unit-test-secret-key',
    timeoutMs: 1000,
    requestFn: function () {
      return {
        statusCode: 200,
        data: {
          choices: [
            {
              message: {
                content: '```json\n' + fenced + '\n```',
              },
            },
          ],
        },
      };
    },
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.raw.bounds.width, 4);
  assert.equal(okResult.raw.rooms.length, 2);
  assert.strictEqual(okResult.data, okResult.raw);
});

test('floorplan-recognizer: recognizeFloorplanDual 调用两次并输出交叉校验 diff', async () => {
  const primaryRaw = makeTwoRoomRaw();
  const secondaryRaw = makeTwoRoomRaw();
  secondaryRaw.bounds.width = 4.2;
  secondaryRaw.rooms[1].x = 2.2;
  secondaryRaw.dimensionChain.x = [2.2, 2];
  const temperatures = [];
  let calls = 0;
  const dual = await recognizer.recognizeFloorplanDual({
    imagePath: '/mock/plan.png',
    endpoint: 'https://example.invalid/v1/chat/completions',
    apiKey: 'unit-test-secret-key',
    timeoutMs: 1000,
    skipSecondary: false,
    requestFn: function (options) {
      calls += 1;
      const body = JSON.parse(options.data);
      temperatures.push(body.temperature);
      const raw = calls === 1 ? primaryRaw : secondaryRaw;
      return {
        statusCode: 200,
        data: {
          choices: [
            {
              message: { content: JSON.stringify(raw) },
            },
          ],
        },
      };
    },
  });
  assert.equal(calls, 2);
  assert.notEqual(temperatures[0], temperatures[1]);
  assert.equal(dual.ok, true);
  assert.deepStrictEqual(dual.primary, primaryRaw);
  assert.deepStrictEqual(dual.secondary, secondaryRaw);
  assert.deepStrictEqual(
    dual.crossCheck,
    parser.crossCheckResults(primaryRaw, secondaryRaw)
  );
  assert.equal(dual.crossCheck.agree, false);
  assert.ok(dual.crossCheck.diffCount >= 1);

  const failedDual = await recognizer.recognizeFloorplanDual({
    imagePath: '/mock/plan.png',
    endpoint: '',
    apiKey: '',
  });
  assert.equal(failedDual.ok, false);
  assert.equal(failedDual.fallback, 'manual');
});

test('floorplan-recognizer: 默认 skipSecondary 单次请求且默认超时 90000ms', async () => {
  const primaryRaw = makeTwoRoomRaw();
  let calls = 0;
  let seenTimeout = null;
  const single = await recognizer.recognizeFloorplanDual({
    imagePath: '/mock/plan.png',
    endpoint: 'https://example.invalid/v1/chat/completions',
    apiKey: 'unit-test-secret-key',
    requestFn: function (options) {
      calls += 1;
      seenTimeout = options.timeout;
      return {
        statusCode: 200,
        data: {
          choices: [
            { message: { content: JSON.stringify(primaryRaw) } },
          ],
        },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(single.ok, true);
  assert.deepStrictEqual(single.primary, primaryRaw);
  assert.equal(single.secondary, null);
  assert.equal(single.crossCheck, null);
  assert.equal(single.mirror, null);
  assert.equal(recognizer.DEFAULT_TIMEOUT_MS, 90000);
  assert.equal(seenTimeout, 90000);

  let passedTimeout = null;
  await recognizer.recognizeFloorplanDual({
    imagePath: '/mock/plan.png',
    endpoint: 'https://example.invalid/v1/chat/completions',
    apiKey: 'unit-test-secret-key',
    timeoutMs: 12345,
    skipSecondary: true,
    requestFn: function (options) {
      passedTimeout = options.timeout;
      return {
        statusCode: 200,
        data: {
          choices: [
            { message: { content: JSON.stringify(primaryRaw) } },
          ],
        },
      };
    },
  });
  assert.equal(passedTimeout, 12345);
});

test('floorplan-recognizer: 默认模型为 deepseek-flash 且可被 opts.model 覆盖', async () => {
  const defaultBody = recognizer.buildRequestBody(
    'data:image/png;base64,AAAA',
    {},
    recognizer.PRIMARY_HINT,
    0.1
  );
  assert.equal(defaultBody.model, 'deepseek-flash');

  const overrideBody = recognizer.buildRequestBody(
    'data:image/png;base64,AAAA',
    { model: 'custom-vl' },
    recognizer.PRIMARY_HINT,
    0.1
  );
  assert.equal(overrideBody.model, 'custom-vl');
});

test('plan-store: 平面图版本保存、列表、载入、激活与删除', () => {
  const prevWx = global.wx;
  const mem = new Map();
  global.wx = {
    getStorageSync: function (key) {
      return mem.has(key) ? mem.get(key) : '';
    },
    setStorageSync: function (key, value) {
      mem.set(key, JSON.parse(JSON.stringify(value)));
    },
    removeStorageSync: function (key) {
      mem.delete(key);
    },
  };
  try {
    const spec = parser.normalizeRawFloorplan(makeTwoRoomRaw());
    const saved = planStore.saveFloorplanVersion({
      id: 'fp-test-1',
      name: '测试版本一',
      spec: spec,
      summary: '2 个房间',
      createdAt: 1000,
    });
    assert.equal(saved.error, null);
    assert.equal(saved.data.id, 'fp-test-1');
    assert.equal(planStore.listFloorplanVersions().data.length, 1);
    assert.equal(planStore.loadFloorplanVersion('fp-test-1').data.name, '测试版本一');
    assert.deepStrictEqual(planStore.loadFloorplanVersion('missing'), {
      data: null,
      error: 'NOT_FOUND',
    });

    const active = planStore.setActiveFloorplanVersion('fp-test-1');
    assert.equal(active.error, null);
    const activeRead = planStore.getActiveFloorplanVersion();
    assert.equal(activeRead.error, null);
    assert.equal(activeRead.data.id, 'fp-test-1');
    assert.equal(activeRead.data.spec.rooms.length, 2);

    const updated = planStore.saveFloorplanVersion({
      id: 'fp-test-1',
      spec: spec,
      summary: '已更新',
    });
    assert.equal(updated.error, null);
    assert.equal(updated.data.name, '测试版本一');
    assert.equal(updated.data.summary, '已更新');
    assert.equal(planStore.listFloorplanVersions().data.length, 1);

    const removed = planStore.deleteFloorplanVersion('fp-test-1');
    assert.equal(removed.error, null);
    assert.equal(planStore.listFloorplanVersions().data.length, 0);
    assert.equal(planStore.getActiveFloorplanVersion().data, null);
    assert.equal(planStore.deleteFloorplanVersion('fp-test-1').error, 'NOT_FOUND');
  } finally {
    if (prevWx === undefined) delete global.wx;
    else global.wx = prevWx;
  }
});

test('scene-spec golden 双向转换仍可作为 Phase 1 基准', () => {
  const fp = floorplan.getDemoFloorplan();
  const spec = sceneSpec.fromFloorplan(fp);
  const back = sceneSpec.toFloorplan(spec);
  assert.deepStrictEqual(back.bounds, fp.bounds);
  assert.equal(back.rooms.length, 12);
  assert.equal(spec.walls.length, 43);
});
