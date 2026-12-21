# Teambition 接入阶段一：会话链路基线

记录日期：2026-12-17
核查范围：`agents/codex/mcp-hooks` 与 MemoryPanel/MemoryCore 的查询绑定、上下文恢复、分页和回退路径。
核查方式：静态代码核查加既有本地用例。未调用 Teambition、TAPD 或团队资产服务。
本报告的实连 NOT_RUN 仅指本次会话链路核查；同目录 [pilot-readonly.md](pilot-readonly.md) 另行记录已授权 tb MCP 的只读实连抽样。

## 1. 结论

| 事项 | 状态 | 说明 |
 --- | --- | --- |
| 会话初始化、补绑、重置、子 Agent 继承 | PASS | 绑定按 generation 固化，重置不删除历史 |
| 任务查询与团队范围校验 | PASS | `meta/issue/get` 后校验 `team_id`，越团任务被拒绝 |
| 上下文实时恢复 | PASS | 每次提示重建 `context + recall`，失败时不猜测绑定 |
| 绑定任务列表完整性 | PASS | 修复后 `choices` 逐页读取全部任务，并拒绝重复页和部分结果 |
| 分页契约一致性 | PARTIAL | `task/list-with-agents` 的 limit 上限、默认值回显与内核不一致 |
| 只读查询的断连恢复 | PARTIAL | `manage_project_task` 被标注为写操作，纯 list/get 断连后不重试 |
| TAPD 快照导入 | 仅参考 | 无远端同步，多类型分页合并后会截断，不能作为 TB 实时查询基线 |
| Teambition 实连、OpenAPI/MCP 能力核对 | NOT_RUN | 本轮按要求不调用外部服务 |

## 1.1 修复记录（2026-12-17）

| 项目 | 修复前 | 修复后 |
| --- | --- | --- |
| `choices` 任务列表 | 单次请求 `limit: 100`，不带 offset，超过 100 条被截断 | 通过 `task_pages()` 逐页读取全部任务 |
| 重复页 | 无检测 | 按 `task_id` 和整页内容签名检测重复页并报错 |
| 部分结果 | 空页可能被当作列表结束 | 空页但 `offset < total` 时报 `Incomplete task listing` |
| 总数变化 | 无检测 | 页间 `total` 不一致时报 `Task list changed while reading` |
| 复用范围 | `require_task_selection` 另有一套翻页逻辑 | `choices` 与 `require_task_selection` 共用 `task_pages()` |
| 回归 | 无 `choices` 分页用例 | `tests/test_server.py` 新增 4 个用例，全量 105 个用例通过 |

## 2. 调用链

`UserPromptSubmit` / `Stop` Hook（`agents/codex/mcp-hooks/local/hook.py`）
→ `local/client.py` 的 `remote()`（子进程超时 22 秒）
→ `server/project-memory-bridge.py`
→ `server/project_runtime.py` 的 `run()`
→ `server/project_api.py` 的 `api()`（普通 meta 请求超时 12 秒）
→ Panel `/api/v1/*`
→ Core `/v3/meta/*`。

MCP 工具调用走 `local/mcp_transport.py` 的 `Supervisor`，启动超时 45 秒，单请求超时 55 秒，仅对标注为只读且幂等的工具做一次重连重试。

## 3. 查询与绑定基线

| 能力 | 实现位置 | 已核实行为 |
 --- | --- | --- |
| 会话状态与选项 | `server/project_runtime.py:138` | `choices` 返回团队、Agent、任务和固定的“暂不绑定任务”选项 |
| 绑定任务列表 | `server/project_runtime.py:159`、`:166` | `choices` 通过 `task_pages()` 以 100 条为步长读取全部页面；重复页、空页早退和 total 变化均报错 |
| 空绑定校验 | `server/project_runtime.py:216` | `require_task_selection` 复用 `task_pages()`，确认是否存在关联当前 Agent 的任务 |
| 任务列表与详情 | `server/project_tasks.py:85`、`:92` | `list` 支持 `query/state/stage/triage/label/parent_id/ready` 与 `all=true`；`get` 走 `meta/issue/get` |
| 团队范围校验 | `server/project_tasks.py:85` | 返回任务的 `team_id` 必须等于会话绑定团队，否则拒绝 |
| 绑定有效性校验 | `server/project_runtime.py:101` | 每次使用绑定都实时校验团队、Agent、任务归属与 Agent 关联 |
| 子 Agent 权限 | `server/project_runtime.py:590`、`:693` | 子 Agent 继承父会话绑定，仅可 status/list/get，不能写任务 |

