# 团队原型配置联合验收

在仓库根目录执行以下命令。准备已安装工作区依赖的 MemoryCore、MemoryPanel 及 erp-front，并将 `ERP_ROOT` 指向包含索赔单适配器的 erp-front 工作树。浏览器测试使用已安装的 Playwright 和 Chrome，可通过 `NODE_PATH` 指定 Playwright 所在的 node_modules。

## 构建与隔离服务

```sh
QA_DIR=$(mktemp -d)
(cd MemoryPanel/web && ./node_modules/.bin/vite build --outDir "$QA_DIR/panel")
(cd "$ERP_ROOT/apps/prototype" && ../../node_modules/.bin/vite build --base=/prototype-editor/ --outDir "$QA_DIR/erp")
UI_DIST_DIR="$QA_DIR/panel" PROTOTYPE_EDITOR_DIST_DIR="$QA_DIR/erp" \
  MemoryPanel/node_modules/.bin/tsx MemoryPanel/tests/prototype/fixture.ts "$QA_DIR/sqlite.json" sqlite
```

fixture 监听两个随机本机端口。它创建两个团队、同名资产、不同权限的成员以及已授权和未授权的 Agent。SQLite 使用内存数据库。用 `mongo` 和另一个输出文件可以启动独立 MongoDB 临时副本集。输出的 JSON 仅供该轮测试使用，包含临时登录凭据，权限为 0600。将同一 QA_DIR 传给另一个终端执行验收，结束后用 Ctrl-C 停止对应服务。

## 接口、MCP 与 ERP 解码

```sh
MemoryPanel/node_modules/.bin/tsx MemoryPanel/tests/prototype/erp-codec.cjs encode "$ERP_ROOT" "$QA_DIR/encoded.json"
python3 MemoryPanel/tests/prototype/exact-versions.py "$QA_DIR/sqlite.json" "$QA_DIR/encoded.json" "$QA_DIR/sqlite-mcp.json"
MemoryPanel/node_modules/.bin/tsx MemoryPanel/tests/prototype/erp-codec.cjs verify "$ERP_ROOT" "$QA_DIR/sqlite-mcp.json"
python3 MemoryPanel/tests/prototype/lost-response.py "$QA_DIR/sqlite.json"
```

在 MongoDB fixture 上重复后三项，用独立的输出文件保留结果。`lost-response.py` 在服务端确认事务提交后断开客户端连接，推进两个页面后使用原请求重试。双库中途写入失败的检查位于 MemoryCore 的 `src/metadata/prototype/transaction-fault.test.ts`。针对存储、鉴权、项目和组件树的测试可在 MemoryCore 中运行 `./node_modules/.bin/vitest run src/metadata/prototype`。

`legacy-claim-keys.json` 保留旧版索赔编辑器在 Chrome 中实际保存的两个字符串。旧版界面分别修改了列表列标题和编辑表单标签。编码阶段由 erp-front 原始适配器生成快照；读取阶段经 stdio MCP、Panel 和 Core 回读 V1 及精确契约，再由同一适配器解码，与原配置逐项比较。

## 独立浏览器

```sh
node MemoryPanel/tests/prototype/browser.cjs "$QA_DIR/sqlite.json"
```

每个场景创建独立项目，按测试成员启动禁用同步的持久 Chrome 配置目录，并在退出时移除测试所创建的目录。真实 Panel 元数据接口验证临时登录凭据，浏览器随后使用正常的同源会话打开页面。脚本涵盖旧配置预览、导出与导入、四视图和联合保存、草稿隔离、首次与后续并发冲突，以及延迟响应期间继续修改。

设置 `PROTOTYPE_QA_EVIDENCE_DIR` 可保存四视图和恢复结果的截图。要将同一项目、同一提交的浏览器结果与 MCP 对照，在 `exact-versions.py` 的三个参数后追加该轮 `crossBrowser` 项目的资产 ID 及导出路径，再用 `erp-codec.cjs browser "$ERP_ROOT" 导出路径` 检查真实渲染器的解码、显示字段、列序和完整快照往返。已留存的样例和版本标识见[本次验收记录](acceptance.md)。
