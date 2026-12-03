/**
 * 世界书的「原料加工厂」：把百度百科词条的正文切成可检索的条目。
 *
 * 这个模块只做纯数据转换，不碰文件系统、不碰 Cordis 上下文——
 * 所以既能被宿主半 `lib/index.js` 当成工具调用，也能被命令行脚本单独跑。
 */

export const SCHEMA_VERSION = 1;
export const ENTRY_MAX = 1500;
export const ENTRY_MIN = 30;
export const NAME_MAX = 80;
export const CONTENT_MAX = 6000;
export const KEY_MAX = 12;
export const KEY_LEN = 24;

/** 官方正文里混着 `\\n` 这种双重转义，先还原成真换行。 */
function unescapeText(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"');
}

const ENTITIES = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
};

/** 富文本 → 纯文本：保留段落结构，别把整段粘成一行。 */
export function stripHtml(input) {
  let text = unescapeText(input);
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n\n');
  text = text.replace(/<li[^>]*>/gi, '- ');
  text = text.replace(/<[^>]+>/g, '');
  text = text.replace(/&[a-z#0-9]+;/gi, (token) => ENTITIES[token.toLowerCase()] ?? token);
  text = text.replace(/\r/g, '');
  text = text.replace(/[ \t\u00a0]+/g, ' ');
  text = text.replace(/ *\n */g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

/** 章节结构是 `{components:[{data:"<json 字符串>"}]}`，要再解析一层。 */
function sheet(section) {
  const raw = section && Array.isArray(section.components) ? section.components[0] : null;
  const data = raw && raw.data;
  if (data && typeof data === 'object') return data;
  if (typeof data !== 'string') return null;
  try {
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 按段落边界切块，单块不超过 max；实在没有段落边界就硬切。 */
export function chunkText(text, max = ENTRY_MAX) {
  const source = String(text || '').trim();
  if (source === '') return [];
  if (source.length <= max) return [source];
  const blocks = source.split(/\n{2,}/);
  const out = [];
  let buffer = '';
  const flush = () => {
    const piece = buffer.trim();
    if (piece !== '') out.push(piece);
    buffer = '';
  };
  for (const block of blocks) {
    if (block.length > max) {
      flush();
      for (let index = 0; index < block.length; index += max) out.push(block.slice(index, index + max));
      continue;
    }
    if (buffer === '') buffer = block;
    else if (buffer.length + block.length + 2 <= max) buffer += '\n\n' + block;
    else {
      flush();
      buffer = block;
    }
  }
  flush();
  return out;
}

function cleanName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

function cleanKeys(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const key = String(item || '').replace(/\s+/g, ' ').trim().slice(0, KEY_LEN);
    if (key === '') continue;
    const folded = key.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    out.push(key);
    if (out.length >= KEY_MAX) break;
  }
  return out;
}

function entry({ id, character, category, name, keys, content }) {
  const body = String(content || '').trim().slice(0, CONTENT_MAX);
  if (body.length < ENTRY_MIN) return null;
  return {
    id: String(id).slice(0, 64),
    character: cleanName(character),
    category,
    name: cleanName(name),
    keys: cleanKeys([character, ...keys]),
    content: body,
  };
}

/**
 * 百度百科（移动版）词条 → 世界书条目
 *
 * 移动版词条是 Next.js 服务端渲染，正文在 __NEXT_DATA__ 里：
 * pageProps.pageData.structuredContent 是一组「header 标题块 + paragraph 段落块
 * + module 表格块」的平铺序列。这里只取正文；抓词条时用移动端 UA 才拿得到。
 */

/** 抓词条时用的 UA：百度百科只把移动版页面发给移动浏览器。 */
export const BAIKE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/** 段落块里的文字（跳过参考文献角标）。 */
function paragraphText(block) {
  const items = Array.isArray(block?.content) ? block.content : []
  let text = ''
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    if ((item.tag === 'text' || item.tag === 'innerlink') && typeof item.text === 'string') {
      text += item.text
    }
  }
  return text.trim()
}

/** 单元格里的文字（cell.content 是一组段落块）。 */
function cellText(cell) {
  let text = ''
  const blocks = Array.isArray(cell?.content) ? cell.content : []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (Array.isArray(block.content)) {
      for (const run of block.content) {
        if (run && (run.tag === 'text' || run.tag === 'innerlink') && typeof run.text === 'string') text += run.text
      }
    } else if (typeof block.text === 'string') {
      text += block.text
    }
  }
  return text.trim()
}

/** 表格块 → { lines: ['甲 | 乙', …], rows: [[甲, 乙], …] }；不是表格就返回 null。 */
function tableBlock(block) {
  const rows = Array.isArray(block?.content?.rows) ? block.content.rows : null
  if (rows === null) return null
  const lines = []
  const rowTexts = []
  for (const row of rows) {
    const cells = Array.isArray(row?.cells) ? row.cells : []
    const texts = []
    for (const cell of cells) {
      const text = cellText(cell)
      if (text !== '') texts.push(text)
    }
    if (texts.length > 0) {
      lines.push(texts.join(' | '))
      rowTexts.push(texts)
    }
  }
  return lines.length > 0 ? { lines, rows: rowTexts } : null
}

/**
 * 从 pageData 里切出章节：遇到 header 块就开新章节，段落与表格按顺序收进去。
 * 「成员同伴」这种表格会顺带把每行的「名字」列抽出来，给触发词用。
 */
export function extractBaikeSections(pageData) {
  const groups = Array.isArray(pageData?.structuredContent) ? pageData.structuredContent : []
  const blocks = []
  for (const group of groups) if (Array.isArray(group)) blocks.push(...group)
  const sections = []
  const members = []
  let current = null
  const finish = () => {
    if (current === null) return
    if (current.paragraphs.length > 0 || current.tableLines.length > 0) sections.push(current)
    current = null
  }
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.tag === 'header') {
      finish()
      current = { title: cleanName(block.title), paragraphs: [], tableLines: [] }
      continue
    }
    if (current === null) current = { title: '词条简介', paragraphs: [], tableLines: [] }
    if (block.tag === 'paragraph') {
      const text = paragraphText(block)
      if (text !== '') current.paragraphs.push(text)
    } else if (block.tag === 'module') {
      const table = tableBlock(block)
      if (table !== null) {
        current.tableLines.push(...table.lines)
        if (/成员/.test(current.title)) {
          for (const row of table.rows) {
            const name = row[2]
            if (name !== undefined && name !== '' && name !== '名字' && !members.includes(name)) members.push(name)
          }
        }
      }
    }
  }
  finish()
  return { sections, members }
}

/** 抓一个百度百科词条，返回 { title, url, sections, members }。 */
export async function fetchBaikeLemma(title) {
  if (typeof fetch !== 'function') throw new Error('这个 Node 运行时没有内置 fetch')
  const url = 'https://wapbaike.baidu.com/item/' + encodeURIComponent(String(title || '').trim())
  const response = await fetch(url, { headers: { 'user-agent': BAIKE_UA, accept: 'text/html' }, redirect: 'follow' })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`)
  const html = await response.text()
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  if (!match) throw new Error('页面里没有 __NEXT_DATA__，可能被安全验证拦了')
  const data = JSON.parse(match[1])
  const pageData = data?.props?.pageProps?.pageData
  if (!pageData || !Array.isArray(pageData.structuredContent)) throw new Error('页面数据里没有 structuredContent')
  const extracted = extractBaikeSections(pageData)
  return {
    title: cleanName(pageData.lemmaTitle) || cleanName(title),
    url: String(response.url || url),
    sections: extracted.sections,
    members: extracted.members,
  }
}

/** 章节标题 → 四个分类（档案 / 故事 / 关系 / 解析）。 */
function categoryOfSection(title) {
  const text = String(title || '')
  if (/关系|同伴|朋友|家人|战友|人际/.test(text)) return 'relation'
  if (/经历|故事|过去|童年|身世|旅途|历程|历史|事件|律者|终焉/.test(text)) return 'story'
  if (/能力|形象|相貌|衣着|性格|设定|解析|评价|台词|歌曲|音乐|周边|作品|玩法|刻印|歧路|追忆|花絮|联动|融合|神之键/.test(text)) return 'analysis'
  if (/背景|简介|档案|信息|身份|创作|名称|介绍/.test(text)) return 'archive'
  return 'story'
}

/** 把若干词条页面切成世界书条目（形状与 sanitizeEntries 对齐）。 */
export function buildEntriesFromBaike(pages) {
  const out = []
  const list = Array.isArray(pages) ? pages : []
  list.forEach((page, pageIndex) => {
    const title = cleanName(page?.title)
    const members = Array.isArray(page?.members) ? page.members.slice(0, 10) : []
    const sections = Array.isArray(page?.sections) ? page.sections : []
    sections.forEach((section, sectionIndex) => {
      const sectionTitle = cleanName(section?.title) || `章节 ${sectionIndex + 1}`
      const parts = [
        ...(Array.isArray(section?.paragraphs) ? section.paragraphs : []),
        ...(Array.isArray(section?.tableLines) ? section.tableLines : []),
      ]
      const whole = parts.join('\n\n').trim()
      if (whole.length < ENTRY_MIN) return
      const category = categoryOfSection(sectionTitle)
      const chunks = chunkText(whole)
      chunks.forEach((content, chunkIndex) => {
        const built = entry({
          id: `baike-${pageIndex + 1}-${sectionIndex + 1}-${chunkIndex + 1}`,
          character: title,
          category,
          name: chunks.length === 1
            ? `${title} · ${sectionTitle}`
            : `${title} · ${sectionTitle}（${chunkIndex + 1}/${chunks.length}）`,
          keys: [title, sectionTitle, ...members],
          content,
        })
        if (built !== null) out.push(built)
      })
    })
  })
  return out
}

const CATEGORIES = new Set(['archive', 'story', 'relation', 'analysis']);

/** 从磁盘读回来的东西不可信：逐字段兜底，坏条目直接丢掉。 */
export function sanitizeEntries(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!/^[a-z0-9][a-z0-9-]{2,63}$/i.test(id) || seen.has(id)) continue;
    const content = String(item.content || '').trim().slice(0, CONTENT_MAX);
    if (content.length < ENTRY_MIN) continue;
    const category = String(item.category || '');
    seen.add(id);
    out.push({
      id,
      character: cleanName(item.character),
      category: CATEGORIES.has(category) ? category : 'analysis',
      name: cleanName(item.name) || id,
      keys: cleanKeys(item.keys),
      content,
    });
    if (out.length >= 4000) break;
  }
  return out;
}

/** 包成可以直接落盘的一份文档。 */
export function packWorldbook(entries, meta = {}) {
  return {
    schema: SCHEMA_VERSION,
    source: String(meta.source || ''),
    sourceVersion: String(meta.sourceVersion || ''),
    fetchedAt: String(meta.fetchedAt || new Date().toISOString()),
    entries: sanitizeEntries(entries),
  };
}

/** 把一句查询切成立体词：「阿格莱雅 关系」「白厄、童年」「三月七」都当多词处理。 */
function splitTerms(query) {
  const raw = String(query || '')
    .toLowerCase()
    .split(/[\s,，、;；/|·・。.!！?？:："'“”‘’（）()【】\[\]]+/)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2 || /[\u4e00-\u9fa5a-z0-9]/i.test(term));
  const unique = [];
  for (const term of raw) if (!unique.includes(term)) unique.push(term);
  return unique;
}

/** 查询里带了「关系 / 故事 / 解析 / 档案」这种词时，优先那一类。 */
const CATEGORY_HINTS = [
  { key: 'relation', words: ['关系', '彼此', '羁绊', '朋友', '同伴', '相处'] },
  { key: 'story', words: ['故事', '经历', '过去', '童年', '童年时', '身世', '背景'] },
  { key: 'analysis', words: ['解析', '分析', '设定', '意象', '解读', '评价', '性格'] },
  { key: 'archive', words: ['档案', '资料', '信息', '属性', '命途', '城邦', '阵营'] },
];

function categoryHint(query) {
  const text = String(query || '');
  for (const rule of CATEGORY_HINTS) {
    if (rule.words.some((word) => text.includes(word))) return rule.key;
  }
  return '';
}

/** 没点名要哪一类时，档案（它是总览）优先，其次故事。 */
const DEFAULT_BONUS = { archive: 6, story: 3, relation: 1, analysis: 0 };

/**
 * 命中得分：先按「触发词命中几个查询词」排，再看是否正好是那个词、
 * 以及查询里有没有点名要哪一类；一个都没命中触发词时，退回正文里找
 * ——地名、专有名词（如「哀丽秘榭」）不一定被写进 keys。
 */
export function matchEntries(entries, query, limit = 6) {
  const list = Array.isArray(entries) ? entries : [];
  const terms = splitTerms(query);
  if (terms.length === 0) return [];
  const hint = categoryHint(query);

  const scored = [];
  for (const item of list) {
    const matched = [];
    let termHits = 0;
    let weight = 0;
    for (const term of terms) {
      let hitKey = '';
      for (const key of item.keys) {
        const folded = key.toLowerCase();
        if (folded === '' || !(folded.includes(term) || term.includes(folded))) continue;
        hitKey = key;
        if (folded === term) weight += 8;
        break;
      }
      if (hitKey === '') continue;
      termHits += 1;
      matched.push(hitKey);
    }
    if (termHits === 0) continue;
    const nameHit = terms.some((term) => item.name.toLowerCase().includes(term) || String(item.character).toLowerCase().includes(term));
    scored.push({
      item,
      score: termHits * 20 + weight + (nameHit ? 3 : 0) + (DEFAULT_BONUS[item.category] || 0) + (hint !== '' && item.category === hint ? 14 : 0),
      hits: matched,
    });
  }

  // 触发词一个都没中：退回正文子串检索（只在前一种完全没结果时发生）。
  if (scored.length === 0) {
    for (const item of list) {
      const content = item.content.toLowerCase();
      const found = [];
      let weight = 0;
      for (const term of terms) {
        let count = 0;
        let from = content.indexOf(term);
        while (from !== -1 && count < 3) {
          count += 1;
          from = content.indexOf(term, from + term.length);
        }
        if (count === 0) continue;
        found.push(term);
        weight += count;
      }
      if (found.length === 0) continue;
      scored.push({
        item,
        score: found.length * 10 + Math.min(weight, 6) + (DEFAULT_BONUS[item.category] || 0) + (hint !== '' && item.category === hint ? 14 : 0),
        hits: found,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.content.length - b.item.content.length);
  return scored.slice(0, Math.max(1, Math.min(20, Number(limit) || 6))).map((row) => ({
    ...row.item,
    matched: row.hits,
    score: row.score,
  }));
}

/** 分类的展示名：面板与卡片上写中文，state 里仍用英文键。 */
export const CATEGORY_LABELS = { archive: '档案', story: '故事', relation: '关系', analysis: '解析' };

/** 面板要的一份轻量索引：不背正文。 */
export function summarizeEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const characters = new Map();
  const categories = { archive: 0, story: 0, relation: 0, analysis: 0 };
  for (const item of list) {
    categories[item.category] = (categories[item.category] || 0) + 1;
    const name = item.character || '（未标注）';
    const row = characters.get(name) || { name, total: 0, archive: 0, story: 0, relation: 0, analysis: 0 };
    row.total += 1;
    row[item.category] = (row[item.category] || 0) + 1;
    characters.set(name, row);
  }
  return {
    count: list.length,
    characters: [...characters.values()].sort((a, b) => b.total - a.total),
    categories: Object.entries(categories)
      .filter(([, total]) => total > 0)
      .map(([key, total]) => ({ key, label: CATEGORY_LABELS[key] ?? key, total })),
  };
}
