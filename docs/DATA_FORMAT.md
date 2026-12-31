# 数据格式参考

`KB_DATA_DIR`（默认是插件的 `data/` 目录）下读取/写入以下文件。所有 JSON 使用 UTF-8；除 `usage.jsonl` 外，每个文件必须是一个 JSON 对象。

## `kb.json` — 内置节点树

```json
{
  "version": 2,
  "title": "我的知识库",
  "root": {
    "id": "root",
    "title": "根节点",
    "summary": "一句话说明",
    "tags": ["example"],
    "content": "正文",
    "refs": [],
    "requires": [],
    "kinds": ["general"],
    "primary": "general",
    "children": []
  }
}
```

- 节点 `id` 用 `/` 分段，最多 6 段；根节点固定为 `root`，子节点 id 以前缀路径组织（如 `game/engines/godot/my-project`）。
- 必填：`id`、`title`、`summary`、`content`、`kinds`（非空）；`primary` 必须属于 `kinds`。
- `requires` 只能引用已存在的节点 id；`refs` 支持本地相对/绝对路径与 `http(s)` URL。
- 受控 `kinds`：`game_specific`、`engine_specific`、`mod_dev`、`reverse`、`art`、`tooling`、`design_platform`、`general`。

## `memory-cards.json` — 经验卡

```json
{
  "version": 2,
  "schemaVersion": 2,
  "cards": [
    {
      "id": "example-card",
      "title": "示例经验卡",
      "scope": "tooling",
      "tier": "L1",
      "trigger": ["现象关键词一", "现象关键词二"],
      "symptom": "可观测到的现象",
      "cause": "根因",
      "fix": "可执行方案",
      "invalid_when": "失效条件",
      "evidence": "2026-12-31 实测输出或文件路径/URL/行号",
      "links": [],
      "trust": "observed",
      "outcome": null
    }
  ]
}
```

- 必填字段：`id`、`title`、`scope`、`tier`、`trigger`、`symptom`、`cause`、`fix`、`invalid_when`、`evidence`、`links`、`trust`、`outcome`。
- `trigger` 至少 2 个不同触发词；`scope` 取 `game_specific` / `engine_specific` / `mod_dev` / `reverse` / `art` / `tooling`；`tier` 取 `L1` / `L2` / `L3`。
- `trust` 取 `observed` / `validated` / `confirmed` / `reviewed`；新卡由 `kb_learn` 强制写入 `observed` 与 `outcome: null`。
- `evidence` 应包含可核验定位：路径或文件名、URL、日期、行号、实测/实机输出、日志等。
- `links` 为关联节点 id 数组，必须存在。

## `facets.json` — 分面名称（可选）

```json
{ "kinds": { "general": "通用总纲", "tooling": "工具链与环境经验" } }
```

缺失时服务端回退到内置分面名称表。

## 运行期文件

### `user-nodes.json`

```json
{ "version": 1, "nodes": [], "overrides": {}, "removed": [] }
```

- `nodes`：通过 `kb_add` 写入的自定义节点。
- `overrides`：对内置节点的字段级覆盖（只对内置节点生效）。
- `removed`：隐藏的内置节点 id（连带隐藏子孙）。

### `user-cards.json`

```json
{ "version": 1, "cards": [] }
```

通过 `kb_learn` 追加的自定义经验卡。

### `outcomes.json`

```json
{ "version": 1, "cards": {}, "trust": {} }
```

- `cards[id]`：`{ helpful, harmful, times, lastAt, helpfulStreak, harmfulStreak, notes? }`。
- `trust[id]`：`{ trust, reason, at }`，覆盖卡片原始 trust。

### `usage.jsonl`

每行一条 JSON，追加写入，例如：

```json
{"at":"2026-12-31T05:58:27.772Z","ts":1798696707772,"source":"mcp","pid":24492,"tool":"kb_recall","ok":true,"ms":4,"args":{"query":"...","limit":2},"hits":2}
```

- 字段：`at`（UTC ISO 时间）、`ts`（毫秒时间戳）、`source`（`mcp`）、`pid`、`tool`、`ok`、`ms`；检索类带 `args` 与 `hits`。
- 写入类只记 id/title/字段名等摘要，不记节点正文与卡片 evidence。
- 写入失败静默忽略，不影响工具返回；不进入模型上下文。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KB_DATA_DIR` | 插件 `data/` | 知识库数据根目录 |
| `KB_USER_FILE` | `KB_DATA_DIR/user-nodes.json` | 自定义节点文件 |
| `KB_USER_CARDS` | `KB_DATA_DIR/user-cards.json` | 自定义卡片文件 |
| `KB_OUTCOME_FILE` | `KB_DATA_DIR/outcomes.json` | 反馈与 trust 覆盖文件 |
| `KB_USAGE_FILE` | `KB_DATA_DIR/usage.jsonl` | 调用日志文件 |
| `KB_WORKSPACE` | — | 解析 `refs` 相对路径时的额外基准目录 |

## 失败处理

- `kb.json` 缺失或不是合法 JSON 时服务启动失败并输出明确错误。
- 任何可写数据文件（`user-*.json`、`outcomes.json`）JSON 解析失败时，服务/写入拒绝覆盖原文件，原字节保持不变。
- 写入使用同目录临时文件 + 原子重命名；写入失败会清理临时文件。
