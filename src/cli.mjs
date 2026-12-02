#!/usr/bin/env node
/**
 * 命令行入口：把采集到的财报数据导出为 .ics 日历文件。
 *
 * 用法：
 *   node src/cli.mjs --input data/events.json --output dist/earnings.ics
 *   npm run ics -- --input data/events.json
 *
 * 设计取舍：单条记录出错不中断整体导出，只收集警告并跳过。
 * 抓取来的数据难免有脏行，宁可少一条也不能整个日历生成失败。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildCalendar, DEFAULT_OPTIONS } from './ics.mjs';
import { createEarningsEvent } from './model.mjs';

const USAGE = `用法：node src/cli.mjs [选项]

选项：
  --input <path>          输入 JSON（默认 data/events.json）
  --output <path>         输出 .ics（默认 dist/earnings.ics）
  --name <text>           日历显示名
  --refresh-hours <n>     客户端刷新间隔（小时，默认 12）
  --help                  显示本帮助`;

export function parseArgs(argv) {
  const options = {
    input: 'data/events.json',
    output: 'dist/earnings.ics',
    name: DEFAULT_OPTIONS.calendarName,
    refreshHours: DEFAULT_OPTIONS.refreshHours,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${flag} 缺少取值`);
      }
      i += 1;
      return value;
    };

    switch (flag) {
      case '--input':
        options.input = next();
        break;
      case '--output':
        options.output = next();
        break;
      case '--name':
        options.name = next();
        break;
      case '--refresh-hours': {
        const hours = Number(next());
        if (!Number.isFinite(hours) || hours <= 0) {
          throw new Error('--refresh-hours 必须是正数');
        }
        options.refreshHours = hours;
        break;
      }
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`未知参数：${flag}`);
    }
  }

  return options;
}

/** 容忍两种输入形态：裸数组，或 { events: [...] } */
export function extractRecords(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.events)) return payload.events;
  throw new Error('输入 JSON 必须是事件数组，或形如 { "events": [...] }');
}

/**
 * 归一化全部记录，返回成功的事件与逐条失败原因。
 */
export function normalizeRecords(records) {
  const events = [];
  const warnings = [];

  records.forEach((record, index) => {
    try {
      events.push(createEarningsEvent(record));
    } catch (error) {
      const label = record?.ticker ?? `第 ${index + 1} 条`;
      warnings.push(`${label}：${error.message}`);
    }
  });

  return { events, warnings };
}

export async function run(argv, { log = console.log, warn = console.warn } = {}) {
  const options = parseArgs(argv);

  if (options.help) {
    log(USAGE);
    return 0;
  }

  const inputPath = path.resolve(options.input);
  let payload;
  try {
    payload = JSON.parse(await readFile(inputPath, 'utf8'));
  } catch (error) {
    warn(`读取输入失败（${inputPath}）：${error.message}`);
    return 1;
  }

  const { events, warnings } = normalizeRecords(extractRecords(payload));
  for (const message of warnings) warn(`跳过：${message}`);

  if (events.length === 0) {
    warn('没有任何可用事件，未生成日历');
    return 1;
  }

  const ics = buildCalendar(events, {
    calendarName: options.name,
    refreshHours: options.refreshHours,
  });

  const outputPath = path.resolve(options.output);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, ics, 'utf8');

  const dates = events.map((event) => event.reportDate).sort();
  log(`已生成 ${events.length} 条事件 → ${outputPath}`);
  log(`日期范围：${dates[0]} ~ ${dates[dates.length - 1]}`);
  if (warnings.length > 0) log(`跳过 ${warnings.length} 条无效记录`);
  return 0;
}

const isDirectRun =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;

if (isDirectRun) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
