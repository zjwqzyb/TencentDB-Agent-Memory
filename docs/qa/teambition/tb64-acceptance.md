# TB64 最终联调验收报告

## 结论

本轮验收全部在隔离环境完成，使用合成 Teambition 上游、真实 Panel 路由、真实 Python MCP/Hooks 适配器、真实 React 页面和多进程 Node HTTP 服务。未连接真实租户，未修改真实业务、供应商配置或远端数据。

父任务 8 项验收在隔离范围内全部为 **PASS**。补充场景 V01–V12 中，11 项为 **PASS**，V07 为 **PARTIAL**：其多数分支已有测试，但“仅其他团队有领取时的变更影响”未找到单一串联用例。生产多副本、真实租户、真实供应商、外网和生产回滚均为 **NOT_RUN**，不属于本轮范围。

多副本验证为同机 3 个真实 Node 进程、独立回环端口、共享文件存储的隔离结果，配置同步、旧配置拒绝和跨团队领取互斥通过 HTTP 断言。该结果不能外推为生产多机或多云部署通过。

## 复现命令

在仓库根目录执行：

```bash
cd MemoryPanel
npx vitest run tests/teambition/teambition-team-routing-acceptance.test.ts
npx vitest run tests/teambition/teambition-cross-client-handoff.test.ts
npx vitest run tests/teambition/teambition-member-authorization.test.ts
npx vitest run tests/teambition/teambition-activation.test.ts
npx vitest run tests/teambition-candidate.test.ts
npx vitest run tests/teambition/teambition-cross-team-claims.test.ts
npx vitest run tests/teambition/teambition-release.test.ts
npx vitest run tests/teambition/teambition-status-mapping.test.ts
npx vitest run tests/teambition/teambition-comment-attachments.test.ts
npx vitest run tests/teambition/teambition-change-impact.test.ts
npx vitest run tests/teambition/teambition-management-migration.test.ts
npx vitest run tests/teambition/teambition-management-rollback-audit.test.ts
npx vitest run tests/teambition/teambition-change-race.test.ts
```

本轮新增的最终串联用例为 [teambition-team-routing-acceptance.test.ts](../../../MemoryPanel/tests/teambition/teambition-team-routing-acceptance.test.ts)，实测 1 个测试通过。既有批量记录为：TB 399 通过、1 跳过；Python MCP/Hooks 210 通过；Panel 675 通过，其中 1 个 CodeGraph 基线同错、1 个跳过；浏览器九组 365 项通过，其中 7 组为模拟页面、2 组为真实 React 加隔离 Panel，目标项目 A 切换 B 后无需重启。

同事交付材料为 `tb64-replicas.md`、`tb64-fixtures.md` 和 `tb64-audit.md`。本报告引用其结论，不重复执行其专项复验。

## 父任务八项验收

