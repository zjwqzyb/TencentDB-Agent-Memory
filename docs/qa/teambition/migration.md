# Teambition 接入：历史任务映射上线与回滚

2026-12-19 · 本地验证 · 未部署

接入 Teambition 的团队把任务主数据放在 TB。Memhub 保留稳定的内部 `task-tb-` ID、本人 Agent 链接、会话、记忆和证据，历史 `task-*` ID 通过迁移映射解析到同一个 TB 任务，并反向保留在绑定记录里供追溯。本文只覆盖本轮新增部分，个人授权基础见 [personal-authorization.md](personal-authorization.md)。

## 配置项

| 位置 | 字段 | 作用 |
| --- | --- | --- |
| Panel `PANEL_TEAMBITION_TEAM_SCOPES` | `defaultProjectId` | 团队默认项目，必须属于 `projectIds`。设置后该团队为“已接入”，`status` 返回 `default_project_id`，项目列表只列它，其他项目返回 `TB_CROSS_PROJECT` |
| Panel `PANEL_TEAMBITION_MIGRATION_PATH` | 环境路径 | 历史 `task-*` 到 TB 任务的映射文件。留空即关闭历史解析 |
| 适配器项目配置 `<project>.json` | `teambition_project_id` | 与 Panel 的 `defaultProjectId` 同值。适配器据此把该团队的全部任务命令路由到 TB |
| 适配器项目配置 `<project>.json` | `panel_ca_file`（可选） | Panel 走 HTTPS 且证书为自签或私有 CA 时，填 PEM 文件绝对路径。只替换该 Panel 这条 HTTPS 连接的信任库，主机名与证书链校验保持开启，不改进程全局 |

```dotenv
PANEL_TEAMBITION_ENABLED=true
PANEL_TEAMBITION_WRITE_ENABLED=false
PANEL_TEAMBITION_ATTACHMENT_WRITE_ENABLED=false
PANEL_TEAMBITION_CLIENT_ID=<Memhub 客户端 ID>
PANEL_TEAMBITION_CALLBACK_URL=https://<panel-host>/api/v1/teambition/callback
PANEL_TEAMBITION_TEAM_SCOPES=[{"teamId":"<Memhub 团队 ID>","organizationId":"<TB 组织 ID>","projectIds":["<TB 项目 ID>"],"defaultProjectId":"<TB 项目 ID>"}]
PANEL_TEAMBITION_MIGRATION_PATH=/data/panel/teambition-migration.json
PANEL_TEAMBITION_GRANT_STORE_PATH=/data/panel/teambition-grants.json
PANEL_TEAMBITION_BINDING_STORE_PATH=/data/panel/teambition-bindings.json
PANEL_TEAMBITION_SECRET_FILE=/data/secrets/panel-teambition-secret
```

映射文件是 JSON 数组，每行含 `teamId`、`organizationId`、`projectId`、`memhubTaskId`、`tbTaskId`，只保存标识符，不含标题、正文或凭据。文件放在仅服务进程可读的持久化目录，不要提交到仓库。

## 上线步骤

1. 预检时先从上方示例移除 `defaultProjectId`，配置映射涉及的全部团队范围和映射路径。重启 Panel，确认日志中 `Teambition migration mapping loaded` 的条数，核对迁移后两边的增量。每位成员用本人 TB 账号授权，验证两人权限隔离和单人撤权。
2. 保持生产写入关闭，在获授权的试点环境验证真实读写、状态流转、并发冲突和超时对账。按项目实际工作流设置 `statusMap`，键为 TB 状态 ID，值为 Memhub 阶段。缺少取消状态时禁止将取消映射成完成。官方更新接口不提供原子版本条件，写前检查和写后回读仍存在并发窗口。评论附件仅在 `PANEL_TEAMBITION_ATTACHMENT_WRITE_ENABLED=true` 且当前用户具有 TB 个人写授权时上传；真实接口已验证评论附件上传与下载字节一致。
3. 验收后逐团队切换。暂停该团队写入，给 Panel 设置 `defaultProjectId` 并重启，同时更新该团队所有 MCP/Hooks 适配器和项目配置中的 `teambition_project_id`，重启适配器。Panel 默认项目生效即拦截原生任务写入，旧客户端不会自动获得 TB 能力。未授权时新版客户端应提示连接，不能回退到原生任务。确认写入能力及回读后再恢复业务写入。
4. 用一个历史 `task-*` ID 启动会话验收。`select_agent_task` 返回的 `task_id` 应为 `task-tb-` 形式，`external.legacy_task_id` 等于传入的历史 ID，`task_source` 为 `teambition`；随后 `get_project_agent` 和 `manage_project_task get` 返回同一个 `task_id`。已接入团队的 `choices` 翻页只传 `page_token`/`page_size`，不传 `project_id` 也走默认项目；用户直接给出 TB 原始任务 ID 时，`select_agent_task` 传 `teambition={external_id}` 或 `task_id=<原始 ID>`，适配器先经 `teambition/task` 实时读取再 `bind`，无需在网页手动关联，且绑定不会 prepare/claim。

