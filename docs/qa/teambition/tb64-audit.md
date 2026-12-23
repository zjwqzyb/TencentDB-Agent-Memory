# TB64 抽样审计证据

## 环境与范围

- 工作树：`/private/tmp/memhub-tb64-01a29ba6/nightproof14`
- 分支：`codex/tb64-nightproof14`
- 基线提交：`b2db737`
- 数据来源：本地合成 Teambition Harness，未访问真实租户、外网或生产
- 本轮改动：仅新增本文档；未修改业务代码、现有测试、团队资产、供应商配置或远端
- 结论：部分验证。已覆盖回滚、迁移、权限失败、结果未知写入与领取/释放的审计抽样；未覆盖父任务全部 8 项验收与 V01–V12

## 复现命令

1. 聚焦回归，工作目录 `/private/tmp/memhub-tb64-01a29ba6/nightproof14/MemoryPanel`：

   ```bash
   PATH=/Users/zj/.local/share/uv/python/cpython-3.11-macos-aarch64-none/bin:$PATH \
     npm exec vitest run \
       tests/teambition/teambition-management-migration.test.ts \
       tests/teambition/teambition-management-rollback-audit.test.ts \
       tests/teambition/teambition-release.test.ts \
       tests/teambition/teambition-cross-team-claims.test.ts
   ```

   首次运行结果：21 通过，4 个回滚审计用例因沙箱禁止监听 `127.0.0.1` 失败。按授权提权重跑同一命令后：4 个文件、25 个用例全部通过。

2. 本地临时采样脚本，工作目录 `/private/tmp/memhub-tb64-01a29ba6/nightproof14/MemoryPanel`：

   ```bash
   npm exec tsx /private/tmp/tb64-audit-sample.mts
   ```

   输出文件：`/private/tmp/tb64-audit-output.json`。该脚本与输出均为本轮临时材料，未纳入提交。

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

结果：未命中，`redaction.passed=true`。首次生成报告时曾因原始协作记录包含 `tbUserId` 和 `tb-a` 被脚本拒绝，随后将持久化记录裁剪为安全字段后重新生成，最终输出通过筛查。

## 未验证项

- 未执行父任务 8 项验收与 V01–V12 的完整矩阵。
- 未验证多副本部署、跨副本版本同步与领取互斥。
- 未验证真实权限、真实组织、真实项目、真实回滚或真实迁移。
- 未验证 Web 与 MCP/Hooks 的跨端实际访问目标。
- 未验证历史会话归属、附件上传、状态映射完整性与跨团队私有上下文隔离。

本轮结果只能作为审计抽样证据，不能作为父任务完成或生产验收依据。
