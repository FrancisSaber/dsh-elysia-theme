#!/usr/bin/env node
/**
 * 把百度百科词条抓下来、转成世界书 JSON。
 *
 *   node tools/build-worldbook.mjs                     # 抓线上、写到 ~/.dsh/cyrene-worldbook.json
 *   node tools/build-worldbook.mjs --pages "爱莉希雅,逐火十三英桀"  # 换一组词条
 *   node tools/build-worldbook.mjs --out ./wb.json     # 换个落盘位置
 *
 * 只依赖 Node 自带能力（fetch / fs），不发 npm 依赖。
 * 数据源：百度百科移动版词条（爱莉希雅 / 逐火十三英桀 / 往世乐土）。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { buildEntriesFromBaike, fetchBaikeLemma, packWorldbook, summarizeEntries } from '../lib/worldbook.js';

const DEFAULT_PAGES = ['爱莉希雅', '逐火十三英桀', '往世乐土'];

function argOf(name, fallback) {
  const argv = process.argv.slice(2);
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < argv.length) return argv[index + 1];
  const inline = argv.find((item) => item.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  return fallback;
}

const pagesArg = argOf('pages', '');
const pages = pagesArg === ''
  ? DEFAULT_PAGES
  : pagesArg.split(',').map((item) => item.trim()).filter(Boolean);
const out = resolve(argOf('out', join(homedir(), '.dsh', 'cyrene-worldbook.json')));

if (pages.length === 0) throw new Error('--pages 为空');

const fetched = [];
for (const title of pages) {
  process.stdout.write(`抓取 ${title} …\n`);
  const page = await fetchBaikeLemma(title);
  process.stdout.write(`  ${page.sections.length} 个章节${page.members.length > 0 ? `，成员 ${page.members.length} 位` : ''}\n`);
  fetched.push(page);
  // 连续请求之间歇一下，别把百度百科的限流惹出来。
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
}

const entries = buildEntriesFromBaike(fetched);
if (entries.length === 0) throw new Error('一条条目都没切出来，先看看页面结构');

const document = packWorldbook(entries, {
  source: fetched.map((page) => page.url).join(' '),
});

await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(document, null, 2) + '\n', 'utf8');

const stats = summarizeEntries(document.entries);
const bytes = Buffer.byteLength(JSON.stringify(document));
process.stdout.write(
  [
    `写出 ${out}`,
    `条目 ${stats.count} 条 / ${Math.round(bytes / 1024)} KB`,
    `分类 ${stats.categories.map((c) => `${c.label} ${c.total}`).join('、')}`,
    `角色 ${stats.characters.map((row) => `${row.name}(${row.total})`).join('、')}`,
    '',
  ].join('\n'),
);
