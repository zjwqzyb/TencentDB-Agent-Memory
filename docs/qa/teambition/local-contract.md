# Teambition 二期本地契约：协作写入与执行验收

首版记录于 2026-12-18，2026-12-22 补充验收后的 TB 业务流转和时间核验，2026-12-23 补充领取人与执行人核对，2026-12-24 校准领取时执行者与开始日期同步状态，并补充完成时截止日期同步。
范围：`POST /api/v1/teambition/issue`、Agent 领取与验收、图文附件、工作台追溯、Python 适配。
本地联调使用真实 Panel 路由与 Core 只读查询模块，模拟 TB 官方 MCP 与 Meta 内核。另以个人授权只读核对官方接口和样本数据，详见第 7 节。新版自动流转未在生产环境执行。

## 1. 写能力边界

初期试点核验了查询、分页、详情和流程状态。第 7 节列出后续核实的官方参数及只读结果。实际写入还受部署开关、个人授权和项目权限限制。

| 配置 | 默认 | 行为 |
| --- | --- | --- |
| `PANEL_TEAMBITION_ENABLED` | `false` | 整个 TB 入口关闭 |
| `PANEL_TEAMBITION_WRITE_ENABLED` | `false` | 任务写操作返回 `503 TB_WRITE_DISABLED`，不触达上游 |
| `PANEL_TEAMBITION_DEPENDENCY_WRITE_ENABLED` | `false` | 依赖写入返回 `503 TB_DEPENDENCY_WRITE_UNVERIFIED`，同请求的任务写入也不发生 |
| `PANEL_TEAMBITION_ATTACHMENT_WRITE_ENABLED` | `false` | 图片只存 Memhub，返回 `attachments.remote[].state=disabled` 和明确原因 |

只有完成真实写试点、确认工具参数、CAS 语义和失败语义后，才允许由部署方显式打开写开关。打开开关不等于能力已被验证：每次写入仍必须携带版本前提并回读核对，失败或结果不明时不会返回成功。

本文中的上游工具名和参数是本地模拟契约，用于验证 Panel 的编排、CAS、幂等和失败处理，不代表真实 TB 已按此工作。

## 2. 统一端点

`POST /api/v1/teambition/issue`

请求体为现有 `manage_project_task` 参数扁平化，再加 `team_id`、`agent_id` 和 `teambition`。除 `list` 外，`task_id` 或 `teambition.external_id` 至少提供一个。

```json
{
  "team_id": "team-a",
  "agent_id": "agent-a",
  "operation": "update",
  "task_id": "task-tb-0123456789abcdef0123456789abcdef",
  "teambition": {
    "project_id": "project-a",
    "external_id": "task-tb-a",
    "updated": "2026-12-17T00:00:00.000Z"
  },
  "request_id": "opc_01J...",
  "expected_revision": 3,
  "title": "可选",
  "description": "可选",
  "issue": { "stage": "in_progress" },
  "body": "comment 操作使用",
  "images": [{ "name": "a.png", "data_base64": "..." }],
  "description_parts": [{ "text": "前文" }, { "image": 1, "alt": "说明" }]
}
```

`teambition.project_id` 对 `list`、`create` 必填；其余操作在已绑定任务上可省略。`teambition.updated` 是调用方看到的远端版本，用于条件更新。

### 2.1 操作

| operation | 作用 | 额外必填 | 上游写入 |
| --- | --- | --- | --- |
| `list` | 分页列出项目任务，合并本地工作项、领取与验收状态 | `teambition.project_id` | 无 |
| `get` | 实时读取任务详情、工作项、领取、验收、附件和追溯 | `task_id` 或 `teambition.external_id` | 无 |
| `prepare` | 记录 Memhub 侧工作项：类型、分诊、阶段、验收项、已知依赖 | `issue.kind`、`issue.triage`、`issue.stage`、`issue.acceptance`、`request_id`；已有工作项时还需 `expected_revision` | 无 |
| `create` | 在 TB 项目创建任务，可指定父任务和状态 | `title`、`teambition.project_id`、`request_id` | `task.create`、`task.update-status`、`task.update` |
| `update` | 修改 TB 标题、描述、父任务或状态 | `request_id`、`expected_revision` | `task.update`、`task.update-status` |
| `comment` | 向 TB 任务追加评论 | `body`、`request_id`、`expected_revision` | `task.comment` |
| `dependency` | 为任务增加前置依赖 | `issue.blocked_by`、`teambition.updated`、`request_id`、`expected_revision` | `task.dependency-create`、`task.dependency-query` |
| `claim` | Agent 领取任务，成功新领取按个人授权同步执行者和开始时间 | `request_id`、`expected_revision`，建议携带 `teambition.updated` | `task.update`、`task.query` |
| `release` | 释放本人 Agent 的领取 | `request_id`、`expected_revision` | 无 |
| `complete` | 提交验收，确认摘要后尝试完成当前 TB 任务并同步截止日期 | `issue.acceptance`、`issue.evidence`、可选 `issue.status_id`、`request_id`、`expected_revision`，建议携带 `teambition.updated` | `task.comment`、`task.tfs-available`、`task.update-status`、`task.update` |

`prepare` 是领取的前置条件。没有工作项的 TB 任务一律不可领取。`prepare` 只写 Memhub，不触达 TB，因此在写开关关闭时仍可用于登记验收标准。

除 `create` 外，所有对既有任务的写操作都按第 6.0 节校验 `expected_revision`。按 `task_id` 定位的读和写要求该任务已有绑定记录（`bind`、`prepare`、`claim`、`create` 任一）；仅在列表中出现、尚未绑定的任务用 `teambition.project_id` + `teambition.external_id` 定位，或先 `bind`。

`issue` 字段分为两组：

| 组 | 字段 | 写入位置 |
| --- | --- | --- |
| 本地工作项 | `kind`、`triage`、`stage`、`labels`、`assignee_agent_id`、`milestone`、`acceptance`、`blocked_by` | Memhub，仅 `prepare` |
| TB 任务 | `title`、`description`、`parent_id`、`stage`（状态映射）、`status_id`（完成状态）、`blocked_by`（依赖写入） | TB，仅 `create`、`update`；`complete` 提交验收并走验收完成链路 |

`update` 不接受 `acceptance`、`evidence`、`labels`、`milestone`、`triage`、`kind`，避免用任务更新绕过验收登记。需要修改这些字段时使用 `prepare`。

`create` 和 `update` 也不接受 `issue.blocked_by`，返回 `400 TB_DEPENDENCY_REQUIRES_OPERATION`，不会静默忽略。依赖必须走 `operation=dependency`，以便统一做版本前提、幂等和环检测。

