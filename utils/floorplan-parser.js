'use strict';

/**
 * 平面图识别结果解析与几何自洽校验（Phase 1 / P1-1 ~ P1-3）
 * -------------------------------------------------------------
 * 纯确定性函数，不做任何 VLM / 网络调用；不依赖 Node 内置模块。
 * - normalizeRawFloorplan(raw): VLM JSON -> 2 位小数 SceneSpec
 * - validateGeometry(spec): 尺寸链闭合 / 面积 / 重叠 / 越界 / 墙段校验
 * - crossCheckResults(primary, secondary): 双模型字段级 diff 与置信度降级
 * - alignRoomsToBounds(spec): 以图纸外框 bounds 为最大外接矩形基准（ground-truth anchor），
 *   当房间与缺角整体相对外框呈系统性等比缩小/偏移时，将 room+cutout 一起对齐；
 *   若布局与外框比例明显不符，则保持原样不做强行拉伸。
 * - cutouts: 外框内但不属于房子的室外缺角/凹口；铺满只补室内空隙，绝不填缺角。
 */
const { createSceneSpec, parseConfidence } = require('./scene-spec');
const { buildWallSegments } = require('./floorplan');
const outlineLib = require('./floorplan-outline');

const GEOM_EPS = 0.01; // 1cm：尺寸链闭合与越界容差
const OVERLAP_EPS = 0.005; // 0.5cm：相邻共边允许
const AREA_EPS = 0.01; // 0.01 m²
const AREA_DEFICIT_RATIO = 0.2; // 允许 <=20% 未分区/井道/退台面积
const DEFAULT_ROOM_COLORS = ['#e6f0fa', '#f6e7d7', '#f1e8f7', '#f8eedb', '#e3f4f1', '#edf2e4'];
const FURNITURE_SOURCES = ['preset', 'photo', 'video', 'manual'];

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

function toNumber(value) {
  if (typeof value === 'number') return isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return isFinite(n) ? n : null;
  }
  return null;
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

function parseRawInput(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    let text = raw.trim();
    if (text.indexOf('```') === 0) {
      text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
    }
    try {
      value = JSON.parse(text);
    } catch (e) {
      value = null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value;
}

function normalizeOpenings(openings) {
  if (!Array.isArray(openings)) return [];
  return openings
    .filter(function (item) {
      return item && typeof item === 'object';
    })
    .map(function (item) {
      const offset = toNumber(item.offset);
      const width = toNumber(item.width);
      const height = toNumber(item.height);
      return {
        type: typeof item.type === 'string' && item.type ? item.type : 'door',
        offset: round2(offset === null ? 0 : offset),
        width: round2(width === null ? 0 : width),
        height: round2(height === null ? 0 : height),
      };
    });
}

function normalizeRawRooms(rawRooms) {
  if (!Array.isArray(rawRooms)) return [];
  const rooms = [];
  rawRooms.forEach(function (room, index) {
    if (!room || typeof room !== 'object') return;
    const x = toNumber(room.x);
    const y = toNumber(room.y);
    const width = toNumber(room.width);
    const depth = toNumber(
      room.depth !== undefined
        ? room.depth
        : room.height !== undefined
          ? room.height
          : room.d
    );
    if (x === null || y === null || width === null || depth === null) return;
    rooms.push({
      id:
        typeof room.id === 'string' && room.id
          ? room.id
          : 'room-' + (index + 1),
      // 模型显式给出的空字符串（如不认识的电梯井/门廊）必须保留为空；
      // 仅当 name 缺失或不是字符串时才回退为“房间 N”。
      name:
        typeof room.name === 'string'
          ? room.name
          : '房间 ' + (index + 1),
      x: round2(x),
      y: round2(y),
      width: round2(width),
      depth: round2(depth),
      color:
        typeof room.color === 'string' && room.color
          ? room.color
          : DEFAULT_ROOM_COLORS[index % DEFAULT_ROOM_COLORS.length],
    });
  });
  return rooms;
}

function normalizeRawWalls(rawWalls, rooms) {
  if (Array.isArray(rawWalls) && rawWalls.length > 0) {
    const walls = [];
    rawWalls.forEach(function (wall) {
      if (!wall || typeof wall !== 'object') return;
      let x1 = null;
      let y1 = null;
      let x2 = null;
      let y2 = null;
      if (wall.start && wall.end) {
        x1 = toNumber(wall.start.x);
        y1 = toNumber(wall.start.y);
        x2 = toNumber(wall.end.x);
        y2 = toNumber(wall.end.y);
      } else if (wall.from && wall.to) {
        x1 = toNumber(wall.from.x);
        y1 = toNumber(wall.from.y);
        x2 = toNumber(wall.to.x);
        y2 = toNumber(wall.to.y);
      } else {
        x1 = toNumber(wall.x1 !== undefined ? wall.x1 : wall.x);
        y1 = toNumber(wall.y1 !== undefined ? wall.y1 : wall.y);
        x2 = toNumber(wall.x2);
        y2 = toNumber(wall.y2);
      }
      if (x1 === null || y1 === null || x2 === null || y2 === null) return;
      walls.push({
        x1: round2(x1),
        y1: round2(y1),
        x2: round2(x2),
        y2: round2(y2),
        exterior: !!wall.exterior,
        openings: normalizeOpenings(wall.openings),
      });
    });
    if (walls.length > 0) return walls;
  }
  if (rooms.length > 0) {
    return buildWallSegments({ rooms: rooms }).map(function (seg) {
      return {
        x1: round2(seg.x1),
        y1: round2(seg.y1),
        x2: round2(seg.x2),
        y2: round2(seg.y2),
        exterior: !!seg.exterior,
        openings: [],
      };
    });
  }
  return [];
}

function numberList(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const nums = [];
  for (let i = 0; i < list.length; i++) {
    const n = toNumber(list[i]);
    if (n === null) return null;
    nums.push(round2(n));
  }
  return nums;
}

function diffPositions(positions, implicitZero) {
  let points = positions;
  if (implicitZero && points.length > 0 && points[0] > 1e-9) {
    points = [0].concat(points);
  }
  const segments = [];
  for (let i = 1; i < points.length; i++) {
    segments.push(round2(points[i] - points[i - 1]));
  }
  return segments;
}

/**
 * 将多种尺寸链表示统一成“分段长度数组”。
 * 支持：
 *   [2.3, 0.65, 2.65, 3.3, 0.9]          // 分段
 *   [0, 2.3, 2.95, 5.6, 8.9, 9.8]        // 绝对坐标（含 0）
 *   [2.3, 2.95, 5.6, 8.9, 9.8]           // 绝对坐标（隐含 0 起点）
 *   { segments: [...] } / { positions: [...] }
 */
function parseChainEntry(value, target) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'string') {
    const n = toNumber(value);
    return n === null ? null : [round2(n)];
  }
  if (Array.isArray(value)) {
    const list = numberList(value);
    if (!list) return null;
    if (list.length === 1) return [list[0]];
    let monotonic = true;
    for (let i = 1; i < list.length; i++) {
      if (list[i] < list[i - 1] - 1e-9) {
        monotonic = false;
        break;
      }
    }
    const last = list[list.length - 1];
    if (monotonic && target > 0 && Math.abs(last - target) <= GEOM_EPS + 0.001) {
      return diffPositions(list, true);
    }
    if (monotonic && Math.abs(list[0]) <= 1e-9) {
      return diffPositions(list, false);
    }
    return list;
  }
  if (typeof value === 'object') {
    const segmentKeys = ['segments', 'values', 'lengths', 'parts', 'chain'];
    for (let i = 0; i < segmentKeys.length; i++) {
      if (value[segmentKeys[i]] !== undefined) {
        const segs = numberList(value[segmentKeys[i]]);
        return segs;
      }
    }
    const positionKeys = ['positions', 'points', 'coords'];
    for (let i = 0; i < positionKeys.length; i++) {
      if (value[positionKeys[i]] !== undefined) {
        const positions = numberList(value[positionKeys[i]]);
        if (!positions) return null;
        if (positions.length === 1) return [positions[0]];
        const last = positions[positions.length - 1];
        const implicitZero =
          target > 0 &&
          Math.abs(last - target) <= GEOM_EPS + 0.001 &&
          positions[0] > 1e-9;
        return diffPositions(positions, implicitZero);
      }
    }
    if (value.total !== undefined) {
      const total = toNumber(value.total);
      return total === null ? null : [round2(total)];
    }
    if (value.value !== undefined) return parseChainEntry(value.value, target);
  }
  return null;
}

