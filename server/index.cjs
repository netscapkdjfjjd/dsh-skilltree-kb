#!/usr/bin/env node
'use strict';
/* SkillTree KB - zero-dependency MCP stdio server for DSH.
 * Built-in tree (kb.json) + cards (memory-cards.json), overlay user-nodes / user-cards,
 * runtime outcomes + trust overrides (outcomes.json). Hard byte budget, lint gate, trust-aware writes.
 */
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const PLUGIN_DATA = path.resolve(HERE, '..', 'data');
const DATA_DIR = process.env.KB_DATA_DIR ? path.resolve(process.env.KB_DATA_DIR) : PLUGIN_DATA;
const BUILTIN = path.join(DATA_DIR, 'kb.json');
const CARDSFILE = path.join(DATA_DIR, 'memory-cards.json');
const FACETSFILE = path.join(DATA_DIR, 'facets.json');
const USERCARDS = process.env.KB_USER_CARDS ? path.resolve(process.env.KB_USER_CARDS) : path.join(DATA_DIR, 'user-cards.json');
const USERFILE = process.env.KB_USER_FILE ? path.resolve(process.env.KB_USER_FILE) : path.join(DATA_DIR, 'user-nodes.json');
const OUTCOMEFILE = process.env.KB_OUTCOME_FILE ? path.resolve(process.env.KB_OUTCOME_FILE) : path.join(DATA_DIR, 'outcomes.json');
const USAGEFILE = process.env.KB_USAGE_FILE ? path.resolve(process.env.KB_USAGE_FILE) : path.join(DATA_DIR, 'usage.jsonl');
const SERVER_VERSION = '1.2.2';

// 写入系统提示的精简使用协议（DSH MCP 客户端会把它作为 literal 文本并入 system prompt）。
const INSTRUCTIONS = [
  'skilltree-kb 是本地经验知识库（节点树 + 经验卡），两种入口分工明确：',
  '1) 症状/报错/「为什么」→ kb_recall "<原话>"；找资料/定位 → kb_tree / kb_context（受 budget 字节上限约束）；需要全文才 kb_show；归属不明用 kb_facets。禁止整库读取 kb.json / memory-cards.json。',
  '2) 引用经验卡时必须核对 evidence 与 trust：trust=observed 的卡是未验证的，结论里要明说；validated/confirmed/reviewed 才可当经验引用。',
  '3) 写入只走 kb_add/kb_update/kb_learn/kb_outcome/kb_trust；先看目标文件内容，绝不对正式 user-*.json 做「测试性」写入（测试用临时 KB_USER_FILE）。',
  '   连续 2 次 harmful 反馈自动降一级 trust；数据文件损坏时服务拒绝启动和覆盖写入。',
  '4) kb_learn 的 evidence 必须带定位（路径/URL/日期/行号/实测输出），找不到可核验证据就不入库；trigger≥2 且不要泛词；新卡只能 trust=observed；id 重复会被拒绝。',
  '5) 改了节点后同步检查父节点 summary/content 是否还成立；改完先 kb_lint 确认通过。',
  '6) 规模数字以 kb_stats 为准，不要手写死；kb_reload 只重载数据不重载代码，改插件代码后需重载插件。'
].join('\n');

const VOCAB = {
  kinds: ['game_specific', 'engine_specific', 'mod_dev', 'reverse', 'art', 'tooling', 'design_platform', 'general'],
  scope: ['game_specific', 'engine_specific', 'mod_dev', 'reverse', 'art', 'tooling'],
  tier: ['L1', 'L2', 'L3'],
  trust: ['observed', 'validated', 'confirmed', 'reviewed']
};
const WRITABLE_NODE_FIELDS = ['title', 'summary', 'tags', 'content', 'refs', 'requires', 'kinds', 'primary'];

function readJson(p, fallback) {
  let text;
  try { text = fs.readFileSync(p, 'utf8'); }
  catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return fallback;
    throw new Error('知识库数据文件无法读取 ' + p + ': ' + e.message);
  }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch (e) { throw new Error('知识库数据文件损坏（JSON 解析失败） ' + p + ': ' + e.message); }
}
function assertWritableTarget(p) {
  let prior;
  try { prior = fs.readFileSync(p, 'utf8'); }
  catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return;
    throw new Error('无法检查待写入的知识库数据文件 ' + p + ': ' + e.message);
  }
  try { JSON.parse(prior.replace(/^\uFEFF/, '')); }
  catch (e) { throw new Error('拒绝覆盖已损坏的知识库数据文件 ' + p + '，请先备份并修复原文件: ' + e.message); }
}
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  assertWritableTarget(p);
  const tmp = p + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (ignored) {}
    throw e;
  }
}
function defaultUser() { return { version: 1, nodes: [], overrides: {}, removed: [] }; }
function defaultOutcomes() { return { version: 1, cards: {}, trust: {} }; }

