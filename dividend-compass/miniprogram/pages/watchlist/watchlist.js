// pages/watchlist/watchlist.js —— 我的关注：各模块自选集中呈现（股票/ETF 行情 + 贵金属现货）
const util = require('../../utils/util');

Page({
  data: {
    loading: true,
    error: '',
    manageMode: false,   // 管理模式：排序/删除
    stocks: null,      // 股票自选（含行情）
    etfs: null,        // ETF/基金自选（含行情）
    golds: null,       // 贵金属现货自选（用户收藏的品种）
  },

  onLoad() {
    this.load();
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },

  onUnload() {
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const [list, gold] = await Promise.all([
        util.callFavorites('list').catch(() => []),
        util.callService('goldBrief').catch(() => null),
      ]);
      const enrichedRes = util.enrichGoldFavorites(Array.isArray(list) ? list : [], gold);
      const arr = enrichedRes.list;
      const codes = arr.map((it) => ({ code: it.code, market: it.market }));
      let quotes = [];
      if (codes.length) {
        quotes = await util.callService('quotes', { list: codes }).catch(() => []);
      }
      const qMap = {};
      quotes.forEach((q) => { qMap[q.code] = q; });
      // 红利指标（TTM股息率/PE/行业）：数据集未就绪时后台预热，本次先显示占位
      let metrics = {};
      let metricsReady = false;
      try {
        const m = await util.callService('watchMetrics', {
          codes: codes.filter((c) => c.market !== 'GOLD').map((c) => c.code),
        });
        metricsReady = !!(m && m.ready);
        ((m && m.rows) || []).forEach((r) => { metrics[r.code] = r; });
      } catch (e) { /* 指标失败不影响行情列表 */ }
      this._metrics = metrics;
      this._metricsReady = metricsReady;

      const enriched = arr.map((it) => {
        const isEtf = !it.isGold && /^(51|15|56|58|16)/.test(it.code);
        const row = Object.assign({}, it, {
          price: it.isGold ? it.price : (qMap[it.code] ? qMap[it.code].price : null),
          changePercent: it.isGold ? it.changePercent : (qMap[it.code] ? qMap[it.code].changePercent : null),
          isEtf: isEtf,
        });
        row.infoText = this.buildInfoText(row, metrics, metricsReady);
        return row;
      });
      const stocks = enriched.filter((x) => !x.isGold && !x.isEtf);
      const etfs = enriched.filter((x) => x.isEtf);
      this.setData({
        loading: false,
        golds: enriched.filter((x) => x.isGold),
        stocks: stocks,
        etfs: etfs,
      });
      // 数据集未就绪：3 秒后静默重试一次，不阻塞当前列表
      if (!metricsReady && !this._metricRetry && (stocks.length || etfs.length)) {
        this._metricRetry = 1;
        this._retryTimer = setTimeout(() => this.fillMetrics(), 3000);
      }
    } catch (e) {
      this.setData({ loading: false, error: e.message || '加载失败' });
    }
  },

  /** 单行红利指标文案 */
  buildInfoText(it, metrics, metricsReady, failed) {
    if (!it || it.isGold) return '';
    if (it.isEtf) return '场内基金 · 查看行情与走势';
    const m = metrics && metrics[it.code];
    if (!m) {
      if (failed) return '红利指标暂不可用 · 下拉重试';
      return metricsReady ? '股息率 -- · 暂无分红数据' : '股息率加载中…';
    }
    const parts = ['股息率 ' + (m.ttmYield === null || m.ttmYield === undefined ? '--' : m.ttmYield + '%')];
    if (m.peTTM !== null && m.peTTM !== undefined && isFinite(m.peTTM)) parts.push('PE ' + Number(m.peTTM).toFixed(1));
    if (m.board) parts.push(m.board);
    return parts.join(' · ');
  },

  /** 数据集预热完成后补填指标（只更新文案，不重拉行情） */
  async fillMetrics() {
    const list = (this.data.stocks || []).concat(this.data.etfs || []);
    if (!list.length) return;
    try {
      const m = await util.callService('watchMetrics', { codes: list.map((x) => x.code) });
      if (!m || !m.ready) {
        // 数据集仍在构建：最多再静默重试 2 次
        if ((this._metricRetry || 0) < 2) {
          this._metricRetry = (this._metricRetry || 0) + 1;
          this._retryTimer = setTimeout(() => this.fillMetrics(), 5000);
        } else {
          const annotate = (arr) => (arr || []).map((it) => Object.assign({}, it, {
            infoText: this.buildInfoText(it, {}, true, true),
          }));
          this.setData({ stocks: annotate(this.data.stocks), etfs: annotate(this.data.etfs) });
        }
        return;
      }
      const map = {};
      (m.rows || []).forEach((r) => { map[r.code] = r; });
      this._metrics = map;
      this._metricsReady = true;
      const annotate = (arr) => (arr || []).map((it) => Object.assign({}, it, {
        infoText: this.buildInfoText(it, map, true),
      }));
      this.setData({ stocks: annotate(this.data.stocks), etfs: annotate(this.data.etfs) });
    } catch (e) { /* 静默 */ }
  },

  /* ---------- 管理模式：自定义排序 / 删除 ---------- */
  toggleManage() {
    this.setData({ manageMode: !this.data.manageMode });
  },

  /** 组内上移/下移（用户自定义排序），即时写回云端 */
  moveRow(e) {
    if (!this.data.manageMode) return;
    const { group, idx, dir } = e.currentTarget.dataset;
    const arr = this.data[group];
    const i = Number(idx);
    const j = dir === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= arr.length) return;
    const next = arr.slice();
    const tmp = next[i];
    next[i] = next[j];
    next[j] = tmp;
    this.setData({ [group]: next });
    this.saveOrder();
  },

  /** 保存自定义顺序：stocks 顺序 + etfs 顺序 = 完整序列 */
  async saveOrder() {
    try {
      const codes = this.data.stocks.concat(this.data.etfs).map((x) => x.code);
      await util.callFavorites('reorder', { codes });
    } catch (e) {
      wx.showToast({ title: '排序保存失败', icon: 'none' });
    }
  },

  goStock(e) {
    if (this.data.manageMode) return;   // 管理模式下不跳详情
    const d = e.currentTarget.dataset;
    if (d.gold) {   // 贵金属现货 → 跳拾金观察模块
      wx.navigateTo({ url: '/pages/gold/gold' });
      return;
    }
    wx.navigateTo({ url: '/pages/stock/stock?code=' + d.code + '&name=' + encodeURIComponent(d.name || '') });
  },

  goRemove(e) {
    const code = e.currentTarget.dataset.code;
    wx.showModal({
      title: '移除关注',
      content: '将 "' + (e.currentTarget.dataset.name || code) + '" 从自选中移除？',
      success: async (res) => {
        if (!res.confirm) return;
        try {
          await util.callFavorites('remove', { code });
          wx.showToast({ title: '已移除', icon: 'none' });
          this.load();
        } catch (err) {
          wx.showToast({ title: '移除失败', icon: 'none' });
        }
      },
    });
  },
});
