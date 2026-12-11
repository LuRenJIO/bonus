/**
 * 预期分红预测纯函数单测（node local-test/test-prediction.js）
 * 覆盖：年报预案锁定 / 中期方案不锁定 / 年度补全 / 特别分红识别 / Lintner 粘性 /
 *       监管30%观察线 / 商品期货与行业指数修正 / walk-forward 回测校准
 */
const pred = require('../cloudfunctions/stock-service/lib/prediction');

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg); }
}

/** 构造年度聚合（升序） */
function agg(year, perShare, reportMonth) {
  const rd = reportMonth === undefined ? (year + '-12-31') : (year + '-' + reportMonth);
  return {
    year,
    perShare,
    times: 1,
    latestShares: 10,
    records: [{ exDate: rd, perShare, profile: '10派' + (perShare * 10) + '元', reportDate: rd }],
  };
}

function payout(year, dps, profit) {
  return { year, perShare: dps, payoutRatio: dps * 10 / profit * 100, netProfit: profit, dividendTotal: dps * 10 };
}

function fin(year, profit, yoy) {
  return {
    reportDate: year + '-12-31',
    reportType: '年报',
    parentNetProfit: profit,
    netProfitYoy: yoy,
    eps: profit / 10,
    perOperateCashflow: (profit / 10) * 1.2,
    perUnassignProfit: 3,
  };
}

function baseInputs() {
  const annual = [agg(2021, 1.0), agg(2022, 1.0), agg(2023, 1.0)];
  const payouts = [payout(2021, 1.0, 10), payout(2022, 1.0, 10), payout(2023, 1.0, 10)];
  const financeAnnual = [fin(2023, 10, 5), fin(2022, 10, 5), fin(2021, 10, 5)];
  const financeReports = [{ reportDate: '2023-12-31', reportType: '年报', netProfitYoy: 5 }];
  return { annual, payouts, financeAnnual, financeReports };
}

// ---------- 1. 年报预案锁定 ----------
console.log('\n== 1. 已公告年报预案 → 锁定 ==');
{
  const b = baseInputs();
  const r = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 20, 10, null, {
    pending: [{ bonusYear: 2024, perShare: 1.4, reportDate: '2024-12-31', planNoticeDate: '2025-03-20' }],
  });
  assert(r.nextPeriod === '2024年度', '目标年度=2024: ' + r.nextPeriod);
  assert(r.basic.modelP && r.basic.modelP.value === 1.4, '模型P=预案值1.4: ' + (r.basic.modelP && r.basic.modelP.value));
  assert(r.basic.range.neutral === 1.4, '中性=预案值1.4');
  assert(r.enhanced.confidence >= 90, '预案锁定信心度≥90: ' + r.enhanced.confidence);
  assert(r.context.pendingFinal === 1.4 && r.context.pendingInterim === 0, '预案拆分正确(年报1.4/中期0)');
}

// ---------- 2. 仅中期方案 → 不锁定全年 ----------
console.log('\n== 2. 仅公告中期方案 → 不锁定全年 ==');
{
  const b = baseInputs();
  const r = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 20, 10, null, {
    pending: [{ bonusYear: 2024, perShare: 0.4, reportDate: '2024-06-30', planNoticeDate: '2024-08-20' }],
  });
  assert(r.basic.modelP === null, '模型P为空（中期不锁定）');
  assert(r.context.pendingInterim === 0.4 && r.context.pendingFinal === 0, '中期预案0.4/年报0');
  assert(r.basic.range.neutral >= 0.4, '中性不低于已公告中期: ' + r.basic.range.neutral);
}