/* 本地调用日志：每次 MCP 工具调用静默追加一行 JSONL，不回传给模型；任何写入失败都忽略，不影响工具结果。 */
const USAGE_ARG_MAX = 300;
function compactUsageArgs(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}
function usageArgSummary(tool, args) {
  const s = (v, n) => (v === undefined || v === null || v === '' ? undefined : String(v).slice(0, n || USAGE_ARG_MAX));
  switch (tool) {
    case 'kb_tree': return compactUsageArgs({ depth: args.depth, path: s(args.path, 200) });
    case 'kb_context': return compactUsageArgs({ query: s(args.query), limit: args.limit, budget: args.budget, kind: s(args.kind, 60) });
    case 'kb_query': return compactUsageArgs({ query: s(args.query), limit: args.limit, kind: s(args.kind, 60) });
    case 'kb_show': return compactUsageArgs({ id: s(args.id, 200) });
    case 'kb_add': return compactUsageArgs({ id: s(args.id, 200), replace: args.replace === true });
    case 'kb_update': return compactUsageArgs({ id: s(args.id, 200), fields: WRITABLE_NODE_FIELDS.filter(k => args[k] !== undefined) });
    case 'kb_remove': return compactUsageArgs({ id: s(args.id, 200) });
    case 'kb_recall': return compactUsageArgs({ query: s(args.query), scope: s(args.scope, 60), limit: args.limit });
    case 'kb_learn': return compactUsageArgs({ id: s(args.id, 200), title: s(args.title, 200), scope: s(args.scope, 60), tier: s(args.tier, 10) });
    case 'kb_outcome': return compactUsageArgs({ id: s(args.id, 200), helpful: args.helpful });
    case 'kb_trust': return compactUsageArgs({ id: s(args.id, 200), trust: s(args.trust, 30) });
    default: return {};
  }
}
function usageHits(tool, result) {
  const t = typeof result === 'string' ? result : '';
  if (tool === 'kb_recall') {
    const m = t.match(/共 (\d+) 张/);
    return m ? Number(m[1]) : (t.match(/^## /gm) || []).length;
  }
  if (tool === 'kb_context') return (t.match(/^### /gm) || []).length;
  if (tool === 'kb_query') return t === 'NO_MATCH' ? 0 : t.split('\n').filter(Boolean).length;
  if (tool === 'kb_show') return t.startsWith('NOT_FOUND') ? 0 : 1;
  return undefined;
}
function writeUsage(entry) {
  try {
    fs.mkdirSync(path.dirname(USAGEFILE), { recursive: true });
    fs.appendFileSync(USAGEFILE, JSON.stringify(entry) + '\n', 'utf8');
  } catch (e) { /* 日志失败必须静默：不改工具返回，也不让调用失败 */ }
}
function logUsage(tool, args, result, startedAt, err) {
  try {
    const name = String(tool || '');
    const a = (args && typeof args === 'object') ? args : {};
    const t = err ? '' : String(result == null ? '' : result);
    const entry = {
      at: new Date(startedAt).toISOString(), ts: startedAt, source: 'mcp', pid: process.pid,
      tool: name, ok: !err && !/^(ERROR|NOT_FOUND|UNKNOWN_TOOL)\b/.test(t),
      ms: Math.max(0, Date.now() - startedAt)
    };
    const summary = usageArgSummary(name, a);
    if (Object.keys(summary).length) entry.args = summary;
    const hits = err ? 0 : usageHits(name, t);
    if (hits !== undefined) entry.hits = hits;
    if (err) entry.error = String(err && err.message || err).slice(0, 300);
    writeUsage(entry);
  } catch (e) { /* 保持调用结果不变 */ }
}

let builtin = null, user = defaultUser(), index = new Map(), rootNode = null;
let cards = [], builtinCardCount = 0, userCards = { version: 1, cards: [] }, outcomes = defaultOutcomes();

function nodeFrom(o) {
  return {
    id: String(o.id || '').trim(), title: String(o.title || o.id || ''),
    summary: String(o.summary || ''), tags: Array.isArray(o.tags) ? o.tags.map(String) : [],
    content: String(o.content || ''), refs: Array.isArray(o.refs) ? o.refs.map(String) : [],
    requires: Array.isArray(o.requires) ? o.requires.map(String) : [],
    kinds: Array.isArray(o.kinds) ? o.kinds.map(String) : [],
    primary: String(o.primary || ''),
    custom: !!o.custom, children: []
  };
}

function load() {
  builtin = readJson(BUILTIN, null);
  if (!builtin || !builtin.root) {
    const alt = readJson(path.join(PLUGIN_DATA, 'kb.json'), null);
    if (alt && alt.root) builtin = alt;
  }
  if (!builtin || !builtin.root) throw new Error('kb.json not found in ' + DATA_DIR);
  user = Object.assign(defaultUser(), readJson(USERFILE, {}));
  if (!Array.isArray(user.nodes)) user.nodes = [];
  if (!user.overrides || typeof user.overrides !== 'object') user.overrides = {};
  if (!Array.isArray(user.removed)) user.removed = [];

  const removed = new Set(user.removed);
  const merged = new Map();
  function collect(n) {
    if (removed.has(n.id)) return; // cascade removal
    const ov = user.overrides[n.id] || {};
    const obj = nodeFrom(Object.assign({}, n, ov, { id: n.id, custom: !!n.custom, children: undefined }));
    merged.set(obj.id, obj);
    (n.children || []).forEach(collect);
  }
  collect(builtin.root);
  for (const cn of user.nodes) {
    const obj = nodeFrom(Object.assign({}, cn, { custom: true, children: undefined }));
    if (!removed.has(obj.id)) merged.set(obj.id, obj);
  }
  index = merged;
  for (const obj of merged.values()) obj.children = [];
  rootNode = merged.get('root');
  for (const obj of merged.values()) {
    if (obj.id === 'root') continue;
    const parts = obj.id.split('/');
    const parentId = parts.length > 1 ? parts.slice(0, -1).join('/') : 'root';
    const p = merged.get(parentId);
    if (p) p.children.push(obj);
    else if (rootNode) rootNode.children.push(obj);
  }
  if (!rootNode) throw new Error('root node missing');

  const baseCards = readJson(CARDSFILE, null) || readJson(path.join(PLUGIN_DATA, 'memory-cards.json'), { cards: [] });
  userCards = Object.assign({ version: 1, cards: [] }, readJson(USERCARDS, {}));
  if (!Array.isArray(userCards.cards)) userCards.cards = [];
  const baseCardList = Array.isArray(baseCards.cards) ? baseCards.cards : [];
  builtinCardCount = baseCardList.length;
  cards = baseCardList.concat(userCards.cards);

  outcomes = Object.assign(defaultOutcomes(), readJson(OUTCOMEFILE, {}));
  if (!outcomes.cards || typeof outcomes.cards !== 'object') outcomes.cards = {};
  if (!outcomes.trust || typeof outcomes.trust !== 'object') outcomes.trust = {};
}
function saveUser() { writeJson(USERFILE, user); load(); }

function trustOf(c) {
  const ov = outcomes.trust && outcomes.trust[c.id];
  if (ov && VOCAB.trust.includes(ov.trust)) return ov.trust;
  return c.trust;
}
function trustRank(t) { return Math.max(0, VOCAB.trust.indexOf(t)); }
function outcomeOf(c) {
  if (c && outcomes.cards && outcomes.cards[c.id]) return outcomes.cards[c.id];
  return c && c.outcome && typeof c.outcome === 'object' ? c.outcome : null;
}

/* ---------------- retrieval: CJK bigram + ASCII token scoring ---------------- */
const STOP_CN = new Set(['怎么', '什么', '这个', '那个', '可以', '如何', '一下', '请问', '帮我', '看看', '现在', '结果', '有没', '没有', '方法', '问题', '情况', '如果', '但是', '然后', '需要', '一个', '不是', '就是', '还是', '我的', '我们', '你们', '它们', '这里', '那里', '时候', '已经', '因为', '所以', '以及', '或者', '并且', '而且', '不过', '其实', '可能', '应该', '不能', '不会', '不要', '只有', '只要', '除了', '通过', '按照', '根据', '关于', '对于', '来说', '而言', '为什']);

function asciiTokens(raw) {
  const found = raw.match(/[A-Za-z0-9@_][A-Za-z0-9@_.\-+#/:]*[A-Za-z0-9]|[A-Za-z0-9]{2,}/g) || [];
  const out = [];
  for (const t0 of found) {
    const t = t0.toLowerCase();
    out.push(t);
    const camel = t0.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ');
    if (camel.length > 1) for (const p of camel) if (p.length >= 2) out.push(p.toLowerCase());
    if (t.includes('_')) for (const p of t.split('_')) if (p.length >= 2) out.push(p);
    if (t.includes('/')) for (const p of t.split('/')) if (p.length >= 2) out.push(p);
  }
  return out;
}
function tokenize(text) {
  const raw = String(text || '');
  const out = [], seen = new Set();
  const push = (t) => {
    t = String(t || '').toLowerCase();
    if (t.length < 2 || seen.has(t) || STOP_CN.has(t)) return;
    seen.add(t); out.push(t);
  };
  for (const t of asciiTokens(raw)) push(t);
  const runs = raw.toLowerCase().match(/[\u3400-\u9fff]+/g) || [];
  for (const run of runs) {
    if (run.length === 1) { push(run); continue; }
    for (let i = 0; i + 2 <= run.length; i++) push(run.slice(i, i + 2));
    if (run.length <= 8) push(run);
  }
  return out;
}
function weightOf(t) { return /^[a-z0-9@_.\-+#/]+$/.test(t) ? (t.length <= 2 ? 0.8 : 1.5) : 1.0; }
function countOcc(hay, needle) { let c = 0, i = 0; while ((i = hay.indexOf(needle, i)) >= 0) { c++; i += needle.length; } return c; }

function scoreNode(nd, terms) {
  const title = nd.title.toLowerCase(), summary = nd.summary.toLowerCase();
  const tags = nd.tags.map(t => t.toLowerCase());
  const content = nd.content.toLowerCase();
  const idLow = nd.id.toLowerCase();
  const parts = idLow.split('/');
  const leaf = parts[parts.length - 1];
  let sc = 0, hit = 0;
  for (const t of terms) {
    const w = weightOf(t);
    let s = 0;
    if (title.includes(t)) s += 8 * w;
    if (tags.some(g => g.includes(t))) s += 6 * w;
    if (leaf.includes(t)) s += 4 * w;
    if (summary.includes(t)) s += 3 * w;
    if (t.includes('/') && idLow.includes(t)) s += 14 * w;
    const cc = countOcc(content, t);
    if (cc) s += Math.min(cc, 3) * 1 * w;
    if (s > 0) { hit++; sc += s; }
  }
  if (!hit) return 0;
  sc += (hit / terms.length) * 12;
  return Math.round(sc * 100) / 100;
}
function ranks(query, kind) {
  const terms = tokenize(query);
  if (!terms.length) return [];
  const out = [];
  for (const nd of index.values()) {
    if (kind && !(nd.primary === kind || (nd.kinds || []).includes(kind))) continue;
    const sc = scoreNode(nd, terms);
    if (sc > 0) out.push({ sc, nd });
  }
  out.sort((a, b) => b.sc - a.sc || a.nd.id.length - b.nd.id.length);
  return out;
}
function scoreCard(c, terms, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  const trig = (c.trigger || []).map(t => String(t).toLowerCase());
  const title = String(c.title || '').toLowerCase();
  const symptom = String(c.symptom || '').toLowerCase();
  const cause = String(c.cause || '').toLowerCase();
  const fix = String(c.fix || '').toLowerCase();
  const inv = String(c.invalid_when || '').toLowerCase();
  const idLow = String(c.id || '').toLowerCase();
  let sc = 0, hit = 0;
  for (const t of trig) {
    if (t.length >= 2 && q.includes(t)) { sc += 16 * weightOf(t); hit++; }
  }
  for (const t of terms) {
    const w = weightOf(t);
    let s = 0;
    if (trig.some(x => x.includes(t))) s += 8 * w;
    if (title.includes(t)) s += 5 * w;
    if (symptom.includes(t)) s += 3 * w;
    if (cause.includes(t)) s += 1.5 * w;
    if (fix.includes(t)) s += 1.5 * w;
    if (inv.includes(t)) s += 0.5 * w;
    if (idLow.includes(t)) s += 1 * w;
    if (s > 0) { hit++; sc += s; }
  }
  if (!hit) return 0;
  sc += (hit / terms.length) * 10;
  return Math.round(sc * 100) / 100;
}

/* ---------------- byte-safe budget helpers ---------------- */
function byteLen(s) { return Buffer.byteLength(String(s), 'utf8'); }
function truncBytes(s, maxBytes) {
  s = String(s);
  maxBytes = Math.floor(maxBytes);
  if (maxBytes <= 0) return '';
  if (byteLen(s) <= maxBytes) return s;
  const ell = '\u2026';
  const ellB = byteLen(ell);
  if (maxBytes <= ellB + 1) return '';
  const limit = maxBytes - ellB;
  let out = '', used = 0;
  for (const ch of s) {
    const b = byteLen(ch);
    if (used + b > limit) break;
    out += ch; used += b;
  }
  return out + ell;
}

/* ---------------- renderers ---------------- */
function treeText(depth, startId) {
  let sub = rootNode;
  if (startId) { sub = index.get(startId); if (!sub) return 'NOT_FOUND ' + startId; }
  const lines = [];
  (function walk(n, d) {
    if (d > depth) return;
    lines.push('  '.repeat(d) + n.id + '  ' + n.title + (n.custom ? ' [自定义]' : ''));
    for (const c of n.children) walk(c, d + 1);
  })(sub, 0);
  return lines.join('\n');
}

function contextText(query, limit, budget, kind) {
  const hard = Math.max(1, Math.min(Math.floor(Number(budget) || 3072), 65536));
  const r = ranks(query, kind);
  if (!r.length) return truncBytes('# 知识库无命中\n> 换关键词，或 kb_tree 看分支；症状类问题用 kb_recall。\n', hard);
  const chosen = r.slice(0, Math.max(1, Math.min(Number(limit) || 3, 8)));
  let out = '', stopped = false;
  function add(seg) {
    if (stopped) return false;
    if (byteLen(out) + byteLen(seg) <= hard) { out += seg; return true; }
    const rem = hard - byteLen(out);
    if (rem > 12 || (out === '' && rem > 0)) out += truncBytes(seg, rem);
    stopped = true;
    return false;
  }
  add('# 命中上下文' + (kind ? ' [分面:' + kind + ']' : '') + '（预算 ' + hard + ' 字节）\n');
  add('\n');
  const reqs = new Set();
  for (const { sc, nd } of chosen) {
    if (stopped) break;
    const blk = '### ' + nd.id + ' | ' + nd.title + ' (score=' + sc + ')\n' + nd.content.trim() + '\n' +
      (nd.refs.length ? '参考: ' + nd.refs.join(', ') + '\n' : '') + '\n';
    const ok = add(blk);
    if (ok) {
      for (const req of nd.requires) { const p = index.get(req); if (p) reqs.add(req + '  ' + p.title); }
    } else break;
  }
  if (!stopped) {
    if (reqs.size) add('## 前置依赖（仅标题，未展开）\n' + Array.from(reqs).map(x => '- ' + x).join('\n') + '\n\n');
    add('> 展开: kb_show {id}；经验卡: kb_recall {query}\n');
  }
  return out;
}

function showText(id) {
  let nd = index.get(id);
  if (!nd) {
    const hit = Array.from(index.values()).find(x => x.title.includes(id));
    if (!hit) return 'NOT_FOUND ' + id;
    nd = hit;
  }
  let out = '=== ' + nd.id + ' | ' + nd.title + (nd.custom ? ' [自定义]' : '') + ' ===\n' +
    '摘要: ' + nd.summary + '\n标签: ' + nd.tags.join(', ') + '\n' +
    '类型: ' + (nd.primary || '-') + ' | kinds: ' + nd.kinds.join(', ') + '\n';
  if (nd.requires.length) out += '前置: ' + nd.requires.join(', ') + '\n';
  if (nd.refs.length) out += '参考: ' + nd.refs.join(', ') + '\n';
  out += '\n' + nd.content;
  if (nd.children.length) out += '\n\n子节点: ' + nd.children.map(c => c.id).join(', ');
  return out;
}

function facetsText() {
  const f = readJson(FACETSFILE, null) || readJson(path.join(PLUGIN_DATA, 'facets.json'), null);
  const names = (f && f.kinds && !Array.isArray(f.kinds)) ? f.kinds : {
    game_specific: '该游戏专属经验', engine_specific: '该引擎专属经验', mod_dev: 'Mod 开发经验', reverse: '逆向经验',
    art: '美术与提示词经验', tooling: '工具链与环境经验', design_platform: '玩法设计与平台经验', general: '通用总纲'
  };
  const by = {};
  for (const nd of index.values()) {
    for (const k of (nd.kinds && nd.kinds.length ? nd.kinds : [nd.primary || 'general'])) {
      (by[k] = by[k] || []).push(nd.id);
    }
  }
  const keys = Object.keys(names).concat(Object.keys(by).filter(k => !Object.prototype.hasOwnProperty.call(names, k)));
  const lines = ['# 经验分面索引（可按 kind 过滤检索）', ''];
  for (const k of keys) {
    lines.push('## ' + k + ' | ' + (names[k] || '') + '（' + (by[k] || []).length + ' 节点）');
    lines.push((by[k] || []).join('\n'));
    lines.push('');
  }
  return lines.join('\n');
}

function recallText(query, scope, limit) {
  const terms = tokenize(query);
  if (!terms.length) return '# 经验卡召回：无有效关键词';
  const scored = [];
  for (const c of cards) {
    if (scope && c.scope !== scope) continue;
    const sc = scoreCard(c, terms, query);
    if (sc > 0) scored.push({ sc, c });
  }
  scored.sort((a, b) => b.sc - a.sc || trustRank(trustOf(b.c)) - trustRank(trustOf(a.c)) || b.c.trigger.length - a.c.trigger.length);
  if (!scored.length) return '# 经验卡无命中（可先用 kb_facets 看可用分面，或 kb_tree / kb_context 找资料）';
  const chosen = scored.slice(0, Math.max(1, Math.min(Number(limit) || 3, 10)));
  let out = '# 经验卡召回 [范围:' + (scope || '全部') + '] 共 ' + chosen.length + ' 张\n';
  let anyWeak = false;
  for (const { sc, c } of chosen) {
    const tr = VOCAB.trust.includes(trustOf(c)) ? trustOf(c) : 'unknown';
    if (tr === 'observed' || tr === 'unknown') anyWeak = true;
    out += '\n## ' + c.id + ' | ' + c.title + '  (' + c.tier + '/' + c.scope + ', score=' + sc + ', trust=' + tr + ')\n' +
      '触发: ' + (c.trigger || []).join(' / ') + '\n' +
      '现象: ' + c.symptom + '\n' +
      '根因: ' + c.cause + '\n' +
      '方案: ' + c.fix + '\n' +
      '失效条件: ' + c.invalid_when + '\n' +
      '证据: ' + (c.evidence || '(缺)') + '\n';
    const oc = outcomeOf(c);
    if (oc) out += '反馈: 有帮助 ' + (oc.helpful || 0) + ' / 无效 ' + (oc.harmful || 0) + '（最近 ' + (oc.lastAt || '-') + '）\n';
    if (c.links && c.links.length) out += '关联节点: ' + c.links.join(', ') + '\n';
  }
  if (anyWeak) out += '\n> 注：结果含 observed/未分级卡片，先核对证据再照做；验证后可用 kb_trust 升级。\n';
  out += '\n> 新增经验：kb_learn（须带 evidence，默认 trust=observed）；结果回流：kb_outcome {id, helpful}。\n';
  return out;
}

function outcomeLine(c) {
  const oc = outcomeOf(c);
  if (!oc) return '';
  return '反馈: 有帮助 ' + (oc.helpful || 0) + ' / 无效 ' + (oc.harmful || 0) + '（最近 ' + (oc.lastAt || '-') + '）\n';
}

function statsText() {
  let maxDepth = 0;
  for (const id of index.keys()) maxDepth = Math.max(maxDepth, id.split('/').length);
  const dist = {};
  for (const t of VOCAB.trust) dist[t] = 0;
  let unknown = 0;
  for (const c of cards) {
    const t = trustOf(c);
    if (VOCAB.trust.includes(t)) dist[t]++; else unknown++;
  }
  return JSON.stringify({
    version: builtin.version, title: builtin.title, serverVersion: SERVER_VERSION,
    nodes: index.size, maxPathSegments: maxDepth, memoryCards: builtinCardCount, totalCards: cards.length, userCards: userCards.cards.length,
    customNodes: user.nodes.length, overrides: Object.keys(user.overrides).length, removed: user.removed.length,
    trustDistribution: Object.assign(dist, unknown ? { unknown } : {}),
    outcomesRecorded: Object.keys(outcomes.cards || {}).length,
    builtinFile: BUILTIN, userFile: USERFILE, userCardsFile: USERCARDS, outcomeFile: OUTCOMEFILE
  }, null, 2);
}

/* ---------------- validation / lint ---------------- */
function hasLocator(e) {
  e = String(e || '');
  // 必须含可核验定位锚点：路径/文件名、URL、日期、行号、实测/输出/日志等证据词
  return /[\\/]|https?:\/\/|\b20\d{2}[-/年]\d{1,2}|\.(gd|tscn|js|cjs|py|md|json|png|jpe?g|jar|dll|pck|log|txt|ya?ml|cfg|ini)\b|#L\d+|\bL\d+\b|行号|第\s*\d+\s*行|实测|实机|快照|diff|stdout|stderr|命令行|日志|截图|session:|web:|source:|run:/.test(e);
}
function validateCard(c) {
  const errs = [], warns = [];
  if (!c || typeof c !== 'object') return { errs: ['不是对象'], warns: [] };
  const id = c.id ? String(c.id) : '(无id)';
  const need = ['id', 'title', 'scope', 'tier', 'trigger', 'symptom', 'cause', 'fix', 'invalid_when', 'evidence', 'links', 'trust', 'outcome'];
  for (const k of need) if (!(k in c)) errs.push(id + ': 缺字段 ' + k);
  for (const k of ['id', 'title', 'symptom', 'cause', 'fix', 'invalid_when', 'evidence']) {
    if (!c[k] || !String(c[k]).trim()) errs.push(id + ': 必填为空 ' + k);
  }
  if (c.scope && !VOCAB.scope.includes(c.scope)) errs.push(id + ': scope 非法 ' + c.scope);
  if (c.tier && !VOCAB.tier.includes(c.tier)) errs.push(id + ': tier 非法 ' + c.tier);
  if (c.trust && !VOCAB.trust.includes(c.trust)) errs.push(id + ': trust 非法 ' + c.trust);
  if (c.trigger !== undefined) {
    if (!Array.isArray(c.trigger)) errs.push(id + ': trigger 应为数组');
    else {
      const ts = c.trigger.map(t => String(t).trim()).filter(Boolean);
      if (ts.length < 2) errs.push(id + ': trigger 至少 2 个（当前 ' + ts.length + '）');
      if (new Set(ts.map(t => t.toLowerCase())).size !== ts.length) warns.push(id + ': trigger 内部重复');
      for (const t of ts) if (t.length < 2) warns.push(id + ': trigger 过短 "' + t + '"');
    }
  }
  if (c.links !== undefined && !Array.isArray(c.links)) errs.push(id + ': links 应为数组');
  if (c.evidence && !hasLocator(c.evidence)) warns.push(id + ': evidence 缺可核验定位（路径/URL/日期/实测输出）：' + String(c.evidence).slice(0, 30));
  if ('outcome' in c && c.outcome !== null && (typeof c.outcome !== 'object' || Array.isArray(c.outcome))) errs.push(id + ': outcome 应为 null 或对象');
  return { errs, warns };
}
function refBases() {
  const bases = [];
  if (process.env.KB_WORKSPACE) bases.push(path.resolve(process.env.KB_WORKSPACE));
  bases.push(DATA_DIR, path.dirname(DATA_DIR), path.dirname(path.dirname(DATA_DIR)));
  return Array.from(new Set(bases));
}
function isHttp(r) { return /^https?:\/\//i.test(String(r)); }
function refExists(r) {
  const s = String(r || '').trim();
  if (!s) return false;
  if (isHttp(s)) return true;
  if (path.isAbsolute(s)) { try { return fs.existsSync(s); } catch (e) { return false; } }
  for (const b of refBases()) { try { if (fs.existsSync(path.join(b, s))) return true; } catch (e) {} }
  return false;
}

function lintText() {
  const errors = [], warnings = [];
  const E = (s) => errors.push(s), W = (s) => warnings.push(s);

  // raw builtin duplicates
  const raw = [];
  (function walk(n) { if (!n || typeof n !== 'object') return; raw.push(n); (n.children || []).forEach(walk); })(builtin.root);
  const rawIds = new Map();
  for (const n of raw) rawIds.set(n.id, (rawIds.get(n.id) || 0) + 1);
  for (const [id, cnt] of rawIds) if (cnt > 1) W('builtin kb.json 重复节点 id x' + cnt + ': ' + id);
  const un = new Map();
  for (const n of user.nodes) un.set(n.id, (un.get(n.id) || 0) + 1);
  for (const [id, cnt] of un) if (cnt > 1) E('user-nodes 重复 id x' + cnt + ': ' + id);
  for (const id of Object.keys(user.overrides || {})) {
    if (!rawIds.has(id)) W('user.overrides 不是内置节点（对自定义节点无效，应写入 user.nodes；建议用 kb_update 重新保存以清理）: ' + id);
  }

  for (const nd of index.values()) {
    const pid = nd.id;
    if (/\s/.test(pid)) E('节点 ' + pid + ': id 含空白');
    if (!nd.title.trim()) E('节点 ' + pid + ': 缺 title');
    if (!nd.summary.trim()) E('节点 ' + pid + ': 缺 summary');
    if (!nd.content.trim()) E('节点 ' + pid + ': 正文为空');
    if (!nd.tags.length) W('节点 ' + pid + ': tags 为空');
    if (!nd.kinds.length) E('节点 ' + pid + ': kinds 为空');
    for (const k of nd.kinds) if (!VOCAB.kinds.includes(k)) E('节点 ' + pid + ': kind 不在受控词表 "' + k + '"');
    if (!nd.primary) E('节点 ' + pid + ': primary 为空');
    else if (!VOCAB.kinds.includes(nd.primary)) E('节点 ' + pid + ': primary 不在受控词表 "' + nd.primary + '"');
    else if (!nd.kinds.includes(nd.primary)) E('节点 ' + pid + ': primary "' + nd.primary + '" 不在 kinds ' + JSON.stringify(nd.kinds));
    if (pid !== 'root') {
      const parent = pid.split('/').slice(0, -1).join('/') || 'root';
      if (!index.has(parent)) E('节点 ' + pid + ': 父节点不存在 ' + parent);
    }
    for (const rq of nd.requires) if (!index.has(rq)) E('节点 ' + pid + ': requires 不存在 ' + rq);
    for (const rf of nd.refs) if (!isHttp(rf) && !refExists(rf)) W('节点 ' + pid + ': refs 无法解析 ' + rf);
  }

  const cardIds = new Map();
  for (const c of cards) cardIds.set(c.id, (cardIds.get(c.id) || 0) + 1);
  for (const [id, cnt] of cardIds) if (cnt > 1) E('卡片 id 重复 x' + cnt + ': ' + id);
  for (const c of cards) {
    const r = validateCard(c);
    for (const m of r.errs) E('卡片 ' + m);
    for (const m of r.warns) W('卡片 ' + m);
    if (!VOCAB.trust.includes(trustOf(c))) E('卡片 ' + c.id + ': 有效 trust 非法/缺失 ' + trustOf(c));
    for (const l of (c.links || [])) if (!index.has(l)) E('卡片 ' + c.id + ': links 指向不存在节点 ' + l);
  }
  const trigMap = new Map();
  for (const c of cards) for (const t of (c.trigger || [])) {
    const k = String(t).trim().toLowerCase();
    if (!k) continue;
    if (!trigMap.has(k)) trigMap.set(k, new Set());
    trigMap.get(k).add(c.id);
  }
  for (const [t, set] of trigMap) if (set.size > 1) W('卡片 trigger 重复 "' + t + '" -> ' + Array.from(set).join(', '));

  const lines = [];
  lines.push('LINT ' + (errors.length ? 'FAIL' : 'PASS') + ': errors=' + errors.length + ' warnings=' + warnings.length + ' (nodes=' + index.size + ' cards=' + cards.length + ')');
  for (const e of errors.slice(0, 60)) lines.push('ERROR ' + e);
  if (errors.length > 60) lines.push('... 还有 ' + (errors.length - 60) + ' 条 error');
  for (const w of warnings.slice(0, 40)) lines.push('WARN ' + w);
  if (warnings.length > 40) lines.push('... 还有 ' + (warnings.length - 40) + ' 条 warning');
  if (!errors.length && !warnings.length) lines.push('OK: 所有节点与卡片通过词表/必填/引用/触发词检查');
  return lines.join('\n');
}

/* ---------------- MCP tools ---------------- */
const TOOLS = [
  { name: 'kb_tree', description: '浏览技能树目录，只返回 id 和标题。用于确定检索方向。',
    inputSchema: { type: 'object', properties: { depth: { type: 'integer', minimum: 0, maximum: 6, default: 2 }, path: { type: 'string', description: '从该节点展开；留空从根展开' } } } },
  { name: 'kb_context', description: '找资料/定位分支：按任务或主题检索节点树，返回最小必要上下文（命中节点+前置依赖，严格受字节预算约束）。纯症状排查请优先 kb_recall。',
    inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, limit: { type: 'integer', default: 3 }, budget: { type: 'integer', default: 3072, description: '返回文本的 UTF-8 字节硬上限' }, kind: { type: 'string', enum: VOCAB.kinds } } } },
  { name: 'kb_query', description: '按关键词打分列出命中节点 id 与摘要，不展开正文。',
    inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, limit: { type: 'integer', default: 8 }, kind: { type: 'string', enum: VOCAB.kinds } } } },
  { name: 'kb_show', description: '展开单个节点的完整内容、类型、参考路径与子节点。',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'kb_add', description: '自定义新增知识节点，写入 user-nodes.json（不修改内置 kb.json）。缺省 summary 取 title，kinds/primary 从父节点继承，自动通过词表校验。',
    inputSchema: { type: 'object', required: ['id', 'title', 'content'], properties: {
      id: { type: 'string', description: '如 game/engines/godot/my-project' },
      title: { type: 'string' }, summary: { type: 'string', description: '缺省取 title' },
      tags: { type: 'array', items: { type: 'string' }, default: [] },
      content: { type: 'string' }, refs: { type: 'array', items: { type: 'string' }, default: [] },
      requires: { type: 'array', items: { type: 'string' }, default: [] },
      kinds: { type: 'array', items: { type: 'string', enum: VOCAB.kinds } },
      primary: { type: 'string', enum: VOCAB.kinds, description: '缺省继承父节点 primary，再缺省 general' },
      replace: { type: 'boolean', default: false, description: 'id 已存在时必须显式传 true 才覆盖' }
    } } },
  { name: 'kb_update', description: '覆盖内置节点或更新自定义节点的指定字段（含 kinds/primary），写入 user-nodes.json；改后请同步父节点摘要口径。',
    inputSchema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } }, content: { type: 'string' },
      refs: { type: 'array', items: { type: 'string' } },
      requires: { type: 'array', items: { type: 'string' } },
      kinds: { type: 'array', items: { type: 'string', enum: VOCAB.kinds } },
      primary: { type: 'string', enum: VOCAB.kinds }
    } } },
  { name: 'kb_remove', description: '移除自定义节点，或将内置节点标记为隐藏（连带隐藏其子孙）。',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'kb_recall', description: '症状排查主入口：按当前症状/任务/触发词召回经验卡（触发→现象→根因→方案→失效条件→证据→信任等级）。',
    inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, scope: { type: 'string', enum: VOCAB.scope }, limit: { type: 'integer', default: 3 } } } },
  { name: 'kb_learn', description: '沉淀自定义经验卡，写入 user-cards.json。强制 evidence（可核验定位）与 trigger≥2，新卡默认 trust=observed、outcome=null；id 重复将被拒绝。',
    inputSchema: { type: 'object', required: ['id', 'title', 'trigger', 'symptom', 'cause', 'fix', 'invalid_when', 'evidence'], properties: {
      id: { type: 'string' }, title: { type: 'string' }, scope: { type: 'string', enum: VOCAB.scope, default: 'reverse' },
      tier: { type: 'string', enum: VOCAB.tier, default: 'L2' }, trigger: { type: 'array', items: { type: 'string' }, minItems: 2 },
      symptom: { type: 'string' }, cause: { type: 'string' }, fix: { type: 'string' },
      invalid_when: { type: 'string' }, evidence: { type: 'string', description: '必填：路径/行号、URL、日期+实测输出、日志等可核验定位' },
      links: { type: 'array', items: { type: 'string' }, default: [] }
    } } },
  { name: 'kb_outcome', description: '记录经验卡使用结果（有帮助/无效），写入 outcomes.json 供 kb_recall 展示与信任流转；连续 2 次 harmful 自动降一级有效 trust。',
    inputSchema: { type: 'object', required: ['id', 'helpful'], properties: { id: { type: 'string' }, helpful: { type: 'boolean' }, note: { type: 'string', description: '可选：本次使用说明（保留最近 5 条）' } } } },
  { name: 'kb_trust', description: '调整卡片有效信任等级（写入 outcomes.json，不改内置数据）。升级需已有 helpful 反馈或 reason 写明复核依据；人工升级会重置旧的连续 harmful 计数。',
    inputSchema: { type: 'object', required: ['id', 'trust', 'reason'], properties: { id: { type: 'string' }, trust: { type: 'string', enum: VOCAB.trust }, reason: { type: 'string' } } } },
  { name: 'kb_facets', description: '列出经验分面（该游戏专属/该引擎专属/开发经验/逆向经验等）及各分面节点 id。',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'kb_lint', description: '知识库体检查询门禁：校验节点结构与受控词表、primary∈kinds、父节点/requires/refs、卡片必填字段、trigger≥2、evidence 定位、id 唯一、links 有效、重复 trigger、无效的自定义节点 overrides。返回 PASS/FAIL 与 ERROR/WARN 列表。',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'kb_stats', description: '查看知识库节点数、层级、内置卡 memoryCards、自建卡 userCards、生效总数 totalCards、信任分布与数据文件路径。',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'kb_reload', description: '重新从磁盘加载内置与自定义知识库文件（含 outcomes）。',
    inputSchema: { type: 'object', properties: {} } }
];

