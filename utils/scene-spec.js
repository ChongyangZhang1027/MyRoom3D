'use strict';

/**
 * 统一场景中间表示 SceneSpec（ROADMAP 第 1 节契约）
 * -------------------------------------------------------------
 * - 纯 CommonJS，不依赖任何 Node 内置模块（小程序编译器会扫描 utils/*.js）。
 * - 坐标约定：原点在平面图左下角 (0,0)，X 向右为宽，Y 向上为深，Z 为高度，单位米。
 * - 视觉推导字段一律携带 confidence / source，几何真值来自 floorplan。
 */
const { buildWallSegments } = require('./floorplan');

const VERSION = '1.0';
const UNITS = 'meter';
const COORDINATE = {
  origin: 'floorplan(0,0)',
  x: 'width→right',
  y: 'depth→up',
  z: 'height',
};
const SOURCE_NAMES = ['floorplan', 'roomVisual', 'photo', 'furniture'];
const FURNITURE_SOURCES = ['preset', 'photo', 'video', 'manual'];
const MESH_TYPES = ['glb', '3dgs', 'pcd'];
const DEFAULT_COLORS = ['#e6f0fa', '#f6e7d7', '#f1e8f7', '#f8eedb', '#e3f4f1', '#edf2e4'];
const GEOMETRY_FIELDS = ['bounds', 'rooms', 'walls', 'dimensionChain', 'cutouts', 'outline'];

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

function parseNumber(value) {
  if (typeof value === 'number') return isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return isFinite(n) ? n : null;
  }
  return null;
}

function numberOr(value, fallback) {
  const n = parseNumber(value);
  return n === null ? fallback : n;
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

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).sort().forEach(function (key) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    });
    return out;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(canonicalize(value));
}

/**
 * 轻量确定性哈希（FNV-1a 32 位），仅用于 provenance 记录，不承担安全用途。
 */
function hashString(text) {
  const str = String(text === undefined || text === null ? '' : text);
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ('00000000' + (hash >>> 0).toString(16)).slice(-8);
}

const CONFIDENCE_LABELS = {
  exact: 1,
  validated: 1,
  high: 0.9,
  catalog: 0.9,
  medium: 0.6,
  low: 0.3,
  none: 0,
};

function parseConfidence(value, fallback) {
  if (typeof value === 'number' && isFinite(value)) {
    return round4(Math.max(0, Math.min(1, value)));
  }
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    if (CONFIDENCE_LABELS[key] !== undefined) return CONFIDENCE_LABELS[key];
    if (key !== '') {
      const n = Number(key);
      if (isFinite(n)) return round4(Math.max(0, Math.min(1, n)));
    }
  }
  if (fallback === undefined) return 0;
  return round4(Math.max(0, Math.min(1, fallback)));
}

function normalizeBounds(bounds) {
  const b = bounds && typeof bounds === 'object' ? bounds : {};
  const width = parseNumber(b.width);
  const depth = parseNumber(b.depth);
  const height = parseNumber(b.height);
  return {
    width: round2(width === null ? 0 : width),
    depth: round2(depth === null ? 0 : depth),
    height: round2(height === null ? 0 : height),
  };
}

function normalizeRooms(rooms) {
  if (!Array.isArray(rooms)) return [];
  return rooms
    .filter(function (room) {
      return room && typeof room === 'object';
    })
    .map(function (room, index) {
      const x = parseNumber(room.x);
      const y = parseNumber(room.y);
      const width = parseNumber(room.width);
      const depth = parseNumber(room.depth);
      return {
        id: typeof room.id === 'string' && room.id ? room.id : 'room-' + (index + 1),
        name: typeof room.name === 'string' ? room.name : '房间 ' + (index + 1),
        x: round2(x === null ? 0 : x),
        y: round2(y === null ? 0 : y),
        width: round2(width === null ? 0 : width),
        depth: round2(depth === null ? 0 : depth),
        color:
          typeof room.color === 'string' && room.color
            ? room.color
            : DEFAULT_COLORS[index % DEFAULT_COLORS.length],
      };
    });
}

/**
 * 归一化外框内的「室外缺角/凹口」矩形列表（cutouts）。
 * bounds 是图纸最大外接矩形，cutouts 表示其中不属于房子的部分；
 * 实际室内面积 = bounds 面积 - cutouts 并集面积。
 */
function normalizeCutouts(cutouts) {
  if (!Array.isArray(cutouts)) return [];
  return cutouts
    .filter(function (item) {
      return item && typeof item === 'object';
    })
    .map(function (item, index) {
      const x = parseNumber(item.x);
      const y = parseNumber(item.y);
      const width = parseNumber(item.width);
      const depth = parseNumber(item.depth);
      return {
        id: typeof item.id === 'string' && item.id ? item.id : 'cutout-' + (index + 1),
        x: round2(x === null ? 0 : x),
        y: round2(y === null ? 0 : y),
        width: round2(width === null ? 0 : width),
        depth: round2(depth === null ? 0 : depth),
      };
    })
    .filter(function (item) {
      return item.width > 0.01 && item.depth > 0.01;
    });
}

