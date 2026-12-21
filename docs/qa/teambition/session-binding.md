# Teambition 一期：绑定与会话上下文（服务端）

记录日期：2026-12-18
范围：MemoryPanel 的 `/api/v1/teambition/bind`、`/api/v1/teambition/context` 与团队级身份映射。Python MCP 侧仅作为联调对方，使用工作区现有 `server.py` 与 `project_api.py`。
方式：本地模拟 Teambition、模拟 Meta 内核，真实 Panel 路由与真实 Core 只读查询模块。未调用真实 Teambition、团队资产或外部服务，未改 Codex 配置。

## 结论

| 事项 | 结果 | 说明 |
| --- | --- | --- |
| `bind` 回读校验与稳定映射 | PASS | 回读时 `updated` 必须与列表值一致，否则 409；映射只存标识，不存标题正文 |
| `context` 逐次复核 | PASS | 每次重新校验成员、本人 Agent 归属、user + Agent 关联、当前授权的 TB 身份，内容来自本人实时回读 |
| 跨重启稳定 | PASS | 服务重建后 `task_id` 不变，内容仍来自 TB |
| 双用户隔离与团队级映射 | PASS | 同一 TB 任务对同团队映射到同一 `task_id`，未绑定的用户不能借他人关联读取 |
| 重复与并发绑定幂等 | PASS | 10 个并发绑定得到同一 `task_id`，单条映射、两条关联 |
| 基线归属 | PASS | `remote_changed` 以各 user + Agent 关联自己的 `updated` 为基线，他人后绑定不覆盖 |
| 撤权后不可访问 | PASS | 本地断开、上游 401、成员失效、范围移除、换 TB 账号均被拒绝；回读期间撤权不落映射 |
| 停用不影响启动 | PASS | `PANEL_TEAMBITION_ENABLED=false` 时不读取授权与映射文件；启用时损坏即拒绝且不覆盖 |
| Python MCP 完整 `project_session` 绑定 | PASS | 真实 `server.py` → `project_api.py` → 回环 HTTP → Panel，含两页任务分页与绑定后 `context` |
| 真实 TB、真实双账号、多副本共享存储 | NOT_RUN | 需要部署客户端与两个独立账号；映射存储仍为单进程文件 |

## 契约

`POST /api/v1/teambition/bind { team_id, agent_id, project_id, external_id, updated }`
`POST /api/v1/teambition/context { team_id, agent_id, task_id }`

两者 `data` 相同：`{ task_id, team_id, title, description, source_type: "external", external: { provider, project_id, external_id, updated }, agent_id, bound_at, remote_changed }`。

`task_id` 为 `task-tb-` 加 SHA-256 前 32 位十六进制，输入为 `[teambition, instanceId, teamId, organizationId, projectId, externalId]`。同一 TB 任务在同一实例、团队、组织、项目下稳定，任一维度不同即不同。

## 映射存储

- 独立文件 `PANEL_TEAMBITION_BINDING_STORE_PATH`，默认 `teambition-bindings.json`，权限 0600，原子替换。
- 每条记录只含标识、版本快照与关联：`taskId`、五个范围标识、`links[{ userId, agentId, tbUserId, updated, boundAt }]`、时间戳。标题、正文、备注不入盘，也不进入团队任务列表。
- `links` 不淘汰。写盘前按重启加载的同一套规则自检，损坏或被篡改的文件在加载时拒绝，不会被覆盖。
- `remote_changed` 比较当前 `updated` 与本人关联的 `updated`。

## 请求流程

1. 校验请求字段，团队未配置时返回 503 且不触达内核与存储。
2. 校验 user key、active 成员身份、项目在团队范围内。
3. 校验 Agent 属于本团队、owner 为当前用户且 active。
4. 读取本人授权，必要时刷新令牌，并通过 `teambition.user.me` 核对 TB 身份。
5. `bind` 以列表快照回读任务；`context` 按映射回读任务。
6. 回读后再次核对当前授权仍是回读所用的那一条（TB 身份与授权创建时间），本地 disconnect 或重授权换账号时拒绝。
7. `bind` 写入或合并关联后返回；`context` 直接返回实时内容。

## 错误码

| HTTP | 错误码 | 场景 |
| --- | --- | --- |
| 400 | `MISSING_*`、`INVALID_*` | 字段缺失或不合法 |
| 403 | `TB_NOT_CONNECTED`、`TB_AUTH_REJECTED`、`TB_USER_MISMATCH` | 无授权、上游 401、TB 身份不符 |
| 403 | `NOT_TEAM_MEMBER`、`TB_AGENT_NOT_OWNED`、`TB_AGENT_NOT_BOUND` | 成员失效、Agent 非本人、本人未绑定 |
| 403 | `TB_BINDING_IDENTITY_CHANGED`、`TB_PROJECT_NOT_AUTHORIZED` | 换 TB 账号后沿用旧关联、项目不在范围 |
| 404 | `TB_BINDING_NOT_FOUND`、`TB_TASK_NOT_FOUND` | 无映射、任务不可见 |
| 409 | `TB_DETAIL_CHANGED`、`TB_TASK_UNAVAILABLE`、`TB_PROJECT_UNAVAILABLE`、`TB_GRANT_CHANGED` | 远端已变更、任务或项目归档、回读期间授权变化 |
| 502 | `TB_TASK_AMBIGUOUS`、`TB_UPSTREAM_ERROR` | 同 ID 返回多条、上游异常 |
| 503 | `TB_NOT_CONFIGURED` | 团队或实例未配置 |

## 本地证据

| 命令 | 结果 |
| --- | --- |
| `cd MemoryPanel && npx tsc --noEmit` | PASS |
| `npx vitest run tests/teambition-auth.test.ts tests/teambition/teambition-bind.test.ts` | PASS，29 项 |
| `npx vitest run tests/teambition/teambition-http.test.ts`（允许回环端口） | PASS，3 项 |

沙箱禁止监听回环端口时，HTTP 用例会标明原因并跳过，不能视为通过。harness 的模拟字段、路径与 Python 探针用法见 `MemoryPanel/tests/teambition/README.md`。
