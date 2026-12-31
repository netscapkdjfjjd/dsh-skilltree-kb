#!/usr/bin/env node
// 生成 cordis.patch.yml：把本机 Node 路径、server 绝对路径（以及可选 KB_DATA_DIR）写进 MCP 配置。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let dataDir = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--data-dir') { dataDir = args[++i] || ''; if (!dataDir) { console.error('--data-dir 需要一个目录'); process.exit(2); } }
  else if (args[i] === '--help' || args[i] === '-h') {
    console.log('用法: node scripts/setup.mjs [--data-dir <知识库目录>]');
    console.log('不传 --data-dir 时使用插件 data/ 自带的最小示例知识库。');
    process.exit(0);
  } else { console.error('未知参数: ' + args[i]); process.exit(2); }
}
const server = path.join(root, 'server', 'index.cjs');
const lines = [
  '- insert:',
  '    - id: skilltree-kb-mcp',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: skilltree_kb',
  '        transport: stdio',
  '        command: ' + JSON.stringify(process.execPath),
  '        args:',
  '          - ' + JSON.stringify(server),
];
if (dataDir) { lines.push('        env:', '          KB_DATA_DIR: ' + JSON.stringify(path.resolve(dataDir))); }
lines.push('        failOnStartupError: true', '');
const target = path.join(root, 'cordis.patch.yml');
fs.writeFileSync(target, lines.join('\n'), 'utf8');
console.log('已生成 ' + target);
console.log('  command: ' + process.execPath);
console.log('  server : ' + server);
console.log('  知识库 : ' + (dataDir ? path.resolve(dataDir) : path.join(root, 'data') + '（示例数据）'));
console.log('下一步：在 DSH 的 插件 → 添加插件 选择本目录并启用，然后新开会话。');
