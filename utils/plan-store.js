/**
 * 摆放方案本地存储（第一版不做云端账号体系）
 * 返回的 store 接口与云端表访问接口形状一致，后续可平滑替换为云数据库。
 */
const KEY = 'furniture_fit_plans_v1';

function readAll() {
  try {
    const value = wx.getStorageSync(KEY);
    if (!value) return [];
    const arr = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    console.warn('[plan-store] read failed', e);
    return [];
  }
}

function writeAll(list) {
  try {
    wx.setStorageSync(KEY, list);
    return { data: list, error: null };
  } catch (e) {
    return { data: null, error: 'STORAGE_WRITE_FAILED' };
  }
}

function listPlans() {
  const all = readAll().sort(function (a, b) { return b.updatedAt - a.updatedAt; });
  return { data: all, error: null };
}

function getPlan(id) {
  const all = readAll();
  for (let i = 0; i < all.length; i++) {
    if (all[i].id === id) return { data: all[i], error: null };
  }
  return { data: null, error: 'NOT_FOUND' };
}

function savePlan(plan) {
  const all = readAll();
  const now = Date.now();
  const record = {
    id: plan.id || 'plan_' + now + '_' + Math.floor(Math.random() * 1000),
    name: plan.name || ('摆放方案 ' + all.length + 1),
    room: plan.room,
    items: plan.items,
    anchors: Array.isArray(plan.anchors) ? plan.anchors : [],
    photoPalette: plan.photoPalette || null,
    summary: plan.summary || '',
    createdAt: plan.createdAt || now,
    updatedAt: now,
  };
  let found = false;
  for (let i = 0; i < all.length; i++) {
    if (all[i].id === record.id) {
      all[i] = record;
      found = true;
      break;
    }
  }
  if (!found) all.push(record);
  const res = writeAll(all);
  return { data: res.error ? null : record, error: res.error };
}

function removePlan(id) {
  const all = readAll();
  const next = all.filter(function (p) { return p.id !== id; });
  if (next.length === all.length) return { data: null, error: 'NOT_FOUND' };
  const res = writeAll(next);
  return { data: res.error ? null : next, error: res.error };
}

module.exports = {
  listPlans,
  getPlan,
  savePlan,
  removePlan,
};

/* ------------------------------------------------------------------ */
/* 平面图版本本地存储（Phase 1 / P1-4）                                 */
/* 以下为追加的平面图版本持久化函数，不改变上方既有摆放方案逻辑。      */
/* ------------------------------------------------------------------ */

const FLOORPLAN_VERSIONS_KEY = 'furniture_fit_floorplan_versions_v1';
const ACTIVE_FLOORPLAN_KEY = 'furniture_fit_floorplan_active_v1';

function cloneFloorplanValue(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (e) {
    return null;
  }
}

function readFloorplanVersions() {
  try {
    const value = wx.getStorageSync(FLOORPLAN_VERSIONS_KEY);
    if (!value) return [];
    const arr = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    console.warn('[plan-store] floorplan read failed', e);
    return [];
  }
}

function writeFloorplanVersions(list) {
  try {
    wx.setStorageSync(FLOORPLAN_VERSIONS_KEY, list);
    return { data: list, error: null };
  } catch (e) {
    return { data: null, error: 'STORAGE_WRITE_FAILED' };
  }
}

function saveFloorplanVersion(version) {
  const input = version && typeof version === 'object' ? version : {};
  const all = readFloorplanVersions();
  const now = Date.now();
  const id =
    typeof input.id === 'string' && input.id
      ? input.id
      : 'fp_' + now + '_' + Math.floor(Math.random() * 1000);
  let existing = null;
  for (let i = 0; i < all.length; i++) {
    if (all[i] && all[i].id === id) {
      existing = all[i];
      break;
    }
  }
  const specInput =
    input.spec !== undefined
      ? input.spec
      : input.floorplan !== undefined
        ? input.floorplan
        : input.data !== undefined
          ? input.data
          : null;
  const record = {
    id: id,
    name:
      typeof input.name === 'string' && input.name
        ? input.name
        : existing && existing.name
          ? existing.name
          : '平面图版本 ' + (all.length + 1),
    spec: cloneFloorplanValue(specInput),
    summary:
      input.summary !== undefined
        ? String(input.summary)
        : existing && existing.summary
          ? existing.summary
          : '',
    createdAt:
      input.createdAt || (existing && existing.createdAt) || now,
    updatedAt: now,
  };
  let found = false;
  for (let i = 0; i < all.length; i++) {
    if (all[i] && all[i].id === record.id) {
      all[i] = record;
      found = true;
      break;
    }
  }
  if (!found) all.push(record);
  const res = writeFloorplanVersions(all);
  return { data: res.error ? null : record, error: res.error };
}

