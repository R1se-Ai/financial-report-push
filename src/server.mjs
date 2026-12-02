/**
 * 本地开发服务器。
 *
 * 作用是把 src/app.mjs 的路由接到 Node 的 http 上，并把 site/ 作为静态目录。
 * 绑定 0.0.0.0 是为了让同一 Wi-Fi 下的 iPhone 能直接订阅（真机验证用）；
 * 只在局域网内使用，不要暴露到公网。
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRequest } from './app.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');
const SITE_DIR = path.join(REPO_ROOT, 'site');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

/** 每次请求都重新读快照，改完 data/ 下的文件刷新页面即可生效 */
export async function loadSnapshot() {
  const readJson = async (file) => {
    try {
      return JSON.parse(await readFile(path.join(REPO_ROOT, 'data', file), 'utf8'));
    } catch {
      return null;
    }
  };

  const eventsSource = await readJson('events.json');
  const universeSource = await readJson('universe.json');

  const universe = Array.isArray(universeSource)
    ? universeSource
    : (universeSource?.universe ?? []);

  return {
    generatedAt: eventsSource?.generatedAt ?? null,
    universe,
    events: Array.isArray(eventsSource?.events) ? eventsSource.events : [],
  };
}

const DYNAMIC_PATHS = new Set(['/calendar.ics', '/c.ics', '/api/events', '/api/state']);

async function serveStatic(pathname, response) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');

  // 防目录穿越：解析后必须仍在 site/ 里
  const resolved = path.resolve(SITE_DIR, relative);
  if (!resolved.startsWith(SITE_DIR)) {
    response.writeHead(403).end('forbidden');
    return;
  }

  try {
    const body = await readFile(resolved);
    response.writeHead(200, {
      'content-type': MIME[path.extname(resolved)] ?? 'application/octet-stream',
    });
    response.end(body);
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('404');
  }
}

/** 建一个未监听的 server 实例，便于测试里指定端口 0 */
export function createAppServer() {
  return createServer(async (request, response) => {
    try {
      const host = request.headers.host ?? 'localhost';
      const url = new URL(request.url ?? '/', `http://${host}`);

      if (DYNAMIC_PATHS.has(url.pathname)) {
        const snapshot = await loadSnapshot();
        const result = await handleRequest(
          new Request(url, { method: request.method, headers: request.headers }),
          { snapshot },
        );
        response.writeHead(result.status, Object.fromEntries(result.headers));
        response.end(await result.text());
        return;
      }

      await serveStatic(url.pathname, response);
    } catch (error) {
      response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`500 ${error.message}`);
    }
  });
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const port = Number(process.env.PORT ?? 8787);
  createAppServer().listen(port, '0.0.0.0', () => {
    console.log(`本地预览：http://localhost:${port}`);
    console.log(`订阅地址：http://localhost:${port}/c.ics?t=NVDA,AAPL&alarm=1`);
    console.log('同 Wi-Fi 的手机可用本机内网 IP 替换 localhost 后订阅');
  });
}
