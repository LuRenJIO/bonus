/**
 * 数据源封装：东方财富 + 腾讯 + 新浪 免费公开接口
 * 零外部依赖，仅使用 Node 内置 https 模块（部署时无需安装依赖）
 *
 * 注意：腾讯/新浪行情返回 GBK 编码，其中 ASCII 字符（数字、~、,）与 GBK 兼容，
 * 因此只从中解析数字字段（价格/涨跌幅等），股票名称统一从东财 UTF-8 接口获取。
 */

const https = require('https');
const zlib = require('zlib');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function httpGet(url, { headers = {}, timeout = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: Object.assign({
        'User-Agent': UA,
        'Accept': '*/*',
        'Accept-Encoding': 'identity', // 优先要未压缩响应；个别 CDN 仍压缩时下方兜底解压
      }, headers),
      timeout,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode + ' ' + url.slice(0, 80)));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        const gzipMagic = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
        try {
          if (enc === 'gzip' || gzipMagic) buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
        } catch (e) { /* 解压失败保留原始内容，由上层 JSON.parse 报错触发重试 */ }
        resolve(buf.toString('utf8'));
      });
    });
    req.on('timeout', () => { req.destroy(new Error('request timeout')); });
    req.on('error', reject);
  });
}

async function getJSON(url, headers) {
  const text = await httpGet(url, headers);
  return JSON.parse(text);
}

function withRetry(fn, retries = 2) {
  return async function () {
    const args = arguments;
    let lastErr;
    for (let i = 0; i <= retries; i++) {
      try {
        return await fn.apply(null, args);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  };
}

/* ---------------- 1. 股票搜索（腾讯 smartbox，支持中文/拼音/代码前缀） ---------------- */

async function searchStock(keyword) {
  // 返回示例：v_hint="sh~600519~\u8d35\u5dde\u8305\u53f0~gzmt~GP-A^sz~000001~...~GP-A"
  // 中文名以 \uXXXX 转义返回（纯 ASCII，天然规避 GBK 编码问题）
  const url = 'https://smartbox.gtimg.cn/s3/?v=2&q=' + encodeURIComponent(keyword) + '&t=all';
  const text = await httpGet(url);
  const m = /v_hint="([^"]*)"/.exec(text);
  if (!m || !m[1] || m[1] === 'N') return [];
  const results = [];
  m[1].split('^').forEach((entry) => {
    const f = entry.split('~');
    if (f.length < 5) return;
    const mkt = f[0], code = f[1], nameEsc = f[2], pinyin = f[3], category = f[4];
    if (category.indexOf('GP-A') !== 0) return;   // 仅A股（GP-A / GP-A-KCB 科创板）
    if (mkt !== 'sh' && mkt !== 'sz') return;
    let name = code;
    try { name = JSON.parse('"' + nameEsc + '"'); } catch (e) { /* 保底用代码 */ }
    results.push({
      code,
      name,
      pinyin,
      market: mkt.toUpperCase(),
      secid: (mkt === 'sh' ? '1.' : '0.') + code,
      marketName: mkt === 'sh' ? '沪A' : '深A',
    });
  });
  return results;
}

/* ---------------- 2. 实时行情（push2 → 腾讯 → 新浪 三级回退） ---------------- */

/** 市场推断：显式 market 优先；否则按代码段规则（含沪市基金 5/51/56/58、深市基金 15/16） */
function marketOf(code, market) {
  if (market) return market;
  const c = String(code);
  if (/^(6|9|5|11|13)/.test(c)) return 'SH';   // 沪股票/沪ETF(51,56,58)/沪封基(5)/可转债(11,13)
  if (/^(0|3|12|15|16|18)/.test(c)) return 'SZ'; // 深股票/深ETF(15,16)/深转债(12)
  return 'SH';
}

function buildSecid(code, market) {
  const mkt = marketOf(code, market);
  return (mkt === 'SH' ? '1.' : '0.') + code;
}

async function quoteFromPush2(secid) {
  const fields = 'f43,f44,f45,f46,f47,f48,f57,f58,f60,f84,f85,f86,f116,f117,f127,f162,f163,f167,f168,f169,f170,f171,f292';
  const url = 'https://push2.eastmoney.com/api/qt/stock/get?ut=fa5fd1943c7b386f172d6893dbfba10b&invt=2&fltt=2&fields=' +
    fields + '&secid=' + encodeURIComponent(secid);
  const j = await getJSON(url);
  const d = j && j.data;
  if (!d || d.f43 === undefined || d.f43 === null || d.f43 === '-') return null;
  return {
    source: 'eastmoney',
    name: d.f58,
    code: d.f57,
    price: d.f43,          // 最新价
    prevClose: d.f60,      // 昨收
    open: d.f46,           // 今开
    high: d.f44,
    low: d.f45,
    volume: d.f47,         // 成交量(手)
    amount: d.f48,         // 成交额(元)
    change: d.f169,        // 涨跌额
    changePercent: d.f170, // 涨跌幅%
    turnoverRate: d.f168,  // 换手率%
    peTTM: d.f162,         // 市盈率TTM
    peLYR: d.f163,
    pb: d.f167,            // 市净率
    amplitude: d.f171,     // 振幅%
    totalShares: d.f84,    // 总股本(股)
    floatShares: d.f85,    // 流通股本(股)
    totalMarketCap: d.f116, // 总市值(元)
    floatMarketCap: d.f117,
    industryName: d.f127 || null, // 所属行业（东财分类，如"白酒Ⅱ"）
  };
}

async function quoteFromTencent(code, market) {
  // GBK：仅解析 ASCII 数字字段，字段序号固定
  const prefix = market === 'SH' ? 'sh' : 'sz';
  const text = await httpGet('https://qt.gtimg.cn/q=' + prefix + code);
  const m = /="([^"]+)"/.exec(text);
  if (!m) return null;
  const p = m[1].split('~');
  if (p.length < 47) return null;
  const price = parseFloat(p[3]);
  const prevClose = parseFloat(p[4]);
  if (!isFinite(price) || price <= 0) return null;
  return {
    source: 'tencent',
    code: p[2],
    price,
    prevClose,
    open: parseFloat(p[5]),
    high: parseFloat(p[33]),
    low: parseFloat(p[34]),
    volume: parseFloat(p[36]),      // 成交量(手)
    amount: parseFloat(p[37]) * 10000, // 成交额(元)
    change: parseFloat(p[31]),
    changePercent: parseFloat(p[32]),
    turnoverRate: parseFloat(p[38]),
    peTTM: parseFloat(p[39]),
    amplitude: parseFloat(p[43]),
    floatMarketCap: parseFloat(p[44]) * 1e8,  // 流通市值(亿→元)
    totalMarketCap: parseFloat(p[45]) * 1e8,  // 总市值(亿→元)
    pb: parseFloat(p[46]),
    totalShares: parseFloat(p[45]) * 1e8 / price, // 总市值/现价 反推总股本
  };
}

