/**
 * 订阅入口：把 URL 参数翻译成一份日历。
 *
 * 这一层刻意做成「纯函数 + 一个路由」，不碰文件系统、不碰 Node 专有 API，
 * 因此同一份代码既能用本地 dev server 跑，也能原样丢进 Cloudflare Pages Functions。
 *
 * 订阅链接形如：
 *   /calendar.ics?t=NVDA,AAPL&alarm=0
 *   t     —— 逗号分隔的股票代码，缺省表示全部
 *   alarm —— 0/off/false 关闭提醒，其余视为开启
 */

import { buildCalendar } from './ics.mjs';
import { createEarningsEvent, displayName } from './model.mjs';

/** 已发布的财报在日历里保留几天（方便回看），超过就从日历移除 */
export const PAST_GRACE_DAYS = 7;

/** 解析订阅参数 */
export function parseSubscriptionQuery(searchParams) {
  const raw = searchParams.get('t');
  const tickers =
    raw === null
      ? null
      : raw
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);

  const alarmValue = (searchParams.get('alarm') ?? '').trim().toLowerCase();
  const alarmOff = ['0', 'off', 'false', 'no'].includes(alarmValue);

  return { tickers, alarmOff };
}

/** 把快照里的原始记录转成事件；个别脏数据只跳过，不影响整体 */
export function normalizeSnapshot(snapshot) {
  const records = Array.isArray(snapshot?.events) ? snapshot.events : [];
  const events = [];
  for (const record of records) {
    try {
      events.push(createEarningsEvent(record));
    } catch {
      // 快照是外部抓取产物，允许有坏行
    }
  }
  return events;
}

/**
 * 丢掉过期太久的事件。
 *
 * 不清理的话，订阅一年后日历里会堆几百条「已经报过」的历史，翻日历时很吵。
 * 保留最近几天是为了让「昨天那家报得怎样」还能回看。
 */
export function dropExpired(events, now = new Date(), graceDays = PAST_GRACE_DAYS) {
  const cutoffKey = new Date(now.getTime() - graceDays * 86400000)
    .toISOString()
    .slice(0, 10);
  return events.filter((event) => event.reportDate >= cutoffKey);
}

/** 日历显示名：选中了就报数量，便于在 iPhone 上区分多个订阅 */
export function calendarNameFor(tickers, matchedCount) {
  if (tickers === null) return 'Financial Report Push';
  if (matchedCount === 0) return 'Financial Report Push · 空';
  const labels = tickers.slice(0, 3).join('/');
  return tickers.length <= 3
    ? `Financial Report Push · ${labels}`
    : `Financial Report Push · ${labels} 等 ${tickers.length} 只`;
}

/**
 * 生成 ICS 文本。
 * @param {object} snapshot 形如 { events: [...] }
 * @param {URLSearchParams} searchParams
 * @param {Date} [now]
 */
export function buildIcsFromSnapshot(snapshot, searchParams, now = new Date()) {
  const events = dropExpired(normalizeSnapshot(snapshot), now);
  const { tickers, alarmOff } = parseSubscriptionQuery(searchParams);

  const matched = tickers === null ? events : events.filter((e) => tickers.includes(e.ticker));

  return buildCalendar(
    events,
    {
      tickers,
      calendarName: calendarNameFor(tickers, matched.length),
      calendarDescription:
        matched.length > 0
          ? `美股财报推送：${matched.map((e) => displayName(e)).join('、')}`
          : '美股财报推送，中文摘要与备注，自动更新',
      ...(alarmOff ? { alarmMinutesBefore: [] } : {}),
    },
    now,
  );
}

const ICS_HEADERS = {
  'content-type': 'text/calendar; charset=utf-8',
  'cache-control': 'public, max-age=1800',
  'content-disposition': 'inline; filename="earnings.ics"',
  'access-control-allow-origin': '*',
};

/**
 * 路由。返回 Response，调用方（本地 server / Worker）只负责接线。
 * @param {Request} request
 * @param {{snapshot: object, now?: Date}} context
 */
export async function handleRequest(request, context) {
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: ICS_HEADERS });
  }

  if (url.pathname === '/calendar.ics' || url.pathname === '/c.ics') {
    const ics = buildIcsFromSnapshot(context.snapshot, url.searchParams, context.now);
    return new Response(ics, { status: 200, headers: ICS_HEADERS });
  }

  if (url.pathname === '/api/state' || url.pathname === '/api/events') {
    return new Response(JSON.stringify(context.snapshot), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
      },
    });
  }

  return new Response('not found', { status: 404 });
}
