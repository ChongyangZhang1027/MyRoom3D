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