/**
 * 归一化外轮廓多边形顶点列表（逆时针、闭合隐含，单位米）。
 * 真正的外轮廓几何校验与坐标平移由 floorplan-outline.normalizeOutline 负责。
 */
function normalizeOutlinePoints(points) {
  if (!Array.isArray(points)) return [];
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const item = points[i];
    if (!item || typeof item !== 'object') continue;
    const x = parseNumber(item.x);
    const y = parseNumber(item.y);
    if (x === null || y === null) continue;
    const p = { x: round2(x), y: round2(y) };
    if (out.length > 0) {
      const prev = out[out.length - 1];
      if (Math.abs(prev.x - p.x) < 0.02 && Math.abs(prev.y - p.y) < 0.02) continue;
    }
    out.push(p);
  }
  if (out.length > 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.abs(first.x - last.x) < 0.02 && Math.abs(first.y - last.y) < 0.02) {
      out.pop();
    }
  }
  return out.length >= 3 ? out : [];
}

function normalizeOpenings(openings) {
  if (!Array.isArray(openings)) return [];
  return openings
    .filter(function (item) {
      return item && typeof item === 'object';
    })
    .map(function (item) {
      return {
        type: typeof item.type === 'string' && item.type ? item.type : 'door',
        offset: round2(numberOr(item.offset, 0)),
        width: round2(numberOr(item.width, 0)),
        height: round2(numberOr(item.height, 0)),
      };
    });
}

function normalizeWalls(walls) {
  if (!Array.isArray(walls)) return [];
  return walls
    .filter(function (wall) {
      return wall && typeof wall === 'object';
    })
    .map(function (wall) {
      return {
        x1: round2(numberOr(wall.x1, 0)),
        y1: round2(numberOr(wall.y1, 0)),
        x2: round2(numberOr(wall.x2, 0)),
        y2: round2(numberOr(wall.y2, 0)),
        exterior: !!wall.exterior,
        openings: normalizeOpenings(wall.openings),
      };
    });
}

function normalizeFurniture(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(function (item) {
      return item && typeof item === 'object';
    })
    .map(function (item, index) {
      const dims = item.dimensions && typeof item.dimensions === 'object' ? item.dimensions : {};
      const appearance =
        item.appearance && typeof item.appearance === 'object' ? item.appearance : {};
      const mesh = item.mesh && typeof item.mesh === 'object' ? item.mesh : {};
      const placement =
        item.placement && typeof item.placement === 'object' ? item.placement : {};
      const modelId =
        typeof item.modelId === 'string'
          ? item.modelId
          : typeof item.category === 'string'
            ? item.category
            : '';
      const category =
        typeof item.category === 'string'
          ? item.category
          : typeof item.modelId === 'string'
            ? item.modelId
            : '';
      let meshType = typeof mesh.type === 'string' ? mesh.type : 'glb';
      if (MESH_TYPES.indexOf(meshType) < 0) meshType = 'glb';
      let source = typeof item.source === 'string' ? item.source : 'manual';
      if (FURNITURE_SOURCES.indexOf(source) < 0) source = 'manual';
      let offset = [0, 0, 0];
      if (Array.isArray(mesh.offset)) {
        offset = [0, 1, 2].map(function (i) {
          return round2(numberOr(mesh.offset[i], 0));
        });
      }
      return {
        id: typeof item.id === 'string' && item.id ? item.id : 'furniture-' + (index + 1),
        modelId: modelId,
        name: typeof item.name === 'string' ? item.name : '',
        category: category,
        x: round2(numberOr(item.x, 0)),
        y: round2(numberOr(item.y, 0)),
        rotation: round2(numberOr(item.rotation, 0)),
        dimensions: {
          width: round2(numberOr(dims.width, 0)),
          depth: round2(numberOr(dims.depth, 0)),
          height: round2(numberOr(dims.height, 0)),
        },
        source: source,
        appearance: {
          color: appearance.color === undefined ? null : clone(appearance.color),
          textureAssetId:
            appearance.textureAssetId === undefined ? null : appearance.textureAssetId,
          material: appearance.material === undefined ? null : appearance.material,
          bbox2d: appearance.bbox2d === undefined ? null : clone(appearance.bbox2d),
          confidence: parseConfidence(appearance.confidence, 1),
        },
        mesh: {
          type: meshType,
          uri: mesh.uri === undefined ? null : mesh.uri,
          scale: round2(numberOr(mesh.scale, 1)),
          offset: offset,
        },
        placement: {
          valid: placement.valid !== false,
          clearances:
            placement.clearances && typeof placement.clearances === 'object'
              ? clone(placement.clearances)
              : {},
          locked: !!placement.locked,
        },
      };
    });
}