async function quoteFromSina(code, market) {
  const prefix = market === 'SH' ? 'sh' : 'sz';
  const text = await httpGet('https://hq.sinajs.cn/list=' + prefix + code, {
    Referer: 'https://finance.sina.com.cn/',
  });
  const m = /="([^"]+)"/.exec(text);
  if (!m) return null;
  const p = m[1].split(',');
  if (p.length < 32) return null;
  const price = parseFloat(p[3]);
  const prevClose = parseFloat(p[2]);
  if (!isFinite(price) || price <= 0) return null;
  return {
    source: 'sina',
    code: code,
    price,
    prevClose,
    open: parseFloat(p[1]),
    high: parseFloat(p[4]),
    low: parseFloat(p[5]),
    volume: parseFloat(p[8]) / 100,
    amount: parseFloat(p[9]),
    change: +(price - prevClose).toFixed(2),
    changePercent: +(((price - prevClose) / prevClose) * 100).toFixed(2),
    tradeDate: p[30],
    tradeTime: p[31],
  };
}

async function getQuote(code, market) {
  const mkt = marketOf(code, market);
  const tryList = [
    () => quoteFromPush2(buildSecid(code, mkt)),
    () => quoteFromTencent(code, mkt),
    () => quoteFromSina(code, mkt),
  ];
  for (const fn of tryList) {
    try {
      const r = await fn();
      if (r) return r;
    } catch (e) { /* 尝试下一数据源 */ }
  }
  throw new Error('行情获取失败：三个数据源均不可用 ' + code);
}

/** 批量行情（腾讯，自选列表用）：list: [{code, market}]，返回 [{code, price, change, changePercent}]；GOLD 虚拟条目跳过（由 goldBrief 填充） */
async function quoteBatch(list) {
  const items = (list || []).slice(0, 50)
    .filter((it) => it.market !== 'GOLD')
    .map((it) => {
      const mkt = marketOf(it.code, it.market);
      return (mkt === 'SH' ? 'sh' : 'sz') + it.code;
    });
  if (!items.length) return [];
  const text = await httpGet('https://qt.gtimg.cn/q=' + items.join(','));
  const result = [];
  String(text).split('\n').forEach((line) => {
    const m = /v_(?:sh|sz)(\d{6})="([^"]*)"/.exec(line);
    if (!m) return;
    const p = m[2].split('~');
    if (p.length < 47) return;
    const price = parseFloat(p[3]);
    const prevClose = parseFloat(p[4]);
    if (!isFinite(price) || price <= 0) return;
    result.push({
      code: m[1],
      price,
      prevClose,
      change: parseFloat(p[31]),
      changePercent: parseFloat(p[32]),
    });
  });
  return result;
}

/* ---------------- 3. 财务主要指标（东财 F10，UTF-8 JSON） ---------------- */

function f10Code(code) {
  return (/^(6|9)/.test(code) ? 'SH' : 'SZ') + code;
}

/**
 * 获取财务主要指标
 * @param type 1=按年度（年报），0=按报告期（一季报/半年报/三季报/年报，降序）
 */
async function getFinanceMain(code, type) {
  const url = 'https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=' +
    type + '&code=' + f10Code(code);
  const j = await getJSON(url, { Referer: 'https://emweb.securities.eastmoney.com/' });
  const rows = (j && j.data) || [];
  return rows.map((r) => ({
    reportDate: (r.REPORT_DATE || '').slice(0, 10),
    reportType: r.REPORT_TYPE || '',
    noticeDate: (r.NOTICE_DATE || '').slice(0, 10),
    // 每股指标
    eps: r.EPSJB,                    // 基本每股收益
    epsDeducted: r.EPSKCJB,          // 扣非每股收益
    bps: r.BPS,                      // 每股净资产
    perUnassignProfit: r.MGWFPLR,    // 每股未分配利润
    perOperateCashflow: r.MGJYXJJE,  // 每股经营现金流
    // 规模指标（元）
    revenue: r.TOTALOPERATEREVE,     // 营业总收入
    parentNetProfit: r.PARENTNETPROFIT, // 归母净利润
    netProfitDeducted: r.KCFJCXSYJLR,   // 扣非归母净利润
    // 增速（%）
    revenueYoy: r.TOTALOPERATEREVETZ,
    netProfitYoy: r.PARENTNETPROFITTZ,
    // 比率（%）
    roeWeighted: r.ROEJQ,            // 加权ROE
    grossMargin: r.XSMLL,            // 销售毛利率
    netMargin: r.XSJLL,              // 销售净利率
    debtRatio: r.ZCFZL,              // 资产负债率
  }));
}

/* ---------------- 4. 机构一致预期（东财研报列表，近1年） ---------------- */

/**
 * 聚合机构研报的一致预期 EPS 与评级分布
 * 研报的 predictThisYearEps / predictNextYearEps 以发布年份为基准：
 * 发布年份 == Y 时，"今年"=Y、"次年"=Y+1，据此对齐到自然年
 * @returns {count, epsByYear: {2026: 65.1, 2027: 68.2}, medianEps, ratings, industryName, latestDate}
 */