| 编号 | 验收要求 | 状态 | 精确测试与边界 |
| --- | --- | --- | --- |
| A1 | 全局 OAuth 可用且没有预设团队时，管理员完成首次验证和激活；取消或失败保留原任务来源 | PASS | [teambition-activation.test.ts](../../../MemoryPanel/tests/teambition/teambition-activation.test.ts) 中 `activates a verified project without preset scopes and persists the effective revision`；[workbench-contract.test.ts](../../../MemoryPanel/tests/teambition/workbench-contract.test.ts) 中 `verifies, confirms and cancels a candidate without changing the active task source`。边界：模拟 OAuth 和候选取消，不访问真实供应商。 |
| A2 | 普通成员、非成员、失效管理员及跨实例请求不能修改配置；错误项目信息拒绝激活 | PASS | `teambition-activation.test.ts` 中 `rejects non-managers and candidate owners other than the configurator`、`does not let page activation leak into another instance`；浏览器任务来源脚本覆盖候选状态变化和权限失效。边界：身份和 TB 返回均由隔离夹具控制。 |
| A3 | 两名成员分别授权，数据隔离，单人撤权 | PASS | [teambition-member-authorization.test.ts](../../../MemoryPanel/tests/teambition/teambition-member-authorization.test.ts) 中 `keeps two members and the same member in two teams independently authorized`。边界：两人、两团队、两实例均使用合成账号。 |
| A4 | 无需重启，Web 与 MCP/Hooks 下次访问使用新项目；跨项目和原生写入拒绝，其他团队不受影响 | PASS | [teambition-team-routing-acceptance.test.ts](../../../MemoryPanel/tests/teambition/teambition-team-routing-acceptance.test.ts) 中 `routes two teams and two members to the effective project without a restart`；[teambition-cross-client-handoff.test.ts](../../../MemoryPanel/tests/teambition/teambition-cross-client-handoff.test.ts) 中 `keeps old bindings historical and requires explicit selection after change, disconnect, and reconnect`。边界：Python 适配器为真实进程，Panel 为回环 HTTP，TB 上游为模拟。 |
| A5 | 重启后关联有效；环境变量管理团队及未接入团队保持原行为，旧客户端冲突有提示 | PASS | `teambition-activation.test.ts` 中 `keeps deployment-managed teams under deployment control`、`reads a disconnected page-managed team without recovering deployment configuration`；[migration.md](migration.md) 记录旧客户端需升级且不能自动获得 TB 能力。边界：旧客户端行为来自契约与既有联调记录。 |
| A6 | 状态正反向映射、缺失与歧义处理，取消任务不能按完成解除依赖 | PASS | [teambition-status-mapping.test.ts](../../../MemoryPanel/tests/teambition/teambition-status-mapping.test.ts) 中 `publishes one mapping that both page-managed teams read`、`marks a team default inactive when a revised shared mapping removes its status`；同事交付 `tb64-fixtures.md` 覆盖取消依赖。边界：状态 ID 为合成工作流。 |
| A7 | 并发编辑、过期回调、持久化失败及异常恢复不丢配置；审计可追溯且无敏感信息 | PASS | `teambition-activation.test.ts` 中 `accepts only one concurrent activation based on the current revision`、`uses the last-good configuration when the primary file is damaged and blocks changes`；同事交付 `tb64-audit.md` 覆盖请求编号、版本、时间和脱敏筛查。边界：配置损坏由测试注入。 |
| A8 | 隔离验证切换、解除和回滚，历史任务与会话可追溯，提交跨端联调证据和升级说明 | PASS | `teambition-team-routing-acceptance.test.ts` 覆盖两队切换前后；`teambition-cross-client-handoff.test.ts` 覆盖历史绑定与记忆归属；[teambition-management-rollback-audit.test.ts](../../../MemoryPanel/tests/teambition/teambition-management-rollback-audit.test.ts) 覆盖回滚审计。升级与恢复摘要见下文。边界：不包含生产发布。 |

## V01–V12 补充场景

