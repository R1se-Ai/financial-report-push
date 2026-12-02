import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatIcsUtc,
  getZoneOffsetMs,
  parseIsoDate,
  US_EASTERN,
  zonedTimeToUtc,
} from '../src/time.mjs';

describe('getZoneOffsetMs', () => {
  test('冬季返回美东标准时 -5 小时', () => {
    const winter = new Date('2026-02-05T12:00:00Z');
    assert.equal(getZoneOffsetMs(winter, US_EASTERN), -5 * 3600_000);
  });

  test('夏季返回美东夏令时 -4 小时', () => {
    const summer = new Date('2026-07-15T12:00:00Z');
    assert.equal(getZoneOffsetMs(summer, US_EASTERN), -4 * 3600_000);
  });
});

describe('zonedTimeToUtc', () => {
  test('冬季 08:00 美东 = 13:00 UTC', () => {
    const result = zonedTimeToUtc(
      { year: 2026, month: 2, day: 5, hour: 8, minute: 0 },
      US_EASTERN,
    );
    assert.equal(result.toISOString(), '2026-02-05T13:00:00.000Z');
  });

  test('夏季 08:00 美东 = 12:00 UTC（夏令时生效）', () => {
    const result = zonedTimeToUtc(
      { year: 2026, month: 7, day: 15, hour: 8, minute: 0 },
      US_EASTERN,
    );
    assert.equal(result.toISOString(), '2026-07-15T12:00:00.000Z');
  });

  test('跨日换算正确：美东 16:30 = 次日 04:30 UTC（冬季）', () => {
    const result = zonedTimeToUtc(
      { year: 2026, month: 1, day: 20, hour: 16, minute: 30 },
      US_EASTERN,
    );
    assert.equal(result.toISOString(), '2026-01-20T21:30:00.000Z');
  });

  test('夏令时切换当天仍换算正确', () => {
    // 2026-03-08 02:00 美东进入夏令时，取切换后的 03:30
    const result = zonedTimeToUtc(
      { year: 2026, month: 3, day: 8, hour: 3, minute: 30 },
      US_EASTERN,
    );
    assert.equal(result.toISOString(), '2026-03-08T07:30:00.000Z');
  });
});

describe('formatIcsUtc', () => {
  test('输出 iCalendar 的紧凑 UTC 格式', () => {
    assert.equal(
      formatIcsUtc(new Date('2026-02-05T13:05:09Z')),
      '20260205T130509Z',
    );
  });
});

describe('parseIsoDate', () => {
  test('解析合法日期', () => {
    assert.deepEqual(parseIsoDate('2026-12-01'), { year: 2026, month: 12, day: 1 });
  });

  test('拒绝格式错误的输入', () => {
    assert.throws(() => parseIsoDate('2026/12/01'), /YYYY-MM-DD/);
    assert.throws(() => parseIsoDate(''), /YYYY-MM-DD/);
  });

  test('拒绝不存在的日期', () => {
    assert.throws(() => parseIsoDate('2026-02-30'), /日期不存在/);
  });
});