`prepare` 不能代替领取和验收：`issue.assignee_agent_id` 返回 `400 TB_CLAIM_REQUIRES_OPERATION`，`issue.stage` 为 `done` 或 `cancelled` 返回 `400 TB_STAGE_REQUIRES_OPERATION`。`prepare` 的 `issue.blocked_by` 只追加，不删除既有阻塞。任务已有其他 Agent 的活跃领取时，`prepare` 返回 `409 TB_ALREADY_CLAIMED`，只有领取者可以修改工作项。

### 2.2 分页

`list` 使用 TB 游标。`page_size` 为 1 到 100，默认 20，兼容 `limit`。MCP 不接受 `offset`。收到 `nextPageToken` 就在下一次请求中原样传给 `page_token`，直到末页。

可按 `query`、`state`、`stage`、`triage`、`label`、`parent_id` 和 `ready` 筛选。MCP 在 `all=true` 时逐页请求 Panel，每页保留相同筛选条件。过滤后没有匹配项且仍有下一页时继续读取。重复游标和超过页数上限会停止遍历并报错。

## 3. 返回结构

标准信封 `{ code, message, request_id, data }`。`code=0` 表示 HTTP 层成功；业务状态必须继续检查 `data` 内的 `writeback`、`write`、`attachments` 和 `warnings`。

`list` 的 `data`：

```json
{ "items": ["TeambitionIssueView..."], "nextPageToken": null, "limit": 20, "offset": 0, "total": null }
```

其余操作的 `data` 为 `TeambitionIssueView`：

```json
{
  "task_id": "task-tb-<32 位小写十六进制>",
  "team_id": "team-a",
  "title": "任务标题",
  "description": "任务正文",
  "status": "in_progress",
  "source_type": "external",
  "created_at": "2026-12-17T00:00:00.000Z",
  "updated_at": "2026-12-17T00:00:00.000Z",
  "external": {
    "provider": "teambition",
    "project_id": "project-a",
    "external_id": "task-tb-a",
    "updated": "2026-12-17T00:00:00.000Z",
    "executor_id": null,
    "tfs_id": null,
    "is_done": false,
    "is_archived": false,
    "start_date": null,
    "due_date": null,
    "mapped_stage": "todo",
    "url": null,
    "link_state": "unverified"
  },
  "work_item": {
    "kind": "enhancement",
    "triage": "ready-for-agent",
    "stage": "todo",
    "labels": [],
    "assignee_agent_id": null,
    "milestone": "",
    "acceptance": [{ "text": "验收项", "done": false }],
    "blocked_by": [],
    "revision": 0
  },
  "issue": {
    "kind": "enhancement",
    "stage": "todo",
    "triage": "ready-for-agent",
    "labels": [],
    "parent_id": null,
    "blocked_by": [],
    "assignee_agent_id": null,
    "milestone": "",
    "acceptance": [{ "text": "验收项", "done": false }],
    "evidence": "",
    "revision": 0,
    "comments": []
  },
  "unresolved_blockers": [],
  "children": [],
  "progress": { "done": 0, "cancelled": 0, "total": 0 },
  "ready": false,
  "readiness": { "ready": false, "reasons": ["work_item_missing"], "basis": "basic" },
  "claim": null,
  "acceptance": null,
  "attachments": {
    "local": [{ "id": "<uuid>", "name": "a.png", "size": 1234, "url": "/api/v1/task/task-tb-.../attachments/<uuid>" }],
    "remote": [{ "name": "a.png", "state": "disabled", "reason": "attachment_write_disabled" }]
  },
  "trace": {
    "bound_at": ["2026-12-18T00:00:00.000Z"],
    "sessions": [{ "session_id": "01a2...", "bound_at": "...", "last_seen_at": "..." }],
    "claims": [{ "agent_id": "agent-a", "state": "claimed", "at": "..." }],
    "acceptances": [{ "agent_id": "agent-a", "at": "...", "writeback": "applied", "evidence": "..." }],
    "operations": [{ "operation": "update", "state": "applied", "at": "..." }]
  },
  "warnings": [],
  "remote_changed": false,
  "untrusted_content": true,
  "write": { "enabled": false, "reason": "write_disabled" }
}
```

`issue.comments` 只包含 Memhub 记录的领取、验收和回写事件，`kind` 为 `event`。TB 讨论不同步，工作台通过原任务入口查看。`external.url` 只有在配置了 `PANEL_TEAMBITION_TASK_URL_TEMPLATE` 时才生成，否则为 `null` 且 `link_state=unverified`。

`external.executor_id` 是 TB 执行人（TB 人员），与 `assignee_agent_id`（Memhub Agent）分别记录。`external.start_date`、`external.due_date` 映射 TB 的 `startDate`、`dueDate`，按 TB 返回的字符串原样透传；TB 未返回或返回空值时为 `null`。详情中的 `accomplishTime` 通过 `external.accomplish_time` 和 `execution.teambition.actual_end` 核验。调用方仍不能指定执行者或起止日期，`create`/`update` 请求体或 `issue` 中出现 `start_date`、`due_date` 时返回 `400 TB_SCHEDULE_READ_ONLY`。服务端仅在成功新领取时自动写 `startDate`；新进入已完成时按 TB 本次 `accomplishTime` 自动覆盖 `dueDate`。普通 `create`/`update` 的同步结果看顶层 `due_date_assignment`，`complete` 看 `acceptance.due_date_assignment`。

`external.mapped_stage` 是服务端从实时 TB 任务识别出的阶段：`statusMap` 命中时为映射值，否则 `isDone=true` 为 `done`、`isArchived=true` 为 `cancelled`，其余情况为 `null`。它从不取自 `work_item.stage`。`trace` 等仅凭本地记录构建的视图一律返回 `null`，TB 停用后也是 `null`。`work_item.stage=done` 只表示 Agent 本地验收通过，`issue.stage` 与 `readiness.basis` 的口径与第 5 节一致，调用方展示 TB 关闭状态时必须以 `mapped_stage`、`is_done`、`is_archived` 为准。

`issue.parent_id` 返回内部 `task-tb-...` ID，可直接作为 `create`/`update` 的 `issue.parent_id` 和 `list` 的 `parent_id` 过滤值；`children[].task_id` 使用同一规则。直接父项以实时详情的 `parentTaskId` 为准，实时值为 `null` 时清除绑定记录中的旧父项快照，只有列表行未携带该字段时才回退到快照。`update` 传 `issue.parent_id: null` 会向 TB 明确发送清除父项，回读后旧父项的 `children` 不再包含该子项。列表行只带 `ancestorIds`，因此未绑定任务在不带 `parent_id` 过滤的列表中可能没有 `parent_id`，以 `get` 结果为准。

`trace` 只返回调用者本人 Agent 的绑定、会话、验收和回执。其他 Agent 的领取只显示 `agent_id`、状态和时间，不显示证据。`trace.acceptances[].evidence` 是本人提交的原始证据，仅供本人工作台追溯，不会写入 TB。

