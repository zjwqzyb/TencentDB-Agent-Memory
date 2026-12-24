"""Server entry points and Docker argument isolation without live services."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


class ServerSmokeTests(unittest.TestCase):
    def test_stdio_manifest_and_uninitialized_context(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = json.loads((ROOT / "examples/project.server.json").read_text())
            (root / "example-project.json").write_text(json.dumps(config))
            requests = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "get_project_agent",
                        "arguments": {"session_id": "test-session"},
                    },
                },
            ]
            env = {
                **os.environ,
                "TENCENT_MEMORY_CONFIG_DIR": str(root),
                "TENCENT_MEMORY_STATE_DIR": str(root),
            }
            result = subprocess.run(
                [sys.executable, str(ROOT / "server/server.py"), "example-project"],
                input="\n".join(json.dumps(r) for r in requests) + "\n",
                text=True,
                capture_output=True,
                env=env,
                check=True,
            )
            replies = [json.loads(line) for line in result.stdout.splitlines()]
            self.assertEqual(replies[0]["result"]["serverInfo"]["version"], "3.4.0")
            tools = replies[1]["result"]["tools"]
            self.assertEqual(len(tools), 16)
            session_tool = next(t for t in tools if t["name"] == "project_session")
            self.assertEqual(
                session_tool["inputSchema"]["properties"]["defer_task"]["type"],
                "boolean",
            )
            teambition = session_tool["inputSchema"]["properties"]["teambition"]
            self.assertEqual(teambition["type"], "object")
            self.assertFalse(teambition["additionalProperties"])
            self.assertEqual(
                set(teambition["properties"]),
                {"project_id", "external_id", "updated", "page_token", "page_size"},
            )
            self.assertNotIn("teambition", session_tool["inputSchema"]["required"])
            self.assertIn("read-only", session_tool["description"])
            task_tool = next(t for t in tools if t["name"] == "manage_project_task")
            props = task_tool["inputSchema"]["properties"]
            self.assertIn("untrusted_content", task_tool["description"])
            self.assertIn("execution.claimant", task_tool["description"])
            self.assertIn("external.executor_id", task_tool["description"])
            self.assertIn("start_date_assignment.state", task_tool["description"])
            self.assertIn("start_date_assignment.value", task_tool["description"])
            self.assertIn("acceptance.due_date_assignment", task_tool["description"])
            self.assertIn("top-level due_date_assignment", task_tool["description"])
            self.assertIn("report partial success accurately", task_tool["description"])
            self.assertIn("indeterminate requires retaining the original request_id", task_tool["description"])
            self.assertIn("external.due_date", task_tool["description"])
            self.assertEqual(
                props["operation"]["enum"],
                [
                    "list",
                    "get",
                    "prepare",
                    "create",
                    "update",
                    "comment",
                    "claim",
                    "release",
                    "complete",
                    "trace",
                    "dependency",
                ],
            )
            self.assertIn("expected_revision", props)
            self.assertEqual(props["teambition"]["type"], "object")
            self.assertFalse(props["teambition"]["additionalProperties"])
            self.assertEqual(
                set(props["teambition"]["properties"]),
                {"project_id", "external_id", "updated"},
            )
            self.assertIn("page_token", props)
            self.assertIn("page_size", props)
            self.assertIn("acceptance", props["issue"]["properties"])
            for tool in tools:
                self.assertIn("session_id", tool["inputSchema"]["required"])
            self.assertTrue(replies[2]["result"]["isError"])
            self.assertIn("not initialized", replies[2]["result"]["content"][0]["text"])
            self.assertEqual(result.stderr, "")

    def test_missing_project_and_traversal_fail_closed(self):
        for args in ([], ["../escape"]):
            result = subprocess.run(
                [sys.executable, str(ROOT / "server/server.py"), *args],
                text=True,
                capture_output=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")

    def test_container_receives_only_selected_config_and_state(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "config").mkdir()
            (root / "state/example-project").mkdir(parents=True)
            (root / "config/example-project.json").write_text("{}")
            docker = root / "docker"
            docker.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
            docker.chmod(0o700)
            env = {
                **os.environ,
                "PATH": str(root) + os.pathsep + os.environ["PATH"],
                "TENCENT_MEMORY_ROOT": str(root),
            }
            wrapper = ROOT / "server/tencent-memory-mcp-remote"
            result = subprocess.run(
                [str(wrapper), "example-project"],
                env=env,
                text=True,
                capture_output=True,
                check=True,
            )
            args = result.stdout.splitlines()
            self.assertIn(
                str(root / "config/example-project.json")
                + ":/config/example-project.json:ro",
                args,
            )
            self.assertIn(str(root / "state/example-project") + ":/state", args)
            self.assertIn("--read-only", args)
            self.assertIn("10001:10001", args)
            for invalid in ("../escape", "other", "-bad"):
                result = subprocess.run(
                    [str(wrapper), invalid], env=env, text=True, capture_output=True
                )
                self.assertNotEqual(result.returncode, 0)


class TaskChoicesPaginationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        server = ROOT / "server"
        stub = types.ModuleType("project_api")
        stub.C = {"team_id": "team", "agent_id": "agent", "user_id": "user"}
        stub.api = lambda *args: None
        previous = sys.modules.get("project_api")
        sys.modules["project_api"] = stub
        try:
            spec = importlib.util.spec_from_file_location(
                "runtime_choices_test", server / "project_runtime.py"
            )
            self.rt = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(self.rt)
        finally:
            if previous is None:
                sys.modules.pop("project_api", None)
            else:
                sys.modules["project_api"] = previous
        self.rt.DB = str(Path(self.temp.name) / "runtime.sqlite3")
        self.pages = []
        self.calls = []
        patcher = patch.object(self.rt, "api", self.api)
        patcher.start()
        self.addCleanup(patcher.stop)

    def api(self, path, body):
        if path == "teambition/status":
            return {"configured": False, "connected": False}
        if path == "meta/team/get":
            return {"status": "active"}
        if path == "meta/team-member/get":
            return {"status": "active"}
        if path == "meta/agent/list":
            return {"items": [], "total": 0}
        if path == "task/list-with-agents":
            self.calls.append(dict(body))
            if not self.pages:
                return {"items": [], "total": 0}
            return self.pages.pop(0)
        raise AssertionError(path)

    @staticmethod
    def task(index):
        return {"task_id": "task-%s" % index, "agents": []}

    def test_choices_reads_all_pages_without_duplicates(self):
        self.pages = [
            {"items": [self.task(i) for i in range(100)], "total": 250},
            {"items": [self.task(i) for i in range(100, 200)], "total": 250},
            {"items": [self.task(i) for i in range(200, 250)], "total": 250},
        ]

        result = self.rt.choices("choices-test")

        items = result["tasks"]["items"]
        self.assertEqual(result["tasks"]["total"], 250)
        self.assertEqual(len(items), 250)
        self.assertEqual(len({item["task_id"] for item in items}), 250)
        self.assertEqual([call["offset"] for call in self.calls], [0, 100, 200])
        self.assertTrue(all(call["limit"] == 100 for call in self.calls))

    def test_choices_rejects_repeated_page(self):
        page = [self.task(i) for i in range(100)]
        self.pages = [
            {"items": page, "total": 200},
            {"items": page, "total": 200},
        ]

        with self.assertRaisesRegex(ValueError, "repeated a page"):
            self.rt.choices("choices-test")

    def test_choices_rejects_incomplete_listing(self):
        self.pages = [
            {"items": [self.task(i) for i in range(100)], "total": 200},
            {"items": [], "total": 200},
        ]

        with self.assertRaisesRegex(ValueError, "Incomplete task listing"):
            self.rt.choices("choices-test")

    def test_choices_rejects_total_change(self):
        self.pages = [
            {"items": [self.task(i) for i in range(100)], "total": 200},
            {"items": [self.task(i) for i in range(100, 150)], "total": 150},
        ]

        with self.assertRaisesRegex(ValueError, "changed while reading"):
            self.rt.choices("choices-test")
