import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEarningsEvent,
  displayName,
  REPORT_SESSION,
  SESSION_ET,
} from '../src/model.mjs';

const base = {
  ticker: 'nvda',
  reportDate: '2026-02-25',
  session: REPORT_SESSION.POST_MARKET,
  nameZh: '英伟达',
  nameEn: 'NVIDIA Corporation',
  fiscalPeriod: '2026Q4',
  epsEstimate: 0.85,
};

describe('createEarningsEvent', () => {
  test('把代码统一为大写并保留中文名', () => {
    const event = createEarningsEvent(base);
    assert.equal(event.ticker, 'NVDA');
    assert.equal(event.nameZh, '英伟达');
  });

  test('盘后财报按美东 16:30 换算为 UTC', () => {
    const event = createEarningsEvent(base);
    assert.equal(event.start.toISOString(), '2026-02-25T21:30:00.000Z');
  });

  test('数据源给了精确时刻时优先于时段默认值', () => {
    const event = createEarningsEvent({ ...base, reportTime: '16:00' });
    assert.equal(event.start.toISOString(), '2026-02-25T21:00:00.000Z');
  });

  test('没有精确时刻时退到时段默认值', () => {
    const event = createEarningsEvent(base);
    assert.equal(event.reportTime, null);
    assert.equal(event.start.toISOString(), '2026-02-25T21:30:00.000Z');
  });

  test('拒绝非法时刻格式', () => {
    assert.throws(
      () => createEarningsEvent({ ...base, reportTime: '4pm' }),
      /reportTime/,
    );
    assert.throws(
      () => createEarningsEvent({ ...base, reportTime: '25:00' }),
      /reportTime/,
    );
  });

  test('盘前财报按美东 08:00 换算为 UTC', () => {
    const event = createEarningsEvent({
      ...base,
      session: REPORT_SESSION.PRE_MARKET,
    });
    assert.equal(event.start.toISOString(), '2026-02-25T13:00:00.000Z');
  });

  test('时段缺省时落到「时间待定」', () => {
    const { session: _omit, ...withoutSession } = base;
    const event = createEarningsEvent(withoutSession);
    assert.equal(event.session, REPORT_SESSION.UNKNOWN);
    assert.equal(event.start.toISOString(), '2026-02-25T14:30:00.000Z');
  });

  test('UID 稳定：同样输入两次得到同一个 UID', () => {
    const a = createEarningsEvent(base);
    const b = createEarningsEvent({ ...base });
    assert.equal(a.uid, b.uid);
    assert.equal(a.uid, 'NVDA-2026-02-25-2026Q4@financial-report-push');
  });

  test('财报日不同则 UID 不同', () => {
    const a = createEarningsEvent(base);
    const b = createEarningsEvent({ ...base, reportDate: '2026-04-29' });
    assert.notEqual(a.uid, b.uid);
  });

  test('实际值缺省为 null，不报错', () => {
    const event = createEarningsEvent(base);
    assert.equal(event.epsActual, null);
  });

  test('模型不含营收字段（数据源缺营收共识）', () => {
    const event = createEarningsEvent({ ...base, revenueEstimate: 38e9, revenueActual: 39e9 });
    assert.equal('revenueEstimate' in event, false);
    assert.equal('revenueActual' in event, false);
  });

  test('接受字符串形式的数字（抓取结果常见）', () => {
    const event = createEarningsEvent({ ...base, epsEstimate: '0.85' });
    assert.equal(event.epsEstimate, 0.85);
  });

  test('拒绝非法 ticker', () => {
    assert.throws(() => createEarningsEvent({ ...base, ticker: '1NVDA' }), /ticker/);
    assert.throws(() => createEarningsEvent({ ...base, ticker: '' }), /ticker/);
  });

  test('拒绝不存在的日期', () => {
    assert.throws(
      () => createEarningsEvent({ ...base, reportDate: '2026-02-30' }),
      /日期不存在/,
    );
  });

  test('拒绝未知的发布时段', () => {
    assert.throws(
      () => createEarningsEvent({ ...base, session: 'midnight' }),
      /session/,
    );
  });

  test('拒绝非数字的 EPS', () => {
    assert.throws(
      () => createEarningsEvent({ ...base, epsEstimate: 'lots' }),
      /epsEstimate/,
    );
  });
});

describe('displayName', () => {
  test('优先中文名', () => {
    assert.equal(displayName(createEarningsEvent(base)), '英伟达');
  });

  test('无中文名时退到英文名', () => {
    const event = createEarningsEvent({ ...base, nameZh: null });
    assert.equal(displayName(event), 'NVIDIA Corporation');
  });

  test('都没有时退到代码', () => {
    const event = createEarningsEvent({ ...base, nameZh: null, nameEn: null });
    assert.equal(displayName(event), 'NVDA');
  });
});

describe('SESSION_ET 配置', () => {
  test('三个时段都有中文标签', () => {
    for (const key of Object.values(REPORT_SESSION)) {
      assert.ok(SESSION_ET[key].label, `${key} 缺少中文标签`);
    }
  });
});