async function getAnalystConsensus(code) {
  const end = new Date();
  const begin = new Date(end.getTime() - 365 * 24 * 3600 * 1000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const url = 'https://reportapi.eastmoney.com/report/list?pageSize=100&industry=*&rating=*&ratingChange=*' +
    '&beginTime=' + fmt(begin) + '&endTime=' + fmt(end) + '&pageNo=1&qType=0&code=' + code;
  const j = await getJSON(url, { Referer: 'https://data.eastmoney.com/report/' });
  const rows = (j && j.data) || [];
  if (!rows.length) return null;

  const epsByYear = {};   // 自然年 → EPS 预测数组
  const ratings = { buy: 0, increase: 0, neutral: 0, reduce: 0, sell: 0 };
  const aimPrices = [];
  let industryName = null;
  let latestDate = '';

  rows.forEach((r) => {
    const pubYear = parseInt((r.publishDate || '').slice(0, 4), 10);
    if (!pubYear) return;
    // 按发布年份把"今年/次年/后年"预测对齐到自然年
    if (r.predictThisYearEps) pushEps(epsByYear, pubYear, r.predictThisYearEps);
    if (r.predictNextYearEps) pushEps(epsByYear, pubYear + 1, r.predictNextYearEps);
    if (r.predictNextTwoYearEps) pushEps(epsByYear, pubYear + 2, r.predictNextTwoYearEps);
    // 目标价（研报给出的合理价位，用于与现价对照的辅助信号）
    const aim = parseFloat(r.indvAimPriceT);
    if (isFinite(aim) && aim > 0) aimPrices.push(aim);
    // 评级分布
    const rt = r.emRatingName || '';
    if (rt.indexOf('买入') >= 0) ratings.buy++;
    else if (rt.indexOf('增持') >= 0 || rt.indexOf('推荐') >= 0 || rt.indexOf('优于') >= 0) ratings.increase++;
    else if (rt.indexOf('中性') >= 0 || rt.indexOf('持有') >= 0) ratings.neutral++;
    else if (rt.indexOf('减持') >= 0) ratings.reduce++;
    else if (rt.indexOf('卖出') >= 0) ratings.sell++;
    if (!industryName && r.indvInduName) industryName = r.indvInduName;
    if (r.publishDate > latestDate) latestDate = (r.publishDate || '').slice(0, 10);
  });

  // 各年中位数 + 分歧度（变异系数，越小说明机构分歧越小）
  const medianByYear = {};
  const statsByYear = {};
  Object.keys(epsByYear).forEach((y) => {
    const arr = epsByYear[y].filter((v) => isFinite(v) && v > 0).sort((a, b) => a - b);
    if (!arr.length) return;
    const med = arr[Math.floor(arr.length / 2)];
    const n = arr.length;
    const meanVal = arr.reduce((a, b) => a + b, 0) / n;
    const sd = n >= 2 ? Math.sqrt(arr.reduce((a, b) => a + (b - meanVal) * (b - meanVal), 0) / n) : 0;
    medianByYear[y] = +med.toFixed(4);
    statsByYear[y] = { median: +med.toFixed(4), count: n, cv: meanVal > 0 ? +(sd / meanVal).toFixed(4) : null };
  });
  aimPrices.sort((a, b) => a - b);

  return {
    count: rows.length,
    medianByYear,         // 如 {"2026":65.1, "2027":68.2, "2028":70.5}
    statsByYear,          // 每年 {median, count, cv}，cv 用于分歧度
    targetPrice: aimPrices.length ? +aimPrices[Math.floor(aimPrices.length / 2)].toFixed(2) : null,
    targetPriceCount: aimPrices.length,
    ratings,              // 评级分布
    industryName,         // 所属行业（如"白酒Ⅱ"）
    latestDate,           // 最新研报日期
  };
}

function pushEps(map, year, val) {
  const v = parseFloat(val);
  if (!isFinite(v) || v <= 0) return;
  if (!map[year]) map[year] = [];
  map[year].push(v);
}

/* ---------------- 4.1 业绩预告/快报（净利前瞻，东财 datacenter） ---------------- */

/**
 * 最新一期的归母净利润业绩预告（预告中值）
 * 仅保留"报告期年份晚于最近年报"的记录，避免把历史预告当新信息
 * @returns {reportDate, year, noticeDate, mid, yoy, type} | null
 */
async function getEarningsForecast(code) {
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_PUBLIC_OP_NEWPREDICT' +
    '&columns=SECURITY_CODE,PREDICT_FINANCE,PREDICT_AMT_LOWER,PREDICT_AMT_UPPER,INCREASE_JZ,PREDICT_TYPE,NOTICE_DATE,REPORT_DATE,PREYEAR_SAME_PERIOD' +
    '&pageSize=20&sortColumns=NOTICE_DATE&sortTypes=-1&filter=' +
    encodeURIComponent('(SECURITY_CODE="' + code + '")');
  const text = await httpGet(url, { headers: { Referer: 'https://data.eastmoney.com/' }, timeout: 5000 });
  const j = JSON.parse(text);
  const rows = (j && j.result && j.result.data) || [];
  const out = [];
  rows.forEach((r) => {
    const fin = String(r.PREDICT_FINANCE || '');
    if (fin.indexOf('净利润') < 0) return;
    if (fin.indexOf('扣除') >= 0) return;           // 扣非优先级低
    const rd = (r.REPORT_DATE || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rd)) return;
    const lower = parseFloat(r.PREDICT_AMT_LOWER);
    const upper = parseFloat(r.PREDICT_AMT_UPPER);
    let mid = null;
    if (isFinite(lower) && isFinite(upper) && lower > 0 && upper > 0) mid = (lower + upper) / 2;
    else {
      const base = parseFloat(r.PREYEAR_SAME_PERIOD);
      const yoy = parseFloat(r.INCREASE_JZ);
      if (isFinite(base) && base > 0 && isFinite(yoy)) mid = base * (1 + yoy / 100);
    }
    if (!(mid > 0)) return;
    out.push({
      reportDate: rd,
      year: parseInt(rd.slice(0, 4), 10),
      noticeDate: (r.NOTICE_DATE || '').slice(0, 10),
      mid,
      yoy: isFinite(parseFloat(r.INCREASE_JZ)) ? +parseFloat(r.INCREASE_JZ) : null,
      type: r.PREDICT_TYPE || '',
      isParent: fin.indexOf('归属于') >= 0,
    });
  });
  if (!out.length) return null;
  // 报告期最新 → 同报告期优先归母 → 公告日最新
  out.sort((a, b) => (b.year - a.year) ||
    ((b.isParent ? 1 : 0) - (a.isParent ? 1 : 0)) ||
    (b.noticeDate > a.noticeDate ? 1 : -1));
  const pick = out[0];
  return {
    reportDate: pick.reportDate,
    year: pick.year,
    noticeDate: pick.noticeDate,
    mid: pick.mid,
    yoy: pick.yoy,
    type: pick.type,
  };
}

/* ---------------- 4.2 周期景气：商品期货 / 行业指数（预测修正用） ---------------- */

/** 行业 → 商品期货主连（sign=+1 产品价格与利润同向；-1 成本项，反向） */
const COMMODITY_MAP = [
  { kw: ['煤炭'], symbol: 'JM0', label: '焦煤期货', sign: 1 },
  { kw: ['石油', '炼化', '油服', '油气'], symbol: 'SC0', label: '原油期货', sign: 1 },
  { kw: ['黄金'], symbol: 'AU0', label: '沪金期货', sign: 1 },
  { kw: ['铜'], symbol: 'CU0', label: '沪铜期货', sign: 1 },
  { kw: ['铝'], symbol: 'AL0', label: '沪铝期货', sign: 1 },
  { kw: ['锂'], symbol: 'LC0', label: '碳酸锂期货', sign: 1 },
  { kw: ['普钢', '特钢', '钢铁'], symbol: 'RB0', label: '螺纹钢期货', sign: 1 },
  { kw: ['水泥', '玻璃', '建材'], symbol: 'FG0', label: '玻璃期货', sign: 1 },
  { kw: ['化纤', '化学纤维'], symbol: 'TA0', label: 'PTA期货', sign: 1 },
  { kw: ['造纸'], symbol: 'SP0', label: '纸浆期货', sign: 1 },
  { kw: ['饲料'], symbol: 'M0', label: '豆粕期货（成本）', sign: -1 },
  { kw: ['航空', '机场'], symbol: 'SC0', label: '原油期货（成本）', sign: -1 },
  { kw: ['橡胶', '轮胎'], symbol: 'RU0', label: '橡胶期货（成本）', sign: -1 },
];

