// pages/gold/gold.js —— 黄金观察：实时金价（30s轮询）+ 分时/1年/3年切换（滑动查看）+ ETF + 配置估算
const util = require('../../utils/util');

// 场内黄金ETF静态名称兜底（quotes 行情接口不返回名称）
const ETF_NAMES = {
  '518880': '华安黄金ETF',
  '159934': '易方达黄金ETF',
  '518800': '国泰黄金ETF',
};

// 分时槽位/段号由后端 getGoldMinute 计算（完整交易日 748 槽：前夜21:00~今日15:00~今晚21:00起，闭市时段剔除）
const GOLD_TOTAL_SLOTS = 748;

Page({
  data: {
    loading: true,
    spot: null,
    etfs: null,
    amount: '',
    calc: null,
    // 走势
    goldMode: 'minute',   // minute=分时 | 1y | 3y
    minute: null,         // 当日分时 {date, points}
    chart: null,          // 日K（按 range）
    chartLoading: false,
    chartFail: false,
    press: null,          // 滑动数据条 {time, price}
    monthly: null,        // 股金月度对比行
    vsSummary: '',
    // 现货卡滚动区间涨跌文本（JS 预算）
    spotRows: null,
  },

  onLoad() {
    this.loadSpot();
    this.loadMinute();   // 默认分时模式
    this.loadEtf();
    // 自选收藏集（现货/ETF 星标状态），加载后刷新现货行星标
    util.callFavorites('list').then((l) => {
      this._favSet = {};
      (Array.isArray(l) ? l : []).forEach((f) => { this._favSet[f.code] = true; });
      this.renderSpotRows();
    }).catch(() => {});
    this._timer = setInterval(() => this.loadSpot(), 30000);   // 30秒轮询实时金价
  },

  onShow() {
    if (this._loadedOnce) this.loadSpot();   // 从其他页面返回时立即刷新
    this._loadedOnce = true;
    // onHide 会清理轮询定时器，返回页面时恢复（否则再次进入将停止刷新）
    if (!this._timer) this._timer = setInterval(() => this.loadSpot(), 30000);
  },

  onHide() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  },

  onUnload() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  },

  onPullDownRefresh() {
    Promise.all([this.loadSpot(), this.loadEtf(), this.data.goldMode === 'minute' ? this.loadMinute() : this.loadChart()])
      .then(() => wx.stopPullDownRefresh());
  },

  /* ---------- 实时金价（30秒轮询） ---------- */
  async loadSpot() {
    try {
      const spot = await util.callService('goldBrief');
      this._spotRaw = spot;
      this.renderSpotRows();
    } catch (e) { /* 静默，保持上次数据 */ }
  },

  /** 现货三行渲染（含收藏星标状态） */
  renderSpotRows() {
    const spot = this._spotRaw;
    if (!spot) return;
    const favSet = this._favSet || {};
    const rows = [];
    const mk = (name, o, unit, code) => {
      if (!o || o.price === undefined || o.price === null) return;
      rows.push({
        name, unit, code,
        valText: String(o.price),
        chgText: o.chgPct === undefined || o.chgPct === null ? '--' : (o.chgPct >= 0 ? '+' : '') + o.chgPct + '%',
        chgCls: o.chgPct >= 0 ? 'up' : 'dn',
        rangeText: o.high !== undefined && o.low !== undefined ? '高 ' + o.high + ' / 低 ' + o.low : '',
        isFav: !!favSet[code],
      });
    };
    mk('上海金 Au9999', spot.shanghai, '元/克', '999901');
    mk('Au(T+D)', spot.autd, '元/克', '999902');
    mk('伦敦金', spot.xau, '美元/盎司', '999903');
    this.setData({ spot, spotRows: rows });
  },

  /** 现货品种关注/取关（虚拟代码写入自选，我的关注页可见） */
  async toggleSpotFav(e) {
    const { code, name } = e.currentTarget.dataset;
    const wasFav = !!(this._favSet || {})[code];
    try {
      if (wasFav) {
        await util.callFavorites('remove', { code });
        wx.showToast({ title: '已取消关注', icon: 'none' });
      } else {
        await util.callFavorites('add', { code, name, market: 'GOLD' });
        wx.showToast({ title: '已加入我的关注', icon: 'none' });
      }
      this._favSet = this._favSet || {};
      this._favSet[code] = !wasFav;
      this.renderSpotRows();
    } catch (err) {
      wx.showToast({ title: err.message || '操作失败', icon: 'none' });
    }
  },

  /* ---------- 走势（分时/1年/3年） ---------- */
  onGoldModeTap(e) {
    const mode = e.currentTarget.dataset.mode;
    if (mode === this.data.goldMode) return;
    this.setData({ goldMode: mode, press: null });
    if (mode === 'minute') this.loadMinute();
    else this.loadChart();
  },

  async loadMinute() {
    this._gcv = null; this._gctx = null;   // 画布即将 hidden：废弃节点缓存，恢复后强制重新初始化
    this.setData({ chartLoading: true });
    try {
      const minute = await util.callService('goldMinute');
      this.setData({ minute, chartLoading: false }, () => this.drawGold());
    } catch (e) {
      this.setData({ minute: null, chartLoading: false });
    }
  },

  async loadChart() {
    this._gcv = null; this._gctx = null;   // 同上
    this.setData({ chartLoading: true });
    try {
      const chart = await util.callService('goldChart', { range: this.data.goldMode });
      // 月度对比行（JS 预算涨跌文本与颜色）
      const monthly = (chart.monthly || []).map((m) => ({
        ym: m.ym,
        goldText: (m.gold >= 0 ? '+' : '') + m.gold + '%',
        goldCls: m.gold >= 0 ? 'up' : 'dn',
        hs300Text: (m.hs300 >= 0 ? '+' : '') + m.hs300 + '%',
        hs300Cls: m.hs300 >= 0 ? 'up' : 'dn',
      }));
      // 对冲结论
      let vsSummary = '';
      if (chart.sameDirMonths !== null) {
        vsSummary = chart.sameDirMonths <= 5
          ? '近' + chart.totalMonths + '个月中仅 ' + chart.sameDirMonths + ' 个月股金同向——反向居多，黄金的对冲属性真实存在'
          : chart.sameDirMonths >= 9
            ? '近' + chart.totalMonths + '个月中 ' + chart.sameDirMonths + ' 个月股金同向——本阶段同涨同跌，对冲效果有限'
            : '近' + chart.totalMonths + '个月中 ' + chart.sameDirMonths + ' 个月股金同向——对冲特征一般，需结合仓位看';
      }
      this.setData({ chart, monthly, vsSummary, chartLoading: false, chartFail: false }, () => this.drawGold());
    } catch (e) {
      this.setData({ chart: null, chartFail: true, chartLoading: false });
    }
  },

  /* 当前模式的数据点与时间标签 */
  goldPoints() {
    if (this.data.goldMode === 'minute') {
      return this.data.minute ? this.data.minute.points : null;   // {t, price}
    }
    return this.data.chart ? this.data.chart.points : null;       // {d, price}
  },

  /* ---------- 滑动查看：十字光标 + 数据条 ---------- */
  onGoldTouch(e) {
    const geo = this._gGeo;
    if (!geo) return;
    const pts = this.goldPoints();
    if (!pts || pts.length < 2) return;
    const t = e.touches && e.touches[0];
    if (!t) return;
    let idx;
    if (this.data.goldMode === 'minute') {
      // 分时：触摸位置 → 交易时段槽位 → 二分最近分钟点
      const slot = Math.round(((t.x - geo.padL) / geo.plotW) * GOLD_TOTAL_SLOTS);
      idx = util.nearestIndexBySlot(this._gSlots || [], slot);
    } else {
      idx = Math.round(((t.x - geo.padL) / geo.plotW) * (pts.length - 1));
    }
    idx = Math.max(0, Math.min(pts.length - 1, idx));
    if (this._gCrossIdx === idx) return;
    this._gCrossIdx = idx;
    this.drawGoldThrottled();

    const p = pts[idx];
    const time = this.data.goldMode === 'minute' ? p.t : p.d.slice(5);   // 分时 HH:MM / 日K MM-DD
    this.setData({ press: { time, price: p.price } });
  },

  onGoldTouchEnd() {
    if (this._gCrossIdx === undefined || this._gCrossIdx === null) return;
    this._gCrossIdx = null;
    this.setData({ press: null });
    this.drawGold();
  },

  /** 滑动重绘节流：30fps 上限，避免触摸高频重绘整条曲线 */
  drawGoldThrottled() {
    const now = Date.now();
    if (now - (this._gDrawTs || 0) < 32) return;
    this._gDrawTs = now;
    this.drawGold();
  },

  drawGold(attempt) {
    const paint = (ctx, W, H) => {
      try {
      const pts = this.goldPoints();
      if (!pts || pts.length < 2) return;
      const minute = this.data.goldMode === 'minute';
      const padL = 8, padR = 54, padT = 18, padB = 20;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const prices = pts.map((p) => p.price);
      let lo = Math.min.apply(null, prices);
      let hi = Math.max.apply(null, prices);
      const pad = (hi - lo) * 0.07 || hi * 0.002;
      lo -= pad; hi += pad;
      this._gGeo = { padL, padT, plotW, plotH };
      const n = pts.length;
      // 分时：x 轴固定覆盖完整交易日（前夜21:00~今晚23:59，闭市时段由后端剔除），未走到的时段留白
      let slots = null;
      let xs;
      if (minute) {
        slots = pts.map((p) => p.slot);
        this._gSlots = slots;
        xs = slots.map((s) => padL + (plotW * s) / GOLD_TOTAL_SLOTS);
      } else {
        xs = pts.map((_, i) => padL + (plotW * i) / (n - 1));
      }
      const ys = prices.map((p) => padT + plotH * (1 - (p - lo) / (hi - lo)));
      // 每帧清屏（无清屏则触摸重绘全部叠加——十字/网格残留）
      ctx.clearRect(0, 0, W, H);
      // 网格 + 右侧价签
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
      ctx.lineWidth = 1;
      ctx.fillStyle = '#59626d';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'left';
      for (let g = 0; g <= 3; g++) {
        const y = padT + (plotH * g) / 3;
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
        ctx.fillText((hi - ((hi - lo) * g) / 3).toFixed(0), padL + plotW + 5, y + 3);
      }
      // 金色折线 + 面积（分时按交易时段分段绘制——休市边界断线，不跨段连线）
      const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      grad.addColorStop(0, 'rgba(232, 185, 95, 0.22)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      const drawSeg = (from, to) => {
        ctx.beginPath();
        for (let i = from; i <= to; i++) {
          if (i === from) ctx.moveTo(xs[i], ys[i]);
          else ctx.lineTo(xs[i], ys[i]);
        }
        ctx.strokeStyle = '#e8b95f';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineTo(xs[to], padT + plotH);
        ctx.lineTo(xs[from], padT + plotH);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();
      };
      if (minute) {
        // 按 6 个交易时段分段绘制：闭市时段已从轴上剔除，段间不连线（面积各段独立闭合）
        let start = 0;
        for (let i = 1; i <= n; i++) {
          if (i === n || pts[i].seg !== pts[i - 1].seg) {
            drawSeg(start, i - 1);
            start = i;
          }
        }
        // 日盘开盘标记：09:00 处竖向虚线（夜盘/凌晨 与 日盘 的折叠边界）
        ctx.setLineDash([3, 5]);
        ctx.strokeStyle = 'rgba(230, 237, 243, 0.14)';
        ctx.lineWidth = 1;
        const dayOpenX = padL + (plotW * 331) / GOLD_TOTAL_SLOTS;
        ctx.beginPath(); ctx.moveTo(dayOpenX, padT); ctx.lineTo(dayOpenX, padT + plotH); ctx.stroke();
        ctx.setLineDash([]);
      } else {
        drawSeg(0, n - 1);
      }
      // x 轴标签
      ctx.fillStyle = '#59626d';
      if (minute) {
        // 完整交易日刻度：前日夜盘开盘 / 零点 / 日盘开盘 / 收盘（13:30 与 15:00 距离近，略去避免重叠）
        ctx.textAlign = 'left'; ctx.fillText('21:00', padL, H - 5);
        ctx.fillText('00:00', padL + (plotW * 180) / GOLD_TOTAL_SLOTS, H - 5);
        ctx.fillText('09:00', padL + (plotW * 331) / GOLD_TOTAL_SLOTS, H - 5);
        ctx.textAlign = 'right'; ctx.fillText('15:00', padL + plotW, H - 5);
      } else {
        for (let g = 0; g < 5; g++) {
          const idx = Math.round((n - 1) * g / 4);
          ctx.textAlign = g === 0 ? 'left' : g === 4 ? 'right' : 'center';
          ctx.fillText(pts[idx].d.slice(2, 7).replace('-', '/'), xs[idx], H - 5);
        }
      }
      // 十字光标（分时按槽位定位，日K按点序线性定位）
      if (this._gCrossIdx !== undefined && this._gCrossIdx !== null) {
        const i = Math.min(this._gCrossIdx, n - 1);
        const frac = minute
          ? (slots && slots[i] !== undefined ? slots[i] / GOLD_TOTAL_SLOTS : i / (n - 1))
          : i / (n - 1);
        const cx = padL + plotW * frac;
        const cy = ys[i];
        ctx.setLineDash([3, 4]);
        ctx.strokeStyle = 'rgba(230, 237, 243, 0.55)';
        ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, padT + plotH); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(padL, cy); ctx.lineTo(padL + plotW, cy); ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.arc(cx, cy, 3.5, 0, Math.PI * 2); ctx.fillStyle = '#e6edf3'; ctx.fill();
      }
      // 区间涨跌（右上，仅日K模式）
      if (!minute && this.data.chart) {
        ctx.fillStyle = this.data.chart.goldChg >= 0 ? '#f04b5a' : '#00b578';
        ctx.textAlign = 'right';
        ctx.fillText('区间 ' + (this.data.chart.goldChg >= 0 ? '+' : '') + this.data.chart.goldChg + '%', padL + plotW, padT - 6);
      }
      } catch (err) {
        console.error('gold paint error:', err && err.message, err && err.stack);
      }
    };
    try {
      if (this._gcv && this._gctx) { paint(this._gctx, this._gW, this._gH); return; }
      const query = wx.createSelectorQuery();
      query.select('#goldCanvas').fields({ node: true, size: true });
      query.exec((res) => {
        if (!res || !res[0] || !res[0].node || !res[0].width) {
          if ((attempt || 1) < 3) setTimeout(() => this.drawGold((attempt || 1) + 1), 200);
          return;
        }
        const canvas = res[0].node;
        let dpr = 2;
        try { dpr = wx.getWindowInfo ? wx.getWindowInfo().pixelRatio : 2; } catch (err) { /* 默认2 */ }
        canvas.width = res[0].width * dpr;
        canvas.height = res[0].height * dpr;
        const ctx = canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.scale(dpr, dpr);
        this._gcv = canvas; this._gctx = ctx; this._gW = res[0].width; this._gH = res[0].height;
        paint(ctx, res[0].width, res[0].height);
      });
    } catch (e) { /* canvas 异常静默 */ }
  },

  /* ---------- ETF 与配置估算 ---------- */
  async loadEtf() {
    try {
      const [list, favList] = await Promise.all([
        util.callService('quotes', {
          list: [
            { code: '518880', market: 'SH' },
            { code: '159934', market: 'SZ' },
            { code: '518800', market: 'SH' },
          ],
        }),
        util.callFavorites('list').catch(() => []),
      ]);
      const favSet = {};
      (Array.isArray(favList) ? favList : []).forEach((f) => { favSet[f.code] = true; });
      const etfs = (list || []).map((x) => ({
        code: x.code,
        name: ETF_NAMES[x.code] || x.name || x.code,   // 行情接口无名称 → 静态映射兜底
        price: x.price,
        changePercent: x.changePercent,
        isFav: !!favSet[x.code],
      }));
      this.setData({ etfs: etfs.length ? etfs : null });
    } catch (e) { /* 静默 */ }
  },

  /* ETF 关注/取关（星标 toggle，写入自选） */
  async toggleFav(e) {
    const { code, name, market } = e.currentTarget.dataset;
    const item = (this.data.etfs || []).find((x) => x.code === code);
    if (!item) return;
    try {
      if (item.isFav) {
        await util.callFavorites('remove', { code });
        wx.showToast({ title: '已取消关注', icon: 'none' });
      } else {
        await util.callFavorites('add', { code, name, market });
        wx.showToast({ title: '已加入我的关注', icon: 'none' });
      }
      this.setData({ ['etfs[' + this.data.etfs.indexOf(item) + '].isFav']: !item.isFav });
    } catch (err) {
      wx.showToast({ title: err.message || '操作失败', icon: 'none' });
    }
  },

  onAmountInput(e) { this.setData({ amount: e.detail.value }); },

  onCalc() {
    const amount = parseFloat(this.data.amount);
    const etf = (this.data.etfs || []).find((x) => x.code === '518880');
    if (!(amount > 0)) { wx.showToast({ title: '请输入可投资金额', icon: 'none' }); return; }
    if (!etf || !(etf.price > 0)) { wx.showToast({ title: 'ETF行情未就绪', icon: 'none' }); return; }
    const calc = [5, 8, 10].map((pct) => {
      const amt = +(amount * pct / 100).toFixed(0);
      return {
        pct,
        amountText: amt.toLocaleString('en-US'),
        shares: Math.floor(amt / 100 / etf.price) * 100,   // 场内按100份整数倍
      };
    });
    this.setData({ calc });
  },

  goStock(e) {
    const d = e.currentTarget.dataset;
    wx.navigateTo({ url: '/pages/stock/stock?code=' + d.code + '&name=' + encodeURIComponent(d.name || '') });
  },
});