function normalizeLighting(lighting) {
  const l = lighting && typeof lighting === 'object' ? lighting : {};
  let keyDirection = [0.3, -0.4, -1];
  if (Array.isArray(l.keyDirection) && l.keyDirection.length >= 3) {
    keyDirection = [0, 1, 2].map(function (i) {
      return round2(numberOr(l.keyDirection[i], 0));
    });
  }
  return {
    keyDirection: keyDirection,
    colorTemp: round2(numberOr(l.colorTemp, 5500)),
    ambient: round2(numberOr(l.ambient, 0.35)),
    exposure: round2(numberOr(l.exposure, 1)),
    shadowStrength: round2(numberOr(l.shadowStrength, 0.4)),
    confidence: parseConfidence(l.confidence, 0),
  };
}

function normalizeTextures(textures) {
  if (!Array.isArray(textures)) return [];
  return textures
    .filter(function (item) {
      return item && typeof item === 'object';
    })
    .map(function (item) {
      return {
        surface: typeof item.surface === 'string' ? item.surface : 'wall',
        targetId: typeof item.targetId === 'string' ? item.targetId : '',
        uri: typeof item.uri === 'string' ? item.uri : null,
        uvMapping: item.uvMapping === undefined ? null : clone(item.uvMapping),
        confidence: parseConfidence(item.confidence, 0),
      };
    });
}

const SOURCE_DEFAULTS = {
  floorplan: { status: 'pending', confidence: 0, parsedAt: null, assetId: null },
  roomVisual: {
    status: 'pending',
    confidence: 0,
    method: null,
    assetId: null,
    cameraPose: null,
  },
  photo: { status: 'pending', confidence: 0, assetId: null, cameraPose: null },
  furniture: { status: 'pending', confidence: 0, assetId: null, method: null },
};

function normalizeSources(sources) {
  const input = sources && typeof sources === 'object' ? sources : {};
  const out = {};
  SOURCE_NAMES.forEach(function (name) {
    const raw =
      input[name] && typeof input[name] === 'object' ? clone(input[name]) : {};
    const defaults = SOURCE_DEFAULTS[name];
    const merged = Object.assign({}, defaults, raw);
    merged.status = typeof raw.status === 'string' ? raw.status : defaults.status;
    merged.confidence = parseConfidence(raw.confidence, defaults.confidence);
    Object.keys(defaults).forEach(function (key) {
      if (merged[key] === undefined) merged[key] = clone(defaults[key]);
    });
    out[name] = merged;
  });
  return out;
}

function normalizeProvenance(provenance) {
  if (!Array.isArray(provenance)) return [];
  return provenance
    .filter(function (item) {
      return item && typeof item === 'object';
    })
    .map(function (item) {
      const out = clone(item);
      out.step = typeof item.step === 'string' ? item.step : '';
      out.method = typeof item.method === 'string' ? item.method : '';
      out.inputHash = typeof item.inputHash === 'string' ? item.inputHash : '';
      out.outputHash = typeof item.outputHash === 'string' ? item.outputHash : '';
      out.confidence = parseConfidence(item.confidence, 0);
      out.timestamp = typeof item.timestamp === 'string' ? item.timestamp : null;
      return out;
    });
}

/**
 * 归一化任意输入为完整 SceneSpec（不修改入参）。
 */
function normalizeSceneSpec(spec) {
  const input = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {};
  const out = {
    version: VERSION,
    units: UNITS,
    coordinate: {
      origin: COORDINATE.origin,
      x: COORDINATE.x,
      y: COORDINATE.y,
      z: COORDINATE.z,
    },
    sources: normalizeSources(input.sources),
    bounds: normalizeBounds(input.bounds),
    rooms: normalizeRooms(input.rooms),
    walls: normalizeWalls(input.walls),
    cutouts: normalizeCutouts(input.cutouts),
    outline: normalizeOutlinePoints(input.outline),
    furniture: normalizeFurniture(input.furniture),
    lighting: normalizeLighting(input.lighting),
    textures: normalizeTextures(input.textures),
    provenance: normalizeProvenance(input.provenance),
  };
  const canonicalKeys = {
    version: true,
    units: true,
    coordinate: true,
    sources: true,
    bounds: true,
    rooms: true,
    walls: true,
    cutouts: true,
    outline: true,
    furniture: true,
    lighting: true,
    textures: true,
    provenance: true,
  };
  Object.keys(input).forEach(function (key) {
    if (!canonicalKeys[key] && input[key] !== undefined) out[key] = clone(input[key]);
  });
  return out;
}

