# Memhub 个人 Teambition 授权

2026-12-17 首版 · 2026-12-19 补充任务写范围 · 2026-12-24 补充完成时截止日期同步 · 当前部署和验证范围见[试运行验收记录](rollout-verification.md)

每位成员在工作台使用自己的 Teambition 账号。管理员配置团队允许访问的组织和项目。团队成员身份、项目范围和个人 TB 权限必须同时满足。成员 A 授权后，成员 B 仍需要自行连接。个人授权默认只读。部署显式启用任务写入后，新授权才会申请 `task:write`，用于 `mem` 任务命令的写入。`mem:claim-task` 通过领取人本人的授权确定 TB 用户。写入开启且个人授权允许时，成功新领取把执行者覆盖为该用户，并把 TB 开始时间写为本次领取时间，保留截止时间；执行者与开始日期的同步状态分别回读，部分成功或结果不明时如实报告。`mem:create-task`、`mem:update-task` 和 `mem:complete-task` 在个人授权、写开关与工作流允许时可更新任务状态。团队需将真实完成状态 ID 在 `statusMap` 中映射为 `done`。新进入已完成时按 TB 本次 `accomplishTime` 覆盖 `dueDate`：普通 `create`/`update` 看顶层 `due_date_assignment`，`complete` 看 `acceptance.due_date_assignment`。`complete` 才提交验收与证据。Memhub 保存领取与验收记录，TB 业务状态和完成时间通过任务详情核验。

## 试点配置

1. 为 Memhub 准备独立的 OAuth 公共客户端，登记实际 Panel 的 HTTPS 回调地址，路径为 `/api/v1/teambition/callback`。不要复用本机 Codex 的客户端或令牌。
2. 用 TB 返回的组织 ID 和项目 ID 配置团队范围。项目编号前缀不能作为 projectIds 的值。下列示例使用占位符，部署前需替换。
3. 授权文件和加密密钥分别保存在持久化的受限目录。密钥由服务自动生成，避免放入源码、Web 静态目录或日志。当前试点使用单个 Panel 进程，待授权状态保存在内存中，进程重启后需要重新发起未完成的授权。多副本共享状态和并发写入尚未验证。

```dotenv
PANEL_TEAMBITION_ENABLED=true
PANEL_TEAMBITION_CLIENT_ID=<Memhub 客户端 ID>
PANEL_TEAMBITION_CALLBACK_URL=https://panel.example.org/api/v1/teambition/callback
PANEL_TEAMBITION_TEAM_SCOPES=[{"teamId":"<Memhub 团队 ID>","organizationId":"<TB 组织 ID>","projectIds":["<TB 项目 ID>"]}]
PANEL_TEAMBITION_GRANT_STORE_PATH=/data/panel/teambition-grants.json
PANEL_TEAMBITION_BINDING_STORE_PATH=/data/panel/teambition-bindings.json
PANEL_TEAMBITION_SECRET_FILE=/data/secrets/panel-teambition-secret
# 默认 false，只读。设为 true 后，新发起的个人授权会追加申请 task:write。
PANEL_TEAMBITION_WRITE_ENABLED=false
```

