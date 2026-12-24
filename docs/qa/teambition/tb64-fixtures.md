# TB #64 隔离工作流与迁移夹具

2026-12-23 · 2026-12-24 更新共享映射发布权限 · 本地隔离验证 · 仅测试数据

本文记录 TB #64 的可重跑测试材料。数据全部为合成标识符，不代表真实 Teambition 组织、项目、任务、账号或权限，也不包含凭据、授权码、标题正文或业务内容。测试复用 Panel 的真实路由与协作逻辑，只由测试 harness 提供可控的模拟 TB 响应，不访问外网。

## 文件

| 路径 | 内容 |
| --- | --- |
| `docs/qa/teambition/fixtures/workflow-fixture.json` | 合成项目、工作流状态映射、团队默认回写、权限矩阵和迁移样本声明 |
| `docs/qa/teambition/fixtures/synthetic-migration-66.json` | 66 行合成历史任务映射，覆盖导入、去重索引和团队隔离查询 |
| `MemoryPanel/tests/teambition/teambition-workflow-fixture.test.ts` | 使用上述夹具的 Vitest 用例 |

## 工作流与状态映射

夹具项目包含 7 个状态 ID，覆盖 6 个 Memhub 阶段：

| TB 状态 ID | Memhub 阶段 | 说明 |
| --- | --- | --- |
| `status-backlog` | `backlog` | 唯一候选 |
| `status-ready` | `todo` | 唯一候选 |
| `status-dev` | `in_progress` | 团队默认回写状态 |
| `status-joint` | `in_progress` | 与 `status-dev` 同阶段，用于歧义场景 |
| `status-review` | `in_review` | 唯一候选 |
| `status-done` | `done` | 完成状态 |
| `status-cancelled` | `cancelled` | 取消状态，不按完成处理 |

测试先发布共享映射，再核对正向映射、各阶段反向候选、默认值生效和清除默认后的歧义。显式指定 `status-joint` 时按该状态写入；指定 `status-invalid` 时返回 `TB_STATUS_TARGET_INVALID`，不改用默认值。

## 管理权限矩阵

发布资格取决于当前关联团队的 Memhub 管理权限。核验和发布都使用本人授权读取 TB 项目与工作流，无需查询 TB 项目成员或角色。

| Memhub 团队角色 | 本人授权与目标项目 | 预期结果 |
| --- | --- | --- |
| 所有者 | 授权有效，项目与工作流可核实 | 200，发布成功 |
| 管理员 | 授权范围只读，可核实项目与工作流 | 200，发布成功 |
| 普通成员 | 已授权 | 403 `TB_MANAGEMENT_FORBIDDEN` |
| 管理员 | 访问令牌已过期且不可刷新 | 403 `TB_NOT_CONNECTED` |
| 管理员 | 项目已归档 | 403 `TB_PROJECT_NOT_AUTHORIZED` |
| 管理员 | 项目所属组织不匹配 | 403 `TB_PROJECT_NOT_AUTHORIZED` |

每次失败后测试回读共享映射，确认仍为未发布、revision 为 0、状态映射为空；成功场景为已发布、revision 为 1。

## 取消语义

夹具包含一个主任务和一个前置任务。前置任务为 `status-cancelled` 时，主任务领取返回 409 `TB_NOT_READY`，原因包含 `blocker_cancelled`。把前置任务改为 `status-done` 且 `isDone=true` 后，同一主任务可以领取。该用例验证已取消任务不会被当作已完成来解除阻塞。

## 66 行合成迁移样本

`synthetic-migration-66.json` 每行只包含 `teamId`、`organizationId`、`projectId`、`memhubTaskId` 和 `tbTaskId`。测试通过生产导入器 `loadTeambitionMigrationStore` 读取：

- 原始数组必须为 66 行；
- 导入后索引大小为 66；
- 首行可按团队和历史 ID 精确回读；
- 未知历史 ID 与其他团队均返回空；
- 所有行均使用合成 ID，便于与真实导出区分。

该样本不替代真实导出。既有 `MemoryPanel/tests/teambition/teambition-migration.test.ts` 的真实导出用例仍要求同时提供 `TEAMBITION_MIGRATION_REAL_FILE` 和 `TEAMBITION_MIGRATION_REAL_SCOPES`，缺失时跳过；本夹具不设置、覆盖或删除该跳过条件。

## 复现方法

在仓库根目录执行：

```bash
cd MemoryPanel
npx vitest run tests/teambition/teambition-workflow-fixture.test.ts
```

要求本地已有 Node 22+ 和已安装的 `MemoryPanel/node_modules`。测试不监听端口，不请求外网，不写业务数据，运行产生的临时目录由 harness 清理。

## 验证记录

| 项目 | 结果 | 说明 |
| --- | --- | --- |
| 合成迁移 66 行导入 | PASS | 生产导入器加载、索引和回读均通过 |
| 管理权限矩阵 | PASS | 团队所有者和持 TB 只读授权的团队管理员发布成功。普通成员、授权过期、项目归档和组织不匹配均被拒绝，原映射不变。 |
| 状态映射、默认值、歧义与取消依赖 | PASS | 3 个测试用例全部通过 |
| 真实 66 行导出 | NOT_RUN | 仍受两个环境变量控制，缺失时保持既有跳过行为 |
| 真实租户和生产验证 | NOT_RUN | 本次使用隔离环境和合成数据 |

实测输出：1 个测试文件、3 个测试用例全部通过。
