# Teambition 试点只读核验

2026-12-17 · **PARTIAL**

本次仅使用已授权的官方 tb MCP，在指定项目抽样。记录不含任务正文、人员标识、令牌和私有链接。表中工具名均省略 `teambition.` 前缀。

## 权限和结果

| 项目 | 复核方法与结果 | 结论 |
| --- | --- | --- |
| 授权恢复 | 初次握手返回 Auth required。完成 tb OAuth 后，原会话仍报错，新客户端重新发现工具并成功调用 user.me、org.info。用户有效，组织与项目一致 | PASS，仅限当前用户 |
| 项目定位 | 六位编号前缀直接传入 project.query 的 projectId 返回 10002。用 my=true、pageSize=50 查询本人项目，本页 10 项，无下一页，uniqueIdPrefix 精确匹配 1 项。使用返回的 id 回查，项目未归档、未暂停 | PASS |
| 任务分页 | project.task-query 传项目 id、pageSize=2，第二次原样传回 nextPageToken 作为 pageToken。两页各 2 项，4 个不同 id，游标前进 | PASS，仅验证前两页 |
| 任务详情 | 首页两项分别用 task.query 按 taskId 回查。详情 id、taskId 与列表 id 一致，projectId、updated、content、tfsId 均相符 | PASS |
| 依赖 | task.dependency-query 对前 6 项均未返回依赖。支持 taskId、pageToken、pageSize、includeArchived | PARTIAL，未观察非空边、方向和取消场景 |
| 流程 | project.taskflow-query 返回缺陷默认工作流、二开迭代需求、任务。两项 task.tfs-query 各返回 6 个状态，两项均为已完成 | PASS，仅限所查样本 |
| 可用流转 | task.tfs-available 对首项返回 currentStatus 和 5 个选项。task.update-status 接受 taskId、taskflowstatusId 或状态名以及可选说明 | PASS，仅查询。未调用更新 |
| 写权限 | 发现 task.create、task.update、task.comment、task.dependency-create。前三者的输入未见版本前提或幂等键。工具可见性不能证明权限或并发保证 | NOT_RUN，未发起写请求 |
| OpenAPI | [开放平台](https://open.teambition.com/) 公开入口跳转登录。尚无本项目独立应用授权的核验结果 | NOT_RUN，不能从个人 MCP OAuth 推断服务端可用 |

## 字段与验收边界

| TB 返回 | Memhub 对照 | 核验边界 |
| --- | --- | --- |
| orgId、organizationId、projectId、id | 组织、项目和外部任务身份，另保留 Memhub team_id 和内部 task_id | uniqueIdPrefix、uniqueId 仅用于展示或定位。原任务链接未见于样本列表 |
| content、note、startDate、dueDate、executorId | 标题、描述、排期、TB 执行人 | executorId 不代表 assignee_agent_id |
| ancestorIds、parentTaskId | 祖先列表、直接父项 | 在 20 项中选取 1 条带祖先的任务，详情的非空 parentTaskId 在 ancestorIds 中。不得将所有祖先视为直接父项 |
| updated、isArchived | 远端更新时间、归档标志 | 时间相同不能证明条件写能力。默认列表缺项不能证明删除 |
| tfsId、isDone、accomplishTime | TB 业务状态与完成时间 | 与 Agent 验收、证据分别核对 |

样本中甲方已审、待开始均为 `start`，进行中、暂停均为 `unset`，已完成、作废均为 `end`。仅凭 kind 无法判断可领取、依赖满足或验收通过。按 `MemoryCore/src/metadata/issue/issue-model.ts` 与 `issue-service.ts`，前置取消仍阻塞，关闭需核对验收项、证据、子任务和依赖。未执行远端状态变更、双 Agent 竞争、写入超时、撤权或删除试验。

## 本地验证

在 MemoryCore 下运行 `node_modules/.bin/vitest run src/metadata/issue/issue-service.test.ts`，SQLite 既有 15 项通过。覆盖历史任务关联、跨团队隔离、前置取消、过期版本冲突和关闭校验。该结果不涵盖 TB 接入或 MongoDB。

将官方 MCP 返回的用户、项目、两页任务及一条详情在内存中脱敏，保留字段类型和相等关系，以注入式 transport 回放到 `TbQueryService`。首次回放在数字型 uniqueId 处失败。修正后读取 2 页共 4 项，详情 id、updated 与列表一致。该回放验证解析与核对逻辑，未连接生产服务或创建内部任务映射。

在 agents/codex/mcp-hooks 下运行 `python3 -m unittest discover -s tests -q`，候选列表分页修复后 105 项通过。会话链路详见[本地核查记录](session-baseline.md)。

在 MemoryCore 下运行以下命令，查询模块严格类型检查通过，5 个测试文件共 71 项通过（包含前述 15 项）。查询模块的 47 项覆盖只读工具限制、项目权限、游标重复、列表和详情不一致、错误脱敏以及快照导入隔离。完整 TAPD 在线导入未运行。

```sh
node_modules/.bin/tsc --noEmit --pretty false --skipLibCheck --module nodenext --target es2022 --strict src/task-source/teambition/index.ts
node_modules/.bin/vitest run src/task-source/teambition src/metadata/issue/issue-service.test.ts src/metadata/store/sqlite-adapter.test.ts
```