function callTool(name, args) {
  args = args || {};
  switch (name) {
    case 'kb_tree': return treeText(args.depth == null ? 2 : Math.max(0, Math.min(6, Number(args.depth) || 0)), args.path || '');
    case 'kb_context': {
      const b = args.budget == null ? 3072 : Number(args.budget);
      return contextText(args.query || '', Number(args.limit) || 3, Number.isFinite(b) && b > 0 ? b : 3072, args.kind || '');
    }
    case 'kb_query': {
      const r = ranks(args.query || '', args.kind || '').slice(0, Math.max(1, Number(args.limit) || 8));
      return r.length ? r.map(x => String(x.sc).padStart(6) + '  ' + x.nd.id + '  ' + x.nd.summary.slice(0, 80)).join('\n') : 'NO_MATCH';
    }
    case 'kb_show': return showText(args.id || '');
    case 'kb_add': {
      const id = String(args.id || '').trim();
      if (!id || !args.title || !args.content) return 'ERROR id/title/content required';
      if (/\s/.test(id) || id.startsWith('/') || id.endsWith('/') || id.includes('//')) return 'ERROR id 非法（不得含空白或空段）: ' + id;
      if (id === 'root') return 'ERROR root 节点不可覆盖';
      if (index.has(id) && args.replace !== true) return 'ERROR 节点已存在: ' + id + '（用 kb_update 修改，或传 replace:true）';
      const parts = id.split('/');
      const parentId = parts.length > 1 ? parts.slice(0, -1).join('/') : 'root';
      const parent = index.get(parentId);
      if (!parent) return 'ERROR parent not found: ' + parentId;
      const primary = String(args.primary || parent.primary || 'general');
      if (!VOCAB.kinds.includes(primary)) return 'ERROR primary 不在受控词表: ' + primary;
      let kinds;
      if (args.kinds !== undefined) {
        if (!Array.isArray(args.kinds) || !args.kinds.length) return 'ERROR kinds 必须是非空数组';
        kinds = args.kinds.map(String);
        for (const k of kinds) if (!VOCAB.kinds.includes(k)) return 'ERROR kind 不在受控词表: ' + k;
        if (!kinds.includes(primary)) kinds.push(primary);
      } else {
        kinds = Array.from(new Set([primary].concat((parent.kinds || []).filter(k => VOCAB.kinds.includes(k)))));
      }
      const reqs = Array.isArray(args.requires) ? args.requires.map(String) : [];
      for (const rq of reqs) if (!index.has(rq)) return 'ERROR requires 不存在: ' + rq;
      const tags = Array.isArray(args.tags) ? args.tags.map(String) : [];
      const refs = Array.isArray(args.refs) ? args.refs.map(String) : [];
      const title = String(args.title).trim();
      const summary = String(args.summary || '').trim() || title;
      const node = { id, title, summary, tags, content: String(args.content), refs, requires: reqs, kinds, primary };
      user.nodes = user.nodes.filter(x => x.id !== id);
      user.nodes.push(node);
      delete user.overrides[id];
      user.removed = user.removed.filter(x => x !== id && !x.startsWith(id + '/'));
      saveUser();
      return 'ADDED ' + id + '\n' + showText(id) + '\n> 提示：若新增的是重要分支，请同步更新父节点 ' + parentId + ' 的 summary/content 口径（kb_update）。';
    }
    case 'kb_update': {
      const id = String(args.id || '').trim();
      if (!index.has(id)) return 'NOT_FOUND ' + id;
      const cur = index.get(id);
      const custom = cur.custom === true;
      const ov = user.overrides[id] || {};
      const next = {};
      for (const k of WRITABLE_NODE_FIELDS) if (args[k] !== undefined) next[k] = args[k];
      if (!Object.keys(next).length) return 'ERROR 没有可更新字段（可改: ' + WRITABLE_NODE_FIELDS.join(', ') + '）';
      const merged = Object.assign({}, cur, next);
      for (const k of ['tags', 'refs', 'requires', 'kinds']) if (!Array.isArray(merged[k])) return 'ERROR ' + k + ' 必须是数组';
      merged.title = String(merged.title || '').trim();
      merged.summary = String(merged.summary || '').trim();
      merged.content = String(merged.content || '').trim();
      merged.primary = String(merged.primary || '');
      if (!merged.title) return 'ERROR title 不能为空';
      if (!merged.content) return 'ERROR content 不能为空';
      if (!merged.kinds.length) return 'ERROR kinds 不能为空';
      for (const k of merged.kinds) if (!VOCAB.kinds.includes(k)) return 'ERROR kind 不在受控词表: ' + k;
      if (!merged.primary) return 'ERROR primary 不能为空';
      if (!VOCAB.kinds.includes(merged.primary)) return 'ERROR primary 不在受控词表: ' + merged.primary;
      if (!merged.kinds.includes(merged.primary)) return 'ERROR primary "' + merged.primary + '" 不在 kinds ' + JSON.stringify(merged.kinds);
      for (const rq of merged.requires) if (!index.has(rq)) return 'ERROR requires 不存在: ' + rq;
      next.title = merged.title; next.summary = merged.summary || merged.title; next.content = merged.content;
      next.tags = merged.tags.map(String); next.refs = merged.refs.map(String); next.requires = merged.requires.map(String);
      if (next.kinds !== undefined) next.kinds = merged.kinds.map(String);
      if (next.primary !== undefined) next.primary = merged.primary;
      if (custom) {
        // 自定义节点由 user.nodes 持有；overrides 只对内置节点生效。
        const at = user.nodes.findIndex(x => x && x.id === id);
        if (at < 0) return 'ERROR 自定义节点源记录缺失: ' + id;
        user.nodes[at] = Object.assign({}, user.nodes[at], next, { id });
        // 旧版本曾把自定义节点的修改误写进 overrides；那些条目从未生效，更新时一并清理。
        delete user.overrides[id];
      } else {
        user.overrides[id] = Object.assign({}, ov, next);
      }
      saveUser();
      return 'UPDATED ' + id + '\n' + showText(id) + '\n> 提示：若改的是 summary/content，记得同步父节点口径。';
    }
    case 'kb_remove': {
      const id = String(args.id || '').trim();
      if (!index.has(id)) return 'NOT_FOUND ' + id;
      if (id === 'root') return 'ERROR root 不可移除';
      user.nodes = user.nodes.filter(x => x !== id && !String(x.id).startsWith(id + '/'));
      if (!user.removed.includes(id)) user.removed.push(id);
      saveUser();
      return 'REMOVED ' + id;
    }
    case 'kb_recall': return recallText(args.query || '', args.scope || '', Number(args.limit) || 3);
    case 'kb_learn': {
      const req = ['id', 'title', 'trigger', 'symptom', 'cause', 'fix', 'invalid_when', 'evidence'];
      for (const k of req) {
        const v = args[k];
        if (v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)) return 'ERROR 缺少必填字段: ' + k;
      }
      const id = String(args.id).trim();
      if (/\s/.test(id)) return 'ERROR id 不能含空白';
      if (cards.some(c => c.id === id)) return 'ERROR 卡片 id 已存在: ' + id + '（请换一个新 id）';
      const trigger = (Array.isArray(args.trigger) ? args.trigger : [args.trigger]).map(t => String(t).trim()).filter(Boolean);
      const uniq = Array.from(new Set(trigger.map(t => t.toLowerCase())));
      if (uniq.length < 2) return 'ERROR trigger 至少需要 2 个不同的触发词（去重后 ' + uniq.length + ' 个）';
      const scope = args.scope || 'reverse';
      if (!VOCAB.scope.includes(scope)) return 'ERROR scope 不在词表: ' + scope + '（可选 ' + VOCAB.scope.join('/') + '）';
      const tier = args.tier || 'L2';
      if (!VOCAB.tier.includes(tier)) return 'ERROR tier 不在词表: ' + tier;
      if (args.trust !== undefined && args.trust !== 'observed') return 'ERROR 新卡只能以 trust=observed 入库；验证后用 kb_trust 升级';
      if (!hasLocator(args.evidence)) return 'ERROR evidence 必须含可核验定位（路径/URL/日期/实测输出/日志），例如 "2026-12-29 实机 ..."';
      const links = Array.isArray(args.links) ? args.links.map(String) : [];
      for (const l of links) if (!index.has(l)) return 'ERROR links 指向不存在节点: ' + l;
      const c = { id, title: String(args.title).trim(), scope, tier, trigger, symptom: String(args.symptom).trim(),
        cause: String(args.cause).trim(), fix: String(args.fix).trim(), invalid_when: String(args.invalid_when).trim(),
        evidence: String(args.evidence).trim(), links, trust: 'observed', outcome: null };
      const chk = validateCard(c);
      if (chk.errs.length) return 'ERROR 卡片校验失败:\n' + chk.errs.join('\n');
      userCards.cards.push(c);
      writeJson(USERCARDS, userCards);
      load();
      return 'LEARNED ' + c.id + ' (trust=observed, tier=' + tier + ', scope=' + scope + ')\n' +
        '提示：后续实机/源码复核后用 kb_outcome {id:"' + c.id + '", helpful:true} 回流结果，满足条件可用 kb_trust 升级；用 kb_recall 检索。';
    }
    case 'kb_outcome': {
      const id = String(args.id || '').trim();
      const card = cards.find(c => c.id === id);
      if (!card) return 'NOT_FOUND ' + id;
      if (typeof args.helpful !== 'boolean') return 'ERROR helpful 必须是 true/false';
      const now = new Date().toISOString().slice(0, 10);
      const rec = Object.assign({ helpful: 0, harmful: 0, times: 0, lastAt: '', helpfulStreak: 0, harmfulStreak: 0 }, outcomes.cards[id] || {});
      if (args.helpful) { rec.helpful++; rec.helpfulStreak = (rec.helpfulStreak || 0) + 1; rec.harmfulStreak = 0; }
      else { rec.harmful++; rec.harmfulStreak = (rec.harmfulStreak || 0) + 1; rec.helpfulStreak = 0; }
      rec.times = (rec.helpful || 0) + (rec.harmful || 0);
      rec.lastAt = now;
      if (args.note) rec.notes = (rec.notes || []).concat({ at: now, text: String(args.note).slice(0, 300), helpful: args.helpful }).slice(-5);
      outcomes.cards[id] = rec;
      let downgraded = null;
      if (!args.helpful && rec.harmfulStreak >= 2) {
        const before = trustOf(card);
        const rank = trustRank(before);
        if (rank > 0) {
          const nextTrust = VOCAB.trust[rank - 1];
          outcomes.trust = outcomes.trust || {};
          outcomes.trust[id] = { trust: nextTrust, reason: '连续 ' + rec.harmfulStreak + ' 次 harmful 反馈，自动降级', at: now };
          downgraded = { from: before, to: nextTrust };
        }
      }
      writeJson(OUTCOMEFILE, outcomes);
      load();
      let msg = 'OUTCOME_RECORDED ' + id + ': 有帮助 ' + rec.helpful + ' / 无效 ' + rec.harmful + '（trust=' + trustOf(card) + '）';
      if (downgraded) msg += '\n> 连续 ' + rec.harmfulStreak + ' 次反馈无效：已自动将 trust 从 ' + downgraded.from + ' 降为 ' + downgraded.to + '；请复核证据后用 kb_trust 重新评估。';
      else if (!args.helpful) msg += '\n> 提示：当前连续 ' + rec.harmfulStreak + ' 次反馈无效；连续 2 次 harmful 会自动降一级 trust。建议复核证据。';
      return msg;
    }
    case 'kb_trust': {
      const id = String(args.id || '').trim();
      const card = cards.find(c => c.id === id);
      if (!card) return 'NOT_FOUND ' + id;
      const to = String(args.trust || '');
      if (!VOCAB.trust.includes(to)) return 'ERROR trust 不在受控词表: ' + to;
      const reason = String(args.reason || '').trim();
      if (reason.length < 4) return 'ERROR 需要 reason（升级/降级依据，至少 4 个字符）';
      const cur = trustOf(card);
      if (cur === to && !(outcomes.trust && outcomes.trust[id])) return 'INFO ' + id + ' 已是 ' + to;
      const rec = outcomes.cards[id] || { helpful: 0, harmful: 0 };
      if (trustRank(to) > trustRank(cur)) {
        if (!((rec.helpful || 0) >= 1 || /验证|复核|实测|源码|官方|复现/.test(reason))) {
          return 'ERROR 升级 trust 需要至少一次 helpful 结果回流，或 reason 中写明复核/实测依据';
        }
      }
      outcomes.trust = outcomes.trust || {};
      outcomes.trust[id] = { trust: to, reason, at: new Date().toISOString().slice(0, 10) };
      // 经人工复核升级时清除旧的低信任连续无效计数，之后重新累计。
      if (trustRank(to) > trustRank(cur) && outcomes.cards[id]) outcomes.cards[id].harmfulStreak = 0;
      writeJson(OUTCOMEFILE, outcomes);
      load();
      return 'TRUST_UPDATED ' + id + ': ' + cur + ' -> ' + to + '（' + reason + '）';
    }
    case 'kb_facets': return facetsText();
    case 'kb_lint': return lintText();
    case 'kb_stats': return statsText();
    case 'kb_reload': load(); return statsText();
    default: return 'UNKNOWN_TOOL ' + name;
  }
}