/**
 * 创建 SceneSpec；可传入部分字段作为初始值。
 */
function createSceneSpec(initial) {
  return normalizeSceneSpec(initial || {});
}

/**
 * 校验 SceneSpec 结构契约。返回 { valid, errors, warnings }。
 */
function validateSceneSpec(spec) {
  const errors = [];
  const warnings = [];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { valid: false, errors: ['INVALID_SPEC: SceneSpec 必须是对象'], warnings: [] };
  }
  if (spec.version !== VERSION) {
    errors.push('INVALID_VERSION: 需要 "' + VERSION + '"');
  }
  if (spec.units !== UNITS) {
    errors.push('INVALID_UNITS: 需要 "' + UNITS + '"');
  }
  const c = spec.coordinate;
  if (
    !c ||
    typeof c !== 'object' ||
    c.origin !== COORDINATE.origin ||
    c.x !== COORDINATE.x ||
    c.y !== COORDINATE.y ||
    c.z !== COORDINATE.z
  ) {
    errors.push('INVALID_COORDINATE: 坐标系约定与 ROADMAP 第 1 节不一致');
  }
  if (!spec.sources || typeof spec.sources !== 'object') {
    errors.push('INVALID_SOURCES: 缺少 sources');
  } else {
    SOURCE_NAMES.forEach(function (name) {
      const src = spec.sources[name];
      if (!src || typeof src !== 'object') {
        errors.push('INVALID_SOURCES: 缺少 sources.' + name);
        return;
      }
      if (typeof src.status !== 'string' || !src.status) {
        errors.push('INVALID_SOURCE_STATUS: sources.' + name + '.status 无效');
      }
      if (!isFiniteNumber(src.confidence) || src.confidence < 0 || src.confidence > 1) {
        errors.push('INVALID_SOURCE_CONFIDENCE: sources.' + name + '.confidence 需在 0~1');
      }
    });
  }
  const bounds = spec.bounds;
  const boundsValid =
    bounds &&
    typeof bounds === 'object' &&
    isFiniteNumber(bounds.width) &&
    isFiniteNumber(bounds.depth) &&
    isFiniteNumber(bounds.height) &&
    bounds.width > 0 &&
    bounds.depth > 0 &&
    bounds.height > 0;
  if (!boundsValid) {
    errors.push('INVALID_BOUNDS: bounds.width/depth/height 需为正有限数');
  }
  if (spec.outline !== undefined && spec.outline !== null && spec.outline.length > 0) {
    if (!Array.isArray(spec.outline) || spec.outline.length < 3) {
      errors.push('INVALID_OUTLINE: outline 至少需要 3 个顶点');
    } else {
      spec.outline.forEach(function (p, index) {
        if (!p || !isFiniteNumber(p.x) || !isFiniteNumber(p.y)) {
          errors.push('INVALID_OUTLINE: outline[' + index + '] 顶点坐标无效');
        }
      });
    }
  }
  if (!Array.isArray(spec.rooms) || spec.rooms.length === 0) {
    errors.push('INVALID_ROOMS: rooms 不能为空');
  } else {
    const roomIds = {};
    spec.rooms.forEach(function (room, index) {
      const tag = room && room.id ? room.id : '#' + index;
      if (!room || typeof room !== 'object') {
        errors.push('INVALID_ROOM: rooms[' + index + '] 不是对象');
        return;
      }
      if (typeof room.id !== 'string' || !room.id) {
        errors.push('INVALID_ROOM: rooms[' + index + '] 缺少 id');
      } else if (roomIds[room.id]) {
        warnings.push('DUPLICATE_ROOM_ID: 房间 id 重复 ' + room.id);
      } else {
        roomIds[room.id] = true;
      }
      if (typeof room.name !== 'string') {
        warnings.push('MISSING_ROOM_NAME: 房间 ' + tag + ' 缺少名称');
      }
      if (
        !isFiniteNumber(room.x) ||
        !isFiniteNumber(room.y) ||
        !isFiniteNumber(room.width) ||
        !isFiniteNumber(room.depth)
      ) {
        errors.push('INVALID_ROOM: 房间 ' + tag + ' 坐标/尺寸非有限数');
      } else if (room.width <= 0 || room.depth <= 0) {
        errors.push('INVALID_ROOM: 房间 ' + tag + ' 宽深需大于 0');
      }
    });
  }
  if (!Array.isArray(spec.walls)) {
    errors.push('INVALID_WALLS: walls 需为数组');
  } else {
    if (spec.walls.length === 0) warnings.push('NO_WALLS: 缺少墙段');
    spec.walls.forEach(function (wall, index) {
      if (
        !wall ||
        typeof wall !== 'object' ||
        !isFiniteNumber(wall.x1) ||
        !isFiniteNumber(wall.y1) ||
        !isFiniteNumber(wall.x2) ||
        !isFiniteNumber(wall.y2)
      ) {
        errors.push('INVALID_WALL: walls[' + index + '] 端点无效');
        return;
      }
      if (wall.x1 === wall.x2 && wall.y1 === wall.y2) {
        errors.push('WALL_DEGENERATE: walls[' + index + '] 长度为 0');
      }
      if (wall.openings !== undefined && !Array.isArray(wall.openings)) {
        errors.push('INVALID_WALL: walls[' + index + '].openings 需为数组');
      }
    });
  }
  if (!Array.isArray(spec.furniture)) {
    errors.push('INVALID_FURNITURE: furniture 需为数组');
  } else {
    const furnitureIds = {};
    spec.furniture.forEach(function (item, index) {
      const tag = item && item.id ? item.id : '#' + index;
      if (!item || typeof item !== 'object') {
        errors.push('INVALID_FURNITURE: furniture[' + index + '] 不是对象');
        return;
      }
      if (typeof item.id !== 'string' || !item.id) {
        errors.push('INVALID_FURNITURE: furniture[' + index + '] 缺少 id');
      } else if (furnitureIds[item.id]) {
        warnings.push('DUPLICATE_FURNITURE_ID: 家具 id 重复 ' + item.id);
      } else {
        furnitureIds[item.id] = true;
      }
      if (typeof item.modelId !== 'string' || !item.modelId) {
        errors.push('INVALID_FURNITURE: 家具 ' + tag + ' 缺少 modelId');
      }
      if (!isFiniteNumber(item.x) || !isFiniteNumber(item.y)) {
        errors.push('INVALID_FURNITURE: 家具 ' + tag + ' 坐标无效');
      }
      if (FURNITURE_SOURCES.indexOf(item.source) < 0) {
        errors.push('INVALID_FURNITURE_SOURCE: 家具 ' + tag + ' source 无效');
      }
      const dims = item.dimensions;
      if (
        !dims ||
        !isFiniteNumber(dims.width) ||
        !isFiniteNumber(dims.depth) ||
        !isFiniteNumber(dims.height) ||
        dims.width <= 0 ||
        dims.depth <= 0 ||
        dims.height <= 0
      ) {
        errors.push('INVALID_FURNITURE_DIMENSIONS: 家具 ' + tag + ' 尺寸无效');
      }
      if (!item.appearance || !isFiniteNumber(item.appearance.confidence)) {
        errors.push('MISSING_FURNITURE_CONFIDENCE: 家具 ' + tag + ' 缺少 confidence');
      }
    });
  }
  if (!spec.lighting || typeof spec.lighting !== 'object') {
    errors.push('INVALID_LIGHTING: 缺少 lighting');
  } else {
    const kd = spec.lighting.keyDirection;
    if (!Array.isArray(kd) || kd.length < 3 || !kd.slice(0, 3).every(isFiniteNumber)) {
      errors.push('INVALID_LIGHTING: lighting.keyDirection 需为 3 个有限数');
    }
    if (
      !isFiniteNumber(spec.lighting.confidence) ||
      spec.lighting.confidence < 0 ||
      spec.lighting.confidence > 1
    ) {
      errors.push('INVALID_LIGHTING: lighting.confidence 需在 0~1');
    }
  }
  if (!Array.isArray(spec.textures)) {
    errors.push('INVALID_TEXTURES: textures 需为数组');
  }
  if (!Array.isArray(spec.provenance)) {
    errors.push('INVALID_PROVENANCE: provenance 需为数组');
  }
  return { valid: errors.length === 0, errors: errors, warnings: warnings };
}

