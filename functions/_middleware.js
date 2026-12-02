/**
 * Cloudflare Pages 的入口。
 *
 * 只做接线：把订阅相关路径交给 src/app.mjs（与本地 dev server 共用同一套逻辑），
 * 其余请求原样放行给静态资源。
 */

import { handleRequest } from '../src/app.mjs';
import { snapshot } from './_snapshot.generated.mjs';

const HANDLED_PATHS = new Set(['/c.ics', '/calendar.ics', '/api/events', '/api/state']);

export async function onRequest(context) {
  const { pathname } = new URL(context.request.url);
  if (HANDLED_PATHS.has(pathname)) {
    return handleRequest(context.request, { snapshot });
  }
  return context.next();
}
