# L2/L3 候选审核与发布

本地验证报告在 `outputs/memhub-publication/20261106-local/`。

生成器只创建候选。进入记忆详情，点击“候选审核与发布”，核对来源角色、事件/采集时间、范围、原文与候选差异。填写理由并选择已核对来源，再校验。改写、未知来源或高风险内容还要明确勾选人工确认；命令、接口、数字、版本或来源范围的硬失败不能用确认绕过，应创建修订候选。校验通过后另点发布。

修订始终创建新候选，保留旧正文、拒绝理由与审核记录。发布基线已经变化时，刷新并核对新版本；HTTP 409 不自动重试。需要撤回时选择当前发布候选并记录理由。需要回退时核对目标的完整正文和索引、勾选目标版本及确认；回退产生新版本，历史 release 不变。

只读共享成员只看当前发布快照，不能查看草稿、原始来源或历史审核理由。只有 active memory owner 且仍为 active 团队成员时才能审核；跨团队、失效身份或失效资产不获得写权限。

机器接口均为 POST，沿用网关认证；通过 Panel 使用 `/api/v1/meta/`，通过 Core 使用 `/v3/meta/`。

```json
// memory-publication/get
{"team_id":"TEAM_ID","agent_id":"AGENT_ID"}
```

```json
// memory-publication/update
{
  "team_id":"TEAM_ID", "agent_id":"AGENT_ID",
  "expected_revision":3, "request_id":"UNIQUE_DECISION_ID",
  "candidate_id":"CANDIDATE_ID", "action":"validate",
  "reason":"已核对来源、适用范围与完整条件",
  "evidence_refs":["SOURCE_ID"], "confirm_high_risk":true
}
```

`action` 为 validate、publish、reject、withdraw、rollback 或 revise。revise 额外传 `documents`，key 只允许 `persona.md` 和安全的 `scene_blocks/<name>.md`，值为完整文本或 null（删除）；来源与 runtime provenance 不由客户端伪造。同一 request_id 的完全相同重发返回现状，改变正文、动作或 actor 会冲突。rollback 依据可为该候选已发布的 release ID 或其来源 ID。

命令行可把上述 JSON 存入文件，通过现有认证环境调用；不在命令或输出里写入真实密钥：

```sh
curl --fail-with-body --silent --show-error \
  -H "X-Tdai-Service-Id: $MEMORY_SERVICE_ID" \
  -H "X-Tdai-User-Key: $MEMORY_USER_KEY" \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/publication-get.json \
  "$MEMORY_PANEL_URL/api/v1/meta/memory-publication/get"
```

场景与 persona 的读取返回 `publication_release_id`。托管版本不沿用旧 profile row 的数字 version；旧 `/core/write`、`/scenario/write`、`/scenario/rm` 在托管发布后返回 409，要求使用版本审核 API。正文、索引、来源均来自一次请求固定的快照。撤回返回空内容；存储失败或损坏返回失败，不能拿历史文件充当当前发布版本。

发布未自动启用 L3 注入。继续使用 `memory-injection` 审核精确正文；候选发布状态不将历史材料变成系统指令。托管场景的宿主原生文件路径不再作为当前正式正文路径；使用已认证 `/v3/scenario/read` 查询当前场景。

运行离线回归：

```sh
bash outputs/memhub-publication/20261106-local/reproduce.sh
```

该脚本不调用真实模型、不部署、不改线上知识。仅支持文件的远端存储、未提供 publication CAS 的数据库会拒绝发布。纯本地 publication 遗留锁不会按 mtime 被强行抢走，需确认旧进程结束后人工处理。8 MiB 审计存储上限会拒绝新增并保留当前版本；不自动删除历史。

脚本使用当前已安装依赖，把重跑证据写入新的 `reproduced/时间戳/` 目录，也可传入独立输出目录。广泛 Core 类型检查保留既有诊断时，汇总为 PARTIAL 并与前阶段同口径日志比较；新增诊断或其他检查失败会使脚本失败，不将既有类型问题伪报为通过。

浏览器演练是本地 fixture，未运行完整宿主。需要复现交互时，在确认 `MemoryPanel/web/src/.publication-review.fixture.tsx` 不存在后，将证据目录的 `ui-fixture.tsx` 复制到该位置；在仓库根目录执行 `./MemoryCore/node_modules/.bin/tsx outputs/memhub-publication/20261106-local/ui-fixture-server.mts`，访问 `http://127.0.0.1:5197/__publication-ui`。`?reader=1` 查看只读投影，`?conflict=1` 在下一次提交注入并发修改。启动参数 `--seed-withdrawn` 可准备回退场景。结束时停止服务并删除自己复制的临时 fixture 文件；不要覆盖已有同名文件。默认离线脚本不会重跑浏览器。
