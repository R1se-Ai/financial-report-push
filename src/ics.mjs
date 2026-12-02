/**
 * iCalendar (RFC 5545) 生成器。
 *
 * 目标是产出 iPhone 日历能直接订阅的文件，因此：
 * - 全部用 UTC 时间输出，避免 VTIMEZONE 不一致导致的偏移问题
 * - 文本按 RFC 要求转义，并按 75 字节折行（中文是多字节，必须按字节算）
 * - 每条事件带 VALARM，iPhone 订阅后不需要额外配置就能提醒
 * - REFRESH-INTERVAL / X-PUBLISHED-TTL 告诉客户端多久重新拉一次
 */

import { displayName, REPORT_SESSION, SESSION_ET } from './model.mjs';
import { BEIJING, formatIcsUtc, formatInZone, US_EASTERN } from './time.mjs';

export const DEFAULT_OPTIONS = Object.freeze({
  calendarName: 'Financial Report Push',
  calendarDescription: '美股财报推送，中文摘要与备注，自动更新',
  timeZone: 'Asia/Shanghai',
  refreshHours: 12,
  /** 提醒时机（分钟）：默认提前 1 天、提前 1 小时 */
  alarmMinutesBefore: [1440, 60],
  prodId: '-//financial-report-push//Earnings Calendar ZH-CN//EN',
  eventDurationMinutes: 30,
  /** 只保留这些股票代码；null 表示全部 */
  tickers: null,
});

