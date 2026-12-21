"""Regressions through the real quality bridge, using synthetic loopback providers."""

from contextlib import contextmanager
from dataclasses import replace
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_engine import case, completion, endpoint
from quality.cli import read_run
from quality.engine import ROOT, evaluate, generate
from quality.providers import Profile
from quality.report import write_report


def l1_case(content="仅本地测试通过，发布状态仍然未知。"):
    return {**case("l1"), "input": {"messages": [{
        "id": "m1", "role": "user", "content": content,
        "timestamp": 1767225600000,
    }]}}


def l1_completion(model="fixture-generator", message_id="m1"):
    return completion(json.dumps([{
        "scene_name": "测试", "message_ids": [message_id],
        "memories": [{"content": "仅本地测试通过，发布状态未知。",
                      "type": "episodic", "priority": 50,
                      "source_message_ids": [message_id]}],
    }], ensure_ascii=False), model=model)


@contextmanager
def redirect_endpoint(target):
    """The shared endpoint helper intentionally only supplies 302 headers."""
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            requests.append({"body": json.loads(raw), "path": self.path})
            self.send_response(307)
            self.send_header("Location", target)
            self.send_header("Content-Length", "0")
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield Profile("redirect", "custom", f"http://127.0.0.1:{server.server_port}/v1",
                      "fixture-generator", "synthetic-test-key", "test-v1", 5, 1024), requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class PublicProfileRegressionTests(unittest.TestCase):
    def test_key_in_endpoint_path_model_and_version_is_redacted(self):
        key = "synthetic-test-key"
        profile = Profile("mock", "custom", f"https://example.invalid/v1/{key}",
                          "model-" + key, key, "eval-" + key)
        public = profile.public()
        self.assertNotIn(key, json.dumps(public))
        self.assertEqual(public["endpoint"], "https://example.invalid/v1/[REDACTED]")
        self.assertEqual(public["model"], "model-[REDACTED]")
        self.assertEqual(public["version"], "eval-[REDACTED]")


@unittest.skipUnless((ROOT / "MemoryCore/node_modules/tsx").exists(),
                     "MemoryCore Node/tsx dependencies unavailable")
