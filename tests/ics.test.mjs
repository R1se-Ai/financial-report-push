import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  beatLabel,
  buildCalendar,
  buildDescription,
  buildSummary,
  escapeIcsText,
  foldLine,
  formatEps,
  selectEvents,
  triggerFromMinutes,
  utf8Length,
} from '../src/ics.mjs';
import { createEarningsEvent, REPORT_SESSION } from '../src/model.mjs';

const now = new Date('2026-12-01T00:00:00Z');

const rawEvent = {
  ticker: 'NVDA',
  nameZh: '英伟达',
  reportDate: '2026-02-25',
  session: REPORT_SESSION.POST_MARKET,
  fiscalPeriod: '2026Q4',
  epsEstimate: 0.85,
  source: 'mock',
};

describe('escapeIcsText', () => {
  test('转义反斜杠、分号、逗号', () => {
    assert.equal(escapeIcsText('a\\b;c,d'), 'a\\\\b\\;c\\,d');
  });

  test('换行转成字面量 \\n', () => {
    assert.equal(escapeIcsText('第一行\n第二行'), '第一行\\n第二行');
  });

  test('先转义反斜杠，避免二次转义', () => {
    assert.equal(escapeIcsText('\\n'), '\\\\n');
  });
});

describe('foldLine', () => {
  test('短行原样返回', () => {
    assert.equal(foldLine('SUMMARY:短标题'), 'SUMMARY:短标题');
  });

  test('长中文行按 75 字节折行，且续行以空格开头', () => {
    const line = `DESCRIPTION:${'财'.repeat(80)}`;
    const folded = foldLine(line);
    assert.ok(folded.includes('\r\n '), '应包含续行');
    for (const part of folded.split('\r\n')) {
      assert.ok(
        Buffer.byteLength(part, 'utf8') <= 75,
        `折行后仍超长：${Buffer.byteLength(part, 'utf8')} 字节`,
      );
    }
  });

  test('折行后还原内容与原文一致', () => {
    const original = `DESCRIPTION:${'财报结果是超预期还是低于预期'.repeat(10)}`;
    const restored = foldLine(original).replace(/\r\n /g, '');
    assert.equal(restored, original);
  });

  test('不切断多字节字符', () => {
    const folded = foldLine(`X:${'亿'.repeat(40)}`);
    assert.equal(folded.replace(/\r\n /g, ''), `X:${'亿'.repeat(40)}`);
    assert.ok(!folded.includes('\uFFFD'), '出现了替换字符，说明切断了多字节');
  });
});

describe('格式化助手', () => {
  test('EPS 保留两位小数并带单位', () => {
    assert.equal(formatEps(0.8534), '0.85 美元');
    assert.equal(formatEps(null), '');
  });

  test('超预期判定', () => {
    assert.equal(beatLabel(1.2, 1.0), '超预期');
    assert.equal(beatLabel(0.8, 1.0), '低于预期');
    assert.equal(beatLabel(1.0, 1.0), '符合预期');
    assert.equal(beatLabel(null, 1.0), '');
  });

  test('提醒时机转 TRIGGER', () => {
    assert.equal(triggerFromMinutes(1440), '-P1D');
    assert.equal(triggerFromMinutes(60), '-PT60M');
  });
});

describe('buildSummary', () => {
  test('中文名 + 代码 + 财季，全角括号后不留空格', () => {
    assert.equal(buildSummary(createEarningsEvent(rawEvent)), '英伟达（NVDA）2026Q4 财报');
  });

  test('没有财季时不留多余空格', () => {
    const event = createEarningsEvent({ ...rawEvent, fiscalPeriod: null });
    assert.equal(buildSummary(event), '英伟达（NVDA）财报');
  });
});

describe('buildDescription', () => {
  const event = createEarningsEvent(rawEvent);
  const description = buildDescription(event);

  const requiredFields = [
    '财报结果自动记录',
    '• 实际 EPS',
    '• 预期 EPS',
    '• EPS 是否超预期',
  ];

  for (const field of requiredFields) {
    test(`备注包含「${field}」`, () => {
      assert.ok(description.includes(field), `备注缺少 ${field}`);
    });
  }

  test('营收字段已整组移除', () => {
    assert.ok(!description.includes('营收'), '不应残留营收字段');
  });

  test('财报前实际 EPS 留空，预期 EPS 已填', () => {
    assert.match(description, /• 实际 EPS：\n/);
    assert.match(description, /• 预期 EPS：0\.85 美元/);
  });

  test('同时给出美东与北京时间', () => {
    assert.match(description, /美东 2026-02-25 16:30/);
    assert.match(description, /北京 2026-02-26 05:30/);
  });

  test('时间待定时明确标注，不假装有精确时间', () => {
    const unknown = createEarningsEvent({ ...rawEvent, session: REPORT_SESSION.UNKNOWN });
    assert.match(buildDescription(unknown), /具体时间待定/);
  });

  test('有实际 EPS 后自动算出是否超预期', () => {
    const filled = createEarningsEvent({ ...rawEvent, epsActual: 0.9 });
    const text = buildDescription(filled);
    assert.match(text, /• 实际 EPS：0\.90 美元/);
    assert.match(text, /• EPS 是否超预期：超预期/);
  });
});

