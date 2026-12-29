'use strict';

/**
 * 平面图识别歧义提示与人工修正（Phase 1 / P1-4 ~ P1-5）
 * -------------------------------------------------------------
 * 纯 CommonJS，不依赖任何 Node 内置模块（小程序编译器会扫描 utils/*.js）。
 * - detectMirror(primary, secondary): 检测第二模型是否把户型水平/垂直镜像
 * - buildAmbiguityReport(spec, validation, crossCheck): 汇总几何/双模型/镜像/置信度问题
 * - applyRoomEdit(spec, roomId, patch): 修改单个房间（不可变，返回新 SceneSpec）
 * - applyRoomResize(spec, roomId, edge, newValue): 拖动边界并联动相邻唯一房间
 * - applyRoomResizeFree(spec, roomId, edge, newValue): 只调整单个房间边界（不联动、不夹取外框）
 *
 * 原则：不规则房型、重叠、近似矩形与尺寸链偏差只作警告提示，不拦截载入；
 * 只有结构错误（无效外框/无房间/房间数据非法/墙段非法等）会让 readyToLoad=false。
 * 所有提示均为中文。
 */
const {
  normalizeRawFloorplan,
  validateGeometry,
} = require('./floorplan-parser');
const { buildWallSegments } = require('./floorplan');
const outlineLib = require('./floorplan-outline');
const { normalizeSceneSpec, parseConfidence } = require('./scene-spec');

const GEOM_EPS = 0.01;
const OVERLAP_EPS = 0.005;
const AREA_EPS = 0.01;
const AREA_DEFICIT_RATIO = 0.2;
const MIRROR_TOLERANCE = 0.05;
const LOW_CONFIDENCE_THRESHOLD = 0.6;
const EDGE_MIN_SIZE = 0.01;
const FREE_EDGE_MIN_SIZE = 0.05;

function round2(value) {
  const n = Number(value);
  if (!isFinite(n)) return 0;
  const r = Math.round((n + (n >= 0 ? 1e-9 : -1e-9)) * 100) / 100;
  return r === 0 ? 0 : r;
}

function round4(value) {
  const n = Number(value);
  if (!isFinite(n)) return 0;
  const r = Math.round((n + (n >= 0 ? 1e-9 : -1e-9)) * 10000) / 10000;
  return r === 0 ? 0 : r;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && isFinite(value);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach(function (key) {
      out[key] = clone(value[key]);
    });
    return out;
  }
  return value;
}

function formatMeters(value) {
  const n = Number(value);
  if (!isFinite(n)) return '0.00';
  return round2(n).toFixed(2);
}

function formatArea(value) {
  const n = Number(value);
  if (!isFinite(n)) return '0.00';
  return round4(n).toFixed(2);
}

function roomLabel(room, fallbackIndex) {
  if (!room || typeof room !== 'object') return '#' + fallbackIndex;
  const name = typeof room.name === 'string' && room.name ? room.name : '';
  const id = typeof room.id === 'string' && room.id ? room.id : '#' + fallbackIndex;
  if (name && name !== id) return name + '（' + id + '）';
  return name || id;
}

function makeIssue(code, severity, message, roomId, suggestion) {
  return {
    code: code,
    severity: severity,
    message: message,
    roomId: roomId === undefined ? null : roomId,
    suggestion: suggestion,
  };
}

/* ------------------------------------------------------------------ */
/* 1. 疑似镜像检测                                                     */
/* ------------------------------------------------------------------ */

function matchRooms(primaryRooms, secondaryRooms) {
  const pToS = primaryRooms.map(function () {
    return -1;
  });
  const used = secondaryRooms.map(function () {
    return false;
  });
  function pass(predicate) {
    for (let i = 0; i < primaryRooms.length; i++) {
      if (pToS[i] >= 0) continue;
      for (let j = 0; j < secondaryRooms.length; j++) {
        if (used[j]) continue;
        if (predicate(primaryRooms[i], secondaryRooms[j], i, j)) {
          pToS[i] = j;
          used[j] = true;
          break;
        }
      }
    }
  }
  pass(function (p, s) {
    return !!p.id && p.id === s.id;
  });
  pass(function (p, s) {
    return !!p.name && p.name === s.name;
  });
  for (let i = 0; i < primaryRooms.length; i++) {
    if (pToS[i] < 0 && i < secondaryRooms.length && !used[i]) {
      pToS[i] = i;
      used[i] = true;
    }
  }
  return { pToS: pToS, used: used };
}

/**
 * 比较两份归一化户型：若第二模型相对第一模型沿外框做镜像，返回
 * { mirror: 'horizontal'|'vertical'|null, confidence }。
 * - horizontal：x 关于 bounds.width 镜像（左右翻转），y/width/depth 一致
 * - vertical：y 关于 bounds.depth 镜像（上下翻转），x/width/depth 一致
 * 若两边本来就一致（没有发生翻转），不判为疑似镜像。
 */
