const planStore = require('../../utils/plan-store');

function formatTime(ts) {
  const d = new Date(ts);
  const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

Page({
  data: {
    plans: [],
  },

  onShow: function () {
    this.refresh();
  },

  refresh: function () {
    const res = planStore.listPlans();
    const plans = (res.data || []).map(function (p) {
      return {
        id: p.id,
        name: p.name,
        summary: p.summary || '',
        timeText: formatTime(p.updatedAt),
      };
    });
    this.setData({ plans: plans });
  },

  onLoadPlan: function (e) {
    const id = e.currentTarget.dataset.id;
    wx.reLaunch({ url: '/pages/index/index?planId=' + id });
  },

  onDeletePlan: function (e) {
    const self = this;
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '删除方案',
      content: '确定删除这个摆放方案吗？此操作不可恢复。',
      success: function (res) {
        if (!res.confirm) return;
        const out = planStore.removePlan(id);
        if (out.error) {
          wx.showToast({ title: '删除失败', icon: 'none' });
          return;
        }
        self.refresh();
        wx.showToast({ title: '已删除', icon: 'success' });
      },
    });
  },

  onGoHome: function () {
    wx.navigateBack({ delta: 1, fail: function () {
      wx.reLaunch({ url: '/pages/index/index' });
    } });
  },
});
