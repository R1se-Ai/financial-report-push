import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIcsFromSnapshot,
  dropExpired,
  calendarNameFor,
  handleRequest,
  normalizeSnapshot,
  parseSubscriptionQuery,
} from '../src/app.mjs';

const snapshot = {
  generatedAt: '2026-12-02T08:14:29Z',
  events: [
    {
      ticker: 'TSLA',
      nameZh: '特斯拉',
      reportDate: '2027-01-27',
      session: 'post-market',
      reportTime: '16:00',
      epsEstimate: 0.5,
      source: 'afterns',
    },
    {
      ticker: 'AAPL',
      nameZh: '苹果',
      reportDate: '2027-01-28',
      session: 'post-market',
      reportTime: '16:00',
      epsEstimate: 2.91,
      source: 'afterns',
    },
    {
      ticker: 'NVDA',
      nameZh: '英伟达',
      reportDate: '2027-02-24',
      session: 'post-market',
      reportTime: '16:00',
      epsEstimate: 2.88,
      source: 'afterns',
    },
  ],
};

const NOW = new Date('2026-12-02T00:00:00Z');
const params = (query) => new URLSearchParams(query);

describe('parseSubscriptionQuery', () => {
  test('没有 t 参数表示全部', () => {
    assert.deepEqual(parseSubscriptionQuery(params('')), { tickers: null, alarmOff: false });
  });

  test('t 参数按逗号拆分并去空格', () => {
    assert.deepEqual(parseSubscriptionQuery(params('t=NVDA, AAPL')).tickers, ['NVDA', 'AAPL']);
  });

  test('t 为空串表示一个都不要', () => {
    assert.deepEqual(parseSubscriptionQuery(params('t=')).tickers, []);
  });

  for (const value of ['0', 'off', 'false', 'no', 'OFF']) {
    test(`alarm=${value} 视为关闭提醒`, () => {
      assert.equal(parseSubscriptionQuery(params(`alarm=${value}`)).alarmOff, true);
    });
  }

  for (const value of ['1', 'on', '']) {
    test(`alarm=${value} 视为开启提醒`, () => {
      assert.equal(parseSubscriptionQuery(params(`alarm=${value}`)).alarmOff, false);
    });
  }
});

describe('normalizeSnapshot', () => {
  test('丢掉坏记录但不抛错', () => {
    const dirty = {
      events: [
        ...snapshot.events,
        { ticker: '1BAD', reportDate: '2027-01-01' },
        { ticker: 'XXXX', reportDate: '2027-02-30' },
      ],
    };
    assert.equal(normalizeSnapshot(dirty).length, 3);
  });

  test('空快照返回空数组', () => {
    assert.deepEqual(normalizeSnapshot(null), []);
    assert.deepEqual(normalizeSnapshot({}), []);
  });
});

describe('calendarNameFor', () => {
  test('未指定代码时用通用名', () => {
    assert.equal(calendarNameFor(null, 3), 'Financial Report Push');
  });

  test('少量代码直接列出来', () => {
    assert.equal(calendarNameFor(['NVDA', 'AAPL'], 2), 'Financial Report Push · NVDA/AAPL');
  });

  test('超过三只只列前三个并报总数', () => {
    assert.equal(
      calendarNameFor(['NVDA', 'AAPL', 'TSLA', 'MSFT'], 4),
      'Financial Report Push · NVDA/AAPL/TSLA 等 4 只',
    );
  });

  test('没匹配到任何事件时明确写空', () => {
    assert.equal(calendarNameFor(['ZZZZ'], 0), 'Financial Report Push · 空');
  });
});

describe('buildIcsFromSnapshot', () => {
  test('不传 t 时包含全部事件', () => {
    const ics = buildIcsFromSnapshot(snapshot, params(''), NOW);
    assert.equal(ics.split('BEGIN:VEVENT').length - 1, 3);
  });

  test('t 只保留选中的股票', () => {
    const ics = buildIcsFromSnapshot(snapshot, params('t=NVDA'), NOW);
    assert.ok(ics.includes('NVDA'));
    assert.ok(!ics.includes('AAPL'));
    assert.equal(ics.split('BEGIN:VEVENT').length - 1, 1);
  });

  test('alarm=0 时没有提醒', () => {
    const ics = buildIcsFromSnapshot(snapshot, params('t=NVDA&alarm=0'), NOW);
    assert.ok(!ics.includes('BEGIN:VALARM'));
    assert.ok(ics.includes('BEGIN:VEVENT'));
  });

  test('默认带两个提醒', () => {
    const ics = buildIcsFromSnapshot(snapshot, params('t=NVDA'), NOW);
    assert.equal(ics.split('BEGIN:VALARM').length - 1, 2);
  });

  test('日历名体现选择结果', () => {
    const ics = buildIcsFromSnapshot(snapshot, params('t=NVDA,AAPL'), NOW);
    assert.match(ics, /X-WR-CALNAME:Financial Report Push · NVDA\/AAPL/);
  });

  test('选中不存在的代码得到空日历而非全量', () => {
    const ics = buildIcsFromSnapshot(snapshot, params('t=ZZZZ'), NOW);
    assert.ok(!ics.includes('BEGIN:VEVENT'));
  });
});

