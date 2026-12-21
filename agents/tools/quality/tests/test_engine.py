"""Protocol, evidence and actual isolated production-stage integration tests."""
from contextlib import contextmanager
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from quality.engine import ROOT, evaluate, generate, judge_case
from quality.providers import Profile, Unavailable, chat, load_profile, redact, strict_json


def completion(content="完成", model="fixture-generator", tool_calls=None):
    message = {"role": "assistant", "content": content}
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {"id": "fixture", "object": "chat.completion", "created": 1, "model": model,
            "choices": [{"index": 0, "message": message,
                         "finish_reason": "tool_calls" if tool_calls else "stop"}],
            "usage": {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18}}


@contextmanager
def endpoint(responder):
    requests = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append({"body": body, "path": self.path, "auth": self.headers.get("Authorization")})
            code, response = responder(body, len(requests))
            raw = (json.dumps(response, ensure_ascii=False).encode()
                   if not isinstance(response, bytes) else response)
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            if code == 302:
                self.send_header("Location", "/untrusted")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield Profile("mock", "custom", f"http://127.0.0.1:{server.server_port}/v1",
                      "fixture-generator", "synthetic-test-key", "test-v1", 5, 1024), requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def case(stage="text", dimensions=None):
    return {"id": "test", "stage": stage, "input": {"prompt": "仅本地测试资料"},
            "dimensions": dimensions or ["generation"], "sources": [{"id": "source-1", "excerpt": "仅本地验收通过；发布状态未知。"}],
            "expectation": {"required": ["保留未知"], "forbidden": ["已发布"], "source_ids": ["source-1"]}}


class ProviderTests(unittest.TestCase):
    def test_protocol_and_key_exclusion(self):
        with endpoint(lambda b, n: (200, completion())) as (profile, requests):
            result = chat(profile, "sys", {"prompt": "问题"})
            self.assertEqual(result["text"], "完成")
            self.assertEqual(requests[0]["path"], "/v1/chat/completions")
            self.assertEqual(requests[0]["auth"], "Bearer " + profile.key)
            self.assertEqual(requests[0]["body"]["stream"], False)
            self.assertNotIn(profile.key, json.dumps(profile.public()))

    def test_nested_escaped_credential_redaction(self):
        profile = Profile("p", "custom", "https://example.invalid/v1", "m", 'key"\\秘密', "v1")
        data = {profile.key: ["reflected " + profile.key]}
        self.assertEqual(redact(data, [profile]), {"[REDACTED]": ["reflected [REDACTED]"]})

    def test_reflected_key_redacted_in_success(self):
        with endpoint(lambda b, n: (200, completion("synthetic-test-key"))) as (profile, _):
            self.assertEqual(chat(profile, "s", {})["text"], "[REDACTED]")

    def test_error_body_not_exposed_or_retried(self):
        for code in (401, 429, 500, 302):
            with self.subTest(code=code), endpoint(lambda b, n: (code, {"error": "synthetic-test-key"})) as (profile, req):
                with self.assertRaises(RuntimeError) as raised:
                    chat(profile, "s", {})
                self.assertNotIn(profile.key, str(raised.exception))
                self.assertEqual(len(req), 1)

    def test_truncation_rejected(self):
        value = completion()
        value["choices"][0]["finish_reason"] = "length"
        with endpoint(lambda b, n: (200, value)) as (profile, _):
            with self.assertRaises(ValueError):
                chat(profile, "s", {})

    def test_duplicate_json_and_nonfinite_rejected(self):
        for text in ('{"a":1,"a":2}', '{"a":NaN}'):
            with self.assertRaises(ValueError):
                strict_json(text)

    def test_profiles_require_explicit_environment(self):
        with tempfile.TemporaryDirectory() as path:
            config = Path(path) / "profiles.json"
            config.write_text(json.dumps({"profiles": {"p": {"base_url_env": "EVAL_TEST_URL", "model_env": "EVAL_TEST_MODEL", "api_key_env": "EVAL_TEST_KEY"}}}))
            with patch.dict(os.environ, {}, clear=True), self.assertRaises(Unavailable):
                load_profile(config, "p")
            with patch.dict(os.environ, {"EVAL_TEST_URL": "https://example.invalid/v1", "EVAL_TEST_MODEL": "fixture", "EVAL_TEST_KEY": "secret"}, clear=True):
                self.assertEqual(load_profile(config, "p").model, "fixture")
                for url in ("http://example.invalid/v1", "https://u:secret@example.invalid", "https://example.invalid/?key=secret"):
                    os.environ["EVAL_TEST_URL"] = url
                    with self.assertRaises(ValueError):
                        load_profile(config, "p")