`acceptance.writeback.state` 取值：`applied` 已写入并回读确认；`disabled` 写开关关闭，仅本地记录；`failed` 上游明确拒绝；`indeterminate` 超时或结果不明，需要人工对账。只有 `applied` 表示 TB 已有摘要。

`due_date_assignment.state` 取值：`applied` 写入并回读一致；`already_assigned` 原值已是目标时间；`skipped` 本次未写入；`failed` 明确失败；`indeterminate` 结果待核。`value` 是本次要写入的 TB `accomplishTime`，可为 `null`；`detail` 是固定原因。普通 `create`/`update` 无本次验收记录时返回顶层字段，`complete` 返回 `acceptance.due_date_assignment`，`trace.acceptances[].due_date_assignment` 保留验收历史。旧验收记录没有该字段时只作历史兼容读取，不能当作后续 `create`/`update` 的本次结果。

直接在 TB 网页完成任务时，可启用 [网页完成同步](status-watcher.md)。该后台任务使用个人授权，只观察已绑定且在配置范围内的任务。首次观察建立基线，之后按新的 `accomplishTime` 同步，保留开始时间。

## 4. 身份与权限

每次请求按顺序校验：

1. `team_id` 已配置，`agent_id` 属于本团队、`owner_user_id` 为当前用户且 `status=active`。
2. 用户 key 有效，是团队 `active` 成员。
3. 用户存在本人 TB 授权，TB 身份与授权一致，项目在团队范围内。
4. `update`、`comment`、`dependency`、`release`、`complete` 要求当前用户的该 Agent 已绑定此任务，且链接属于当前 TB 账号。`prepare` 和 `claim` 在实时读取任务成功后建立绑定。`get`、`list` 不要求绑定，也不写入映射。

用户 A 的授权不能用于用户 B。换 TB 账号后，旧关联不能用于写操作：需要绑定的写操作返回 `403 TB_BINDING_IDENTITY_CHANGED`，读取视图不再显示旧账号的 `trace.bound_at`。`prepare`/`claim` 在新账号下实时读取成功后会用新账号重新建立链接。

写操作在取得任务锁之后、每次上游写入之前、每次远端回读之后以及返回视图之前都会重新核对个人授权（`assertGrantUnchanged`）。等待锁或回读期间本地断开授权返回 `403 TB_NOT_CONNECTED`，重新授权或换号返回 `409 TB_GRANT_CHANGED`。上游写入已经发出之后才发生的变化，回执记为 `indeterminate`，响应为 `409 TB_WRITE_INDETERMINATE`（`data.cause` 为原始错误码），同 `request_id` 重试时先对账。

附件读取要求团队会员身份且该用户曾用自己的任一 Agent 绑定此任务，否则 `403 TB_ATTACHMENT_ACCESS_DENIED`；TB 停用后仍可读取。

重试时重新校验团队、用户、Agent 归属和绑定。原回执的 TB 账号与当前账号不同，返回 `403 TB_REQUEST_SCOPE_MISMATCH` 和 `tb_identity_changed`。历史回执缺少 `tbUserId` 时保留记录并返回 `tb_identity_unverified`，禁止用当前账号代为对账。

## 5. 领取条件

领取条件逐项明确，任一未知即不可领取，不设默认放行：

| 条件 | 判定 | 不满足时的 `reasons` |
| --- | --- | --- |
| 非 Spec | `work_item.kind` 存在且不是 `spec` | `work_item_missing`、`spec_not_claimable` |
| ready-for-agent | `work_item.triage === 'ready-for-agent'` | `triage_not_ready` |
| 未分配 | `work_item.assignee_agent_id === null` 且没有其他 Agent 的活跃领取 | `already_assigned`、`already_claimed` |
| 仅 backlog/todo | `work_item.stage` 与 TB 状态映射后的阶段都属于 `backlog` 或 `todo` | `stage_not_claimable`、`status_unmapped` |
| 任务未关闭 | TB `isDone === false` 且 `isArchived === false` | `task_done`、`task_archived` |
| 依赖全部 done | 每个已知阻塞的阶段严格等于 `done` | `blocker_open`、`blocker_cancelled`、`blocker_unknown` |

TB 状态映射来自团队范围的 `statusMap`。未配置 `statusMap` 时，任何 TB 任务都不会被判为可领取，`readiness.basis=basic` 且 `reasons` 包含 `status_unmapped`。取消的阻塞不是 done，缺绑定、读取失败或阶段未知的阻塞同样不是 done。

`issue.blocked_by` 对已绑定阻塞返回内部 `task_id`，对仅在 TB 存在、Memhub 未绑定的阻塞返回外部 `external_id`。`unresolved_blockers` 只列内部 `task_id`；远端-only 阻塞通过 `readiness.reasons` 和 `warnings` 提示。

`prepare` 的验收项只能追加，不能删除或改名既有条目；已完成的条目不能改回未完成。`complete` 必须覆盖工作项中的全部验收项，且全部 `done: true`。缺少、改名或减少条目都返回 `409 TB_ACCEPTANCE_INCOMPLETE`，不能通过删条目绕过验收。

TB 状态映射为 `done` 或 `cancelled` 时，即使 `isDone=false`，`complete` 也返回 `409 TB_TASK_CLOSED`，`data` 含 `remote_done`、`remote_archived` 和 `remote_stage`。

## 6. 条件更新与幂等

### 6.0 本地版本前提

`work_item.revision`（视图同时暴露为 `issue.revision`）是 Memhub 工作项的版本。第一次 `prepare` 创建工作项，版本为 0，可以不带 `expected_revision`；带了则必须为 0。此后每一次改变工作项的写操作都把版本加 1：重复 `prepare`、`claim`、`release`、有工作项时的 `dependency`、带 `issue.stage` 的 `update`，以及 `complete`。`comment` 和只改标题/描述/父项的 `update` 不改工作项，版本不变，但仍要求 `expected_revision` 等于当前值。

除 `create` 和第一次 `prepare` 外，所有写操作必须提供 `expected_revision`，缺失返回 `400 TB_EXPECTED_REVISION_REQUIRED`；与当前值不等返回 `409 TB_REVISION_CONFLICT`，`data` 含 `current_revision` 和 `expected_revision`，不会修改本地状态或触达上游。没有工作项的任务按版本 0 处理。

处理顺序固定为：鉴权 → 任务锁 → 同 `request_id` 回执对账或重放 → 版本前提 → 业务校验 → 写入。因此原样重试一个已执行的请求时，即使它携带的 `expected_revision` 已经过期，也会先按回执返回已应用视图，不会误报冲突，也不会重复写入。并发领取只有一个成功，另一个返回 `409 TB_ALREADY_CLAIMED` 并带 `agent_id`，而不是版本冲突。

