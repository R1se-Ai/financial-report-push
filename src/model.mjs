/**
 * 财报事件领域模型。
 *
 * 数据源各异，但最终都归一化成 EarningsEvent，供 ICS 生成器消费。
 * 所有校验错误都抛 Error，消息里带字段名与原始值，方便定位抓取器的问题。
 */

import { parseIsoDate, US_EASTERN, zonedTimeToUtc } from './time.mjs';

/** 财报发布时段 */
export const REPORT_SESSION = Object.freeze({
  PRE_MARKET: 'pre-market',
  POST_MARKET: 'post-market',
  UNKNOWN: 'unknown',
});

/**
 * 各时段对应的美东时间。
 * 数据源只给「盘前/盘后」而不给精确分钟时，用行业惯例时刻占位，
 * 生成的备注里会标注「预估」，避免让用户误以为是官方时间。
 */
export const SESSION_ET = Object.freeze({
  [REPORT_SESSION.PRE_MARKET]: { hour: 8, minute: 0, label: '盘前' },
  [REPORT_SESSION.POST_MARKET]: { hour: 16, minute: 30, label: '盘后' },
  [REPORT_SESSION.UNKNOWN]: { hour: 9, minute: 30, label: '时间待定' },
});

const TICKER_PATTERN = /^[A-Z][A-Z0-9.\-]{0,9}$/;

function requireText(value, field) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`缺少必填字段 ${field}`);
  return text;
}

function optionalNumber(value, field) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new Error(`${field} 必须是数字，收到：${value}`);
  }
  return num;
}

/**
 * 把任意数据源的一条原始记录归一化为 EarningsEvent。
 *
 * @param {object} raw
 * @param {string} raw.ticker 股票代码，如 NVDA
 * @param {string} raw.reportDate 财报日 YYYY-MM-DD（美东日期）
 * @param {string} [raw.session] pre-market | post-market | unknown
 * @param {string} [raw.reportTime] 精确发布时间 HH:mm（美东），有则优先于时段默认值
 * @param {string} [raw.nameZh] 中文公司名
 * @param {string} [raw.nameEn] 英文公司名
 * @param {string} [raw.fiscalPeriod] 财季，如 2026Q4
 * @param {number} [raw.epsEstimate] 预期 EPS（美元/股）
 * @param {number} [raw.epsActual] 实际 EPS（美元/股）
 * @param {string} [raw.source] 数据来源标识
 *
 * 说明：刻意不含营收字段。数据源只有营收实际值、没有营收共识，
 * 无法判断「营收是否超预期」，留半套字段会误导，故整体不纳入模型。
 */
export function createEarningsEvent(raw = {}) {
  const ticker = requireText(raw.ticker, 'ticker').toUpperCase();
  if (!TICKER_PATTERN.test(ticker)) {
    throw new Error(`ticker 格式不合法：${raw.ticker}`);
  }

  const reportDate = requireText(raw.reportDate, 'reportDate');
  const dateParts = parseIsoDate(reportDate);

  const session = String(raw.session ?? REPORT_SESSION.UNKNOWN).trim();
  if (!Object.values(REPORT_SESSION).includes(session)) {
    throw new Error(
      `session 只能是 ${Object.values(REPORT_SESSION).join(' / ')}，收到：${raw.session}`,
    );
  }

  const nameEn = String(raw.nameEn ?? '').trim() || null;
  const nameZh = String(raw.nameZh ?? '').trim() || null;

  const fiscalPeriod = String(raw.fiscalPeriod ?? '').trim() || null;

  const event = {
    ticker,
    nameZh,
    nameEn,
    reportDate,
    session,
    reportTime: parseReportTime(raw.reportTime),
    fiscalPeriod,
    epsEstimate: optionalNumber(raw.epsEstimate, 'epsEstimate'),
    epsActual: optionalNumber(raw.epsActual, 'epsActual'),
    source: String(raw.source ?? 'unknown').trim() || 'unknown',
  };

  event.start = resolveStartTime(event, dateParts);
  event.uid = buildUid(event);
  return event;
}

/** 校验并归一化 HH:mm 格式的发布时间；缺省时返回 null */
function parseReportTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) {
    throw new Error(`reportTime 必须是 HH:mm，收到：${value}`);
  }
  return text;
}

/** 依据日期与时段算出绝对开始时刻（UTC） */
function resolveStartTime(event, dateParts) {
  const slot = SESSION_ET[event.session];
  // 数据源给了精确时刻就用它，否则退到时段默认值
  const [hour, minute] = event.reportTime
    ? event.reportTime.split(':').map(Number)
    : [slot.hour, slot.minute];

  return zonedTimeToUtc(
    {
      year: dateParts.year,
      month: dateParts.month,
      day: dateParts.day,
      hour,
      minute,
    },
    US_EASTERN,
  );
}

/**
 * 稳定 UID：订阅日历靠它识别同一条事件。
 * 若每次生成都变，iPhone 上会出现重复事件而不是原地更新。
 */
function buildUid(event) {
  const period = event.fiscalPeriod ?? 'NA';
  return `${event.ticker}-${event.reportDate}-${period}@financial-report-push`;
}

/** 日历上显示的公司名：优先中文名，其次英文名，最后退化为代码 */
export function displayName(event) {
  return event.nameZh ?? event.nameEn ?? event.ticker;
}
