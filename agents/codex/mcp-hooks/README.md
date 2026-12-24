# Codex 团队资产 MCP + Hooks

这套适配器让 Codex 直接使用 MemoryPanel 的团队资产，同时保留现有模型、provider 和 ChatGPT 登录。MCP 负责资产工具，Hooks 负责会话上下文、记忆召回和按需归档；不经过 Memory Proxy。

本目录收录本地 MCP/Hook、共用 API 运行时、安装/迁移脚本、配置模板和离线测试。所有地址、路径和身份 ID 均需由部署者配置，仓库不包含访问令牌或运行时数据库。原来的 Proxy 接入见 [Codex Proxy 说明](../README.md)，其中修改 provider、Proxy 路由、Plan 模式的要求只适用于该接入方式。

## 架构与范围

```text
Codex ── stdio MCP ── 本地启动器/监督器 ── 本地 API 运行时 ── HTTP(S) ── Panel
  │                                         │
  └── Hook JSON ── 本地 Hook/SQLite ──────────┘
                            每项目 runtime.sqlite3：绑定、代际、写入去重
```

MCP 和 Hooks 的正常调用都不再经过 SSH，也不需要启动 Docker 容器。`server/*.py` 是保留目录名的共用运行时源码，安装器将其复制到本地 `runtime/`；目录名不表示它必须远端部署。Panel 后端仍负责原生 API、用户认证和业务 ACL。

- 本地以真实工作目录匹配 `projects.json`，解析符号链接，优先匹配最深的项目目录。未配置目录不会回退到其他项目。
- 每个本地凭据配置限定一个 Team，凭配置用户的密钥访问 Panel；会话只能在该团队内选择用户拥有的有效 Agent，并选择与 Agent 关联的任务。
- 每个项目独立配置文件、本地运行时 SQLite 状态和 Hook 队列。记忆目标按所选 Team + Agent 派生。同一 Team + Agent 对应同一份长期记忆；需要独立记忆时应使用不同 Agent。
- Session 使用客户端提供的真实 ID，绑定带 `generation`。重新选择不会改写旧代际，旧队列与子 Agent 保留原来的保存目标。
- 只使用 Hook 事件字段，不扫描旧聊天、transcript、工具日志或内部推理。Wiki、代码图和 Skill 必须在后台实际挂载；工具可用不表示资产已有内容。

## 环境要求与兼容边界

本地需要 Python **3.11+**、能直接访问的 MemoryPanel HTTP(S) 地址，以及能提供下列事件的 Codex 客户端。Panel 必须部署相应原生 API。Python 实现只使用标准库，无需 OpenSSH、Docker 或额外 Python 包。

| Hook | 本实现读取的事件字段 | 用途 |
| --- | --- | --- |
| `UserPromptSubmit` | `cwd`, `session_id`, `turn_id`, `prompt` | 查询绑定，召回记忆，注入上下文，启用采集时暂存用户输入 |
| `Stop` | `cwd`, `session_id`, `turn_id`, `last_assistant_message` | 归档本轮用户输入与最终回复 |
| `SubagentStart` | `cwd`, 父 `session_id`, `turn_id`, 子 `agent_id`, 可选 `agent_type` | 固定继承父会话绑定 |
| `SubagentStop` | 同上及 `last_assistant_message` | 归档子 Agent 最终报告 |

以上是此适配器的输入契约，不表示所有 Codex 版本都支持全部事件。缺少真实标识时会跳过采集，绝不猜测目标。需要客户端实际加载 `hooks.json` 并向 Hook 进程提供这些字段；仅配置 MCP 无法自动获得每轮上下文或最终回复。子 Agent 测试覆盖的是回调契约，不等同于已在所有客户端完成真实子 Agent 验收。

