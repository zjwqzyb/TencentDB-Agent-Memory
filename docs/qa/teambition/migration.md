# Teambition 接入：自助任务来源、历史映射、迁移与回滚

2026-12-19 首版 · 2026-12-23 补充页面管理

接入 Teambition 的团队把任务主数据放在 TB。Memhub 保留稳定的内部 `task-tb-` ID、本人 Agent 链接、会话、记忆和证据，历史 `task-*` ID 通过迁移映射解析到同一个 TB 任务，并反向保留在绑定记录里供追溯。团队所有者或管理员可以在页面验证已有项目并激活，也可把部署配置团队迁移为页面管理。本文只覆盖接入和迁移操作，个人授权基础见 [personal-authorization.md](personal-authorization.md)。本次隔离验收见 [验收报告](tb64-acceptance.md)。

本文是操作规程，不是生产验收记录。验收结论以 [验收报告](tb64-acceptance.md) 为准；本文只记录操作步骤和本轮专项测试，不把单一分支未执行的检查写成项目结论。

## 页面自助接入

首次接入不要求 `PANEL_TEAMBITION_TEAM_SCOPES` 中已有该团队。部署方先完成全局 OAuth、回调地址和持久化目录；团队所有者或管理员在「团队管理 → 任务来源」输入项目链接或 ID 并核验组织。

1. 发起候选验证时，Panel 只向配置人发起只读 OAuth。候选凭据只保存在待验证状态中，不写入普通成员授权，不能用于成员任务访问或写入。
2. 回调后核对 TB 返回的组织、项目名称、精确项目 ID 和状态映射。禁止按名称确认；同名异 ID、组织不符、无权访问、归档、暂停或多结果都会拒绝。
3. 查看激活影响：原生任务入口将隐藏，原生写入将被拒绝，历史任务、绑定和会话保留，成员仍需分别授权。若本团队存在有效领取的原生任务，先完成或释放；未领取任务和历史绑定不阻止激活。
4. 按 `expected_revision` 提交激活。并发提交时只有基于当前版本的请求成功，后提交者需要重新预览差异。激活成功后页面配置立即生效，Panel 返回新的 `configuration_revision`、`association_generation` 和审计 `request_id`。
5. 成员在工作台用本人账号授权。未授权、映射不完整或 TB 暂时不可用不改变团队接入状态，只影响该成员或相关操作。
6. MCP/Hooks 不改本地配置。下次任务命令读取 `POST /api/v1/teambition/status`，以 `default_project_id` 为准。旧客户端本地 `teambition_project_id` 不一致时返回 `TB_CLIENT_CONFIG_CONFLICT`，原生写入返回 `TB_NATIVE_WRITE_REJECTED`。

公开接口契约：

| 目的 | Panel API |
| --- | --- |
| 管理状态、权限和候选状态 | `POST /api/v1/teambition/admin/status` |
| 发起候选 | `POST /api/v1/teambition/admin/candidates` |
| 读取候选 | `POST /api/v1/teambition/admin/candidates/current` |
| 确认候选 | `POST /api/v1/teambition/admin/candidates/confirm` |
| 取消候选 | `POST /api/v1/teambition/admin/candidates/cancel` |
| 激活预览 | `POST /api/v1/teambition/admin/activation/preview` |
| 激活提交 | `POST /api/v1/teambition/admin/activation/activate` |
| 激活审计 | `POST /api/v1/teambition/admin/activation/audit` |
| 迁移预览 | `POST /api/v1/teambition/admin/management-migration/preview` |
| 迁移提交 | `POST /api/v1/teambition/admin/management-migration` |
| 回滚预览 | `POST /api/v1/teambition/admin/management-rollback/preview` |
| 回滚提交 | `POST /api/v1/teambition/admin/management-rollback` |
| 客户端任务来源 | `POST /api/v1/teambition/status` |

候选验证失败或取消时，原任务来源保持不变。配置人权限失效、候选版本变化或更换候选后，旧回调和旧提交会被拒绝。

## 配置项

