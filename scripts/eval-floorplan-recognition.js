'use strict';

/**
 * 平面图识别离线评测脚本（Node 端，独立运行，不参与小程序打包）
 * 用法：
 *   node scripts/eval-floorplan-recognition.js --image <path> [--out report.json]
 *   node scripts/eval-floorplan-recognition.js --self-test
 *   node scripts/eval-floorplan-recognition.js --dry-run [--image <path>]
 * 环境变量 FLOORPLAN_EVAL_ENDPOINT 可覆盖默认识别端点。
 * 任何情况下都不会打印 endpoint / sharecode / API Key 等凭证信息。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const {
  recognizeFloorplanDual,
  recognizeFloorplanStaged,
} = require('../utils/floorplan-recognizer');
const {
  normalizeRawFloorplan,
  alignRoomsToBounds,
  fillFloorplanGaps,
  computeCoverage,
  validateGeometry,
} = require('../utils/floorplan-parser');
const { buildAmbiguityReport } = require('../utils/floorplan-ambiguity');

const DEFAULT_ENDPOINT =
  'https://furniture-size-helper-79862.app.workbuddy.host/v1/chat/completions?sharecode=DWX3YEMRUJ';

function parseArgs(argv) {
  const args = { image: '', selfTest: false, dryRun: false, single: false, out: '' };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--self-test') {
      args.selfTest = true;
    } else if (token === '--single') {
      args.single = true;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--image') {
      args.image = argv[++i] || '';
    } else if (token.indexOf('--image=') === 0) {
      args.image = token.slice('--image='.length);
    } else if (token === '--out') {
      args.out = argv[++i] || '';
    } else if (token.indexOf('--out=') === 0) {
      args.out = token.slice('--out='.length);
    }
  }
  return args;
}

function mimeFromPath(filePath) {
  const text = String(filePath || '').toLowerCase();
  if (/\.png$/.test(text)) return 'image/png';
  if (/\.webp$/.test(text)) return 'image/webp';
  if (/\.gif$/.test(text)) return 'image/gif';
  if (/\.bmp$/.test(text)) return 'image/bmp';
  return 'image/jpeg';
}

function readImageAsDataUrl(filePath) {
  const buffer = fs.readFileSync(filePath);
  return 'data:' + mimeFromPath(filePath) + ';base64,' + buffer.toString('base64');
}

function nodeRequestFn(opts) {
  return fetch(opts.url, {
    method: 'POST',
    headers: opts.header || { 'Content-Type': 'application/json' },
    body: opts.data,
    signal: AbortSignal.timeout(opts.timeout || 90000),
  }).then(async function (response) {
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = text;
    }
    return { statusCode: response.status, data: data };
  });
}

function sanitizeText(text, endpoint) {
  let out = String(text === undefined || text === null ? '' : text);
  if (endpoint) out = out.split(endpoint).join('<endpoint>');
  out = out.replace(/sharecode=[^&\s"']+/gi, 'sharecode=***');
  out = out.replace(/Authorization\s*[:=]\s*[^,;}\s]+/gi, 'Authorization=***');
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***');
  return out;
}

function writeReport(outPath, payload) {
  if (!outPath) return;
  const dir = path.dirname(path.resolve(outPath));
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    // 目录已存在或不可创建时交给 writeFileSync 报错
  }
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
}

function selfTest() {
  // 1) 整体等比缩小 0.9 的房间群应被对齐回外框
  const shrunkRaw = {
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 1.8, depth: 2.7 },
      { id: 'b', name: '卧室', x: 1.8, y: 0, width: 1.8, depth: 2.7 },
    ],
  };
  const shrunk = normalizeRawFloorplan(shrunkRaw);
  const before = computeCoverage(shrunk);
  const aligned = alignRoomsToBounds(shrunk, {});
  assert.strictEqual(aligned.aligned, true, '缩小房间群应对齐外框');
  assert.ok(aligned.spec.rooms[1].x > 1.9, '对齐后房间应扩展到外框');
  const afterAlign = computeCoverage(aligned.spec);
  assert.ok(afterAlign.coverage > before.coverage, '对齐后覆盖率应提升');
  assert.ok(afterAlign.coverage >= 0.99, '对齐后应铺满外框');
  const filled = fillFloorplanGaps(aligned.spec);
  assert.ok(filled.coverage >= 0.99, '对齐+铺满后覆盖率应接近 100%');

  // 2) 长宽比失真的布局不得强行拉伸，且输入不可变
  const deformedRaw = {
    bounds: { width: 4, depth: 3, height: 2.8 },
    rooms: [
      { id: 'a', name: '客厅', x: 0, y: 0, width: 1.8, depth: 2.25 },
      { id: 'b', name: '卧室', x: 1.8, y: 0, width: 1.8, depth: 2.25 },
    ],
  };
  const deformed = normalizeRawFloorplan(deformedRaw);
  const snapshot = JSON.stringify(deformed);
  const noAlign = alignRoomsToBounds(deformed, {});
  assert.strictEqual(noAlign.aligned, false, '比例失真的布局不应被拉伸');
  assert.strictEqual(JSON.stringify(deformed), snapshot, 'alignRoomsToBounds 不得修改输入');

  // 3) 已对齐户型幂等
  const again = alignRoomsToBounds(aligned.spec, {});
  assert.strictEqual(again.aligned, false, '已对齐户型应幂等');

  // 4) normalizeRawFloorplan 组合选项 alignBounds + fillGaps
  const combined = normalizeRawFloorplan(shrunkRaw, {
    alignBounds: true,
    fillGaps: true,
  });
  const combinedCov = computeCoverage(combined);
  assert.ok(combinedCov.coverage >= 0.99, '组合选项后覆盖率应接近 100%');
  assert.strictEqual(validateGeometry(combined).valid, true, '组合选项结果应结构有效');

  console.log('self-test passed: alignRoomsToBounds + fillFloorplanGaps OK');
}

async function runEval(args) {
  const endpoint =
    typeof process.env.FLOORPLAN_EVAL_ENDPOINT === 'string' &&
    process.env.FLOORPLAN_EVAL_ENDPOINT.trim()
      ? process.env.FLOORPLAN_EVAL_ENDPOINT.trim()
      : DEFAULT_ENDPOINT;
  let dataUrl = '';
  if (args.image) {
    dataUrl = readImageAsDataUrl(args.image);
  }
  if (args.dryRun) {
    console.log(
      'dry-run: ' +
        (args.image
          ? 'image=' + path.basename(args.image) + ', payload_chars=' + dataUrl.length
          : 'no image supplied') +
        ', endpoint_configured=yes, network=skipped'
    );
    return;
  }
  if (!args.image) {
    console.error('缺少参数：--image PATH（或使用 --self-test / --dry-run）');
    process.exitCode = 2;
    return;
  }
  const startedAt = Date.now();
  const staged = args.single !== true;
  const result = staged
    ? await recognizeFloorplanStaged({
        imagePath: dataUrl,
        endpoint: endpoint,
        timeoutMs: 120000,
        requestFn: nodeRequestFn,
      })
    : await recognizeFloorplanDual({
        imagePath: dataUrl,
        endpoint: endpoint,
        skipSecondary: true,
        timeoutMs: 90000,
        requestFn: nodeRequestFn,
      });
  const latencyMs = Date.now() - startedAt;
  const primary = staged ? result && result.raw : result && result.primary;
  if (!result || !result.ok || !primary) {
    const error = sanitizeText(
      (result && result.error) || '识别失败',
      endpoint
    );
    console.log('识别失败 latency_ms=' + latencyMs + ' error=' + error);
    writeReport(args.out, {
      ok: false,
      latency_ms: latencyMs,
      error: error,
      stage1: result && result.stage1 ? result.stage1.error || 'ok' : null,
      stage2: result && result.stage2 ? result.stage2.error || 'ok' : null,
    });
    process.exitCode = 1;
    return;
  }
  if (staged) {
    console.log(
      'staged: stage1=' +
        (result.stage1 && result.stage1.ok ? 'ok' : 'fail') +
        ', stage2=' +
        (result.stage2 && result.stage2.ok ? 'ok' : 'fail') +
        ', degraded=' +
        !!result.degraded +
        ', outline_vertices=' +
        ((result.outline && result.outline.length) || 0)
    );
  }
  const normalized = normalizeRawFloorplan(primary);
  const alignResult = alignRoomsToBounds(normalized, {});
  const aligned = alignResult.aligned === true;
  const alignedSpec = aligned ? alignResult.spec : normalized;
  const coverageBefore = computeCoverage(alignedSpec);
  const filled = fillFloorplanGaps(alignedSpec);
  const coverageAfter = computeCoverage(filled.spec);
  const validation = validateGeometry(filled.spec);
  const report = buildAmbiguityReport(filled.spec, validation, null);
  const bounds = filled.spec.bounds || null;
  const metrics = {
    latency_ms: latencyMs,
    bounds: bounds
      ? {
          width: bounds.width,
          depth: bounds.depth,
          height: bounds.height,
        }
      : null,
    room_count: Array.isArray(filled.spec.rooms) ? filled.spec.rooms.length : 0,
    coverage_before: coverageBefore.coverage,
    coverage_after: coverageAfter.coverage,
    aligned: aligned,
    filledCount: filled.filledCount,
    mergedCount: filled.mergedCount,
    addedRooms: filled.addedRooms,
    valid: validation.valid,
    readyToLoad: !!(report && report.readyToLoad),
    confidence:
      report && typeof report.confidence === 'number'
        ? report.confidence
        : normalized.sources &&
            normalized.sources.floorplan &&
            typeof normalized.sources.floorplan.confidence === 'number'
          ? normalized.sources.floorplan.confidence
          : 0,
  };
  console.log('latency_ms: ' + metrics.latency_ms);
  console.log(
    'bounds: ' +
      (metrics.bounds
        ? metrics.bounds.width +
          ' x ' +
          metrics.bounds.depth +
          ' x ' +
          metrics.bounds.height
        : 'null')
  );
  console.log('room_count: ' + metrics.room_count);
  console.log('coverage_before: ' + metrics.coverage_before);
  console.log('coverage_after: ' + metrics.coverage_after);
  console.log('aligned: ' + metrics.aligned);
  console.log('filledCount: ' + metrics.filledCount);
  console.log('mergedCount: ' + metrics.mergedCount);
  console.log('addedRooms: ' + metrics.addedRooms);
  console.log('valid: ' + metrics.valid);
  console.log('readyToLoad: ' + metrics.readyToLoad);
  console.log('confidence: ' + metrics.confidence);
  writeReport(args.out, {
    ok: true,
    metrics: metrics,
    alignment: {
      aligned: aligned,
      scaleX: alignResult.scaleX,
      scaleY: alignResult.scaleY,
      shiftX: alignResult.shiftX,
      shiftY: alignResult.shiftY,
      reason: alignResult.reason,
    },
    validation: {
      valid: validation.valid,
      errors: validation.errors,
      warnings: validation.warnings,
      metrics: validation.metrics,
    },
    raw: primary,
    staged: staged
      ? {
          degraded: !!result.degraded,
          stage1_ok: !!(result.stage1 && result.stage1.ok),
          stage2_ok: !!(result.stage2 && result.stage2.ok),
          stage1_raw: result.stage1 && result.stage1.raw ? result.stage1.raw : null,
          stage2_raw: result.stage2 && result.stage2.raw ? result.stage2.raw : null,
        }
      : null,
    coverage: {
      gapArea: coverageAfter.gapArea,
      coverage: coverageAfter.coverage,
      cutoutArea: coverageAfter.cutoutArea || 0,
      cutoutBoxes: coverageAfter.cutoutBoxes || [],
      interiorArea: coverageAfter.totalArea,
      envelopeArea: coverageAfter.envelopeArea,
    },
    spec: {
      bounds: filled.spec.bounds,
      outline: filled.spec.outline || [],
      cutouts: filled.spec.cutouts || [],
      rooms: filled.spec.rooms,
    },
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) {
    selfTest();
    return;
  }
  runEval(args).catch(function (err) {
    const message = sanitizeText(
      err && err.message ? err.message : err,
      process.env.FLOORPLAN_EVAL_ENDPOINT || DEFAULT_ENDPOINT
    );
    console.error('eval failed: ' + message);
    process.exitCode = 1;
  });
}

main();
