# Memhub 内网 HTTPS 反向代理接入

2026-12-19 · 本地语法验证 PASS · 未部署 · 未接入真实 TB

Memhub 目前只以 `http://<内网 IP>:8125` 提供 HTTP。TB 个人授权要求回调地址为 HTTPS（源码只对回环地址放行 HTTP），浏览器也需要 HTTPS 才会保存带 `Secure` 的会话 Cookie。本说明给出同机反向代理方案：Nginx 监听 443，内网 DNS 加企业 CA 证书，Panel 继续监听原端口但只绑定 `127.0.0.1`。全部地址使用占位符，部署前替换。

模板：[nginx-memhub.conf](nginx-memhub.conf)。本文只覆盖反向代理与 Memhub 侧配置，不承诺任何 TB 侧能力；TB 授权服务器对回调域名、端口和证书的具体要求需在试点时向 TB 管理员核实。

## 源码核对

| 检查项 | 源码依据 | 对反向代理的要求 |
| --- | --- | --- |
| OAuth 回调 | `routes/teambition.ts` 的 `GET /api/v1/teambition/callback`，读取 `state`、`code`、`iss`、`error` 查询参数，返回 302 与 `Cache-Control: no-store` | 整条路径原样转发，查询串不得被重写或剥离；不要在该路径上启用缓存 |
| 回调地址校验 | `service.ts` 的 `validateUrl(callbackUrl, true)`：非回环主机必须 `https://`，不允许查询串和片段 | `PANEL_TEAMBITION_CALLBACK_URL` 填 `https://<内网 DNS>/api/v1/teambition/callback`，并同时登记到 TB OAuth 客户端 |
| TB 浏览器绑定 Cookie | `tdai_tb_oauth`，`Path=/api/v1/teambition`，`HttpOnly`，`SameSite=Lax`，`Secure` 取决于 `auth.sessionSecure` | 无 Domain 属性，按主机名生效，内网 DNS 名称可直接使用；TB 回跳是顶层 GET 导航，`SameSite=Lax` 可携带 |
| `Secure` 开关来源 | `panel-config.ts`：`PANEL_AUTH_SESSION_SECURE`，缺省按 `PANEL_AUTH_WOA_APP_URL` 是否以 `https://` 开头 | Panel 看到的是 Nginx 发来的明文 HTTP，且不读取 `X-Forwarded-Proto`，必须显式设置 `PANEL_AUTH_SESSION_SECURE=true`，否则 Cookie 不带 `Secure` |
| 登录会话 Cookie | `tdai_idp_session`，同受 `sessionSecure` 控制 | 同上 |
| 应用访问日志 | `request-logger.ts` 记录 `method`、`path`（不含查询串）和 `X-Forwarded-For` | Nginx 必须覆盖客户端传入的 `X-Forwarded-For`，否则来源 IP 可被伪造 |
| 原始监听 | `panel-config.ts` 的 `HOST` 默认 `0.0.0.0`，`PORT` 默认 `8123` | 设置 `HOST=127.0.0.1`，并在主机防火墙把 8125 限制为本机；面板与业务流量统一走 443 |
| 流式响应 | Panel HTTP 路由未使用 SSE 或 WebSocket | 不需要关闭代理缓冲 |

## 接入步骤

1. 在内网 DNS 为 Panel 所在主机登记 `memhub.example.internal`，用企业 CA 签发服务证书，SAN 包含该名称。证书链和私钥放到 `/etc/nginx/pki/`，私钥权限 `0600 root`。客户端需信任企业 CA 根证书。
2. 把 [nginx-memhub.conf](nginx-memhub.conf) 放入 `conf.d`，替换 `server_name`、证书路径和 `allow` 网段。`deny all` 保留，确保没有公网入口。80 端口只做 301 跳转，目标固定为 `https://memhub.example.internal`，不带查询串。
3. 先验证 HTTPS 入口，核对 TB 登记的回调地址，并把 MCP/Hooks 的 `base_url` 和其他服务调用方迁到受信任的 HTTPS 地址。逐一验证登录、任务读取和会话恢复后，再限制旧端口。
4. 直接运行 Panel 时使用下面的环境变量。使用仓库组合镜像和 Docker 桥接网络时，启动脚本会固定容器内 `HOST=0.0.0.0`，需在宿主机用 `127.0.0.1:8125:8125` 发布端口，保留容器内 `PANEL_PORT=8125`。两种方式都只向指定内网网段开放 HTTPS。

```dotenv
HOST=127.0.0.1
PORT=8125
PANEL_AUTH_SESSION_SECURE=true
PANEL_TEAMBITION_CALLBACK_URL=https://memhub.example.internal/api/v1/teambition/callback
```

若启用了 WOA 或 IdP 登录，`PANEL_AUTH_WOA_APP_URL` 同样改为 `https://memhub.example.internal`，避免登录回跳落到旧 HTTP 地址。前端、`/api` 和回调都在同一个来源下，不需要额外 CORS 配置。