function normalizeDimensionChain(rawChain, width, depth) {
  if (!rawChain || typeof rawChain !== 'object') return null;
  let xValue;
  let yValue;
  if (Array.isArray(rawChain)) {
    xValue = rawChain;
  } else {
    if (rawChain.xSegments !== undefined) xValue = { segments: rawChain.xSegments };
    else if (rawChain.x_segments !== undefined) xValue = { segments: rawChain.x_segments };
    else if (rawChain.widthSegments !== undefined) xValue = { segments: rawChain.widthSegments };
    else if (rawChain.x !== undefined) xValue = rawChain.x;
    else if (rawChain.width !== undefined) xValue = rawChain.width;
    else if (rawChain.horizontal !== undefined) xValue = rawChain.horizontal;

    if (rawChain.ySegments !== undefined) yValue = { segments: rawChain.ySegments };
    else if (rawChain.y_segments !== undefined) yValue = { segments: rawChain.y_segments };
    else if (rawChain.depthSegments !== undefined) yValue = { segments: rawChain.depthSegments };
    else if (rawChain.y !== undefined) yValue = rawChain.y;
    else if (rawChain.depth !== undefined) yValue = rawChain.depth;
    else if (rawChain.vertical !== undefined) yValue = rawChain.vertical;
  }
  const chain = {};
  const xSegments = parseChainEntry(xValue, width);
  if (xSegments && xSegments.length > 0) chain.x = xSegments;
  const ySegments = parseChainEntry(yValue, depth);
  if (ySegments && ySegments.length > 0) chain.y = ySegments;
  return Object.keys(chain).length > 0 ? chain : null;
}

/**
 * VLM JSON -> 归一化 SceneSpec（全部尺寸保留 2 位小数）。
 * 输入无效时不抛错，返回带 errors 的 SceneSpec（sources.floorplan.status='needs_review'）。
 */
function normalizeRawFloorplan(raw, options) {
  const src = parseRawInput(raw);
  let rooms = normalizeRawRooms(src.rooms !== undefined ? src.rooms : src.room);
  const boundsRaw =
    src.bounds && typeof src.bounds === 'object' ? src.bounds : {};
  // 阶段 1 得到的外轮廓多边形是第一真值：bounds 与 cutouts 均从它派生
  const rawOutline =
    src.outline !== undefined
      ? src.outline
      : src.boundary !== undefined
        ? src.boundary
        : src.exteriorPolygon;
  const outlineInfo = rawOutline ? outlineLib.normalizeOutline(rawOutline, boundsRaw) : null;
  const outlineValid = !!(outlineInfo && outlineInfo.valid);
  let width = toNumber(boundsRaw.width !== undefined ? boundsRaw.width : src.width);
  let depth = toNumber(
    boundsRaw.depth !== undefined
      ? boundsRaw.depth
      : boundsRaw.breadth !== undefined
        ? boundsRaw.breadth
        : src.depth
  );
  let height = toNumber(boundsRaw.height !== undefined ? boundsRaw.height : src.height);
  if (width === null && rooms.length > 0) {
    width = rooms.reduce(function (max, room) {
      return Math.max(max, room.x + room.width);
    }, 0);
  }
  if (depth === null && rooms.length > 0) {
    depth = rooms.reduce(function (max, room) {
      return Math.max(max, room.y + room.depth);
    }, 0);
  }
  if (width === null) width = 0;
  if (depth === null) depth = 0;
  if (height === null || height <= 0) height = 2.9;
  const bounds = outlineValid
    ? {
        width: outlineInfo.bounds.width,
        depth: outlineInfo.bounds.depth,
        height: outlineInfo.bounds.height,
      }
    : {
        width: round2(width),
        depth: round2(depth),
        height: round2(height),
      };
  if (outlineValid && (outlineInfo.shiftX !== 0 || outlineInfo.shiftY !== 0)) {
    rooms = rooms.map(function (room) {
      return Object.assign({}, room, {
        x: round2(room.x + outlineInfo.shiftX),
        y: round2(room.y + outlineInfo.shiftY),
      });
    });
  }
  const walls = normalizeRawWalls(src.walls !== undefined ? src.walls : src.wallSegments, rooms);
  const rawCutouts =
    src.cutouts !== undefined
      ? src.cutouts
      : src.exclusions !== undefined
        ? src.exclusions
        : src.notches;
  const cutouts = outlineValid
    ? outlineLib.outlineToCutouts(outlineInfo.points, bounds)
    : normalizeCutouts(rawCutouts, bounds);
  const chain = normalizeDimensionChain(
    src.dimensionChain !== undefined
      ? src.dimensionChain
      : src.dimension_chain !== undefined
        ? src.dimension_chain
        : src.chains,
    bounds.width,
    bounds.depth
  );
  const sourceFloorplan =
    src.sources && src.sources.floorplan && typeof src.sources.floorplan === 'object'
      ? src.sources.floorplan
      : {};
  const confidenceRaw =
    src.confidence !== undefined ? src.confidence : sourceFloorplan.confidence;
  const confidence =
    confidenceRaw !== undefined ? parseConfidence(confidenceRaw, 0.8) : 0.8;
  const parsedAt =
    typeof src.parsedAt === 'string'
      ? src.parsedAt
      : typeof sourceFloorplan.parsedAt === 'string'
        ? sourceFloorplan.parsedAt
        : new Date().toISOString();
  const spec = createSceneSpec({
    sources: {
      floorplan: {
        status: typeof src.status === 'string' ? src.status : 'parsed',
        confidence: confidence,
        parsedAt: parsedAt,
        assetId:
          typeof src.assetId === 'string'
            ? src.assetId
            : sourceFloorplan.assetId || null,
      },
    },
    bounds: bounds,
    rooms: rooms,
    walls: walls,
    cutouts: cutouts,
    outline: outlineValid ? outlineInfo.points : [],
  });
  if (chain) spec.dimensionChain = chain;
  if (src.meta && typeof src.meta === 'object') spec.meta = clone(src.meta);
  if (Array.isArray(src.furniture)) {
    // 复用 SceneSpec 的家具归一化，保证结构化输出契约一致
    const normalized = createSceneSpec(
      Object.assign({}, spec, { furniture: src.furniture })
    );
    spec.furniture = normalized.furniture;
  }
  let output = reconcileOutline(spec).spec;
  const geometry = validateGeometry(output);
  output.sources.floorplan.status = geometry.valid ? 'validated' : 'needs_review';
  if (options && options.alignBounds === true) {
    output = alignRoomsToBounds(output, options).spec;
  }
  if (options && options.fillGaps === true) {
    const filled = fillFloorplanGaps(output, options);
    return filled.spec;
  }
  return output;
}