## 4. 上下文恢复基线

- 会话与绑定保存在项目级 `runtime.sqlite3` 的 `sessions`、`bindings` 表，按 `generation` 固化（`server/project_runtime.py:40`、`:101`）。
- `reset` 只递增 generation 并回到 `asset_confirm`，不删除历史绑定、队列写入或子 Agent 快照。
- `select_agent_task` 在已初始化但无任务时补绑，会递增 generation；已有任务时不能直接换任务，必须 reset。
- `UserPromptSubmit` 先调用 `before` 获取 `context + recall`；连接失败时返回“无法核实当前会话绑定”，不注入旧上下文（`local/hook.py:380`）。
- `Stop` 使用 `capture_binding` 记录提示时的 generation 与 state；状态未初始化或 generation 变化时丢弃本轮采集，不写入错误目标（`local/hook.py:403`、`:435`）。
- 子 Agent 启动时注册父会话、根会话和 generation 快照；停止时按该快照归档，缺失或不匹配时拒绝保存（`server/project_runtime.py:590`、`:684`）。
- 写操作统一经过 `once()` 账本，按 `request_id + digest` 去重，结果分为 `done`、`rejected`、`uncertain`，不确定结果不会自动重放（`server/project_runtime.py:480`）。

## 5. 分页基线

| 路径 | 默认/上限 | 遍历方式 | 已核实问题 |
 --- | --- | --- | --- |
| Core `issue/list` | 默认 20，上限 100（`MemoryCore/src/metadata/pagination.ts:15`、`:19`、`:24`） | 先加载团队全部任务，再过滤、排序、内存分页（`MemoryCore/src/metadata/issue/issue-service.ts:72`、`:101`；`issue-model.ts:156`） | 每页都重复全量读取，任务量大时成本线性增长 |
| MCP `manage_project_task list` | 默认 20，上限 100 | `all=true` 按 `offset += len(items)` 循环（`server/project_tasks.py:92`、`:107`） | 无快照令牌，并发写入时可能重复或漏项；返回的 `total` 被改为实际抓取条数 |
| MCP `project_session choices` | 固定 100 | `task_pages()` 逐页读取，校验 total 稳定、`task_id` 与整页签名不重复、空页不早退（`server/project_runtime.py:166`） | 修复后不再截断；仍使用 offset 分页，无服务端快照 |
| Panel `task/list-with-agents` | 路由将 limit 截到 200（`MemoryPanel/src/panel/http/routes/task.ts:100`） | 一次 `task/list` 加每 20 个任务一批补齐 `task-agent/list` | 内核 `task/list` 上限仍是 100，传 101 至 200 会被内核拒绝；不传 limit 时内核按 20 返回，响应却回显 50（`:156`） |
| Panel `task/list-with-agents` 的 Agent 补齐 | 无 | `Promise.all` 后 `.catch(() => [])`（`:140`） | 单个任务关联查询失败会被静默当成“无关联 Agent”，界面和空绑定校验都可能被误导 |
| Web `metaListAll` | 固定步长 100（`MemoryPanel/web/src/lib/api/base.ts:269`、`:290`） | 固定步长推进，空页时继续 | 服务端若把 limit 压到 100 以下会跳过条目；当前内核上限正好 100 |
| Web `fetchTasks` | 默认 20（`MemoryPanel/web/src/stores/backend.ts:209`） | 按 `offset:limit` 缓存，`force` 才刷新 | TB 实时性要求下，缓存页可能显示旧状态 |
| TAPD `listCandidates` | 默认与上限由 provider 控制 | 多类型并发拉取后合并，再截断到 limit（`MemoryCore/src/task-source/providers/tapd/index.ts:204`） | 每类各返回 limit 条，合并后只保留前 limit 条，其余条目在后续页无法补回；`total` 为各类总数之和，与页大小不一致 |

## 6. 回退与降级风险

| 编号 | 风险 | 影响 | 建议 |
 --- | --- | --- | --- |
