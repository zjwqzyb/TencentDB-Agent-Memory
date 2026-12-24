# Teambition 网页完成后的截止时间同步

在 TB 网页直接完成任务后，Panel 可以定期读取任务详情。确认当前状态映射为 `done`、`isDone=true` 且 `accomplishTime` 有效时，Panel 用这次系统完成时间更新 `dueDate`。请求只带任务 ID 和截止时间。开始时间、执行者及系统完成时间保持原值。

通过 Memhub 的 `create`、`update`、`complete` 进入已完成时，Panel 在当前请求中同步截止时间，无需启用轮询。验收和状态流转的回读规则见 [本地协作接口](local-contract.md)。

## 启用范围

轮询默认关闭。启用前确认 Panel 已启用 TB 集成和写入，指定的成员已在对应团队完成个人授权并拥有 `task:write`。服务只处理该成员以当前 TB 账号绑定的任务，还会检查实例、团队和允许访问的项目。管理员可进一步限定项目和任务。首次验证建议只指定一项专用测试任务。

下表中的环境变量统一使用前缀 `PANEL_TEAMBITION_STATUS_WATCHER_`。修改后重启 Panel。

| 变量后缀 | 设置 |
| --- | --- |
| `ENABLED` | 设为 `true` 启用。还需启用 `PANEL_TEAMBITION_ENABLED` 和 `PANEL_TEAMBITION_WRITE_ENABLED`。 |
| `INSTANCE_ID`、`TEAM_ID` | 必填，填写任务所属的实例和团队。 |
| `USER_KEY` | 必填，通过部署环境的密钥管理注入该成员的 Memhub 用户密钥。切勿写入仓库或日志。 |
| `PROJECT_IDS`、`TASK_IDS` | 逗号分隔的项目 ID、任务 ID。任务可填写 TB 原始 ID 或内部 `task-tb-` ID。留空时不额外筛选。 |
| `INTERVAL_MS` | 两次检查的间隔，默认 60000 毫秒。慢请求可能延迟下一次检查。 |
| `STATE_PATH` | 持久化文件，默认位于 `KNOWLEDGE_DATA_DIR` 下的 `teambition-status-watcher.json`。同一范围的进程须使用相同状态文件和协作存储。 |

## 回读与保护

- 每项任务首次被观察时只建立基线。此前已经完成的任务不会补写。移除状态文件将导致重新建立基线。
- 再次完成会产生更新的 `accomplishTime`。即使重新打开和完成都发生在两次检查之间，服务也可识别新的完成时间。无法确认完成时间时不以轮询时刻代替。
- 已有截止时间按本次完成时刻覆盖。若同一轮中还检测到截止时间变化且任务更新时间晚于完成时刻，保留人工改动。写入前再次检查任务版本和状态，写入后分别检查完成时间、截止时间及开始时间。
- 写入前记录本次尝试。若响应丢失，后续轮询只核对该次写入。服务也会跳过 Memhub 已尝试同步的同一完成事件。不要删除记录或重复切换状态来强制重试。
- TB 更新接口没有原子版本条件。并发人工操作仍可能发生在最后一次读取和写入之间，需核对最新详情。遇到未确认结果或授权失败，查看 Panel 日志中的任务 ID 与原因，并用该成员的授权重新查询。

## 验证

在 `MemoryPanel` 目录运行 `node_modules/.bin/vitest run tests/teambition/status-watcher.test.ts`。本地测试使用模拟 TB，覆盖历史任务、重新完成、并发检查、人工改期、只读权限、写入超时和重启对账。

在获准的测试项目中验证时，先绑定未完成的专用任务，启动服务并等待首次观察。记录开始时间，随后在 TB 网页完成任务。下一轮检查后读取 `external.start_date`、`external.due_date` 和 `external.accomplish_time`。截止时间与系统完成时间应表示同一时刻，开始时间保持不变。