/** 行业 → 中证行业指数（无商品映射时用行业相对强弱） */
const SECTOR_MAP = [
  { kw: ['银行', '保险', '证券', '多元金融', '房地产', '地产'], code: '000934', label: '中证金融地产' },
  { kw: ['医药', '医疗', '生物', '制药', '中药'], code: '000933', label: '中证医药卫生' },
  { kw: ['电子', '半导体', '计算机', '软件', '通信'], code: '000935', label: '中证信息技术' },
  { kw: ['电力设备', '新能源', '机械', '军工', '建筑', '交运', '运输', '电气'], code: '000930', label: '中证工业' },
  { kw: ['电力', '公用', '燃气', '环保', '水务'], code: '000937', label: '中证公用事业' },
  { kw: ['食品', '饮料', '白酒', '农业', '养殖', '种植'], code: '000932', label: '中证主要消费' },
  { kw: ['汽车', '家电', '轻工', '旅游', '酒店', '餐饮', '零售', '商贸', '纺织', '服装', '家居', '传媒'], code: '000931', label: '中证可选消费' },
  { kw: ['煤炭', '石油', '油气', '能源'], code: '000928', label: '中证能源' },
  { kw: ['钢铁', '有色', '化工', '化学', '建材', '水泥', '玻璃', '金属'], code: '000929', label: '中证材料' },
  { kw: ['电信', '运营商'], code: '000936', label: '中证电信业务' },
];

const momentumCache = new Map();   // key → {t, v}，6小时

function parseJsonpArray(text) {
  const m = /=\((\[.*\])\)\s*;?\s*$/s.exec(String(text));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (e) { return null; }
}

/** 商品期货动量（60/120交易日涨跌幅）：新浪期货日K，6小时缓存 */
async function getCommodityMomentum(industryName) {
  const name = String(industryName || '');
  if (!name) return null;
  const hit = COMMODITY_MAP.find((m) => m.kw.some((k) => name.indexOf(k) >= 0));
  if (!hit) return null;
  const ck = 'cmd:' + hit.symbol;
  const cached = momentumCache.get(ck);
  if (cached && Date.now() - cached.t < 6 * 3600 * 1000) return cached.v;
  const txt = await httpGet('https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_' + hit.symbol +
    '=/InnerFuturesNewService.getDailyKLine?symbol=' + hit.symbol, { timeout: 4000 });
  const rows = parseJsonpArray(txt) || [];
  const closes = rows.map((r) => parseFloat(r.c)).filter((v) => isFinite(v) && v > 0);
  if (closes.length < 130) return null;
  const last = closes[closes.length - 1];
  const ret60 = last / closes[closes.length - 61] - 1;
  const ret120 = last / closes[closes.length - 121] - 1;
  const v = {
    kind: 'commodity',
    symbol: hit.symbol,
    label: hit.label,
    sign: hit.sign,
    ret60: +ret60.toFixed(4),
    ret120: +ret120.toFixed(4),
    asOf: rows[rows.length - 1].d,
  };
  momentumCache.set(ck, { t: Date.now(), v });
  return v;
}

/** 行业指数相对沪深300的6个月强弱（无商品映射时的周期代理），6小时缓存 */
async function getSectorMomentum(industryName, benchCloses) {
  const name = String(industryName || '');
  if (!name) return null;
  const hit = SECTOR_MAP.find((m) => m.kw.some((k) => name.indexOf(k) >= 0));
  if (!hit) return null;
  const ck = 'sec:' + hit.code;
  let list = null;
  const cached = momentumCache.get(ck);
  if (cached && Date.now() - cached.t < 6 * 3600 * 1000) list = cached.v;
  if (!list) {
    // 短超时直连腾讯月K，避免复用带重试的通用通道拖慢 overview
    try {
      const sym = 'sh' + hit.code;
      const text = await httpGet('https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=' +
        sym + ',month,,,8,', { headers: { Referer: 'https://gu.qq.com/' }, timeout: 4000 });
      const j = JSON.parse(text);
      const node = j && j.data && j.data[sym];
      const rows = (node && node.month) || [];
      list = rows.map((r) => ({ ym: String(r[0]).slice(0, 7), close: parseFloat(r[2]) }))
        .filter((it) => isFinite(it.close) && it.close > 0);
      if (list.length < 7) list = null;
    } catch (e) { list = null; }
    if (list) momentumCache.set(ck, { t: Date.now(), v: list });
  }
  if (!list || list.length < 7) return null;
  const ret6 = list[list.length - 1].close / list[0].close - 1;
  let rel = null;
  if (benchCloses && benchCloses.length >= 7) {
    const benchRet = benchCloses[benchCloses.length - 1].close / benchCloses[0].close - 1;
    rel = ret6 - benchRet;
  }
  return {
    kind: 'sector',
    code: hit.code,
    label: hit.label,
    sign: 1,
    ret60: null,
    ret120: +ret6.toFixed(4),
    rel: rel === null ? null : +rel.toFixed(4),
    asOf: list[list.length - 1].ym,
  };
}


/* ---------------- 5. 历史月K线（不复权，用于股息率曲线） ---------------- */

/**
 * 获取近 N 个月的月末收盘价（不复权——股息率=当时真实分红/当时真实股价）
 * 主源腾讯 proxy.finance.qq.com，备源东财 push2his
 * @returns [{ym:'2021-01', close: 1998.0}, ...] 升序；失败返回 null
 */
async function getMonthlyCloses(code, market, months) {
  const n = months || 66;
  const list = await getMonthlyTencent(code, market, n).catch(() => null);
  if (list && list.length) return list;
  return getMonthlyEast(code, market, n).catch(() => null);
}

async function getMonthlyTencent(code, market, n) {
  const sym = (market === 'SH' ? 'sh' : 'sz') + code;
  const url = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=' +
    sym + ',month,,,' + n + ',';
  const j = await getJSON(url, { Referer: 'https://gu.qq.com/' });
  const node = j && j.data && j.data[sym];
  const rows = (node && (node.month || node.qfqmonth)) || [];
  const out = rows.map((r) => ({ ym: String(r[0]).slice(0, 7), close: parseFloat(r[2]) }))
    .filter((it) => it.ym && isFinite(it.close) && it.close > 0);
  return out.length >= 2 ? out : null;
}

async function getMonthlyEast(code, market, n) {
  const secid = (market === 'SH' ? '1.' : '0.') + code;
  const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?ut=fa5fd1943c7b386f172d6893dbfba10b' +
    '&secid=' + secid + '&klt=103&fqt=0&lmt=' + n + '&end=20500101&fields1=f1,f2,f3&fields2=f51,f53';
  const j = await getJSON(url);
  const kl = (j && j.data && j.data.klines) || [];
  const out = kl.map((s) => {
    const parts = String(s).split(',');
    return { ym: (parts[0] || '').slice(0, 7), close: parseFloat(parts[1]) };
  }).filter((it) => it.ym && isFinite(it.close) && it.close > 0);
  return out.length >= 2 ? out : null;
}