function chainEntryFor(chain, axis) {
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

/**
 * 几何自洽校验（P1-2）。
 * 返回 { valid, errors, warnings, metrics: { chainError, areaError, overlapCount, wallCount } }
 */
function validateGeometry(spec) {
  const errors = [];
  const warnings = [];
  const metrics = { chainError: 0, areaError: 0, overlapCount: 0, wallCount: 0 };
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return {
      valid: false,
      errors: ['INVALID_SPEC: 需要 SceneSpec 或户型对象'],
      warnings: [],
      metrics: metrics,
    };
  }
  const bounds = spec.bounds && typeof spec.bounds === 'object' ? spec.bounds : null;
  const boundsValid = !!(
    bounds &&
    isFiniteNumber(bounds.width) &&
    isFiniteNumber(bounds.depth) &&
    bounds.width > 0 &&
    bounds.depth > 0
  );
  if (!boundsValid) {
    errors.push('INVALID_BOUNDS: bounds.width/depth 需为正有限数');
  }
  const roomsRaw = Array.isArray(spec.rooms) ? spec.rooms : [];
  if (roomsRaw.length === 0) {
    errors.push('NO_ROOMS: 缺少房间分区');
  }
  const validRooms = [];
  const seenIds = {};
  roomsRaw.forEach(function (room, index) {
    const tag = room && room.id ? room.id : '#' + index;
    if (!room || typeof room !== 'object') {
      errors.push('INVALID_ROOM: rooms[' + index + '] 不是对象');
      return;
    }
    const coordsOk =
      isFiniteNumber(room.x) &&
      isFiniteNumber(room.y) &&
      isFiniteNumber(room.width) &&
      isFiniteNumber(room.depth);
    if (!coordsOk) {
      errors.push('INVALID_ROOM: 房间 ' + tag + ' 坐标/尺寸非有限数');
      return;
    }
    if (room.width <= 0 || room.depth <= 0) {
      errors.push('INVALID_ROOM: 房间 ' + tag + ' 宽深需大于 0');
      return;
    }
    if (room.id && seenIds[room.id]) {
      errors.push('DUPLICATE_ROOM_ID: 房间 id 重复 ' + room.id);
    }
    if (room.id) seenIds[room.id] = true;
    if (boundsValid) {
      const overflow = Math.max(
        0,
        -room.x,
        -room.y,
        room.x + room.width - bounds.width,
        room.y + room.depth - bounds.depth
      );
      if (overflow > GEOM_EPS) {
        warnings.push(
          'ROOM_OUT_OF_BOUNDS: 房间 ' +
            tag +
            ' 超出外框 ' +
            round4(overflow) +
            ' m'
        );
      }
    }
    validRooms.push(room);
  });

  // 重叠检测（相邻共边允许）
  for (let i = 0; i < validRooms.length; i++) {
    for (let j = i + 1; j < validRooms.length; j++) {
      const a = validRooms[i];
      const b = validRooms[j];
      const overlapX =
        Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY =
        Math.min(a.y + a.depth, b.y + b.depth) - Math.max(a.y, b.y);
      if (overlapX > OVERLAP_EPS && overlapY > OVERLAP_EPS) {
        metrics.overlapCount += 1;
        warnings.push(
          'ROOM_OVERLAP: 房间 ' +
            (a.id || '#' + i) +
            ' 与 ' +
            (b.id || '#' + j) +
            ' 重叠 ' +
            round4(overlapX * overlapY) +
            ' m²'
        );
      }
    }
  }

  // 面积自洽：以「室内面积 = 外框面积 - 室外缺角面积」为基准，
  // 非矩形轮廓的井道/退台允许 <=20% 未分区空间
  const totalRoomArea = validRooms.reduce(function (sum, room) {
    return sum + room.width * room.depth;
  }, 0);
  const cutouts = normalizeCutouts(spec.cutouts, boundsValid ? bounds : null);
  const outlineInfo = outlineLib.normalizeOutline(spec.outline, boundsValid ? bounds : null);
  const outlineValid = outlineInfo.valid;
  if (boundsValid) {
    const boundsArea = bounds.width * bounds.depth;
    const cutoutArea = outlineValid
      ? Math.max(0, boundsArea - outlineInfo.area)
      : cutouts.reduce(function (sum, c) {
          return sum + rectArea(c);
        }, 0);
    const interiorArea = outlineValid
      ? outlineInfo.area
      : Math.max(0, boundsArea - cutoutArea);
    metrics.areaError = round4(Math.abs(totalRoomArea - interiorArea));
    const diff = totalRoomArea - interiorArea;
    if (diff > AREA_EPS) {
      warnings.push(
        'AREA_MISMATCH: 房间总面积 ' +
          round4(totalRoomArea) +
          ' m² 超过室内面积 ' +
          round4(interiorArea) +
          ' m²'
      );
    } else if (diff < -AREA_EPS) {
      const deficit = -diff;
      if (deficit > interiorArea * AREA_DEFICIT_RATIO + AREA_EPS) {
        warnings.push(
          'AREA_MISMATCH: 房间总面积 ' +
            round4(totalRoomArea) +
            ' m² 与室内面积 ' +
            round4(interiorArea) +
            ' m² 相差 ' +
            round4(deficit) +
            ' m²（超过 ' +
            Math.round(AREA_DEFICIT_RATIO * 100) +
            '% 容差）'
        );
      } else {
        warnings.push(
          'AREA_UNDERCOVERAGE: 未分区/井道/退台面积 ' +
            round4(deficit) +
            ' m²（占室内 ' +
            round4((deficit / interiorArea) * 100) +
            '%），在容差内'
        );
      }
    }
    // 房间侵入室外缺角（仅提示，不拦截载入）
    if (outlineValid) {
      for (let j = 0; j < validRooms.length; j++) {
        const room = validRooms[j];
        const inside = outlineLib.rectPolygonIntersectionArea(room, outlineInfo.points);
        const outside = rectArea(room) - inside;
        if (outside > 0.05) {
          warnings.push(
            'ROOM_OUTSIDE_OUTLINE: 房间 ' +
              (room.id || '#' + j) +
              ' 有 ' +
              round4(outside) +
              ' m² 落在外墙轮廓之外'
          );
        }
      }
    } else {
      for (let i = 0; i < cutouts.length; i++) {
        for (let j = 0; j < validRooms.length; j++) {
          const inter = rectIntersection(validRooms[j], cutouts[i]);
          if (inter && rectArea(inter) > 0.05) {
            warnings.push(
              'ROOM_IN_CUTOUT: 房间 ' +
                (validRooms[j].id || '#' + j) +
                ' 侵入室外缺角 ' +
                round4(rectArea(inter)) +
                ' m²'
            );
          }
        }
      }
    }
  }

  // 尺寸链闭合
  const chain =
    spec.dimensionChain !== undefined
      ? spec.dimensionChain
      : spec.floorplan && typeof spec.floorplan === 'object'
        ? spec.floorplan.dimensionChain
        : undefined;
  let chainAxisChecked = 0;
  if (chain && typeof chain === 'object') {
    const axes = [
      { axis: 'x', target: boundsValid ? bounds.width : 0 },
      { axis: 'y', target: boundsValid ? bounds.depth : 0 },
    ];
    axes.forEach(function (item) {
      const entry = chainEntryFor(chain, item.axis);
      if (entry === undefined) return;
      chainAxisChecked += 1;
      const segments = parseChainEntry(entry, item.target);
      if (!segments || segments.length === 0) {
        warnings.push('INVALID_DIMENSION_CHAIN: ' + item.axis + ' 尺寸链格式无效');
        return;
      }
      const sum = round4(
        segments.reduce(function (acc, value) {
          return acc + value;
        }, 0)
      );
      if (!boundsValid) return;
      const err = round4(Math.abs(sum - item.target));
      if (err > metrics.chainError) metrics.chainError = err;
      if (err > GEOM_EPS) {
        warnings.push(
          'CHAIN_CLOSURE: ' +
            item.axis +
            ' 尺寸链之和 ' +
            sum +
            ' m ≠ 外框 ' +
            item.target +
            ' m（差 ' +
            err +
            ' m）'
        );
      }
    });
    if (chainAxisChecked === 0) {
      warnings.push('MISSING_DIMENSION_CHAIN: 未提供尺寸链');
    } else if (chainAxisChecked < 2) {
      warnings.push('MISSING_DIMENSION_CHAIN: 仅提供单轴尺寸链');
    }
  } else {
    warnings.push('MISSING_DIMENSION_CHAIN: 未提供尺寸链');
  }

  // 墙段非退化
  const walls = Array.isArray(spec.walls) ? spec.walls : [];
  metrics.wallCount = walls.length;
  if (!Array.isArray(spec.walls) || walls.length === 0) {
    warnings.push('NO_WALLS: 缺少墙段');
  }
  walls.forEach(function (wall, index) {
    if (
      !wall ||
      typeof wall !== 'object' ||
      !isFiniteNumber(wall.x1) ||
      !isFiniteNumber(wall.y1) ||
      !isFiniteNumber(wall.x2) ||
      !isFiniteNumber(wall.y2)
    ) {
      errors.push('WALL_INVALID: walls[' + index + '] 端点无效');
      return;
    }
    const dx = wall.x2 - wall.x1;
    const dy = wall.y2 - wall.y1;
    const length = Math.sqrt(dx * dx + dy * dy);
    if (length <= OVERLAP_EPS) {
      errors.push('WALL_DEGENERATE: walls[' + index + '] 长度为 0');
    } else if (Math.abs(dx) > OVERLAP_EPS && Math.abs(dy) > OVERLAP_EPS) {
      warnings.push('WALL_DIAGONAL: walls[' + index + '] 非水平/垂直墙段');
    }
  });

  return {
    valid: errors.length === 0,
    errors: errors,
    warnings: warnings,
    metrics: metrics,
  };
}

