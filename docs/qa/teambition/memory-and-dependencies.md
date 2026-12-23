# Teambition 二期补齐：依赖契约与任务记忆关联

记录日期：2026-12-18
范围：`agents/codex/mcp-hooks` 的依赖全链路、Panel `chat-memory` 的任务关联、Core L0/L1 的任务过滤。
方式：真实 Panel 路由、真实 Core SQLite 存储、真实 MCP stdio；TB 官方 MCP 与 Meta 内核为进程内模拟。未访问真实 Teambition、真实团队资产或外部服务，未改宿主配置。
状态：适配端本地开发、单元/HTTP 回归与真实跨进程探针均通过。真实 TB 写能力、真实双账号和多副本存储仍为 `NOT_RUN`。

## 1. 共享契约

> 本文保留 2026-12-18 的测试结果，包含当时由业务人员关闭前置任务的步骤。2026-12-22 起，`complete` 在权限和工作流允许时尝试完成当前 TB 任务。依赖关系保留，是否阻塞仍以 TB 实际状态为准。详见[当前验收契约](local-contract.md#7-并发领取与验收)。

以 [local-contract.md](local-contract.md) 为准：统一入口 `POST /api/v1/teambition/issue`，请求体为 `manage_project_task` 参数扁平化加 `team_id`、`agent_id`、`teambition:{project_id,external_id?,updated?}`。本次没有修改 Panel 的 TB 服务文件。

依赖相关约定：

- `create`/`update` 不接受 `issue.blocked_by`，返回 `400 TB_DEPENDENCY_REQUIRES_OPERATION`。
- 新增依赖使用 `operation=dependency`，必须提供 `issue.blocked_by`、`teambition.updated`、`request_id`；调用方同时携带最新 `expected_revision`。
- 同一 `request_id` 的原样重试由 Panel 回执去重，不产生第二次 `dependency-create`。
- `TB_REMOTE_VERSION_REQUIRED`、`TB_REMOTE_CHANGED`、`TB_REVISION_CONFLICT`、`TB_DEPENDENCY_CYCLE`、`TB_GRAPH_INCOMPLETE` 都先重新读取，不自动换版本重试。

版本与列表约定（服务端已落地）：

- 除 `create` 外，所有既有任务写操作都要求 `expected_revision` 等于当前 `work_item.revision`；没有工作项按 0 计。首次 `prepare` 可省略该字段，其余省略返回 `400 TB_EXPECTED_REVISION_REQUIRED`，不一致返回 `409 TB_REVISION_CONFLICT`。
- `prepare`、`claim`、`release`、`update`（带 `issue.stage`）、`dependency`、`complete` 各自推进 revision；`comment` 只校验、不推进。
- 幂等重试先查回执：同 `request_id` 且摘要一致时直接回放已应用视图，不再校验或推进 revision；摘要不同返回 `409 TB_REQUEST_ID_REUSED`。
- `create`、`get`、`list` 不接受 `expected_revision`，返回 `400 TB_EXPECTED_REVISION_UNSUPPORTED`。
- `issue.parent_id` 返回父任务的内部 `task-tb-` ID。
- `complete` 把本地 `work_item.stage` 置为 `done` 并递增 revision，但不修改 TB 业务状态；TB 任务的关闭仍由业务人员在 TB 完成。
- `operation=list` 支持 `query`、`state`、`stage`、`triage`、`label`、`parent_id`、`ready`，由 Panel 在分页后过滤。过滤后某页可能为空但仍有 `nextPageToken`，`all=true` 必须继续跟随游标。

## 2. MCP 依赖全链路

修改文件：

- `agents/codex/mcp-hooks/server/project_tasks.py`
- `agents/codex/mcp-hooks/server/project_tools.py`
- `agents/codex/mcp-hooks/server/project_runtime.py`
- `agents/codex/mcp-hooks/local/task_commands.py`
- `agents/codex/mcp-hooks/local/hook.py`
- `agents/codex/mcp-hooks/TASK-COMMANDS.md`
- `agents/codex/mcp-hooks/README.md`

实现要点：

1. `manage_project_task` 的 `operation` 枚举加入 `dependency`，工具描述补充参数、错误码和“使用最新 revision”的要求。
2. `teambition_issue_fields` 按操作拆分字段：`prepare` 使用本地工作项字段，`create`/`update` 只允许 `parent_id`、`stage`，`dependency` 只允许非空 `blocked_by`。`create`/`update` 出现 `blocked_by` 时在调用 Panel 前拒绝。
3. `dependency` 必须带 `teambition.updated`，否则在调用 Panel 前返回 `TB_REMOTE_VERSION_REQUIRED`。
4. `teambition_target` 对 `list` 单独判断：只有请求带 `teambition` 或 `parent_id` 是 TB 任务时才走 TB 列表；已绑定 TB 的会话仍可执行本地 `list`。
5. `task` 的 `get`、`trace`、`list` 不再强制走 `teambition/context`。Panel 的 `issue get`、`trace` 和本地 `meta/issue/list` 自己完成授权，因此 TB 停用后 `trace` 与本地任务命令仍可用。写操作仍完整校验绑定。
6. 命令目录新增 `mem:add-dependency`；Hook 注入文本补充依赖流程、`create`/`update` 拒绝规则和错误处理。
7. `teambition_list_body` 原样转发 `query`、`state`、`stage`、`triage`、`label`、`parent_id`、`ready`，不再本地过滤 `ready`。`teambition_list` 在 `all=true` 时允许“空页 + 下一页游标”并继续翻页，仅对重复游标和超过 1000 页报错。
8. `teambition_write` 对 `create`/`get` 拒绝 `expected_revision`，对除 `create`、首次 `prepare` 外的写操作要求携带该字段；`dependency` 与 `release` 现在也必须带最新版本。

## 3. 任务记忆关联

### 3.1 写入

`agents/codex/mcp-hooks/server/project_runtime.py` 的 `save()` 过去在调用 `chat-memory/import` 时丢弃 `task_id`，只保留给 Skill 归档。现在：

- `chat-memory/import` 保留 `task_id`，`skill/conversation/add` 继续使用同一 `task_id`。
- `once()` 的摘要原本就包含 `task_id`，因此已有 request_id 的重放行为不变。
- 未绑定任务的会话不发送 `task_id`，独立模式保持原样。

### 3.2 Panel 授权与转发

修改 `MemoryPanel/src/panel/http/routes/chat-memory.ts`：

1. `/chat-memory/import` 接受可选 `task_id`。提供时先校验：
   - `task-tb-` 任务走 `deps.teambition.collaboration.trace`，复用本地绑定校验团队、本人 Agent 归属和 user+Agent 关联；该接口在 TB 停用时仍可用。
   - 本地任务走 `issue/get` 和 `task-agent/list`，要求任务属于同一团队且已关联目标 Agent。
   - 校验失败返回 `403`/`404`，不触达 Core 数据面。
2. `/chat-memory/layer` 和 `/chat-memory/search` 接受可选 `task_id`，使用相同授权。L0/L1 把 `task_id` 传给 Core 的 `/v3/conversation/{query,search}` 和 `/v3/atomic/{query,search}`；L2/L3 仍按 Agent 范围读取，不转发 `task_id`。
3. L0/L1 返回项补充 `task_id`，供调用方追溯。
4. 不传 `task_id` 时行为不变，仍按 Agent 跨会话读取。

### 3.3 Core 存储与过滤

Core 的 `/v3/conversation/add` 通过 `resolveIsolation` 从请求体读取 `task_id` 并写入 L0；`conversation/query`、`conversation/search`、`atomic/query`、`atomic/search` 都按 `task_id` 过滤并在结果中返回该字段。L2/L3 的 profile 存储按团队+Agent 隔离，Core 不写 `task_id`，因此不做任务级过滤。

### 3.4 MCP 召回

- `memory()` 在绑定任务时给 L0/L1 的 `chat-memory/search` 和 `chat-memory/layer` 请求加 `task_id`；L2/L3 不加。
- `search_project_memory` 返回顶层 `task_id`，Hook 的 `compact_recall` 保留每条 L0/L1 结果的 `task_id`。
- 未绑定任务的会话不发送 `task_id`，继续使用 Agent 全局召回。

## 4. 验证结果

| 命令 | 结果 |
| --- | --- |
| `cd agents/codex/mcp-hooks && python3.12 -m unittest discover -s tests -q` | PASS，146 项（允许回环端口） |
| `cd MemoryPanel && npx tsc --noEmit` | PASS |
| `npx vitest run tests/chat-memory-task-scope.test.ts tests/teambition-auth.test.ts tests/teambition` | PASS，71 项 |
| `cd MemoryCore && npx vitest run src/gateway/memory-task-scope.test.ts` | PASS，2 项，真实 SQLite 存储 |
| `python3.12 MemoryPanel/tests/teambition/python_collaboration_probe.py` | PASS，`ok=true`，`failures=[]`（真实 Panel 路由 + 真实 MCP stdio） |
| `cd MemoryPanel && npx vitest run` | 327 项通过，1 项失败；失败项为 `tests/knowledge/code-graph-live-chain.test.ts`，与本次改动无关，单独重跑仍失败 |

探针覆盖：

- 创建绑定任务的子任务，请求与返回的 `issue.parent_id` 都是内部 `task-tb-` ID。
- 首次 `prepare` 不带 `expected_revision` 且返回 revision 0；`claim` 使用该值后推进到 1。
- stale `claim`、`comment`、`release` 均被 `TB_REVISION_CONFLICT` 拒绝，不改变领取、评论或版本。
- `release` 清空领取与 `assignee_agent_id` 并推进 revision；随后用新版本重新 `claim` 成功。
- 对子任务执行 `prepare` 后读取最新 `work_item.revision` 和 `external.updated`，再提交 `dependency`；写入一次并推进 revision，同 `request_id` 重试不产生第二次 `dependency-create`。
- `create` 和 `update` 携带 `issue.blocked_by` 均被 `TB_DEPENDENCY_REQUIRES_OPERATION` 拒绝，写计数不增加。
- `complete` 回写 `applied`，本地 `work_item.stage=done` 且 revision 推进，但 `external.is_done` 仍为 `false`。
- 验收后 TB 前置仍为进行中，子任务的 `unresolved_blockers` 保留该前置并带 `blocker_open`；模拟业务人员把 TB 状态改为映射的 done 后，阻塞才清空。
- `update` 的原样重试复用与首次完全相同的 `expected_revision`，回放视图且不产生第二次写入；换内容复用同 `request_id` 返回 `TB_REQUEST_ID_REUSED`。
- 评论结果不明时按 `request_id` 对账，只写一次；重试只回放。
- `trace` 记录当前 MCP 会话，创建、评论、prepare、claim、release、update、complete 操作可追溯。
- `list` 把 `query` 与分页游标原样转发。未过滤列表共 7 项（含探针创建的 2 项），`page_size=2` 时共 4 页，真实游标链为 `[无, "2", "4", "6"]`；`query=Alpha` 过滤后首页为空仍继续翻页，最终返回 2 条匹配项。
- 请求观测改为包装 `harness.app.fetch`：Hono 中注册在既有路由之后的 `app.use` 不会执行，探针据此记录适配器发往 Panel 的真实请求与响应。

## 5. 验证边界

1. **本地验收与 TB 业务关闭分离**。`complete` 只关闭 Memhub 的执行阶段并回写摘要，`external.is_done` 与 TB 任务流状态保持不变；阻塞阶段取自 TB 状态，因此验收不会解除子任务阻塞，必须由业务人员在 TB 实际关闭。
2. **旧记忆不带 `task_id`**。本次改动之前导入的 L0 仍属于 Agent 全局范围，不会出现在 TB 任务过滤结果中；需要时可在未绑定任务的会话中读取。
3. **L2/L3 不做任务过滤**。这是 Core profile 存储的既有隔离口径，本次未改变。
4. **真实 TB、真实双账号与多副本存储未验证**。探针使用进程内模拟的 TB 官方 MCP 与 Meta 内核。真实 TB 的写参数、版本条件和个人权限仍待验证，生产写入开关默认关闭。