function detectMirror(primary, secondary, options) {
  const none = { mirror: null, confidence: 0 };
  if (!primary || !secondary) return none;
  const opts = options && typeof options === 'object' ? options : {};
  const tolerance = isFiniteNumber(opts.tolerance) && opts.tolerance >= 0
    ? opts.tolerance
    : MIRROR_TOLERANCE;
  let pSpec;
  let sSpec;
  try {
    pSpec = normalizeRawFloorplan(primary);
    sSpec = normalizeRawFloorplan(secondary);
  } catch (e) {
    return none;
  }
  const pBounds = pSpec.bounds;
  const sBounds = sSpec.bounds;
  if (
    !pBounds ||
    !sBounds ||
    !(pBounds.width > 0) ||
    !(pBounds.depth > 0) ||
    !(sBounds.width > 0) ||
    !(sBounds.depth > 0)
  ) {
    return none;
  }
  if (
    Math.abs(pBounds.width - sBounds.width) > tolerance + 0.001 ||
    Math.abs(pBounds.depth - sBounds.depth) > tolerance + 0.001
  ) {
    return none;
  }
  const pRooms = Array.isArray(pSpec.rooms) ? pSpec.rooms : [];
  const sRooms = Array.isArray(sSpec.rooms) ? sSpec.rooms : [];
  if (pRooms.length === 0 || sRooms.length === 0) return none;
  const matched = matchRooms(pRooms, sRooms);
  let matchedCount = 0;
  let horizontalOk = 0;
  let verticalOk = 0;
  let horizontalMoved = false;
  let verticalMoved = false;
  const width = pBounds.width;
  const depth = pBounds.depth;

  pRooms.forEach(function (a, index) {
    const j = matched.pToS[index];
    if (j < 0) return;
    const b = sRooms[j];
    matchedCount += 1;
    const sameW = Math.abs(a.width - b.width) <= tolerance;
    const sameD = Math.abs(a.depth - b.depth) <= tolerance;
    if (!sameW || !sameD) return;
    const sameY = Math.abs(a.y - b.y) <= tolerance;
    if (sameY && Math.abs(a.x - (width - b.x - b.width)) <= tolerance) {
      horizontalOk += 1;
      if (Math.abs(a.x - b.x) > tolerance) horizontalMoved = true;
    }
    const sameX = Math.abs(a.x - b.x) <= tolerance;
    if (sameX && Math.abs(a.y - (depth - b.y - b.depth)) <= tolerance) {
      verticalOk += 1;
      if (Math.abs(a.y - b.y) > tolerance) verticalMoved = true;
    }
  });
  if (matchedCount === 0) return none;
  const unionCount = pRooms.length + sRooms.length - matchedCount;
  const matchRate = unionCount > 0 ? matchedCount / unionCount : 0;
  if (matchRate < 0.8) return none;

  function score(okCount, moved) {
    if (!moved || okCount === 0) return 0;
    const ratio = okCount / matchedCount;
    if (ratio < 0.8) return 0;
    return round4(ratio * matchRate);
  }
  const hScore = score(horizontalOk, horizontalMoved);
  const vScore = score(verticalOk, verticalMoved);
  if (hScore <= 0 && vScore <= 0) return none;
  if (hScore >= vScore && hScore > 0) {
    return { mirror: 'horizontal', confidence: hScore };
  }
  return { mirror: 'vertical', confidence: vScore };
}

/* ------------------------------------------------------------------ */
/* 2. 歧义与置信度报告                                                 */
/* ------------------------------------------------------------------ */

function getChainEntry(chain, axis) {
  if (!chain || typeof chain !== 'object') return undefined;
  if (Array.isArray(chain)) return axis === 'x' ? chain : undefined;
  if (axis === 'x') {
    if (chain.x !== undefined) return chain.x;
    if (chain.width !== undefined) return chain.width;
    if (chain.horizontal !== undefined) return chain.horizontal;
    return undefined;
  }
  if (chain.y !== undefined) return chain.y;
  if (chain.depth !== undefined) return chain.depth;
  if (chain.vertical !== undefined) return chain.vertical;
  return undefined;
}

function parseValidationEntry(entry) {
  let text = '';
  if (typeof entry === 'string') text = entry;
  else if (entry && typeof entry === 'object' && entry.message !== undefined) {
    text = String(entry.message);
  } else if (entry !== undefined && entry !== null) {
    text = String(entry);
  }
  let code = '';
  let detail = text;
  const colon = text.indexOf(':');
  if (colon > 0) {
    code = text.slice(0, colon).trim();
    detail = text.slice(colon + 1).trim();
  } else {
    const zhColon = text.indexOf('：');
    if (zhColon > 0) {
      code = text.slice(0, zhColon).trim();
      detail = text.slice(zhColon + 1).trim();
    }
  }
  return { code: code, detail: detail, text: text };
}

const VALIDATION_ERROR_MAP = {
  INVALID_SPEC: ['户型数据结构无效', '请重新识别或使用手动录入/示例户型'],
  INVALID_BOUNDS: ['外框尺寸无效（宽、深需为正数）', '请修正外框宽度与深度'],
  NO_ROOMS: ['缺少房间分区', '请添加至少一个房间，或重新识别平面图'],
  INVALID_ROOM: ['房间坐标或尺寸无效（宽深需大于 0）', '请检查并修正该房间的坐标与尺寸'],
  DUPLICATE_ROOM_ID: ['房间 id 重复', '请为重复的房间设置唯一 id'],
  WALL_INVALID: ['墙段端点无效', '请重新生成墙段或核对墙体数据'],
  WALL_DEGENERATE: ['存在长度为 0 的退化墙段', '请删除或重绘该墙段'],
};