function readInputConfidence(input, fallback) {
  let value = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input.trim());
    } catch (e) {
      value = null;
    }
  }
  if (!value || typeof value !== 'object') return fallback;
  if (
    value.sources &&
    value.sources.floorplan &&
    value.sources.floorplan.confidence !== undefined
  ) {
    return parseConfidence(value.sources.floorplan.confidence, fallback);
  }
  if (value.confidence !== undefined) {
    return parseConfidence(value.confidence, fallback);
  }
  return fallback;
}

function wallKey(wall) {
  const firstIsSmaller =
    wall.x1 < wall.x2 || (wall.x1 === wall.x2 && wall.y1 <= wall.y2);
  const p1 = firstIsSmaller ? [wall.x1, wall.y1] : [wall.x2, wall.y2];
  const p2 = firstIsSmaller ? [wall.x2, wall.y2] : [wall.x1, wall.y1];
  return (
    [round2(p1[0]), round2(p1[1]), round2(p2[0]), round2(p2[1])].join(',') +
    ':' +
    (wall.exterior ? '1' : '0')
  );
}

/**
 * 双模型交叉校验（P1-1）：输出字段级 diff 与置信度降级建议。
 */
function crossCheckResults(primary, secondary, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const tolerance = isFiniteNumber(opts.tolerance) ? opts.tolerance : 0.01;
  const primaryConfidence = readInputConfidence(primary, 0.8);
  const secondaryConfidence = readInputConfidence(secondary, 0.8);
  const primarySpec = normalizeRawFloorplan(primary);
  const secondarySpec = normalizeRawFloorplan(secondary);
  const diffs = [];

  function addDiff(field, category, primaryValue, secondaryValue, extra) {
    const detail = extra || {};
    diffs.push({
      field: field,
      path: field,
      category: category,
      primary: primaryValue === undefined ? null : primaryValue,
      secondary: secondaryValue === undefined ? null : secondaryValue,
      delta: isFiniteNumber(detail.delta) ? round4(detail.delta) : null,
      severity: detail.severity || 'medium',
      message: detail.message || field + ' 不一致',
    });
  }

  function compareNumber(field, category, primaryValue, secondaryValue, highThreshold) {
    const p = isFiniteNumber(primaryValue) ? round2(primaryValue) : null;
    const s = isFiniteNumber(secondaryValue) ? round2(secondaryValue) : null;
    if (p === null || s === null) {
      if (p !== s) {
        addDiff(field, category, p, s, {
          severity: 'high',
          message: field + ' 存在缺失或非法数值',
        });
      }
      return;
    }
    const delta = Math.abs(p - s);
    if (delta > tolerance) {
      addDiff(field, category, p, s, {
        delta: delta,
        severity: delta >= (highThreshold || 0.2) ? 'high' : 'medium',
        message: field + ' 偏差 ' + round4(delta) + ' m',
      });
    }
  }

  // bounds
  ['width', 'depth', 'height'].forEach(function (axis) {
    const pValue =
      primarySpec.bounds && isFiniteNumber(primarySpec.bounds[axis])
        ? primarySpec.bounds[axis]
        : null;
    const sValue =
      secondarySpec.bounds && isFiniteNumber(secondarySpec.bounds[axis])
        ? secondarySpec.bounds[axis]
        : null;
    if (axis === 'height' && pValue === sValue) return;
    compareNumber('bounds.' + axis, 'bounds', pValue, sValue, 0.2);
  });

  // rooms：按 id -> name -> index 匹配
  const pRooms = primarySpec.rooms;
  const sRooms = secondarySpec.rooms;
  const pToS = pRooms.map(function () {
    return -1;
  });
  const usedSecondary = sRooms.map(function () {
    return false;
  });
  function matchRooms(predicate) {
    for (let i = 0; i < pRooms.length; i++) {
      if (pToS[i] >= 0) continue;
      for (let j = 0; j < sRooms.length; j++) {
        if (usedSecondary[j]) continue;
        if (predicate(pRooms[i], sRooms[j], i, j)) {
          pToS[i] = j;
          usedSecondary[j] = true;
          break;
        }
      }
    }
  }
  matchRooms(function (p, s) {
    return p.id === s.id;
  });
  matchRooms(function (p, s) {
    return !!p.name && p.name === s.name;
  });
  for (let i = 0; i < pRooms.length; i++) {
    if (pToS[i] < 0 && i < sRooms.length && !usedSecondary[i]) {
      pToS[i] = i;
      usedSecondary[i] = true;
    }
  }
  const matchedCount = pToS.filter(function (index) {
    return index >= 0;
  }).length;
  pRooms.forEach(function (pRoom, i) {
    const j = pToS[i];
    if (j < 0) {
      addDiff(
        'rooms.' + pRoom.id,
        'rooms',
        { id: pRoom.id, name: pRoom.name, x: pRoom.x, y: pRoom.y, width: pRoom.width, depth: pRoom.depth },
        null,
        { severity: 'high', message: '第二模型缺少房间 ' + (pRoom.name || pRoom.id) }
      );
      return;
    }
    const sRoom = sRooms[j];
    if (pRoom.name !== sRoom.name) {
      addDiff(
        'rooms.' + pRoom.id + '.name',
        'rooms',
        pRoom.name,
        sRoom.name,
        { severity: 'low', message: '房间名称不一致' }
      );
    }
    ['x', 'y', 'width', 'depth'].forEach(function (field) {
      compareNumber(
        'rooms.' + pRoom.id + '.' + field,
        'rooms',
        pRoom[field],
        sRoom[field],
        0.2
      );
    });
  });
  sRooms.forEach(function (sRoom, j) {
    if (usedSecondary[j]) return;
    addDiff(
      'rooms.' + sRoom.id,
      'rooms',
      null,
      { id: sRoom.id, name: sRoom.name, x: sRoom.x, y: sRoom.y, width: sRoom.width, depth: sRoom.depth },
      { severity: 'high', message: '第二模型多出房间 ' + (sRoom.name || sRoom.id) }
    );
  });

  // dimensionChain
  const pChainRaw = primarySpec.dimensionChain;
  const sChainRaw = secondarySpec.dimensionChain;
  ['x', 'y'].forEach(function (axis) {
    const pEntry = chainEntryFor(pChainRaw, axis);
    const sEntry = chainEntryFor(sChainRaw, axis);
    if (pEntry === undefined && sEntry === undefined) return;
    const target =
      axis === 'x'
        ? primarySpec.bounds && primarySpec.bounds.width
        : primarySpec.bounds && primarySpec.bounds.depth;
    const pSegments = parseChainEntry(pEntry, target) || null;
    const sSegments = parseChainEntry(sEntry, target) || null;
    if (!pSegments || !sSegments) {
      addDiff(
        'dimensionChain.' + axis,
        'dimensionChain',
        pSegments,
        sSegments,
        { severity: 'medium', message: axis + ' 尺寸链仅一侧提供或格式不一致' }
      );
      return;
    }
    let delta = pSegments.length !== sSegments.length ? 0.2 : 0;
    const len = Math.max(pSegments.length, sSegments.length);
    for (let i = 0; i < len; i++) {
      const pv = pSegments[i];
      const sv = sSegments[i];
      if (!isFiniteNumber(pv) || !isFiniteNumber(sv)) {
        delta = Math.max(delta, 0.2);
      } else {
        delta = Math.max(delta, Math.abs(pv - sv));
      }
    }
    if (pSegments.length !== sSegments.length || delta > tolerance) {
      addDiff(
        'dimensionChain.' + axis,
        'dimensionChain',
        pSegments,
        sSegments,
        {
          delta: delta,
          severity: delta >= 0.2 ? 'high' : 'medium',
          message: axis + ' 尺寸链不一致',
        }
      );
    }
  });

  // walls（忽略顺序）
  const pWallKeys = (primarySpec.walls || []).map(wallKey);
  const sWallKeys = (secondarySpec.walls || []).map(wallKey);
  const pWallSet = {};
  const sWallSet = {};
  pWallKeys.forEach(function (key) {
    pWallSet[key] = (pWallSet[key] || 0) + 1;
  });
  sWallKeys.forEach(function (key) {
    sWallSet[key] = (sWallSet[key] || 0) + 1;
  });
  const missingWalls = [];
  const extraWalls = [];
  Object.keys(pWallSet).forEach(function (key) {
    const diffCount = pWallSet[key] - (sWallSet[key] || 0);
    for (let i = 0; i < diffCount; i++) missingWalls.push(key);
  });
  Object.keys(sWallSet).forEach(function (key) {
    const diffCount = sWallSet[key] - (pWallSet[key] || 0);
    for (let i = 0; i < diffCount; i++) extraWalls.push(key);
  });
  if (missingWalls.length > 0 || extraWalls.length > 0) {
    addDiff(
      'walls',
      'walls',
      { count: pWallKeys.length, missing: missingWalls.slice(0, 10) },
      { count: sWallKeys.length, extra: extraWalls.slice(0, 10) },
      {
        delta: Math.max(missingWalls.length, extraWalls.length),
        severity: missingWalls.length + extraWalls.length >= 3 ? 'high' : 'medium',
        message:
          '墙段不一致：主模型缺少 ' +
          extraWalls.length +
          ' 段、多出 ' +
          missingWalls.length +
          ' 段',
      }
    );
  }

  const baseConfidence = round4((primaryConfidence + secondaryConfidence) / 2);
  const downgrades = [];
  const fieldConfidence = {};
  let penalty = 0;
  diffs.forEach(function (diff) {
    const factor = diff.severity === 'high' ? 0.5 : diff.severity === 'medium' ? 0.7 : 0.9;
    const to = round4(Math.max(0.05, baseConfidence * factor));
    fieldConfidence[diff.field] = to;
    downgrades.push({
      field: diff.field,
      path: diff.path,
      from: baseConfidence,
      to: to,
      severity: diff.severity,
      reason: diff.message,
    });
    penalty += diff.severity === 'high' ? 0.25 : diff.severity === 'medium' ? 0.12 : 0.05;
  });
  const confidence = round4(Math.max(0.05, baseConfidence - penalty));
  const uniqueRooms = pRooms.length + sRooms.length - matchedCount;
  const matchRate =
    uniqueRooms === 0 ? 1 : round4(matchedCount / uniqueRooms);
  return {
    agree: diffs.length === 0,
    diffCount: diffs.length,
    diffs: diffs,
    disagreements: diffs,
    downgrades: downgrades,
    confidenceDowngrades: downgrades,
    confidence: confidence,
    fieldConfidence: fieldConfidence,
    primaryConfidence: primaryConfidence,
    secondaryConfidence: secondaryConfidence,
    matchRate: matchRate,
  };
}

