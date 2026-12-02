/**
 * 时区与时间格式化工具。
 *
 * 美股财报的发布时间以美东时间（America/New_York）为准，而 iPhone 日历需要
 * UTC 或带 TZID 的时间。这里用 Intl 计算时区偏移，避免引入第三方日期库，
 * 同时自动处理夏令时切换。
 */

/** 美股财报所在时区 */
export const US_EASTERN = 'America/New_York';

/** 用户所在时区（UTC+8，无夏令时） */
export const BEIJING = 'Asia/Shanghai';

const formatterCache = new Map();

function getFormatter(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/** 把某个绝对时刻在该时区的「墙上时间」当作 UTC 来读，得到毫秒数 */
function wallClockAsUtcMs(instant, timeZone) {
  const parts = {};
  for (const { type, value } of getFormatter(timeZone).formatToParts(instant)) {
    if (type !== 'literal') parts[type] = Number(value);
  }
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
}

/** 该时刻在指定时区的 UTC 偏移（毫秒），夏令时自动生效 */
export function getZoneOffsetMs(instant, timeZone) {
  return wallClockAsUtcMs(instant, timeZone) - instant.getTime();
}

/**
 * 把「某时区的墙上时间」换算为真实时刻。
 *
 * @param {{year:number, month:number, day:number, hour?:number, minute?:number}} parts
 *        month 从 1 开始
 * @param {string} timeZone IANA 时区名
 * @returns {Date}
 */
export function zonedTimeToUtc(parts, timeZone) {
  const { year, month, day, hour = 0, minute = 0 } = parts;
  const targetMs = Date.UTC(year, month - 1, day, hour, minute);

  // 先用目标墙上时间当作 UTC 猜一次，再用猜出的时刻反查偏移修正。
  // 迭代两次足以收敛，且能正确处理夏令时边界。
  let resolvedMs = targetMs;
  for (let i = 0; i < 2; i += 1) {
    const offset = getZoneOffsetMs(new Date(resolvedMs), timeZone);
    resolvedMs = targetMs - offset;
  }
  return new Date(resolvedMs);
}

/** 格式化为 iCalendar 的 UTC 时间：YYYYMMDDTHHMMSSZ */
export function formatIcsUtc(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/**
 * 按指定时区渲染成人话时间：YYYY-MM-DD HH:mm。
 * 用于备注里同时给出美东与北京时间，避免盘后财报的跨日混淆。
 */
export function formatInZone(date, timeZone) {
  const parts = {};
  for (const { type, value } of getFormatter(timeZone).formatToParts(date)) {
    if (type !== 'literal') parts[type] = Number(value);
  }
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ` +
    `${pad(parts.hour)}:${pad(parts.minute)}`
  );
}

/**
 * 解析 YYYY-MM-DD 日期字符串。
 * @returns {{year:number, month:number, day:number}}
 */
export function parseIsoDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) {
    throw new Error(`日期格式必须是 YYYY-MM-DD，收到：${value}`);
  }
  const [, year, month, day] = match.map(Number);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`日期不存在：${value}`);
  }
  return { year, month, day };
}