/** 沪深300指数月末收盘价（Beta 计算基准，腾讯源） */
async function getIndexMonthlyCloses(n) {
  const sym = 'sh000300';
  const url = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=' +
    sym + ',month,,,' + (n || 66) + ',';
  const j = await getJSON(url, { Referer: 'https://gu.qq.com/' });
  const node = j && j.data && j.data[sym];
  const rows = (node && node.month) || [];
  const out = rows.map((r) => ({ ym: String(r[0]).slice(0, 7), close: parseFloat(r[2]) }))
    .filter((it) => it.ym && isFinite(it.close) && it.close > 0);
  return out.length >= 2 ? out : null;
}

/** 指数日K收盘序列（近 n 个交易日）：腾讯双域名 → 新浪兜底（单源 6s 超时，防总耗时超函数上限） */
async function getDailyCloses(code, market, n) {
  const sym = String(market || 'SH').toLowerCase() + code;
  const want = n || 260;

  // 1) 腾讯 fqkline（web.ifzq / proxy.finance 同构，双域名防限流）
  for (const host of ['proxy.finance.qq.com', 'web.ifzq.gtimg.cn']) {
    try {
      const url = 'https://' + host + '/ifzqgtimg/appstock/app/fqkline/get?param=' +
        sym + ',day,,,' + want + ',';
      const text = await httpGet(url, { headers: { Referer: 'https://gu.qq.com/' }, timeout: 6000 });
      const j = JSON.parse(text);
      const node = j && j.data && j.data[sym];
      const rows = (node && (node.day || node.qfqday)) || [];
      const out = rows.map((r) => ({ date: String(r[0]), close: parseFloat(r[2]) }))
        .filter((it) => /^\d{4}-\d{2}-\d{2}$/.test(it.date) && isFinite(it.close) && it.close > 0);
      if (out.length >= 2) return out;
    } catch (e) { /* 尝试下一源 */ }
  }

  // 2) 新浪日K（jsonp 数组，取末 want 条）
  try {
    const url = 'https://quotes.sina.cn/cn/api/jsonp_v2.php/var/CN_MarketDataService.getKLineData' +
      '?symbol=' + sym + '&scale=240&ma=no&datalen=' + want;
    const text = await httpGet(url, { headers: { Referer: 'https://finance.sina.com.cn/' }, timeout: 6000 });
    const m = /\((\[[\s\S]*\])\)/.exec(text);
    const arr = m ? JSON.parse(m[1]) : [];
    const out = arr.map((r) => ({ date: String(r.day || ''), close: parseFloat(r.close) }))
      .filter((it) => /^\d{4}-\d{2}-\d{2}$/.test(it.date) && isFinite(it.close) && it.close > 0)
      .slice(-want);
    if (out.length >= 2) return out;
  } catch (e) { /* 全部失败 */ }
  return null;
}

/** 指数昨收价：腾讯实时（p[4]）→ 新浪（现价−涨跌额）兜底，GBK 响应仅解析 ASCII 数字字段 */
async function getIndexPreClose(sym) {
  try {
    const t = await httpGet('https://qt.gtimg.cn/q=' + sym, {});
    const qm = /="([^"]*)"/.exec(t);
    if (qm) {
      const v = parseFloat(qm[1].split('~')[4]);
      if (isFinite(v) && v > 0) return v;
    }
  } catch (e) { /* 尝试新浪 */ }
  try {
    const t = await httpGet('https://hq.sinajs.cn/list=' + sym, { Referer: 'https://finance.sina.com.cn/' });
    const sm = /="([^"]*)"/.exec(t);
    if (sm) {
      const f = sm[1].split(',');
      const price = parseFloat(f[1]);
      const chg = parseFloat(f[2]);
      const pre = price - chg;   // 指数格式：名称,当前点位,涨跌额,涨跌率,...
      if (isFinite(pre) && pre > 0) return pre;
    }
  } catch (e) { /* 全部失败 */ }
  return null;
}

/**
 * 指数分时数据。源链（单源 5~6s 超时，防总耗时撞函数上限）：
 *   1. 腾讯 minute/query 双域名（proxy.finance 优先——云端同腾讯内网可达性最好）
 *   2. 东财 push2his trends2（云端可达；限流时返回200空数据，需校验点数）
 * 新浪 5 分钟K对中证系指数返回陈旧数据，已弃用。
 * @returns {preClose, points:[{t:'09:30', price}]} 或 null
 */
async function getIndexMinute(code, market) {
  const sym = String(market || 'SH').toLowerCase() + code;
  const secid = (String(market || 'SH').toUpperCase() === 'SH' ? '1.' : '0.') + code;

  // 腾讯 minute/query（双域名）
  const tencentMinute = async () => {
    for (const host of ['proxy.finance.qq.com', 'web.ifzq.gtimg.cn']) {
      try {
        const mText = await httpGet('https://' + host + '/ifzqgtimg/appstock/app/minute/query?code=' + sym,
          { headers: { Referer: 'https://gu.qq.com/' }, timeout: 5000 });
        const j = JSON.parse(mText);
        const node = j && j.data && j.data[sym];
        const arr = (node && node.data && node.data.data) || [];
        const points = arr.map((s) => {
          const f = String(s).split(' ');
          const hhmm = f[0] || '';
          return {
            t: hhmm.replace(/^(\d{2})(\d{2})$/, '$1:$2'),
            price: parseFloat(f[1]),
          };
        }).filter((x) => /^\d{2}:\d{2}$/.test(x.t) && isFinite(x.price) && x.price > 0);
        if (points.length >= 10) return points;   // 有效才返回，否则切下一源
      } catch (e) { /* 尝试下一源 */ }
    }
    return null;
  };

  // 东财 trends2（分时：data.trends = ["2026-10-15 09:30,5630.30,..."]）
  const emTrends = async () => {
    try {
      const text = await httpGet('https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=' + secid +
        '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f53&iscr=0&ndays=1',
        { headers: { Referer: 'https://quote.eastmoney.com/' }, timeout: 6000 });
      const j = JSON.parse(text);
      const trends = (j && j.data && j.data.trends) || [];
      const points = trends.map((s) => {
        const f = String(s).split(',');
        return { t: (f[0] || '').slice(11, 16), price: parseFloat(f[1]) };
      }).filter((x) => /^\d{2}:\d{2}$/.test(x.t) && isFinite(x.price) && x.price > 0);
      if (points.length >= 10) return points;
    } catch (e) { /* 兜底失败 */ }
    return null;
  };

  const [points, preClose] = await Promise.all([
    (async () => (await tencentMinute()) || (await emTrends()))(),
    getIndexPreClose(sym),
  ]);
  if (!points || !preClose) return null;
  return { preClose, points };
}

