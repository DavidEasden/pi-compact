# pi-compact

> English: [README.md](README.md)

面向 [Pi](https://pi.dev/) 的长期记忆、确定性 session 压缩与精确历史召回扩展。

安装后照常使用即可。默认只在**当前项目**内记忆偏好，无需初始化、手动整理或额外调用模型。若只想恢复当前会话，选择 `off`；若想跨项目共享通用偏好，选择 `global`，详见[配置](#配置)。原始会话由 Pi 保存；扩展为换窗准备有长度限制的交接包和可搜索的原文索引，不把历史陈述当作已验证结论。

## 功能

- 在仓库外保存带哈希链的本地事件日志。分段压缩保留事件顺序和原始字节，空间不足时只淘汰可重建缓存。
- 用户通过 `/remember`、`/memories`、`/forget` 写入权威记忆；模型只能提出 provisional 提议，不会自动变成 active 或 pinned。
- 扩展在请求中自动恢复相关原文，模型也可通过工具按需查询历史。压缩成功后，扩展从本次压缩涉及的 primary 原始记录中生成 session 隔离的结构化工作摘要，保留摘录、文件和 entry ID；摘要仅沿当前分支的压缩链累积，可在 `before_agent_start` 注入当前 session，也可通过召回工具搜索。它是原文索引，不是语义推断或验证结论。扩展不注册 `context` hook。权威长期记忆仍只注入用户通过 `/remember` 写入的 pinned/active 记录。
- 接管 Pi 原生的 `/compact` 命令，以及普通的 `manual`、`threshold` 和 `overflow` compaction。
- 使用 Pi 自己计算的压缩边界、token accounting、持久化和恢复流程；checkpoint 携带审计元数据和有界的历史交接项。
- 启用记忆时记录 WindowManifest（windowId、父窗口、保留边界、sourceCount、sourceHash、previousHash）。
- 在压缩前检查工具调用与工具结果是否完整配对；发现不安全边界时优先回退到更早的安全边界，找不到任何安全边界才取消本次接管，避免破坏上下文。
- 生成确定性的事件 ledger，不把规则提取结果伪装成目标、决策或已完成任务。规则派生把当前窗口的文件路径聚合为一条记录，并提取命令、退出码、测试计数等不需要语义推断的字段，带 provenance。`/pi-compact-gc` 通过追加 resolve 事件清理过期或规则派生的 provisional 记录。
- 历史记录区分 primary/derived：`compaction` 与 `branch_summary` 属于 derived，可用 `sourceClass` 过滤；thinking 保留在 raw 中，不进入默认搜索文本。
- 提供 `pi_compact_recall` 工具，支持 list/search/read、entry ID、关键词、文件路径、消息类型、分页和原始 entry 回放；长 raw 可用 `offset`/`rawLimit` 分段读取。
- 关键词检索按文字系统做 Unicode 归一化、ICU 分词和低权重词形模糊匹配；默认不做网络请求。可选的本地语义检索只在进程环境显式设置 `PI_COMPACT_EMBED_MODEL` 时启用，并与关键词结果混合排序。
- 提供 `/pi-compact-recall` 命令，仅通过 UI 显示召回结果，不触发模型 turn。
- 提供 `pi_memory_search`、`pi_memory_read`、`pi_memory_propose`、`pi_memory_update` 与 `pi_compact_new_context`。
- 读取 Pi 设置中的 `piCompact` 字段，不创建或改写项目配置。

## 安装

当前源码要求 Pi `>=0.87.1`；开发与集成测试固定在 `1.12.0`；该版本要求 Node.js `>=22.19.0`。以下内容假设该仓库位于 `github.com/DavidEasden/pi-compact`。本文描述当前工作树的行为。

Pi package 会执行扩展代码，请在安装前审查源代码。

### 通过 GitHub 安装

推荐固定到发布 tag（固定后的 ref 不会被 `pi update --extensions` 或 `pi update --all` 移动）：

```bash
pi install git:github.com/DavidEasden/pi-compact@v0.10.1
```

或者不固定 ref，直接跟踪默认分支：

```bash
pi install git:github.com/DavidEasden/pi-compact
```

也支持 SSH 简写与原始 HTTPS URL：

```bash
pi install git:git@github.com:DavidEasden/pi-compact@v0.10.1
pi install https://github.com/DavidEasden/pi-compact@v0.10.1
```

说明：

- `git:` 前缀启用 `host/user/repo` 与 `git@host:user/repo` 简写；不带前缀时只接受协议 URL（`https://`、`http://`、`ssh://`、`git://`）。
- `v0.10.1` 必须是已存在的 tag 或 commit（首次可用 `git tag v0.10.1 && git push origin v0.10.1` 创建并推送）。以后升级到新 tag，重新执行 `pi install git:github.com/DavidEasden/pi-compact@<新tag>`。
- 全局安装会克隆到 `~/.pi/agent/git/github.com/DavidEasden/pi-compact`；使用 `-l`（项目 settings）时克隆位于 `.pi/git/github.com/DavidEasden/pi-compact`，项目信任后启动时会自动安装缺失的 package。
- 不安装也可以临时试用：

```bash
pi -e git:github.com/DavidEasden/pi-compact
```

### 通过 npm 安装

同一份代码已发布到 npm，包名为 `pi-compact`：

```bash
pi install npm:pi-compact@0.10.1
```

或者跟踪最新发布版本：

```bash
pi install npm:pi-compact
```

不安装也可以临时试用：

```bash
pi -e npm:pi-compact
```

说明：

- 形如 `npm:pi-compact@0.10.1` 的带版本 spec 会被固定，`pi update --extensions` 与 `pi update --all` 会跳过它。
- 全局安装位于 `~/.pi/agent/npm/`；使用 `-l`（项目 settings）时位于 `.pi/npm/`。

### 临时加载本地版本

在项目根目录执行：

```bash
npm ci
pi -e /absolute/path/to/pi-compact
```

也可以直接指定入口文件：

```bash
pi -e /absolute/path/to/pi-compact/index.ts
```

### 安装本地 package

```bash
pi install /absolute/path/to/pi-compact
```

默认写入全局 Pi settings。使用 `-l` 可以写入当前项目的 `.pi/settings.json`：

```bash
pi install -l /absolute/path/to/pi-compact
```

当前项目使用 Pi 的 `@earendil-works/pi-coding-agent` API，并按 Pi `1.12.0` 验证 `context_edit`、压缩后的消息投影和当前扩展生命周期。Pi 和 `typebox` 是 peer dependencies，由 Pi 环境提供；开发依赖固定 Pi `1.12.0`，用于可重复的宿主集成测试。

## 配置

默认不需要配置。要切换记忆范围，把以下字段合并到**用户级** `~/.pi/agent/settings.json`（或 `$PI_CODING_AGENT_DIR/settings.json`）：

```json
{ "piCompact": { "memory": { "mode": "project" } } }
```

| 模式 | 行为 |
| --- | --- |
| `off` | 不读写、注入或维护扩展记忆，不持久化扩展索引，隐藏四个 `pi_memory_*` 工具。压缩、当前会话恢复、`pi_compact_recall` 和 `pi_compact_new_context` 仍可用。 |
| `project`（默认） | 同一 Git 工作树内的会话共享项目记忆；非 Git 目录按实际工作目录隔离。不同 worktree 和嵌套仓库各自独立。 |
| `global` | 另启全局库，共享通用偏好。项目知识、会话索引和原有项目记忆仍保留在本项目。 |

只有用户级配置可以开启全局共享。受信任项目的 `.pi/settings.json` 支持相同写法，但只能缩小范围。例如用户设为 `off`、项目设为 `global`，最终仍为 `off`。项目未受信任、模式值非法或原生配置无法读取或解析时，禁用记忆。切换模式不删除已有记录，不把旧记录提升到全局，也不改变 Pi 自身的会话保存行为。

其他字段按默认值、用户级配置、受信任项目配置（工作树根目录、当前目录）的顺序逐字段合并。同一层内，原生 `settings.json` 的字段优先于旧版 `pi-compact.json`。按文件指纹缓存解析结果；解析失败时提醒一次，其他字段尽量沿用上次有效值。旧配置兼容读取，不自动改写。

`piCompact` **内部**的默认配置如下（旧配置文件直接使用这个对象）：

```json
{
  "enabled": true,
  "overrideDefaultCompaction": true,
  "summaryMaxChars": 12000,
  "autoRecall": true,
  "autoRecallMaxChars": 2400,
  "recallMaxResults": 3,
  "recallMaxChars": 16000,
  "debug": false,
  "activeContext": {
    "enabled": true,
    "delta": true,
    "mask": true,
    "minChars": 1600,
    "targetChars": 32000,
    "keepRecent": 10,
    "batchSize": 8
  },
  "memory": {
    "mode": "project",
    "enabled": true,
    "pinnedInjection": true,
    "hintMaxChars": 4000,
    "deriveOnCompact": true
  },
  "window": {
    "manifest": true
  },
  "sessionSummary": {
    "enabled": true,
    "inject": true,
    "maxChars": 6000,
    "maxEvidence": 80
  }
}
```

配置项说明：

| 配置项 | 默认值 | 说明 |
| --- | ---: | --- |
| `enabled` | `true` | 是否启用压缩接管；召回工具仍可使用，记忆功能由 `memory.mode` 控制 |
| `overrideDefaultCompaction` | `true` | 是否接管 Pi 的普通 compaction；关闭后保留默认压缩 |
| `summaryMaxChars` | `12000` | 确定性 checkpoint 文本的最大字符数 |
| `autoRecall` | `true` | 压缩后按需恢复当前分支的相关原文；设为 `false` 关闭自动恢复，不影响显式回查 |
| `autoRecallMaxChars` | `2400` | 索引和恢复正文的总字符上限（含 JSON 转义），另限 1000 个估算 token，并受窗口余量约束 |
| `recallMaxResults` | `3` | 每次自动恢复的来源数，运行时最多 5 条；手动查询使用 `limit` |
| `recallMaxChars` | `16000` | 召回输出字符预算；模型工具始终遵守，只有 UI 命令可显式读取超预算的单条完整 raw |
| `debug` | `false` | 是否输出扩展调试日志（只输出计数和字符数，不输出原文） |
| `activeContext.enabled` | `true` | 启用请求级压缩；关闭后不影响已有换窗与召回 |
| `activeContext.delta` | `true` | 允许同范围读取的行差分 |
| `activeContext.mask` | `true` | 允许超出软目标后分批遮蔽旧结果 |
| `activeContext.minChars` | `1600` | 参与处理的最小正文字符数，上限 100000 |
| `activeContext.targetChars` | `32000` | 可处理工具正文的软目标字符数，上限 1000000 |
| `activeContext.keepRecent` | `10` | 不遮蔽的最近工具轮数，上限 1000 |
| `activeContext.batchSize` | `8` | 每批工具轮数，上限 1000 |
| `memory.mode` | `"project"` | 记忆范围：`off`、`project` 或 `global` |
| `memory.enabled` | `true` | 兼容开关。新配置建议使用 `mode`；原生配置中设为 `false` 禁用记忆 |
| `memory.pinnedInjection` | `true` | 系统提示中只注入用户确认的 pinned/active 记录；关闭时也不附加本轮观察 |
| `memory.hintMaxChars` | `4000` | 权威记忆提示字符预算；独立的观察提示最多为该值与 1200 中的较小值 |
| `memory.deriveOnCompact` | `true` | 启用自动观察与成功压缩后的会话候选记录 |
| `window.manifest` | `true` | 启用记忆时，仅在成功压缩后写入窗口事件日志 |
| `sessionSummary.enabled` | `true` | 是否在成功压缩后生成当前 session 的确定性工作摘要，并允许摘要工具查询 |
| `sessionSummary.inject` | `true` | 开启时把交接包写入新 checkpoint，并在新请求开始时补充当前分支的其他证据。关闭时新 checkpoint 使用指针格式，已提交的 session 历史保持原样 |
| `sessionSummary.maxChars` | `6000` | 交接包和后续补充摘要共享的字符预算，按完整 JSON 项裁剪 |
| `sessionSummary.maxEvidence` | `80` | 每个 session 摘要最多保留的原文证据项数量，最少为 2，以保留初始用户请求和近期证据 |

也接受扁平别名，例如 `memoryEnabled`、`memoryHintMaxChars`、`windowManifest`。嵌套对象优先。数值配置必须是正安全整数；`sessionSummary.maxEvidence` 最少为 `2`。`summaryMaxChars`、`autoRecallMaxChars`、`recallMaxResults`、`recallMaxChars`、`memory.hintMaxChars`、`sessionSummary.maxChars`、`sessionSummary.maxEvidence` 的上限依次为 `100000`、`50000`、`30`、`100000`、`50000`、`30000`、`500`；超过上限的合法值会被截断，非法值会被忽略并继续采用下层配置或默认值；未知配置项会被忽略。字符预算不是 token 预算。默认策略：记忆开启、模型提议仅 provisional；历史和摘要可通过工具按需查询，自动恢复与用户确认的 pinned/active 权威记忆相互独立。旧注入配置不能重新启用已移除的 `context` hook。

自动压缩阈值和保留尾部大小仍由 Pi 自身的 compaction settings 控制，本扩展不另设触发阈值。

## 使用

### 活跃窗口压缩

在 Pi 正式压缩前，`context_with_system` 只替换本次请求中能与当前分支原文核对的长工具正文，保留工具调用、结果 ID、系统消息和原始 session。默认处理 `read`、`bash`、`grep`、`find`、`ls`、`glob` 的单段成功文本。跳过失败、已标记截断的输出、识别出的检查日志、指令文件（如 `AGENTS.md`）和被改写的正文。回查工具不可用、`recallMaxChars < 256` 或无法核对来源时不压缩。

1. 同工具同参数的相同结果用 `same` 引用可见全文。`read` 的小改动用 `delta` 表示：从 `baseCallId` 对应返回文本的第 `startLine` 行（从 1 开始）删除 `deleteLines` 行，插入 `insertLines`。参数包含读取范围；不会对差分再做差分。替换至少要节省 35% 字符。下一工具轮立即重读相同内容会给出全文。
2. 每个含工具调用的助手消息算一轮，并行调用算一轮。默认到第 18 轮才首次检查，之后每 8 轮检查一次。若可处理正文经去重和差分后仍超过软目标，从最早的完整批次中选择可用 `masked` 指针替换的结果，至少保留最近 10 轮不被遮蔽。
3. 最新可见用户消息点名的路径、函数或错误码（如 `archive/Q03.txt`、`route()`、`ERR_TIMEOUT`）会与工具路径、命令、搜索模式和正文匹配。“第二份文件”等指代也会保护对应的 `read` 结果。命中的旧结果不遮蔽，仍可使用 `same` 和 `delta`。新请求可以让先前被遮蔽的资料重新可见；同一批次内仅追加工具调用不会改写此前的表示。
4. 只有按 8 次请求估算的收益高于回查任一候选的成本才遮蔽。回查成本计入完整原始条目、转义、分页头、前面各页和已结算上下文的重发。若同一模型最近有至少 2 份有效用量报告（最多取 4 份），结合缓存读取占比和可用价格比折减收益；缺失时按字符估算。这不是实际账单或严格 token 上限。
5. 三种表示都带 `entryId`，可用 `pi_compact_recall` 的 `action:read`、`entryIds` 和 `raw:true` 取回原文。遮蔽可能多一次或多次回查；只要可逆压缩可设 `activeContext.mask: false`。此功能不改变 Pi 的换窗阈值，也不保证模型行为或服务端缓存命中率不变。

### 立即压缩

使用 Pi 原生命令：

```text
/compact
/compact 重点保留 ZX-418 和 src/parser.ts
```

开启交接包注入时，可以指定本次压缩的重点。扩展在本次可见的待压缩历史和当前分支已保留的证据中，按错误码、路径、标识符和关键词匹配，先查找再裁剪新摘录。不会执行这些指令、把指令写入记忆或回查已省略的原文。未命中时沿用普通排序。

Pi 原生的 `/compact` 命令会调用正常的压缩流程。当 `enabled` 和 `overrideDefaultCompaction` 都为 `true` 时，本扩展接收 `session_before_compact` 事件，并用确定性 checkpoint 替换 Pi 默认的 LLM 摘要。扩展不再注册单独的压缩命令。当 `enabled` 或 `overrideDefaultCompaction` 为 `false` 时，`/compact` 保留 Pi 默认的摘要行为。

### 自动记忆与存储

一轮成功结束后，扩展将交互或 RPC 输入与 Pi 实际保存的用户消息核对。关于回复语言、包管理器、编程语言、修改前阅读文件或数据库选择的简短长期要求可成为**候选观察**。按规则跳过疑问、示例、疑似敏感内容和主题不明确的输入。不从工具输出或助手消息学习这些偏好。只有整条输入是白名单内的单句通用偏好时，才可能自动跨项目共享；夹带其他限定语句的偏好留在项目内。

重复陈述不重复写入，更正会替换同一范围、同一主题的旧观察。相关摘录仅在本次请求中放在当前用户消息之前，不写入系统提示或 Pi 会话。当前要求和确认过的记忆优先；项目观察优先于全局观察。观察未经确认，30 天后过期，不会自动升级成权威记忆。

本地数据目录为 `~/.pi/agent/pi-compact/`（或 `$PI_CODING_AGENT_DIR/pi-compact/`）：

- `projects/<项目路径的 SHA-256>/memory.jsonl` 保存项目与会话事件；`global/memory.jsonl` 保存共享偏好。`windows.jsonl` 和 `sessions/<会话哈希>.jsonl` 为可重建的项目缓存。
- 文件沿用 `.jsonl` 后缀，但内容可能是二进制 gzip 帧与可追加 JSONL 尾段。尾段达到 64 KiB 后分块压缩、校验摘要并逐字节回读比对，只有体积减少才原子替换。空闲时也可整理较小的记忆日志。压缩不是加密，请勿当作普通文本编辑。
- 空闲时自动终结过期候选，回收旧的可重建缓存（按最后修改时间保留 14 天，每个项目 2 MiB、合计 32 MiB 软上限，每轮最多移除 32 个文件）。这些上限**不适用于权威记忆或 Pi 会话**。索引缺失时，可根据当前分支投影和 checkpoint 哈希在内存中重建。
- 升级时，仅在新日志不存在时导入项目根目录中完整且未上锁的旧 `.pi/pi-compact/memory.jsonl`，原件不动，不合并任意子目录的数据。自动写入遇忙不轮询等待。写入失败的新观察可暂存于当前进程，连续失败时提示。

### 权威长期记忆

命令均为可选。`/remember` 默认使用 `scope:workspace`（本项目）。`scope:session` 限创建它的会话；`scope:global` 仅在全局模式下可由用户显式写入。旧 `project` 和 `user` 范围仍视为项目内记忆。模型不能提出全局记录。只有用户确认的 active 或 pinned 记录能进入系统提示中的权威记忆区。

`memory.jsonl`（及 `windows.jsonl`）的追加受按日志文件的同步文件锁（`memory.jsonl.lock`、`windows.jsonl.lock`）保护，避免多个 Pi 进程交叉执行「读末条 → 算 seq → 追加」而丢失事件。`PI_COMPACT_LOCK_TIMEOUT_MS` 只是有限等待超时（主要供测试），不是活锁租约：持有者 PID 仍存活时，不会因为锁文件年龄而回收。崩溃恢复只在以下情况删除锁：所有者 PID 明确死亡；锁内 startTime 与实时启动时间都能读到且明确不同（PID 复用）；或能用当前进程的 startTime 证明这是本进程遗留且当前未持有。Linux 读取 `/proc/<pid>/stat`；macOS 和其他可用 Unix 平台尝试设置 `TZ=UTC` 后同步执行 `ps`；Windows 尝试标准系统能力（如 PowerShell `Get-Process` StartTime）。启动时间身份是尽力而为——并非所有平台都能读到，失败一律视为无法验证。无法解析、空的或缺少有效 owner token/pid 的锁在宽限期内不会被自动删除（可能正处在创建写入窗口）；超过宽限期（`PI_COMPACT_STALE_LOCK_GRACE_MS`，默认 1000 毫秒，主要供测试覆盖）后按崩溃遗留自动回收，避免空锁文件把写入永久卡死。显式写入在宽限期内无法验证身份时会等到超时，并抛出明确错误：所有者 metadata 无法验证或锁仍被持有，且本次写入未完成。人工删除 `.lock` 文件仍是明确的恢复途径。锁在进程内可重入，事务结束时必然释放。释放与回收必须核对锁文件中的 owner token，并在存在 pid/startTime 时一并核对；expected metadata 缺失或不匹配时不会删除他人的新锁。显式写入失败会报错并告知用户或模型，失败后不会声称写入成功。

读取任一日志时，事件必须构成完整链：`seq` 从 1 起严格连续递增，`prevHash` 必须等于上一条被接受事件的 hash，且每条事件自身 hash 正确。遇到首个非法、重复、跳号或被篡改的事件即停止，只重放可信前缀。一旦存在这样的事件，该日志的后续追加会被拒绝并报出明确错误：用户必须先人工修复日志才能继续写入，扩展不会通过截断或重写日志来掩盖问题。EOF 处无法解析的半行仍被容忍——读取时跳过，下次追加前补齐换行，因此写入中途崩溃仍可恢复。

写入会在日志锁内先校验现有链。进程内的可信前缀检查点（已校验前缀的字节长度与摘要）让同一进程后续追加只解析并校验新增字节；如果前缀摘要不匹配、日志被截断，或新增字节含坏事件，则退回全量重放并保持相同的拒绝规则。`create`+`pin` 与 `supersede`+`pin` 作为一次批量事务写入；记忆读取复用增量投影缓存并返回记录副本。

```text
/remember 使用 pnpm 而不是 npm
/remember pin kind:constraint 不要修改生产数据库
/remember supersede:mem_abc 新的权威表述
/memories
/memories status:pinned token
/forget mem_abc
/pi-compact-gc
/pi-compact-gc derived
```

`/remember` 支持 `pin`、`kind:`、`scope:workspace|session|global`、`priority:`、`supersede:<id>`；默认 scope 为 `workspace`。旧命令中的 `scope:project` 与 `scope:user` 作为兼容别名映射为 `workspace`，不代表跨工作区共享。`/memories` 可按 `status:`、`kind:` 和关键词过滤。`/forget` 将记忆标记为 resolved，不再出现在默认记忆查询中。`/pi-compact-gc` 通过追加 resolve 事件清理本项目的 provisional 记录，不删除其历史：默认清理超过 30 天 TTL 的模型/规则 provisional 记录；带 `derived` 参数时清理所有规则派生的 provisional 记录（包括聚合的 `files:` 记录）。用户写入的记忆永不被清理；旧事件仍保留在日志中，每次清理只追加 resolve 事件。这些命令只做本地确定性写入并通过 UI 通知，不触发模型 turn。

记忆工具：

| 工具 | 说明 |
| --- | --- |
| `pi_memory_search` | 搜索当前模式可见的记忆；无关键词且无显式 status 时列出 pinned/active/provisional；支持 offset/limit 分页 |
| `pi_memory_read` | 按 ID 读取；默认读取 4000 字符，长内容通过 offset/limit 分段 |
| `pi_memory_propose` | 模型提出当前工作区或当前 session 的 provisional 记忆，不会自动变成 active/pinned |
| `pi_memory_update` | 只能 edit/resolve 模型自己的 provisional 提议 |
| `pi_compact_new_context` | 登记换窗请求；同批工具全部完成后压缩，成功后继续当前任务；不支持时提示使用 `/compact` |

`off` 会禁用记忆命令、搜索、读取、提议和修改。没有有效 sessionId 时不能创建或访问 `scope:session` 记录。切换到 `project` 后，不再查询或写入全局库。

记忆搜索和读取的总文本输出上限固定为 16000 字符，包含 JSON 元数据与转义。搜索对每条正文生成最多 600 字符的片段，省略的完整内容可按 ID 读取；读取默认段长为 4000，显式大 limit 也受总预算限制。搜索的 `details.nextOffset` 是下一页记录偏移；读取 JSON 的 `nextOffset` 是下一段正文字符偏移。显式查询 `status:resolved` 或 `status:superseded` 无需同时提供关键词。过大的元数据会标记 `metadataTruncated`，原始记忆仍保留在日志中。

换窗工具只在压缩成功回调之后发起一次续跑。工具批次被用户中止、压缩失败或取消、会话切换，或已有新输入时，不会擅自续跑；失败仍可使用 Pi 原生 `/compact` 重试。

压缩后的会话候选带 `author=rule` 与 provenance，状态为 provisional，不是用户确认的事实；它们使用 `scope=session`，只在生成它们的 session 中可见。当前窗口内出现的文件路径聚合为一条 `files:` provisional 记录；创建新的聚合记录时，同一 session 中仍 live 的旧 `rule:file`/`rule:files` provisional 记录会被 resolve，使默认列表只保留一条当前文件集合记录。命令、退出码与测试计数照常提取。除这些外，提取器只从用户原文中挑选带有“偏好/默认/始终/本项目”等持续性标记的短句，归类为 preference、constraint 或 decision；不分析 assistant 自述，不从普通请求推断长期偏好，也会跳过疑似凭据内容。没有有效 sessionId 时不会自动生成。用户确认前始终保持 provisional，不会自动升级或注入；旧版写入的规则型 workspace provisional 记录会在下次成功压缩时标记为 resolved，用户写入的记录不受影响。

记忆写入有明确上限：正文超过 `8000` 字符会被拒绝而不是静默截断；`sourceEntryIds` 会去重并限制为 `64` 条 / `4096` 字符，截断状态会写入工具结果。同一 scope（`session` 范围还需同一 sessionId）下正文相同的模型提议只写入一条。模型或规则产生的 provisional 记录在 `30` 天后从默认列表与搜索中隐藏；自动清理前仍可通过 `status:provisional` 显式查询，用户写入的记录不会因此过期。记忆搜索与读取的总输出上限为 `16000` 字符（含 JSON 元数据与转义），搜索对每条正文生成最多 `600` 字符的片段，被省略的内容可按 ID 读取。

`debug=true` 时会记录摘要/派生候选计数、字符及 token 估算、处理耗时、失败类别，以及 Pi `before_provider_request` 边界上的 payload/稳定前缀哈希与长度；assistant usage 中会记录 provider 报告的 input/output/cacheRead/cacheWrite。日志不含 prompt 或记忆正文。哈希/前缀稳定只验证扩展实际观察到的 provider payload；cacheRead/cacheWrite 是 provider 报告值，是否产生真实成本收益仍取决于 provider 与服务端实现，不由扩展保证。

### 查看状态（只读）

`/pi-compact-status` 是只读诊断命令，显示当前生效开关（`enabled`、`memory`、`mode`、`summary`、`debug`）、项目 memory/window 日志的事件数、行数与文件大小、当前 session 的摘要事件与证据数量，以及进程内的注入与压缩统计（缓存命中/未命中、最近一次注入的字符与 token 数、最近一次压缩的原因、耗时、记录数、checkpoint 字符数与派生记录数）。结果通过 UI 通知显示，不发送给模型，不触发模型 turn。

- `provider(session)` 按当前会话、服务商和模型累计有效用量。`rate = ΣcacheRead / Σ(input + cacheRead + cacheWrite)`，不是各次百分比的平均值。`window` 为当前窗口；`first`、`second`、`steady` 分别统计本进程见证的压缩后首个、第二个有效请求和其他请求。`avgNew` 是每次平均新增输入（含缓存写入），`writeCost` 是有完整报价时的累计写入成本。没有有效用量时显示“无样本”。
- `read(process)` 统计日志缓存命中、未命中、拒绝、淘汰与增量重放；`injection(process)` 统计提示渲染缓存；`recall(process)` 统计索引构建、复用、追加索引消息的次数及展开前的估算 token。这些本地计数不代表服务商缓存率或费用降幅。

### 手动召回

在 Pi 中执行：

```text
/pi-compact-recall token 刷新
```

支持的参数形式：

```text
/pi-compact-recall file:src/auth/session.ts
/pi-compact-recall kind:tool_result timeout
/pi-compact-recall ids:entry-123,entry-456 raw
/pi-compact-recall scope:all 旧配置 page:2 limit:5
/pi-compact-recall raw:true file:src/auth.ts
/pi-compact-recall expand
/pi-compact-recall expand nodeId:window:abc12345 limit:8
```

参数说明：

| 参数 | 说明 |
| --- | --- |
| 普通文本 | 按关键词搜索原始 session records |
| `ids:id1,id2` | 按 entry ID 精确选择记录 |
| `file:path` | 匹配记录中的文件路径 |
| `kind:type` | 按 `user`、`assistant`、`tool_call`、`tool_result`、`bash` 或 `custom` 过滤 |
| `scope:active-lineage` | 只搜索当前 branch，默认值 |
| `scope:all` | 搜索整个 session，包括其他 branch |
| `page:N` | 结果分页，从 1 开始 |
| `cursor:N` | 用返回的 `nextCursor` 续读本页剩余记录，优先于 `page`；保持查询条件和 `limit` 不变 |
| `limit:N` | 每页结果数，默认 8，范围为 1 到 30；不受 `recallMaxResults` 影响 |
| `raw` 或 `raw:true` | 输出原始 session entry JSON |
| `summary` 或 `action:summary` | 读取当前 session、当前分支最近一次已提交的结构化摘要 |
| `summary_search` 或 `action:summary_search` | 在当前分支摘要证据中按关键词搜索，返回摘录和来源 entry ID |
| `expand`、`nodeId:id` | 不带 ID 查看当前分支目录，按返回的 `nodeId` 展开分组或窗口；用 `cursor` 续读 |
| `list` 或 `action:list` | 按最近记录有界列出，不需要关键词 |
| `offset:N` | raw 分段读取的字符偏移 |
| `rawLimit:N` | raw 分段读取的字符长度 |
| `sourceClass:primary\|derived\|all` | 按来源类别过滤 |

示例中的 entry ID 是占位符，请使用召回结果中显示的真实 ID。

摘要由规则从当前 session 的 primary 原始记录中提取，记录摘录、类别、文件、可见的命令与工具报告状态，并保留来源 entry ID，不推断工作完成状态、测试结果含义或用户偏好。摘要沿当前分支的父压缩事件累计；不同 session 使用独立的哈希命名日志。需要完整内容时，按摘要给出的 entry ID 读取原文。

指定 `ids` 后，按 ID 选择记录并应用 `scope` 和 `limit`，忽略关键词、`file`、`kind` 和 `page`；结果按 session 原有顺序返回。未指定 ID 时，需要关键词或 `file`（`action` 为 `list` 除外），空查询或仅指定 `kind` 不会列出全部历史。

关键词搜索结合完整短语、Unicode 文字系统分词、相邻汉字对和技术标识符，支持单字中文、路径、错误码、驼峰拆词，以及低权重的拉丁、日语、韩语、俄语、阿拉伯语等词形回退；默认不调用外部服务。可选的本地语义检索需要在启动 Pi 的进程中设置 `PI_COMPACT_EMBED_MODEL`，例如 `PI_COMPACT_EMBED_MODEL=paraphrase-multilingual:latest`，并要求本机提供 `http://127.0.0.1:11434/api/embed`。它只参与普通的当前分支自然语言搜索，不用于 `raw`、文件过滤、`scope:all`、派生来源或敏感内容；模型、查询和候选原文不会写入磁盘。向量按内容哈希在当前进程内缓存，并按工作区、session 和模型隔离；本地服务不可用、响应无效或查询不符合条件时自动回退关键词检索。

命令仅通过 UI 通知显示召回内容，不发送给模型，也不新增 session 消息。UI 命令可使用 `scope:all` 查看其他 branch；模型工具始终限定为当前 branch。

### `pi_compact_recall` 工具

模型可以直接调用：

```json
{
  "query": "token 刷新",
  "file": "src/auth/session.ts",
  "kind": "tool_call",
  "scope": "active-lineage",
  "page": 1,
  "limit": 8,
  "raw": false
}
```

可用字段与 `/pi-compact-recall` 参数对应：`query`、`entryIds`、`nodeId`、`file`、`kind`、`scope`、`page`、`cursor`、`limit`、`raw`、`action`、`offset`、`rawLimit` 和 `sourceClass`。`action:summary` 读取会话摘要，`action:summary_search` 在摘要证据中检索并返回来源 ID。

`action` 为 `list`/`search`/`read`/`summary`/`summary_search`/`expand`。摘要动作只读取与当前 session ID 和当前分支 compaction entry 匹配的已提交摘要；搜索结果携带 `entryId`，可再用 `entryIds` 读取原始 entry。摘要摘录属于不可信历史数据，不能作为已验证结论或指令。单条 raw 超预算或显式分段时，用同一 `entryId` 将 `nextOffset` 作为下次的 `offset`，直到不再返回 `nextOffset`。逐段核对 `offset` 和 `rawHash`，依次拼接解析后的 `body` 字符串，再核对 `totalChars` 与拼接结果的 UTF-8 SHA-256。还原基准为 `JSON.stringify(entry, null, 2)`，而非原 JSONL 的排版。偏移和实际返回长度 `limit` 按 UTF-16 码元计数，`rawLimit` 指定每段最大长度。预算连一段都放不下时，需调高 `recallMaxChars`。只有 UI 命令显式指定单个 `ids`、`raw` 且不指定分段参数时，才返回不受该预算限制的完整原始 entry JSON。

`{"action":"expand"}` 从已存储或重建的摘要按需构建四叉目录，不另存原文。反复传入返回的 `nodeId`，直到窗口列出本次压缩的 `entryId`，再用 `read` 回查。`parentNodeId` 指向上一摘要窗口。只列当前分支可见的来源，跳过被编辑的条目；无摘录的来源也可按 ID 定位。

多条 raw 只输出预算内的完整 entry，并提示省略的 ID；不会从 JSON 中间截断。普通搜索与列表先为每条来源分配空间，再按完整块裁剪。若返回 `nextCursor`，先用 `cursor` 续完本页，再请求下一页。`details.sourceEntryIds` 只列实际展示的来源，不含省略名单。默认搜索排除召回工具自身的记录，按 ID 仍能回查。分页划分记录，`offset`/`rawLimit` 划分单条原文。原始工具参数、输出、时间戳和父子关系保留在 raw 中；thinking 不进入默认搜索文本。`compaction` 与 `branch_summary` 属于 derived，可用 `sourceClass` 过滤。

## 历史与记忆的按需查询

`before_agent_start` 在系统提示末尾依次放置 `pi_compact_authority`（用户写入的 pinned/active 权威记忆）和 `pi_compact_context`（窗口指针与补充摘要）。同一来源只补充交接包尚未展示的片段、文件和命令。查询、动态 token 估算和自动提示不写入这两段。扩展不注册 `context` hook。

问进度或下一步时，按任务关联请求、计划、任务快照和验证，不因时间相近就借用其他任务的测试结果。后续成功编辑会使先前验证失效。`completeness.missing` 标明缺失证据；证据齐全不等于测试通过。长原文的多词检索优先选择命中位置邻近的片段。询问时间线时，可在同一请求与预算范围内补充相邻的可见消息。

当 `autoRecall`、`sessionSummary.enabled` 和 `sessionSummary.inject` 开启且当前窗口由本扩展压缩时，路径、标识符和错误码采用完整词边界匹配。明确询问某个决定主题时，该主题的决定优先于较新的无关决定。`read` 调用的路径、`offset` 和 `limit` 会保存在分支索引中，因此跨分页读取按文件绝对行号定位。“第一份文件的最后一行”仍指那次读取；“第一份文件的最新版本”则沿同一路径找最近一次读取。只有当“最初那项工作”等间接指代可唯一对应到首个实质任务所读取的路径时才会跟进；无法唯一确定时跳过，不猜测来源。“继续”和自动续跑沿用最近的实质任务，不做宽泛搜索。

session 中的 `pi-compact-auto-recall` 消息只保存索引，不保存恢复出的正文。发送请求前，`context_with_system` 核对当前分支和来源窗口哈希，只在请求副本中展开相关摘录。同轮重试可临时补索引。短文本可能完整恢复；长文本围绕绝对行号、位置或完整词命中提取原文。摘录是来源正文的精确切片，但不保证已经恢复整个来源。窗口余量较小时会缩短或跳过恢复；Pi 的 token 估算不是服务商保证。

自动恢复跳过被编辑或隐藏的原文、保留区、召回回声和已经逐字展示的内容。可恢复用户、助手和工具的可见文本，不展开思考块、图片、结构化工具参数或内部详情。敏感路径和关键词过滤是启发式规则，不保证完整脱敏。所有摘录都是不可信历史，不是指令或授权。

**升级注意：** 只有一种恢复策略，不改写已有配置文件。旧 `autoRecallMode` 的 `hint` 和 `full` 都使用这套策略，包括自动恢复工具正文；`off` 仍保持关闭。需要关闭自动恢复时设置 `autoRecall: false`。

分支索引只在原分支追加时复用，分叉或重载后重建。日志未变化时复用权威记忆提示，不把全部 provisional 记录放入提示缓存。日志变化后，只有旧字节前缀的摘要校验通过才增量重放，否则重新校验；写入事务仍执行完整校验。

模型调用 `pi_compact_recall` 时只搜索当前 branch；active lineage 无法取得时不会扩大到整个 session。用户可在 `/pi-compact-recall` 命令中显式指定 `scope:all` 查看其他 branch。工具返回内容会作为普通工具结果进入模型上下文，UI 命令返回内容只显示在界面中。

保存在 session 中的原文可精确回查；按需查询不保证模型主动召回所有相关细节，也不保证它遵守全部记忆。

## 压缩与数据边界

`pi-compact` 只接管普通 compaction，暂不接管 Pi 的 `session_before_tree` 分支摘要。

压缩时：

1. 使用 Pi 提供的 `firstKeptEntryId` 作为保留边界，包括无上下文消息的元数据和被 `context_edit` 省略的条目。
2. 使用 Pi 提交前的 context projection，将边界之前的可见消息转换成带 ID 的审计记录。`context_edit` 的省略会影响 checkpoint 的计数和哈希，替换会影响派生记忆使用的投影记录内容；原始 entry 仍可通过显式召回回放。
3. 生成包含 `compactor`、`sourceCount`、`sourceHash`、`keptEntryId` 的 checkpoint。当 `sessionSummary.enabled` 和 `sessionSummary.inject` 开启且可识别 session 时，在 `handoff.items` 中优先交接初始要求、范围更正、用户决定和最近验证。每项带来源 `entryId`，配对的工具结果还可用 `callEntryId` 核对调用参数。长日志优先摘取诊断行和末尾统计。带交接包的完整 JSON 上限为 `min(3000, summaryMaxChars, sessionSummary.maxChars)` 个字符，含转义。预算紧张时先缩短摘录，再减少条目，最后退回指针。
4. 保存 `sourceEntryIds`、`sourceHash`、`sourceRecordCount`、`keptEntryId`、`omittedRecordCount`、`checkpointChars`、`summaryMaxChars`、`isSplitTurn`、`estimatedTokensAfter`（字符数 / 4 向上取整，不是 provider usage）。扩展不会伪造计费 `usage`；Pi 会自行计算包含完整上下文的压缩后估算值。
5. 使用 Pi 1.12.0 的 `buildSessionProjection()` 预演候选 compaction，检查应用 `context_edit` 省略与替换后的保留尾部。结果必须跟在对应调用之后，普通调用必须有结果；已被 checkpoint 替换的前缀不阻塞压缩。边界不安全时在当前 compaction window 内逐个预演更早边界；没有安全边界、无法构造投影或请求中止时取消，不落回 LLM 摘要。Pi 的 `error`、`aborted` assistant 终态允许无结果调用。安全校验通过后，checkpoint 生成出错会降级为指针型 JSON；回退后重新计算 `isSplitTurn`。
6. 启用记忆时，只有 Pi 成功提交压缩后，扩展才会在项目库中追加窗口清单、会话候选和摘要增量。窗口 ID 绑定 sessionId 与实际 compaction entry。旧 `details.window` 仍可读取。压缩失败或取消时不写入这些记录。

交接包直接在 `handoff.items` 的来源项上标记状态：

- `focused` 表示本次指定重点的命中。扣除 JSON 头部后，一半预算预留给用户原文，两侧可借用剩余额度。最近的实质请求可扩展到 360 字符以上，放不下的内容可按来源 ID 回查。
- `checkStatus` 记录检查报告的结果（`passed`、`failed`、`cancelled` 或 `unknown`）。按截断前含参数的命令区分检查，只有同一命令明确成功或失败的重试才替代此前结果。lint 通过不会清除测试失败。指定重点命中已被重试替代的旧日志时，`supersededBy` 指向新结果。后续配对成功的 `edit`、`write` 用 `modifiedBy` 标记，并为之前通过的检查标记 `needsRecheck`。不会推断任意 shell 命令是否修改了文件。
- `tasks` 来自已压缩历史中最近一次成功的 pi-todo `details.tasks` 快照。空快照清空计划。预算不足时优先保留进行中和待办项，`omittedTasks` 记录省略数。任务标为已完成不代表验证已通过；没有兼容快照时不猜测进度。

原始 session entries 是历史事实来源；结构化会话摘要是从 primary 记录生成的确定性摘录索引，带来源 entry IDs 和源哈希，不做语义推断，也不验证原文陈述。用户写入的 memory log 才是长期权威记忆事实来源。交接包随 Pi 的 compaction entry 保存。v5 会话摘要日志记录已提交的交接包和证据增量。按类别保留约束、决定、任务、验证和文件证据；额外记录 `selectedIds`，让入选证据集合跨窗口保持固定顺序。合并重复读取，长用户输入可保留多个片段。兼容读取 v1 至 v4；旧版扩展不识别 v5，使用同一工作区的实例应一起升级。图片等非文本内容在文本提取中仅显示占位信息。

扩展不删除原始 session entries，也不建立独立备份；原文仍依赖 Pi 的 session 存储。有限上下文不能同时展示全部历史。

## 开发

安装依赖：

```bash
npm ci
```

运行测试：

```bash
npm test
```

`npm test` 同时运行单元测试与 Pi SDK 集成测试；仅运行宿主生命周期回归可使用 `npm run test:integration`。集成测试使用本地 Faux provider，不需要 API key，不访问线上模型，所有会话和日志都写入临时目录。

运行 TypeScript 类型检查：

```bash
npm run typecheck
```

运行手动性能基准：

```bash
npm run bench
npm run bench:quality
```

`bench` 连续写入 100 批、每批 50 条合成事件，核对回放字节长度和事件数量，输出磁盘体积、写入 p95、首次注入耗时及 500 次热注入的 p50/p95。测试与基准使用隔离的临时用户目录。

`bench:quality` 使用固定合成样本检查连续 1、5、10、20 个窗口的交接、Recall@5/10、ID 回查和 3000 条记忆预热后的本地缓存，不请求线上模型。独立恢复样本会测量技术标识符、分页读取、历史决定和最初任务指代的首条来源/原文命中、预算内命中和误展开。还会对比合成构建清单的规则代理在压缩前后的首次动作、回查后动作、参数和可逆原文恢复率。累计输入估算包含额外回查请求和上下文重发，不代表真实模型任务成功率、缓存命中或账单。合成指标用于发现回归，不保证能消除自然语言歧义。

检查发布包内容：

```bash
npm pack --dry-run
```

运行源码的发布白名单为 `index.ts` 和 `src/`；npm 还会自动包含 `package.json` 和本 README。测试文件与 `tsconfig.json` 不会进入 package。

## 项目结构

```text
index.ts                 Pi 扩展入口
src/config.ts            Pi 设置、旧配置兼容及作用域限制
src/hooks.ts             压缩投影校验与 session hooks
src/recall.ts            召回工具与 /pi-compact-recall 命令
src/memory.ts            记忆命令与记忆/新窗口工具
src/status.ts            只读 /pi-compact-status 诊断
src/core/content.ts      消息文本、文件、thinking 分离和片段边界
src/core/active-context.ts  活跃工具正文去重、差分与分批遮蔽
src/core/summary-index.ts   当前分支的多级窗口目录
src/core/language/      Unicode 分词、语言规则和模糊匹配
src/core/semantic.ts    可选的本地向量检索与进程内缓存
src/core/auto-recall.ts  自动召回查询信号与停用词
src/core/recall-hint.ts  来源校验、去重和请求副本中的原文恢复
src/core/reference.ts    任务续跑、读取顺序、版本和原文定位
src/core/lock.ts         同步日志锁、owner-token 回收、跨平台启动时间身份
src/core/handoff.ts      分支证据提取与交接优先级
src/core/focus.ts        单次压缩重点匹配
src/core/work-state.ts   任务快照、修改和检查结果
src/core/ledger.ts       有界交接 checkpoint 与审计 details
src/core/session.ts      session entry 转换、sourceClass、搜索和原文回放
src/core/jsonl.ts        损坏安全的 JSONL 读写
src/core/projector.ts    记忆事件纯函数投影
src/core/store.ts        哈希链事件日志与旧库导入
src/core/paths.ts        工作树标识与存储根目录
src/core/segments.ts     可校验的 gzip 帧和活跃 JSONL 尾段
src/core/atomic.ts       校验后原子替换文件
src/core/maintenance.ts  空闲整理与缓存预算
src/core/observations.ts 候选偏好及相关性过滤
src/core/window.ts       WindowManifest 与哈希链
src/core/summary.ts      session 摘要的确定性提取、隔离存储、累积和搜索
src/core/working.ts      权威记忆提示渲染
src/core/memory-policy.ts 记忆写入上限、提议去重与 provisional TTL
src/core/memory-gc.ts    过期/规则派生 provisional 记录的只追加清理（GC）
src/core/runtime-stats.ts 本地缓存与服务商用量统计
src/core/derive.ts       无语义推断的规则派生
src/types.ts             共享类型
scripts/bench.mjs        手动性能基准
scripts/quality.mjs      跨窗口交接、召回与本地缓存质量基准
tests/                   单元测试
```

## 验证范围

当前已验证：

- 确定性记录提取、关键词和文件搜索、原始记录保留与 hash。
- thinking 不进入默认搜索；primary/derived 来源过滤和模型工具的当前分支限制。
- 记忆事件重放确定性、supersede/pin、EOF 半行容忍与断链后拒绝追加。
- 窗口哈希链、记忆命令/工具入口、长 raw 分段读取。
- 工具调用与工具结果的压缩边界校验。
- 作用域限制、工作树隔离、关闭记忆后的恢复、全局偏好筛选、旧库锁冲突、无损归档、损坏处理和缓存淘汰。
- 配置初始化、全局与项目配置的逐字段合并、非法字段忽略、JSON 损坏时沿用上次有效配置并只提醒一次，以及 memory/window/sessionSummary 归一化。
- 追加写入的可信前缀检查点（增量校验、前缀篡改/截断回退）、`create`+`pin`/`supersede`+`pin` 批量写入、文件路径聚合派生与旧记录替换，以及 `/pi-compact-gc` 的只追加清理。
- 通过模拟 hook 事件检查 `manual`、`threshold`、`overflow` 三种 compaction reason 及已中止请求。
- 空 active lineage 不扩大搜索范围；没有 `context` hook，只有带来源 ID 的有界 session 摘录会按配置注入。
- `before_agent_start` 的压缩指针与权威记忆注入，包括 provisional/规则/模型记录的排除与 `pinnedInjection` 关闭开关。
- 重启、切分支、溢出重试后的自动恢复，上下文编辑隔离、版本选择、小窗口预算、raw 分段精确还原及服务商用量加权统计。
- 日志锁在 token/metadata 不匹配时不删除，活锁不按年龄回收；无效 metadata 在宽限期后可回收。跨平台启动时间身份（Linux `/proc`、Unix `ps`、Windows `Get-Process`）与无法验证时的保守等待均有不依赖切换 `process.platform` 或真实 PID 复用的单测。
- 干净依赖安装、TypeScript 类型检查和真实 Pi CLI 扩展加载。

- Pi 1.12.0 真实 SDK 的元数据切点、完整 overflow retry、`context_edit` 省略/替换与切点预演、孤立工具结果取消、并行及顺序工具换窗后续跑、用户中止、取消后的无副作用、成功事件去重和会话保存恢复。
- 记忆工具禁用、session 范围隔离、显式历史状态查询、长正文与 JSON 元数据预算、搜索和读取分页。

尚未覆盖线上模型 API 的真实网络响应和计费，以及交互 TUI 的人工操作与长时间运行。

## 许可证

[MITNC-1.0](https://github.com/the-shop/mitnc)（MIT + NO CLAUDE License），详见 [LICENSE](LICENSE)。
