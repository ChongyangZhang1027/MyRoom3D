/**
 * 可替换的重建能力接口层
 * -------------------------------------------------------------
 * 前端页面只调用 reconstructRoom / reconstructObject，不绑定任何具体算法或模型。
 * 第一版适配器：
 *   - room: manual-dimensions（用户直接输入长宽高）
 *   - object: preset-glb（从预置 GLB 目录中读取真实尺寸）
 * 后续可注册新适配器（RoomPlan / ARCore / Depth Anything / DUSt3R 等），
 * 只需实现相同的返回结构，无需改动页面交互代码。
 */
const { getModel } = require('./models');

function normalizeRoom(input) {
  const width = Number(input && input.width);
  const depth = Number(input && input.depth);
  const height = Number(input && input.height);
  if (!isFinite(width) || !isFinite(depth) || !isFinite(height)) {
    return { error: '请输入有效的房间长、宽、高' };
  }
  if (width < 1 || width > 20 || depth < 1 || depth > 20) {
    return { error: '房间长宽需在 1 ~ 20 米之间' };
  }
  if (height < 2 || height > 6) {
    return { error: '房间层高需在 2 ~ 6 米之间' };
  }
  return {
    data: {
      width: Math.round(width * 100) / 100,
      depth: Math.round(depth * 100) / 100,
      height: Math.round(height * 100) / 100,
      source: 'manual-dimensions',
      confidence: 'exact',
    },
    error: null,
  };
}

const manualRoomReconstructor = {
  id: 'manual-dimensions',
  label: '手动尺寸输入',
  reconstructRoom: function (input) {
    return Promise.resolve(normalizeRoom(input));
  },
};

const presetObjectReconstructor = {
  id: 'preset-glb',
  label: '预置 GLB 模型',
  reconstructObject: function (input) {
    const model = getModel(input && input.modelId);
    if (!model) {
      return Promise.resolve({ data: null, error: '未找到该家具模型' });
    }
    return Promise.resolve({
      data: {
        modelId: model.id,
        name: model.name,
        dimensions: {
          width: model.width,
          depth: model.depth,
          height: model.height,
        },
        meshSource: model.mesh,
        source: 'preset-glb',
        confidence: 'catalog',
      },
      error: null,
    });
  },
};

let roomAdapter = manualRoomReconstructor;
let objectAdapter = presetObjectReconstructor;

function setRoomReconstructor(adapter) {
  if (!adapter || typeof adapter.reconstructRoom !== 'function') {
    throw new Error('room adapter must implement reconstructRoom(input)');
  }
  roomAdapter = adapter;
}

function setObjectReconstructor(adapter) {
  if (!adapter || typeof adapter.reconstructObject !== 'function') {
    throw new Error('object adapter must implement reconstructObject(input)');
  }
  objectAdapter = adapter;
}

function getRoomReconstructor() {
  return roomAdapter;
}

function getObjectReconstructor() {
  return objectAdapter;
}

function reconstructRoom(input) {
  return roomAdapter.reconstructRoom(input);
}

function reconstructObject(input) {
  return objectAdapter.reconstructObject(input);
}

module.exports = {
  normalizeRoom,
  setRoomReconstructor,
  setObjectReconstructor,
  getRoomReconstructor,
  getObjectReconstructor,
  reconstructRoom,
  reconstructObject,
};
