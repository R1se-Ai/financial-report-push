import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../src/server.mjs';

let server;
let base;

before(async () => {
  server = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('本地服务器', () => {
  test('首页返回 HTML', async () => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    const html = await response.text();
    assert.ok(html.includes('财报日历'));
  });

  test('/api/events 返回仓库里的快照', async () => {
    const response = await fetch(`${base}/api/events`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.ok(Array.isArray(payload.events));
  });

  test('/c.ics 按参数生成日历', async () => {
    const response = await fetch(`${base}/c.ics?t=NVDA&alarm=0`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/calendar/);
    const ics = await response.text();
    assert.ok(ics.startsWith('BEGIN:VCALENDAR'));
    assert.ok(!ics.includes('BEGIN:VALARM'));
  });

  test('不存在的静态文件返回 404', async () => {
    const response = await fetch(`${base}/nope.html`);
    assert.equal(response.status, 404);
  });

  test('拒绝目录穿越', async () => {
    const response = await fetch(`${base}/../package.json`);
    assert.ok([403, 404].includes(response.status), `实际 ${response.status}`);
  });
});
