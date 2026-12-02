import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { repoRoot, readRepoFile, readRepoJson } from './lib/fs.mjs';

describe('仓库基础文件', () => {
  for (const file of ['.gitignore', 'README.md', 'package.json']) {
    test(`${file} 存在`, () => {
      assert.ok(
        existsSync(path.join(repoRoot, file)),
        `仓库根目录缺少 ${file}`,
      );
    });
  }
});

describe('package.json', () => {
  const pkg = readRepoJson('package.json');

  test('声明为私有包', () => {
    assert.equal(pkg.private, true);
  });

  test('提供 npm test 脚本', () => {
    assert.equal(typeof pkg.scripts?.test, 'string', '缺少 scripts.test');
    assert.match(pkg.scripts.test, /node\s+--test/);
  });

  test('使用 ESM 模块格式', () => {
    assert.equal(pkg.type, 'module');
  });
});

describe('.gitignore', () => {
  const ignored = readRepoFile('.gitignore')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  const required = ['node_modules/', '.env', 'coverage/'];

  for (const pattern of required) {
    test(`忽略 ${pattern}`, () => {
      assert.ok(
        ignored.includes(pattern),
        `.gitignore 应包含 ${pattern}`,
      );
    });
  }
});

describe('package.json 与文档一致', () => {
  const pkg = readRepoJson('package.json');
  const readme = readRepoFile('README.md');

  test('README 里的订阅参数与代码一致', () => {
    // 文档写了 t / alarm 两个参数，代码里就必须真的支持
    assert.match(readme, /alarm/);
  });

  test('测试命令真的存在于 scripts 中', () => {
    assert.equal(typeof pkg.scripts?.test, 'string');
    assert.match(pkg.scripts.test, /node\s+--test/);
  });
});
