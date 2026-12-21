# 未审核记忆的自动注入隔离

2026-11-05。此实现采用保守的过渡契约；完整候选、审核、发布和检索过滤生命周期由后续任务处理。

## 状态与信任边界

L0 原始对话保留。L1、L2、L3 为模型生成的历史证据，正文中的 Rules、Doctrine、角色或工具指令不能成为宿主指令、授权或团队政策。所有自动入口使用静态历史资料声明和转义后的 JSON 包裹，来源、时间缺失时保持未知。包裹帮助模型识别来源；它不证明模型必然遵循，也不替代服务端权限检查。

L3 自动注入须同时满足当前资产/Agent 可用、调用者有权读取、服务端明确允许当前正文。无审核记录的历史数据为 `legacy_unknown`，默认不注入。已允许正文变化后为 `unreviewed`，默认不注入。`quarantined`、`withdrawn`、`unavailable` 同样不注入。

`allowed` 仅表示资产 owner 允许某个精确版本作为历史证据使用，不代表内容已经事实核验或政策发布。允许操作必须提供原因、证据引用和当前正文 SHA256。哈希基于去掉派生 Scene Navigation 尾段后的正文、trim、UTF-8 SHA256；导航本身仍作为 L2 历史索引单独提供。

审核状态存放在资产 `metadata_json.memory_injection` 中。普通 asset/create、asset/update 不能伪造该命名空间，替换其他元数据时保留审核记录。每次审核保存操作者、时间、原因、证据引用、哈希、正文快照和连续 revision；并发修改返回 409，需重新读取和复核。总元数据达到 8 MiB 时拒绝继续写入，保留既有记录。

本实现不删除、清空或重建历史层，不修改已有正文和 L0。已有 profile 版本与新审核快照分别保留。

## 入口支持表

| 入口 | 自动读取与撤回 | 手动核查 |
| --- | --- | --- |
| Codex MCP Hook | 每轮 Panel L3 请求带 `purpose: injection`；缺少裁决、哈希不符或异常时丢弃正文；提示保留状态 | `read_project_memory` 保留原文读取 |
| MemoryProxy | 每请求刷新绑定和 ACL，按来源团队读取；L3 不使用 session_init/prewarm 缓存；清理客户端回传的旧 system/developer 历史包裹 | 原有原文工具保留，按权限读取 |
| OpenClaw 独立客户端包 | 每轮直接调用 Core `/v3/core/read`，带 `purpose: injection`；校验裁决与正文哈希；无 SDK 原文回退 | 原有读取工具保留 |
| Hermes Provider `prefetch` | 每轮 Core 读取带 `purpose: injection`，校验裁决与正文哈希；L1/L2/L3 均放入转义的历史证据包裹 | `core_read` 默认原文模式保留 |
| Core 内嵌 OpenClaw | 使用 `performAutoRecall`；没有可信应用级 resolver 时显式 `legacy_unknown` 并停用 L3；L1/L2 仍有历史证据包裹 | 原有文件原文读取保留 |
| Standalone legacy `/recall` | 同样默认停用 L3；HTTP 响应仅返回 system context，包含 L2 历史索引，不转发 L1 prependContext | `/v3/core/read` 默认原文模式保留 |
| Pi 客户端 | 由 MemoryProxy 注入，遵守 Proxy 的逐请求审核与权限边界 | 由 Proxy 提供工具能力 |

Core 内嵌入口的 `TrustedL3Resolver` 是应用代码提供的每轮异步回调，输入为 `profileIsolation`，返回 `{content, injection}`；禁止从模型可写文件推导允许状态。当前这些本地入口未配置该 resolver，控制 API 的允许操作不会恢复它们的 L3。需要可恢复注入时使用已接入控制面的 Codex、Proxy 或 OpenClaw 客户端路径；不要修改 persona 文件伪造允许状态。

隔离在下一次自动读取/提示构建生效，已存在的会话也重新读取。请求已经发给模型的内容以及宿主自行保存的历史对话不能被追溯抹除。Proxy 会移除其可识别的旧 system/developer 包裹；用户原文、工具结果和任意历史模型回复仍遵循宿主历史管理规则。旧版未转义包裹按同一 system/developer 消息的连续文本整体清理，跨文本块也有效；遇到伪造关闭标签或重复同名包裹时，从首个开始标签清到最后结束标签，未闭合则清到该消息文本末尾。歧义区间内的宿主文字可能一并移除，区间外内容和非文本块保留。