/** RFC 5545 文本转义：反斜杠优先，其次分号、逗号、换行 */
export function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** 单个字符的 UTF-8 字节数。纯 JS 实现，不依赖 Buffer，便于跑在 Worker 里 */
function utf8BytesOf(char) {
  const codePoint = char.codePointAt(0);
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/** 字符串的 UTF-8 字节长度 */
export function utf8Length(text) {
  let total = 0;
  for (const char of text) total += utf8BytesOf(char);
  return total;
}

/**
 * 按 RFC 5545 折行：每行不超过 75 字节，续行以一个空格开头。
 * 中文一个字符 3 字节，必须按字节而不是按字符计数，且不能切开多字节字符。
 */
export function foldLine(line, limit = 75) {
  if (utf8Length(line) <= limit) return line;

  const output = [];
  let current = '';
  let bytes = 0;
  let budget = limit;

  for (const char of line) {
    const size = utf8BytesOf(char);
    if (bytes + size > budget) {
      output.push(current);
      current = '';
      bytes = 0;
      budget = limit - 1; // 续行开头的空格占 1 字节
    }
    current += char;
    bytes += size;
  }
  if (current) output.push(current);

  return output.join('\r\n ');
}

/** EPS 单位是美元/股 */
export function formatEps(value) {
  if (value === null || value === undefined) return '';
  return `${value.toFixed(2)} 美元`;
}

/** 实际 vs 预期 → 中文结论，缺数据时留空供日后填写 */
export function beatLabel(actual, estimate) {
  if (actual === null || actual === undefined) return '';
  if (estimate === null || estimate === undefined) return '';
  if (actual > estimate) return '超预期';
  if (actual < estimate) return '低于预期';
  return '符合预期';
}

/**
 * 发布时间描述。同时给美东与北京时间：
 * 盘后财报在北京已是次日凌晨，只写一个日期会让人误判是哪天的财报。
 */
function describeTimes(event) {
  if (event.session === REPORT_SESSION.UNKNOWN) {
    return `美东 ${event.reportDate}（具体时间待定）`;
  }
  const eastern = formatInZone(event.start, US_EASTERN);
  const beijing = formatInZone(event.start, BEIJING);
  return `美东 ${eastern} → 北京 ${beijing}`;
}

/**
 * 事件备注。字段按用户要求只保留 EPS 三项：
 * 实际 EPS / 预期 EPS / 是否超预期。
 * 营收相关字段整组移除——数据源缺营收共识，填一半反而误导。
 */
export function buildDescription(event) {
  const fiscal = event.fiscalPeriod ? ` · ${event.fiscalPeriod}` : '';
  const sessionLabel = SESSION_ET[event.session].label;

  const lines = [
    `【${displayName(event)}（${event.ticker}）】${sessionLabel}${fiscal}`,
    `发布时间：${describeTimes(event)}`,
    '',
    '财报结果自动记录',
    `• 实际 EPS：${formatEps(event.epsActual)}`,
    `• 预期 EPS：${formatEps(event.epsEstimate)}`,
    `• EPS 是否超预期：${beatLabel(event.epsActual, event.epsEstimate)}`,
    '',
    `数据来源：${event.source} ｜ 由 Financial Report Push 自动生成`,
  ];

  return lines.join('\n');
}

/** 事件标题：中文名 + 代码 + 财季，便于在日历里搜索代码 */
export function buildSummary(event) {
  // 中文全角括号后不留空格，财季只在存在时前置
  const fiscal = event.fiscalPeriod ? `${event.fiscalPeriod} ` : '';
  return `${displayName(event)}（${event.ticker}）${fiscal}财报`;
}

/** 分钟数 → RFC 5545 的 TRIGGER 值 */
export function triggerFromMinutes(minutes) {
  if (minutes % 1440 === 0) return `-P${minutes / 1440}D`;
  return `-PT${minutes}M`;
}

function buildAlarm(event, minutes, summary) {
  return [
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${escapeIcsText(`财报提醒：${summary}`)}`,
    `TRIGGER:${triggerFromMinutes(minutes)}`,
    'END:VALARM',
  ];
}

function buildEvent(event, options, now) {
  const summary = buildSummary(event);
  const end = new Date(event.start.getTime() + options.eventDurationMinutes * 60_000);

  const lines = [
    'BEGIN:VEVENT',
    `UID:${event.uid}`,
    `DTSTAMP:${formatIcsUtc(now)}`,
    `DTSTART:${formatIcsUtc(event.start)}`,
    `DTEND:${formatIcsUtc(end)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(buildDescription(event))}`,
    'CATEGORIES:财报',
    'STATUS:CONFIRMED',
    'TRANSP:TRANSPARENT',
    `LAST-MODIFIED:${formatIcsUtc(now)}`,
    'SEQUENCE:0',
  ];

  for (const minutes of options.alarmMinutesBefore) {
    lines.push(...buildAlarm(event, minutes, summary));
  }

  lines.push('END:VEVENT');
  return lines;
}

/**
 * 按股票代码筛选事件。
 * null / undefined 表示「全都要」；空数组表示「什么都不要」，两者语义不同，
 * 避免订阅链接漏传参数时意外退化成全量日历。
 */
export function selectEvents(events, tickers) {
  if (tickers === null || tickers === undefined) return events;
  const wanted = new Set(
    tickers
      .map((ticker) => String(ticker).trim().toUpperCase())
      .filter(Boolean),
  );
  return events.filter((event) => wanted.has(event.ticker));
}

/**
 * 生成完整日历。
 *
 * @param {Array<object>} events createEarningsEvent 的产物
 * @param {object} [overrides] 覆盖 DEFAULT_OPTIONS
 * @param {Date} [now] 生成时间，测试时可固定
 */
export function buildCalendar(events, overrides = {}, now = new Date()) {
  const options = { ...DEFAULT_OPTIONS, ...overrides };

  // 按时间排序，并按 UID 去重：同一场财报来自多个数据源时只保留一条
  const unique = new Map();
  for (const event of selectEvents(events, options.tickers)) {
    if (!unique.has(event.uid)) unique.set(event.uid, event);
  }
  const sorted = [...unique.values()].sort(
    (a, b) => a.start.getTime() - b.start.getTime() || a.ticker.localeCompare(b.ticker),
  );

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${options.prodId}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(options.calendarName)}`,
    `X-WR-CALDESC:${escapeIcsText(options.calendarDescription)}`,
    `X-WR-TIMEZONE:${options.timeZone}`,
    `REFRESH-INTERVAL;VALUE=DURATION:PT${options.refreshHours}H`,
    `X-PUBLISHED-TTL:PT${options.refreshHours}H`,
  ];

  for (const event of sorted) {
    lines.push(...buildEvent(event, options, now));
  }

  lines.push('END:VCALENDAR');

  return `${lines.map((line) => foldLine(line)).join('\r\n')}\r\n`;
}