| R1 | `choices` 只取前 100 个任务（修复前 `project_runtime.py:159`） | 任务超过 100 的团队在绑定列表中看不到全部任务，可能被迫暂不绑定或选错任务 | 已修复：`task_pages()` 全量翻页并拒绝重复页、空页早退和 total 变化（`project_runtime.py:166`） |
| R2 | `list-with-agents` limit 上限 200 与内核 100 不一致，默认回显 50 与实际 20 不一致 | 101 至 200 的请求直接失败；分页元数据不可信 | 统一 clamp 到 100，并回显内核实际使用的 limit |
| R3 | Agent 关联补齐失败被吞掉（`task.ts:140`） | 任务显示为未关联 Agent，`require_task_selection` 可能误判“没有可绑定任务” | 返回 partial 标记或直接失败，避免静默降级 |
| R4 | `manage_project_task` 与 `project_session` 整体标注为写操作（`project_tools.py:88`、`:242`） | 纯 list/get/status 断连后不会重试，并提示“结果不明”，用户误以为写入失败 | 拆分只读工具，或按 operation 动态标注只读幂等 |
| R5 | `all=true` 使用 offset 翻页，无一致性快照 | 并发创建、删除时可能重复或漏掉任务，且返回 total 掩盖差异 | 增加最大页数与总数校验；对不一致明确报错 |
| R6 | Hook `before` 依赖 22 秒子进程和多次 Panel 调用 | 慢网络下本轮跳过采集和上下文注入，用户只看到连接失败 | 延长或拆分超时；区分“只读上下文”和“采集”失败 |
| R7 | `context/validate` 每次实时校验任务归属与 Agent 关联 | TB 侧取消关联或删除任务会直接阻断会话 | 保留稳定内部 `task_id` 映射，对远端失效给出可操作错误 |
| R8 | TAPD 仅一次性快照导入，无同步（`MemoryCore/src/task-source/index.ts:7`） | 不能复用为 TB 实时查询；其多类型分页截断也不能照搬 | TB 单独实现实时查询与分页，不复用 TAPD provider |
| R9 | MCP 单请求 55 秒，Panel 单请求 12 秒 | `all=true` 多页顺序请求可能整体超时，并被当作写操作失败 | 限制单次全量页数，或改为服务端聚合 |

## 7. 本地用例结果

| 套件 | 命令 | 结果 |
 --- | --- | --- |
| MCP/Hooks 适配器 | `cd agents/codex/mcp-hooks && python3 -m unittest discover -s tests -v` | PASS，105 个用例全部通过，其中新增 4 个 `choices` 分页回归。沙箱内首次运行有 14 个 error，原因是禁止绑定 `127.0.0.1` 回环端口；在允许回环端口的环境重跑后全部通过 |
| Panel 任务附件路由 | `cd MemoryPanel && npx vitest run tests/task-attachments.test.ts` | PASS，4 个用例通过 |
| Core issue 服务 | `cd MemoryCore && npx vitest run src/metadata/issue/issue-service.test.ts` | PASS，15 个用例通过，覆盖过滤后分页、跨页阻塞、并发与团队范围 |
| Core SQLite 适配器 | `cd MemoryCore && npx vitest run src/metadata/store/sqlite-adapter.test.ts` | PASS，9 个用例通过 |
| Core issue MongoDB 契约 | `npx vitest run src/metadata/issue/issue-mongodb.test.ts` | NOT_RUN，未执行；该用例需要 MongoDB 内存服务二进制，可能触发下载 |
| Panel `task/list-with-agents` 路由 | 无 | NOT_RUN，仓库内没有该路由的测试 |
| task-source 注册表与 TAPD provider | 无 | NOT_RUN，仓库内没有对应测试 |

说明：上表 NOT_RUN 仅针对本报告的本地核查范围。[pilot-readonly.md](pilot-readonly.md) 记录的只读实连抽样不覆盖写操作、并发、撤权和 OpenAPI 应用授权，不能替代本报告的实连 NOT_RUN。

## 8. 对阶段一的直接输入

可复用部分：`project_session` 的绑定与 generation 模型、`scoped_get` 的团队范围校验、`once()` 写账本、Hook 的 fail-closed 上下文恢复、子 Agent 只读继承。

阶段一必须补齐或明确接受的部分：

1. 绑定候选列表已由 `task_pages()` 覆盖全部页面；TB 接入层仍需确认远端分页上限与总量。
2. `task/list-with-agents` 的 limit 与回显必须和内核一致，101 至 200 的请求行为要明确。
3. Agent 关联补齐失败必须可见，不能静默当作无关联。
4. 只读查询与写操作的重试语义要分开，避免 list/get 断连被报告为“结果不明”。
5. TB 侧需要稳定的内部 `task_id` 映射，远端删除、取消关联和授权失效要有明确错误。
6. 不复用 TAPD 快照导入和多类型合并截断分页。