/* ------------------------------------------------------------------ *
 * 外框铺满与空隙检测（外框固定、内部空间连续）
 * ------------------------------------------------------------------ */

function validRect(room) {
  if (!room) return null;
  const x = toNumber(room.x);
  const y = toNumber(room.y);
  const width = toNumber(room.width);
  const depth = toNumber(room.depth);
  if (
    x === null || y === null || width === null || depth === null ||
    !(width > 0) || !(depth > 0)
  ) {
    return null;
  }
  return { x: x, y: y, width: width, depth: depth };
}

function rectUnion(a, b) {
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.width, b.x + b.width);
  const y2 = Math.max(a.y + a.depth, b.y + b.depth);
  return { x: round2(x1), y: round2(y1), width: round2(x2 - x1), depth: round2(y2 - y1) };
}

function rectIntersection(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.depth, b.y + b.depth);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: round2(x1), y: round2(y1), width: round2(x2 - x1), depth: round2(y2 - y1) };
}

function rectArea(rect) {
  return rect ? rect.width * rect.depth : 0;
}

function clampRectToBounds(rect, bounds) {
  if (!rect || !bounds) return null;
  const x1 = Math.max(0, rect.x);
  const y1 = Math.max(0, rect.y);
  const x2 = Math.min(bounds.width, rect.x + rect.width);
  const y2 = Math.min(bounds.depth, rect.y + rect.depth);
  if (x2 - x1 <= 0.01 || y2 - y1 <= 0.01) return null;
  return { x: round2(x1), y: round2(y1), width: round2(x2 - x1), depth: round2(y2 - y1) };
}

/** 合并两两重叠的矩形，避免重复计算缺角面积 */
function mergeRects(rects) {
  const out = [];
  for (let i = 0; i < rects.length; i++) {
    const r = validRect(rects[i]);
    if (!r) continue;
    let cur = { x: r.x, y: r.y, width: r.width, depth: r.depth };
    let changed = true;
    let guard = 0;
    while (changed && guard < 10) {
      changed = false;
      guard++;
      for (let j = 0; j < out.length; j++) {
        if (rectIntersection(cur, out[j])) {
          cur = rectUnion(cur, out[j]);
          out.splice(j, 1);
          changed = true;
          break;
        }
      }
    }
    out.push(cur);
  }
  return out;
}

function normalizeCutouts(rawCutouts, bounds) {
  if (!Array.isArray(rawCutouts)) return [];
  const validBounds = bounds && bounds.width > 0 && bounds.depth > 0 ? bounds : null;
  const rects = [];
  rawCutouts.forEach(function (item, index) {
    if (!item || typeof item !== 'object') return;
    const rect = validRect(item);
    if (!rect) return;
    const clamped = validBounds ? clampRectToBounds(rect, validBounds) : rect;
    if (clamped && clamped.width >= 0.05 && clamped.depth >= 0.05) {
      rects.push(
        Object.assign(
          {
            id:
              typeof item.id === 'string' && item.id
                ? item.id
                : 'cutout-' + (index + 1),
          },
          clamped
        )
      );
    }
  });
  return mergeRects(rects);
}

/** 矩形 a 减去矩形 b，返回最多 4 个不重叠子矩形 */
function subtractRect(a, b) {
  const inter = rectIntersection(a, b);
  if (!inter) return [a];
  const ax2 = a.x + a.width;
  const ay2 = a.y + a.depth;
  const bx1 = inter.x;
  const by1 = inter.y;
  const bx2 = inter.x + inter.width;
  const by2 = inter.y + inter.depth;
  const parts = [];
  if (bx1 > a.x + 0.01) {
    parts.push({ x: a.x, y: a.y, width: round2(bx1 - a.x), depth: a.depth });
  }
  if (ax2 > bx2 + 0.01) {
    parts.push({ x: bx2, y: a.y, width: round2(ax2 - bx2), depth: a.depth });
  }
  if (by1 > a.y + 0.01) {
    parts.push({
      x: bx1,
      y: a.y,
      width: round2(bx2 - bx1),
      depth: round2(by1 - a.y),
    });
  }
  if (ay2 > by2 + 0.01) {
    parts.push({
      x: bx1,
      y: by2,
      width: round2(bx2 - bx1),
      depth: round2(ay2 - by2),
    });
  }
  return parts.filter(function (p) {
    return p.width >= 0.05 && p.depth >= 0.05;
  });
}

/**
 * reconcileCutouts(spec, options)
 * 识别结果可能一边输出 cutouts、一边仍把缺角填成房间；本函数把房间从缺角中裁出：
 * - 房间 >60% 落在室外缺角内：直接删除；
 * - 部分侵入：裁掉缺角部分，保留最大连通矩形并重建墙段。
 * 纯函数，不修改输入 spec。
 */
