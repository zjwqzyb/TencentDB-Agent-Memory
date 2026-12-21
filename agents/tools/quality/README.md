# Memhub 质量基线 CLI

从仓库根目录运行。首版支持 macOS/Linux；离线模式仅需 Python 3.10+，无需网络或模型密钥。真实 L1/L2/L3 还需要项目要求的 Node.js 22.16+ 和 MemoryCore 的已安装依赖。

## 先看固定基线

公开仓库仅包含评测代码。下列命令及依赖固定基线的测试需要本地提供经授权的 `agents/tools/quality/suites/baseline-v1/suite.json` 和配套的 `manifest.json`。历史对话摘录和原始定位信息不随代码分发。

```sh
agents/tools/memhub-quality verify --suite baseline-v1
agents/tools/memhub-quality run --suite baseline-v1
```

每次创建独立目录，最后输出 JSON，包含 `run_id`、`directory` 和 `report`。报告在 `outputs/memhub-quality/<run-id>/report.html`，可直接在浏览器打开；同目录也有 `report.md` 和 `summary.json`。可用 `--out /完整路径/新目录` 指定输出，已有目录拒绝覆盖。

`verify` 验证冻结题库的完整性及回放判分是否与参考判定一致。它的 `calibration=PASS` 仅表示离线自检通过。历史内容质量仍为 `FAIL`，S01–S12 的既有问题会保留，S09/S10 的正确行为也会保留。不会修改预期来使内容变绿。

`run` 默认离线 replay，回放冻结输出及已保存的评审。29 题包括历史 S01–S12、R01–R04，以及明确标为 synthetic 的 X01–X06、T01–T06、Q01。历史检索 Hit@3=0.75、MRR@3=0.625 仅适用于这 4 题。风险样本不能推算全库准确率。原始完整私密对话不随题库复制；历史输入重建不完整，未知版本仍标 unknown。

## 配置生成器与独立裁判

```sh
cp agents/tools/quality/profiles.example.json agents/tools/quality/profiles.local.json
```

配置中的 `base_url_env`、`model_env`、`api_key_env` 指向环境变量名。DeepSeek、GLM、第三方配置都使用同一个 OpenAI Chat Completions 协议；L2/L3 要求兼容 `read/write/edit` 工具调用。地址填写到 `/chat/completions` 之前，例如包含供应商要求的 `/v1` 路径。远端地址须 HTTPS，本机模拟服务可 HTTP；所有评测调用拒绝重定向及截断输出。

zsh 示例，地址和模型 ID 使用你自己的评测配置：

```sh
export MEMHUB_EVAL_DEEPSEEK_URL='https://your-endpoint.invalid/v1'
export MEMHUB_EVAL_DEEPSEEK_MODEL='your-generator-model-id'
read -r -s 'MEMHUB_EVAL_DEEPSEEK_KEY?DeepSeek 评测 Key: '
export MEMHUB_EVAL_DEEPSEEK_KEY

export MEMHUB_EVAL_GLM_URL='https://your-judge-endpoint.invalid/v1'
export MEMHUB_EVAL_GLM_MODEL='your-independent-judge-model-id'
read -r -s 'MEMHUB_EVAL_GLM_KEY?GLM 评测 Key: '
export MEMHUB_EVAL_GLM_KEY

agents/tools/memhub-quality run --suite baseline-v1 \
  --profiles agents/tools/quality/profiles.local.json \
  --generator deepseek --judge glm
```

命名 profile 可切换角色；例如反向比较时使用 `--generator glm --judge deepseek`，第三方使用 `custom` 及 `MEMHUB_EVAL_CUSTOM_URL/MODEL/KEY`。两侧必须显式配置为不同模型，同模型即使地址不同也拒绝运行。模型别名是否实际指向同一底层模型，需配置者确认。未选择生成器但要记录 live 缺测时显式 `--mode live`。缺配置或凭据记 `NOT_RUN`；不读取 Codex、登录态、生产配置，也不借用主会话模型。

生成器只接收 `input`，不会收到 `expectation`、历史输出或参考判定。裁判逐维接收来源、评分依据与生成输出；PASS/FAIL 必须附来源逐字短引文。无效或缺失引文降为 NEEDS_REVIEW。引文存在只验证可追溯性，其语义仍由独立裁判初评及人工复核；不以关键词命中判语义通过。

## 真实生成与隔离范围