/* ---------------- 8. 全市场估值快照（东财 datacenter 估值分析报表） ---------------- */

/** 最新交易日的全市场估值快照：[{code, name, price, peTTM, pb, board, marketCap}] */
async function getValuationSnapshot() {
  // 先取单股最新 TRADE_DATE（避免硬编码日期在非交易日取不到数据）
  const probe = await getJSON(
    'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_VALUEANALYSIS_DET' +
    '&columns=TRADE_DATE&filter=' + encodeURIComponent('(SECURITY_CODE="600519")') +
    '&pageSize=1&sortColumns=TRADE_DATE&sortTypes=-1',
    { Referer: 'https://data.eastmoney.com/' }
  );
  const probeRows = (probe && probe.result && probe.result.data) || [];
  const tradeDate = probeRows.length ? String(probeRows[0].TRADE_DATE).slice(0, 10) : null;
  if (!tradeDate) return null;

  // 第一页拿总数，然后并行抓全部页
  const pageOf = (pn) => getJSON(
    'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_VALUEANALYSIS_DET' +
    '&columns=SECURITY_CODE,SECURITY_NAME_ABBR,CLOSE_PRICE,PE_TTM,PB_MRQ,BOARD_NAME,TOTAL_MARKET_CAP' +
    '&filter=' + encodeURIComponent("(TRADE_DATE='" + tradeDate + "')") +
    '&pageSize=500&pageNumber=' + pn + '&sortColumns=SECURITY_CODE&sortTypes=1',
    { Referer: 'https://data.eastmoney.com/' }
  ).catch(() => null);

  const first = await pageOf(1);
  const pages = (first && first.result && first.result.pages) || 0;
  if (!first || !first.result || !first.result.data || !first.result.data.length) return null;
  const results = [first];
  const others = [];
  for (let pn = 2; pn <= pages && pn <= 14; pn++) others.push(pageOf(pn));
  const settled = await Promise.all(others);
  settled.forEach((r) => { if (r && r.result && r.result.data) results.push(r); });

  const seen = {};
  const out = [];
  results.forEach((r) => {
    (r.result.data || []).forEach((row) => {
      const code = row.SECURITY_CODE;
      const price = parseFloat(row.CLOSE_PRICE);
      if (seen[code] || !/^\d{6}$/.test(code) || !isFinite(price) || price <= 0) return;
      seen[code] = true;
      out.push({
        code,
        name: row.SECURITY_NAME_ABBR || code,
        price,
        peTTM: isFinite(parseFloat(row.PE_TTM)) ? +parseFloat(row.PE_TTM).toFixed(2) : null,
        pb: isFinite(parseFloat(row.PB_MRQ)) ? +parseFloat(row.PB_MRQ).toFixed(2) : null,
        board: row.BOARD_NAME || '',
        marketCap: parseFloat(row.TOTAL_MARKET_CAP) || null,
      });
    });
  });
  return out.length >= 100 ? out : null;
}

/* ---------------- 9. 全市场分红事件（近 N 天，分页并行） ---------------- */

/** 近 days 天内除息的全市场分红事件：[{code, name, perShare, exDate, reportDate}] */
async function getMarketDividendEvents(days) {
  const fmt = (dt) => dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  const start = fmt(new Date(Date.now() - days * 24 * 3600 * 1000));
  const end = fmt(new Date());
  const filter = "(EX_DIVIDEND_DATE>='" + start + "')(EX_DIVIDEND_DATE<='" + end + "')";
  const pageOf = (pn) => getJSON(
    'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET' +
    '&columns=SECURITY_CODE,SECURITY_NAME_ABBR,PRETAX_BONUS_RMB,EX_DIVIDEND_DATE,REPORT_DATE&filter=' + encodeURIComponent(filter) +
    '&pageSize=500&pageNumber=' + pn + '&sortColumns=EX_DIVIDEND_DATE&sortTypes=1',
    { Referer: 'https://data.eastmoney.com/' }
  ).catch(() => null);

  const first = await pageOf(1);
  const pages = (first && first.result && first.result.pages) || 0;
  if (!first || !first.result || !first.result.data) return [];
  const others = [];
  for (let pn = 2; pn <= pages && pn <= 20; pn++) others.push(pageOf(pn));
  const settled = await Promise.all(others);
  const out = [];
  [first].concat(settled).forEach((r) => {
    (r && r.result && r.result.data || []).forEach((row) => {
      const per10 = parseFloat(row.PRETAX_BONUS_RMB);
      if (!(per10 > 0)) return;
      out.push({
        code: row.SECURITY_CODE,
        name: row.SECURITY_NAME_ABBR || row.SECURITY_CODE,
        perShare: +(per10 / 10).toFixed(4),
        exDate: String(row.EX_DIVIDEND_DATE || '').slice(0, 10),
        reportDate: row.REPORT_DATE ? String(row.REPORT_DATE).slice(0, 10) : null,
      });
    });
  });
  return out;
}

/* ---------------- 10. 分红送配历史（东财 datacenter） ---------------- */

async function getDividendHistory(code) {
  // 只取所需列（东财 ALL 含数十个冗余字段，实测响应体积可减半）
  const cols = 'SECURITY_CODE,SECURITY_NAME_ABBR,PRETAX_BONUS_RMB,BONUS_RATIO,IT_RATIO,' +
    'PLAN_NOTICE_DATE,EQUITY_RECORD_DATE,EX_DIVIDEND_DATE,REPORT_DATE,ASSIGN_PROGRESS,' +
    'IMPL_PLAN_PROFILE,TOTAL_SHARES,BASIC_EPS,PER_UNASSIGN_PROFIT';
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET' +
    '&columns=' + cols + '&filter=' + encodeURIComponent('(SECURITY_CODE="' + code + '")') +
    '&pageSize=100&pageNumber=1&sortColumns=PLAN_NOTICE_DATE&sortTypes=-1';
  const j = await getJSON(url, { Referer: 'https://data.eastmoney.com/' });
  const rows = (j && j.result && j.result.data) || [];
  return rows.map((r) => ({
    code: r.SECURITY_CODE,
    name: r.SECURITY_NAME_ABBR,
    // 每10股税前现金股利（元），每股 = /10
    bonusPer10: r.PRETAX_BONUS_RMB,
    // 每10股送股 / 转增（股）
    bonusShares: r.BONUS_RATIO,
    transferShares: r.IT_RATIO,
    planNoticeDate: (r.PLAN_NOTICE_DATE || '').slice(0, 10),  // 预案公告日
    recordDate: (r.EQUITY_RECORD_DATE || '').slice(0, 10),    // 股权登记日
    exDate: (r.EX_DIVIDEND_DATE || '').slice(0, 10),          // 除权除息日
    reportDate: (r.REPORT_DATE || '').slice(0, 10),           // 分红对应的报告期
    progress: r.ASSIGN_PROGRESS || '',                        // 实施分配/预案/股东大会通过 等
    profile: r.IMPL_PLAN_PROFILE || '',                       // 方案全文，如 "10派280.2423元(含税)"
    totalShares: r.TOTAL_SHARES,                              // 总股本(股)
    basicEps: r.BASIC_EPS,
    perUnassignProfit: r.PER_UNASSIGN_PROFIT,                 // 每股未分配利润
  }));
}