// ---------- 3. 年度补全（已实施中期） ----------
console.log('\n== 3. 目标年度已实施中期 → 全年合计 ==');
{
  const annual = [agg(2022, 1.0), agg(2023, 1.0), agg(2024, 0.5, '06-30')];
  const payouts = [payout(2022, 1.0, 10), payout(2023, 1.0, 10)];
  const financeAnnual = [fin(2023, 10, 5), fin(2022, 10, 5), fin(2021, 10, 5)];
  const financeReports = [{ reportDate: '2024-06-30', reportType: '中报', netProfitYoy: 5 }];
  const r = pred.predict(annual, payouts, financeAnnual, financeReports, 20, 10, null, {});
  assert(r.nextPeriod === '2024年度', '目标年度=未完成年度2024: ' + r.nextPeriod);
  assert(r.context.incompleteYear === true && r.context.knownPerShare === 0.5, '识别为未完成年度，已知中期0.5');
  assert(r.basic.range.neutral >= 0.5, '全年预测≥已实施中期: ' + r.basic.range.neutral);
  assert(r.notes.some((n) => n.indexOf('中期') >= 0), '备注提示含中期分红');
}

// ---------- 4. 特别分红识别（派息率口径） ----------
console.log('\n== 4. 特别分红识别 ==');
{
  const annual = [agg(2020, 1.0), agg(2021, 1.05), agg(2022, 1.1), agg(2023, 1.15), agg(2024, 3.0)];
  const payouts = [
    payout(2020, 1.0, 10), payout(2021, 1.05, 10.5), payout(2022, 1.1, 11), payout(2023, 1.15, 11.5),
    payout(2024, 3.0, 12),   // 派息率250%，净利仅+4.3% → 特别分红
  ];
  const financeAnnual = [fin(2024, 12, 4.3), fin(2023, 11.5, 4.5), fin(2022, 11, 4.8), fin(2021, 10.5, 5), fin(2020, 10, 5)];
  const financeReports = [{ reportDate: '2024-12-31', reportType: '年报', netProfitYoy: 4.3 }];
  const r = pred.predict(annual, payouts, financeAnnual, financeReports, 20, 10, null, {});
  assert(r.context.specialYears.indexOf(2024) >= 0, '2024 被识别为特别分红: ' + JSON.stringify(r.context.specialYears));
  assert(r.basic.modelB.value < 2.0, '特别分红未抬高模型B: ' + r.basic.modelB.value);

  // 分红政策上调（派息率 52%→75%，未超100%）不应误判
  const a2 = [agg(2020, 0.5), agg(2021, 0.52), agg(2022, 0.54), agg(2023, 0.75), agg(2024, 0.8)];
  const p2 = [payout(2020, 0.5, 10), payout(2021, 0.52, 10), payout(2022, 0.54, 10), payout(2023, 0.75, 10), payout(2024, 0.8, 10)];
  const f2 = [fin(2024, 10, 5), fin(2023, 10, 5), fin(2022, 10, 5), fin(2021, 10, 5), fin(2020, 10, 5)];
  const r2 = pred.predict(a2, p2, f2, [{ reportDate: '2024-12-31', reportType: '年报', netProfitYoy: 5 }], 20, 10, null, {});
  assert(r2.context.specialYears.length === 0, '分红政策上调不误判为特别分红: ' + JSON.stringify(r2.context.specialYears));
}

// ---------- 5. Lintner 分红粘性 ----------
console.log('\n== 5. Lintner 部分调整 ==');
{
  const b = baseInputs();
  b.financeReports = [{ reportDate: '2023-12-31', reportType: '年报', netProfitYoy: 50 }];
  const r = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 20, 10, null, {});
  const a = r.basic.modelA;
  assert(a.value > 1.0 && a.value < 1.25, '粘性：1.0 < 模型A < 目标1.25，实际 ' + a.value);
  assert(a.method === 'lintner' && a.lambda >= 0.3, 'Lintner 系数有效: λ=' + a.lambda);
}