const VALIDATION_WARNING_MAP = {
  DUPLICATE_ROOM_ID: ['房间 id 重复', '请为重复的房间设置唯一 id'],
  NO_WALLS: ['缺少墙段', '请重新生成墙段，或确认平面图是否包含墙体'],
  WALL_DIAGONAL: ['墙段不是水平或垂直方向', '请确认是否为斜墙，必要时改为正交墙段'],
};

function buildAmbiguityReport(spec, validation, crossCheck) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const issues = [];
  const geo =
    validation && typeof validation === 'object'
      ? validation
      : validateGeometry(spec);
  const geoErrors = Array.isArray(geo.errors) ? geo.errors : [];
  const geoWarnings = Array.isArray(geo.warnings) ? geo.warnings : [];
  const rooms = Array.isArray(s.rooms) ? s.rooms : [];
  const bounds = s.bounds && typeof s.bounds === 'object' ? s.bounds : null;
  const boundsValid = !!(
    bounds &&
    isFiniteNumber(bounds.width) &&
    isFiniteNumber(bounds.depth) &&
    bounds.width > 0 &&
    bounds.depth > 0
  );
  const validRooms = [];
  rooms.forEach(function (room, index) {
    if (
      room &&
      typeof room === 'object' &&
      isFiniteNumber(room.x) &&
      isFiniteNumber(room.y) &&
      isFiniteNumber(room.width) &&
      isFiniteNumber(room.depth) &&
      room.width > 0 &&
      room.depth > 0
    ) {
      validRooms.push({ room: room, index: index });
    }
  });

  // 尺寸链：缺失/单轴
  const chain =
    s.dimensionChain !== undefined
      ? s.dimensionChain
      : s.floorplan && typeof s.floorplan === 'object'
        ? s.floorplan.dimensionChain
        : undefined;
  let chainX = chain;
  let chainY = chain;
  if (chain && typeof chain === 'object' && !Array.isArray(chain)) {
    chainX = getChainEntry(chain, 'x');
    chainY = getChainEntry(chain, 'y');
  } else if (Array.isArray(chain)) {
    chainX = chain;
    chainY = undefined;
  } else {
    chainX = undefined;
    chainY = undefined;
  }
  const hasX = chainX !== undefined && chainX !== null;
  const hasY = chainY !== undefined && chainY !== null;
  if (!hasX && !hasY) {
    issues.push(
      makeIssue(
        'NO_CHAIN',
        'warning',
        '未提供尺寸链，无法核验各分段尺寸之和是否与外框闭合',
        null,
        '请补充横向与纵向尺寸链，或人工核对每个房间的尺寸后重新识别'
      )
    );
  } else if (!hasX || !hasY) {
    issues.push(
      makeIssue(
        'NO_CHAIN',
        'warning',
        '仅提供单方向尺寸链，缺少' + (!hasX ? '横向（X）' : '纵向（Y）') + '分段尺寸',
        null,
        '请补齐另一方向的尺寸链，避免仅凭房间矩形猜测闭合关系'
      )
    );
  }

  // 尺寸链不闭合 / 格式无效（仅提示，不拦截载入）
  geoErrors.concat(geoWarnings).forEach(function (entry) {
    const parsed = parseValidationEntry(entry);
    if (parsed.code === 'CHAIN_CLOSURE') {
      issues.push(
        makeIssue(
          'CHAIN_MISMATCH',
          'warning',
          '尺寸链不闭合：' +
            (parsed.detail || '各分段之和与外框边长不一致') +
            '（尺寸链仅作参考，不规则房型/近似矩形允许存在偏差，不会拦截载入）',
          null,
          '如影响对齐，请对照图纸总尺寸核对「外框尺寸」，必要时点「重算尺寸链」；不影响载入'
        )
      );
    } else if (parsed.code === 'INVALID_DIMENSION_CHAIN') {
      issues.push(
        makeIssue(
          'CHAIN_MISMATCH',
          'warning',
          '尺寸链格式无效：' +
            (parsed.detail || '无法解析分段长度') +
            '（不影响房间分区与载入）',
          null,
          '如需校验尺寸链，可按分段长度数组（如 [2.30, 0.65, ...]）重新填写；也可直接载入后微调房间'
        )
      );
    }
  });

  // 面积缺口 / 超出（以室内面积 = 外框面积 - 室外缺角面积为基准）
  if (boundsValid && validRooms.length > 0) {
    const totalRoomArea = validRooms.reduce(function (sum, item) {
      return sum + item.room.width * item.room.depth;
    }, 0);
    const boundsArea = bounds.width * bounds.depth;
    const rawCutouts = Array.isArray(s.cutouts) ? s.cutouts : [];
    let cutoutArea = 0;
    rawCutouts.forEach(function (cut) {
      if (!cut || typeof cut !== 'object') return;
      const x1 = Math.max(0, Number(cut.x) || 0);
      const y1 = Math.max(0, Number(cut.y) || 0);
      const x2 = Math.min(bounds.width, (Number(cut.x) || 0) + (Number(cut.width) || 0));
      const y2 = Math.min(bounds.depth, (Number(cut.y) || 0) + (Number(cut.depth) || 0));
      if (x2 > x1 && y2 > y1) cutoutArea += (x2 - x1) * (y2 - y1);
    });
    const outlineInfo = outlineLib.normalizeOutline(s.outline, bounds);
    const interiorArea = outlineInfo.valid
      ? outlineInfo.area
      : Math.max(0, boundsArea - cutoutArea);
    const diff = totalRoomArea - interiorArea;
    if (diff > AREA_EPS) {
      issues.push(
        makeIssue(
          'AREA_GAP',
          'warning',
          '房间总面积 ' +
            formatArea(totalRoomArea) +
            ' m²，超过室内面积 ' +
            formatArea(interiorArea) +
            ' m²（多出 ' +
            formatArea(diff) +
            ' m²）；不规则房型、重叠或近似矩形房间允许出现该差异，不会拦截载入',
          null,
          '可对照图纸微调房间或外框尺寸；确认布局可用可直接载入'
        )
      );
    } else if (diff < -AREA_EPS) {
      const deficit = -diff;
      const ratio = interiorArea > 0 ? deficit / interiorArea : 0;
      const percent = Math.round(ratio * 10000) / 100;
      if (deficit > interiorArea * AREA_DEFICIT_RATIO + AREA_EPS) {
        issues.push(
          makeIssue(
            'AREA_GAP',
            'warning',
            '房间总面积 ' +
              formatArea(totalRoomArea) +
              ' m²，比室内面积 ' +
              formatArea(interiorArea) +
              ' m² 少 ' +
              formatArea(deficit) +
              ' m²（缺口 ' +
              percent +
              '%，超过 20% 容差）；不规则轮廓、井道或未分区空间允许存在，不会拦截载入',
            null,
            '可按图纸补充缺失分区（如楼梯、井道、阳台）或核对「外框尺寸」；确认可用可直接载入'
          )
        );
      } else {
        issues.push(
          makeIssue(
            'AREA_GAP',
            'warning',
            '房间总面积 ' +
              formatArea(totalRoomArea) +
              ' m²，比室内面积 ' +
              formatArea(interiorArea) +
              ' m² 少 ' +
              formatArea(deficit) +
              ' m²（未分区/井道/退台占 ' +
              percent +
              '%，在 20% 容差内）；不规则房型允许保留未分区空间',
            null,
            '请确认凹口、井道或退台等未分区区域与原始图纸一致；不影响载入'
          )
        );
      }
    }
  }

  // 房间侵入室外缺角
  geoWarnings.forEach(function (entry) {
    const parsed = parseValidationEntry(entry);
    if (parsed.code === 'ROOM_IN_CUTOUT') {
      issues.push(
        makeIssue(
          'ROOM_IN_CUTOUT',
          'warning',
          '房间侵入室外缺角：' +
            (parsed.detail || '有房间画在了缺角区域') +
            '；不拦截载入',
          null,
            '可在画布点「标缺角」后点选该区域，或直接删除/缩小误识别的房间'
          )
        );
      }
    if (parsed.code === 'ROOM_OUTSIDE_OUTLINE') {
      issues.push(
        makeIssue(
          'ROOM_OUTSIDE_OUTLINE',
          'warning',
          '房间越出外墙轮廓：' +
            (parsed.detail || '有房间画在了轮廓之外') +
            '；不拦截载入',
          null,
          '可拖动轮廓顶点或直接删除/缩小误识别的房间'
        )
      );
    }
  });

  // 房间重叠
  for (let i = 0; i < validRooms.length; i++) {
    for (let j = i + 1; j < validRooms.length; j++) {
      const a = validRooms[i];
      const b = validRooms[j];
      const overlapX =
        Math.min(a.room.x + a.room.width, b.room.x + b.room.width) -
        Math.max(a.room.x, b.room.x);
      const overlapY =
        Math.min(a.room.y + a.room.depth, b.room.y + b.room.depth) -
        Math.max(a.room.y, b.room.y);
      if (overlapX > OVERLAP_EPS && overlapY > OVERLAP_EPS) {
        issues.push(
          makeIssue(
            'ROOM_OVERLAP',
            'warning',
            '房间 ' +
              roomLabel(a.room, a.index) +
              ' 与 ' +
              roomLabel(b.room, b.index) +
              ' 重叠约 ' +
              formatArea(overlapX * overlapY) +
              ' m²；不规则房型/非完整矩形房间允许重叠，不会拦截载入',
            a.room.id || null,
            '可直接载入；如需要精确面积，可点选房间拖动位置或拖动手柄微调尺寸'
          )
        );
      }
    }
  }

  // 房间越界
  if (boundsValid) {
    validRooms.forEach(function (item) {
      const room = item.room;
      const overflow = Math.max(
        0,
        -room.x,
        -room.y,
        room.x + room.width - bounds.width,
        room.y + room.depth - bounds.depth
      );
      if (overflow > GEOM_EPS) {
        issues.push(
          makeIssue(
            'OUT_OF_BOUNDS',
            'warning',
            '房间 ' +
              roomLabel(room, item.index) +
              ' 超出外框边界 ' +
              formatMeters(overflow) +
              ' m；近似矩形或外框尚未对齐图纸时常见，不会拦截载入',
            room.id || null,
            '请对照图纸核对「外框尺寸（对齐图纸）」，必要时拖动房间或调整外框；确认对齐后可载入'
          )
        );
      }
    });
  }

  // 其余几何/墙段校验错误与警告（已在上方单独处理的 code 不重复输出）
  const handledCodes = {
    CHAIN_CLOSURE: true,
    INVALID_DIMENSION_CHAIN: true,
    ROOM_OVERLAP: true,
    ROOM_OUT_OF_BOUNDS: true,
    AREA_MISMATCH: true,
    AREA_UNDERCOVERAGE: true,
    ROOM_IN_CUTOUT: true,
    ROOM_OUTSIDE_OUTLINE: true,
    MISSING_DIMENSION_CHAIN: true,
  };
  geoErrors.forEach(function (entry) {
    const parsed = parseValidationEntry(entry);
    if (parsed.code && handledCodes[parsed.code]) return;
    const mapped = VALIDATION_ERROR_MAP[parsed.code] || [
      '几何/墙体校验未通过',
      '请核对相关房间与墙体数据后重试',
    ];
    let roomId = null;
    if (parsed.code === 'INVALID_ROOM' && parsed.detail) {
      const match = parsed.detail.match(/房间\s+([^\s]+)/);
      if (match && match[1]) roomId = match[1];
    }
    issues.push(
      makeIssue(
        'GEOMETRY_ERROR',
        'error',
        mapped[0] + (parsed.detail ? '：' + parsed.detail : ''),
        roomId,
        mapped[1]
      )
    );
  });
  geoWarnings.forEach(function (entry) {
    const parsed = parseValidationEntry(entry);
    if (parsed.code && handledCodes[parsed.code]) return;
    const mapped = VALIDATION_WARNING_MAP[parsed.code] || [
      '几何校验提示',
      '请人工核对相关几何数据',
    ];
    issues.push(
      makeIssue(
        parsed.code === 'WALL_DIAGONAL'
          ? 'WALL_WARNING'
          : parsed.code === 'NO_WALLS'
            ? 'NO_WALLS'
            : parsed.code === 'DUPLICATE_ROOM_ID'
              ? 'DUPLICATE_ROOM_ID'
              : 'GEOMETRY_WARNING',
        'warning',
        mapped[0] + (parsed.detail ? '：' + parsed.detail : ''),
        null,
        mapped[1]
      )
    );
  });

  // 双模型交叉校验差异
  const cross = crossCheck && typeof crossCheck === 'object' ? crossCheck : null;
  if (cross) {
    const diffs = Array.isArray(cross.diffs)
      ? cross.diffs
      : Array.isArray(cross.disagreements)
        ? cross.disagreements
        : [];
    diffs.forEach(function (diff) {
      const d = diff && typeof diff === 'object' ? diff : {};
      const field = typeof d.field === 'string' && d.field ? d.field : '未知字段';
      const severity = d.severity === 'low' ? 'info' : 'warning';
      let roomId = null;
      if (field.indexOf('rooms.') === 0) {
        const parts = field.split('.');
        if (parts.length >= 2 && parts[1]) roomId = parts[1];
      }
      issues.push(
        makeIssue(
          'CROSS_CHECK_DIFF',
          severity,
          '双模型交叉校验存在差异（' +
            field +
            '）：' +
            (d.message ? String(d.message) : '两次识别结果不一致'),
          roomId,
          '请对照原始平面图人工确认该项，或重新识别后再载入'
        )
      );
    });
    if (diffs.length === 0 && cross.agree === false) {
      issues.push(
        makeIssue(
          'CROSS_CHECK_DIFF',
          'warning',
          '双模型交叉校验结论为不一致，但未返回具体差异字段',
          null,
          '请人工核对两次识别结果，确认无误后再载入'
        )
      );
    }
  }

  // 疑似镜像
  let mirrorInfo = null;
  if (cross) {
    if (cross.mirror !== undefined && cross.mirror !== null) {
      if (typeof cross.mirror === 'string') {
        mirrorInfo = { mirror: cross.mirror, confidence: 0 };
      } else if (typeof cross.mirror === 'object') {
        mirrorInfo = cross.mirror;
      }
    }
    if (!mirrorInfo && cross.mirrorInfo && typeof cross.mirrorInfo === 'object') {
      mirrorInfo = cross.mirrorInfo;
    }
    if (
      !mirrorInfo &&
      cross.primary !== undefined &&
      cross.secondary !== undefined
    ) {
      try {
        mirrorInfo = detectMirror(cross.primary, cross.secondary);
      } catch (e) {
        mirrorInfo = null;
      }
    }
  }
  if (mirrorInfo && mirrorInfo.mirror) {
    const isHorizontal = mirrorInfo.mirror === 'horizontal';
    const dirText = isHorizontal ? '水平镜像（左右翻转）' : '垂直镜像（上下翻转）';
    const axisText = isHorizontal ? '宽度方向' : '深度方向';
    const conf =
      isFiniteNumber(mirrorInfo.confidence) && mirrorInfo.confidence > 0
        ? '，置信度 ' + Math.round(mirrorInfo.confidence * 100) + '%'
        : '';
    issues.push(
      makeIssue(
        'MIRROR_SUSPECT',
        'warning',
        '疑似' +
          dirText +
          '：第二模型识别的房间坐标与主模型关于外框' +
          axisText +
          '对称' +
          conf,
        null,
        '请核对平面图朝向与坐标原点，确认未发生镜像翻转；必要时补拍照片或手动调整房间位置'
      )
    );
  }

  // 低置信度
  let sourceConfidence = null;
  if (
    s.sources &&
    s.sources.floorplan &&
    s.sources.floorplan.confidence !== undefined
  ) {
    sourceConfidence = parseConfidence(s.sources.floorplan.confidence, 0.8);
  } else if (s.confidence !== undefined) {
    sourceConfidence = parseConfidence(s.confidence, 0.8);
  }
  let crossConfidence = null;
  if (cross && cross.confidence !== undefined) {
    crossConfidence = parseConfidence(
      cross.confidence,
      sourceConfidence === null ? 0.8 : sourceConfidence
    );
  }
  let baseConfidence = 0.8;
  if (sourceConfidence !== null && crossConfidence !== null) {
    baseConfidence = Math.min(sourceConfidence, crossConfidence);
  } else if (sourceConfidence !== null) {
    baseConfidence = sourceConfidence;
  } else if (crossConfidence !== null) {
    baseConfidence = crossConfidence;
  }
  const lowFields = [];
  if (cross && cross.fieldConfidence && typeof cross.fieldConfidence === 'object') {
    Object.keys(cross.fieldConfidence).forEach(function (field) {
      const value = parseConfidence(cross.fieldConfidence[field], 1);
      if (value < LOW_CONFIDENCE_THRESHOLD) lowFields.push({ field: field, value: value });
    });
  }
  if (baseConfidence < LOW_CONFIDENCE_THRESHOLD) {
    issues.push(
      makeIssue(
        'LOW_CONFIDENCE',
        'warning',
        '整体识别置信度较低（' +
          Math.round(baseConfidence * 100) +
          '%），房间尺寸可能存在偏差',
        null,
        '请人工核对每个房间的名称与尺寸，或补拍更清晰的平面图后重新识别'
      )
    );
  }
  lowFields.forEach(function (item) {
    let roomId = null;
    if (item.field.indexOf('rooms.') === 0) {
      const parts = item.field.split('.');
      if (parts.length >= 2 && parts[1]) roomId = parts[1];
    }
    issues.push(
      makeIssue(
        'LOW_CONFIDENCE',
        'warning',
        '字段 ' +
          item.field +
          ' 置信度较低（' +
          Math.round(item.value * 100) +
          '%），请勿直接采信',
        roomId,
        '请对照原始平面图确认 ' + item.field + ' 的数值或位置'
      )
    );
  });

  const stats = { errors: 0, warnings: 0, infos: 0 };
  let confidence = baseConfidence;
  issues.forEach(function (issue) {
    if (issue.severity === 'error') {
      stats.errors += 1;
      confidence -= 0.25;
    } else if (issue.severity === 'warning') {
      stats.warnings += 1;
      confidence -= 0.06;
    } else {
      stats.infos += 1;
      confidence -= 0.02;
    }
  });
  confidence = round4(Math.max(0.05, Math.min(1, confidence)));
  const hasError = stats.errors > 0;
  const readyToLoad =
    !hasError && geo.valid !== false && boundsValid && validRooms.length > 0;
  let summary;
  if (stats.errors > 0) {
    summary =
      '发现 ' +
      stats.errors +
      ' 项结构错误' +
      (stats.warnings > 0 ? '、' + stats.warnings + ' 项提示' : '') +
      '，请先修正结构错误再载入主场景';
  } else if (stats.warnings > 0) {
    summary =
      '可载入主场景；有 ' +
      stats.warnings +
      ' 项提示（不规则房型、房间重叠、近似矩形或尺寸链偏差不拦截载入，可按需微调）' +
      (stats.infos > 0 ? '（另有 ' + stats.infos + ' 项说明）' : '');
  } else if (stats.infos > 0) {
    summary = '可载入主场景，另有 ' + stats.infos + ' 项说明';
  } else {
    summary = '校验通过，可以载入主场景';
  }
  return {
    issues: issues,
    confidence: confidence,
    readyToLoad: readyToLoad,
    summary: summary,
    stats: stats,
  };
}