function reconcileCutouts(spec, options) {
  const out = clone(spec);
  const bounds = out && out.bounds ? out.bounds : null;
  const rawCutouts =
    out && Array.isArray(out.cutouts)
      ? out.cutouts
      : out && Array.isArray(out.exclusions)
        ? out.exclusions
        : [];
  const cutouts = normalizeCutouts(rawCutouts, bounds);
  out.cutouts = cutouts;
  if (cutouts.length === 0 || !Array.isArray(out.rooms)) {
    return { spec: out, removedRooms: 0, clippedRooms: 0 };
  }
  const rooms = [];
  let removedRooms = 0;
  let clippedRooms = 0;
  for (let i = 0; i < out.rooms.length; i++) {
    const room = out.rooms[i];
    const rect = validRect(room);
    if (!rect) continue;
    let cutArea = 0;
    let pieces = [rect];
    for (let c = 0; c < cutouts.length; c++) {
      const cut = cutouts[c];
      const inter = rectIntersection(rect, cut);
      if (inter) cutArea += rectArea(inter);
      const next = [];
      for (let p = 0; p < pieces.length; p++) {
        const sub = subtractRect(pieces[p], cut);
        for (let s = 0; s < sub.length; s++) next.push(sub[s]);
      }
      pieces = next;
    }
    if (cutArea <= 0.02) {
      rooms.push(room);
      continue;
    }
    if (cutArea >= rectArea(rect) * 0.6 || pieces.length === 0) {
      removedRooms++;
      continue;
    }
    pieces.sort(function (a, b) {
      return rectArea(b) - rectArea(a);
    });
    const best = pieces[0];
    if (rectArea(best) < 0.05) {
      removedRooms++;
      continue;
    }
    rooms.push(Object.assign({}, clone(room), best));
    clippedRooms++;
  }
  out.rooms = rooms;
  try {
    out.walls = buildWallSegments({
      bounds: bounds,
      rooms: rooms,
      openings: out.openings,
    });
  } catch (e) {
    // 墙段重算失败时保留原墙段，不影响分区数据
  }
  return { spec: out, removedRooms: removedRooms, clippedRooms: clippedRooms };
}

/**
 * reconcileOutline(spec, options)
 * 轮廓优先的房间裁切：先沿室外多边形把房间裁到真实室内，再同步派生 cutouts
 * 与墙段。没有有效 outline 时降级为 reconcileCutouts（兼容旧版本数据）。
 * 纯函数，不修改输入 spec。
 */
function reconcileOutline(spec, options) {
  const out = clone(spec);
  const bounds = out && out.bounds ? out.bounds : null;
  const info = outlineLib.normalizeOutline(out && out.outline, bounds);
  if (!info.valid) {
    return reconcileCutouts(out, options);
  }
  const points = info.points;
  const rooms = [];
  let removedRooms = 0;
  let clippedRooms = 0;
  const rawRooms = Array.isArray(out.rooms) ? out.rooms : [];
  for (let i = 0; i < rawRooms.length; i++) {
    const room = rawRooms[i];
    const rect = validRect(room);
    if (!rect) continue;
    const clipped = outlineLib.clipRectToOutline(rect, points, options);
    if (!clipped) {
      removedRooms++;
      continue;
    }
    if (clipped.ratio < 0.999) {
      rooms.push(Object.assign({}, clone(room), clipped.rect));
      clippedRooms++;
    } else {
      rooms.push(room);
    }
  }
  out.outline = points;
  out.cutouts = outlineLib.outlineToCutouts(points, bounds);
  out.rooms = rooms;
  try {
    out.walls = buildWallSegments({
      bounds: bounds,
      rooms: rooms,
      openings: out.openings,
    });
  } catch (e) {
    // 墙段重算失败时保留原墙段，不影响分区数据
  }
  return {
    spec: out,
    removedRooms: removedRooms,
    clippedRooms: clippedRooms,
    outline: points,
  };
}

function sharedEdgeLength(a, b) {
  const xOverlap = Math.max(
    0,
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  );
  const yOverlap = Math.max(
    0,
    Math.min(a.y + a.depth, b.y + b.depth) - Math.max(a.y, b.y)
  );
  if (xOverlap > 0.02 && yOverlap <= 0.05) return xOverlap;
  if (yOverlap > 0.02 && xOverlap <= 0.05) return yOverlap;
  // 轻微重叠/贴合也视为接触，取较长公共投影
  if (xOverlap > 0.02 && yOverlap > 0.02) return Math.max(xOverlap, yOverlap);
  return 0;
}

function edgeDistance(a, b) {
  const dx = Math.max(0, Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width)));
  const dy = Math.max(0, Math.max(a.y - (b.y + b.depth), b.y - (a.y + a.depth)));
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * computeCoverage(spec, cell)
 * 统计「室内面积」内未被任何房间覆盖的空隙面积与包围盒，供页面显示与画布标红。
 * 有 outline 时以多边形轮廓内的面积为唯一室内基准；否则退回 bounds - cutouts。
 */