// ---------- 6. 监管 30% 观察线 ----------
console.log('\n== 6. 分红新规30%观察线 ==');
{
  const annual = [agg(2021, 0.2), agg(2022, 0.2), agg(2023, 0.2)];
  const payouts = [payout(2021, 0.2, 10), payout(2022, 0.2, 10), payout(2023, 0.2, 10)];
  const financeAnnual = [fin(2023, 10, 5), fin(2022, 10, 5), fin(2021, 10, 5)];
  const r = pred.predict(annual, payouts, financeAnnual, [{ reportDate: '2023-12-31', reportType: '年报', netProfitYoy: 5 }], 20, 10, null, {});
  assert(r.context.stFlag === true, '低分红公司触发监管观察线');
  assert(Math.abs(r.context.payoutRatio - 25) < 0.6, '派息率向30%温和靠拢（20%→25%）: ' + r.context.payoutRatio + '%');
}

// ---------- 7. 商品期货景气修正 ----------
console.log('\n== 7. 商品期货景气修正 ==');
{
  const b = baseInputs();
  const rBase = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 20, 10, null, {});
  const rUp = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 20, 10, null, {
    cycle: { kind: 'commodity', label: '焦煤期货', sign: 1, ret60: 0.2, ret120: 0.1 },
  });
  assert(Math.abs(rUp.context.cycle.adjust - 0.024) < 0.001, '商品动量修正 +2.4%: ' + rUp.context.cycle.adjust);
  assert(rUp.basic.range.neutral > rBase.basic.range.neutral, '景气上行 → 中性预测上调');

  const rCap = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 20, 10, null, {
    cycle: { kind: 'commodity', label: '焦煤期货', sign: 1, ret60: 1.0, ret120: 1.0 },
  });
  assert(rCap.context.cycle.adjust === 0.08, '修正上限 +8%: ' + rCap.context.cycle.adjust);
}

// ---------- 8. 行业指数仅作参考 ----------
console.log('\n== 8. 行业指数仅作参考 ==');
{
  const b = baseInputs();
  const rBase = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 20, 10, null, {});
  const rSec = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 20, 10, null, {
    cycle: { kind: 'sector', label: '中证金融地产', rel: 0.3, ret120: 0.2 },
  });
  assert(rSec.context.cycle.adjust === null, '行业指数不直接修正');
  assert(Math.abs(rSec.basic.range.neutral - rBase.basic.range.neutral) < 0.0001, '中性预测不受行业情绪影响');
  assert(rSec.enhanced.factors.some((f) => f.name === '周期景气' && f.effect === '0'), '因子展示但影响为0');
}

// ---------- 9. 回测校准 ----------
console.log('\n== 9. walk-forward 回测校准 ==');
{
  const annual = [agg(2019, 1.0), agg(2020, 1.0), agg(2021, 1.0), agg(2022, 1.0), agg(2023, 1.0), agg(2024, 1.0)];
  const payouts = [2019, 2020, 2021, 2022, 2023, 2024].map((y) => payout(y, 1.0, 10));
  const financeAnnual = [2024, 2023, 2022, 2021, 2020, 2019].map((y) => fin(y, 10, 0));
  const r = pred.predict(annual, payouts, financeAnnual, [{ reportDate: '2024-12-31', reportType: '年报', netProfitYoy: 0 }], 20, 10, null, {});
  assert(r.basic.backtest && r.basic.backtest.n >= 3, '回测点数≥3: ' + (r.basic.backtest && r.basic.backtest.n));
  assert(Math.abs(r.basic.backtest.bias) < 0.01, '稳定分红样本偏差≈0: ' + r.basic.backtest.bias);
  assert(r.enhanced.factors.some((f) => f.name === '历史回测校准'), '含回测校准因子');
}

// ---------- 10. 边界：无行情 ----------
console.log('\n== 10. 边界：无行情 ==');
{
  const b = baseInputs();
  const r = pred.predict(b.annual, b.payouts, b.financeAnnual, b.financeReports, 0, 10, null, {});
  assert(r.hasEnoughData === false && r.basic === null, '无行情 → 优雅返回不可预测');
}

console.log('\n========== 预测单测汇总: ' + pass + ' 通过, ' + fail + ' 失败 ==========');
process.exit(fail ? 1 : 0);