describe('buildCalendar', () => {
  const events = [
    createEarningsEvent(rawEvent),
    createEarningsEvent({
      ticker: 'AAPL',
      nameZh: '苹果',
      reportDate: '2026-01-29',
      session: REPORT_SESSION.POST_MARKET,
      fiscalPeriod: '2026Q1',
      source: 'mock',
    }),
  ];
  const ics = buildCalendar(events, {}, now);

  test('以 CRLF 结尾，结构完整', () => {
    assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
    assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  });

  test('声明中文日历名与刷新间隔', () => {
    assert.match(ics, /X-WR-CALNAME:Financial Report Push/);
    assert.match(ics, /REFRESH-INTERVAL;VALUE=DURATION:PT12H/);
    assert.match(ics, /X-PUBLISHED-TTL:PT12H/);
  });

  test('事件按时间先后排序', () => {
    const first = ics.indexOf('AAPL');
    const second = ics.indexOf('NVDA');
    assert.ok(first > -1 && second > -1);
    assert.ok(first < second, '1 月的苹果财报应排在 2 月的英伟达之前');
  });

  test('每条事件带两个提醒', () => {
    const alarmCount = ics.split('BEGIN:VALARM').length - 1;
    assert.equal(alarmCount, 4, '2 条事件 × 2 个提醒');
    assert.match(ics, /TRIGGER:-P1D/);
    assert.match(ics, /TRIGGER:-PT60M/);
  });

  test('使用 UTC 时间并占 30 分钟', () => {
    assert.match(ics, /DTSTART:20260225T213000Z/);
    assert.match(ics, /DTEND:20260225T220000Z/);
  });

  test('所有物理行不超过 75 字节', () => {
    for (const line of ics.split('\r\n')) {
      assert.ok(
        Buffer.byteLength(line, 'utf8') <= 75,
        `超长行（${Buffer.byteLength(line, 'utf8')} 字节）：${line.slice(0, 30)}…`,
      );
    }
  });

  test('同一 UID 只保留一条，避免订阅后出现重复事件', () => {
    const duplicated = [...events, ...events];
    const deduped = buildCalendar(duplicated, {}, now);
    const uidCount = deduped.split('UID:').length - 1;
    assert.equal(uidCount, 2);
  });

  test('空事件列表也能生成合法日历', () => {
    const empty = buildCalendar([], {}, now);
    assert.ok(empty.includes('BEGIN:VCALENDAR'));
    assert.ok(!empty.includes('BEGIN:VEVENT'));
  });

  test('可覆盖日历名与提醒时机', () => {
    const custom = buildCalendar(events, { calendarName: '我的财报', alarmMinutesBefore: [30] }, now);
    assert.match(custom, /X-WR-CALNAME:我的财报/);
    assert.match(custom, /TRIGGER:-PT30M/);
    assert.ok(!custom.includes('TRIGGER:-P1D'));
  });
});

describe('utf8Length', () => {
  test('与 Buffer 的字节数一致（多字节交叉验证）', () => {
    for (const text of ['NVDA', '英伟达', '财报（美股）', 'a亿🙂b', '']) {
      assert.equal(utf8Length(text), Buffer.byteLength(text, 'utf8'), text);
    }
  });

  test('纯 JS 实现，不依赖 Node 的 Buffer', () => {
    // Worker 环境没有 Buffer，这里断言函数体里不出现它
    assert.ok(!utf8Length.toString().includes('Buffer'));
  });
});

describe('selectEvents', () => {
  const events = [
    createEarningsEvent(rawEvent),
    createEarningsEvent({ ...rawEvent, ticker: 'AAPL', reportDate: '2026-01-29' }),
  ];

  test('按代码筛选', () => {
    assert.deepEqual(selectEvents(events, ['NVDA']).map((e) => e.ticker), ['NVDA']);
  });

  test('大小写与空格无关', () => {
    assert.equal(selectEvents(events, [' nvda ']).length, 1);
  });

  test('null 表示全都要', () => {
    assert.equal(selectEvents(events, null).length, 2);
  });

  test('空数组表示什么都不要', () => {
    assert.equal(selectEvents(events, []).length, 0);
  });

  test('未知代码被忽略', () => {
    assert.equal(selectEvents(events, ['ZZZZ']).length, 0);
  });
});

describe('订阅场景的日历选项', () => {
  const events = [
    createEarningsEvent(rawEvent),
    createEarningsEvent({ ...rawEvent, ticker: 'AAPL', reportDate: '2026-01-29' }),
  ];

  test('tickers 选项只输出被选中的股票', () => {
    const ics = buildCalendar(events, { tickers: ['AAPL'] }, now);
    assert.ok(ics.includes('AAPL'));
    assert.ok(!ics.includes('NVDA'));
  });

  test('关掉提醒时不生成任何 VALARM，但事件仍在', () => {
    const ics = buildCalendar(events, { alarmMinutesBefore: [] }, now);
    assert.ok(!ics.includes('BEGIN:VALARM'));
    assert.equal(ics.split('BEGIN:VEVENT').length - 1, 2);
  });

  test('空股票列表产出没有事件的合法日历', () => {
    const ics = buildCalendar(events, { tickers: [] }, now);
    assert.ok(ics.startsWith('BEGIN:VCALENDAR'));
    assert.ok(!ics.includes('BEGIN:VEVENT'));
  });
});
