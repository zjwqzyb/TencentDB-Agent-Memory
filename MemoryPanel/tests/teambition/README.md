# Teambition Panel 联调 harness

本目录把 Panel 的 Teambition 一期链路放到本地模拟环境里联调。Panel 路由和 MemoryCore 的只读查询模块是真实代码，Teambition 官方 MCP、OAuth 端点与 Meta 内核是进程内模拟，不使用真实账号，也不访问外网。

| 文件 | 作用 |
| --- | --- |
| `harness.ts` | 可复用的模拟环境：模拟 TB、模拟内核、真实路由挂载到 `/api/v1`，可按需启动回环 HTTP |
| `start-harness.ts` | 独立启动 harness，写出联调文件，供后续 Python 测试复用 |
| `python_mcp_probe.py` | 用 stdio JSON-RPC 驱动真实的 `agents/codex/mcp-hooks/server/server.py` |
| `../teambition-auth.test.ts` | 个人授权回归（原有 12 项） |
| `teambition-bind.test.ts` | 绑定、上下文、映射隔离、幂等、撤权与失败路径 |
| `teambition-http.test.ts` | 真实 HTTP + Python MCP 完整 `project_session` 绑定联调 |
| `teambition-comment-attachments.test.ts` | `mem:comment-task` body+images：权限与版本规则、评论附件回读、幂等重试、结果不明对账、上传失败诊断、不回传历史图片 |

## 启动方式

```bash
cd MemoryPanel

# vitest：进程内调用路由
npx vitest run tests/teambition-auth.test.ts tests/teambition/teambition-bind.test.ts

# 真实 HTTP + Python MCP（需要允许监听 127.0.0.1）
npx vitest run tests/teambition/teambition-http.test.ts

# 独立运行，供后续测试读取联调文件
npx tsx tests/teambition/start-harness.ts --out /tmp/tb-harness/connection.json
```

独立启动时默认预授权用户 a、b，所以 `teambition/status` 直接返回 `connected: true`。传 `--authorize none` 则保持真实行为：OAuth 回调完成前 `status` 为 `connected: false`，这不是 harness 故障。`--no-shared-task` 可去掉两位用户共同可见的 `task-shared`。

沙箱若禁止监听回环端口，`teambition-http.test.ts` 会标明原因并跳过。跳过不代表通过，需在允许回环端口的环境重跑。

## 模拟字段

### Panel 调用身份

| 字段 | 值 |
| --- | --- |
| `X-Tdai-Service-Id` | `instance-a` |
| `X-Tdai-User-Key` | `key-a` 或 `key-b` |
| Memhub 用户 | `usr-a`、`usr-b`，均为 `team-a` 的 active 成员 |
| Agent | `agent-a`（owner `usr-a`）、`agent-b`（owner `usr-b`），均属 `team-a` 且 active |
| 团队范围 | `team-a` → 组织 `org-a` → 项目 `project-a` |

### 模拟 Teambition

| 字段 | 值 |
| --- | --- |
| OAuth `code` | `a` → TB 用户 `tb-a`，`b` → `tb-b`。调用 `oauthAccount('a', 'tb-c')` 可模拟换账号授权 |
| access token | `access-a`、`access-b`；刷新后为 `refreshed-<tbUserId>-<n>` |
| refresh token | 首次 `refresh-a`、`refresh-b`；刷新后 `refresh-<tbUserId>-<n>` |
| 默认可见任务 | `tb-a` 可见 `task-tb-a`，`tb-b` 可见 `task-tb-b`，`content` 为 `Task for <tbUserId>`，`note` 为 `null` |
| 共享任务 | 仅 `sharedTasks` 选项或 CLI 默认提供：`task-shared`，两位用户都可见 |
| `updated` | 默认 `2026-12-17T00:00:00.000Z` |
| 分页 | `project.task-query` 按 `pageSize` 与 `pageToken` 切片，`nextPageToken` 是下一页偏移的字符串，末页为 `null` |

官方 MCP 四个只读工具的返回形状：

| 工具 | `structuredContent` |
| --- | --- |
| `teambition.user.me` | `{ orgId, userId, isDisabled }` |
| `teambition.project.query` | `{ result: [{ id, organizationId, name, uniqueIdPrefix, isArchived, isSuspended }] }` |
| `teambition.project.task-query` | `{ result: [{ id, projectId, content, note, updated, startDate, dueDate, accomplishTime, executorId, isArchived, isDone, tfsId, uniqueId, ancestorIds, parentTaskId }], nextPageToken }` |
| `teambition.task.query` | `{ result: [{ ...任务字段, taskId }] }`，只返回该 token 对应 TB 用户可见的任务 |

### 可编程控制项

| 控制项 | 用途 |
| --- | --- |
| `tasks`、`projects`、`agents`、`members`、`memberStatus` | 直接修改模拟数据、归档、成员失效、Agent 归属变更 |
| `tokenUsers`、`unauthorizedTokens`、`disabledTbUsers` | 身份调换、上游 401、TB 账号停用 |
| `revokeBeforeTool` | 下一次调用该工具时直接返回 401，用于回读期间上游撤权 |
| `beforeTool` | 下一次调用该工具前执行异步钩子，用于回读期间本地 disconnect 或重授权 |
| `advance`、`setTokenLifetime`、`rejectRefresh`、`setRevocationStatus` | 过期、刷新、撤销失败 |
| `restart` | 用同一组文件重建服务，验证跨重启稳定；可改 `enabled` 与团队范围 |

### 评论图片附件

harness 模拟官方 MCP 的附件链路，全部在进程内完成，PUT 不会出网：

| 环节 | 模拟行为 |
 --- | --- |