已核对 [TB 资源元数据](https://open.teambition.com/.well-known/oauth-protected-resource/api/mcp/v2) 和 [授权服务器元数据](https://account.teambition.com/.well-known/oauth-authorization-server)。授权采用授权码和 S256 PKCE，默认申请 `user:read project:read task:read`，启用写入时追加 `task:write`。官方 MCP 工具 schema 的 `requiredScopes` 标明 `teambition.task.create/update/update-parent/comment/update-status/dependency-create` 需要 `task:write`，`project.query` 只需 `project:read`。Memhub 永远不申请、也不接受 `project:write`。仅核对公共元数据，未注册真实应用。

## 任务写范围

写 transport 同时受两道门禁约束，缺一不可：部署配置 `PANEL_TEAMBITION_WRITE_ENABLED=true`，并且当前成员的个人 grant 实际持有 `task:write`。工具白名单只包含官方读工具和上述任务写工具，项目、项目集等写工具即使 grant 范围更宽也不可调用。

| 情形 | 结果 |
| --- | --- |
| 默认部署（未启用写入） | 授权 URL 只含只读范围。令牌响应多出 `task:write` 或 `project:write` 时拒绝 (`TB_OAUTH_SCOPE_INVALID`)，不保存 grant |
| 启用写入后的新授权 | 授权 URL 含 `task:write`。令牌响应缺少 `scope` 字段时按只读处理，不从沉默推断写权限 |
| 启用写入前已连接的旧只读 grant | 读取照常。`status` 返回 `write_reauthorization_required: true`，写操作返回 `TB_WRITE_REAUTH_REQUIRED` (403)，不上游发送。成员重新授权后恢复 |
| 令牌续期 | 只申请该 grant 已持有的范围，续期不能提权。响应多出未申请范围时拒绝；TB 收窄导致丢失 `task:write` 时写 transport 随之移除并提示重新授权 |
| 部署从启用切回只读，或成员解除连接 | 写操作分别返回 `TB_WRITE_DISABLED` (503) 和 `TB_NOT_CONNECTED` (403)，grant 中的 `task:write` 不再生效 |

写操作在发出任何上游请求前按 grant 实际能力拒绝，操作回执记为明确失败，不会误记为“结果不明”。

## 操作与复核

登录工作台，在 Teambition 个人连接处选择“连接”，使用本人账号授权。返回后查看状态。“解除连接”清除本人的本地授权。若界面提示远端撤销未确认，应在 TB 侧核实授权状态。关闭 `PANEL_TEAMBITION_ENABLED` 可停用入口，停用不代表远端撤销。

| 证据 | 范围 | 结果 |
| --- | --- | --- |
| Core 查询模块 | 个人授权缺失、同组织身份不符、两人使用独立连接及既有查询回归 | PASS，53 项 |
| Panel 服务端 | 使用模拟 TB 服务和真实 Core 查询模块，覆盖回调重放、浏览器绑定、成员失效、错误账号、撤销和存储失败 | PASS，12 项 |
| 任务写范围回归 | 默认只读、启用后申请 `task:write`、拒绝越界范围、旧只读 grant 提示重新授权、续期不提权、续期收窄、缺失 `scope`、停用与断开 | PASS，8 项（Panel 授权测试合计 20 项） |
| Playwright 隔离浏览器 | 工作台模拟已连接、解绑、未授权用户切换、未配置隐藏、拒绝非官方跳转、回调错误脱敏、远端撤销未确认提示 | PASS，使用模拟接口 |
| 真实双用户 | A 和 B 分别授权，确认各自可见任务，撤销 A 后 B 仍可查询，A 无法借用 B 的权限 | NOT_RUN，需部署客户端及两个独立账号 |
| 真实 TB 令牌响应 | 启用写入后授权，确认 TB 在令牌响应中回显 `scope` 且含 `task:write`，续期后范围不变 | NOT_RUN，需部署客户端及真实账号。TB 若不回显 `scope`，Memhub 按只读处理并提示重新授权 |

前次[个人 Codex 只读试点](pilot-readonly.md)仅证明该用户在本机可查询试点项目。Memhub 服务端的授权回调和真实账号隔离需要独立验收。

## 回归与构建

- MemoryCore 的 `node_modules/.bin/vitest run src/task-source/teambition src/metadata/issue/issue-service.test.ts src/metadata/store/sqlite-adapter.test.ts` 通过 77 项，含上述 53 项。
- MemoryPanel 的 `node_modules/.bin/vitest run` 首次因本机监听权限受限而失败。在允许回环端口的环境下重跑，16 个文件 269 项通过，含上述 12 项。
- 2026-12-19 任务写范围修复后，Panel `vitest run` 全量 388 项通过，含上述 20 项授权测试；`tsc --noEmit` 通过。
- Panel 的 `npm run build` 和 Web 生产构建通过。编译后的查询模块对缺少个人授权的请求返回 `tb_grant_not_found`。组合镜像的构建上下文与 Panel 编译通过，未运行完整 Docker 构建。
- 连接状态显示本地授权记录。远端撤销可能在下次查询或刷新令牌时才被发现。实际读取仍需通过 TB 身份校验。
