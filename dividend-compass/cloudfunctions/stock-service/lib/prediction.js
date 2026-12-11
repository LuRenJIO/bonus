/**
 * 预期分红与预期股息率预测（v2）
 *
 * 融合主流卖方/指数机构的股息预测口径（预案优先 → 盈利预测 × 派息率 → 趋势外推），
 * 并叠加以下经学术与实务验证的修正：
 *   ① 预案锁定：已公告未实施的分红方案直接作为目标年度值（最高可信度）
 *   ② 年度补全：目标年度已实施中期分红时，预测"全年合计"（已实施 + 预估末期）
 *   ③ Lintner 部分调整：分红具向下粘性，向"目标派息 × 盈利"渐进调整而非全额跳变
 *   ④ 稳健派息率：中位数 + 特别分红剔除，避免单年异常值带偏
 *   ⑤ 盈利预测融合：历史净利趋势、最新报告期动量、业绩预告/快报（年报口径）
 *   ⑥ 周期景气：商品期货（含黄金/原油等海外定价品种）与行业指数相对沪深300强弱
 *   ⑦ 监管约束：近三年累计分红率低于30%观察线且现金流允许时，派息率向观察线靠拢
 *   ⑧ 回测校准：walk-forward 回测自身历史误差，修正系统性偏差并动态生成区间宽度
 */