class EvaluationTests(unittest.TestCase):
    def judge_response(self, verdict="PASS", quote="发布状态未知", dimension="generation"):
        return completion(json.dumps({"assessments": [{"dimension": dimension, "verdict": verdict,
                  "reason": "结论保留了未知状态", "evidence": [{"source_id": "source-1", "quote": quote}]}]}, ensure_ascii=False), model="independent-judge")

    def test_evidence_quote_validation(self):
        for quote, expected in (("发布状态未知", "PASS"), ("已发布", "NEEDS_REVIEW"), ("", "NEEDS_REVIEW")):
            with self.subTest(quote=quote), endpoint(lambda b, n: (200, self.judge_response(quote=quote))) as (profile, requests):
                rows, provenance = judge_case(case(), "发布状态未知", profile, ["generation"])
                self.assertEqual(rows[0]["verdict"], expected)
                self.assertIn("request_sha256", provenance)
                payload = json.loads(requests[0]["body"]["messages"][1]["content"])
                self.assertIn("expectation", payload)

    def test_judge_incomplete_dimensions_error(self):
        with endpoint(lambda b, n: (200, self.judge_response())) as (profile, _):
            with self.assertRaises(ValueError):
                judge_case(case(), "输出", profile, ["generation", "evidence"])

    def test_no_self_scoring_even_different_endpoints(self):
        profile = Profile("p", "custom", "https://a.invalid", "same", "key", "v1")
        with self.assertRaises(ValueError):
            evaluate({"cases": []}, "live", profile, replace(profile, base_url="https://b.invalid", model="SAME"))

    def test_blind_generator_never_receives_answers(self):
        c = case("qa", ["qa"])
        c["blind"] = {"question": "问题", "context": "资料"}
        c["replay"] = {"output": "秘密参考答案"}
        with endpoint(lambda b, n: (200, completion())) as (profile, req):
            generate(c, profile)
            sent = json.loads(req[0]["body"]["messages"][1]["content"])
            self.assertEqual(sent, c["blind"])
            self.assertNotIn("expectation", str(sent))
            self.assertNotIn("秘密参考答案", str(sent))

    def test_missing_generator_and_judge_are_not_run(self):
        results, rows, _ = evaluate({"cases": [case()]}, "live")
        self.assertEqual((results[0]["status"], rows[0]["verdict"]), ("not_run", "NOT_RUN"))
        with endpoint(lambda b, n: (200, completion())) as (profile, _):
            results, rows, _ = evaluate({"cases": [case()]}, "live", profile)
            self.assertEqual((results[0]["status"], rows[0]["verdict"]), ("ok", "NOT_RUN"))

    def test_judge_errors_preserve_generation(self):
        def respond(body, n):
            return (200, completion() if body["model"] == "fixture-generator" else completion("invalid judge"))
        with endpoint(respond) as (profile, _):
            results, rows, _ = evaluate({"cases": [case()]}, "live", profile, replace(profile, model="independent-judge"))
            self.assertEqual(results[0]["status"], "ok")
            self.assertEqual(rows[0]["verdict"], "ERROR")

    def test_live_independent_judge_complete_flow(self):
        def respond(body, n):
            return 200, (completion("发布状态未知") if body["model"] == "fixture-generator"
                         else self.judge_response())
        with endpoint(respond) as (profile, requests):
            results, rows, interrupted = evaluate({"cases": [case()]}, "live", profile,
                                                  replace(profile, model="independent-judge"))
            self.assertFalse(interrupted)
            self.assertEqual(rows[0]["verdict"], "PASS")
            self.assertEqual(rows[0]["method"], "model_review")
            self.assertEqual(results[0]["judge_provenance"]["response_model"], "independent-judge")
            generator_input = json.loads(requests[0]["body"]["messages"][1]["content"])
            judge_input = json.loads(requests[1]["body"]["messages"][1]["content"])
            self.assertEqual(generator_input, case()["input"])
            self.assertNotIn("expectation", generator_input)
            self.assertIn("expectation", judge_input)

    def test_live_trace_and_retrieval_cannot_be_text_faked(self):
        with endpoint(lambda b, n: (200, completion())) as (profile, req):
            for stage in ("retrieval", "trace"):
                self.assertEqual(generate(case(stage), profile)["status"], "not_run")
            self.assertEqual(req, [])

    def test_interrupt_marks_remaining_not_run(self):
        with patch("quality.engine.generate", side_effect=KeyboardInterrupt):
            profile = Profile("p", "custom", "https://example.invalid", "m", "key", "v1")
            results, rows, interrupted = evaluate({"cases": [case(), {**case(), "id": "next"}]}, "live", profile)
            self.assertTrue(interrupted)
            self.assertEqual([r["status"] for r in results], ["not_run", "not_run"])

    def test_child_timeout_cleanup_and_environment_isolation(self):
        captured = {}
        def timeout(*args, **kwargs):
            request = json.loads(kwargs["input"])
            captured["directory"] = Path(request["scratchParent"])
            (captured["directory"] / "partial-result").write_text("unpublished")
            self.assertNotIn("HOST_TEST_SECRET", kwargs["env"])
            self.assertNotIn("NODE_OPTIONS", kwargs["env"])
            self.assertTrue(Path(kwargs["env"]["LOG_PATH"]).is_relative_to(captured["directory"]))
            raise subprocess.TimeoutExpired(args[0], 1)
        profile = Profile("p", "custom", "https://example.invalid", "m", "key", "v1")
        with patch.dict(os.environ, {"HOST_TEST_SECRET": "host-only", "NODE_OPTIONS": "--trace-warnings", "LOG_PATH": "/host-log-must-not-be-used"}), patch("quality.engine.subprocess.run", side_effect=timeout):
            with self.assertRaisesRegex(RuntimeError, "超时"):
                generate(case("l3"), profile)
        self.assertFalse(captured["directory"].exists())