function respond(id, result, isError) {
  const msg = { jsonrpc: '2.0', id };
  if (isError) msg.error = { code: -32603, message: String(result) };
  else msg.result = { content: [{ type: 'text', text: String(result) }], isError: false };
  process.stdout.write(JSON.stringify(msg) + '\n');
}
function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  const id = msg.id;
  const m = msg.method;
  if (m === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: msg.params && msg.params.protocolVersion || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'skilltree-kb', version: SERVER_VERSION },
        instructions: INSTRUCTIONS
      }
    }) + '\n');
    return;
  }
  if (m === 'notifications/initialized' || m === 'notifications/cancelled' || m === 'ping') {
    if (id !== undefined) respond(id, 'pong');
    return;
  }
  if (m === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: TOOLS } }) + '\n');
    return;
  }
  if (m === 'tools/call') {
    const p = msg.params || {};
    const started = Date.now();
    try {
      const out = callTool(p.name, p.arguments || {});
      logUsage(p.name, p.arguments || {}, out, started, null);
      respond(id, out, false);
    } catch (e) {
      logUsage(p.name, p.arguments || {}, '', started, e);
      respond(id, e && e.stack || String(e), true);
    }
    return;
  }
  if (id !== undefined) respond(id, 'METHOD_NOT_FOUND ' + m, true);
}

load();
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); }
    catch (e) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(e) } }) + '\n'); }
  }
});
process.stdin.on('end', () => process.exit(0));
