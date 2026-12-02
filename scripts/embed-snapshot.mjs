/**
 * 把 data/events.json 内联成 ES 模块，供 Cloudflare Pages Functions 使用。
 *
 * 为什么需要这一步：Functions 运行在 V8 里，没有 fs，也不能在运行时读仓库文件。
 * 而直接 `import './events.json'` 在 Node 与 esbuild 之间的导入断言语法不一致，
 * 容易在本地能跑、部署就炸。生成一个纯 JS 模块最稳。
 *
 * 生成物 functions/_snapshot.generated.mjs 会被提交，这样本地测试与部署都不依赖
 * 「先跑构建」的顺序。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');
export const DEFAULT_INPUT = path.join(REPO_ROOT, 'data', 'events.json');
export const DEFAULT_UNIVERSE = path.join(REPO_ROOT, 'data', 'universe.json');
export const DEFAULT_OUTPUT = path.join(REPO_ROOT, 'functions', '_snapshot.generated.mjs');

const HEADER = `// 本文件由 scripts/embed-snapshot.mjs 生成，请勿手改。
// 修改数据请改 data/events.json 后执行：npm run build:snapshot
`;

/** 生成快照模块，返回事件数、股票池数量与输出路径 */
export async function embedSnapshot({
  input = DEFAULT_INPUT,
  universePath = DEFAULT_UNIVERSE,
  output = DEFAULT_OUTPUT,
} = {}) {
  let eventsSource;
  try {
    eventsSource = JSON.parse(await readFile(input, 'utf8'));
  } catch (error) {
    throw new Error(`读取快照失败（${input}）：${error.message}`);
  }

  let universe = [];
  try {
    const parsed = JSON.parse(await readFile(universePath, 'utf8'));
    universe = Array.isArray(parsed) ? parsed : (parsed.universe ?? []);
  } catch {
    // 股票池缺失时看板退化为「只显示已抓到日期的股票」，不算致命错误
    universe = [];
  }

  const events = Array.isArray(eventsSource.events) ? eventsSource.events : [];
  const snapshot = {
    generatedAt: eventsSource.generatedAt ?? null,
    universe,
    events,
  };
  const body = `${HEADER}\nexport const snapshot = ${JSON.stringify(snapshot, null, 2)};\n\nexport default snapshot;\n`;

  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, body, 'utf8');

  return { count: events.length, universe: universe.length, output };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  embedSnapshot()
    .then(({ count, universe: universeCount, output }) => {
      console.log(`已内联 ${count} 条事件、${universeCount} 只股票池 → ${output}`);
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