/* ------------------------------------------------------------------ */
/* 3. 房间编辑与边界拖动                                               */
/* ------------------------------------------------------------------ */

function segmentKey(wall) {
  if (!wall) return '';
  const a = [round2(wall.x1), round2(wall.y1)];
  const b = [round2(wall.x2), round2(wall.y2)];
  const firstIsSmaller =
    a[0] < b[0] || (a[0] === b[0] && a[1] <= b[1]);
  const p1 = firstIsSmaller ? a : b;
  const p2 = firstIsSmaller ? b : a;
  return p1[0] + ',' + p1[1] + ',' + p2[0] + ',' + p2[1];
}

/**
 * 依据当前 rooms 使用 buildWallSegments 重算派生墙段；同位置的旧墙段保留 openings。
 */
function rebuildDerivedWalls(spec) {
  const rooms = Array.isArray(spec.rooms) ? spec.rooms : [];
  if (rooms.length === 0) {
    spec.walls = [];
    return spec;
  }
  const existing = Array.isArray(spec.walls) ? spec.walls : [];
  const openingMap = {};
  existing.forEach(function (wall) {
    if (wall && Array.isArray(wall.openings) && wall.openings.length > 0) {
      openingMap[segmentKey(wall)] = clone(wall.openings);
    }
  });
  const segments = buildWallSegments({ rooms: rooms, bounds: spec.bounds });
  spec.walls = segments.map(function (seg) {
    const key = segmentKey(seg);
    return {
      x1: round2(seg.x1),
      y1: round2(seg.y1),
      x2: round2(seg.x2),
      y2: round2(seg.y2),
      exterior: !!seg.exterior,
      openings: openingMap[key] ? clone(openingMap[key]) : [],
    };
  });
  return spec;
}