/**
 * 稳定序列化（按 keys 排序，便于 diff 与哈希）。
 */
function serializeSceneSpec(spec) {
  return stableStringify(normalizeSceneSpec(spec));
}

/**
 * 从现有 floorplan 结构生成 SceneSpec。
 */
function fromFloorplan(fp, options) {
  if (!fp || typeof fp !== 'object' || !fp.bounds || !Array.isArray(fp.rooms)) {
    throw new Error('fromFloorplan 需要包含 bounds 与 rooms 的户型对象');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.parsedAt === 'string' ? opts.parsedAt : new Date().toISOString();
  const bounds = {
    width: round2(numberOr(fp.bounds.width, 0)),
    depth: round2(numberOr(fp.bounds.depth, 0)),
    height: round2(numberOr(fp.bounds.height, 2.9)),
  };
  const rooms = normalizeRooms(fp.rooms);
  let walls;
  if (Array.isArray(fp.walls) && fp.walls.length > 0) {
    walls = normalizeWalls(fp.walls);
  } else {
    walls = buildWallSegments({ rooms: rooms, bounds: bounds }).map(function (seg) {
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
  const rawItems = Array.isArray(fp.demoItems)
    ? fp.demoItems
    : Array.isArray(fp.furniture)
      ? fp.furniture
      : [];
  const furniture = rawItems
    .filter(function (item) {
      return item && typeof item === 'object';
    })
    .map(function (item, index) {
      const dims =
        item.dimensions && typeof item.dimensions === 'object' ? item.dimensions : {};
      let source = typeof item.source === 'string' ? item.source : 'preset';
      if (FURNITURE_SOURCES.indexOf(source) < 0) source = 'preset';
      const appearance =
        item.appearance && typeof item.appearance === 'object'
          ? clone(item.appearance)
          : { color: null, textureAssetId: null, material: null, bbox2d: null, confidence: 0.95 };
      const mesh =
        item.mesh && typeof item.mesh === 'object'
          ? clone(item.mesh)
          : { type: 'glb', uri: item.meshSource || null, scale: 1, offset: [0, 0, 0] };
      const placement =
        item.placement && typeof item.placement === 'object'
          ? clone(item.placement)
          : { valid: true, clearances: {}, locked: false };
      return {
        id: typeof item.id === 'string' && item.id ? item.id : 'furniture-' + (index + 1),
        modelId: typeof item.modelId === 'string' ? item.modelId : '',
        name: typeof item.name === 'string' ? item.name : '',
        category:
          typeof item.category === 'string'
            ? item.category
            : typeof item.modelId === 'string'
              ? item.modelId
              : '',
        x: round2(numberOr(item.x, 0)),
        y: round2(numberOr(item.y, 0)),
        rotation: round2(numberOr(item.rotation, 0)),
        dimensions: {
          width: round2(numberOr(dims.width, 0)),
          depth: round2(numberOr(dims.depth, 0)),
          height: round2(numberOr(dims.height, 0)),
        },
        source: source,
        appearance: appearance,
        mesh: mesh,
        placement: placement,
      };
    });
  const confidence =
    opts.confidence !== undefined ? parseConfidence(opts.confidence, 0.95) : 0.95;
  const spec = normalizeSceneSpec({
    sources: {
      floorplan: {
        status: typeof opts.status === 'string' ? opts.status : 'validated',
        confidence: confidence,
        parsedAt: now,
        assetId: typeof opts.assetId === 'string' ? opts.assetId : fp.id || null,
      },
    },
    bounds: bounds,
    rooms: rooms,
    walls: walls,
    cutouts: normalizeCutouts(fp.cutouts),
    outline: normalizeOutlinePoints(fp.outline),
    furniture: furniture,
    meta: {
      id: fp.id || null,
      name: fp.name || null,
      sourceNote: fp.sourceNote || '',
    },
    provenance: [],
  });
  if (opts.dimensionChain !== undefined) spec.dimensionChain = clone(opts.dimensionChain);
  const inputHash = hashString(
    stableStringify({
      id: fp.id || null,
      bounds: fp.bounds,
      rooms: fp.rooms,
      demoItems: rawItems,
    })
  );
  const outputHash = hashString(
    stableStringify({ bounds: spec.bounds, rooms: spec.rooms, walls: spec.walls })
  );
  spec.provenance.push({
    step: 'fromFloorplan',
    method: 'floorplan-import',
    inputHash: inputHash,
    outputHash: outputHash,
    confidence: confidence,
    timestamp: now,
  });
  return spec;
}

/**
 * 转回现有 floorplan 结构，可直接喂给 checkFloorplanPlacement / buildWallSegments / renderer。
 */
function toFloorplan(spec) {
  const s = normalizeSceneSpec(spec);
  const meta = s.meta && typeof s.meta === 'object' ? s.meta : {};
  const demoItems = s.furniture.map(function (item) {
    const out = {
      id: item.id,
      modelId: item.modelId,
      name: item.name,
      dimensions: {
        width: item.dimensions.width,
        depth: item.dimensions.depth,
        height: item.dimensions.height,
      },
      x: item.x,
      y: item.y,
      rotation: item.rotation,
    };
    if (item.mesh && item.mesh.uri !== null && item.mesh.uri !== undefined) {
      out.meshSource = item.mesh.uri;
    }
    return out;
  });
  return {
    id: meta.id || 'floorplan',
    name: meta.name || '未命名户型',
    sourceNote: meta.sourceNote || '',
    cutouts: s.cutouts.map(function (cutout) {
      return {
        id: cutout.id,
        x: cutout.x,
        y: cutout.y,
        width: cutout.width,
        depth: cutout.depth,
      };
    }),
    outline: s.outline.map(function (p) {
      return { x: p.x, y: p.y };
    }),
    bounds: {
      width: s.bounds.width,
      depth: s.bounds.depth,
      height: s.bounds.height,
    },
    rooms: s.rooms.map(function (room) {
      return {
        id: room.id,
        name: room.name,
        x: room.x,
        y: room.y,
        width: room.width,
        depth: room.depth,
        color: room.color,
      };
    }),
    walls: s.walls.map(function (wall) {
      const out = {
        x1: wall.x1,
        y1: wall.y1,
        x2: wall.x2,
        y2: wall.y2,
        exterior: !!wall.exterior,
      };
      if (Array.isArray(wall.openings) && wall.openings.length > 0) {
        out.openings = clone(wall.openings);
      }
      return out;
    }),
    demoItems: demoItems,
  };
}

function hasFloorplanGeometry(spec) {
  return (
    !!spec &&
    !!spec.bounds &&
    isFiniteNumber(spec.bounds.width) &&
    spec.bounds.width > 0 &&
    isFiniteNumber(spec.bounds.depth) &&
    spec.bounds.depth > 0 &&
    Array.isArray(spec.rooms) &&
    spec.rooms.length > 0
  );
}

function isFloorplanGeometryLocked(spec) {
  const src = spec && spec.sources && spec.sources.floorplan;
  return !!(src && src.status === 'validated' && hasFloorplanGeometry(spec));
}

function defaultFurnitureSource(sourceName) {
  if (sourceName === 'photo') return 'photo';
  if (sourceName === 'roomVisual') return 'video';
  if (sourceName === 'floorplan') return 'preset';
  return 'manual';
}

function uniqueFurnitureId(list, sourceName, index) {
  const used = {};
  list.forEach(function (item) {
    if (item && item.id) used[item.id] = true;
  });
  let candidate = sourceName + '-furniture-' + (index + 1);
  let n = index + 1;
  while (used[candidate]) {
    n += 1;
    candidate = sourceName + '-furniture-' + n;
  }
  return candidate;
}

/**
 * 将某个来源的部分结果合并进 SceneSpec。
 * 规则：
 * - 不修改入参，返回新的归一化 SceneSpec；
 * - 已验证的 floorplan 几何（bounds/rooms/walls/dimensionChain）默认锁定，
 *   低级/未带置信度的视觉来源不能覆盖；
 * - 仅当 patch 显式给出更高 confidence 且调用方传 options.force === true 时才允许覆盖；
 * - provenance 记录每次合并的输入/输出哈希与被拒绝字段。
 */
function mergeSource(spec, sourceName, patch, options) {
  if (SOURCE_NAMES.indexOf(sourceName) < 0) {
    throw new Error('未知 SceneSpec 来源: ' + sourceName);
  }
  const opts =
    options && typeof options === 'object'
      ? options
      : options === true
        ? { force: true }
        : {};
  const base = normalizeSceneSpec(spec);
  const inputHash = hashString(stableStringify(base));
  const out = normalizeSceneSpec(base);
  const incoming = patch && typeof patch === 'object' ? patch : {};
  const oldSource = out.sources[sourceName];
  const oldSourceConfidence = parseConfidence(oldSource.confidence, 0);
  const patchConfidence =
    incoming.confidence !== undefined ? parseConfidence(incoming.confidence, 0) : null;
  const oldFloorConfidence = parseConfidence(out.sources.floorplan.confidence, 0);
  const locked = isFloorplanGeometryLocked(out);
  const hasIncomingGeometry = GEOMETRY_FIELDS.some(function (field) {
    return incoming[field] !== undefined;
  });
  const geometryAllowed =
    hasIncomingGeometry &&
    (!locked ||
      ((opts.force === true || incoming.force === true) &&
        patchConfidence !== null &&
        patchConfidence > oldFloorConfidence));
  const rejected = [];
  const accepted = [];

  if (hasIncomingGeometry) {
    GEOMETRY_FIELDS.forEach(function (field) {
      if (incoming[field] === undefined) return;
      if (!geometryAllowed) {
        rejected.push(field);
        return;
      }
      accepted.push(field);
      if (field === 'bounds') {
        const partial =
          incoming.bounds && typeof incoming.bounds === 'object' ? incoming.bounds : {};
        out.bounds = normalizeBounds(Object.assign({}, out.bounds, partial));
      } else if (field === 'rooms') {
        out.rooms = normalizeRooms(incoming.rooms);
      } else if (field === 'walls') {
        out.walls = normalizeWalls(incoming.walls);
      } else if (field === 'cutouts') {
        out.cutouts = normalizeCutouts(incoming.cutouts);
      } else if (field === 'outline') {
        out.outline = normalizeOutlinePoints(incoming.outline);
      } else if (field === 'dimensionChain') {
        out.dimensionChain = clone(incoming.dimensionChain);
      }
    });
  }

  const geometryRejectedForFloorplan = sourceName === 'floorplan' && rejected.length > 0;
  if (!geometryRejectedForFloorplan) {
    if (patchConfidence !== null) oldSource.confidence = patchConfidence;
    if (typeof incoming.status === 'string') oldSource.status = incoming.status;
    else if (!oldSource.status || oldSource.status === 'pending') oldSource.status = 'merged';
    ['method', 'assetId', 'cameraPose', 'parsedAt'].forEach(function (key) {
      if (incoming[key] !== undefined) oldSource[key] = clone(incoming[key]);
    });
  }

  let contentApplied = false;
  if (Array.isArray(incoming.furniture)) {
    const rawList = incoming.furniture;
    const incomingFurniture = [];
    rawList.forEach(function (rawItem, index) {
      if (!rawItem || typeof rawItem !== 'object') return;
      const normalized = normalizeFurniture([rawItem])[0];
      if (!normalized) return;
      if (typeof rawItem.id !== 'string' || !rawItem.id) {
        normalized.id = uniqueFurnitureId(out.furniture, sourceName, index);
      }
      if (rawItem.source === undefined) {
        normalized.source = defaultFurnitureSource(sourceName);
      }
      const rawAppearance =
        rawItem.appearance && typeof rawItem.appearance === 'object' ? rawItem.appearance : {};
      if (rawAppearance.confidence === undefined) {
        normalized.appearance.confidence =
          patchConfidence === null ? 0.5 : patchConfidence;
      }
      incomingFurniture.push(normalized);
    });
    incomingFurniture.forEach(function (item) {
      let replaced = false;
      for (let i = 0; i < out.furniture.length; i++) {
        if (out.furniture[i].id === item.id) {
          out.furniture[i] = item;
          replaced = true;
          break;
        }
      }
      if (!replaced) out.furniture.push(item);
    });
    contentApplied = true;
  }

  if (incoming.lighting && typeof incoming.lighting === 'object') {
    const existingConfidence = parseConfidence(out.lighting.confidence, 0);
    const acceptLighting =
      existingConfidence <= 0 ||
      patchConfidence === null ||
      patchConfidence >= existingConfidence;
    if (acceptLighting) {
      const mergedLighting = normalizeLighting(
        Object.assign({}, out.lighting, incoming.lighting)
      );
      if (incoming.lighting.confidence === undefined && patchConfidence !== null) {
        mergedLighting.confidence = patchConfidence;
      }
      out.lighting = mergedLighting;
      accepted.push('lighting');
      contentApplied = true;
    } else {
      rejected.push('lighting');
    }
  }

  if (Array.isArray(incoming.textures)) {
    const keyed = {};
    out.textures.forEach(function (texture) {
      keyed[texture.surface + ':' + texture.targetId] = texture;
    });
    incoming.textures.forEach(function (rawTexture) {
      if (!rawTexture || typeof rawTexture !== 'object') return;
      const normalized = normalizeTextures([rawTexture])[0];
      if (!normalized) return;
      if (rawTexture.confidence === undefined && patchConfidence !== null) {
        normalized.confidence = patchConfidence;
      }
      const key = normalized.surface + ':' + normalized.targetId;
      const existing = keyed[key];
      if (!existing || normalized.confidence >= existing.confidence) {
        keyed[key] = normalized;
      }
    });
    out.textures = Object.keys(keyed).map(function (key) {
      return keyed[key];
    });
    accepted.push('textures');
    contentApplied = true;
  }

  const outputHash = hashString(stableStringify(out));
  out.provenance.push({
    step: 'mergeSource:' + sourceName,
    method:
      typeof opts.method === 'string'
        ? opts.method
        : typeof incoming.method === 'string'
          ? incoming.method
          : sourceName,
    inputHash: inputHash,
    outputHash: outputHash,
    confidence: patchConfidence !== null ? patchConfidence : oldSourceConfidence,
    timestamp: typeof opts.timestamp === 'string' ? opts.timestamp : new Date().toISOString(),
    source: sourceName,
    applied: geometryAllowed || contentApplied,
    acceptedFields: accepted,
    rejectedFields: rejected,
  });
  return out;
}

module.exports = {
  VERSION,
  UNITS,
  COORDINATE,
  SOURCE_NAMES,
  createSceneSpec,
  validateSceneSpec,
  normalizeSceneSpec,
  serializeSceneSpec,
  fromFloorplan,
  toFloorplan,
  mergeSource,
  parseConfidence,
  hashString,
  stableStringify,
};