任务锁按内部 `task_id` 串行化。用 `teambition.external_id` + `project_id` 定位的请求会先换算成同一个内部 ID，因此同一任务用内部或外部标识并发操作不能越过彼此。

`update` 依次检查：

1. `expected_revision` 必须等于当前本地工作项 `revision`（第 6.0 节）。
2. 实时回读 TB 任务。`teambition.updated` 若提供，必须等于回读值；未提供时使用本人绑定基线。不一致返回 `409 TB_REMOTE_CHANGED`，不发起写入。
3. 带 `issue.stage` 时先解析 `statusMap`；阶段没有映射返回 `409 TB_STATUS_MAPPING_UNAVAILABLE`，此时尚未触达上游，任务写入也不会发生。`create` 同样在 `task.create` 之前解析。
4. 写请求携带 `expectedUpdated` 给模拟上游。上游在同一个写操作内比较当前版本，不一致返回 `version_conflict`，Panel 映射为 `409 TB_REMOTE_CHANGED`。这是条件写，不是只读前后比较。
5. 写入后立即回读，逐字段核对本次修改（标题、正文、父项、状态）。任一字段不一致返回 `409 TB_WRITE_NOT_APPLIED`，`data.fields` 列出未一致的字段，并记录 `indeterminate` 回执。

TB 真实写工具是否有原子版本前提尚未验证。模拟上游实现了 CAS，用于验证 Panel 的条件写编排；生产在确认真实 CAS 之前保持写关闭。

回执键由实例、团队、用户、Agent 和 `request_id` 共同确定。`memhub:op:<16 位>` 由该键与请求摘要派生。相同内容的不同请求各自对账。回执包含任务和账号标识、预期字段的核对信息、图片名与位置、摘要、状态和时间。任务正文、评论及证据原文不写入回执。

| 重试场景 | 行为 |
| --- | --- |
| 同一 `request_id`、同一摘要、已 `applied` | 重新鉴权后按当前 TB 与本地记录重建视图，不再触达上游写接口 |
| 同一 `request_id`、不同摘要 | `409 TB_REQUEST_ID_REUSED` |
| 回执不属于当前用户、团队或 Agent | `403 TB_REQUEST_SCOPE_MISMATCH` |
| 回执属于另一个 TB 账号 | `403 TB_REQUEST_SCOPE_MISMATCH`，`data.reason=tb_identity_changed` |
| `create` 结果不明 | 按描述中的 `memhub:op:<标记>` 搜索项目任务；未找到保持 `TB_WRITE_INDETERMINATE`，多条返回 `TB_WRITE_AMBIGUOUS`。恰好一条时仍要核对标题、正文、父项和状态，全部一致才标记 `applied`；任一不一致（例如任务已建但状态未写入）保持 `TB_WRITE_INDETERMINATE`，`data.reconciliation=partial`、`data.pending` 列出未确认字段，并带上 `task_id`、`external_id` 供调用方用 `update issue.stage` 等新请求补齐后再重试 |
| `update` 结果不明 | 回读并核对目标字段；全部一致则标记 `applied`，并把 `issue.stage` 同步到本地工作项；否则保持 `TB_WRITE_INDETERMINATE` |
| `comment` 结果不明 | 调用模拟评论查询按标记回读；找到则 `applied`。评论查询不可用或未验证时返回 `TB_RECONCILIATION_UNSUPPORTED`，保持 `indeterminate`，不自动重发 |
| `complete` 结果不明 | 按标记核对验收评论，单独回读任务的业务状态和完成时间。评论存在只证明已收到摘要。保留原请求编号，不因某一项缺失而重复发评论或流转。 |
| `prepare`/`claim`/`release` 结果不明 | 核对本地状态：工作项存在、本人活跃领取存在或已释放则标记 `applied` 并返回视图；否则保持 `TB_WRITE_INDETERMINATE` |
| `dependency` 结果不明 | 回读远端依赖，回执中记录的全部外部依赖都在则标记 `applied`；否则保持 `TB_WRITE_INDETERMINATE` |
| 附件上传结果不明 | 回读附件并比较 SHA-256；不一致或不可读返回 `409 TB_ATTACHMENT_INDETERMINATE`（哈希不一致为 `TB_ATTACHMENT_NOT_APPLIED`），`data` 含 `task_id` 和 `attachments[].name`，回执保持 `indeterminate`；同 `request_id` 重试只对账，不重新上传，也不会标记 `applied` |
| 上游超时或连接失败 | 记录 `indeterminate`，返回 `TB_WRITE_INDETERMINATE`，不换 `request_id` 盲重试 |
| 上游写入发出后授权被删除或更换 | 记录 `indeterminate`，返回 `409 TB_WRITE_INDETERMINATE`，`data.cause` 为 `TB_NOT_CONNECTED` 或 `TB_GRANT_CHANGED` |

上游明确拒绝（`TB_REMOTE_CHANGED`、`TB_WRITE_UNSUPPORTED`、`TB_TASK_NOT_FOUND`、`TB_WRITE_REJECTED`、`TB_WRITE_FAILED`）记为 `failed`，同 `request_id` 重试返回原错误，调用方需重新读取后换新的 `request_id`。

回执与工作项、领取、验收、会话记录保存在 `PANEL_TEAMBITION_COLLABORATION_STORE_PATH`，默认 `teambition-collaboration.json`，权限 `0600`，原子替换，损坏时启动失败且不覆盖。

### 6.1 依赖写入

`operation=dependency` 必须提供 `teambition.updated`，否则返回 `400 TB_REMOTE_VERSION_REQUIRED`。Panel 先实时回读并比较版本，再把 `expectedUpdated` 传给模拟上游；版本不一致返回 `409 TB_REMOTE_CHANGED`，不发起 `dependency-create`。

写入前 Panel 会沿实时 TB 依赖图和 Memhub 已知阻塞做环检测。直接自依赖、经多跳回到自身、或依赖图无法完整读取时分别返回 `409 TB_DEPENDENCY_CYCLE` 或 `409 TB_GRAPH_INCOMPLETE`，不写入任何边。`request_id` 重试沿用第 6 节规则：同一摘要只写一次，不同摘要返回 `TB_REQUEST_ID_REUSED`。

## 7. 并发领取与验收

领取使用任务级串行锁和持久记录。两个 Agent 同时领取同一任务时，只有一个成功，另一个返回 `409 TB_ALREADY_CLAIMED`，响应包含当前 `claim.agent_id`。同一 Agent 重复领取幂等。

### 领取人和任务执行人

新领取记录保留本次个人授权的 TB 用户 ID 和 Agent ID。通过 `execution.claimant` 追溯本次领取，通过 `external.executor_id` 查看当前任务执行人，通过 `external.start_date` 查看任务级开始时间。只有身份可核实时才展示领取人，历史记录不从最新执行人反推。