/**
 * 修改单个房间的 name/x/y/width/depth，返回新的 SceneSpec（不修改入参）。
 * 尺寸类字段四舍五入到 2 位小数；几何变化后重算派生墙段。
 */
function applyRoomEdit(spec, roomId, patch) {
  const base = normalizeSceneSpec(spec);
  if (!roomId || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
    if (base.rooms.length > 0 && (!Array.isArray(base.walls) || base.walls.length === 0)) {
      rebuildDerivedWalls(base);
    }
    return base;
  }
  let found = false;
  let geometryChanged = false;
  base.rooms = base.rooms.map(function (room) {
    if (!room || room.id !== roomId) return room;
    found = true;
    const next = Object.assign({}, room);
    if (patch.name !== undefined && patch.name !== null) {
      const nextName = String(patch.name);
      if (nextName !== next.name) next.name = nextName;
    }
    ['x', 'y', 'width', 'depth'].forEach(function (field) {
      if (
        patch[field] === undefined ||
        patch[field] === null ||
        patch[field] === ''
      ) {
        return;
      }
      const n = Number(patch[field]);
      if (!isFinite(n)) return;
      const rounded = round2(n);
      if (rounded !== next[field]) {
        next[field] = rounded;
        geometryChanged = true;
      }
    });
    return next;
  });
  if (
    found &&
    (geometryChanged ||
      base.rooms.length > 0 && (!Array.isArray(base.walls) || base.walls.length === 0))
  ) {
    rebuildDerivedWalls(base);
  }
  return base;
}

