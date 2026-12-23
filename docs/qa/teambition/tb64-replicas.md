# TB64 多副本验证记录

## 验证范围

本记录只覆盖本机多进程隔离验证，不覆盖真实 Teambition、生产环境、供应商配置或远端写入。

新增用例位于 `MemoryPanel/tests/teambition/teambition-replica-process.test.ts`，子进程入口位于 `MemoryPanel/tests/teambition/replica-worker.ts`。用例启动 3 个互相独立的 Node Panel 子进程，并分别监听 3 个本机回环随机端口。测试断言 3 个进程 PID 和 3 个端口均不相同；文档中用 P1、P2、P3 表示进程，不记录实际 PID 或端口号。

测试通过父进程 `fetch` 访问各子进程 HTTP 端口，不使用进程内 `app.request` 代替网络请求。P1 与 P2 使用相同实例、团队、团队配置文件和协作存储；P1 与 P3 使用相同实例和 TB 项目但分属两个团队，并共享协作存储。

## 复现命令

在 `MemoryPanel` 目录执行：

```bash
node_modules/.bin/vitest run tests/teambition/teambition-replica-process.test.ts
node_modules/.bin/tsc --noEmit
```

若运行环境限制本机回环监听，需要允许测试监听 `127.0.0.1` 随机端口。测试不访问外网。

## 实测结果

| 场景 | 结果 | 证据 |
| --- | --- | --- |
| 配置即时同步 | PASS | P1 通过 HTTP 激活团队配置， revision 从 0 到 1。P2 未重启，通过 HTTP 读取到 `configured=true`、`management_source=page`、`configuration_revision=1` 和默认项目。 |
| 旧版本提交拒绝 | PASS | P2 通过 HTTP 提交 `expected_revision=0` 的项目变更，返回 HTTP 409、`TB_CONFIGURATION_CHANGED`、`current_revision=1`。随后 P2 读取到的配置仍为 revision 1。 |
| 跨团队领取互斥 | PASS | P1 与 P3 分别对同一实例、同一 TB 项目、同一外部任务发起 HTTP 领取。两次并发请求返回一次 200 和一次 409，失败方为 `TB_ALREADY_CLAIMED`。双方再读取任务，均看到同一个领取者。 |
| 进程与端口隔离 | PASS | 测试断言 3 个子进程 PID 互不相同，3 个监听端口互不相同。 |
| 审计请求编号 | PASS | 配置审计包含 `replica-activate-team-a-p1`，失败审计包含 `replica-change-stale-p2` 和 `TB_CONFIGURATION_CHANGED`。领取请求编号为 `replica-claim-team-a-p1` 与 `replica-claim-team-b-p3`。 |
| 敏感信息检查 | PASS | 测试检查团队配置、配置失败审计和协作存储内容，未发现 `access_token`、`refresh_token`、`authorization_code`、`client_secret` 或 OAuth 授权地址字段。 |

2026-12-23 23:44:45（北京时间）完成专项测试，1 个测试文件、1 项测试全部通过，耗时 1.63 秒。随后 `tsc --noEmit` 通过。

## 边界说明

本验证证明同一主机上的多个 Panel Node 进程通过共享文件存储可见同一配置与领取状态，并通过真实回环 HTTP 请求完成并发控制。它不能替代生产多机验证，未覆盖跨主机网络分区、存储不一致、时钟偏差、容器编排滚动升级或共享存储故障。

用例使用仓库内的 Teambition 模拟 harness 和自建隔离数据。未连接真实业务团队，未修改真实任务、供应商配置或远端数据。单主机多进程通过不能表述为生产多副本通过。
