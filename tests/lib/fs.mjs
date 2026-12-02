import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** 仓库根目录的绝对路径 */
export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

/** 读取仓库内的文本文件，不存在时抛出带路径的清晰错误 */
export function readRepoFile(relativePath) {
  const absolute = path.join(repoRoot, relativePath);
  try {
    return readFileSync(absolute, 'utf8');
  } catch {
    throw new Error(`读取失败：${relativePath} 不存在（预期路径 ${absolute}）`);
  }
}

/** 读取并解析仓库内的 JSON 文件 */
export function readRepoJson(relativePath) {
  try {
    return JSON.parse(readRepoFile(relativePath));
  } catch (error) {
    throw new Error(`${relativePath} 不是合法 JSON：${error.message}`);
  }
}