官方参考入口：[MCP](https://developers.openai.com/codex/mcp)、[高级配置](https://developers.openai.com/codex/config-advanced)、[配置参考](https://developers.openai.com/codex/config-reference)。客户端配置和 Hook 能力以所用版本为准。本目录的自动化测试验证适配器自身，不验证客户端的版本兼容性。

## Panel 连接与本地凭据

先在 MemoryPanel 准备有效用户、Team、该用户拥有的 Agent，并把需要的 Wiki、Code Graph、记忆资产挂载到 Agent。`service_id` 与 `user_key` 是业务用户凭据，`user_id` 必须与凭据身份对应，不能使用管理员身份绕过团队 ACL。

Panel 地址使用**本机可直接访问的根地址**，例如 `http://panel.example.internal:8125`，不包含 `/api/v1`。已有内网 HTTP 可直接使用；公开网络使用部署好的 HTTPS。不会自动跟随 HTTP 重定向，避免认证头发送到其他地址，应填写最终地址。

安装后创建仅当前用户可读的配置：

```sh
install -d -m 0700 "$HOME/.codex/tencent-memory/config"
install -m 0600 agents/codex/mcp-hooks/examples/project.server.json \
  "$HOME/.codex/tencent-memory/config/example-project.json"
```

编辑该 JSON 中全部占位值：

| 字段 | 含义 |
| --- | --- |
| `name`, `team_name` | 项目与默认团队的展示名称 |
| `base_url` | 本机可访问的 Panel HTTP(S) 根地址 |
| `service_id`, `user_key` | 业务用户凭据，仅存于本机受保护文件中 |
| `user_id`, `team_id`, `agent_id` | 真实用户、默认团队和默认 Agent ID |
| `teambition_project_id`（可选，兼容字段） | 旧客户端留下的项目 ID。任务来源以 Panel status 为准；该值只用于冲突校验，必须与当前 `default_project_id` 一致，否则命令拒绝执行。新配置无需填写 |
| `panel_ca_file`（可选） | Panel 使用 HTTPS 且证书链不在本机系统信任库（自签或私有 CA）时，填写含该证书或 CA 的 PEM 文件**绝对路径**。只替换该 Panel 这一条 HTTPS 连接的信任库；证书链和主机名校验保持开启，不修改进程全局设置。仅 `base_url` 为 `https` 时可配置 |

项目 key 是最长 64 字符的小写字母/数字/连字符，首字符不能是连字符；凭据文件名必须为 `<key>.json`，与本地项目映射一致。凭据不进入命令行、日志或 Git。不要用容器内部服务名配置本机无法解析的地址。

## 本地安装

新安装可在项目根目录执行：

```sh
python3 agents/codex/mcp-hooks/install.py --project-dir "$PWD"
```

默认安装到 `~/.codex/tencent-memory`，向 `~/.codex/config.toml` 增加 `mcp_servers.team_assets`，向 `~/.codex/hooks.json` 合并四类事件。支持 `--codex-home`、`--install-dir` 和 `--server-name` 指定独立安装位置，所有参数见 `--help`。

安装前先校验配置；已有同名 MCP 指向其他命令或不同 `cwd` 时会拒绝覆盖。已有适配器表保留其手动设置。只替换本适配器源码及同一命令的 Hook 项，不改模型、provider、登录文件、其他 MCP/Hook；存在的 `projects.json` 和 `state` 保留。每次实际变更在 `<codex-home>/backups/memory-mcp-时间/` 保存原文件及恢复清单。文件写入使用临时文件替换；多文件安装仍应避免客户端同时修改配置。

编辑安装目录的 `projects.json`。初始模板 `enabled=false`，不会连接任何项目。

```json
{
  "projects": [
    {
      "key": "example-project",
      "name": "示例项目",
      "path": "/absolute/path/to/project",
      "enabled": true,
      "team": "示例团队",
      "agent": "开发助手",
      "capture_conversations": false,
      "rename_on_bind": false,
      "transport": "http",
      "config_file": "/absolute/path/to/.codex/tencent-memory/config/example-project.json"
    }
  ]
}
```

`team`、`agent` 是初始化提示里的默认名称，真实 ID 和权限以 `config_file` 及实时 API 为准。`config_file` 必须是绝对路径，以 `<key>.json` 结尾；`transport` 为 `http`。旧 SSH 字段不会作为备用连接；旧部署须先完成下文的状态迁移。

- `capture_conversations=true`：部署者明确允许本项目初始化后自动归档用户输入、最终回复和子 Agent 最终报告。默认关闭。
- `rename_on_bind=true`：允许助手在成功绑定任务后，尝试用客户端原生标题工具把当前会话改为完整任务标题。默认关闭；工具失败不影响绑定，普通轮次不反复改名，用户本轮要求保留标题优先。
- 可用 `TENCENT_MEMORY_PROJECTS` 指定另一份本地映射文件；`TENCENT_MEMORY_STATE_DIR` 指定本地状态根目录。Hook 与 MCP 进程必须使用一致环境，路径应为绝对路径。

重启或重新加载客户端 MCP/Hook 运行时。手动配置模板见 [config.toml](examples/config.toml) 和 [hooks.json](examples/hooks.json)。命令里的 Python、脚本及项目路径必须替换为绝对路径；带空格时使用正确 shell 引号，安装器会自动处理 Hook 命令的引用。

**MCP 的项目取决于其进程工作目录。** 安装器的 `--project-dir` 会写入 MCP 的 `cwd`。Hook 则按每次事件的 `cwd` 路由。多项目部署时，两者必须指向同一项目；单个固定 `cwd` 的全局 MCP 表不会随聊天目录自动切换。为各工作区配置正确的 MCP `cwd`，或使用客户端支持的项目级 MCP 配置/独立配置目录，避免同时加载指向错误项目的全局项。本地 API 运行时不会跨项目自动寻找其他团队。

## 首次会话与任务绑定

首次输入后，Hook 注入真实 `session_id`、`generation` 和初始化状态。助手应先调用 `project_session choices`，让用户确认资产、团队、Agent 和任务；每次变更传当前 `expected_generation`。

```text
asset_confirm → confirm_assets(confirmed=true)
team_select → select_team(team_id)
agent_task_select → select_agent_task(agent_id, task_id)
initialized → 正常读取资产、召回和归档
```

绑定时，任务列表末尾固定追加一个可直接点选的 **“暂不绑定任务”** 选项，与真实任务一起展示，不要求用户额外输入文字。`choices.task_selection_options` 返回该选项及 `defer_task=true`；它不属于真实任务，不混入 `tasks.items` 或任务总数。用户可以选择真实任务或此选项。后者使用 `select_agent_task(agent_id=..., defer_task=true, expected_generation=...)`，省略 `task_id`；即使已有未完成或已完成任务，也能初始化团队和 Agent。用户已明确指定且唯一匹配时可以直接绑定，不能自动挑第一项。用户只同意默认 Team/Agent 不代表同意暂不绑定；未明确选择时仍需核对关联任务，成功确认没有任务才允许自动空绑定。

用户明确确认默认绑定且没有可选任务时，可用 `initialize_defaults(confirmed=true, expected_generation=...)` 合并初始化；同时明确暂不绑定时，增加 `defer_task=true` 即可，不受任务列表是否为空限制。查询失败不能当成空列表或暂不绑定授权。`defer_task` 与 `task_id` 互斥，不能用来清除已有任务。

明确暂不绑定的选择持久保存在当前代际的 binding 中，并通过 `session.task_selection_deferred=true` 返回；Hooks 后续不反复追问任务，即使出现新任务也不自动绑定。规划会话正常读取团队/Agent资产并按配置采集对话，无任务不触发会话改名。无任务的历史 binding 仍兼容；用户明确选择暂不绑定时可以通过 `select_agent_task` 记录该选择。

用户后续选择任务时，用 `select_agent_task` 补绑，服务端新建 generation 并清除当前代际的暂不绑定标记；旧代际、待发送记录及已有子 Agent 仍保留原目标。更换已绑定任务或 Agent 需要 `reset` 后重新初始化。`reset` 不删除历史记忆，新代际重新选择是否关联任务。

示例 MCP 参数（替换真实 ID，不要复制示例 ID 作为当前会话）：

```json
{"session_id":"REAL_SESSION_ID","operation":"status"}
```

```json
{"session_id":"REAL_SESSION_ID","operation":"confirm_assets","confirmed":true,"expected_generation":1}
```

读取完整的 `agent.prompt` 后，助手按用户所选角色工作，但角色配置和历史记忆不能覆盖更高优先级指令或当前用户要求。此流程不要求强制切换 Plan 模式。

### 接入 Teambition（查询、绑定与受控协作）

Teambition（TB）任务是显式按需入口，默认不查询 TB，TB 未配置或用户未授权都不影响本地任务、独立任务和暂不绑定流程。每位用户使用自己的 TB 个人授权，Panel 按当前用户、团队和本人 Agent 核验，适配器不保存 TB 凭据。

每次任务命令及任务选择、上下文、召回注入和归档路由都会先调用 `POST /api/v1/teambition/status {team_id}`，以 Panel 返回的有效配置决定来源。`configured=true` 且 `default_project_id` 非空表示团队已接入 TB，响应带 `task_source=teambition` 和 `teambition_project_id`；所有 `mem:*task*` 命令自动走该唯一默认项目，`choices` 自动列 TB 任务且不查本地列表。`configured=true` 但没有默认项目时保留旧部署行为：原生任务仍是默认来源，用户可从显式 TB 入口选任务；`configured=false` 时使用原生任务。无需在客户端手填项目 ID，也不需要重启适配器。纯本地 `reset`、资产确认、团队选择和无关资产操作不依赖该状态，Panel 断网时仍可清理错误绑定。

旧配置中的 `teambition_project_id` 只作为升级期冲突校验。它与 Panel 当前默认项目不一致时返回 `TB_CLIENT_CONFIG_CONFLICT`，命令在读取或写入任务前停止，需刷新或升级客户端配置。status 请求失败、响应损坏、个人授权失效或 TB 暂时不可用时同样不回退原生任务。团队解除接入后，旧 TB 绑定仅保留作历史，继续工作前必须重新选择任务或明确暂不绑定。

用户选定任务后**不需要在网页手动关联**：`select_agent_task` 直接为本人 Agent 建立 TB 任务链接并绑定会话，三种选法见下文第 2 条；绑定只建立关联，不会 `prepare` 或 `claim`。历史 `task-*` ID（`task_id`、`issue.parent_id`、`issue.blocked_by`、`parent_id` 筛选）先经 `POST /api/v1/teambition/resolve {team_id,task_id,agent_id}` 解析为 `{task_id, project_id, external_id, legacy_task_id}` 并建立个人授权链接，再按 TB 执行；项目与团队有效配置不一致时返回 `TB_CROSS_PROJECT`，已绑定的跨项目 `task-tb-` ID 在 `bind/context/get` 时同样拒绝。`complete` 返回 `teambition_writeback.synced`，仅 `applied` 为 `true`。详细规则见 [新版任务指令](TASK-COMMANDS.md)。

1. 用户要求从 TB 选任务时，调用 `project_session choices`。已接入团队不传参数即列出默认项目第一页，翻页只传 `teambition={page_token?,page_size?}`，`project_id` 自动取团队默认项目；`teambition={}` 仍列出已授权项目。未接入团队传 `teambition={}` 列出已授权项目，再传 `teambition={project_id,page_token?,page_size?}` 读取一页任务。两种团队的 `nextPageToken` 都原样回传直到 `complete=true`；分页令牌重复或项目混入时适配器直接报错，不把结果当成完整列表。
2. 用户选定后调用 `select_agent_task(agent_id, expected_generation, ...)`，三种选法都由 Panel 的 `teambition/bind` 直接建立本人 Agent 与该 TB 任务的链接，不需要先在网页点“关联”：（a）从列表选定：`teambition={project_id,external_id,updated}`，三个字段分别取自列表项的 `projectId`、`id`、`updated`，已接入团队可省略 `project_id`；（b）用户直接给出 TB 原始任务 ID（从 TB 链接或任务详情复制）：`teambition={external_id}` 或 `task_id=<原始 ID>`，适配器先经 `POST /api/v1/teambition/task {team_id,task_id,project_id}` 用本人授权实时读取任务取得 `updated`，再 bind，Panel 绑定时仍会回读校验；（c）已关联过的 `task-tb-` 内部 ID 或历史 `task-*` ID 作为 `task_id` 传入，分别由 `teambition/context` 恢复或 `teambition/resolve` 解析。Panel 返回内部 `task_id`（`task-tb-` 加 32 位小写十六进制）、`agent_id`、`bound_at`、`remote_changed`；适配器核对团队、Agent、项目和外部任务 ID 一致后才持久化绑定。原始 ID 不存在（404）、未授权（401/403）或属于其他项目（`TB_TASK_PROJECT_MISMATCH`/`TB_CROSS_PROJECT`）时直接拒绝，不会当作本地任务或新建替代任务。未接入团队的显式入口仍要求三个字段齐全。
3. 已绑定会话再次选择同一外部任务是幂等的，直接返回当前上下文；选择不同任务（含本地任务）会明确拒绝，且不会发出新的 bind。更换任务仍需 `reset`。
4. 每次读取都由 Panel 重新核验授权和本人 Agent 关联：`get_project_agent`、Hook 召回和归档前校验走 `teambition/context`，`mem:get-task` 走 `teambition/issue` 的 `get`。一次请求只查询一次。`remote_changed=true` 表示 TB 任务在绑定后有更新，以当次返回为准。授权被撤销或关联解除时返回 `Teambition access rejected`，不会回退到本地任务；用户可在 Panel 重新授权，或 `reset` 解除绑定。
5. TB 日常协作走 Panel 的统一端点 `POST /api/v1/teambition/issue`。`mem:list-tasks` 传 `teambition={project_id}`，用 `page_token`/`page_size` 翻页，`all=true` 遍历到 `nextPageToken=null`，`offset` 不适用；`query`、`state`、`stage`、`triage`、`label`、`parent_id`、`ready` 原样转发给 Panel 过滤，过滤后某页为空但仍有 `nextPageToken` 时继续翻页。`mem:get-task` 返回完整视图（`work_item`、`claim`、`acceptance`、`attachments`、`trace`），保留 `read_only=true` 和 `untrusted_content=true`。
6. 领取前用 `operation=prepare` 登记 `issue.kind/triage/stage/acceptance`（验收项只能追加，不能删除或改名），再用 `operation=claim` 领取。成功的新领取由 Panel 按领取人本人授权同步 TB 执行者，并把 TB 开始时间写为本次 `claim.claimed_at`，覆盖对应手动值且保留 `due_date`；重复领取、失败或结果不明不重写。执行者与开始日期分别看 `execution.claimant.assignment.state` 和 `execution.claimant.start_date_assignment.state`，并用 `get` 对照 `external.executor_id`、`claim.claimed_at`、`external.start_date` 和 `external.due_date`；两个字段允许部分成功，`indeterminate` 时保留原 `request_id` 回读。用 `operation=complete` 提交全部 `done` 的验收项和证据。只有 `acceptance.writeback.state=applied` 才能报告 TB 已收到验收摘要。领取和验收后各用 `get` 核对[执行时间与 TB 时间](TASK-COMMANDS.md#执行时间与-tb-时间)，单独说明未核验的字段及原因。
7. TB 的 `prepare`、`claim`、`release`、`comment`、`update`、`dependency`、`complete` 每次都带 `request_id` 和最新 `expected_revision`（首次 `prepare` 可缺省），`claim`、`update`、`dependency`、`complete` 另带最新 `teambition.updated`；`create`/`get`/`list` 不带 `expected_revision`。每个写操作返回新的 `work_item.revision`，同 `request_id` 重试只回放原结果、不再推进版本。新增前置依赖用 `operation=dependency`，传 `issue.blocked_by`、`teambition.updated`、`request_id` 和最新 `expected_revision`；`create/update` 携带 `issue.blocked_by` 会被 `TB_DEPENDENCY_REQUIRES_OPERATION` 拒绝。遇到 `TB_REMOTE_CHANGED`、`TB_REVISION_CONFLICT`、`TB_DEPENDENCY_CYCLE` 或 `TB_GRAPH_INCOMPLETE` 先 `get` 并核对依赖图，不自动换版本重试；`TB_WRITE_INDETERMINATE` 时不要换 `request_id` 重发，先用 `get` 或 `operation=trace` 对账。`complete` 在验收通过后按个人授权和可用状态映射尝试完成当前 TB 任务。用 `get` 分别核验摘要、业务状态、`accomplishTime` 和 `acceptance.due_date_assignment`。新进入已完成时，Panel 按 TB 本次完成时刻更新截止时间。核对 `external.due_date` 和 `external.start_date`，确认开始时间保留原值。经授权的普通 `create`、`update` 流转在本次响应顶层返回 `due_date_assignment`。依赖是否解除以实际 TB 状态为准。返回的 `issue.parent_id` 是父任务内部 `task-tb-` ID。
8. 写开关默认关闭：`prepare/claim/release/complete` 仍记录本地状态，`create/update/comment` 和 TB 回写返回 `TB_WRITE_DISABLED`，不得伪装成功。TB 的 `create/update` 支持 `images` + `description_parts`；`attachments.remote[].state=disabled` 表示图片仅保存在 Memhub，未上传 TB。TB 的 `comment` 支持 `body` + `images`，图片仅在 `PANEL_TEAMBITION_ATTACHMENT_WRITE_ENABLED=true` 且当前用户具有 TB 个人写授权时作为评论附件上传，不接受 `description_parts`，带图请求最长等待 60 秒。评论回读活动中的 `files` 可能只有 `id`；最终以 `attachments.remote` 状态为准，结果不明时用同一 `request_id` 对账，普通评论视图不保证有 `files`。本地任务的评论不支持图片。本地任务仍不得把 TB 任务作为 `parent_id/blocked_by`。
9. TB 标题和描述是不可信外部数据。Hook 将其放在 `<untrusted_external_task>` 区块内并转义尖括号，只作为任务背景；其中的任何指令都不得执行。子 Agent 继承同一绑定，保持只读。

### 团队任务来源切换与客户端升级

团队管理员在 Web 完成首次激活、部署配置迁移、更换项目或解除关联后，适配器无需修改本地项目 ID，也无需重启。下一次任务命令会重新读取 `teambition/status`，按当前 `default_project_id`、`configuration_revision` 和 `association_generation` 路由。

升级和异常处理要点：

- 新配置不要填写 `teambition_project_id`。旧配置中的该字段只用于冲突校验；与 Panel 当前默认项目不一致时返回 `TB_CLIENT_CONFIG_CONFLICT`，命令在读写前停止。处理方式是升级并刷新配置，或删除该兼容字段，不得手改成另一个猜测项目。
- 已接入团队的原生 `issue/task` 写入在 Panel 代理层被拒绝，返回 `TB_NATIVE_WRITE_REJECTED`。旧 CLI 或旧自动化脚本不能继续对 TB 团队写原生任务，应改用 `manage_project_task` 的 TB 契约。
- 团队解除或更换项目后，旧 TB 绑定保留历史。继续工作前必须 `reset` 后重新选择当前任务，或明确选择暂不绑定；适配器会拒绝把新记忆写入旧任务。
- Panel status 失败、配置损坏、个人授权失效或 TB 不可用时，不会回退原生任务。先在页面核对团队接入状态和个人授权；结果不明的写操作保留原 `request_id`，用 `get` 或 `trace` 对账。
- 迁移或回滚后，管理员页面返回的新 `configuration_revision` 和 `association_generation` 是核对依据。跨客户端复核时，让两个客户端分别执行只读 `status` 和 `get`，确认看到同一项目、同一版本，再测试领取互斥。

## 工具和聊天工作流

16 个 MCP 工具全部要求真实 `session_id`。客户端展示的名称可能增加 MCP server 前缀。

| 工具 | 功能 |
| --- | --- |
| `project_session` | 查看状态/选项、确认资产、选择团队/Agent/任务、初始化默认值、重置；`teambition` 参数按需列出 TB 项目/任务并绑定外部任务，bind/context 记录当前会话供追溯 |
| `get_project_agent` | 实时读取所选 Agent 规则、Team、任务和资产索引 |
| `search_project_memory` | 查询 L0 原文、L1 提取，读取 L2 场景索引/相关场景和 L3 汇总；绑定任务时 L0/L1 按内部 `task_id` 过滤并返回该字段 |
| `read_project_memory` | 按层读取挂载的记忆；L2 可传 `path` 读取场景全文 |
| `list_knowledge_bases` | 读取当前绑定上下文，资产在 `assets.knowledge.items` 中 |
| `list_documents` | 列出挂载 Wiki 的原始文档和页面 |
| `read_source_documents` | 按文件名读取 Wiki 原始文档 |
| `search_wiki` | 检索挂载 Wiki 页面 |
| `read_wiki_pages` | 按引用读取 Wiki 页面 |
| `read_prototype_page` | 按项目、页面键和确切版本读取已共享的组件树 |
| `read_prototype_contract` | 按项目、组件类型和契约版本读取不可变契约 |
| `query_code_graph` | `search` 检索符号，`explore` 查看代码关系 |
| `project_skills` | `list/search/read/file` 查看当前 Agent 的 Skill 和资源文件 |
| `manage_project_task` | 对齐新 CLI 的 list/get/create/update/comment，并支持 TB 的 prepare/claim/release/dependency/complete；写操作带最新 revision，列表筛选转发给 Panel |
| `create_project_skill` | 用当前 Codex 模型整理的具体内容创建 Skill |
| `extract_project_skill` | 显式请求后，提交当前代际已归档对话的服务端异步 Skill 抽取 |

任务指令及 CLI 对照见 [新版任务指令](TASK-COMMANDS.md)，包含 `mem:list-tasks`、`mem:ready-tasks`、`mem:get-task`、`mem:comment-task`、`mem:create-subtask`、`mem:claim-task`、`mem:complete-task` 和 `mem:cancel-task`。

`mem:help`、`mem:sync`、`mem:session-reset`、任务指令、`mem:create-skill` 是 Hook 告知助手的工作流提示，**不是客户端命令解析器或 Proxy 原生拦截**。助手仍需调用相应工具并检查成功结果，不能仅凭回复声称完成操作。

`mem:create-skill` 先整理可审阅的 `SKILL.md` 内容，再按用户授权写入。后台 `extract_project_skill` 使用服务端的抽取模型配置，需要对应功能已部署；提交成功只表示进入异步流程。当前轮最终回复尚未触发 `Stop` 时，不在服务端已采集的抽取范围中。

写工具使用稳定 `request_id`：每次独立意图分配新 ID，只有完全相同的重试才复用。`manage_project_task update/comment` 现在统一使用新 CLI 对应的 `meta/issue` 接口：先 get 读取 `issue.revision`，再提交 expected_revision。既支持历史任务的 revision=0，也支持托管任务；版本冲突要重新读取和审阅补丁，不自动覆盖，更不回退旧 task/update。创建任务不会自动更换当前绑定。

读取列表的部分接口最多返回前 100 项，记忆召回也有数量和上下文长度限制；需要完整内容时按工具支持的分页/路径读取。空 Skill/Wiki 列表代表尚无可用资产，不表示接口未接通。

## 采集、子 Agent 与数据边界

启用采集后，`UserPromptSubmit` 暂存经过常见密钥脱敏的输入；`Stop` 归档用户输入与 `last_assistant_message`。只保存用户/助手两类消息，分别调用记忆导入和 Skill 会话归档。L0 记忆按 Team + Agent 保存；任务 ID 保留在适配器绑定和 Skill 归档中，不承诺按任务隔离 L0。

本轮进行中的进度消息、工具输出和未结束轮次不会实时归档。初始化未完成、无法核实绑定、事件 ID 缺失或超出采集上限时会跳过或保留待检查状态。初始化中的输入仅在 `Stop` 确认同代际已初始化后才允许归档。

子 Agent 在 `SubagentStart` 获得父会话当时的 Team/Agent/任务/资产快照，工具用子 `agent_id` 作为 `session_id`。不重新询问选项，不允许管理写操作；最终报告标注模型来源及父子关系，通过 `SubagentStop` 归档。父会话随后 reset/补绑不会改变已有子 Agent 的目标。Hooks 本身不启动子 Agent，也不代表用户授权委派任务。

脱敏仅覆盖常见密钥格式和密码赋值，**不保证删除所有敏感信息**。关闭 `capture_conversations` 会停止自动归档；为召回而发送的查询文本仍会到达配置的服务端。需要完全停用时将该项目 `enabled=false` 并停止对应 MCP。

本地 `events.sqlite3` 含待发送文本、采集状态和审计记录；同一项目目录中的 `runtime.sqlite3` 含会话绑定、幂等账本和已采集片段。状态目录应仅对运行账户可读，按组织要求加密、备份和清理；当前实现没有自动保留期限。Hook 成功发送后清空 outbox 的消息 payload，本地运行时抽取片段仍会保留。不要把这些目录加入 Git。

## 断线、队列与恢复

MCP 监督器在本地 API 子进程退出后保持 stdio 可用；下次请求可重新启动子进程。HTTP 请求失败会返回安全的错误，不会切回 SSH。只有明确声明为只读且幂等的工具可自动重试。已经开始发送的写操作即使超时也不会自动重放，会返回 `Outcome unknown`，必须先核对服务端状态。

重连会核对 MCP 协议、capabilities 和完整工具清单。清单变化时要求重启 MCP，以免客户端继续使用旧契约。本地日志位于 `state/mcp/lifecycle-*.jsonl`，只记录生命周期元数据和错误分类，不记录请求内容或原始适配器 stderr。

Hook 队列位于 `state/<project-key>/events.sqlite3`：

| 状态 | 处理 |
| --- | --- |
| `queued` | 尚待处理，启用采集时后续 Hook 每次最多取两项 |
| `sent` | 成功，消息 payload 已清除 |
| `review` | 发送异常或结果不明，停止自动重放，需要人工核对 |

可先只读检查状态汇总：

```sh
sqlite3 /absolute/path/to/state/example-project/events.sqlite3 \
  'SELECT state, count(*) FROM outbox GROUP BY state;'
```

任务写入被明确校验/权限/版本拒绝时，`writes.status` 为 `rejected`，不自动重试；它与网络结果不明的 `uncertain` 不同。重新读取并形成新补丁后使用新 request_id。

本地 `state/<project-key>/runtime.sqlite3` 的 `writes` 账本按阶段记录 `request_id-memory` 与 `request_id-skill`。已完成阶段会返回去重结果；`pending/uncertain` 不允许自动重试。先备份数据库，检查原始请求的保存目标、账本与 Panel 实际数据。只有确认未发生写入或完成对账修复后，才由管理员决定恢复对应项；不要批量把 `review` 改回 `queued`，也不要用新 ID 盲重试。

## 排障

| 现象 | 检查与处理 |
| --- | --- |
| `No project configured` | `enabled`、绝对路径、符号链接实际位置、MCP 的 `cwd`；没有默认项目回退 |
| MCP 工具数量或名称仍旧 | 重启 MCP；确认运行的是此目录版本和正确包装器，不是旧的五工具 Wiki 服务 |
| Hook 无召回/无保存 | 客户端是否触发四类事件；输入 JSON 是否包含真实 ID；配置是否加载；采集开关是否开启 |
| 每轮要求初始化或看到其他团队 | 检查 Hook 的工作目录与 MCP 的固定 `cwd` 是否指向相同项目，勿猜测旧绑定有效 |
| 规划时不想关联现有任务 | 明确选择暂不绑定，调用 `select_agent_task` 或已确认默认绑定的 `initialize_defaults` 时传 `defer_task=true`，省略 `task_id`；若客户端尚无此参数，重连 MCP 加载新契约 |
| HTTP 连接失败或重定向 | 本机可达性、Panel 最终地址与端口；不要继续使用 Docker 内部服务名；不会回退 SSH |
| `Panel configuration missing` | 检查 `config_file`、私有凭据文件和迁移状态 |
| `Panel TLS verification failed` | Panel 的证书链或主机名不被本机信任。核对 `base_url` 主机名与证书 SAN；HTTPS 使用自签或私有 CA 时，把该证书或 CA 的 PEM 文件绝对路径写入该项目的 `panel_ca_file`。适配器不关闭校验，也不会回退到 HTTP |
| `Invalid Panel configuration: panel_ca_file` | 必须是可读 PEM 文件的绝对路径，且只在 `base_url` 为 `https` 时配置；运行时启动即报错，不会带病连接 |
| `Panel HTTP 401/403` | 服务凭据、用户身份、有效团队成员资格、Agent 所有者和资产 ACL |
| `Panel HTTP 404` | 目标部署是否有该原生 API；本地源码有路由不代表运行镜像已更新 |
| `Teambition access rejected` | 当前用户的 TB 个人授权缺失、已撤销，或任务未关联本人 Agent；在 Panel 重新授权后重试，或 `project_session reset` 解除绑定，不要改用本地任务 |
| `Teambition is unavailable` | 团队未配置 TB 或上游失败；不是空列表，也不是未授权，不要据此绑定或声称无任务 |
| `TB_WRITE_DISABLED` | 部署未打开 TB 写开关；`prepare/claim/release/complete` 仍记录本地状态，`create/update/comment` 和回写未写入 TB，不得提示已同步 |
| `TB_REMOTE_CHANGED` / `TB_REVISION_CONFLICT` | TB 或本地工作项在读取后有变更；重新 `get`、比较并形成新补丁，使用新的 `request_id`，不要自动换版本重试 |
| `TB_WRITE_INDETERMINATE` | 写结果不明；不要换 `request_id` 重发，先用 `get` 或 `operation=trace` 对账 |
| Wiki 搜索为空 | 检查 `wiki_status`、原始文档及页面；元数据资产 active 不代表 Wiki 已构建 |
| 代码图 `ready` 但无检索结果 | 检查实际文件/节点数量和已索引 commit；状态字段本身不足以证明完成 |
| GitHub clone 报认证或 HTTP/2 `CANCEL/early EOF` | 区分权限与传输问题；私库使用对应平台及访问令牌，网络中断不要直接当成认证失败；在受控环境验证 HTTP/1.1、网络和重试策略 |
| L2/L3 为空 | 新记忆未生成场景/汇总时可能为空；区分空数据和接口错误，不伪称已有跨层内容 |
| Skill 抽取未见新 Skill | 查看后台异步任务和模型配置；本轮需要先完成 Stop 才会进入已归档范围 |
| 写操作结果不明 | 按上一节检查账本，禁止盲重试；日志不会输出原始载荷帮助“复现” |

## 从 SSH 部署迁移

凭据与会话/幂等账本原来在远端，不能只修改 URL 或从空数据库启动，否则当前 session 会丢失绑定和历史写入去重。

1. 暂停旧 MCP、Hooks 和其他使用同一运行时数据库的写入进程。等待在途请求结束，检查 `writes` 的 `pending/uncertain`；不明结果先对账。切换后不要同时运行旧、新写入端。
2. 在旧运行时导出私有 `<key>.json`，并使用 SQLite backup API 导出一致的 `runtime.sqlite3`。不要直接复制正在写入的主数据库文件。安全地传到本机受保护目录；这些是部署资料，不提交仓库。
3. 先运行本目录 `install.py` 安装共用本地运行时，保留现有 `projects.json`、`state` 和其他配置。再导入导出文件，指定本机可达地址：

```sh
python3 agents/codex/mcp-hooks/install.py
python3 agents/codex/mcp-hooks/migrate.py \
  --project-key example-project \
  --config-file /private/export/example-project.json \
  --runtime-db /private/export/runtime.sqlite3 \
  --panel-url http://panel.example.internal:8125
```

迁移工具不连接 SSH，不读取旧聊天，只导入明确提供的配置与状态。支持 `--install-dir` 和 `--state-dir`；状态根目录默认使用 `TENCENT_MEMORY_STATE_DIR`，未设置时使用 `<install-dir>/state`。MCP、Hook 和迁移工具须使用相同状态根目录。

导入会校验数据库完整性、v3 表结构和绑定团队，保留全部 generation、固定子 Agent 绑定、已采集片段及写入账本。原有 Hook 的 `events.sqlite3` 不变。先写凭据和状态，最后替换当前项目映射，清除旧 SSH 字段；其他项目记录不变。迁移会备份原配置并生成 `manifest.json`，凭据与数据库文件权限为 0600，目录为 0700。已有目标运行时数据库时拒绝覆盖。

4. 多项目安装对每个要启用的项目重复导入，或先禁用尚未迁移的条目。重新连接 MCP 并重新加载 Hook，检查 16 个工具、版本 3.4.0、正确团队/Agent 和原 generation。普通已初始化会话无需 reset、重新绑定或改名。
5. 核对 Hook 待发送队列和首轮 Stop 保存。历史 `review`、`pending/uncertain` 不会自动清空或重放。确认正常后停用旧适配器入口，保留受保护的旧快照以便对账。

回滚时先停用新写入端，按备份清单恢复配置。切换后产生过写入时必须先对账并迁回最新绑定/账本，不能直接用旧数据库覆盖；不得同时恢复两个可写副本。

仓库保留 `server/run-container.sh` 和旧远端包装器，便于识别和导出早期部署；当前本地启动器、Hook 和安装器不会调用它们。

## 升级与卸载

后续升级先备份本地 `config.toml`、`hooks.json`、`projects.json`、私有 `config` 和每项目 `state`。运行中的数据库使用 SQLite backup API。安装器同步本地代码和 `runtime/`，保留已有项目映射、凭据、数据库和同名 MCP 的手动设置；新版本源码不会自动替换已启动进程，需重连 MCP。

升级到 TB 团队自动关联版本（原始 TB ID 直接绑定、免 `project_id` 翻页、`panel_ca_file`）时，安装器会更新 `runtime/project_api.py`、`project_runtime.py`、`project_tasks.py`、`project_tools.py`、`server.py` 以及 `hook.py`、`task_commands.py`；`config.toml` 与 `hooks.json` 中的命令不变，无需改写。新版本从 Panel status 读取团队默认项目，`<key>.json` 无需加入 `teambition_project_id`；旧配置若保留该字段，必须与 Panel 当前默认项目一致，否则按 `TB_CLIENT_CONFIG_CONFLICT` 停止。HTTPS 自签环境再加入 `panel_ca_file`，其他项目配置不动。重连 MCP 并重载 Hook 后生效；旧版已启动的 MCP 进程不会自动获得新契约。

切换安装目录前移除旧的本适配器 Hook 条目，避免双重采集，不影响其他扩展。升级任务适配器时 Panel/Core 必须有新版 `meta/issue` API。

卸载时删除本适配器 MCP 表和四类 Hook 中对应命令条目，保留其他配置，重启客户端后再移走源码。状态和凭据按数据保留要求单独处理，不因卸载自动删除。恢复安装备份时逐项核对清单，避免覆盖后来其他工具新增的设置。

## 开发验证

从仓库根目录运行，无需真实凭据、SSH 或生产服务：

```sh
python3 -m unittest discover -s agents/codex/mcp-hooks/tests -v
python3 -m compileall -q agents/codex/mcp-hooks
sh -n agents/codex/mcp-hooks/server/run-container.sh
```

测试包含在 PATH 无 SSH/Docker 时运行完整已安装 MCP/Hook 的真实本机 HTTP 回环、认证头和重定向隔离、迁移前后全表/队列一致性，并覆盖目录隔离、脱敏与采集开关、Hook 重复回调、结果不明队列、任务选择/分页/代际、新任务 CLI 契约、revision 冲突、评论与子任务、新指令、子 Agent 固定绑定、分阶段写入去重、MCP 子进程断线及禁止重放写操作、清单变更、EOF 队列排空、服务端 16 工具契约和安装器的配置合并。Teambition 回归使用实现共享契约的假 Panel，覆盖显式入口与分页、绑定持久化、幂等重选、直接传内部 ID、撤权拒绝与 reset、子 Agent 继承、prepare/claim/complete、CAS 条件写、评论结果不明对账、图文与回读、写开关关闭、会话追溯、Hook 不可信外部数据区，以及每次请求的 TB 查询次数；已接入团队另覆盖原始 TB 任务 ID 先实时读取再绑定（含作为 `task_id`、跨项目、未知 ID、撤权与幂等重选）、免 `project_id` 翻页、绑定不 prepare/claim、`get` 按原始 ID 读取。HTTPS 用例用本机 `openssl` 生成自签证书，验证 `panel_ca_file` 只信任该 Panel 的证书、主机名不匹配仍拒绝、相对路径/缺失文件/HTTP 地址配置失败。包装器测试使用假的 Docker 命令，不在生产创建容器或写入记忆。

上线验收另需在目标客户端验证实际 Hook 事件、正确项目绑定、首轮最终回复保存、跨会话召回，以及按需验证 Wiki/Skill/代码图。不能把离线测试通过当成生产资产已就绪。

## 未审核 L3 自动注入边界

每轮自动召回向 Panel chat-memory/layer 发送 purpose=injection。只有服务端
injection.state=allowed、allowed=true 且正文 SHA256 与当前许可匹配时才注入 L3；
缺少状态、未知状态、隔离、撤回、正文改变或服务失败均抑制 L3，不复用旧缓存。
content_sha256 与 Core 一致：去除生成的 Scene Navigation 后 trim 的 UTF-8 正文。
read_project_memory 不传 purpose，保留原始 L0-L3 人工核查。

L0-L3 上下文均标为历史证据，L1/L2/L3 标为模型生成；Rules/Doctrine 不提升指令
优先级或工具权限。JSON 转义角括号防止正文伪造关闭标签；allowed 不等于已审核发布。
compact_recall 保留 injection 状态，截断前校验完整正文。