function overlapLength(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

function isValidSize(value) {
  return round2(value) > 0;
}

function findAdjacentRooms(rooms, target, edge, tolerance) {
  const result = [];
  const targetTop = target.y + target.depth;
  const targetRight = target.x + target.width;
  rooms.forEach(function (room) {
    if (!room || room.id === target.id) return;
    if (
      !isFiniteNumber(room.x) ||
      !isFiniteNumber(room.y) ||
      !isFiniteNumber(room.width) ||
      !isFiniteNumber(room.depth) ||
      room.width <= 0 ||
      room.depth <= 0
    ) {
      return;
    }
    const roomTop = room.y + room.depth;
    const roomRight = room.x + room.width;
    if (edge === 'right') {
      if (
        Math.abs(room.x - targetRight) <= tolerance &&
        overlapLength(target.y, targetTop, room.y, roomTop) > OVERLAP_EPS
      ) {
        result.push(room);
      }
    } else if (edge === 'left') {
      if (
        Math.abs(roomRight - target.x) <= tolerance &&
        overlapLength(target.y, targetTop, room.y, roomTop) > OVERLAP_EPS
      ) {
        result.push(room);
      }
    } else if (edge === 'top') {
      if (
        Math.abs(room.y - targetTop) <= tolerance &&
        overlapLength(target.x, targetRight, room.x, roomRight) > OVERLAP_EPS
      ) {
        result.push(room);
      }
    } else if (edge === 'bottom') {
      if (
        Math.abs(roomTop - target.y) <= tolerance &&
        overlapLength(target.x, targetRight, room.x, roomRight) > OVERLAP_EPS
      ) {
        result.push(room);
      }
    }
  });
  return result;
}

/**
 * 拖动房间某条边到 newValue（世界坐标，米）：
 * - edge: 'left' | 'right' | 'top' | 'bottom'，newValue 为该边的新坐标；
 * - 若该边存在唯一相邻房间，则同步调整相邻房间对应边界，保持共边且不外扩外框；
 * - 若存在多个相邻房间（归属不唯一）或新值非法，返回 null；
 * - 不修改入参，成功时返回新的 SceneSpec 并重算派生墙段。
 */
function applyRoomResize(spec, roomId, edge, newValue) {
  const base = normalizeSceneSpec(spec);
  if (!roomId) return null;
  if (['left', 'right', 'top', 'bottom'].indexOf(edge) < 0) return null;
  const n = Number(newValue);
  if (!isFinite(n)) return null;
  const value = round2(n);
  const bounds = base.bounds;
  if (
    !bounds ||
    !(bounds.width > 0) ||
    !(bounds.depth > 0)
  ) {
    return null;
  }
  let target = null;
  for (let i = 0; i < base.rooms.length; i++) {
    if (base.rooms[i] && base.rooms[i].id === roomId) {
      target = base.rooms[i];
      break;
    }
  }
  if (!target) return null;
  if (
    !isFiniteNumber(target.x) ||
    !isFiniteNumber(target.y) ||
    !isFiniteNumber(target.width) ||
    !isFiniteNumber(target.depth)
  ) {
    return null;
  }
  const adjacencyTolerance = GEOM_EPS;
  const adjacentList = findAdjacentRooms(
    base.rooms,
    target,
    edge,
    adjacencyTolerance
  );
  if (adjacentList.length > 1) return null;
  const adjacent = adjacentList.length === 1 ? adjacentList[0] : null;

  if (edge === 'right') {
    const left = round2(target.x);
    const oldRight = round2(target.x + target.width);
    const maxRight = adjacent
      ? round2(adjacent.x + adjacent.width)
      : round2(bounds.width);
    if (value <= left + EDGE_MIN_SIZE - 1e-9) return null;
    if (value > maxRight + 1e-9) return null;
    if (value > bounds.width + 1e-9) return null;
    const newWidth = round2(value - left);
    if (!isValidSize(newWidth)) return null;
    if (adjacent) {
      const adjFar = round2(adjacent.x + adjacent.width);
      const newAdjWidth = round2(adjFar - value);
      if (!isValidSize(newAdjWidth)) return null;
      adjacent.x = value;
      adjacent.width = newAdjWidth;
    }
    target.width = newWidth;
    if (oldRight === value && !adjacent) {
      // 新边与原边一致，仍返回新的归一化对象
    }
  } else if (edge === 'left') {
    const right = round2(target.x + target.width);
    const minLeft = adjacent ? round2(adjacent.x) : 0;
    if (value < minLeft - 1e-9) return null;
    if (value < -1e-9) return null;
    if (value >= right - EDGE_MIN_SIZE + 1e-9) return null;
    const newWidth = round2(right - value);
    if (!isValidSize(newWidth)) return null;
    if (adjacent) {
      const newAdjWidth = round2(value - adjacent.x);
      if (!isValidSize(newAdjWidth)) return null;
      adjacent.width = newAdjWidth;
    }
    target.x = value;
    target.width = newWidth;
  } else if (edge === 'top') {
    const bottom = round2(target.y);
    const maxTop = adjacent
      ? round2(adjacent.y + adjacent.depth)
      : round2(bounds.depth);
    if (value <= bottom + EDGE_MIN_SIZE - 1e-9) return null;
    if (value > maxTop + 1e-9) return null;
    if (value > bounds.depth + 1e-9) return null;
    const newDepth = round2(value - bottom);
    if (!isValidSize(newDepth)) return null;
    if (adjacent) {
      const adjTop = round2(adjacent.y + adjacent.depth);
      const newAdjDepth = round2(adjTop - value);
      if (!isValidSize(newAdjDepth)) return null;
      adjacent.y = value;
      adjacent.depth = newAdjDepth;
    }
    target.depth = newDepth;
  } else if (edge === 'bottom') {
    const top = round2(target.y + target.depth);
    const minBottom = adjacent ? round2(adjacent.y) : 0;
    if (value < minBottom - 1e-9) return null;
    if (value < -1e-9) return null;
    if (value >= top - EDGE_MIN_SIZE + 1e-9) return null;
    const newDepth = round2(top - value);
    if (!isValidSize(newDepth)) return null;
    if (adjacent) {
      const newAdjDepth = round2(value - adjacent.y);
      if (!isValidSize(newAdjDepth)) return null;
      adjacent.depth = newAdjDepth;
    }
    target.y = value;
    target.depth = newDepth;
  }

  rebuildDerivedWalls(base);
  return base;
}

/**
 * 自由拖动单个房间的某条边（世界坐标，米）：
 * - edge: 'left' | 'right' | 'top' | 'bottom'，newValue 为该边的新坐标；
 * - 直接修改该房间自身边界，不要求唯一相邻房间、不联动其他房间、不夹取外框，
 *   因此可以自由形成重叠/不规则/越界布局（后续由警告提示，不拦截载入）；
 * - 结果四舍五入到 2 位小数，最小宽深 0.05 m；
 * - 不修改入参，成功时返回新的 SceneSpec 并重算派生墙段。
 */
function applyRoomResizeFree(spec, roomId, edge, newValue) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  if (!roomId) return null;
  if (['left', 'right', 'top', 'bottom'].indexOf(edge) < 0) return null;
  const n = Number(newValue);
  if (!isFinite(n)) return null;
  const value = round2(n);
  const base = normalizeSceneSpec(spec);
  let target = null;
  for (let i = 0; i < base.rooms.length; i++) {
    if (base.rooms[i] && base.rooms[i].id === roomId) {
      target = base.rooms[i];
      break;
    }
  }
  if (!target) return null;
  if (
    !isFiniteNumber(target.x) ||
    !isFiniteNumber(target.y) ||
    !isFiniteNumber(target.width) ||
    !isFiniteNumber(target.depth)
  ) {
    return null;
  }
  if (edge === 'right') {
    const left = round2(target.x);
    let width = round2(value - left);
    if (width < FREE_EDGE_MIN_SIZE) width = FREE_EDGE_MIN_SIZE;
    target.width = width;
  } else if (edge === 'left') {
    const right = round2(target.x + target.width);
    let width = round2(right - value);
    if (width < FREE_EDGE_MIN_SIZE) {
      width = FREE_EDGE_MIN_SIZE;
      target.x = round2(right - width);
    } else {
      target.x = value;
    }
    target.width = width;
  } else if (edge === 'top') {
    const bottom = round2(target.y);
    let depth = round2(value - bottom);
    if (depth < FREE_EDGE_MIN_SIZE) depth = FREE_EDGE_MIN_SIZE;
    target.depth = depth;
  } else if (edge === 'bottom') {
    const top = round2(target.y + target.depth);
    let depth = round2(top - value);
    if (depth < FREE_EDGE_MIN_SIZE) {
      depth = FREE_EDGE_MIN_SIZE;
      target.y = round2(top - depth);
    } else {
      target.y = value;
    }
    target.depth = depth;
  }
  rebuildDerivedWalls(base);
  return base;
}

module.exports = {
  detectMirror,
  buildAmbiguityReport,
  applyRoomEdit,
  applyRoomResize,
  applyRoomResizeFree,
  rebuildDerivedWalls,
};