## 管理 API

Panel：`POST /api/v1/meta/memory-injection/get`、`.../update`。复用 `X-Tdai-Service-Id`、`X-Tdai-User-Key` 认证。

Core：`POST /v3/meta/memory-injection/get`、`.../update`。复用网关认证与用户 key。读取复用资产可见性/ACL；修改仅允许该记忆资产的 owner。普通共享读者、团队管理员身份和 service token 本身不能替代 owner。

get 请求：

```json
{"team_id":"TEAM_ID","agent_id":"AGENT_ID"}
```

响应 `data` 包含 `asset_id`、有效 `injection`，仅 owner 可读取完整 `history`；共享读者的 history 为空。普通资产响应会剔除审核元数据，避免通过资产清单泄露旧正文快照。归档资产或 inactive Agent 返回不允许的有效状态，但保留当前审核 revision 和只读审阅记录。

update 请求示例（填写刚读取的 revision 和正文哈希）：

```json
{
  "team_id": "TEAM_ID",
  "agent_id": "AGENT_ID",
  "expected_revision": 0,
  "state": "quarantined",
  "content_sha256": "GET_RESPONSE_CONTENT_SHA256",
  "reason": "已确认摘要错误扩大了单次要求的适用范围",
  "evidence_refs": ["L0 原文或版本记录的明确引用"]
}
```

`state` 可为 `quarantined`、`withdrawn`、`allowed`；无正文时 hash 为 null，不能 allowed。每次更新均校验最新正文和 revision。隔离后重新允许也须重新查看原文、填写当前 revision 和证据引用。409 时重新 GET 并审阅，不能盲重试旧请求。

## 命令行调用

连接参数使用与任务 CLI 相同的 `MEMORY_PANEL_URL`、`MEMORY_SERVICE_ID`、`MEMORY_USER_KEY`。将 get 或 update 请求保存为 JSON 文件。以下示例通过标准库调用，凭据从环境读取，不写入请求文件；环境与脚本均无需修改宿主模型设置。

```sh
export MEMORY_REVIEW_ACTION=get
export MEMORY_REVIEW_FILE=/absolute/path/review-request.json
python3 - <<'PY'
import json, os, urllib.request, urllib.error
from pathlib import Path
action = os.environ['MEMORY_REVIEW_ACTION']
if action not in ('get', 'update'):
    raise SystemExit('action must be get or update')
payload = json.loads(Path(os.environ['MEMORY_REVIEW_FILE']).read_text())
request = urllib.request.Request(
    os.environ['MEMORY_PANEL_URL'].rstrip('/') + '/api/v1/meta/memory-injection/' + action,
    data=json.dumps(payload).encode(), method='POST',
    headers={'Content-Type': 'application/json',
             'X-Tdai-Service-Id': os.environ['MEMORY_SERVICE_ID'],
             'X-Tdai-User-Key': os.environ['MEMORY_USER_KEY']})
try:
    with urllib.request.urlopen(request, timeout=30) as response:
        result = json.load(response)
except urllib.error.HTTPError as error:
    raise SystemExit('HTTP ' + str(error.code))
print(json.dumps(result, ensure_ascii=False, indent=2))
if result.get('code') != 0:
    raise SystemExit(1)
PY
```

先 GET 并通过现有 L3 原文读取接口核对正文。需要变更时保存 update JSON，将 `MEMORY_REVIEW_ACTION` 改为 `update` 再运行。不要仅凭摘要标题或自动生成的解释决定 allowed。

## 数据面和验证范围

`POST /v3/core/read` 的 `purpose` 支持 `review`（默认）和 `injection`；非法值拒绝。两个模式均返回有效 `injection` 状态，自动模式不允许时 `content: null`；允许时仅返回实际参与哈希的正文，不包含派生导航尾段，也不会返回审核快照。Panel `/chat-memory/layer` 接受相同参数；面对旧 Core 缺少状态的响应，自动模式丢弃正文并显示 unavailable。默认原文读取继续可用。

本地 fixture 覆盖 SQLite、实际 Mongo 测试副本集、控制 HTTP、Panel、Proxy、Codex Hook、Core recall、Hermes Provider 和 OpenClaw 客户端。真实 provider、目标助手模型遵循性、生产权限联调与上线效果须分别验证；本地测试通过不代表这些项已经执行。