## 校验规则

- Panel 启动时读取一次映射文件。每行的团队必须在范围内，组织一致，项目在范围内且等于默认项目。同一历史 ID 只能映射一个 TB 任务，同一 TB 任务只能对应一个历史 ID，完全重复的行去重。
- 不满足时 Panel 记录告警，告警只含条目序号和规则，不含租户标识。`resolve` 返回 503 `TB_MIGRATION_INVALID`，其他功能不受影响。修正文件后下一次 `resolve` 自动重新加载。
- `resolve` 的顺序是团队成员、Agent 归属、个人授权、查映射、项目校验、实时回读 TB 任务，最后写入本人链接。未映射返回 404 `TB_LEGACY_TASK_NOT_MAPPED`，映射目标已删除或移出项目返回 409 `TB_MIGRATION_TARGET_UNAVAILABLE`，两种情况都不写入绑定。成功后同一 `agent_id` 可直接调用 `context`。
- 已接入团队的原生写入在 Panel 代理层被拒绝。`issue/create`、`issue/update`、`issue/comment`、`task/create`、`task/update`、`task/delete`、`task/archive` 返回 409 `TB_NATIVE_WRITE_REJECTED`。非 create 写入按 `task_id` 用调用者权限只读查询实际所属团队，不信任请求里的 `team_id`；查不到时返回内核原错误或 409 `TB_TEAM_UNVERIFIED`，不透传空成功。只读查询、Agent 任务关联、参与日志和会话默认不受影响，未设置 `defaultProjectId` 的实例不产生额外查询。

## 回滚

1. 暂停业务写入，核对切换后 TB 新增或变更的任务，完成增量对账并备份配置、映射和绑定文件。删除项目配置中的 `teambition_project_id` 并重启适配器。此时原生写入仍受 Panel 拦截。已绑定的 `task-tb-` 会话仍可通过显式入口读取。
2. 关闭历史解析。清空 `PANEL_TEAMBITION_MIGRATION_PATH` 并重启 Panel，`resolve` 返回 404。原生写入守卫仍按 `defaultProjectId` 生效。
3. 恢复原生写入。移除该团队的 `defaultProjectId` 并重启 Panel，团队回到范围允许的显式入口模式。
4. 完全停用。设置 `PANEL_TEAMBITION_ENABLED=false` 并重启。授权、绑定和协作文件留在原路径，重新启用后可继续使用。停用 Panel 不等于远端撤销，成员需在工作台“解除连接”或在 TB 侧撤销。

## 验证记录

| 项目 | 结果 |
| --- | --- |
| Panel `vitest` 全量 | PASS，388/388，含 20 项个人授权测试、真实 66 条映射加载和 5 条本地 HTTP 联调 |
| MCP/Hooks 与 MemoryCore 任务来源 | PASS，分别通过 171 项和 57 项 |
| 迁移快照 | PASS，66 条映射对应的项目、任务 ID 和标题一致，69 条依赖逐任务对照无差异 |
| Panel `tsc --noEmit` | PASS |
| 历史 ID 真实链路 | PASS，Python MCP 适配器 → 本地 Panel → 模拟 TB，覆盖 `resolve`、`context`、`get` 和未映射拒绝 |
| 线上只读对账 | PASS，通过已授权的官方 TB MCP 和原生任务接口核对迁移快照，66 项任务、50 组父子关系、69 条依赖无差异 |
| 组合镜像 | PARTIAL，使用本机已安装依赖，在镜像构建目录分别构建 Panel、Web、Knowledge 成功。Docker Desktop 启动失败，未验证完整镜像 |
| Memhub 专用 OAuth 客户端和双账号联调 | NOT_RUN，需先按[内网 HTTPS 接入说明](https-reverse-proxy.md)准备入口、核对应用登记并部署试点版本 |
