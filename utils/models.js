/**
 * 预置家具目录（第一版：真实尺寸标注 + 轻量 GLB 模型）
 * 尺寸单位：米；宽=局部 X，深=局部 Y，高=局部 Z
 * 后续替换为云端三维重建结果时，只需让重建接口返回相同的 dimensions 与 meshSource。
 */
const CATALOG = [
  {
    id: 'sofa',
    name: '双人沙发',
    category: '客厅',
    width: 1.7,
    depth: 0.85,
    height: 0.8,
    color: '#6b8093',
    mesh: '/assets/models/sofa.glb',
    icon: '🛋',
  },
  {
    id: 'coffee-table',
    name: '茶几',
    category: '客厅',
    width: 1.0,
    depth: 0.55,
    height: 0.42,
    color: '#b08658',
    mesh: '/assets/models/coffee-table.glb',
    icon: '▭',
  },
  {
    id: 'tv-stand',
    name: '电视柜',
    category: '客厅',
    width: 1.5,
    depth: 0.4,
    height: 0.5,
    color: '#a67c52',
    mesh: '/assets/models/tv-stand.glb',
    icon: '▬',
  },
  {
    id: 'dining-table',
    name: '餐桌',
    category: '餐厅',
    width: 1.4,
    depth: 0.8,
    height: 0.75,
    color: '#b88656',
    mesh: '/assets/models/dining-table.glb',
    icon: '▤',
  },
  {
    id: 'chair',
    name: '餐椅',
    category: '餐厅',
    width: 0.45,
    depth: 0.45,
    height: 0.85,
    color: '#b08658',
    mesh: '/assets/models/chair.glb',
    icon: '🪑',
  },
  {
    id: 'bed',
    name: '双人床',
    category: '卧室',
    width: 1.8,
    depth: 2.0,
    height: 1.1,
    color: '#c7b9a5',
    mesh: '/assets/models/bed.glb',
    icon: '🛏',
  },
  {
    id: 'wardrobe',
    name: '衣柜',
    category: '卧室',
    width: 1.6,
    depth: 0.6,
    height: 2.2,
    color: '#c8a579',
    mesh: '/assets/models/wardrobe.glb',
    icon: '▥',
  },
  {
    id: 'desk',
    name: '书桌',
    category: '书房',
    width: 1.2,
    depth: 0.6,
    height: 0.75,
    color: '#c29567',
    mesh: '/assets/models/desk.glb',
    icon: '▤',
  },
  {
    id: 'bookshelf',
    name: '书架',
    category: '书房',
    width: 0.8,
    depth: 0.35,
    height: 1.8,
    color: '#a67c52',
    mesh: '/assets/models/bookshelf.glb',
    icon: '▥',
  },
];

const CATALOG_MAP = {};
for (let i = 0; i < CATALOG.length; i++) {
  CATALOG_MAP[CATALOG[i].id] = CATALOG[i];
}

function getModel(modelId) {
  return CATALOG_MAP[modelId] || null;
}

function getDimensions(modelId) {
  const m = CATALOG_MAP[modelId];
  return m ? { width: m.width, depth: m.depth, height: m.height } : null;
}

/** 家具实例优先使用重建接口返回的尺寸，未指定时回退到预置目录 */
function getItemDimensions(item) {
  if (item && item.dimensions && item.dimensions.width && item.dimensions.depth) {
    return item.dimensions;
  }
  return item ? getDimensions(item.modelId) : null;
}

function formatSize(n) {
  return (Math.round(n * 100) / 100).toFixed(2);
}

module.exports = {
  CATALOG,
  CATALOG_MAP,
  getModel,
  getDimensions,
  getItemDimensions,
  formatSize,
};
