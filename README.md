# dsh-skilltree-kb

给 **DeepSeek Harness（DSH）** 用的本地 MCP 知识库插件：把踩坑经验、操作手册和项目资料整理成「五级技能树 + 经验卡」，按任务按需检索，不把整库一次性灌给模型。

- **15 个 MCP 工具**，纯 Node.js、零第三方运行时依赖
- **两种检索入口**：`kb_recall` 按症状/报错召回经验卡；`kb_tree` / `kb_context` 按主题定位节点（严格 UTF-8 字节预算）
- **本地 JSON 持久化**：自定义节点 `user-nodes.json`、经验卡 `user-cards.json`、反馈与信任覆盖 `outcomes.json`
- **信任治理**：新卡强制 `trust=observed` 与可核验 `evidence`；连续 2 次 harmful 自动降一级 trust；人工复核后可升级
- **数据安全**：损坏 JSON 拒绝启动与覆盖写入；写入使用临时文件 + 原子替换
- **静默调用日志**：每次工具调用追加到本地 `usage.jsonl`，不进入模型上下文，写入失败不影响工具返回
- **自带最小示例数据**，clone 后即可运行；自有知识库通过 `KB_DATA_DIR` 指向自己的目录

## 安装

要求：DSH ≥ 0.4.0-rc.1（在 0.4.0-rc.1 上验证）、Node.js ≥ 18。

```bash
git clone https://github.com/netscapkdjfjjd/dsh-skilltree-kb.git
cd dsh-skilltree-kb
node scripts/setup.mjs
```

`setup.mjs` 会生成 `cordis.patch.yml`，把本机 Node 绝对路径和 `server/index.cjs` 写入 MCP 配置；默认使用仓库 `data/` 里的最小示例知识库。

要直接指向自己的知识库目录：

```bash
node scripts/setup.mjs --data-dir "D:/path/to/your-kb-data"
```

然后在 DSH 中打开 **插件（Plugins）→ 添加插件**，选择本仓库目录并启用；或使用 `plugin_manager` 的 `install_bundle`（目标为本仓库目录）。新开一个会话后即可看到 `mcp__skilltree_kb__*` 工具。

移动仓库、换机器或换 Node 后，重新运行一次 `node scripts/setup.mjs`。手动配置可参考 [cordis.patch.example.yml](cordis.patch.example.yml)；`cordis.patch.yml` 含有本机绝对路径，已被 `.gitignore` 忽略，不会提交。

> 本仓库只发布插件代码、文档与通用示例数据。你的真实知识库、用户写入与调用日志请保留在自己机器上，不要提交。

## 知识库目录与文件

`KB_DATA_DIR` 指向的目录（省略时是插件自带的 `data/` 示例）可由以下文件组成：

| 文件 | 作用 | 是否必需 |
| --- | --- | --- |
| `kb.json` | 内置节点树 | 必需 |
| `memory-cards.json` | 内置经验卡 | 可选（缺省为空） |
| `facets.json` | 分面名称索引 | 可选 |
| `user-nodes.json` | 通过工具写入的自定义节点 / 覆盖 / 隐藏 | 运行时生成 |
| `user-cards.json` | 通过工具写入的自定义经验卡 | 运行时生成 |
| `outcomes.json` | helpful/harmful 反馈与 trust 覆盖 | 运行时生成 |
| `usage.jsonl` | 本地调用日志（JSONL，一行一次调用） | 运行时生成 |

可用环境变量：`KB_DATA_DIR`、`KB_USER_FILE`、`KB_USER_CARDS`、`KB_OUTCOME_FILE`、`KB_USAGE_FILE`、`KB_WORKSPACE`。完整字段格式见 [docs/DATA_FORMAT.md](docs/DATA_FORMAT.md)。

## 工具

| 工具 | 用途 |
| --- | --- |
| `kb_recall` | 症状/报错/「为什么」主入口：按触发词召回经验卡，返回现象、根因、方案、失效条件、证据与 trust |
| `kb_context` | 按主题检索节点树，返回命中节点正文 + 前置依赖，严格受 `budget` 字节上限约束 |
| `kb_tree` | 浏览目录，只返回节点 id 和标题 |
| `kb_query` | 按关键词列出命中节点 id 与摘要，不展开正文 |
| `kb_show` | 展开单个节点全文、类型、引用与子节点 |
| `kb_facets` | 列出经验分面及各分面节点 id |
| `kb_add` | 新增自定义节点（写入 `user-nodes.json`，不修改内置 `kb.json`） |
| `kb_update` | 更新内置节点的覆盖或修改自定义节点，支持 `kinds` / `primary` 全字段校验 |
| `kb_remove` | 移除自定义节点，或隐藏内置节点及其子孙 |
| `kb_learn` | 沉淀自定义经验卡；强制 `evidence`、`trigger ≥ 2`、`trust=observed`、`outcome=null` |
| `kb_outcome` | 记录卡片使用结果 `helpful: true/false`（可附 `note`） |
| `kb_trust` | 调整有效信任等级；升级需有 helpful 反馈或 `reason` 写明复核依据 |
| `kb_lint` | 体检门禁：节点/卡片 schema、词表、引用、证据定位、重复 trigger 等 |
| `kb_stats` | 节点/卡片/信任分布/outcome 计数与数据文件路径 |
| `kb_reload` | 重新从磁盘加载知识库数据（不重载插件代码） |

## 使用建议

- 症状排查先 `kb_recall "<现象/报错原话>"`；找背景资料再用 `kb_tree` + `kb_context`。
- 引用卡片前看 `trust` 与 `evidence`：`observed` 是未验证经验，在结论里明确标注。
- 新经验用 `kb_learn` 入库，`evidence` 要带路径/URL/日期/行号/实测输出等可核验定位；`trigger` 至少 2 个、避免泛词。
- 反馈用 `kb_outcome {id, helpful}`；确认有效后用 `kb_trust` 升级并写明依据。连续 2 次 harmful 会自动降一级 trust。
- 调用日志 `usage.jsonl` 只在本机记录：`at`、`ts`、`source`、`pid`、`tool`、`ok`、`ms`，检索类带 `args.query` 与 `hits`。不记节点正文/卡片 evidence，不进入 MCP 指令或工具返回。

## 开发与测试

```bash
node --check server/index.cjs
node test/smoke.mjs
```

`test/smoke.mjs` 启动真实 MCP stdio 子进程，用临时数据验证 15 个工具、召回/上下文、`kb_lint`、写入生命周期、信任自动降级、调用日志静默与损坏数据 fail-closed，不会写入 `data/` 下的示例数据。

## 目录

- `server/index.cjs`：零依赖 MCP stdio server
- `scripts/setup.mjs`：生成本机可用的 `cordis.patch.yml`
- `cordis.patch.example.yml`：手动配置示例
- `data/`：最小示例知识库（`kb.json`、`memory-cards.json`、`facets.json`）
- `locale/`、`icon.svg`、`docs/`：DSH 插件展示资源与文档
- `test/smoke.mjs`：冒烟/回归测试
- `.github/workflows/ci.yml`：GitHub Actions 测试

## 许可

MIT © 2026 netscapkdjfjjd。见 [LICENSE](LICENSE)。
