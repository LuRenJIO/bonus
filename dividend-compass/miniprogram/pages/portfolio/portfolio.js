// pages/portfolio/portfolio.js —— 收息记账：持仓组合的分红收益统计
const util = require('../../utils/util');
const config = require('../../config');

Page({
  data: {
    loading: true,
    error: '',
    holdings: [],       // 持仓（含云函数计算的行情/股息字段）
    summary: null,      // 组合汇总
    viewMode: 'advanced', // advanced=红利进阶 | pension=养老视角
    goal: null,           // {annualGoal, monthlyExpense}
    goalPercent: 0,
    goalGap: 0,
    coverMonths: null,
    yearsToGoal: null,
    // 添加持仓表单
    showForm: false,
    keyword: '',
    suggestions: [],
    searching: false,
    picked: null,       // {code, name, market}
    shares: '',
    cost: '',
    saving: false,
  },

  searchTimer: null,

  onLoad() {
    this.loadPortfolio();
  },

  onPullDownRefresh() {
    this.loadPortfolio().then(() => wx.stopPullDownRefresh());
  },

  async loadPortfolio() {
    if (!this.data.holdings.length) this.setData({ loading: true, error: '' });
    try {
      const [list, profile] = await Promise.all([
        util.callFavorites('holdingList'),
        util.callFavorites('userProfile').catch(() => null),
      ]);
      const settings = (profile && profile.settings) || {};
      this._settings = settings;
      const goal = settings.incomeGoal && settings.incomeGoal.annualGoal ? settings.incomeGoal : null;
      if (!list.length) {
        this.setData({
          loading: false, error: '', holdings: [], summary: null, cashflow: null,
          goal: goal,
          goalPercent: 0, goalGap: 0, coverMonths: null, yearsToGoal: null,
        });
        return;
      }
      const d = await util.callService('portfolio', {
        holdings: list.map((h) => ({ code: h.code, market: h.market, shares: h.shares, cost: h.cost })),
      });
      // 现金流月历：柱高归一化（确定+预估两层）+ 柱顶数值 JS 侧格式化（WXML 不支持函数调用）
      const cf = d.cashflow || null;
      let cfMax = 1;
      if (cf && cf.months) {
        cf.months.forEach((m) => { cfMax = Math.max(cfMax, m.confirmed + m.estimated); });
        cf.months.forEach((m) => {
          const total = m.confirmed + m.estimated;
          m.hConf = Math.round((m.confirmed / cfMax) * 130);
          m.hEst = Math.round((m.estimated / cfMax) * 130);
          m.hasBar = total > 0;
          m.valText = total >= 10000 ? (total / 10000).toFixed(1) + '万' : String(Math.round(total));
        });
        cf.confirmedSum = +cf.months.reduce((s, m) => s + m.confirmed, 0).toFixed(2);
        cf.estimatedSum = +cf.months.reduce((s, m) => s + m.estimated, 0).toFixed(2);
      }
      const summary = d.summary || null;
      if (summary) {
        if (summary.weightedCostYield === undefined) summary.weightedCostYield = null;
        if (summary.dpsGrowth === undefined) summary.dpsGrowth = null;
      }
      const items = d.items || [];
      items.forEach((it) => {
        if (it.costYield === undefined) it.costYield = null;
        if (it.cumDiv5y === undefined) it.cumDiv5y = 0;
        if (it.dpsGrowth === undefined) it.dpsGrowth = null;
      });
      this.setData(Object.assign({
        loading: false, error: '',
        holdings: items,
        summary: summary,
        cashflow: cf,
        goal: goal,
      }, this.computeGoal(goal, summary)));
    } catch (e) {
      this.setData({ loading: false, error: e.message || '加载失败' });
    }
  },

  /* ---------- 视角切换：红利进阶（默认）/ 养老视角 ---------- */
  onSwitchView(e) {
    const mode = e.currentTarget.dataset.mode === 'pension' ? 'pension' : 'advanced';
    if (mode === this.data.viewMode) return;
    this.setData({ viewMode: mode });
  },

  /* ---------- 收息目标（养老视角） ---------- */
  computeGoal(goal, summary) {
    const empty = { goalPercent: 0, goalGap: 0, coverMonths: null, yearsToGoal: null };
    if (!goal || !(goal.annualGoal > 0) || !summary) return empty;
    const current = summary.expectedAnnual || 0;
    const percent = Math.min(100, Math.round((current / goal.annualGoal) * 100));
    const gap = +Math.max(0, goal.annualGoal - current).toFixed(2);
    const coverMonths = goal.monthlyExpense > 0 ? +(current / 12 / goal.monthlyExpense).toFixed(1) : null;
    let yearsToGoal = null;
    if (gap <= 0) {
      yearsToGoal = 0;
    } else if (current > 0 && summary.dpsGrowth !== null && summary.dpsGrowth !== undefined && isFinite(summary.dpsGrowth)) {
      const gr = Math.min(0.15, Math.max(0, summary.dpsGrowth / 100));
      if (gr > 0) yearsToGoal = +(Math.log(goal.annualGoal / current) / Math.log(1 + gr)).toFixed(1);
    }
    return { goalPercent: percent, goalGap: gap, coverMonths: coverMonths, yearsToGoal: yearsToGoal };
  },

  async openGoalEditor() {
    const cur = this.data.goal || {};
    let r1;
    try {
      r1 = await wx.showModal({
        title: '年度收息目标',
        content: '设定希望一年收到的税前股息总额（元）',
        editable: true,
        placeholderText: cur.annualGoal ? '当前 ' + cur.annualGoal + '，输入新目标' : '如 30000',
        confirmText: '下一步',
      });
    } catch (e) { return; }
    if (!r1.confirm) return;
    const annualGoal = parseFloat(r1.content);
    if (!(annualGoal > 0)) {
      wx.showToast({ title: '请输入大于 0 的金额', icon: 'none' });
      return;
    }
    let monthlyExpense = cur.monthlyExpense || null;   // 取消第二步时保留原支出设置
    try {
      const r2 = await wx.showModal({
        title: '每月生活支出（可跳过）',
        content: '用于计算"息覆生活"可覆盖的月数，仅作个人记录',
        editable: true,
        placeholderText: cur.monthlyExpense ? '当前 ' + cur.monthlyExpense + '，可修改' : '如 5000，留空跳过',
        confirmText: '保存',
      });
      if (r2.confirm) {
        if (r2.content) {
          const v = parseFloat(r2.content);
          if (!(v > 0)) {
            wx.showToast({ title: '支出金额格式不正确', icon: 'none' });
            return;
          }
          monthlyExpense = v;
        } else {
          monthlyExpense = null;   // 明确留空 = 不计算覆盖月数
        }
      }
    } catch (e) { /* 取消或异常：保留原设置 */ }
    await this.saveGoal(annualGoal, monthlyExpense);
  },

  async saveGoal(annualGoal, monthlyExpense) {
    const settings = Object.assign({}, this._settings || {});
    settings.incomeGoal = {
      annualGoal: +annualGoal,
      monthlyExpense: monthlyExpense || null,
      updatedAt: Date.now(),
    };
    try {
      await util.callFavorites('userSet', { patch: { settings: settings } });
      this._settings = settings;
      this.setData(Object.assign({ goal: settings.incomeGoal }, this.computeGoal(settings.incomeGoal, this.data.summary)));
      wx.showToast({ title: '目标已保存', icon: 'success' });
    } catch (e) {
      wx.showToast({ title: e.message || '保存失败', icon: 'none' });
    }
  },

  goTaxCalc() {
    // 带入今年已收分红作为默认计算基数
    if (this.data.summary && this.data.summary.yearReceived > 0) {
      wx.setStorageSync('tax_prefill', this.data.summary.yearReceived);
    }
    wx.navigateTo({ url: '/pages/taxcalc/taxcalc' });
  },

  /* ---------- 添加/编辑持仓 ---------- */
  onToggleForm() {
    this.setData({
      showForm: !this.data.showForm,
      keyword: '', suggestions: [], searching: false,
      picked: null, shares: '', cost: '',
    });
  },

  onSearchInput(e) {
    const keyword = e.detail.value.trim();
    this.setData({ keyword });
    if (this.searchTimer) clearTimeout(this.searchTimer);
    if (!keyword) {
      this.setData({ suggestions: [], searching: false });
      return;
    }
    this.setData({ searching: true });
    this.searchTimer = setTimeout(() => this.doSearch(keyword), 300);
  },

  async doSearch(keyword) {
    try {
      const list = await util.callService('search', { keyword });
      if (keyword !== this.data.keyword) return;
      this.setData({ suggestions: list, searching: false });
    } catch (e) {
      if (keyword !== this.data.keyword) return;
      this.setData({ suggestions: [], searching: false });
    }
  },

  onPick(e) {
    const d = e.currentTarget.dataset;
    this.setData({ picked: { code: d.code, name: d.name, market: d.market }, keyword: d.name, suggestions: [] });
  },

  onSharesInput(e) { this.setData({ shares: e.detail.value }); },
  onCostInput(e) { this.setData({ cost: e.detail.value }); },

  async onSave() {
    if (this.data.saving) return;
    const p = this.data.picked;
    const shares = parseFloat(this.data.shares);
    const cost = parseFloat(this.data.cost);
    if (!p) { wx.showToast({ title: '请先搜索选择股票', icon: 'none' }); return; }
    if (!(shares > 0)) { wx.showToast({ title: '请输入持股数量', icon: 'none' }); return; }
    if (this.data.cost && !(cost > 0)) { wx.showToast({ title: '成本价格式不正确', icon: 'none' }); return; }

    this.setData({ saving: true });
    try {
      // 除息到账提醒的订阅授权（配置模板后生效；拒绝不影响保存）
      if (config.TEMPLATE_ID_EXDIV) {
        try { await wx.requestSubscribeMessage({ tmplIds: [config.TEMPLATE_ID_EXDIV] }); } catch (e) { /* 忽略 */ }
      }
      await util.callFavorites('holdingAdd', {
        code: p.code, name: p.name, market: p.market,
        shares, cost: cost > 0 ? cost : null,
      });
      wx.showToast({ title: '已保存', icon: 'success' });
      this.setData({ showForm: false, picked: null, keyword: '', shares: '', cost: '' });
      this.loadPortfolio();
    } catch (e) {
      wx.showToast({ title: e.message, icon: 'none' });
    }
    this.setData({ saving: false });
  },

  async onRemove(e) {
    const code = e.currentTarget.dataset.code;
    const name = e.currentTarget.dataset.name;
    const res = await wx.showModal({ title: '移除持仓', content: '确定移除 ' + name + ' 的持仓记录？' });
    if (!res.confirm) return;
    try {
      await util.callFavorites('holdingRemove', { code });
      wx.showToast({ title: '已移除', icon: 'success' });
      this.loadPortfolio();
    } catch (e) {
      wx.showToast({ title: e.message, icon: 'none' });
    }
  },

  goStock(e) {
    const d = e.currentTarget.dataset;
    wx.navigateTo({
      url: '/pages/stock/stock?code=' + d.code + '&name=' + encodeURIComponent(d.name || '') +
        '&market=' + (d.market || ''),
    });
  },

  goReport() {
    wx.navigateTo({ url: '/pages/report/report' });
  },

  onRetry() {
    this.loadPortfolio();
  },
});