TB 官方 MCP 的 `teambition.task.update` 接受 `taskId` 和任务级 `executorId`、`startDate`、`dueDate`。执行者和开始日期分别取自当前个人授权与本次 `claim.claimed_at`。2026-12-23 对本缺陷只读查询时，官方 `task.query` 明确返回 `executorId: ""`，Core 将它解析为 `null`。若详情缺少执行者字段，应按执行人未知处理。成功的新领取在写入开启且个人授权允许时覆盖执行者和 `startDate` 的原手动值，保留 `dueDate`，不修改节点负责人或任务状态。同一 `request_id` 重放、已活跃领取、领取失败或结果不明不重写。官方接口没有原子版本条件，人工改派与写入仍可能并发。写后独立读取任务核对结果。

`execution.claimant.assignment.state` 只描述执行者写入，`execution.claimant.start_date_assignment.state` 只描述开始日期写入；`start_date_assignment.value` 是本次要写入的 `claim.claimed_at`。两个状态均可为 `applied`、`already_assigned`、`skipped`、`failed`、`indeterminate`，执行者另有 `conflict`。`applied` 和 `already_assigned` 分别表示写入后一致或原本已是目标值；`skipped` 表示本次未写入，`detail` 说明写开关、授权或字段未知等原因；`failed` 是明确失败；`indeterminate` 表示结果待核。两个字段必须分别报告，允许部分成功。任一为 `indeterminate` 时保留原 `request_id`，先用 `get` 或 `trace` 对账，禁止换 ID 重发；另一字段成功不能把整体报告为成功。

### 验收失败场景

| 场景 | 结果 |
| --- | --- |
| 工作项或验收项缺失 | `409 TB_ACCEPTANCE_MISSING`，不回写 |
| 验收项未全部完成 | `409 TB_ACCEPTANCE_INCOMPLETE`，不回写 |
| 验收项被删除、改名或减少 | `409 TB_ACCEPTANCE_INCOMPLETE`，不回写 |
| 证据为空 | `409 TB_EVIDENCE_REQUIRED`，不回写 |
| 已知阻塞未完成、被取消或未知 | `409 TB_BLOCKERS_UNRESOLVED`，不回写 |
| 已知子任务未关闭 | `409 TB_CHILDREN_OPEN`，不回写 |
| TB 已人工完成、取消或归档 | `409 TB_TASK_CLOSED`，`data` 含 `remote_done`、`remote_archived`、`remote_stage`，不写验收。状态映射为 `cancelled` 或 `done` 但 `isDone=false` 同样拒绝 |
| 回写超时 | 验收本地记录，`writeback.state=indeterminate` |
| 写开关关闭 | 验收本地记录，`writeback.state=disabled` |

验收通过后 Memhub 工作项 `stage` 记为 `done`，版本加 1。开启写入且个人授权允许时，Panel 尝试完成当前 TB 任务。前置依赖是否解除取决于 TB 实际业务状态。验收子任务不会流转父任务。普通 `create`/`update` 也可以按工作流流转到 `done`，但不生成验收摘要或执行时间证据；无本次验收记录时，不能把已有 `acceptance` 当作本次结果。

流转目标取团队 `statusMap` 中映射为 `done` 的状态与 `teambition.task.tfs-available` 当前允许目标的交集。只有唯一匹配才调用 `teambition.task.update-status`。终态可能包括作废，不能仅按 `kind=end` 选取。官方 MCP 没有原子版本条件，写前检查只能缩小并发修改窗口，写后仍要回读。

任务从非完成状态新进入已完成且回读确认后，Panel 使用该次 TB `accomplishTime` 调用任务级 `dueDate` 写入。写后再次回读 `external.start_date`、`external.due_date` 和 `external.accomplish_time`；`startDate` 等其他字段必须保持不变。重复请求、历史完成、失败、远端变化或未授权不重写。结果为 `indeterminate` 时保留原 `request_id`，只读对账，禁止换 ID 重发日期写入。

验收摘要回读确认后才尝试业务流转。评论会改变 `updated`，因此提交验收前按原版本核对，评论后重新读取当前任务和可用状态。再次查询时，`acceptance.transition` 说明该次验收发起的流转结果，`external` 反映最新业务状态。后续人工操作可能使两者不同。

| `acceptance.transition.state` | 核对方式 |
| --- | --- |
| `applied` | 已确认目标状态。另查 `execution.teambition.actual_end`，确认 TB 有没有返回有效完成时间。 |
| `skipped` | 本次未发起流转。检查写开关、摘要结果和历史记录。 |
| `unavailable` | 检查团队映射和当前可用目标，不能默认选第一个终态。 |
| `failed` | 检查 `detail` 中的拒绝或远端变更原因，重新查询任务。 |
| `indeterminate` | 已尝试流转，结果待核。用原请求编号对账，禁止重发流转。 |

### 执行时间与 TB 时间

2026-12-22 用官方 MCP 只读核对了 `task.query` 的输出定义、`task.update` 和 `task.update-status` 的入参，以及试点项目的字段定义。任务详情提供计划日期 `startDate`、`dueDate` 和系统完成时间 `accomplishTime`，没有实际开始字段。该项目的 21 个自定义字段均无实际时间映射。两个更新工具都不接受原生实际起止参数。其他项目不能据此推断存在相同的自定义字段。

同日只读回查缺陷引用的两条已完成任务，两条都没有计划日期，`accomplishTime` 分别为 `2026-12-20T00:51:44.348Z` 和 `2026-12-20T00:52:12.417Z`。未完成的缺陷返回空字符串。该核对只验证官方读取能力，写入、超时和并发用本地模拟上游验证。

领取不向 TB 发评论。验收时在同一条摘要中记录 Agent 执行起止时间。业务流转后以任务详情中的 `accomplishTime` 核验 TB 完成时刻。领取同步只覆盖执行者和 `startDate`；新进入已完成时按该次 `accomplishTime` 覆盖 `dueDate`。若本地验收时间早于领取时间，返回 `409 TB_CLOCK_SKEW` 并停止写入。若 TB 原有完成时间早于 Agent 开始时间，保留原值并提示 `TB_ACCOMPLISH_TIME_BEFORE_START`。

