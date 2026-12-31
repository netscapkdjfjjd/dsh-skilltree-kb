![分层知识库按任务按需加载示意图](preview.svg)

# 技能树知识库（SkillTree KB）

把项目经验、排障手册与资料整理成五级技能树 + 经验卡，通过本地 MCP 按需交给模型，避免一次性灌入整库。server 版本 1.2.2，共 15 个工具。

## 设计

- **五级结构**：L0 总纲 → L1 领域 → L2 子领域 → L3 引擎/技术 → L4 项目/工具 → L5 机制/例程（最多 6 段路径）。
- **节点**：`id`、`title`、`summary`、`tags`、`content`、`refs`、`requires`、`kinds`、`primary`、`children`。
- **经验卡**：`trigger → symptom → cause → fix → invalid_when → evidence → trust → outcome`，面向症状排查。
- **检索**：中文 2-gram + 英文/变量 token；`kb_context` 返回文本受 UTF-8 字节硬上限约束，头部、命中块与前置依赖全部计入。
- **本地优先**：数据全部在本机 JSON 文件中；无网络调用、无第三方依赖。

## 数据与写入

- 内置数据只读：`kb.json`、`memory-cards.json`、`facets.json`；所有写入进入 `user-nodes.json`、`user-cards.json`、`outcomes.json`。
- `kb_update` 修改内置节点写 `overrides`，修改自定义节点直接更新 `user.nodes`；旧版本遗留的、指向自定义节点的无效 `overrides` 会被体检告警，用 `kb_update` 重新保存即可清理。
- 写入前对目标文件做 JSON 合法性检查；读取失败或 JSON 损坏时明确报错，拒绝覆盖原文件。
- 新卡默认 `trust=observed`，`evidence` 必须含可核验定位；连续 2 次 harmful 自动降一级有效 trust 并在 `outcomes.json` 留痕，人工复核升级后重新累计。
- 详细字段见 [DATA_FORMAT.md](DATA_FORMAT.md)。

## 调用日志

每次 MCP 工具调用静默追加到 `KB_USAGE_FILE`（默认 `KB_DATA_DIR/usage.jsonl`）：

```json
{"at":"2026-12-31T05:58:27.772Z","ts":1798696707772,"source":"mcp","pid":24492,"tool":"kb_recall","ok":true,"ms":4,"args":{"query":"time_scale 设 0 后卡肉恢复不了","limit":2},"hits":2}
```

- 只记工具名、query/id/title 摘要、命中数、ok、耗时；不记节点正文与卡片 evidence。
- 不进入工具返回、MCP instructions 或对话上下文。
- 日志文件打不开或写入失败时静默忽略，不影响工具结果。
- 该文件是本地运行期数据，不同步；删除后重新累计。

## 工具一览

| 工具 | 用途 |
| --- | --- |
| `kb_recall` | 按症状/任务/触发词召回经验卡（症状排查主入口） |
| `kb_context` | 按主题返回命中节点 + 前置依赖，受字节预算约束 |
| `kb_tree` | 看目录（depth / path） |
| `kb_query` | 按关键词列出命中节点 id 与摘要 |
| `kb_show` | 展开单节点全文 |
| `kb_facets` | 列出经验分面及各分面节点 id |
| `kb_add` | 新增自定义节点 |
| `kb_update` | 更新节点字段或覆盖内置节点 |
| `kb_remove` | 移除自定义节点或隐藏内置节点 |
| `kb_learn` | 写入经验卡（强制 evidence / trigger≥2 / observed） |
| `kb_outcome` | 记录 helpful / harmful 结果反馈 |
| `kb_trust` | 调整有效信任等级 |
| `kb_lint` | 体检门禁 |
| `kb_stats` | 规模、信任分布与数据文件路径 |
| `kb_reload` | 重新加载磁盘数据（不重载插件代码） |

## 安装与配置

1. 在 DSH 中启用插件前，先运行 `node scripts/setup.mjs` 生成本机路径配置（或手动复制 `cordis.patch.example.yml` 为 `cordis.patch.yml` 并替换路径）。
2. 插件通过 `@deepseek-ai/dsh-mcp-client` 以 stdio 方式启动 `server/index.cjs`；`KB_DATA_DIR` 指向你的知识库目录，省略时使用 `data/` 示例。
3. 改了 `server/index.cjs` 或 `cordis.patch.yml` 后，在 DSH 中重新启用插件；只改知识库数据可用 `kb_reload`。

环境变量：`KB_DATA_DIR`、`KB_USER_FILE`、`KB_USER_CARDS`、`KB_OUTCOME_FILE`、`KB_USAGE_FILE`、`KB_WORKSPACE`。