| 编号 | 状态 | 精确测试与边界 |
| --- | --- | --- |
| V01 | PASS | [teambition-candidate.test.ts](../../../MemoryPanel/tests/teambition-candidate.test.ts) 中 `rejects an old callback and old submission after the candidate is replaced`、`rechecks management during callback and confirmation`。本轮复跑 25 项全部通过，覆盖旧回调、旧提交、权限复查和原来源保持。 |
| V02 | PASS | `teambition-activation.test.ts` 中 `blocks activation for open native claims and allows unclaimed historical bindings`、`rechecks native claims when activation is submitted`。 |
| V03 | PASS | [teambition-cross-team-claims.test.ts](../../../MemoryPanel/tests/teambition/teambition-cross-team-claims.test.ts) 中 `binds without claiming and allows only one team to claim`、`keeps the task viewable and discussable while private acceptance stays isolated`。 |
| V04 | PASS | [teambition-release.test.ts](../../../MemoryPanel/tests/teambition/teambition-release.test.ts) 中 `lets a team administrator end another agent's claim with a reason`、`refuses a member who is neither the claimant nor a team manager`、`keeps another team's claim when its administrator tries to release, then lets either side take over`；`teambition-cross-team-claims.test.ts` 中 `does not expire a claim as time passes`。 |
| V05 | PASS | `teambition-status-mapping.test.ts` 中 `publishes one mapping that both page-managed teams read`、`marks a team default inactive when a revised shared mapping removes its status`；同事交付 `tb64-fixtures.md` 覆盖显式指定、默认值、非法目标和歧义。 |
| V06 | PASS | `teambition-status-mapping.test.ts` 中 `requires one member to hold both team and project management`；`tb64-fixtures.md` 覆盖仅团队管理、仅 TB 管理、无法证明和双权矩阵。 |
| V07 | PARTIAL | `teambition-change-impact.test.ts` 中 `requires an explicit in-scope project, blocks on own claims, and preserves the source`、`requires a reason for still-unknown writes and records a verifiable confirmation without applying them`。未找到“仅其他团队有领取时变更影响”的独立用例。 |
| V08 | PASS | `teambition-change-impact.test.ts` 中 `changes to another project in the same organization with a fresh impact confirmation`、`uses a cross-organization candidate while the old project keeps serving until commit`、`disconnects, clears scoped grants, restores native writes, and advances the generation on reconnect`。 |
| V09 | PASS | `teambition-cross-client-handoff.test.ts` 中 `keeps old bindings historical and requires explicit selection after change, disconnect, and reconnect`，覆盖暂不绑定、重新选择、记忆不写旧任务和历史回读。 |
| V10 | PASS | [teambition-management-migration.test.ts](../../../MemoryPanel/tests/teambition/teambition-management-migration.test.ts) 中 `previews a manual multi-project migration and keeps the old mapping as a team draft`；回滚与解除重启由 `tb64-replicas.md` 和浏览器部署迁移脚本覆盖。 |
| V11 | PASS | `teambition-management-migration.test.ts` 覆盖多项目选择、取消、失败与成功；`teambition-status-mapping.test.ts` 覆盖共享映射冲突、草稿和默认值失效。浏览器部署迁移脚本覆盖草稿不能覆盖已发布映射。 |
| V12 | PASS | `teambition-activation.test.ts` 覆盖并发与配置损坏；[teambition-change-race.test.ts](../../../MemoryPanel/tests/teambition/teambition-change-race.test.ts) 覆盖旧目标写入阻断；`tb64-replicas.md` 覆盖三进程旧版本提交拒绝；`tb64-audit.md` 覆盖审计和敏感信息筛查。 |

## 关键跨端链路

新增串联用例同时验证：

1. 两个团队、每团队两名成员，共 4 个 Python MCP/Hooks 会话。
2. 切换前四名成员均绑定项目 A 的同一合成任务。
3. 团队 A 通过 Panel 将默认项目从 A 切到 B，不重启服务。
4. 切换后团队 A 两名成员绑定项目 B，团队 B 两名成员仍绑定项目 A。
5. Panel 任务更新写入项目 B，任务写开关关闭时返回 `TB_WRITE_DISABLED` 且不调用 TB 写接口。
6. 附件开关开启时上传并回读为 `applied`；关闭时返回 `disabled / attachment_write_disabled` 且不签发上传凭证；上传超时保持 `indeterminate`，不伪称已同步。

## 升级与恢复摘要

- 升级时先部署新版 Panel 与新版 MCP/Hooks 适配器，再由团队管理员在页面确认目标项目。不要提前修改客户端本地 `teambition_project_id`，避免旧客户端误写。
- 管理员确认后，Web 与 MCP/Hooks 在下一次访问读取 Panel 有效配置。旧会话保留历史上下文，但继续工作前必须重新选择任务或明确暂不绑定。
- 配置损坏时服务使用最近有效版本；无法确定目标时阻止写入，不回退到原生任务。TB 不可用或个人授权失效同样保持团队关联并拒绝相关访问。
- 更换、解除或回滚前检查本团队领取和未决写入。结果未知的请求保留原请求编号并先对账，禁止自动重发、转投新项目或标为成功。
- 升级、接入、个人授权和发布核验的详细操作见 [migration.md](migration.md)、[personal-authorization.md](personal-authorization.md)、[rollout-verification.md](rollout-verification.md) 和 [local-contract.md](local-contract.md)。

## 边界与未执行项

- **NOT_RUN**：真实 Teambition 租户、真实组织、真实项目、真实用户授权、供应商配置、外网、生产环境和生产回滚。
- **NOT_RUN**：跨主机网络分区、存储不一致、时钟偏差、容器编排滚动升级和共享存储故障。
- **PARTIAL**：V07 的完整串联分支，见补充场景表。
- 所有任务、项目、组织、账号、状态 ID 和请求编号均为合成数据；日志与报告不含凭据、授权码或签名地址。