| `teambition.task.upload-token-create` | 校验官方参数（`taskId`、`fileName`、`fileSize`、`fileType`），签发 `file-token-N`，返回 `result.{token, uploadUrl, upload.ContentType}`，`uploadUrl` 指向固定的 OSS 主机 |
| PUT 到 `uploadUrl` | 只接受 `redirect: 'error'` 且 `credentials: 'omit'` 的 PUT，记录到 `putCalls`（大小、哈希、请求头名，官方适配不发送任何头），令牌一次性且绑定任务 |
| `teambition.task.comment` 带 `fileTokens` | 把已上传文件挂到评论，活动行的 `content` 为官方信封 `{"attachments":[],"comment":"...","files":["24 位小写十六进制文件 id"]}`，文件 id 形如 `a00000000000000000000001` |
| `teambition.task.file-query` | 只接受 `{taskId, activityId, fileIds, needSign:false}`，按活动行核对后返回 `result:[{id,fileName,fileSize,mimeType,created,downloadUrl}]`，其中 `downloadUrl` 带假签名，用于验证适配层不会持久化敏感字段；`capabilities.fileQuery = false` 时返回 `{ error: 'unsupported' }` |
| `capabilities.attachmentUpload = false` | 凭证接口返回 `{ error: 'unsupported' }` |
| `failNext` 键 `attachment-upload` | `timeout` 抛出 `AbortError`、`error` 返回 403、`lost` 存储后丢弃响应 |
| `beforeTool` 键 `attachment-upload` | 首次 PUT 前执行一次钩子，用于模拟多图上传中途授权变化 |
| `uploads` | 已签发凭证及其存储结果，`attachedTo` 标记被哪条评论使用 |

`restart({ attachmentWriteEnabled })` 可在不重建授权的情况下切换附件开关。

## 路径

| 路径 | 说明 |
| --- | --- |
| `POST /api/v1/teambition/status` | `{ team_id }` → `{ configured, connected, default_project_id? }` |
| `POST /api/v1/teambition/start` | 发起 OAuth，返回 `authorization_url` |
| `GET /api/v1/teambition/callback` | 模拟 OAuth 回调，写入个人授权 |
| `POST /api/v1/teambition/disconnect` | 删除本人授权 |
| `POST /api/v1/teambition/projects` | `{ team_id }` → `{ items: [{ id, name }] }` |
| `POST /api/v1/teambition/tasks` | `{ team_id, project_id, page_size?, page_token? }` → `{ items, nextPageToken }` |
| `POST /api/v1/teambition/task` | `{ team_id, task_id, project_id? }` → 任务详情 |
| `POST /api/v1/teambition/bind` | `{ team_id, agent_id, project_id, external_id, updated }` → 绑定视图 |
| `POST /api/v1/teambition/context` | `{ team_id, agent_id, task_id }` → 绑定视图 |
| `POST /api/v1/task/list-with-agents` | 真实路由，模拟内核返回空列表，TB 任务不会进入团队任务列表 |
| `POST /api/v1/meta/*` | harness 透传到模拟内核，供 Python 会话流程使用 |
| `POST /api/v1/knowledge/agent-fixed`、`/chat-memory/agent-fixed`、`/skill/list` | 空的 `items`，供绑定后的 `context` 使用 |
| `GET /health` | 存活检查 |

`bind` 与 `context` 的 `data` 形状一致：

```json
{
  "task_id": "task-tb-<32 位小写十六进制>",
  "team_id": "team-a",
  "title": "Task for tb-a",
  "description": "",
  "source_type": "external",
  "external": {
    "provider": "teambition",
    "project_id": "project-a",
    "external_id": "task-tb-a",
    "updated": "2026-12-17T00:00:00.000Z"
  },
  "agent_id": "agent-a",
  "bound_at": "<ISO 8601>",
  "remote_changed": false
}
```

错误统一为 `{ code: <HTTP 状态>, message: <TB_* 错误码>, data: null }`。

## Python MCP 联调

`start-harness.ts` 与 HTTP 用例都会写出联调文件，主要字段：

| 字段 | 说明 |
| --- | --- |
| `base_url` | 回环地址，例如 `http://127.0.0.1:端口` |
| `config_dir` | 含 `harness-a.json`、`harness-b.json`，字段与 `project_api.py` 要求一致 |
| `state_dir` | Python 运行时 `runtime.sqlite3` 的根目录，按用户分目录 |
| `users` | 每位用户的 `user_id`、`user_key`、`tb_user_id`、`agent_id`、`project_key`、`config_path` |
| `tasks` | 每个 TB 用户可见的任务夹具 |
| `paths`、`headers` | 路径与请求头名 |
| `python_adapter.server_dir` | `agents/codex/mcp-hooks/server`，`server.py` 与 `project_api.py` 所在目录 |

探针用法：

```bash
python3 MemoryPanel/tests/teambition/python_mcp_probe.py /tmp/tb-harness/connection.json a full
python3 MemoryPanel/tests/teambition/python_mcp_probe.py /tmp/tb-harness/connection.json b select task-tb-...
python3 MemoryPanel/tests/teambition/python_mcp_probe.py /tmp/tb-harness/connection.json a context
```

| 场景 | 步骤 |
| --- | --- |
| `full` | `choices` 列项目 → 两页任务 → `confirm_assets` → `select_team` → `select_agent_task` 带 Teambition 选择 → `get_project_agent` |
| `select` | 新会话中仅用 `task_id` 完成 `select_agent_task`，未绑定时应被拒绝 |
| `rebind` | 已绑定会话重新 `select_agent_task`，验证幂等 |
| `context` | 直接 `get_project_agent`，用于撤权后复核 |

每个场景输出一行 JSON，`steps` 内逐步给出 `ok`、错误文本和关键字段，供 vitest 断言。
