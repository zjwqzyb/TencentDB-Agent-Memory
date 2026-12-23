# TB64 抽样审计证据

## 范围与口径

- 数据来源：本地合成 Teambition Harness，未访问真实租户、外网或生产。
- 合成时钟：Harness 使用固定合成时钟，输出时间均为确定性时间，不代表真实操作时间。
- 抽样范围：回滚、迁移、权限失败、结果未知写入与领取/释放的审计轨迹。
- 本页记录审计抽样。完整场景的验证结果见[隔离验收报告](tb64-acceptance.md)。

## 复现命令

1. 聚焦回归，在 `MemoryPanel` 目录执行：

   ```bash
   npm exec vitest run \
     tests/teambition/teambition-management-migration.test.ts \
     tests/teambition/teambition-management-rollback-audit.test.ts \
     tests/teambition/teambition-release.test.ts \
     tests/teambition/teambition-cross-team-claims.test.ts
   ```

   结果：4 个文件、25 个用例全部通过。

2. 采样脚本，在 `MemoryPanel` 目录执行：

   ```bash
   npm exec tsx tests/teambition/fixtures/tb64-audit-sample.ts
   ```

   结果：输出脱敏后的 JSON 审计抽样，不落盘。

## 抽样结果

| 请求编号 | 动作 | 前版本 | 后版本 | 结果 | 时间 | 原因 / 对账 |
| --- | --- | ---: | ---: | --- | --- | --- |
| `audit-pending-comment-001` | `comment` | 0 | 未推进 | `indeterminate` | 2023-11-14T22:13:20.000Z | 迁移预览对账 `unknown / not_found`；回滚预览 `not_attempted / project_not_authorized` |
| `audit-migration-001` | `migrate_management` | 0 | 1 | `applied` | 2023-11-14T22:13:20.000Z | Synthetic pending write remains unknown after reconciliation. |
| `audit-rollback-001` | `rollback_management` | 1 | 2 | `applied` | 2023-11-14T22:13:20.000Z | Synthetic unknown write retained after rollback reconciliation. |
| `audit-unauthorized-rollback-001` | `rollback_management` | 0 | 0 | `failed` | 2023-11-14T22:13:20.000Z | `TB_MANAGEMENT_FORBIDDEN`，普通成员尝试回滚 |
| `audit-claim-001` | `claim` | 0 | 1 | `applied` | 2023-11-14T22:13:20.000Z | 本地合成领取 |
| `audit-force-release-001` | `release` | 1 | 2 | `applied` | 2023-11-14T22:13:20.000Z | Synthetic administrator handover for audit sampling |

补充观察：

- `audit-force-release-001` 的操作者角色为 `admin`，释放后任务阶段仍为 `todo`，远端 `is_done=false`，说明释放未把任务标成完成。
- `audit-unauthorized-rollback-001` 返回 `403 TB_MANAGEMENT_FORBIDDEN`，并在失败审计中保留请求编号、错误码与时间。
- 迁移与回滚均保留同一 `audit-pending-comment-001` 的未决写入记录，未把它改写为成功或丢失。

## 脱敏筛查

采样脚本对输出执行了独立关键词筛查，范围包括：

- `access_token`
- `refresh_token`
- `client_secret`
- `authorization_code`
- `oauth_code`
- `tbUserId`
- `tb-a`
- `tb-b`

原始协作记录含用户标识，首次导出被筛查拦截。采样脚本随后只导出审计所需字段，复跑结果为 `redaction.passed=true`。

## 抽样边界

本次抽样仅核对合成请求的审计轨迹和导出字段。副本同步与领取互斥见[多进程验证记录](tb64-replicas.md)，工作流与权限见[隔离样本说明](tb64-fixtures.md)。真实租户和生产环境未执行。