/** 近 N 天分红预案/实施公告（东财 datacenter，按公告日倒序；列裁剪降低体积） */
async function getDividendNews(days, limit) {
  const start = new Date(Date.now() - (days || 7) * 24 * 3600 * 1000);
  const fmt = (dt) => dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  const filter = "(PLAN_NOTICE_DATE>='" + fmt(start) + "')";
  const cols = 'SECURITY_CODE,SECURITY_NAME_ABBR,PRETAX_BONUS_RMB,PLAN_NOTICE_DATE,REPORT_DATE,' +
    'ASSIGN_PROGRESS,IMPL_PLAN_PROFILE,EX_DIVIDEND_DATE';
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET' +
    '&columns=' + cols + '&filter=' + encodeURIComponent(filter) +
    '&pageSize=' + (limit || 50) + '&pageNumber=1&sortColumns=PLAN_NOTICE_DATE&sortTypes=-1';
  const text = await httpGet(url, { headers: { Referer: 'https://data.eastmoney.com/' }, timeout: 8000 });
  const j = JSON.parse(text);
  const rows = (j && j.result && j.result.data) || [];
  return rows
    .filter((r) => /^\d{6}$/.test(String(r.SECURITY_CODE)) && r.PRETAX_BONUS_RMB > 0)
    .map((r) => ({
      key: r.SECURITY_CODE + '-' + String(r.PLAN_NOTICE_DATE || '').slice(0, 10) + '-' + String(r.REPORT_DATE || '').slice(0, 10),
      code: r.SECURITY_CODE,
      name: r.SECURITY_NAME_ABBR || r.SECURITY_CODE,
      per10: r.PRETAX_BONUS_RMB,
      perShare: +(r.PRETAX_BONUS_RMB / 10).toFixed(4),
      planNoticeDate: (r.PLAN_NOTICE_DATE || '').slice(0, 10),
      reportDate: (r.REPORT_DATE || '').slice(0, 10),
      progress: r.ASSIGN_PROGRESS || '',
      exDate: (r.EX_DIVIDEND_DATE || '').slice(0, 10) || null,
      profile: r.IMPL_PLAN_PROFILE || '',
    }));
}

/** 全市场未来 N 天除权除息日程（东财 datacenter，按除息日升序，仅现金分红） */
async function getExDividendCalendar(days) {
  const start = new Date();
  const end = new Date(Date.now() + days * 24 * 3600 * 1000);
  // 本地时区日期（与 dividend.toDateStr 口径一致，避免 UTC 跨日错位）
  const fmt = (dt) => dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  const filter = "(EX_DIVIDEND_DATE>='" + fmt(start) + "')(EX_DIVIDEND_DATE<='" + fmt(end) + "')";
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET' +
    '&columns=SECURITY_CODE,SECURITY_NAME_ABBR,PRETAX_BONUS_RMB,EX_DIVIDEND_DATE,ASSIGN_PROGRESS,TOTAL_SHARES' +
    '&filter=' + encodeURIComponent(filter) +
    '&pageSize=500&pageNumber=1&sortColumns=EX_DIVIDEND_DATE&sortTypes=1';
  const j = await getJSON(url, { Referer: 'https://data.eastmoney.com/' });
  const rows = (j && j.result && j.result.data) || [];
  return rows
    .filter((r) => r.PRETAX_BONUS_RMB > 0)
    .map((r) => ({
      code: r.SECURITY_CODE,
      name: r.SECURITY_NAME_ABBR,
      exDate: (r.EX_DIVIDEND_DATE || '').slice(0, 10),
      perShare: +(r.PRETAX_BONUS_RMB / 10).toFixed(4),  // 每10股 → 每股
      progress: r.ASSIGN_PROGRESS || '',
      totalShares: r.TOTAL_SHARES,                       // 总股本(股)，用于估算派现总额
    }))
    .filter((r) => r.exDate && r.code);
}

module.exports = {
  searchStock: withRetry(searchStock, 2),
  getQuote: withRetry(getQuote, 2),
  quoteBatch: withRetry(quoteBatch, 2),
  getFinanceMain: withRetry(getFinanceMain, 2),
  getAnalystConsensus: withRetry(getAnalystConsensus, 1),
  getEarningsForecast: getEarningsForecast,
  getCommodityMomentum: getCommodityMomentum,
  getSectorMomentum: getSectorMomentum,
  getMonthlyCloses: withRetry(getMonthlyCloses, 1),
  getIndexMonthlyCloses: withRetry(getIndexMonthlyCloses, 1),
  getDailyCloses: getDailyCloses,       // 内部已多源回退+限时，不再外层重试（防撞函数超时）
  getIndexMinute: getIndexMinute,       // 同上
  getExDividendCalendar: withRetry(getExDividendCalendar, 1),
  getValuationSnapshot: withRetry(getValuationSnapshot, 1),
  getMarketDividendEvents: withRetry(getMarketDividendEvents, 1),
  getDividendHistory: withRetry(getDividendHistory, 2),
  getDividendNews: getDividendNews,
  getGoldSpot: withRetry(getGoldSpot, 1),
  getGoldDaily: getGoldDaily,           // 双源（东财现货→新浪期货），失败由调用方降级
  getGoldMinute: withRetry(getGoldMinute, 1),
  buildSecid,
  marketOf,
};

/* ---------------- 12. 贵金属现货（新浪，GBK 响应仅解析 ASCII 数字字段） ---------------- */

function sinaField(text, key) {
  const re = new RegExp('hq_str_' + key + '="([^"]*)"');
  const m = re.exec(text);
  return m ? m[1].split(',') : null;
}

/**
 * 贵金属现货快照：上海金9999 / Au(T+D) / 伦敦金 / USDCNH 汇率 / 沪伦溢价
 * 溢价 = 上海金(元/克) ÷ 伦敦金折算(元/克) − 1（正常在 ±1% 内，可作字段正确性自检）
 */