| 位置 | 字段 | 作用 |
| --- | --- | --- |
| Panel `PANEL_TEAMBITION_TEAM_SCOPES` | `defaultProjectId` | 部署配置团队的默认项目，必须属于 `projectIds`。设置后该团队为“已接入”，`status` 返回 `default_project_id`，项目列表只列它，其他项目返回 `TB_CROSS_PROJECT`。页面管理团队不依赖该字段 |
| Panel `PANEL_TEAMBITION_CONFIGURATION_STORE_PATH` | 环境路径 | 页面管理的团队关联、版本、迁移标记和审计。当前为同主机文件存储，必须持久化并仅服务进程可写 |
| Panel `PANEL_TEAMBITION_MIGRATION_PATH` | 环境路径 | 历史 `task-*` 到 TB 任务的映射文件。留空即关闭历史解析 |
| 适配器项目配置 `<project>.json` | `teambition_project_id` | 旧客户端兼容字段，仅用于与 Panel 当前默认项目冲突校验，不作为路由依据。新配置不填写 |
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
PANEL_TEAMBITION_CONFIGURATION_STORE_PATH=/data/panel/teambition-team-configuration.json
PANEL_TEAMBITION_SECRET_FILE=/data/secrets/panel-teambition-secret
```

映射文件是 JSON 数组，每行含 `teamId`、`organizationId`、`projectId`、`memhubTaskId`、`tbTaskId`，只保存标识符，不含标题、正文或凭据。文件放在仅服务进程可读的持久化目录，不要提交到仓库。

## 上线步骤

1. 升级 Panel、Web、MCP/Hooks 适配器和所有使用任务接口的脚本。确认新路由存在，且旧脚本已经停止对将切换团队写原生任务。
2. 预检全局 OAuth、回调地址、持久化目录和备份策略。部署配置团队先保留 `PANEL_TEAMBITION_TEAM_SCOPES`，页面管理团队可以留空团队范围。确认配置、授权、绑定、协作、状态映射和默认状态文件均位于持久卷。
3. 保持写入开关关闭，在隔离环境完成页面首次接入验证。核对候选项目、权限、失败取消和原生任务影响；激活后分别从 Web 和 MCP/Hooks 做只读访问，确认同一 `default_project_id`。开启写入前，验证任务与附件开关、状态映射、团队默认值和个人授权。
4. 部署配置团队按需迁移。先读取迁移预览，核对组织、允许项目、原默认项目、移除项目、领取、未决写入和旧会话影响；多项目时必须明确选择一个目标项目。确认提交成功后，再核对页面配置版本和审计请求编号。
5. 用一个历史 `task-*` ID 启动会话验收。`select_agent_task` 返回的 `task_id` 应为 `task-tb-` 形式，`external.legacy_task_id` 等于传入的历史 ID，`task_source` 为 `teambition`；随后 `get_project_agent` 和 `manage_project_task get` 返回同一个 `task_id`。已接入团队的 `choices` 翻页只传 `page_token`/`page_size`，不传 `project_id` 也走默认项目；用户直接给出 TB 原始任务 ID 时，`select_agent_task` 传 `teambition={external_id}` 或 `task_id=<原始 ID>`，适配器先经 `teambition/task` 实时读取再 `bind`，无需在网页手动关联，且绑定不会 prepare/claim。

## 异常与恢复

- 候选或授权失败：保留原任务来源，重新发起候选验证或成员授权。不要把管理员授权复制给成员，也不要改用本地任务。
- 配置存储失败或损坏：Panel 拒绝相关写入，不把读取失败当成未接入。核对 `teambition-team-configuration.json`、`.last-good.json`、`.transaction.json` 和 `.failures.jsonl`，恢复最近可核实版本后用审计对账。
- 旧客户端冲突：`TB_CLIENT_CONFIG_CONFLICT` 表示本地兼容项目 ID 与当前 Panel 配置不同。升级客户端并刷新配置，禁止手改猜测项目；`TB_NATIVE_WRITE_REJECTED` 表示旧原生写入已被安全拒绝。
- 结果不明的写操作：保留原 `request_id`，用 `get` 或 `trace` 对账。未确认前不得换 ID 重发、转到新项目或标记成功。
- 切换或解除后的旧会话：可按权限查看历史关联，但写入和归档前必须重新选择当前任务或明确暂不绑定。

多副本要求所有 Panel 副本读取同一份有效配置并共享领取互斥状态。当前配置实现是同主机文件存储；跨主机部署尚未验证，不能用单进程或同主机结果替代。多副本验收必须在不同副本分别提交配置、读取状态和并发领取，核对版本一致且只有一次领取成功。

源码核对位置使用仓库相对路径：`MemoryPanel/src/panel/http/routes/teambition.ts`、`MemoryPanel/src/panel/teambition/team-configuration-store.ts`、`agents/codex/mcp-hooks/server/project_runtime.py`。

## 校验规则

- Panel 启动时读取一次映射文件。每行的团队必须在范围内，组织一致，项目在范围内且等于默认项目。同一历史 ID 只能映射一个 TB 任务，同一 TB 任务只能对应一个历史 ID，完全重复的行去重。
- 不满足时 Panel 记录告警，告警只含条目序号和规则，不含租户标识。`resolve` 返回 503 `TB_MIGRATION_INVALID`，其他功能不受影响。修正文件后下一次 `resolve` 自动重新加载。
- `resolve` 的顺序是团队成员、Agent 归属、个人授权、查映射、项目校验、实时回读 TB 任务，最后写入本人链接。未映射返回 404 `TB_LEGACY_TASK_NOT_MAPPED`，映射目标已删除或移出项目返回 409 `TB_MIGRATION_TARGET_UNAVAILABLE`，两种情况都不写入绑定。成功后同一 `agent_id` 可直接调用 `context`。
- 已接入团队的原生写入在 Panel 代理层被拒绝。`issue/create`、`issue/update`、`issue/comment`、`task/create`、`task/update`、`task/delete`、`task/archive` 返回 409 `TB_NATIVE_WRITE_REJECTED`。非 create 写入按 `task_id` 用调用者权限只读查询实际所属团队，不信任请求里的 `team_id`；查不到时返回内核原错误或 409 `TB_TEAM_UNVERIFIED`，不透传空成功。只读查询、Agent 任务关联、参与日志和会话默认不受影响，未设置 `defaultProjectId` 的实例不产生额外查询。

## 回滚

1. 页面管理团队先暂停业务写入，核对当前项目的领取、未决写入、会话和历史归属。解除关联须二次确认并基于当前版本提交；成功后本实例本团队的个人授权被清除，任务来源恢复原生，历史任务与会话保留。
2. 已从部署配置迁移的团队，主动解除后保留迁移后的未接入状态和迁移标记。重启不会让旧环境变量自动恢复项目；如需恢复部署管理，必须使用页面明确的迁移回滚流程，并再次核对影响、未决写入和版本。
3. 迁移回滚成功后，部署环境变量重新生效。已清除的个人授权不会恢复，成员需各自重新授权；旧会话继续工作前需重新选择任务或暂不绑定。
4. 旧文件回滚只用于部署配置模式的历史应急：备份配置、映射和绑定文件后，移除 `defaultProjectId` 并重启。页面管理团队不要通过改环境变量回滚，避免绕过审计和影响检查。
5. 完全停用可设置 `PANEL_TEAMBITION_ENABLED=false` 并重启。授权、绑定和协作文件留在原路径，重新启用后可继续使用。停用 Panel 不等于远端撤销，成员需在工作台“解除连接”或在 TB 侧撤销。

## 验证记录

### 2026-12-23 文档核对

| 项目 | 结果 | 可复现命令 |
| --- | --- | --- |
| Panel 首次激活与管理迁移专项测试 | PASS | 在 `MemoryPanel` 目录运行 `node_modules/.bin/vitest run tests/teambition/teambition-activation.test.ts tests/teambition/teambition-management-migration.test.ts` |
| MCP/Hooks 默认项目路由与旧客户端冲突测试 | PASS | 在 `agents/codex/mcp-hooks` 目录运行 `PYTHONPATH=tests python3 -B -m unittest tests.test_teambition_team` |
| 本地 Markdown 相对链接 | PASS | 检查 `README.deployment.md`、`agents/codex/mcp-hooks/README.md`、`docs/agents/issue-tracker.md`、`docs/qa/teambition/migration.md` |
| 浏览器主集成 | PASS | 结论见 `./tb64-acceptance.md` |
| 跨副本部署 | 另有专项验收 | 结论见 `./tb64-acceptance.md` |
| 生产升级与回滚 | NOT_RUN | 结论以 [验收报告](tb64-acceptance.md) 为准 |

## 早期试点历史验证

以下为 2026-12-19 早期试点记录，与本次隔离验收分开阅读。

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