describe('handleRequest', () => {
  const context = { snapshot, now: NOW };

  test('/calendar.ics 返回日历内容', async () => {
    const response = await handleRequest(
      new Request('https://x.test/calendar.ics?t=NVDA'),
      context,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/calendar/);
    const body = await response.text();
    assert.ok(body.startsWith('BEGIN:VCALENDAR'));
  });

  test('/c.ics 是同一个入口的短别名', async () => {
    const response = await handleRequest(new Request('https://x.test/c.ics'), context);
    assert.equal(response.status, 200);
  });

  test('/api/events 返回快照 JSON', async () => {
    const response = await handleRequest(new Request('https://x.test/api/events'), context);
    const payload = await response.json();
    assert.equal(payload.events.length, 3);
  });

  test('未知路径返回 404', async () => {
    const response = await handleRequest(new Request('https://x.test/nope'), context);
    assert.equal(response.status, 404);
  });

  test('OPTIONS 预检返回 204', async () => {
    const response = await handleRequest(
      new Request('https://x.test/calendar.ics', { method: 'OPTIONS' }),
      context,
    );
    assert.equal(response.status, 204);
  });
});

describe('/api/state', () => {
  test('原样返回带 universe 的快照', async () => {
    const withUniverse = {
      ...snapshot,
      universe: [{ ticker: 'NVDA', nameEn: 'NVIDIA', sector: 'IT' }],
    };
    const response = await handleRequest(new Request('https://x.test/api/state'), {
      snapshot: withUniverse,
      now: NOW,
    });
    const payload = await response.json();
    assert.equal(payload.universe.length, 1);
    assert.equal(payload.events.length, 3);
  });
});


describe('过期事件清理', () => {
  const make = (ticker, reportDate) => ({
    ticker,
    nameZh: ticker,
    reportDate,
    session: 'post-market',
    reportTime: '16:00',
    epsEstimate: 1,
    source: 'nasdaq',
  });

  test('超过宽限期的事件被丢掉', () => {
    const events = [
      make('OLD', '2026-11-20'),
      make('EDGE', '2026-11-25'),
      make('NEW', '2026-12-01'),
    ];
    // 今天是 2026-12-02，宽限 7 天 → 11-25 仍在界内，11-20 出界
    const kept = dropExpired(events.map((e) => ({ reportDate: e.reportDate })), NOW);
    assert.deepEqual(kept.map((e) => e.reportDate), ['2026-11-25', '2026-12-01']);
  });

  test('未来事件不受影响', () => {
    const kept = dropExpired([{ reportDate: '2027-02-24' }], NOW);
    assert.equal(kept.length, 1);
  });

  test('宽限天数可调', () => {
    const events = [{ reportDate: '2026-11-20' }];
    assert.equal(dropExpired(events, NOW, 30).length, 1);
    assert.equal(dropExpired(events, NOW, 0).length, 0);
  });

  test('日历里不再包含过期太久的事件', () => {
    const snapshot = {
      events: [
        make('OLD', '2026-11-01'),
        make('NVDA', '2027-02-24'),
      ],
    };
    const ics = buildIcsFromSnapshot(snapshot, params(''), NOW);
    assert.ok(ics.includes('NVDA'));
    assert.ok(!ics.includes('OLD'));
  });

  test('上个月报过的股票不会凭空出现在订阅里', () => {
    const snapshot = { events: [make('OLD', '2026-10-01')] };
    const ics = buildIcsFromSnapshot(snapshot, params('t=OLD'), NOW);
    assert.ok(!ics.includes('BEGIN:VEVENT'), '整个日历应该是空的');
  });
});