async function getGoldSpot() {
  const url = 'https://hq.sinajs.cn/list=gds_AU9999,gds_AUTD,hf_XAU,fx_susdcnh';
  const text = await httpGet(url, { headers: { Referer: 'https://finance.sina.com.cn/' }, timeout: 8000 });
  const au9999 = sinaField(text, 'gds_AU9999');
  const autd = sinaField(text, 'gds_AUTD');
  const xau = sinaField(text, 'hf_XAU');
  const fx = sinaField(text, 'fx_susdcnh');
  const num = (s) => { const v = parseFloat(s); return isFinite(v) && v > 0 ? v : null; };
  const out = {};
  if (au9999 && au9999.length >= 13) {
    out.shanghai = { price: num(au9999[0]), high: num(au9999[4]), low: num(au9999[5]), time: au9999[6], prevSettle: num(au9999[7]), date: au9999[12] };
    if (out.shanghai.price && out.shanghai.prevSettle) {
      out.shanghai.chgPct = +((out.shanghai.price / out.shanghai.prevSettle - 1) * 100).toFixed(2);
    }
  }
  if (autd && autd.length >= 13) {
    out.autd = { price: num(autd[0]), high: num(autd[4]), low: num(autd[5]), time: autd[6], prevSettle: num(autd[7]), date: autd[12] };
    if (out.autd.price && out.autd.prevSettle) {
      out.autd.chgPct = +((out.autd.price / out.autd.prevSettle - 1) * 100).toFixed(2);
    }
  }
  if (xau && xau.length > 13) {
    out.xau = { price: num(xau[0]), high: num(xau[4]), low: num(xau[5]), time: xau[6], prevClose: num(xau[7]), date: xau[12] };
    if (out.xau.price && out.xau.prevClose) {
      out.xau.chgPct = +((out.xau.price / out.xau.prevClose - 1) * 100).toFixed(2);
    }
  }
  if (fx && fx.length > 8) out.usdcnh = { price: num(fx[3]), time: fx[0] };
  if (out.shanghai && out.shanghai.price && out.xau && out.xau.price && out.usdcnh && out.usdcnh.price) {
    const xauCnyPerG = out.xau.price / 31.1035 * out.usdcnh.price;
    if (xauCnyPerG > 0) out.premium = +((out.shanghai.price / xauCnyPerG - 1) * 100).toFixed(2);
  }
  return (out.shanghai || out.xau) ? out : null;
}

/**
 * 黄金分时（新浪期货 AU0 1分钟K）：完整交易日窗口（前夜 21:00 夜盘起 ~ 今日 15:00 收盘 ~ 今晚新夜盘）
 * 每点附带 slot（连续交易时段槽位，闭市时段剔除）与 seg（交易时段段号，用于分段绘制）
 * 槽位表：昨夜21:00~23:59→0~179 ｜ 今晨00:00~02:30→180~330 ｜ 09:00~10:15→331~406
 *         10:30~11:30→407~467 ｜ 13:30~15:00→468~568 ｜ 今晚21:00~23:59→569~748；总槽 748
 */
function goldMinSlot(d, lastDate, prevDate) {
  const date = d.slice(0, 10);
  const hh = parseInt(d.slice(11, 13), 10) || 0;
  const mm = parseInt(d.slice(14, 16), 10) || 0;
  const m = hh * 60 + mm;
  if (date === prevDate) {
    if (m >= 1260) return { slot: m - 1260, seg: 1 };          // 昨夜 21:00~23:59（夜盘前半）
    return null;
  }
  if (date === lastDate) {
    if (m <= 150) return { slot: m + 180, seg: 1 };            // 今晨 00:00~02:30（夜盘后半，与昨夜连续）
    if (m >= 540 && m <= 615) return { slot: m - 540 + 331, seg: 2 };   // 09:00~10:15
    if (m >= 630 && m <= 690) return { slot: m - 630 + 407, seg: 3 };   // 10:30~11:30
    if (m >= 810 && m <= 900) return { slot: m - 810 + 468, seg: 4 };   // 13:30~15:00
    if (m >= 1260) return { slot: m - 1260 + 569, seg: 5 };    // 今晚 21:00~23:59（下一交易日夜盘）
  }
  return null;
}

async function getGoldMinute() {
  const url = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/InnerFuturesNewService.getFewMinLine?symbol=AU0&type=1';
  const text = await httpGet(url, { headers: { Referer: 'https://finance.sina.com.cn/' }, timeout: 8000 });
  const m = /\((\[[\s\S]*\])\)/.exec(text);
  const arr = m ? JSON.parse(m[1]) : [];
  if (!arr.length) return null;
  const lastDate = arr[arr.length - 1].d.slice(0, 10);
  const prev = new Date(new Date(lastDate + 'T00:00:00').getTime() - 86400000);
  const prevDate = prev.getFullYear() + '-' +
    String(prev.getMonth() + 1).padStart(2, '0') + '-' + String(prev.getDate()).padStart(2, '0');
  const points = arr.map((r) => {
    const slotInfo = goldMinSlot(r.d, lastDate, prevDate);
    if (!slotInfo) return null;
    const price = parseFloat(r.c);
    if (!/^\d{2}:\d{2}$/.test(r.d.slice(11, 16)) || !isFinite(price) || price <= 0) return null;
    return { t: r.d.slice(11, 16), price, slot: slotInfo.slot, seg: slotInfo.seg };
  }).filter(Boolean);
  return points.length >= 10 ? { date: lastDate, points } : null;
}

/**
 * 金价日K（双源）：东财现货 Au9999（118.AU9999）→ 新浪沪金期货主力连续（AU0）。
 * @returns {rows:[{date,close}], source:'spot'|'futures'} 或 null
 */
async function getGoldDaily(days) {
  const n = days || 260;
  // 1) 东财 push2his 现货
  try {
    const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=118.AU9999' +
      '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f53&klt=101&fqt=0&beg=0&end=20500101&lmt=' + n;
    const text = await httpGet(url, { headers: { Referer: 'https://quote.eastmoney.com/' }, timeout: 8000 });
    const j = JSON.parse(text);
    const klines = (j && j.data && j.data.klines) || [];
    const rows = klines.map((s) => {
      const f = String(s).split(',');
      return { date: f[0], close: parseFloat(f[1]) };
    }).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && isFinite(x.close) && x.close > 0);
    if (rows.length >= 60) return { rows, source: 'spot' };
  } catch (e) { /* 尝试新浪备源 */ }
  // 2) 新浪期货主力连续 AU0（jsonp 数组，末 n 条）
  try {
    const url2 = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20t=/InnerFuturesNewService.getDailyKLine?symbol=AU0';
    const text2 = await httpGet(url2, { headers: { Referer: 'https://finance.sina.com.cn/' }, timeout: 8000 });
    const m = /\((\[[\s\S]+\])\)/.exec(text2);
    const arr = m ? JSON.parse(m[1]) : [];
    const rows2 = arr.map((r) => ({ date: r.d, close: parseFloat(r.c) }))
      .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && isFinite(x.close) && x.close > 0)
      .slice(-n);
    if (rows2.length >= 60) return { rows: rows2, source: 'futures' };
  } catch (e) { /* 双源均失败 */ }
  return null;
}
