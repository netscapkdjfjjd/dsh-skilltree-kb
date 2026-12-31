#!/usr/bin/env node
// 启动真实 MCP stdio 子进程，用临时文件验证工具、检索、写入、信任与调用日志。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skilltree-kb-'));
const dataDir = path.join(root, 'data');
function baseEnv() {
  return { ...process.env, KB_DATA_DIR: dataDir, KB_USER_FILE: path.join(tmp, 'user-nodes.json'),
    KB_USER_CARDS: path.join(tmp, 'user-cards.json'), KB_OUTCOME_FILE: path.join(tmp, 'outcomes.json'),
    KB_USAGE_FILE: path.join(tmp, 'usage.jsonl') };
}
function start(env) {
  const child = spawn(process.execPath, [path.join(root, 'server', 'index.cjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', stderr = '', next = 0;
  const pending = new Map();
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stderr.on('data', d => { stderr += d; });
  child.stdout.on('data', d => {
    buf += d; let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line); const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p.resolve(msg); }
    }
  });
  child.on('exit', code => { for (const p of pending.values()) p.resolve({ error: { message: 'server exited ' + code + ' ' + stderr } }); pending.clear(); });
  const rpc = (method, params = {}) => new Promise(resolve => {
    const id = ++next; pending.set(id, { resolve });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    async init() {
      const r = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
      if (r.error) throw new Error(JSON.stringify(r.error)); return r.result;
    },
    async call(name, args = {}) {
      const r = await rpc('tools/call', { name, arguments: args });
      if (r.error) throw new Error(JSON.stringify(r.error)); return r.result.content[0].text;
    },
    async tools() { const r = await rpc('tools/list', {}); if (r.error) throw new Error(JSON.stringify(r.error)); return r.result.tools; },
    stop() { child.stdin.end(); return new Promise(res => { child.once('exit', res); setTimeout(res, 3000); }); }
  };
}
let passed = 0, failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log('PASS ' + label); }
  else { failed++; console.log('FAIL ' + label + (detail ? ' -> ' + detail : '')); }
}
const toolCalls = [];
try {
  const s = start(baseEnv());
  const init = await s.init();
  check('initialize exposes instructions', typeof init.instructions === 'string' && init.instructions.includes('kb_recall') && !init.instructions.includes('usage.jsonl'));
  const tools = await s.tools(); const names = tools.map(t => t.name);
  check('15 tools listed', tools.length === 15 && ['kb_recall','kb_context','kb_add','kb_update','kb_learn','kb_outcome','kb_trust','kb_lint','kb_stats','kb_reload'].every(n => names.includes(n)), names.join(','));
  const call = async (name, args) => { toolCalls.push({ name, args }); return s.call(name, args || {}); };
  const rc = await call('kb_recall', { query: '知识库调用日志在哪里', limit: 3 });
  check('kb_recall hits demo card', rc.includes('## demo-usage-log'));
  const ctx = await call('kb_context', { query: '工具链 示例工具条目', limit: 2 });
  check('kb_context hits demo node', ctx.includes('### tooling/demo'), ctx.slice(0, 200).replace(/\n/g, ' '));
  const lint0 = await call('kb_lint');
  check('demo data lint passes cleanly', lint0.startsWith('LINT PASS: errors=0 warnings=0'), lint0.split('\n')[0]);
  const add = await call('kb_add', { id: 'tooling/smoke-node', title: 'smoke node', tags: ['smoke'], content: 'SMOKE_SECRET_BODY_ORIGINAL' });
  check('kb_add custom node', add.startsWith('ADDED tooling/smoke-node'));
  const upd = await call('kb_update', { id: 'tooling/smoke-node', content: 'SMOKE_SECRET_BODY_UPDATED' });
  check('kb_update custom node persists', upd.includes('SMOKE_SECRET_BODY_UPDATED'));
  const show = await call('kb_show', { id: 'tooling/smoke-node' });
  check('kb_show reflects update', show.includes('SMOKE_SECRET_BODY_UPDATED') && !show.includes('SMOKE_SECRET_BODY_ORIGINAL'));
  const learn = await call('kb_learn', { id: 'smoke-card', title: 'smoke card', scope: 'reverse', tier: 'L2', trigger: ['smoke recall', 'smoke card trigger'], symptom: 'smoke symptom', cause: 'smoke cause', fix: 'SMOKE_FIX_BODY', invalid_when: 'smoke only', evidence: '2026-12-31 smoke test SMOKE_EVIDENCE_LINE' });
  check('kb_learn creates observed card', learn.startsWith('LEARNED smoke-card') && learn.includes('trust=observed'));
  const oh = await call('kb_outcome', { id: 'smoke-card', helpful: true });
  check('kb_outcome helpful recorded', oh.includes('OUTCOME_RECORDED smoke-card'));
  const tr = await call('kb_trust', { id: 'smoke-card', trust: 'validated', reason: '实测验证：smoke test' });
  check('kb_trust promotes after review', tr.startsWith('TRUST_UPDATED smoke-card') && tr.includes('validated'));
  const h1 = await call('kb_outcome', { id: 'smoke-card', helpful: false });
  check('one harmful does not downgrade', h1.includes('trust=validated'));
  const h2 = await call('kb_outcome', { id: 'smoke-card', helpful: false });
  check('two consecutive harmful auto-downgrade', h2.includes('trust=observed') && h2.includes('已自动将 trust 从 validated 降为 observed'));
  const stats = JSON.parse(await call('kb_stats'));
  check('kb_stats exposes counts', !!stats.serverVersion && stats.memoryCards === 1 && stats.userCards === 1 && stats.totalCards === 2, JSON.stringify({ serverVersion: stats.serverVersion, memoryCards: stats.memoryCards, userCards: stats.userCards, totalCards: stats.totalCards }));
  const lint1 = await call('kb_lint');
  check('lint passes after isolated writes', lint1.startsWith('LINT PASS: errors=0'), lint1.split('\n')[0]);
  check('writes persisted to temp user files', JSON.parse(fs.readFileSync(path.join(tmp, 'user-cards.json'), 'utf8')).cards.some(c => c.id === 'smoke-card'));
  await s.stop();
  const usagePath = path.join(tmp, 'usage.jsonl');
  const ulines = fs.readFileSync(usagePath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  check('usage log one line per call', ulines.length === toolCalls.length, 'entries=' + ulines.length + ' calls=' + toolCalls.length);
  const uRecall = ulines.find(u => u.tool === 'kb_recall');
  check('usage recall entry has query and hits', !!uRecall && uRecall.args && uRecall.args.query === '知识库调用日志在哪里' && uRecall.hits >= 1, JSON.stringify(uRecall));
  const rawUsage = fs.readFileSync(usagePath, 'utf8');
  check('usage log omits node/card bodies', !rawUsage.includes('SMOKE_SECRET_BODY') && !rawUsage.includes('SMOKE_EVIDENCE_LINE') && !rawUsage.includes('SMOKE_FIX_BODY'));
  check('usage log is not sent to model', !rc.includes(usagePath) && !lint1.includes(usagePath) && !init.instructions.includes('usage.jsonl') && !init.instructions.includes('调用日志'));
  const envNoLog = baseEnv(); envNoLog.KB_USAGE_FILE = tmp;
  const s2 = start(envNoLog); await s2.init(); const st2 = JSON.parse(await s2.call('kb_stats')); await s2.stop();
  check('usage log failure does not change response', !!st2.serverVersion);
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skilltree-kb-bad-'));
  const badCards = path.join(badDir, 'user-cards.json'); const corrupt = '{ "version": 1, "cards": [ {"id": "broken"';
  fs.writeFileSync(badCards, corrupt, 'utf8');
  const envBad = baseEnv(); envBad.KB_USER_FILE = path.join(badDir, 'user-nodes.json'); envBad.KB_USER_CARDS = badCards; envBad.KB_OUTCOME_FILE = path.join(badDir, 'outcomes.json'); envBad.KB_USAGE_FILE = path.join(badDir, 'usage.jsonl');
  const cp = spawnSync(process.execPath, [path.join(root, 'server', 'index.cjs')], { input: '', encoding: 'utf8', env: envBad, timeout: 20000 });
  const badAfter = fs.readFileSync(badCards, 'utf8');
  check('corrupt store fails closed and preserves bytes', cp.status !== 0 && (cp.stderr || '').includes('损坏') && badAfter === corrupt, 'status=' + cp.status);
  fs.rmSync(badDir, { recursive: true, force: true });
} catch (err) { failed++; console.log('FAIL exception -> ' + (err && err.stack || err)); }
finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
console.log('\n' + (failed ? 'FAIL' : 'PASS') + ': ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
