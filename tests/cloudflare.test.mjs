import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { embedSnapshot, REPO_ROOT } from '../scripts/embed-snapshot.mjs';
import { onRequest } from '../functions/_middleware.js';

const context = (url, method = 'GET') => ({
  request: new Request(url, { method }),
  next: async () => new Response('static-asset', { status: 200 }),
});

describe('embedSnapshot', () => {
  test('把快照写成 ES 模块', async () => {
    const target = path.join(REPO_ROOT, 'functions', '.tmp-snapshot-test.mjs');
    const { count } = await embedSnapshot({ output: target });
    assert.ok(count >= 0);

    const content = await readFile(target, 'utf8');
    assert.ok(content.startsWith('// 本文件由 scripts/embed-snapshot.mjs 生成'));
    assert.ok(content.includes('export const snapshot ='));
    assert.ok(content.includes('export default snapshot;'));

    const module = await import(`file://${target.replace(/\\/g, '/')}?t=${Date.now()}`);
    assert.equal(Array.isArray(module.snapshot.events), true);

    const { rm } = await import('node:fs/promises');
    await rm(target, { force: true });
  });

  test('输入文件不存在时给出可读错误', async () => {
    await assert.rejects(
      () => embedSnapshot({ input: path.join(REPO_ROOT, 'nope.json') }),
      /读取快照失败/,
    );
  });
});

describe('Cloudflare 入口（_middleware）', () => {
  test('/c.ics 返回日历', async () => {
    const response = await onRequest(context('https://x.pages.dev/c.ics?t=NVDA&alarm=0'));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/calendar/);
    const body = await response.text();
    assert.ok(body.startsWith('BEGIN:VCALENDAR'));
  });

  test('/api/events 返回内联的快照', async () => {
    const response = await onRequest(context('https://x.pages.dev/api/events'));
    const payload = await response.json();
    assert.ok(Array.isArray(payload.events));
  });

  test('其他路径交给静态资源', async () => {
    const response = await onRequest(context('https://x.pages.dev/index.html'));
    assert.equal(await response.text(), 'static-asset');
  });

  test('根路径不被拦截', async () => {
    const response = await onRequest(context('https://x.pages.dev/'));
    assert.equal(await response.text(), 'static-asset');
  });
});

describe('内联股票池', () => {
  test('生成物同时包含 universe 与 events', async () => {
    const { writeFile, rm } = await import('node:fs/promises');
    const universeFile = path.join(REPO_ROOT, 'functions', '.tmp-universe-test.json');
    await writeFile(
      universeFile,
      JSON.stringify({ universe: [{ ticker: 'NVDA', nameEn: 'NVIDIA', sector: 'IT' }] }),
      'utf8',
    );

    const target = path.join(REPO_ROOT, 'functions', '.tmp-snapshot2.mjs');
    const { universe } = await embedSnapshot({ universePath: universeFile, output: target });
    assert.equal(universe, 1);

    const module = await import(`file://${target.replace(/\\/g, '/')}?t=${Date.now()}`);
    assert.equal(module.snapshot.universe.length, 1);
    assert.ok(Array.isArray(module.snapshot.events));

    await rm(universeFile, { force: true });
    await rm(target, { force: true });
  });

  test('股票池文件缺失时退化为空数组', async () => {
    const target = path.join(REPO_ROOT, 'functions', '.tmp-snapshot3.mjs');
    const { universe } = await embedSnapshot({
      universePath: path.join(REPO_ROOT, 'nope-universe.json'),
      output: target,
    });
    assert.equal(universe, 0);
    const { rm } = await import('node:fs/promises');
    await rm(target, { force: true });
  });
});

describe('/api/state', () => {
  test('返回股票池与事件', async () => {
    const response = await onRequest(context('https://x.pages.dev/api/state'));
    const payload = await response.json();
    assert.ok(Array.isArray(payload.universe));
    assert.ok(Array.isArray(payload.events));
  });
});