- S05 调用真实 `extractL1Memories`；其他语义历史题分别调用真实 `SceneExtractor`、`PersonaGenerator`。每题独立临时目录，日志和 L2/L3 工具存储也限制于该目录；模型快照在单题内冻结。L1 去重关闭，无远端 embedding，无线上队列或发布。
- X 题是文本/结构化边界校准；`json_equals`、引用 ID 和检索排名确定性检查单列，不能代表自由文本语义质量。
- R/T 的 replay 使用保存的检索排名/动作轨迹。live 缺少实际检索/写入轨迹入口，明确 NOT_RUN；不以模型描述冒充真实行为。
- Q01 的 live 为独立 API 盲问答，只收到 question/context。它不包含宿主工具、Memhub 检索或当前会话；最终目标助手连同检索与工具的实测需另行执行，评审者自答不算目标助手结果。

同输入及来源由冻结题库指纹锁定；生产 prompt 内的运行时间等动态字段仍随运行变化，实际完整 prompt 与指纹保存在 provenance。当前 git revision、相关源码指纹、模型配置版本、延迟及可取得的用量随运行保存；未知成本不估算。真实生成的 provenance 还保留 HTTP 尝试、响应模型、结束原因和工具动作；失败也保留已取得的调用证据。`evaluation_version` 是评测配置版本，`runtime_revision` 是隔离快照的本地数值版本，两者分开保存。密钥仅从环境读取，经 stdin 交给隔离子进程，不写命令参数或运行记录。运行目录是本地评测产物，不是数字签名或防篡改存储。

## 查看与复核

将下列 `<run-id>` 换成上一条命令输出的编号，也支持完整目录：

```sh
agents/tools/memhub-quality report --run <run-id>
agents/tools/memhub-quality review --run <run-id> --pending --reviewer zj
```

终端逐项显示输入、来源、输出、初评与先前复核。`a` 接受初评，`c` 输入纠正判定和带来源引用的理由，`s` 保留待定，`q` 保存退出。EOF/Ctrl-C 保留此前已完成记录；`--pending` 可继续未决项。省略 `--pending` 可重审已复核项。

初评 `run.json` 不可覆盖，人工记录追加到 `reviews.jsonl`，绑定 run/suite 并串联哈希链；锁保护并发写入。人工纠正与原初评同时保留在报告。不能推翻确定性 FAIL，不能把 ERROR/NOT_RUN 改成 PASS；重跑会创建新目录。初始运行记录或冻结题库快照改动时，重新生成报告/复核会拒绝不匹配的记录。源码指纹作为运行时证据保留；当前源码后来变化不禁止查看历史报告，也不代表历史结论适用于新版本。复核人是操作者填写的标识，不提供身份认证。

报告分别列生成质量、证据覆盖、时序判断、检索、隔离问答五个维度，没有可抵消关键失败的总分。六种状态含义为：

|状态|含义|
|---|---|
|PASS / FAIL|本维度已评分，通过或失败；保留 method 和依据|
|NEEDS_REVIEW|语义或证据有争议，需人工复核|
|UNSCORABLE|执行了，但资料/可答性不足以评分|
|NOT_RUN|缺少执行、配置、凭据、独立裁判或轨迹|
|ERROR|执行/协议/判分出错|

`run` 退出码：0=已评分项全 PASS，1=有 FAIL/ERROR，2=配置/输入/完整性错误，3=缺测或未决，130=运行被中断。`verify` 退出码只反映 calibration；`report/review` 的 0 表示命令成功，质量结论以报告为准。分项缺失与 coverage 始终另列。`--case S05 --case S03` 可以缩小执行范围，其余题仍记录 NOT_RUN。

## 盲测交接与验证

```sh
agents/tools/memhub-quality export-blind --suite baseline-v1 --out /tmp/memhub-blind.jsonl
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s agents/tools/quality/tests -v
```

盲测 JSONL 仅含 case_id、question/context，不含答案、expectation 或 replay。裁判依据和预期引用留在冻结套件。导出文件拒绝覆盖。

测试覆盖冻结题库、历史检索分母/排名、结构化动作、模型协议与引文校验、凭据脱敏、CLI 状态、不可覆盖初评、并发复核与实际 L1/L2/L3 隔离入口。实际入口测试使用本地模拟服务；它证明协议和文件路径接通，不证明 DeepSeek/GLM 的真实质量。没有 Node/tsx 时相关入口测试显示 SKIP；离线校准仍可执行。