## 日志保护

| 风险 | 处理 |
| --- | --- |
| 访问日志记录回调 `code`、`state`、`error` 或授权请求参数 | `log_format memhub_sanitized` 只用 `$uri`，不含查询串。禁止改回 `$request`、`$request_uri` 或加入 `$args` |
| 日志记录 Cookie 或令牌 | 格式不包含 `$http_cookie`、`$http_authorization`。不要为排障临时加回 |
| 授权请求的响应体包含 `authorization_url`（含 `state` 与 `code_challenge`） | Nginx 不记录响应体。格式不包含 `$sent_http_location`、`$upstream_http_location` |
| upstream 失败时错误日志写入完整请求行 | 回调 location 单独设置 `error_log ... crit`。其它路径保持 `warn` |
| HTTP 80 入口收到带 `code`、`state` 的回调请求 | 跳转目标写死为配置的域名，只拼 `$uri`，查询串被丢弃。Panel 把无参数回调判为无效，授权码不会进入跳转目标、日志或其它主机 |
| 伪造 `Host` 头诱导跳转到外部站点 | 跳转目标不引用 `$host`，始终是配置的域名 |
| 日志文件本身被读取 | 日志目录 `root:adm 0750`，文件 `0640`，按企业日志保留周期轮转并限制访问 |

排障关联使用 `$request_id`，Nginx 通过 `X-Request-Id` 传给 Panel，Panel 的 `requestLogger` 会沿用同一个 ID。需要定位某次回调时按该 ID 检索两侧日志，不复制完整 URL 到工单或聊天。

## 上线与回滚

上线前逐项核对。

1. `nginx -t` 通过，证书链完整，SAN 与内网 DNS 一致，客户端信任企业 CA。
2. 在宿主机用 `ss -ltnp` 或 `docker port` 核实 8125 仅绑定回环地址。从另一台内网主机直连旧 HTTP 端口应被拒绝。
3. 浏览器访问 `https://memhub.example.internal`，登录后确认 `tdai_idp_session` 带 `Secure`；发起 TB 连接后确认 `tdai_tb_oauth` 带 `Secure`，且 `Path=/api/v1/teambition`。
4. 在 TB 侧完成一次授权回跳，Memhub 显示连接成功；检查 Nginx 访问日志与错误日志中不出现 `code=`、`state=`。
5. 在隔离测试环境模拟上游不可用，用虚构参数访问回调地址，确认错误日志仍无 `code=`、`state=`。
6. 通过 `http://memhub.example.internal/api/v1/teambition/callback?code=x&state=y` 访问，确认 301 的 `Location` 为 `https://memhub.example.internal/api/v1/teambition/callback`，不含查询串。用任意 `Host` 头访问 80 端口，跳转目标仍是固定域名。
7. 以上任一项不满足即不上线。

回滚时先按[任务迁移说明](migration.md)暂停写入、对账并恢复上一版本。保留有效的 HTTPS 入口和证书，将代理指回已验证的服务版本。若只能恢复内网 HTTP，先停用 TB 授权，恢复原客户端配置和原有内网访问限制。不要把 OAuth 回调改成内网 HTTP。浏览器不会在 HTTP 上发送 Secure Cookie，已启用 HSTS 的域名仍需要 HTTPS。

## 本地验证记录

使用本机 `nginx/1.31.10` 做语法验证。模板中的证书与日志路径是占位符，验证时替换到临时目录，并用一次性自签证书占位，不接触本机 Nginx 配置，也不启动服务。

```bash
mkdir -p /tmp/memhub-nginx-verify/pki /tmp/memhub-nginx-verify/log
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=memhub.example.internal \
  -keyout /tmp/memhub-nginx-verify/pki/memhub.example.internal.key \
  -out    /tmp/memhub-nginx-verify/pki/memhub.example.internal.fullchain.crt
sed -e 's#/etc/nginx/pki/#/tmp/memhub-nginx-verify/pki/#g' \
    -e 's#/var/log/nginx/#/tmp/memhub-nginx-verify/log/#g' \
    docs/qa/teambition/nginx-memhub.conf > /tmp/memhub-nginx-verify/site.conf
printf 'pid /tmp/memhub-nginx-verify/nginx.pid;\nevents {}\nhttp { include /tmp/memhub-nginx-verify/site.conf; }\n' \
  > /tmp/memhub-nginx-verify/nginx.conf
nginx -t -c /tmp/memhub-nginx-verify/nginx.conf -p /tmp/memhub-nginx-verify
```

| 项目 | 结果 |
| --- | --- |
| `nginx -t` 语法与证书加载 | PASS，输出 `syntax is ok` 与 `test is successful` |
| 真实 443 监听、企业 CA 信任链、TB 回跳 | NOT_RUN，需部署环境与真实 TB 客户端 |
| 日志脱敏实测（真实流量） | NOT_RUN，上线清单第 4、5 项覆盖 |
