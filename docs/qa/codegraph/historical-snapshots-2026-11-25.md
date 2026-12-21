# 历史快照后端验收记录

日期：2026-11-25。运行环境：macOS，Node.js 22.14.0，CodeGraph SDK 1.6.2。测试使用临时 Git 仓库和真实 SDK 索引，不访问远端、生产或 tracker。

## 验收范围

- 提交固定读取：`MemoryKnowledge/src/store/code-graph-history.ts`
- Knowledge 路由：`MemoryKnowledge/src/routes/code-graph.ts`
- 同步捕获：`MemoryKnowledge/src/store/code-graph-service.ts`
- Panel 结构化路由与 ACL：`MemoryPanel/src/panel/http/routes/knowledge/code-graph-routes.ts`
- 契约：`contracts/code-graph.d.ts` 及三份生成副本
- 回归：`code-graph-history.test.ts`、`code-graph-structured.test.ts`

## 实测结果

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| TypeScript 检查 | `PATH=$HOME/.nvm/versions/node/v22.14.0/bin:$PATH npm --prefix MemoryKnowledge run typecheck` | PASS |
| 两版本历史快照 | `PATH=$HOME/.nvm/versions/node/v22.14.0/bin:$PATH MemoryKnowledge/node_modules/.bin/vitest run src/store/code-graph-history.test.ts` | PASS，3 tests |
| Panel pinned 请求与 ACL | `PATH=$HOME/.nvm/versions/node/v22.14.0/bin:$PATH MemoryPanel/node_modules/.bin/vitest run tests/knowledge/code-graph-structured.test.ts` | PASS，115 tests |
| 契约镜像 | `node tools/sync-code-graph-contract.mjs --check` | PASS |
| 空白错误检查 | `git diff --check -- <本次相关路径>` | PASS |

Panel 测试需要在本机回环地址启动临时 HTTP 服务。沙箱内监听 `127.0.0.1` 返回 `EPERM`，经用户批准后在同一命令下以非沙箱运行，实际 115 项全部通过。

## 双版本样本

测试夹具每次生成两个真实提交；提交 SHA 随 Git 创建时间变化，验收不依赖固定值。旧侧包含 `package.json`、`modify.ts`、`delete.ts`、`rename-old.ts`、`uncertain-old.ts`。新侧删除 `delete.ts`、`rename-old.ts`、`uncertain-old.ts`，修改 `modify.ts`，新增 `rename-new.ts`、`added.ts`、`uncertain-new.ts`。

断言覆盖删除项旧侧源码、新增项新侧源码、修改项两侧源码、同体重命名、同名但形态和内容变化的不确定匹配、索引版本差异、旧节点 ID 不可跨快照复用、版本过期、快照缺失、历史源码缺失、同一提交多次构建后的 7 位前缀选择，以及索引脏字节与 Git 树不一致时拒绝捕获。

完整提交树来自 `git ls-tree -rz -r --full-tree HEAD`。`package.json` 这类未被 SDK 索引的文件也会保留在 `tree.json` 的 PATH 到 Git blob ID 映射中。

Submodule 的 gitlink 记录指向 commit 而不是 blob，因此不进入该映射。数据库或树文件缺失时，快照查找返回 `snapshot_incomplete`，不会抛出未捕获异常。