function computeCoverage(spec, cell) {
  const step = toNumber(cell);
  const size = step !== null && step > 0.01 ? step : 0.05;
  const bounds = spec && spec.bounds ? spec.bounds : null;
  const width = bounds ? toNumber(bounds.width) : null;
  const depth = bounds ? toNumber(bounds.depth) : null;
  const envelopeArea = width !== null && depth !== null && width > 0 && depth > 0
    ? round2(width * depth)
    : 0;
  const outlineInfo = outlineLib.normalizeOutline(spec && spec.outline, bounds);
  const outlineValid = outlineInfo.valid;
  const cutouts = outlineValid
    ? outlineLib.outlineToCutouts(outlineInfo.points, bounds)
    : normalizeCutouts(
        spec && Array.isArray(spec.cutouts) ? spec.cutouts : [],
        bounds
      );
  const cutoutArea = outlineValid
    ? round2(Math.max(0, envelopeArea - outlineInfo.area))
    : round2(
        cutouts.reduce(function (sum, c) {
          return sum + rectArea(c);
        }, 0)
      );
  const totalArea = round2(Math.max(0, envelopeArea - cutoutArea));
  const rooms = spec && Array.isArray(spec.rooms) ? spec.rooms : [];
  const rects = [];
  for (let i = 0; i < rooms.length; i++) {
    const rect = validRect(rooms[i]);
    if (rect) rects.push(rect);
  }
  const cutoutBoxes = cutouts.map(function (c) {
    return {
      x: c.x,
      y: c.y,
      width: c.width,
      depth: c.depth,
      area: round2(rectArea(c)),
    };
  });
  if (totalArea <= 0 || rects.length === 0) {
    return {
      gapArea: totalArea,
      coverage: 0,
      totalArea: totalArea,
      envelopeArea: envelopeArea,
      cutoutArea: cutoutArea,
      gapBoxes: [],
      cutoutBoxes: cutoutBoxes,
      outline: outlineValid ? outlineInfo.points : [],
    };
  }
  const nx = Math.max(1, Math.ceil(width / size));
  const ny = Math.max(1, Math.ceil(depth / size));
  const total = nx * ny;
  const covered = new Array(total).fill(0);
  const isCutout = new Array(total).fill(0);
  if (outlineValid) {
    const pts = outlineInfo.points;
    for (let gy = 0; gy < ny; gy++) {
      const cy = (gy + 0.5) * size;
      for (let gx = 0; gx < nx; gx++) {
        const cx = (gx + 0.5) * size;
        if (!outlineLib.pointInPolygon(cx, cy, pts)) isCutout[gy * nx + gx] = 1;
      }
    }
  }
  if (!outlineValid) for (let c = 0; c < cutouts.length; c++) {
    const cut = cutouts[c];
    const gx1 = Math.max(0, Math.floor(cut.x / size));
    const gx2 = Math.min(nx - 1, Math.ceil((cut.x + cut.width) / size) - 1);
    const gy1 = Math.max(0, Math.floor(cut.y / size));
    const gy2 = Math.min(ny - 1, Math.ceil((cut.y + cut.depth) / size) - 1);
    for (let gy = gy1; gy <= gy2; gy++) {
      const row = gy * nx;
      for (let gx = gx1; gx <= gx2; gx++) {
        const cx = (gx + 0.5) * size;
        const cy = (gy + 0.5) * size;
        if (cx > cut.x && cx < cut.x + cut.width && cy > cut.y && cy < cut.y + cut.depth) {
          isCutout[row + gx] = 1;
        }
      }
    }
  }
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    const gx1 = Math.max(0, Math.floor(r.x / size));
    const gx2 = Math.min(nx - 1, Math.ceil((r.x + r.width) / size) - 1);
    const gy1 = Math.max(0, Math.floor(r.y / size));
    const gy2 = Math.min(ny - 1, Math.ceil((r.y + r.depth) / size) - 1);
    for (let gy = gy1; gy <= gy2; gy++) {
      const row = gy * nx;
      for (let gx = gx1; gx <= gx2; gx++) {
        if (!isCutout[row + gx]) covered[row + gx] = 1;
      }
    }
  }
  const visited = new Array(total).fill(0);
  const gapBoxes = [];
  let gapCells = 0;
  const queue = new Array(total);
  for (let gy = 0; gy < ny; gy++) {
    for (let gx = 0; gx < nx; gx++) {
      const start = gy * nx + gx;
      if (covered[start] || isCutout[start] || visited[start]) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      let minX = gx;
      let maxX = gx;
      let minY = gy;
      let maxY = gy;
      let count = 0;
      while (head < tail) {
        const idx = queue[head++];
        const cx = idx % nx;
        const cy = (idx - cx) / nx;
        count++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx > 0) {
          const n = idx - 1;
          if (!covered[n] && !isCutout[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cx + 1 < nx) {
          const n = idx + 1;
          if (!covered[n] && !isCutout[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cy > 0) {
          const n = idx - nx;
          if (!covered[n] && !isCutout[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cy + 1 < ny) {
          const n = idx + nx;
          if (!covered[n] && !isCutout[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
      }
      gapCells += count;
      const bx = round2(minX * size);
      const by = round2(minY * size);
      const bx2 = round2(Math.min(width, (maxX + 1) * size));
      const by2 = round2(Math.min(depth, (maxY + 1) * size));
      if (bx2 > bx && by2 > by) {
        gapBoxes.push({
          x: bx,
          y: by,
          width: round2(bx2 - bx),
          depth: round2(by2 - by),
          area: round2(count * size * size),
        });
      }
    }
  }
  const cellArea = size * size;
  const gapArea = round2(Math.min(totalArea, gapCells * cellArea));
  const coverage = round4(Math.max(0, Math.min(1, 1 - gapArea / totalArea)));
  return {
    gapArea: gapArea,
    coverage: coverage,
    totalArea: totalArea,
    envelopeArea: envelopeArea,
    cutoutArea: cutoutArea,
    gapBoxes: gapBoxes,
    cutoutBoxes: cutoutBoxes,
    outline: outlineValid ? outlineInfo.points : [],
  };
}

/**
 * fillFloorplanGaps(spec, options)
 * 1) 合并未命名的极小零碎分区到相邻主房间；
 * 2) 把「室内」未覆盖空隙分配给相邻房间（允许重叠，不留空白）；
 * 3) 室外缺角 cutouts 永远不填、不并入房间。
 * 纯函数，不修改输入 spec。
 */
function fillFloorplanGaps(spec, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const mergeSmall = opts.mergeSmall !== false;
  const minSmallArea = toNumber(opts.minSmallArea) !== null && toNumber(opts.minSmallArea) > 0
    ? toNumber(opts.minSmallArea)
    : 0.6;
  const cell = toNumber(opts.cell) !== null && toNumber(opts.cell) > 0.01
    ? toNumber(opts.cell)
    : 0.05;
  const maxRounds = opts.maxRounds > 0 ? Math.min(opts.maxRounds, 8) : 3;

  const out = clone(spec);
  const bounds = out && out.bounds ? out.bounds : null;
  const bw = bounds ? toNumber(bounds.width) : null;
  const bd = bounds ? toNumber(bounds.depth) : null;
  if (!bounds || bw === null || bd === null || !(bw > 0) || !(bd > 0) ||
      !Array.isArray(out.rooms) || out.rooms.length === 0) {
    const emptyCov = computeCoverage(out, cell);
    return {
      spec: out,
      filledCount: 0,
      mergedCount: 0,
      addedRooms: 0,
      gapArea: emptyCov.gapArea,
      coverage: emptyCov.coverage,
    };
  }

  const rooms = [];
  for (let i = 0; i < out.rooms.length; i++) {
    const r = out.rooms[i];
    const rect = validRect(r);
    if (!rect) continue;
    rooms.push(Object.assign({}, r, rect));
  }
  const outlineInfo = outlineLib.normalizeOutline(out.outline, bounds);
  const outlineValid = outlineInfo.valid;
  const outlinePoints = outlineValid ? outlineInfo.points : null;
  const cutouts = outlineValid
    ? outlineLib.outlineToCutouts(outlinePoints, bounds)
    : normalizeCutouts(out.cutouts, bounds);
  const coverageSource = {
    bounds: bounds,
    rooms: rooms,
    cutouts: cutouts,
    outline: outlinePoints,
  };
  if (rooms.length === 0) {
    const emptyCov = computeCoverage(coverageSource, cell);
    return {
      spec: out,
      filledCount: 0,
      mergedCount: 0,
      addedRooms: 0,
      gapArea: emptyCov.gapArea,
      coverage: emptyCov.coverage,
    };
  }

  /** 候选矩形是否越出真实轮廓 / 侵入室外缺角 */
  function unionHitsCutout(rect) {
    if (outlineValid) {
      return outlineLib.rectPolygonIntersectionArea(rect, outlinePoints) < rectArea(rect) - 0.02;
    }
    for (let c = 0; c < cutouts.length; c++) {
      const inter = rectIntersection(rect, cutouts[c]);
      if (inter && rectArea(inter) > 0.02) return true;
    }
    return false;
  }

  let mergedCount = 0;
  if (mergeSmall) {
    for (let pass = 0; pass < 6; pass++) {
      let changed = false;
      for (let i = 0; i < rooms.length; i++) {
        const r = rooms[i];
        const name = typeof r.name === 'string' ? r.name.trim() : '';
        const area = r.width * r.depth;
        if (name !== '' || area >= minSmallArea || Math.min(r.width, r.depth) >= 0.5) {
          continue;
        }
        let best = -1;
        let bestScore = -1;
        for (let j = 0; j < rooms.length; j++) {
          if (j === i) continue;
          const score = sharedEdgeLength(r, rooms[j]) * 10 + 1 / (1 + edgeDistance(r, rooms[j]));
          if (score > bestScore) { bestScore = score; best = j; }
        }
        if (best < 0) continue;
        const union = rectUnion(r, rooms[best]);
        if (union.x < -0.5 || union.y < -0.5 ||
            union.x + union.width > bw + 0.5 || union.y + union.depth > bd + 0.5 ||
            unionHitsCutout(union)) {
          continue;
        }
        rooms[best] = Object.assign({}, rooms[best], union);
        rooms.splice(i, 1);
        mergedCount++;
        changed = true;
        break;
      }
      if (!changed) break;
    }
  }

  let filledCount = 0;
  let addedRooms = 0;
  for (let round = 0; round < maxRounds; round++) {
    const cov = computeCoverage(
      { bounds: bounds, rooms: rooms, cutouts: cutouts, outline: outlinePoints },
      cell
    );
    if (cov.coverage >= 0.995 || cov.gapBoxes.length === 0) break;
    const boxes = cov.gapBoxes.slice().sort(function (a, b) { return b.area - a.area; });
    for (let b = 0; b < boxes.length; b++) {
      const gap = boxes[b];
      const isThin = Math.min(gap.width, gap.depth) <= 0.4 || gap.area <= 0.6;
      if (isThin) {
        // 细窄缝隙直接并入相邻房间，不会让房间明显变形
        let best = -1;
        let bestScore = -1;
        for (let j = 0; j < rooms.length; j++) {
          const score = sharedEdgeLength(gap, rooms[j]) * 10 + 1 / (1 + edgeDistance(gap, rooms[j]));
          if (score > bestScore) { bestScore = score; best = j; }
        }
        if (best >= 0) {
          const union = rectUnion(rooms[best], gap);
          if (!unionHitsCutout(union)) {
            rooms[best] = Object.assign({}, rooms[best], union);
            filledCount++;
            continue;
          }
        }
      }
      // 较大的未覆盖区域生成单个「未命名」矩形，避免把已有房间撑到畸变；
      // 用户可为其命名、删除或拖动手柄并入相邻房间。
      const used = {};
      for (let u = 0; u < rooms.length; u++) {
        if (rooms[u].id) used[rooms[u].id] = true;
      }
      let gapRect = gap;
      if (outlineValid) {
        const clipped = outlineLib.clipRectToOutline(gap, outlinePoints);
        if (!clipped) continue;
        gapRect = clipped.rect;
      }
      let seq = addedRooms + 1;
      while (used['gap-' + seq]) seq++;
      rooms.push({
        id: 'gap-' + seq,
        name: '',
        x: gapRect.x,
        y: gapRect.y,
        width: gapRect.width,
        depth: gapRect.depth,
        color: DEFAULT_ROOM_COLORS[rooms.length % DEFAULT_ROOM_COLORS.length],
      });
      addedRooms++;
    }
  }

  const finalCov = computeCoverage(
    { bounds: bounds, rooms: rooms, cutouts: cutouts, outline: outlinePoints },
    cell
  );
  out.rooms = rooms;
  try {
    out.walls = buildWallSegments({
      bounds: bounds,
      rooms: rooms,
      openings: out.openings,
    });
  } catch (e) {
    // 墙段重算失败时保留原墙段，不影响分区数据
  }
  return {
    spec: out,
    filledCount: filledCount,
    mergedCount: mergedCount,
    addedRooms: addedRooms,
    gapArea: finalCov.gapArea,
    coverage: finalCov.coverage,
  };
}

/**
 * alignRoomsToBounds(spec, options)
 * 外框 bounds 是图纸总尺寸，属于“地面真值锚点”；房间分区由模型识别得到，可能整体
 * 被等比缩小或带偏移。本函数仅在偏差是“系统性且温和”的时候，才把全部房间映射到
 * 外框坐标系（x'=(x-minX)*ratioX, y'=(y-minY)*ratioY），避免把本身比例不符的
 * 真实异形布局强行拉伸。纯函数，不修改输入 spec。
 */
function alignRoomsToBounds(spec, options) {
  const unchanged = function (reason) {
    return {
      spec: spec,
      aligned: false,
      scaleX: 1,
      scaleY: 1,
      shiftX: 0,
      shiftY: 0,
      reason: reason,
    };
  };
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return unchanged('无效户型对象，未对齐外框');
  }
  const bounds = spec.bounds && typeof spec.bounds === 'object' ? spec.bounds : null;
  const bw = bounds ? toNumber(bounds.width) : null;
  const bd = bounds ? toNumber(bounds.depth) : null;
  if (bw === null || bd === null || !(bw > 0) || !(bd > 0)) {
    return unchanged('外框尺寸无效，未对齐外框');
  }
  const rooms = Array.isArray(spec.rooms) ? spec.rooms : [];
  const outlineInfo = outlineLib.normalizeOutline(spec.outline, bounds);
  const outlineValid = outlineInfo.valid;
  const cutouts = outlineValid
    ? outlineLib.outlineToCutouts(outlineInfo.points, bounds)
    : normalizeCutouts(spec.cutouts, bounds);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let validCount = 0;
  if (outlineValid) {
    // 有外轮廓时，以轮廓外接框作为对齐基准；cutouts 本身是相对 bounds 派生的，
    // 不能参与包围盒计算，否则永远检测不到轮廓整体缩小/偏移。
    const ob = outlineLib.polygonBounds(outlineInfo.points);
    minX = ob.x;
    minY = ob.y;
    maxX = ob.x + ob.width;
    maxY = ob.y + ob.depth;
    validCount = outlineInfo.points.length;
  } else {
    const shapes = rooms.concat(cutouts);
    for (let i = 0; i < shapes.length; i++) {
      const rect = validRect(shapes[i]);
      if (!rect) continue;
      validCount++;
      if (rect.x < minX) minX = rect.x;
      if (rect.y < minY) minY = rect.y;
      if (rect.x + rect.width > maxX) maxX = rect.x + rect.width;
      if (rect.y + rect.depth > maxY) maxY = rect.y + rect.depth;
    }
  }
  if (validCount === 0 || !Array.isArray(rooms) || rooms.length === 0) {
    return unchanged('缺少有效房间，未对齐外框');
  }
  const envW = maxX - minX;
  const envH = maxY - minY;
  if (!(envW > 0) || !(envH > 0)) {
    return unchanged('房间包围盒无效，未对齐外框');
  }
  const ratioX = bw / envW;
  const ratioY = bd / envH;
  if (
    ratioX < 0.75 ||
    ratioX > 1.35 ||
    ratioY < 0.75 ||
    ratioY > 1.35 ||
    Math.abs(ratioX - ratioY) > 0.15
  ) {
    return unchanged('房间布局与外框比例差异过大，保持原样');
  }
  const deviated =
    Math.abs(ratioX - 1) >= 0.02 ||
    Math.abs(ratioY - 1) >= 0.02 ||
    Math.abs(minX) > 0.02 ||
    Math.abs(minY) > 0.02 ||
    Math.abs(maxX - bw) > 0.02 ||
    Math.abs(maxY - bd) > 0.02;
  if (!deviated) {
    return unchanged('房间已与外框对齐，无需调整');
  }
  const out = clone(spec);
  out.rooms = rooms.map(function (room) {
    if (!room || typeof room !== 'object') return room;
    const x = toNumber(room.x);
    const y = toNumber(room.y);
    const width = toNumber(room.width);
    const depth = toNumber(room.depth);
    if (x === null || y === null || width === null || depth === null) {
      return clone(room);
    }
    return Object.assign({}, clone(room), {
      x: round2((x - minX) * ratioX),
      y: round2((y - minY) * ratioY),
      width: round2(width * ratioX),
      depth: round2(depth * ratioY),
    });
  });
  if (Array.isArray(out.cutouts) && out.cutouts.length > 0) {
    out.cutouts = out.cutouts.map(function (cutout) {
      const x = toNumber(cutout.x);
      const y = toNumber(cutout.y);
      const width = toNumber(cutout.width);
      const depth = toNumber(cutout.depth);
      if (x === null || y === null || width === null || depth === null) {
        return clone(cutout);
      }
      return Object.assign({}, clone(cutout), {
        x: round2((x - minX) * ratioX),
        y: round2((y - minY) * ratioY),
        width: round2(width * ratioX),
        depth: round2(depth * ratioY),
      });
    });
  }
  if (outlineValid) {
    out.outline = outlineInfo.points.map(function (p) {
      return {
        x: round2((p.x - minX) * ratioX),
        y: round2((p.y - minY) * ratioY),
      };
    });
    out.cutouts = outlineLib.outlineToCutouts(out.outline, bounds);
    const reconciled = reconcileOutline(out, options).spec;
    out.rooms = reconciled.rooms;
    out.walls = reconciled.walls;
  }
  try {
    out.walls = buildWallSegments({
      bounds: out.bounds,
      rooms: out.rooms,
      openings: out.openings,
    });
  } catch (e) {
    // 墙段重算失败时保留原墙段，不影响房间对齐结果
  }
  return {
    spec: out,
    aligned: true,
    scaleX: round4(ratioX),
    scaleY: round4(ratioY),
    shiftX: round4(-minX),
    shiftY: round4(-minY),
    reason: outlineValid
      ? '外墙轮廓与房间整体按外框等比对齐'
      : cutouts.length > 0
        ? '房间与室外缺角整体按外框等比对齐'
        : '房间整体按外框等比对齐并铺满',
  };
}

module.exports = {
  normalizeRawFloorplan,
  validateGeometry,
  crossCheckResults,
  parseChainEntry,
  normalizeDimensionChain,
  computeCoverage,
  fillFloorplanGaps,
  alignRoomsToBounds,
  reconcileCutouts,
  reconcileOutline,
};