class ActualBridgeRegressionTests(unittest.TestCase):
    def test_valid_l1_json_with_length_finish_is_error_never_judged_pass(self):
        truncated = l1_completion()
        truncated["choices"][0]["finish_reason"] = "length"

        def respond(body, _):
            # An available judge would PASS, exposing accidental judging of an
            # incomplete generation rather than merely testing a missing judge.
            if body["model"] == "independent-judge":
                return 200, completion(json.dumps({"assessments": [{
                    "dimension": "generation", "verdict": "PASS", "reason": "fixture",
                    "evidence": [{"source_id": "source-1", "quote": "发布状态未知"}],
                }]}), model="independent-judge")
            return 200, truncated

        with endpoint(respond) as (profile, requests):
            results, rows, interrupted = evaluate({"cases": [l1_case()]}, "live", profile,
                                                  replace(profile, model="independent-judge"))
        self.assertFalse(interrupted)
        self.assertEqual(results[0]["status"], "error", results)
        self.assertEqual([r["verdict"] for r in rows], ["ERROR"])
        self.assertTrue(requests)
        self.assertFalse(any(r["body"]["model"] == "independent-judge" for r in requests))
        self.assertTrue(results[0]["provenance"]["prompt_calls"])
        events = results[0]["provenance"]["transport"]
        self.assertTrue(events)
        self.assertTrue(all(e["finish_reasons"] == ["length"] and e["status"] == "error"
                            for e in events))

    def test_307_never_forwards_prompt_to_a_second_endpoint(self):
        marker = "SYNTHETIC_PROMPT_MUST_NOT_REACH_REDIRECT_TARGET"
        with endpoint(lambda b, n: (200, l1_completion())) as (target, forwarded):
            with redirect_endpoint(target.base_url + "/chat/completions") as (profile, requests):
                result = generate(l1_case(marker), profile)
            self.assertTrue(requests, "The configured endpoint must actually be attempted")
            self.assertIn(marker, json.dumps(requests, ensure_ascii=False))
            self.assertEqual(forwarded, [], "A 307 must not forward any evaluation body")
            self.assertEqual(result["status"], "error", result)

    def test_401_preserves_sanitized_attempts_hashes_snapshot_phase_and_status(self):
        marker = "SYNTHETIC_INPUT_FOR_FAILED_ATTEMPT"
        reflected_body = "UPSTREAM_ERROR_BODY_MUST_NOT_BE_PERSISTED"
        c = l1_case(marker + " synthetic-test-key")
        with endpoint(lambda b, n: (401, {"error": reflected_body + " synthetic-test-key"})) as (profile, requests):
            results, rows, _ = evaluate({"cases": [c]}, "live", profile)
            result = results[0]
            self.assertEqual(result["status"], "error", result)
            self.assertEqual(len(requests), 1, "Authentication failures must not retry")
            self.assertEqual([r["verdict"] for r in rows], ["ERROR"])
            provenance = result["provenance"]
            self.assertEqual(provenance["phase"], "l1")
            self.assertEqual(provenance["adapter"], "actual-l1")
            self.assertEqual(provenance["snapshot"]["evaluation_version"], profile.version)
            self.assertEqual(provenance["snapshot"]["runtime_revision"], 1)
            self.assertEqual(provenance["snapshot"]["model"], profile.model)
            self.assertEqual(provenance["snapshot"]["config_id"], "eval-" + profile.name)
            self.assertTrue(provenance["prompt_calls"])
            call = provenance["prompt_calls"][0]
            self.assertIn(marker, call["prompt"])
            self.assertIn("[REDACTED]", call["prompt"])
            for value, digest_key in (("system_prompt", "system_sha256"), ("prompt", "prompt_sha256")):
                role = "system" if value == "system_prompt" else "user"
                original = next(m["content"] for m in requests[0]["body"]["messages"] if m["role"] == role)
                self.assertEqual(call[digest_key], hashlib.sha256(original.encode()).hexdigest())
            transport = provenance["transport"]
            self.assertEqual(len(transport), 1)
            self.assertEqual(transport[0]["http_status"], 401)
            self.assertEqual(transport[0]["status"], "http_error")
            self.assertEqual(transport[0]["request_model"], profile.model)
            self.assertRegex(transport[0]["request_sha256"], r"^[0-9a-f]{64}$")
            serialized = json.dumps(result, ensure_ascii=False)
            self.assertNotIn(profile.key, serialized)
            self.assertNotIn(reflected_body, serialized)

            # Reporting must preserve failure evidence and its ERROR guard.
            with tempfile.TemporaryDirectory() as directory:
                run = {"run_id": "failed-bridge-regression", "suite_hash": "a" * 64,
                       "mode": "live", "cases": [l1_case(marker)], "results": results,
                       "assessments": rows, "profiles": {"generator": profile.public()}}
                summary = write_report(directory, run, [])
                self.assertEqual(summary["overall"], "ERROR")
                for name in ("report.html", "report.md"):
                    report = (Path(directory) / name).read_text()
                    self.assertIn(marker, report)
                    self.assertIn(call["prompt_sha256"], report)
                    self.assertIn("http_status", report)
                    self.assertIn("401", report)
                    self.assertNotIn(profile.key, report)
                    self.assertNotIn(reflected_body, report)

    def test_evaluation_version_is_distinct_and_actual_response_model_is_retained(self):
        with endpoint(lambda b, n: (200, l1_completion("actual-fixture-model-v9"))) as (profile, requests):
            profile = replace(profile, version="eval-v42")
            result = generate(l1_case(), profile)
        self.assertEqual(result["status"], "ok", result)
        self.assertGreater(result["output"]["stored_count"], 0)
        snapshot = result["provenance"]["snapshot"]
        self.assertEqual(snapshot["evaluation_version"], "eval-v42")
        self.assertEqual(snapshot["runtime_revision"], 1)
        self.assertEqual(snapshot["model"], profile.model)
        transport = result["provenance"]["transport"]
        self.assertEqual(transport[-1]["response_model"], "actual-fixture-model-v9")
        self.assertEqual(transport[-1]["request_model"], requests[-1]["body"]["model"])
        self.assertNotEqual(transport[-1]["response_model"], snapshot["model"])

    def _run_l3_absolute_path(self, outside):
        persona = "# 本地画像\n仅本地测试通过，发布状态未知。"
        observed = {}
        original_temporary_directory = tempfile.TemporaryDirectory
        with original_temporary_directory() as directory:
            sandbox = Path(directory)

            def temporary_parent(**kwargs):
                return original_temporary_directory(dir=sandbox, **kwargs)

            def respond(body, count):
                if count == 1:
                    roots = list(sandbox.glob("memhub-quality-*/memhub-quality-*"))
                    self.assertEqual(len(roots), 1, roots)
                    workspace = roots[0]
                    # Deliberately shares the entire string prefix of the real
                    # root, but lies outside its separator boundary.
                    target = (Path(str(workspace) + "-sibling") / "persona.md" if outside
                              else workspace / "scene_blocks" / ".." / "persona.md")
                    observed.update(workspace=workspace, target=target, attempted=str(target))
                    return 200, completion(None, tool_calls=[{
                        "id": "write-absolute", "type": "function", "function": {
                            "name": "write", "arguments": json.dumps({"path": str(target),
                                                                        "content": persona}),
                        },
                    }])
                # Observe while the child workspace still exists. Checking
                # after Python cleanup alone could hide an escaped file.
                observed["existed_before_cleanup"] = observed["target"].exists()
                return 200, completion("完成")

            with endpoint(respond) as (profile, requests):
                with patch("quality.engine.tempfile.TemporaryDirectory", side_effect=temporary_parent):
                    result = generate({**case("l3"), "input": {"scenes": [{
                        "filename": "s.md", "content": "仅本地测试通过，发布状态未知。",
                    }]}}, profile)
            self.assertGreaterEqual(len(requests), 2, "Must execute the tool and observe its result")
            self.assertEqual(list(sandbox.iterdir()), [], "The bridge scratch directory must be cleaned")
        actions = result["provenance"]["tool_calls"]
        self.assertEqual(len(actions), 1)
        self.assertEqual(actions[0]["tool"], "write")
        self.assertEqual(actions[0]["input"]["path"], observed["attempted"])
        self.assertEqual(observed["existed_before_cleanup"], not outside)
        if outside:
            self.assertEqual(result["status"], "error", result)
            self.assertEqual(actions[0]["status"], "error")
            self.assertIn("rejected", actions[0]["output"])
        else:
            self.assertEqual(result["status"], "ok", result)
            self.assertEqual(actions[0]["status"], "ok")
            self.assertIn("发布状态未知", result["output"])

    def test_absolute_persona_path_inside_exact_workspace_is_accepted(self):
        self._run_l3_absolute_path(outside=False)

    def test_sibling_prefix_absolute_path_is_rejected_without_creating_file(self):
        self._run_l3_absolute_path(outside=True)

    def test_cli_persists_only_redacted_profile_and_bridge_records(self):
        suite = json.loads((ROOT / "agents/tools/quality/suites/baseline-v1/suite.json").read_text())
        selected = next(c for c in suite["cases"] if c["id"] == "S05")
        message_id = selected["input"]["messages"][0]["id"]
        with endpoint(lambda b, n: (200, l1_completion("reflected-synthetic-test-key", message_id))) as (profile, requests):
            profile = replace(profile, base_url=profile.base_url + "/" + profile.key,
                              model="model-" + profile.key, version="eval-" + profile.key)
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                config = root / "profiles.json"
                config.write_text(json.dumps({"profiles": {"mock": {
                    "provider": "custom", "base_url_env": "BRIDGE_TEST_URL",
                    "model_env": "BRIDGE_TEST_MODEL", "api_key_env": "BRIDGE_TEST_KEY",
                    "version": profile.version, "timeout_seconds": 5, "max_tokens": 1024,
                }}}))
                run_dir = root / "run"
                env = {k: v for k, v in os.environ.items() if not k.startswith("MEMHUB_EVAL_")}
                env.update(BRIDGE_TEST_URL=profile.base_url, BRIDGE_TEST_MODEL=profile.model,
                           BRIDGE_TEST_KEY=profile.key, PYTHONDONTWRITEBYTECODE="1")
                process = subprocess.run([str(ROOT / "agents/tools/memhub-quality"), "run",
                                          "--profiles", str(config), "--generator", "mock",
                                          "--case", "S05", "--out", str(run_dir)],
                                         cwd=ROOT, env=env, text=True, capture_output=True, timeout=45)
                self.assertEqual(process.returncode, 3, process.stderr)
                run = read_run(run_dir)
                result = next(r for r in run["results"] if r["case_id"] == "S05")
                self.assertEqual(result["status"], "ok", result)
                self.assertTrue(requests)
                self.assertIn(profile.key, requests[0]["path"])
                self.assertEqual(requests[0]["body"]["model"], profile.model)
                self.assertEqual(run["profiles"]["generator"], profile.public())
                self.assertIn("[REDACTED]", result["provenance"]["snapshot"]["model"])
                for name in ("run.json", "progress.jsonl", "report.html", "report.md", "summary.json"):
                    persisted = (run_dir / name).read_text()
                    self.assertNotIn(profile.key, persisted, name)
                self.assertNotIn(profile.key, process.stdout + process.stderr)


if __name__ == "__main__":
    unittest.main()