@unittest.skipUnless((ROOT / "MemoryCore/node_modules/tsx").exists(), "MemoryCore Node/tsx dependencies unavailable")
class ActualBridgeTests(unittest.TestCase):
    def test_actual_l1_l2_l3_and_cleanup(self):
        scene = "-----META-START-----\ncreated: 2026-01-01\nupdated: 2026-01-01\nsummary: 测试\nheat: 1\n-----META-END-----\n\n仅本地测试通过，发布未知。"
        inputs = {
            "l1": {"messages": [{"id": "m1", "role": "user", "content": "仅本地测试通过，发布状态仍然未知。", "timestamp": 1767225600000}]},
            "l2": {"memories": [{"id": "m1", "content": "仅本地测试通过，发布状态仍然未知。", "created_at": "2026-01-01T00:00:00Z"}]},
            "l3": {"scenes": [{"filename": "evidence.md", "content": scene}]},
        }
        for stage in inputs:
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as isolated_tmp, tempfile.TemporaryDirectory() as host_log:
                def respond(body, n):
                    if stage == "l1":
                        return 200, completion(json.dumps([{"scene_name": "测试", "message_ids": ["m1"], "memories": [{"content": "仅本地测试通过，发布未知。", "type": "episodic", "priority": 50, "source_message_ids": ["m1"]}]}], ensure_ascii=False))
                    if n == 1:
                        return 200, completion(None, tool_calls=[{"id": "write-1", "type": "function", "function": {"name": "write", "arguments": json.dumps({"path": "test.md" if stage == "l2" else "persona.md", "content": scene if stage == "l2" else "# 本地画像\n仅本地测试通过，发布未知。"}, ensure_ascii=False)}}])
                    return 200, completion("完成")
                with endpoint(respond) as (profile, req), patch.dict(os.environ, {"TMPDIR": isolated_tmp, "LOG_PATH": host_log}):
                    result = generate({**case(stage), "input": inputs[stage]}, profile)
                    self.assertEqual(result["status"], "ok", result)
                    self.assertEqual(result["provenance"]["adapter"], "actual-" + stage)
                    self.assertTrue(result["provenance"]["prompt_calls"])
                    self.assertTrue(result["provenance"]["usage"])
                    self.assertEqual(req[0]["body"]["model"], profile.model)
                    self.assertNotIn(profile.key, json.dumps(result))
                    if stage == "l1":
                        self.assertGreater(result["output"]["stored_count"], 0)
                        self.assertNotIn("tools", req[0]["body"])
                    elif stage == "l2":
                        self.assertIn("test.md", result["output"]["files"])
                    else:
                        self.assertIn("发布未知", result["output"])
                self.assertEqual(list(Path(isolated_tmp).iterdir()), [])
                self.assertEqual(list(Path(host_log).iterdir()), [])

    def test_actual_l3_no_file_write_is_error(self):
        with endpoint(lambda b, n: (200, completion("声称已完成"))) as (profile, _):
            result = generate({**case("l3"), "input": {"scenes": [{"filename": "s.md", "content": "测试资料"}]}}, profile)
            self.assertEqual(result["status"], "error")


if __name__ == "__main__":
    unittest.main()