function listFloorplanVersions() {
  const all = readFloorplanVersions().sort(function (a, b) {
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
  return { data: all, error: null };
}

function loadFloorplanVersion(id) {
  if (!id) return { data: null, error: 'NOT_FOUND' };
  const all = readFloorplanVersions();
  for (let i = 0; i < all.length; i++) {
    if (all[i] && all[i].id === id) return { data: all[i], error: null };
  }
  return { data: null, error: 'NOT_FOUND' };
}

function setActiveFloorplanVersion(id) {
  if (!id) {
    try {
      if (typeof wx.removeStorageSync === 'function') {
        wx.removeStorageSync(ACTIVE_FLOORPLAN_KEY);
      } else {
        wx.setStorageSync(ACTIVE_FLOORPLAN_KEY, '');
      }
    } catch (e) {
      return { data: null, error: 'STORAGE_WRITE_FAILED' };
    }
    return { data: null, error: null };
  }
  const loaded = loadFloorplanVersion(id);
  if (loaded.error || !loaded.data) return { data: null, error: 'NOT_FOUND' };
  try {
    wx.setStorageSync(ACTIVE_FLOORPLAN_KEY, id);
    return { data: { id: id }, error: null };
  } catch (e) {
    return { data: null, error: 'STORAGE_WRITE_FAILED' };
  }
}

function getActiveFloorplanVersion() {
  try {
    const stored = wx.getStorageSync(ACTIVE_FLOORPLAN_KEY);
    if (!stored) return { data: null, error: null };
    const id =
      typeof stored === 'string'
        ? stored
        : stored && typeof stored === 'object' && stored.id
          ? stored.id
          : '';
    if (!id) return { data: null, error: null };
    const loaded = loadFloorplanVersion(id);
    if (loaded.error || !loaded.data) {
      return { data: null, error: loaded.error || 'NOT_FOUND' };
    }
    return { data: loaded.data, error: null };
  } catch (e) {
    console.warn('[plan-store] active floorplan read failed', e);
    return { data: null, error: null };
  }
}

function deleteFloorplanVersion(id) {
  const all = readFloorplanVersions();
  const next = all.filter(function (item) {
    return item && item.id !== id;
  });
  if (next.length === all.length) return { data: null, error: 'NOT_FOUND' };
  const res = writeFloorplanVersions(next);
  if (res.error) return { data: null, error: res.error };
  try {
    const active = wx.getStorageSync(ACTIVE_FLOORPLAN_KEY);
    const activeId =
      typeof active === 'string'
        ? active
        : active && typeof active === 'object' && active.id
          ? active.id
          : '';
    if (activeId && activeId === id) {
      if (typeof wx.removeStorageSync === 'function') {
        wx.removeStorageSync(ACTIVE_FLOORPLAN_KEY);
      } else {
        wx.setStorageSync(ACTIVE_FLOORPLAN_KEY, '');
      }
    }
  } catch (e) {
    // 清理 active 失败不影响版本删除结果
  }
  return { data: next, error: null };
}

module.exports.saveFloorplanVersion = saveFloorplanVersion;
module.exports.listFloorplanVersions = listFloorplanVersions;
module.exports.loadFloorplanVersion = loadFloorplanVersion;
module.exports.setActiveFloorplanVersion = setActiveFloorplanVersion;
module.exports.getActiveFloorplanVersion = getActiveFloorplanVersion;
module.exports.deleteFloorplanVersion = deleteFloorplanVersion;
