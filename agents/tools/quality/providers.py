"""Explicit evaluation profiles. Never reads Codex or production configuration."""
import hashlib
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path

LIMIT = 2 * 1024 * 1024


class Unavailable(ValueError):
    pass


def strict_json(text):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError("JSON 包含重复字段")
            result[key] = value
        return result
    def invalid(_):
        raise ValueError("JSON 包含非有限数值")
    return json.loads(text, object_pairs_hook=pairs, parse_constant=invalid)


@dataclass(frozen=True)
class Profile:
    name: str
    provider: str
    base_url: str
    model: str
    key: str
    version: str
    timeout: int = 90
    max_tokens: int = 4096

    def public(self):
        # Credentials and URL userinfo/query/fragment are never serialized.
        return redact({"name": self.name, "provider": self.provider, "model": self.model,
                "endpoint": self.base_url, "version": self.version,
                "protocol": "openai-chat", "timeout_seconds": self.timeout,
                "max_tokens": self.max_tokens}, [self])

    def identity(self):
        return self.base_url.rstrip("/").lower(), self.model.lower()


def load_profile(config_path, name):
    if not config_path or not Path(config_path).is_file():
        raise Unavailable("评测配置文件缺失；使用 --profiles 指定配置")
    config = strict_json(Path(config_path).read_text(encoding="utf-8"))
    if not isinstance(config, dict) or not isinstance(config.get("profiles"), dict):
        raise ValueError("评测配置必须包含 profiles 对象")
    row = config.get("profiles", {}).get(name)
    if not isinstance(row, dict):
        raise Unavailable("指定的评测配置不存在")
    values = {}
    for field in ("base_url", "model", "api_key"):
        env_name = row.get(field + "_env")
        if not isinstance(env_name, str) or not env_name:
            raise ValueError("评测配置必须通过 *_env 指定地址、模型和密钥")
        value = os.environ.get(env_name, "").strip()
        if not value:
            raise Unavailable("缺少评测环境变量：" + env_name)
        values[field] = value
    url = urllib.parse.urlsplit(values["base_url"])
    if url.scheme not in ("https", "http") or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError("评测地址必须为无用户信息、查询参数或片段的 HTTP(S) 地址")
    if url.scheme == "http" and url.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("非本机评测地址必须使用 HTTPS")
    timeout, max_tokens = row.get("timeout_seconds", 90), row.get("max_tokens", 4096)
    if type(timeout) is not int or not 1 <= timeout <= 300 or type(max_tokens) is not int or not 1 <= max_tokens <= 32768:
        raise ValueError("评测超时或输出预算无效")
    version = str(row.get("version", "evaluation-v1"))
    return Profile(name, str(row.get("provider", "custom")), values["base_url"].rstrip("/"),
                   values["model"], values["api_key"], version, timeout, max_tokens)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def redact(value, profiles=()):
    """Redact known keys even if an upstream reflects one in a normal answer."""
    keys = [p.key for p in profiles if p and p.key]
    def clean(item):
        if isinstance(item, str):
            for key in keys:
                item = item.replace(key, "[REDACTED]")
            return item
        if isinstance(item, dict):
            return {clean(k): clean(v) for k, v in item.items()}
        if isinstance(item, list):
            return [clean(v) for v in item]
        return item
    return clean(value)


def chat(profile, system, payload):
    body = {"model": profile.model, "messages": [
        {"role": "system", "content": system},
        {"role": "user", "content": json.dumps(payload, ensure_ascii=False)}],
        "temperature": 0, "max_tokens": profile.max_tokens, "stream": False}
    req = urllib.request.Request(profile.base_url + "/chat/completions",
                                 data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer " + profile.key})
    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(req, timeout=profile.timeout) as response:
            raw = response.read(LIMIT + 1)
        if len(raw) > LIMIT:
            raise ValueError("模型响应超过评测体积限制")
        response = strict_json(raw)
        content = response["choices"][0]["message"]["content"]
        if not isinstance(content, str) or not content.strip():
            raise ValueError("模型未返回文本")
        if response["choices"][0].get("finish_reason") == "length":
            raise ValueError("模型输出被截断，不能评分为通过")
        return redact({"text": content, "usage": response.get("usage", {}),
                       "response_model": response.get("model", "unknown"),
                       "request_sha256": hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()}, [profile])
    except urllib.error.HTTPError as exc:
        # Never expose provider error bodies, which may reflect credentials.
        status = exc.code
        exc.close()
        raise RuntimeError("模型 HTTP 调用失败：" + str(status)) from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise RuntimeError("模型连接失败或超时") from None
    except (KeyError, IndexError, TypeError, json.JSONDecodeError):
        raise RuntimeError("模型响应不符合兼容协议") from None