function clamp(v, min, max) {
  if (!isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

/** 类型安全数字判断（注意 isFinite(null) === true 的 JS 陷阱，不可直接用 isFinite 判空） */
function isNum(v) { return typeof v === 'number' && isFinite(v); }

function cagr(from, to, years) {
  if (!(from > 0) || !(to > 0) || years <= 0) return null;
  return Math.pow(to / from, 1 / years) - 1;
}

function mean(arr) {
  const v = arr.filter((x) => isNum(x));
  if (!v.length) return null;
  return v.reduce((a, b) => a + b, 0) / v.length;
}

function std(arr) {
  const v = arr.filter((x) => isNum(x));
  if (v.length < 2) return null;
  const m = mean(v);
  return Math.sqrt(v.reduce((a, b) => a + (b - m) * (b - m), 0) / v.length);
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function median(arr) {
  const v = arr.filter((x) => isNum(x)).sort((a, b) => a - b);
  return v.length ? quantile(v, 0.5) : null;
}

/** 分红年度是否含年报（12-31 报告期）记录；旧数据无 reportDate 时按含年报处理（保守） */
function hasAnnualFinal(agg) {
  const rs = (agg && agg.records) || [];
  if (!rs.length) return true;
  return rs.some((r) => !r.reportDate || String(r.reportDate).slice(5, 7) === '12');
}

/**
 * 特别分红识别：优先用派息率判断——某年派息率显著高于前三年中位数（>1.8倍）
 * 且派息率超过 100%（明显超额分配），同时净利未同步大增（同比 <30%），视为一次性特别分红；
 * 无派息率数据时退化为"每股分红 > 前三年中位数 1.8 倍"。
 * 只看最近 8 年；用派息率而非分红金额，避免把"分红政策上调"误判为特别分红。
 */
function detectSpecialYears(completeAgg, financeAnnual, payoutRatios) {
  const out = new Set();
  if (completeAgg.length < 4) return out;
  const recent = completeAgg.slice(-8);
  const yoyMap = {};
  (financeAnnual || []).forEach((f) => {
    if (f.reportDate && f.reportDate.endsWith('12-31') && isNum(f.netProfitYoy)) {
      yoyMap[f.reportDate.slice(0, 4)] = f.netProfitYoy;
    }
  });
  const prMap = {};
  (payoutRatios || []).forEach((p) => {
    if (isNum(p.payoutRatio) && p.payoutRatio > 0) prMap[p.year] = p.payoutRatio / 100;
  });
  for (let i = 0; i < recent.length; i++) {
    const a = recent[i];
    const prev = recent.slice(Math.max(0, i - 3), i);
    if (prev.length < 2) continue;
    const prevDpsMed = median(prev.map((x) => x.perShare));
    if (!(prevDpsMed > 0)) continue;
    const prevPrMed = median(prev.map((x) => prMap[x.year]).filter((v) => isNum(v) && v > 0));
    const pr = prMap[a.year];
    let spike;
    if (isNum(pr) && pr > 0 && prevPrMed && prevPrMed > 0) {
      spike = pr > prevPrMed * 1.8 && pr > 1.0;   // 派息率口径：须超过100%才算特别
    } else {
      spike = a.perShare > prevDpsMed * 1.8;
    }
    const yoy = yoyMap[a.year];
    if (spike && (!isNum(yoy) || yoy < 30)) out.add(a.year);
  }
  return out;
}

/**
 * walk-forward 回测：用 t-1 之前的数据按核心口径预测 t 年分红，统计误差分布
 * @returns {n, bias, down, up, mape} | null
 */
function backtest(completeAgg, payoutRatios, profitMap, shares) {
  const errs = [];
  if (completeAgg.length < 3) return null;
  for (let i = 2; i < completeAgg.length; i++) {
    const cur = completeAgg[i];
    const hist = completeAgg.slice(0, i);
    const lastDPS = hist[hist.length - 1].perShare;
    const prs = payoutRatios
      .filter((p) => p.year < cur.year && isNum(p.payoutRatio) && p.payoutRatio > 0 && p.payoutRatio <= 150)
      .slice(-3)
      .map((p) => p.payoutRatio / 100);
    const pr = median(prs);
    const lastHistYear = hist[hist.length - 1].year;
    const E = profitMap[lastHistYear];
    let pred = null;
    if (pr && E > 0 && shares > 0) {
      pred = lastDPS + 0.45 * (pr * E / shares - lastDPS);
    } else if (hist.length >= 2 && hist[0].perShare > 0) {
      const g = clamp(hist[hist.length - 1].perShare / hist[0].perShare - 1, -0.5, 0.5) / Math.max(1, hist.length - 1);
      pred = lastDPS * (1 + clamp(g * 0.6, -0.2, 0.2));
    }
    if (pred > 0) errs.push(pred / cur.perShare - 1);
  }
  if (errs.length < 3) return null;
  errs.sort((a, b) => a - b);
  return {
    n: errs.length,
    bias: +quantile(errs, 0.5).toFixed(4),
    down: +quantile(errs, 0.15).toFixed(4),
    up: +quantile(errs, 0.85).toFixed(4),
    mape: +(errs.reduce((a, b) => a + Math.abs(b), 0) / errs.length).toFixed(4),
  };
}

/**
 * @param annualAgg  dividend.aggregateAnnual 结果（升序，records 含 reportDate）
 * @param payoutRatios dividend.calcPayoutRatios 结果
 * @param financeAnnual 年度财务（降序）
 * @param financeReports 报告期财务（降序，含最新一期）
 * @param price 最新股价
 * @param totalShares 最新总股本（股）
 * @param consensus 机构一致预期（dataSource.getAnalystConsensus 结果，可为 null）
 * @param extras {pending, earningsForecast, cycle, now}
 */
function predict(annualAgg, payoutRatios, financeAnnual, financeReports, price, totalShares, consensus, extras) {
  const opt = extras || {};
  const pending = Array.isArray(opt.pending) ? opt.pending : [];
  const earningsForecast = opt.earningsForecast || null;
  const cycle = opt.cycle || null;

  const result = {
    hasEnoughData: false,
    nextPeriod: null,
    basic: null,
    enhanced: null,
    notes: [],
    context: null,
  };

  const yearAgg = annualAgg.filter((a) => a.perShare > 0).sort((a, b) => a.year - b.year);
  if (!yearAgg.length || !price) {
    result.notes.push('该股票历史无现金分红或无行情，无法预测');
    return result;
  }

  // ---------- 目标年度与已实施/已公告部分 ----------
  const lastAgg = yearAgg[yearAgg.length - 1];
  const incompleteYear = yearAgg.length >= 2 && !hasAnnualFinal(lastAgg);
  const targetYear = incompleteYear ? lastAgg.year : lastAgg.year + 1;
  result.nextPeriod = targetYear + '年度';

  // 预案按"年报方案 / 中期方案"拆分：只有年报方案才能锁定全年
  const isAnnualPlan = (p) => {
    const rd = p.reportDate || '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(rd)) return rd.slice(5, 7) === '12';
    const pd = p.planNoticeDate || '';
    const m = parseInt(pd.slice(5, 7), 10);
    return !m || m <= 6;   // 无报告期时按预案公告月份粗判：上半年公告多为年报方案
  };
  const pendingItems = pending.filter((p) => p.bonusYear === targetYear && isNum(p.perShare) && p.perShare > 0);
  const pendingFinal = +pendingItems.filter(isAnnualPlan).reduce((a, b) => a + b.perShare, 0).toFixed(4);
  const pendingInterim = +pendingItems.filter((p) => !isAnnualPlan(p)).reduce((a, b) => a + b.perShare, 0).toFixed(4);
  const pendingThisYear = +(pendingFinal + pendingInterim).toFixed(4);

  const targetAgg = yearAgg.find((a) => a.year === targetYear) || null;
  const knownThisYear = targetAgg ? +targetAgg.perShare.toFixed(4) : 0;   // 已实施部分（通常是中期）
  // 已实施中期 + 已公告未实施中期：全年分红的下限（钱已落地或已公告）
  const floorThisYear = +(knownThisYear + pendingInterim).toFixed(4);

  // ---------- 基线：目标年度之前的完整分红年度 ----------
  const completeAgg = yearAgg.filter((a) => a.year < targetYear);
  const baseAgg = completeAgg.length ? completeAgg : yearAgg.filter((a) => a.year <= targetYear);
  if (!baseAgg.length) {
    result.notes.push('有效预测数据不足');
    return result;
  }
  const specialYears = detectSpecialYears(completeAgg, financeAnnual, payoutRatios);
  const trendAgg = baseAgg.filter((a) => !specialYears.has(a.year));
  const divSeries = (trendAgg.length ? trendAgg : baseAgg).slice(-5);
  const lastRegular = divSeries[divSeries.length - 1];

  // ---------- 盈利基座 ----------
  const profitMap = {};
  (financeAnnual || []).forEach((f) => {
    if (f.reportDate && f.reportDate.endsWith('12-31') && isNum(f.parentNetProfit)) {
      profitMap[f.reportDate.slice(0, 4)] = f.parentNetProfit;
    }
  });
  const profitYears = Object.keys(profitMap).map(Number).sort((a, b) => a - b);
  const baseProfitYear = profitYears.filter((y) => y < targetYear).pop();
  const baseProfit = baseProfitYear ? profitMap[baseProfitYear] : null;
  const shares = totalShares || lastRegular.latestShares || 0;

  let latestYoY = null;
  let latestReport = null;
  for (const f of (financeReports || [])) {
    if (isNum(f.netProfitYoy) && f.reportDate) {
      latestYoY = f.netProfitYoy;
      latestReport = f.reportType || f.reportDate;
      break;
    }
  }

  // 业绩预告：年报口径直接替换盈利；季报口径只更新最新动量
  let forecastUsed = false;
  let forecastForTarget = null;
  if (earningsForecast && earningsForecast.year === targetYear) {
    if (earningsForecast.reportDate && earningsForecast.reportDate.endsWith('12-31') && earningsForecast.mid > 0) {
      forecastForTarget = earningsForecast;
      forecastUsed = true;
    } else if (isNum(earningsForecast.yoy)) {
      latestYoY = earningsForecast.yoy;   // 最新预告增速比已披露报告期更新
      latestReport = (earningsForecast.reportDate || '').slice(0, 7) + '预告';
    }
  }

  let profitCAGR = null;
  if (baseProfit > 0 && baseProfitYear && profitMap[baseProfitYear - 2] > 0) {
    profitCAGR = cagr(profitMap[baseProfitYear - 2], baseProfit, 2);
  } else if (baseProfit > 0 && baseProfitYear && profitMap[baseProfitYear - 3] > 0) {
    profitCAGR = cagr(profitMap[baseProfitYear - 3], baseProfit, 3);
  }
  let g = null;
  if (profitCAGR !== null && latestYoY !== null) {
    g = 0.5 * clamp(profitCAGR, -0.5, 0.5) + 0.5 * clamp(latestYoY / 100, -0.6, 0.6);
  } else if (profitCAGR !== null) {
    g = profitCAGR;
  } else if (latestYoY !== null) {
    g = latestYoY / 100;
  }
  g = g === null ? 0 : clamp(g, -0.35, 0.35);

  let projectedProfit = forecastUsed ? forecastForTarget.mid : (baseProfit ? baseProfit * (1 + g) : null);

  // ---------- 周期景气修正（商品期货；行业指数仅作参考不直接修正） ----------
  let cycleAdjust = null;
  let cycleMomentum = null;
  if (cycle && projectedProfit && !forecastUsed) {
    cycleMomentum = cycle.kind === 'commodity'
      ? 0.6 * (cycle.ret60 || 0) + 0.4 * (cycle.ret120 || 0)
      : (isNum(cycle.rel) ? cycle.rel : (cycle.ret120 || 0));
    if (cycle.kind === 'commodity') {
      const raw = clamp((cycle.sign || 1) * cycleMomentum * 0.15, -0.08, 0.08);
      if (Math.abs(raw) >= 0.005) {
        cycleAdjust = raw;
        projectedProfit *= (1 + raw);
      }
    }
  }

  // ---------- 稳健派息率（中位数 + 特别分红剔除 + 监管观察线） ----------
  const ratioSeries = payoutRatios
    .filter((p) => p.year < targetYear && !specialYears.has(p.year) &&
      isNum(p.payoutRatio) && p.payoutRatio > 0 && p.payoutRatio <= 150)
    .slice(-5);
  const ratioVals = ratioSeries.map((p) => p.payoutRatio / 100);
  // 派息率取最近 3 年中位数：兼顾稳健性与分红政策上调（如三年分红规划）的时效性
  const ratioMedian = median(ratioVals.slice(-3));
  const ratioStd = ratioVals.length >= 2 ? std(ratioVals) : null;

  let payout = ratioMedian !== null ? clamp(ratioMedian, 0.05, 1.0) : null;
  if (payout === null && baseProfit > 0 && shares > 0) {
    payout = clamp(lastRegular.perShare * shares / baseProfit, 0.05, 1.0);
  }
  if (payout === null) payout = 0.3;

  // 现金流能力（经营现金流 / 净利润）
  const cfRatios = [];
  (financeAnnual || []).slice(0, 3).forEach((f) => {
    if (isNum(f.perOperateCashflow) && isNum(f.eps) && f.eps > 0) cfRatios.push(f.perOperateCashflow / f.eps);
  });
  const cfRatio = mean(cfRatios);

  // 分红新规：近三年累计分红率低于30%观察线且盈利、现金流允许 → 派息率向观察线靠拢
  let stFlag = false;
  const last3 = completeAgg.slice(-3);
  if (last3.length === 3 && shares > 0 && baseProfit > 0) {
    const cumDiv = last3.reduce((a, b) => a + b.perShare * shares, 0);
    const cumProfit = last3.reduce((a, b) => a + (profitMap[b.year] || 0), 0);
    const cfOk = cfRatio === null || cfRatio >= 0.6;
    if (cumProfit > 0 && cumDiv / cumProfit < 0.30 && cfOk) {
      payout = Math.max(payout, payout * 0.5 + 0.30 * 0.5);
      stFlag = true;
    }
  }

  // ---------- 分红趋势（剔除特别分红） ----------
  let divCAGR = null;
  if (divSeries.length >= 3) {
    divCAGR = cagr(divSeries[0].perShare, lastRegular.perShare, divSeries.length - 1);
  } else if (divSeries.length === 2) {
    divCAGR = lastRegular.perShare / divSeries[0].perShare - 1;
  }
  const clampedDivGrowth = divCAGR === null ? 0.02 : clamp(divCAGR, -0.30, 0.30);

  // ---------- 模型A：Lintner 部分调整（分红粘性） ----------
  const contYears = countConsecutiveDividendYears(baseAgg);
  const lambda = clamp(0.35 + 0.05 * (contYears - 3), 0.30, 0.60);
  const targetDPS = (projectedProfit && shares > 0) ? payout * projectedProfit / shares : null;
  let modelA;
  if (targetDPS !== null) {
    modelA = lastRegular.perShare + lambda * (targetDPS - lastRegular.perShare);
    if (g > -0.2) modelA = Math.max(modelA, lastRegular.perShare * 0.9);   // 向下刚性
  } else {
    modelA = lastRegular.perShare * (1 + clamp(clampedDivGrowth * 0.6, -0.2, 0.2));
  }
  modelA = Math.max(modelA, floorThisYear);

  // ---------- 模型B：稳健派息率 × 预测净利润 ----------
  let modelB = null;
  if (projectedProfit && shares > 0) modelB = payout * projectedProfit / shares;

  // ---------- 模型C：机构一致预期 EPS × 稳健派息率 ----------
  let consensusEps = null;
  let consensusCount = 0;
  let consensusCv = null;
  if (consensus && consensus.medianByYear) {
    consensusEps = consensus.medianByYear[targetYear] || null;
    if (consensus.statsByYear && consensus.statsByYear[targetYear]) {
      consensusCount = consensus.statsByYear[targetYear].count;
      consensusCv = consensus.statsByYear[targetYear].cv;
    } else if (consensusEps) {
      consensusCount = consensus.count || 0;
    }
  }
  let modelC = null;
  if (consensusEps && consensusCount >= 3) modelC = consensusEps * payout;

  // ---------- 模型P：已公告年报预案锁定（仅年报方案，中期方案不锁定全年） ----------
  let modelP = null;
  if (pendingFinal > 0) modelP = knownThisYear + pendingThisYear;

  // ---------- 模式一：加权多模型 + 回测校准 ----------
  const models = [];
  if (modelP) models.push({ key: 'P', value: modelP, weight: 4.0 });
  if (modelB) models.push({ key: 'B', value: modelB, weight: (ratioStd !== null && ratioStd < 0.15) ? 1.4 : 1.0 });
  if (modelA) models.push({ key: 'A', value: modelA, weight: 1.0 });
  if (modelC) models.push({ key: 'C', value: modelC, weight: consensusCount >= 5 ? 1.5 : 1.1 });

  if (!models.length) {
    result.notes.push('有效预测数据不足');
    return result;
  }

  // 离群模型降权（相对中位数 3 倍以外）
  const refVal = median(models.map((m) => m.value));
  models.forEach((m) => {
    if (!(m.value > 0)) m.weight = 0;
    else if (refVal > 0 && (m.value > refVal * 3 || m.value < refVal / 3)) m.weight *= 0.4;
  });
  let wsum = 0;
  let vsum = 0;
  models.forEach((m) => { wsum += m.weight; vsum += m.weight * m.value; });
  let neutral = wsum > 0 ? vsum / wsum : 0;

  const bt = backtest(completeAgg.slice(-6), payoutRatios, profitMap, shares);
  let biasAdj = 0;
  if (modelP) {
    neutral = modelP;
    biasAdj = 0;
  } else if (bt && isNum(bt.bias) && bt.mape < 0.30) {
    // 历史系统性高估/低估修正：打折应用（0.3）并限幅 ±6%，避免分红政策切换期过度修正
    biasAdj = clamp(bt.bias * 0.3, -0.06, 0.06);
    neutral *= (1 - biasAdj);
  }
  neutral = Math.max(neutral, floorThisYear);

  let conservative, optimistic;
  if (modelP) {
    conservative = neutral * 0.97;
    optimistic = neutral * 1.03;
  } else if (bt) {
    const lo = Math.min(bt.down, -0.08);
    const hi = Math.max(bt.up, 0.08);
    conservative = neutral * clamp(1 + lo, 0.50, 0.95);
    optimistic = neutral * clamp(1 + hi, 1.05, 2.00);
  } else {
    const vals = models.map((m) => m.value).filter((v) => v > 0).sort((a, b) => a - b);
    const spread = vals.length > 1 ? (vals[vals.length - 1] - vals[0]) / neutral : 0.2;
    const half = clamp(Math.max(0.10, spread * 0.5), 0.10, 0.30);
    conservative = neutral * (1 - half);
    optimistic = neutral * (1 + half * 0.8);
  }
  conservative = Math.max(conservative, floorThisYear);
  neutral = Math.max(neutral, floorThisYear);
  optimistic = Math.max(optimistic, neutral * 1.01);

  result.hasEnoughData = true;
  result.basic = {
    modelA: {
      value: +modelA.toFixed(4),
      divGrowth: divCAGR === null ? null : +(divCAGR * 100).toFixed(2),
      clampedGrowth: +(clampedDivGrowth * 100).toFixed(2),
      baseDPS: +lastRegular.perShare.toFixed(4),
      targetDPS: targetDPS === null ? null : +targetDPS.toFixed(4),
      lambda: +lambda.toFixed(2),
      method: 'lintner',
      desc: '近' + divSeries.length + '个分红年度 + Lintner粘性调整',
    },
    modelB: (modelB !== null && isFinite(modelB) && modelB > 0) ? {
      value: +modelB.toFixed(4),
      payoutRatio: +(payout * 100).toFixed(2),
      profitGrowth: +(g * 100).toFixed(2),
      nextProfit: projectedProfit,
      profitSource: forecastUsed ? 'forecast' : 'trend',
      desc: forecastUsed ? '稳健派息率 × 业绩预告净利润' : '稳健派息率 × 预测净利润',
    } : null,
    modelC: (modelC !== null && isFinite(modelC) && modelC > 0) ? {
      value: +modelC.toFixed(4),
      eps: consensusEps,
      payoutRatio: +(payout * 100).toFixed(2),
      orgCount: consensusCount,
      desc: '机构一致预期EPS × 稳健派息率',
    } : null,
    modelP: modelP !== null ? {
      value: +modelP.toFixed(4),
      knownPerShare: knownThisYear,
      pendingPerShare: pendingThisYear,
      pendingFinal,
      pendingInterim,
      desc: '已公告年报分红预案，按预案锁定',
    } : null,
    backtest: bt ? {
      n: bt.n,
      bias: bt.bias,
      mape: bt.mape,
      desc: 'walk-forward回测' + bt.n + '年',
    } : null,
    range: {
      conservative: +conservative.toFixed(4),
      neutral: +neutral.toFixed(4),
      optimistic: +optimistic.toFixed(4),
    },
    yields: {
      conservative: +((conservative / price) * 100).toFixed(2),
      neutral: +((neutral / price) * 100).toFixed(2),
      optimistic: +((optimistic / price) * 100).toFixed(2),
    },
  };

  // ---------- 模式二：风险修正因子 ----------
  const factors = [];
  let profitAdjust = 1;
  let rangeAdjust = 1;

  // ① 最新业绩动量（已计入盈利预测，因子仅展示）
  if (latestYoY !== null) {
    factors.push({
      name: '最新业绩动量',
      value: latestYoY.toFixed(2) + '%（' + (latestReport || '最新报告期') + '）',
      effect: latestYoY >= 0 ? '+' : '-',
      detail: '与3年趋势按 5:5 加权进入盈利预测' + (forecastUsed ? '（已被业绩预告覆盖）' : ''),
    });
  }

  // ② 盈利稳定性
  const growthSeries = [];
  for (let i = 0; i < financeAnnual.length - 1 && growthSeries.length < 3; i++) {
    if (isNum(financeAnnual[i].netProfitYoy)) growthSeries.push(financeAnnual[i].netProfitYoy);
  }
  const gStd = std(growthSeries);
  if (gStd !== null) {
    const stability = clamp(1 - gStd / 160, 0.97, 1);
    profitAdjust *= stability;
    factors.push({
      name: '盈利稳定性',
      value: '增速波动 ±' + gStd.toFixed(1) + '%',
      effect: stability < 0.999 ? '-' : '0',
      detail: '近' + growthSeries.length + '期净利润增速标准差，波动越大预测越保守',
    });
  }

  // ③ 现金流覆盖
  if (cfRatio !== null) {
    const cfFactor = cfRatio >= 1 ? 1 : clamp(cfRatio, 0.97, 1);
    profitAdjust *= cfFactor;
    factors.push({
      name: '现金流覆盖',
      value: '经营现金流/每股收益 = ' + cfRatio.toFixed(2),
      effect: cfFactor < 0.999 ? '-' : '0',
      detail: cfRatio >= 1 ? '净利润有充足现金流支撑' : '现金流覆盖偏弱，轻微下调',
    });
  }

  // ④ 分红连续性
  let continuityFactor = 1;
  let continuityNote = '';
  if (contYears >= 8) { continuityFactor = 1.02; continuityNote = '连续分红' + contYears + '年，分红意愿极强'; }
  else if (contYears >= 5) { continuityFactor = 1.0; continuityNote = '连续分红' + contYears + '年，分红意愿较强'; }
  else if (contYears >= 3) { continuityFactor = 0.98; continuityNote = '连续分红' + contYears + '年'; }
  else { continuityFactor = 0.96; continuityNote = '连续分红仅' + contYears + '年，持续性待观察'; }
  profitAdjust *= continuityFactor;
  factors.push({
    name: '分红连续性',
    value: '连续' + contYears + '年分红',
    effect: continuityFactor > 1 ? '+' : (continuityFactor < 1 ? '-' : '0'),
    detail: continuityNote,
  });

  // ⑤ 机构一致预期
  if (consensusEps !== null) {
    const gap = (modelC !== null && modelB) ? (modelC / modelB - 1) : null;
    const tp = consensus.targetPrice;
    factors.push({
      name: '机构一致预期',
      value: targetYear + '年一致预期EPS ' + consensusEps.toFixed(2) + '元（' + consensusCount + '篇研报中位数）' +
        (tp ? ' · 目标价 ' + tp.toFixed(2) + '元' : ''),
      effect: gap === null ? '0' : (gap > 0.01 ? '+' : (gap < -0.01 ? '-' : '0')),
      detail: gap === null
        ? '机构盈利预期已作为模型C输入'
        : '机构口径较盈利趋势' + (gap >= 0 ? '高' : '低') + ' ' + Math.abs(gap * 100).toFixed(1) + '%，已按权重计入',
    });
  }

  // ⑥ 行业与机构态度
  if (consensus && consensus.ratings) {
    const rt = consensus.ratings;
    const total = rt.buy + rt.increase + rt.neutral + rt.reduce + rt.sell;
    if (total >= 3) {
      const positiveRatio = (rt.buy + rt.increase) / total;
      const negativeRatio = (rt.reduce + rt.sell) / total;
      let attitudeFactor = 1;
      if (positiveRatio >= 0.8 && negativeRatio === 0) attitudeFactor = 1.02;
      else if (negativeRatio > 0.2) attitudeFactor = 0.95;
      else if (negativeRatio > 0) attitudeFactor = 0.98;
      profitAdjust *= attitudeFactor;
      factors.push({
        name: '行业与机构态度',
        value: (consensus.industryName ? consensus.industryName + ' · ' : '') +
          '买入' + rt.buy + '/增持' + rt.increase + '/中性' + rt.neutral +
          (rt.reduce || rt.sell ? '/减持卖出' + (rt.reduce + rt.sell) : '') + '（近1年）',
        effect: attitudeFactor > 1 ? '+' : (attitudeFactor < 1 ? '-' : '0'),
        detail: '近1年' + total + '篇研报中' + (positiveRatio * 100).toFixed(0) + '%为正面评级' +
          (negativeRatio > 0 ? '，存在负面评级，小幅收紧' : '，机构态度积极'),
      });
    }
  }

  // ⑦ 分红预案锁定
  if (modelP !== null) {
    factors.push({
      name: '分红预案锁定',
      value: '已公告每股合计 ' + modelP.toFixed(3) + '元',
      effect: '+',
      detail: '年报预案含已实施 ' + knownThisYear.toFixed(3) + '元 + 待实施 ' + pendingThisYear.toFixed(3) +
        '元，预测直接采用公告值（置信度最高）',
    });
  } else if (pendingInterim > 0) {
    factors.push({
      name: '中期分红已公告',
      value: '待实施中期每股 ' + pendingInterim.toFixed(3) + '元',
      effect: '+',
      detail: '中期方案已公告但年报方案未出，全年预测以已公告中期为下限，末期按历史节奏外推',
    });
  }

  // ⑧ 周期景气（商品期货 / 行业指数）
  if (cycle) {
    const effect = cycleAdjust === null ? '0' : (cycleAdjust > 0 ? '+' : '-');
    factors.push({
      name: '周期景气',
      value: cycle.kind === 'commodity'
        ? cycle.label + ' 60日' + pct(cycle.ret60) + ' / 120日' + pct(cycle.ret120)
        : cycle.label + ' 6个月相对沪深300 ' + pct(cycle.rel),
      effect: effect,
      detail: cycle.kind === 'sector'
        ? '行业相对强弱仅作景气参考，不直接修正盈利预测（避免情绪噪声）'
        : (cycleAdjust === null
          ? '景气变动未达修正阈值（±0.5%）'
          : (cycle.sign < 0 ? '成本项价格变动反向传导，' : '产品价格与利润同向传导，') +
            '对盈利预测修正 ' + (cycleAdjust * 100).toFixed(1) + '%（上限±8%）'),
    });
  }

  // ⑨ 分红新规观察线
  if (stFlag) {
    factors.push({
      name: '分红新规约束',
      value: '近三年累计分红率低于30%观察线',
      effect: '+',
      detail: '新规下分红长期偏低且盈利、现金流允许的公司有提升分红动力，派息率已向30%温和靠拢',
    });
  }

  // ⑩ 历史回测校准
  if (bt) {
    factors.push({
      name: '历史回测校准',
      value: '近' + bt.n + '年预测偏差中位数 ' + (bt.bias * 100).toFixed(1) + '%，平均绝对误差 ' + (bt.mape * 100).toFixed(1) + '%',
      effect: biasAdj > 0.005 ? '-' : (biasAdj < -0.005 ? '+' : '0'),
      detail: biasAdj > 0.005
        ? '模型历史上偏乐观，中枢已下调 ' + (biasAdj * 100).toFixed(1) + '%；区间按历史误差分布生成'
        : (biasAdj < -0.005
          ? '模型历史上偏保守，中枢已上调 ' + (-biasAdj * 100).toFixed(1) + '%；区间按历史误差分布生成'
          : '无系统性偏差；区间宽度按历史误差分布动态生成'),
    });
  }

  // ⑪ 特别分红识别
  if (specialYears.size) {
    const ys = Array.from(specialYears).sort().join('/');
    factors.push({
      name: '特别分红识别',
      value: ys + '年分红显著高于常态',
      effect: '0',
      detail: '已从趋势与派息率基线中剔除，避免一次性特别分红抬高预测',
    });
  }

  // 风险修正后的区间（因子乘数收敛在 ±8% 内）
  profitAdjust = clamp(profitAdjust, 0.90, 1.08);
  rangeAdjust = clamp(rangeAdjust, 0.94, 1.06);
  const eNeutral = neutral * profitAdjust;
  let eCons = conservative * profitAdjust;
  let eOpt = optimistic * profitAdjust;
  const halfWidth = (eOpt - eCons) / 2 * rangeAdjust;
  eCons = Math.max(floorThisYear, eNeutral - halfWidth);
  eOpt = eNeutral + halfWidth;

  // 信心度
  let confidence = 50;
  if (divSeries.length >= 4) confidence += 8;
  if (contYears >= 8) confidence += 10;
  else if (contYears >= 5) confidence += 7;
  else if (contYears >= 3) confidence += 3;
  if (ratioStd !== null && ratioStd < 0.10) confidence += 8;
  else if (ratioStd !== null && ratioStd < 0.20) confidence += 4;
  if (cfRatio !== null && cfRatio >= 1) confidence += 5;
  if (consensusCount >= 5) confidence += 7;
  if (bt) {
    if (bt.mape < 0.12) confidence += 8;
    else if (bt.mape < 0.22) confidence += 4;
    else if (bt.mape > 0.35) confidence -= 6;
  }
  if (forecastUsed) confidence += 5;
  if (modelP !== null) confidence = Math.max(confidence, 90);
  if (specialYears.size) confidence -= 3;
  confidence = Math.round(clamp(confidence, 30, 95));

  result.enhanced = {
    factors,
    confidence,
    profitAdjust: +(profitAdjust * 100).toFixed(1),
    range: {
      conservative: +eCons.toFixed(4),
      neutral: +eNeutral.toFixed(4),
      optimistic: +eOpt.toFixed(4),
    },
    yields: {
      conservative: +((eCons / price) * 100).toFixed(2),
      neutral: +((eNeutral / price) * 100).toFixed(2),
      optimistic: +((eOpt / price) * 100).toFixed(2),
    },
  };

  // 上下文（透明化数据口径）
  result.context = {
    targetYear,
    incompleteYear,
    knownPerShare: knownThisYear,
    pendingPerShare: pendingThisYear,
    pendingFinal,
    pendingInterim,
    payoutRatio: +(payout * 100).toFixed(2),
    profitGrowth: +(g * 100).toFixed(2),
    profitSource: forecastUsed ? 'forecast' : 'trend',
    forecast: forecastForTarget ? {
      reportDate: forecastForTarget.reportDate,
      mid: forecastForTarget.mid,
      yoy: forecastForTarget.yoy,
      type: forecastForTarget.type,
    } : null,
    cycle: cycle ? {
      kind: cycle.kind,
      label: cycle.label,
      ret60: cycle.ret60,
      ret120: cycle.ret120,
      rel: cycle.rel === undefined ? null : cycle.rel,
      adjust: cycleAdjust,
    } : null,
    specialYears: Array.from(specialYears).sort(),
    stFlag,
    biasAdjust: +biasAdj.toFixed(4),
  };

  // 提示
  if (incompleteYear && knownThisYear > 0) {
    result.notes.push(targetYear + '年度已实施中期分红 ' + knownThisYear.toFixed(3) + '元/股，预测为全年合计');
  }
  if (specialYears.size) {
    result.notes.push('历史含特别分红（' + Array.from(specialYears).sort().join('、') + '年），已从基线剔除');
  }
  if (modelP !== null) {
    result.notes.push('已公告年报分红预案，预测按预案锁定');
  } else if (pendingInterim > 0) {
    result.notes.push('已公告中期分红方案 ' + pendingInterim.toFixed(3) + '元/股，全年预测已含该部分（作为下限）');
  }

  return result;
}

function pct(v) {
  if (!isNum(v)) return '-';
  return (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%';
}

/** 从最新年度往前数连续分红年数 */
function countConsecutiveDividendYears(yearAgg) {
  if (!yearAgg.length) return 0;
  const yearSet = new Set(yearAgg.map((a) => a.year));
  const lastYear = yearAgg[yearAgg.length - 1].year;
  let count = 0;
  let y = lastYear;
  while (yearSet.has(y)) { count++; y--; }
  return count;
}

module.exports = { predict, countConsecutiveDividendYears, detectSpecialYears, backtest };