应用授权的 [OpenAPI 历史完成时间订正接口](https://open.teambition.com/docs/apis/6af51a0592244c2db3f7e2a8)用于已完成迁移任务的历史数据订正。日常验收使用个人授权 MCP，不申请应用令牌、不改写历史完成时间。

| 回读项 | 判断依据 |
| --- | --- |
| Agent 执行 | `execution.agent_started_at` 和 `execution.agent_completed_at` 使用 UTC。历史领取见 `trace.claims[].claimed_at`，`at` 仍表示状态更新时间。 |
| 验收评论中的时间 | `execution.teambition.summary_times.state=applied` 要求评论里的两行时间与本地记录一致。仅确认评论存在无法证明时间一致。 |
| TB 实际开始 | `execution.teambition.actual_start.state=unsupported`。不从任务级 `startDate`、绑定时间或历史更新时间推算；领取同步后的 `external.start_date` 也不是原生实际开始。 |
| TB 完成 | `execution.teambition.actual_end.state` 区分有效时间（`observed`）、字段为空（`not_set`）、值无效（`invalid`）、未返回字段（`unknown`）和回读失败（`unavailable`）。`external.accomplish_time` 来自任务详情。 |
| 截止日期写入 | `complete` 读取 `acceptance.due_date_assignment`；普通 `create`/`update` 读取顶层 `due_date_assignment`。`applied` 只证明 `external.due_date` 与本次目标一致，不替代业务状态或 `accomplishTime` 核验。 |

验收摘要只包含 Agent 标识和执行时段、验收项计数、证据摘要、内部任务 ID、可选详情链接和对账标记。验收项原文、证据原文、标题、会话标识、记忆原文和本地附件链接不会写入 TB。

```text
Memhub Agent 验收通过
Agent: agent-a
开始（UTC）: 2026-12-22T02:12:00.000Z
结束（UTC）: 2026-12-22T03:41:00.000Z
验收项: 3/3
证据: sha256:0123456789abcdef
任务: task-tb-0123456789abcdef0123456789abcdef
详情: https://memhub.example/#/workbench?task_id=task-tb-...
memhub:op:<对账标记>
```

未配置 `PANEL_TEAMBITION_PUBLIC_BASE_URL` 时省略详情行。对账标记由回执键与请求摘要派生（第 6 节），不含正文。

## 8. 图文附件

`create` 和 `update` 支持 `images` 与 `description_parts`，规则与现有 `manage_project_task` 相同：每张图片必须在 `description_parts` 中引用，单图不超过 20 MiB，每批不超过 8 张。

图片始终保存为 Memhub 侧附件，路径为 `/api/v1/task/{task_id}/attachments/{file_id}`。读取经过团队、绑定和成员权限校验，返回实际字节，不是占位符。TB 任务和独立任务共用同一受控附件接口。

`PANEL_TEAMBITION_ATTACHMENT_WRITE_ENABLED=true` 时，Panel 调用模拟上游上传，随后回读并比较 SHA-256。一致才标记 `attachments.remote[].state=applied` 并记录远端附件 ID；不一致返回 `TB_ATTACHMENT_NOT_APPLIED`。关闭时图片只存本地，返回 `state=disabled` 和 `reason=attachment_write_disabled`，TB 描述中的图片位置写为 `[图片: 文件名]`，不写本地 URL。

带图创建和更新按操作键、图片位置和 SHA-256 逐张核对。相同内容的图片不能共用一次上传结果。任务已创建但本次图片缺失时保留 `missing`，其他请求的附件不参与判定。上传结果不明时返回 `TB_ATTACHMENT_INDETERMINATE`，哈希不符时返回 `TB_ATTACHMENT_NOT_APPLIED`。重试仅对账，不自动重传。原先禁用上传的附件不能在启用后被当作已上传。

返回的 `description` 是带本地附件链接的 Memhub 视图；`external` 中的远端正文保持纯文本。Memhub 侧描述单独保存，不进入操作回执。

## 9. 原链接与追溯

`external.url` 由 `PANEL_TEAMBITION_TASK_URL_TEMPLATE` 生成，占位符为 `{project_id}` 和 `{external_id}`。未配置时返回 `null`，工作台显示外部任务编号，不猜测链接。

`bind` 和 `context` 接受可选 `session_id`，用于记录本人会话与任务的关联。重复调用更新 `last_seen_at`，不新增重复记录。`trace.sessions` 只返回调用者本人 Agent 的会话。

停用 TB 后，`POST /api/v1/teambition/trace` 仍可读取本地绑定、会话、领取、验收和附件元数据：

```json
{ "team_id": "team-a", "agent_id": "agent-a", "task_id": "task-tb-..." }
```

该接口不调用 TB，返回 `teambition_enabled: false` 和本地记录；文件损坏时返回 `500 TB_COLLABORATION_STORE_INVALID`，不覆盖。附件读取同样不依赖 TB 在线。历史任务、独立模式和 TAPD 导入不受影响。

## 10. 错误码

| HTTP | 错误码 | 场景 |
| --- | --- | --- |
| 400 | `MISSING_*`、`INVALID_*`、`TB_OPERATION_UNSUPPORTED`、`TB_REQUEST_ID_REQUIRED`、`TB_OFFSET_UNSUPPORTED`、`TB_IMAGES_UNSUPPORTED`、`TB_LOCAL_FIELD_REQUIRES_PREPARE`、`TB_DEPENDENCY_REQUIRES_OPERATION`、`TB_REMOTE_VERSION_REQUIRED`、`TB_EXPECTED_REVISION_REQUIRED`、`TB_EXPECTED_REVISION_UNSUPPORTED`、`TB_LIST_FILTER_UNSUPPORTED`、`TB_CLAIM_REQUIRES_OPERATION`、`TB_STAGE_REQUIRES_OPERATION`、`TB_SCHEDULE_READ_ONLY` | 参数缺失或不合法 |
| 401 | `INVALID_USER_KEY` | 用户 key 无效 |
| 403 | `NOT_TEAM_MEMBER`、`TB_NOT_CONNECTED`、`TB_AUTH_REJECTED`、`TB_AGENT_NOT_OWNED`、`TB_AGENT_NOT_BOUND`、`TB_PROJECT_NOT_AUTHORIZED`、`TB_SCOPE_NOT_AUTHORIZED`、`TB_USER_MISMATCH`、`TB_BINDING_IDENTITY_CHANGED`、`TB_REQUEST_SCOPE_MISMATCH`、`TB_ATTACHMENT_ACCESS_DENIED` | 身份、成员、Agent、授权或附件访问不满足 |
| 404 | `TB_BINDING_NOT_FOUND`、`TB_TASK_NOT_FOUND`、`TB_ATTACHMENT_NOT_FOUND` | 映射、任务或附件不存在 |
| 409 | `TB_REMOTE_CHANGED`、`TB_REVISION_CONFLICT`、`TB_ALREADY_CLAIMED`、`TB_NOT_READY`、`TB_NOT_CLAIMED`、`TB_TASK_CLOSED`、`TB_ACCEPTANCE_MISSING`、`TB_ACCEPTANCE_INCOMPLETE`、`TB_EVIDENCE_REQUIRED`、`TB_BLOCKERS_UNRESOLVED`、`TB_CHILDREN_OPEN`、`TB_DEPENDENCY_CYCLE`、`TB_GRAPH_INCOMPLETE`、`TB_STATUS_MAPPING_UNAVAILABLE`、`TB_PAGE_INCOMPLETE`、`TB_PAGINATION_LOOP`、`TB_WRITE_INDETERMINATE`、`TB_REQUEST_ID_REUSED`、`TB_WRITE_NOT_APPLIED`、`TB_WRITE_AMBIGUOUS`、`TB_ATTACHMENT_NOT_APPLIED`、`TB_ATTACHMENT_INDETERMINATE`、`TB_RECONCILIATION_UNSUPPORTED`、`TB_BINDING_STALE`、`TB_DETAIL_CHANGED`、`TB_GRANT_CHANGED` | 状态冲突或结果不明 |

`TB_EXPECTED_REVISION_REQUIRED` 与 `TB_REVISION_CONFLICT` 的 `data.current_revision` 是当前工作项版本；`TB_WRITE_INDETERMINATE` 在上游写入已发出后被授权变化触发时，`data.cause` 为原始错误码。
| 500 | `TB_COLLABORATION_STORE_INVALID` | 本地回执存储损坏 |
| 502 | `TB_UPSTREAM_ERROR`、`TB_MCP_INVALID_RESPONSE`、`TB_WRITE_FAILED` | 上游异常 |
| 503 | `TB_NOT_CONFIGURED`、`TB_WRITE_DISABLED`、`TB_DEPENDENCY_WRITE_UNVERIFIED`、`TB_ATTACHMENT_WRITE_UNVERIFIED`、`TB_QUERY_UNAVAILABLE` | 功能关闭或依赖未验证 |

## 11. Python 适配要求

`agents/codex/mcp-hooks` 的 `manage_project_task` 在 Teambition 任务上改走本契约，不再返回一期只读提示：

1. `mem:list-tasks` 对 TB 任务使用 `operation=list`，传 `team_id`、`agent_id`、`teambition.project_id` 和 `page_token`；`all=true` 时遍历到 `nextPageToken=null`。不要把 TB 任务混入本地 `issue/list`。
2. `mem:get-task` 使用 `operation=get`，传内部 `task_id`；返回视图保留 `read_only: true` 和 `untrusted_content: true`，但 `work_item`、`claim`、`acceptance`、`attachments`、`trace` 可用。
3. `mem:create-task` 在 TB 项目使用 `operation=create`；创建父任务或子任务时，`issue.parent_id` 必须是内部 `task-tb-...`。
4. `mem:update-task` 使用 `operation=update` 并传 `request_id`、`expected_revision` 和 `teambition.updated`。遇到 `TB_REMOTE_CHANGED` 或 `TB_REVISION_CONFLICT` 时先 `get` 再形成新补丁，不自动换版本重试。
   `create` 和 `update` 不接受 `issue.blocked_by`，Panel 返回 `TB_DEPENDENCY_REQUIRES_OPERATION`。新增依赖时调用 `operation=dependency`，传 `issue.blocked_by`、`teambition.updated` 和 `request_id`，并处理 `TB_REMOTE_VERSION_REQUIRED`、`TB_REMOTE_CHANGED`、`TB_DEPENDENCY_CYCLE` 和 `TB_GRAPH_INCOMPLETE`。
   `dependency` 还必须传 `expected_revision`（第 6.0 节）。
5. `mem:comment-task` 使用 `operation=comment`，必须传 `request_id` 和 `expected_revision`。`TB_WRITE_INDETERMINATE` 时不要换 `request_id` 重发，先 `get` 或 `trace` 对账。
6. `mem:claim-task` 使用 `operation=claim`，必须传 `expected_revision`（取最近一次读取的 `work_item.revision`）。领取前必须已有 `prepare` 记录，并把最新 `external.updated` 传给 `teambition.updated`；返回 `TB_ALREADY_CLAIMED` 时保留原任务，不自动领取下一项。`release` 同样要求 `expected_revision`。
7. `mem:complete-task` 先确认已用 `prepare` 登记验收项（第一次可省略 `expected_revision`，重复 `prepare` 必须传），再用最新 `expected_revision` 和 `teambition.updated` 调用 `operation=complete`。不得删除、改名或减少既有验收项，`prepare` 不能设置 `assignee_agent_id` 或关闭阶段。只有本次 `acceptance.writeback.state=applied` 才能报告 TB 已收到验收摘要。用 `get` 分别核对 Agent 执行时段、流转结果、`acceptance.due_date_assignment`、当前业务状态和 TB 完成时间。普通 `mem:create-task` / `mem:update-task` 流转到 `done` 时，读取顶层 `due_date_assignment`，不能把已有验收记录当本次结果。
   `issue.parent_id` 使用内部任务 ID。新操作先读取最新版本，原样重试则保留首次提交的版本和请求 ID。
8. `project_session` 绑定和恢复时，在 `bind`、`context` 请求中传 `session_id`，以便工作台追溯本人会话。会话 ID 只用于本地关联，不写入 TB。
9. 图片继续使用 `images` 和 `description_parts`。`attachments.remote[].state=disabled` 时明确告知“图片仅保存在 Memhub，未上传 TB”，不要提示已同步。`state=indeterminate` 或收到 `TB_ATTACHMENT_INDETERMINATE`/`TB_ATTACHMENT_NOT_APPLIED` 时提示上传结果不明，不要换 `request_id` 重发。
10. 写开关关闭时，`prepare`、`claim`、`release`、`complete` 仍可记录本地状态；`create`、`update`、`comment` 和 TB 回写返回 `TB_WRITE_DISABLED`，不得伪装成功。

## 12. 本地验证

### 2026-12-24 本地回归

在仓库根目录运行以下命令。

```bash
python3.11 -B -m unittest discover -s agents/codex/mcp-hooks/tests -q
```

210 项测试通过。覆盖 Hooks 指令、MCP 工具说明、`teambition.updated` 透传、领取时执行者和开始时间回读、完成时 `due_date_assignment` 的字段位置、`external.accomplish_time` 核验、45 秒领取和完成超时及失败不重复写入。测试使用本地模拟服务。真实授权及生产回写需单独验证。

### 2026-12-23 领取人回归

Panel 类型检查和构建通过。Panel 的 TB 相关测试通过 237 项，其中 8 项覆盖领取人。真实迁移数据测试因未提供导出文件及对应范围配置跳过。Core 的 TB 查询测试通过 58 项，Python MCP 和 Hooks 测试通过 190 项。

本地使用模拟 TB，真实 Python MCP 和 Panel 通过 HTTP 联调。首次领取补写当前授权用户，详情回读的执行人与领取人一致。固定时钟后释放并立即重领，第二次领取返回 `already_assigned`，没有重复写入。提交验收后，独立查询仍能核对第二次领取的身份和指派结果。

官方接口只读核对了任务详情中的空执行人和 `task.update` 的参数。真实环境执行人写入、并发改派和权限拒绝未在线验证。

### 2026-12-22 验收与完成时间回归

| 验证范围 | 结果 |
| --- | --- |
| Panel 类型检查和构建 | PASS |
| Panel 的 `tests/teambition` 和 `tests/teambition-auth.test.ts` | 228 项通过，1 项因未提供真实迁移导出文件和对应范围配置跳过 |
| MemoryCore 的 `src/task-source/teambition` | 58 项通过 |
| Python 3.11 的 `agents/codex/mcp-hooks/tests` | 190 项通过 |
| Python 3.12 跨进程探针 | PASS。通过 MCP 和 Panel 访问模拟 TB，确认仅流转一次，独立读取到目标状态、`isDone=true` 和 `accomplishTime`，前置阻塞解除。 |
| 新版自动流转在真实 TB 上写入 | NOT_RUN |

### 2026-12-18 原始验证记录

| 命令 | 结果 |
| --- | --- |
| `cd MemoryPanel && npx tsc --noEmit` | PASS |
| `cd MemoryPanel && npm run build && node_modules/.bin/vitest run` | PASS，25 个文件共 354 项，无跳过 |
| 协作专项 | 已包含在 Panel 全量结果中，覆盖版本冲突、撤权、父项读回、附件和回执隔离 |
| MemoryCore 任务来源、任务服务、SQLite 和记忆关联回归 | PASS，12 个文件共 173 项，无跳过 |
| `cd agents/codex/mcp-hooks && python3.12 -m unittest discover -s tests -q` | PASS，146 项 |
| `python3.12 MemoryPanel/tests/teambition/python_collaboration_probe.py` | PASS，真实 MCP 与本机模拟上游，未发现失败项 |

本地覆盖的场景：

- 验收失败：验收项未完成、条目被删除、证据为空，均不写 TB。
- 人工关闭：TB `isDone=true` 时拒绝验收，分别保留远端关闭状态。
- 回写超时：`writeback.state=indeterminate`，复用原 `request_id` 只读对账，不重发评论、不谎报 `applied`。
- 正文保护：TB 摘要只含固定模板、计数和证据哈希；操作回执不含标题、正文、评论或证据。
- 远端删除：`get` 和 `complete` 返回 `TB_TASK_NOT_FOUND`，本地 `trace` 仍可追溯。
- 子项与状态：真实创建子任务并建立 `parentTaskId`，完成 `todo → in_progress → done` 流转。
- 依赖：`create`/`update` 的 `blocked_by` 明确拒绝；`dependency` 校验远端版本、幂等重试、直接与传递环检测。
- 图完整性：远端新增未绑定子项、远端新增前置、重复分页令牌、空页带令牌均拒绝完成。
- 并发与条件写：双 Agent 同时领取只允许一个成功；CAS 版本冲突不写入。
- 附件：本地上传后可按受控接口读回原始字节；远端上传回读校验 SHA-256；关闭时明确标记 `disabled`。
- 停用追溯：`trace` 校验本人 Agent 归属和团队，不返回远端正文。
- 版本前提：`prepare`（重复）、`claim`、`release`、`comment`、`dependency`、`complete`、`update` 缺失或过期 `expected_revision` 均在写入前拒绝；首次 `prepare` 从 0 开始；同 `request_id` 重试先对账再看到已推进的版本。
- 锁与标识：同一任务分别用内部和外部标识并发领取只允许一个成功；按外部标识发起的 `prepare` 回执能被 `trace` 追溯。
- 授权复核：`prepare` 读取期间断开授权不落绑定和工作项；`update` 回读期间断开或换号返回 `TB_NOT_CONNECTED`/`TB_GRANT_CHANGED` 且不写入；等待任务锁期间断开授权的排队请求不写入；上游写入发出后断开授权记 `indeterminate`；换号后写操作返回 `TB_BINDING_IDENTITY_CHANGED`。
- 工作项守卫：`prepare` 不能设置 `assignee_agent_id`、不能写入 `done`/`cancelled`、不能删除已知阻塞；其他 Agent 持有活跃领取时 `prepare` 返回 `TB_ALREADY_CLAIMED`。
- 状态映射：TB 状态映射为 `cancelled` 且 `isDone=false` 时 `complete` 返回 `TB_TASK_CLOSED`；领取后远端新增前置依赖时 `complete` 返回 `TB_BLOCKERS_UNRESOLVED`。
- 列表过滤：`ready`、`state`、`query`、`stage`、`triage`、`parent_id` 过滤生效；`parent_id` 返回内部 ID；`external.executor_id` 映射 TB 执行人。
- 附件授权：未绑定该任务的团队成员读取附件返回 `TB_ATTACHMENT_ACCESS_DENIED`。
- 创建回读与对账：TB 未应用父项时 `create` 返回 `TB_WRITE_NOT_APPLIED`，重试按标记找到任务后因父项不一致保持 `partial`；`task.create` 已落库但状态未写入时重试返回 `TB_WRITE_INDETERMINATE`、`pending=["status"]`，调用方用 `update issue.stage` 补齐后原请求才对账为 `applied`，全程只创建一次。
- 写前解析：`create`/`update` 的阶段无 `statusMap` 映射时在任何上游写入前返回 `TB_STATUS_MAPPING_UNAVAILABLE`。
- 标记与身份：内容完全相同、`request_id` 不同的两次 `create` 不共用对账标记，第二次超时后不会认领第一次的任务；换 TB 账号后重试同一 `request_id` 返回 `TB_REQUEST_SCOPE_MISMATCH`。
- 清除父项：`update issue.parent_id=null` 向 TB 发送清除并回读，旧父项 `children` 不再包含该子项。
- 排期只读：`get`/`list` 返回 `external.start_date`、`external.due_date`，空值保持 `null`；请求携带排期字段返回 `TB_SCHEDULE_READ_ONLY`，模拟上游收到排期写入即失败。
- `mapped_stage`：本地验收通过后 `work_item.stage=done` 而 `mapped_stage=todo`、`is_done=false`；未映射状态、`trace` 与停用后的 `trace` 均为 `null`；TB `isDone=true` 时为 `done`。
- 附件结果不明：上传响应丢失后 `create` 返回 `TB_ATTACHMENT_INDETERMINATE`，回执保持 `indeterminate`，同 `request_id` 重试不再上传也不标 `applied`。
- 依赖取消：领取后新增已取消前置，`complete` 返回 `TB_BLOCKERS_UNRESOLVED`，不写评论、不落验收记录。

真实 TB 写能力、真实双账号和多副本存储仍为 `NOT_RUN`。生产保持 `PANEL_TEAMBITION_WRITE_ENABLED=false`，完成真实写试点前不得打开。
