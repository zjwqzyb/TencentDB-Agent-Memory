"""A Teambition team routes every task command through Panel; no native fallback."""

import base64
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

from test_teambition_selection import (
    FakePanelError,
    TeambitionFakeMixin,
    internal_id,
)
from test_task_selection import rt

PROJECT = "proj-a"
LEGACY = "task-legacy0001"
TB_1 = internal_id(PROJECT, "tb-1")
SELECTION_UPDATED = "2026-12-17T09:01:00.000Z"
NATIVE_ROUTES = (
    "task/list-with-agents",
    "meta/task/get",
    "meta/task-agent/list",
    "meta/issue/list",
    "meta/issue/get",
)


class TeambitionTeamTests(TeambitionFakeMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        rt.C.pop("teambition_project_id", None)
        self.addCleanup(rt.C.pop, "teambition_project_id", None)
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": PROJECT,
        }
        self.routes = []
        # Historical Memhub identities and their Teambition (project, external) task.
        self.tb_legacy = {LEGACY: (PROJECT, "tb-1")}
        self.tb_resolve_error = None

    def api(self, path, body):
        self.routes.append(path)
        return super().api(path, body)

    def native_routes(self):
        return [path for path in self.routes if path in NATIVE_ROUTES]

    def issue_calls(self, operation):
        return [body for op, body in self.tb_operations if op == operation]

    # Fake Panel: POST teambition/resolve {team_id,task_id,agent_id} creates the
    # personal user + Agent link and returns the identity contract.
    def teambition(self, path, body):
        if path == "teambition/resolve":
            if self.tb_revoked:
                raise FakePanelError(403)
            if self.tb_resolve_error:
                raise FakePanelError(self.tb_resolve_error)
            if set(body) != {"team_id", "task_id", "agent_id"}:
                raise AssertionError(body)
            mapping = self.tb_legacy.get(body["task_id"])
            if mapping is None or body["team_id"] != "team":
                raise FakePanelError(404)
            project_id, external_id = mapping
            task_id = internal_id(project_id, external_id)
            task = self.find_task(project_id, external_id)
            self.tb_links[task_id] = {
                "team_id": body["team_id"],
                "agent_id": body["agent_id"],
                "project_id": project_id,
                "external_id": external_id,
                "updated": task["updated"] if task else SELECTION_UPDATED,
            }
            return {
                "task_id": task_id,
                "project_id": project_id,
                "external_id": external_id,
                "legacy_task_id": body["task_id"],
            }
        return super().teambition(path, body)

    def bind_legacy(self):
        self.select_stage()
        return self.call("select_agent_task", agent_id="agent", task_id=LEGACY)

    def bind_tb(self):
        self.select_stage()
        return self.bind()

    def bind_native_before_team_integration(self):
        """Simulate a binding that predates the team's Teambition configuration."""
        rt.C.pop("teambition_project_id", None)
        self.tb_status = {"configured": False, "connected": False}
        self.select_stage()
        self.call("select_agent_task", agent_id="agent", task_id=LEGACY)
        rt.C["teambition_project_id"] = PROJECT
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": PROJECT,
        }
        self.routes.clear()
        self.tb_calls.clear()

    # Configuration scope
    def test_choices_uses_the_panel_default_project_without_a_local_project_id(self):
        rt.C.pop("teambition_project_id", None)
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": PROJECT,
        }

        result = self.call("choices")

        self.assertEqual(result["task_source"], "teambition")
        self.assertEqual(result["teambition_project_id"], PROJECT)
        self.assertEqual(result["tasks"]["source"], "teambition")
        self.assertEqual([item["id"] for item in result["tasks"]["items"]], ["tb-1", "tb-2"])
        self.assertEqual(self.status_calls, [{"team_id": "team"}])
        self.assertEqual(self.tb_routes(), ["teambition/tasks"])
        self.assertEqual(self.native_routes(), [])

    def test_panel_default_project_is_scoped_by_team_and_local_override_must_match(self):
        self.assertEqual(rt.team_teambition_project("team"), PROJECT)
        self.tb_status_teams["other-team"] = {
            "configured": False,
            "connected": False,
        }
        self.assertIsNone(rt.team_teambition_project("other-team"))
        self.assertTrue(rt.teambition_team({"team_id": "team"}))
        self.assertFalse(rt.teambition_team({"team_id": "other-team"}))
        rt.C.pop("teambition_project_id", None)
        self.assertTrue(rt.teambition_team({"team_id": "team"}))
        self.assertEqual(rt.team_teambition_project("team"), PROJECT)

    def test_config_rejects_empty_project_id_and_strips_whitespace(self):
        server = pathlib.Path(rt.__file__).parent
        with tempfile.TemporaryDirectory() as folder:
            base = {
                "name": "p",
                "team_name": "t",
                "base_url": "http://127.0.0.1:1",
                "service_id": "s",
                "user_id": "u",
                "user_key": "k",
                "team_id": "team",
                "agent_id": "agent",
            }
            cases = [
                ({**base, "teambition_project_id": ""}, False),
                ({**base, "teambition_project_id": "   "}, False),
                ({**base, "teambition_project_id": 7}, False),
                ({**base, "teambition_project_id": " proj-a "}, True),
                (base, True),
            ]
            for index, (config, valid) in enumerate(cases):
                config_dir = pathlib.Path(folder) / str(index)
                config_dir.mkdir()
                (config_dir / "proj.json").write_text(json.dumps(config))
                env = {
                    **os.environ,
                    "TENCENT_MEMORY_PROJECT": "proj",
                    "TENCENT_MEMORY_CONFIG_DIR": str(config_dir),
                }
                probe = (
                    "import project_api as p; "
                    "print(repr(p.C.get('teambition_project_id')))"
                )
                done = subprocess.run(
                    [sys.executable, "-c", probe],
                    cwd=server,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                if valid:
                    self.assertEqual(done.returncode, 0, done.stderr)
                else:
                    self.assertNotEqual(done.returncode, 0)
                    self.assertIn("teambition_project_id", done.stderr)
            self.assertEqual(done.stdout.strip(), "None")

    # Session routing
    def test_choices_lists_the_default_project_without_the_native_list(self):
        result = self.call("choices")
        self.assertEqual(result["task_source"], "teambition")
        self.assertEqual(result["teambition_project_id"], PROJECT)
        self.assertFalse(result["teambition_entry"]["only_on_request"])
        self.assertEqual(result["teambition"]["tasks"]["project_id"], PROJECT)
        self.assertEqual(result["tasks"]["source"], "teambition")
        self.assertEqual([t["id"] for t in result["tasks"]["items"]], ["tb-1", "tb-2"])
        self.assertEqual(result["tasks"]["nextPageToken"], "2")
        self.assertEqual(self.tb_routes(), ["teambition/tasks"])
        self.assertEqual(
            self.tb_calls[0][1], {"team_id": "team", "project_id": PROJECT}
        )
        self.assertEqual(self.native_routes(), [])

    def test_choices_with_another_project_is_rejected_before_any_call(self):
        with self.assertRaisesRegex(ValueError, "TB_CROSS_PROJECT"):
            self.call("choices", teambition={"project_id": "proj-b"})
        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(self.native_routes(), [])

    def test_choices_authorization_failure_propagates_without_fallback(self):
        self.tb_revoked = True
        with self.assertRaisesRegex(ValueError, "access rejected"):
            self.call("choices")
        self.assertEqual(self.tb_routes(), ["teambition/tasks"])
        self.assertEqual(self.native_routes(), [])
        self.assertEqual(rt.state("tb-test")["state"], "asset_confirm")

    def test_defaults_require_a_teambition_selection_when_tasks_exist(self):
        with self.assertRaisesRegex(ValueError, "Task selection required"):
            rt.session(
                {
                    "session_id": "tb-test",
                    "operation": "initialize_defaults",
                    "confirmed": True,
                    "expected_generation": 1,
                }
            )
        self.assertEqual(rt.state("tb-test")["state"], "asset_confirm")
        self.assertEqual(self.tb_routes(), ["teambition/tasks"])
        self.assertEqual(
            self.tb_calls[0][1]["page_size"],
            1,
        )
        self.assertEqual(self.native_routes(), [])
        self.tb_revoked = True
        with self.assertRaisesRegex(ValueError, "access rejected"):
            rt.session(
                {
                    "session_id": "tb-test",
                    "operation": "initialize_defaults",
                    "confirmed": True,
                    "expected_generation": 1,
                }
            )
        self.assertEqual(rt.state("tb-test")["state"], "asset_confirm")

    def test_explicit_deferral_skips_the_teambition_listing(self):
        result = rt.session(
            {
                "session_id": "tb-test",
                "operation": "initialize_defaults",
                "confirmed": True,
                "defer_task": True,
                "expected_generation": 1,
            }
        )
        self.assertEqual(result["session"]["state"], "initialized")
        self.assertTrue(result["session"]["task_selection_deferred"])
        self.assertEqual(result["task_source"], "teambition")
        self.assertEqual(result["teambition_project_id"], PROJECT)
        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(self.native_routes(), [])

    def test_choices_paging_without_project_id_uses_the_default_project(self):
        first = self.call("choices", teambition={"page_size": 1})
        self.assertEqual(
            self.tb_calls[-1][1], {"team_id": "team", "project_id": PROJECT, "page_size": 1}
        )
        self.assertEqual(first["teambition"]["tasks"]["project_id"], PROJECT)
        self.assertEqual([t["id"] for t in first["tasks"]["items"]], ["tb-1"])
        second = self.call("choices", teambition={"page_size": 1, "page_token": "1"})
        self.assertEqual(
            self.tb_calls[-1][1],
            {"team_id": "team", "project_id": PROJECT, "page_size": 1, "page_token": "1"},
        )
        self.assertEqual([t["id"] for t in second["tasks"]["items"]], ["tb-2"])
        self.assertEqual(second["teambition"]["tasks"]["complete"], False)
        # An empty object still lists the authorized projects.
        self.call("choices", teambition={})
        self.assertEqual(self.tb_routes()[-1], "teambition/projects")
        self.assertEqual(self.native_routes(), [])

    # Historical task-* identities
    def test_legacy_id_binds_through_resolve_and_context(self):
        result = self.bind_legacy()
        self.assertEqual(result["task"]["task_id"], TB_1)
        self.assertEqual(result["task"]["source_type"], "external")
        self.assertEqual(result["task"]["external"]["legacy_task_id"], LEGACY)
        self.assertEqual(result["task_source"], "teambition")
        self.assertEqual(
            self.tb_routes(), ["teambition/resolve", "teambition/context"]
        )
        self.assertEqual(
            self.tb_calls[0][1],
            {"team_id": "team", "task_id": LEGACY, "agent_id": "agent"},
        )
        self.assertEqual(
            self.tb_calls[1][1],
            {"team_id": "team", "agent_id": "agent", "task_id": TB_1, "session_id": "tb-test"},
        )
        stored = rt.binding("tb-test")
        self.assertEqual(stored["task_id"], TB_1)
        self.assertEqual(stored["source_type"], "external")
        self.assertEqual(stored["external"]["legacy_task_id"], LEGACY)
        self.assertEqual(self.native_routes(), [])

    def test_reselecting_the_same_legacy_id_is_idempotent(self):
        first = self.bind_legacy()
        self.tb_calls.clear()
        again = self.call("select_agent_task", agent_id="agent", task_id=LEGACY)
        self.assertEqual(again["session"]["generation"], first["session"]["generation"])
        self.assertEqual(again["task"]["task_id"], TB_1)
        self.assertEqual(self.tb_routes(), ["teambition/resolve", "teambition/context"])

    def test_reselecting_a_different_legacy_id_is_rejected(self):
        self.bind_legacy()
        self.tb_legacy["task-legacy0002"] = (PROJECT, "tb-2")
        with self.assertRaisesRegex(ValueError, "already selected"):
            self.call("select_agent_task", agent_id="agent", task_id="task-legacy0002")
        self.assertEqual(rt.binding("tb-test")["task_id"], TB_1)
        self.assertNotIn("teambition/bind", self.tb_routes())

    def test_unknown_legacy_id_is_rejected_without_native_fallback(self):
        self.select_stage()
        with self.assertRaisesRegex(ValueError, "not mapped"):
            self.call("select_agent_task", agent_id="agent", task_id="task-unknown1")
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")
        self.assertEqual(self.native_routes(), [])
        self.assertEqual(self.tb_routes(), ["teambition/resolve"])
        with rt.db() as conn:
            self.assertEqual(
                conn.execute("SELECT count(*) FROM bindings").fetchone()[0], 0
            )

    def test_legacy_id_in_another_project_is_rejected(self):
        self.tb_legacy["task-other01"] = ("proj-b", "tb-b1")
        self.select_stage()
        with self.assertRaisesRegex(ValueError, "TB_CROSS_PROJECT"):
            self.call("select_agent_task", agent_id="agent", task_id="task-other01")
        self.assertEqual(self.tb_routes(), ["teambition/resolve"])
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")

    def test_resolve_authorization_loss_is_not_a_local_task(self):
        self.select_stage()
        self.tb_revoked = True
        with self.assertRaisesRegex(ValueError, "access rejected"):
            self.call("select_agent_task", agent_id="agent", task_id=LEGACY)
        self.assertEqual(self.tb_routes(), ["teambition/resolve"])
        self.assertEqual(self.native_routes(), [])

    # Raw Teambition task IDs: no web link and no listing item are needed
    def test_raw_teambition_id_binds_after_a_live_read_without_a_web_link(self):
        self.select_stage()
        result = self.call(
            "select_agent_task", agent_id="agent", teambition={"external_id": "tb-1"}
        )
        self.assertEqual(result["task"]["task_id"], TB_1)
        self.assertEqual(result["task"]["external"]["external_id"], "tb-1")
        self.assertEqual(result["task"]["external"]["project_id"], PROJECT)
        self.assertEqual(result["task_source"], "teambition")
        self.assertEqual(self.tb_routes(), ["teambition/task", "teambition/bind"])
        self.assertEqual(
            self.tb_calls[0][1],
            {"team_id": "team", "task_id": "tb-1", "project_id": PROJECT},
        )
        self.assertEqual(
            self.tb_calls[1][1],
            {
                "team_id": "team",
                "agent_id": "agent",
                "project_id": PROJECT,
                "external_id": "tb-1",
                "updated": SELECTION_UPDATED,
                "session_id": "tb-test",
            },
        )
        stored = rt.binding("tb-test")
        self.assertEqual(stored["task_id"], TB_1)
        self.assertEqual(stored["source_type"], "external")
        self.assertNotIn("legacy_task_id", stored["external"])
        self.assertEqual(self.native_routes(), [])

    def test_raw_teambition_id_as_task_id_binds_the_same_way(self):
        self.select_stage()
        result = self.call("select_agent_task", agent_id="agent", task_id="tb-2")
        self.assertEqual(result["task"]["task_id"], internal_id(PROJECT, "tb-2"))
        self.assertEqual(result["task"]["external"]["external_id"], "tb-2")
        self.assertEqual(self.tb_routes(), ["teambition/task", "teambition/bind"])
        self.assertEqual(self.tb_calls[0][1]["task_id"], "tb-2")
        self.assertEqual(self.tb_calls[1][1]["external_id"], "tb-2")
        self.assertEqual(self.native_routes(), [])

    def test_raw_teambition_id_with_updated_skips_the_live_read(self):
        self.select_stage()
        self.call(
            "select_agent_task",
            agent_id="agent",
            teambition={"external_id": "tb-1", "updated": SELECTION_UPDATED},
        )
        self.assertEqual(self.tb_routes(), ["teambition/bind"])

    def test_binding_a_raw_teambition_id_never_prepares_or_claims(self):
        self.select_stage()
        self.call("select_agent_task", agent_id="agent", task_id="tb-1")
        self.assertEqual(self.tb_work, {})
        self.assertEqual(self.tb_claims, {})
        self.assertEqual(self.issue_calls("prepare"), [])
        self.assertEqual(self.issue_calls("claim"), [])
        view = rt.run({"action": "task", "operation": "get", "session_id": "tb-test"})
        self.assertIsNone(view["work_item"])
        self.assertIsNone(view["claim"])

    def test_raw_teambition_id_in_another_project_is_rejected_before_bind(self):
        self.select_stage()
        with self.assertRaisesRegex(ValueError, "TB_TASK_PROJECT_MISMATCH"):
            self.call("select_agent_task", agent_id="agent", task_id="tb-b1")
        self.assertEqual(self.tb_routes(), ["teambition/task"])
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")
        self.assertEqual(self.native_routes(), [])

    def test_unknown_raw_teambition_id_is_rejected_without_bind_or_fallback(self):
        self.select_stage()
        with self.assertRaisesRegex(ValueError, "not found"):
            self.call(
                "select_agent_task", agent_id="agent", teambition={"external_id": "tb-404"}
            )
        self.assertEqual(self.tb_routes(), ["teambition/task"])
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")
        self.assertEqual(self.native_routes(), [])
        with rt.db() as conn:
            self.assertEqual(
                conn.execute("SELECT count(*) FROM bindings").fetchone()[0], 0
            )

    def test_raw_teambition_id_authorization_loss_is_not_a_local_task(self):
        self.select_stage()
        self.tb_revoked = True
        with self.assertRaisesRegex(ValueError, "access rejected"):
            self.call("select_agent_task", agent_id="agent", task_id="tb-1")
        self.assertEqual(self.tb_routes(), ["teambition/task"])
        self.assertEqual(self.native_routes(), [])

    def test_reselecting_the_bound_task_by_raw_id_is_idempotent(self):
        first = self.bind_tb()
        self.tb_calls.clear()
        again = self.call("select_agent_task", agent_id="agent", task_id="tb-1")
        self.assertEqual(again["session"]["generation"], first["session"]["generation"])
        self.assertEqual(again["task"]["task_id"], TB_1)
        again = self.call(
            "select_agent_task", agent_id="agent", teambition={"external_id": "tb-1"}
        )
        self.assertEqual(again["task"]["task_id"], TB_1)
        self.assertEqual(self.tb_routes(), ["teambition/context", "teambition/context"])

    def test_reselecting_a_different_raw_teambition_id_is_rejected(self):
        self.bind_tb()
        self.tb_calls.clear()
        with self.assertRaisesRegex(ValueError, "already selected"):
            self.call("select_agent_task", agent_id="agent", task_id="tb-2")
        self.assertNotIn("teambition/bind", self.tb_routes())
        self.assertEqual(rt.binding("tb-test")["task_id"], TB_1)

    def test_get_addresses_a_raw_teambition_id_by_external_id_only(self):
        self.bind_tb()
        self.tb_calls.clear()
        view = rt.run(
            {"action": "task", "operation": "get", "session_id": "tb-test", "task_id": "tb-1"}
        )
        self.assertEqual(view["task_id"], TB_1)
        body = self.issue_calls("get")[-1]
        self.assertNotIn("task_id", body)
        self.assertEqual(body["teambition"], {"project_id": PROJECT, "external_id": "tb-1"})
        self.assertEqual(self.tb_routes(), ["teambition/issue"])
        # A raw ID that is not linked to this Agent is a Panel rejection, never a native read.
        self.tb_calls.clear()
        with self.assertRaisesRegex(ValueError, "access rejected"):
            rt.run(
                {"action": "task", "operation": "get", "session_id": "tb-test", "task_id": "tb-2"}
            )
        self.assertEqual(self.tb_routes(), ["teambition/issue"])
        self.assertEqual(self.native_routes(), [])

    # task-tb- IDs are opaque locally: their project is checked on every view
    def test_binding_a_cross_project_teambition_id_is_rejected(self):
        foreign = internal_id("proj-b", "tb-b1")
        self.tb_links[foreign] = {
            "team_id": "team",
            "agent_id": "agent",
            "project_id": "proj-b",
            "external_id": "tb-b1",
            "updated": "2026-12-17T10:00:00.000Z",
        }
        self.select_stage()
        with self.assertRaisesRegex(ValueError, "TB_CROSS_PROJECT"):
            self.call("select_agent_task", agent_id="agent", task_id=foreign)
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")
        self.assertEqual(self.tb_routes(), ["teambition/context"])

    def test_explicit_cross_project_teambition_id_is_rejected_on_get(self):
        self.bind_tb()
        self.routes.clear()
        foreign = internal_id("proj-b", "tb-b1")
        self.tb_links[foreign] = {
            "team_id": "team",
            "agent_id": "agent",
            "project_id": "proj-b",
            "external_id": "tb-b1",
            "updated": "2026-12-17T10:00:00.000Z",
        }
        with self.assertRaisesRegex(ValueError, "TB_CROSS_PROJECT"):
            rt.run(
                {
                    "action": "task",
                    "operation": "get",
                    "session_id": "tb-test",
                    "task_id": foreign,
                }
            )
        self.assertEqual(rt.binding("tb-test")["task_id"], TB_1)

    def test_stale_cross_project_binding_fails_closed_on_context(self):
        foreign = internal_id("proj-b", "tb-b1")
        self.tb_links[foreign] = {
            "team_id": "team",
            "agent_id": "agent",
            "project_id": "proj-b",
            "external_id": "tb-b1",
            "updated": "2026-12-17T10:00:00.000Z",
        }
        self.select_stage()
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": "proj-b",
        }
        rt.C["teambition_project_id"] = "proj-b"
        self.call("select_agent_task", agent_id="agent", task_id=foreign)
        rt.C["teambition_project_id"] = PROJECT
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": PROJECT,
        }
        with self.assertRaisesRegex(ValueError, "TB_CROSS_PROJECT"):
            rt.run({"action": "context", "session_id": "tb-test"})

    def test_source_change_rejects_an_old_external_binding_before_the_old_project_read(self):
        self.bind_tb()
        self.tb_calls.clear()
        self.status_calls.clear()
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": "proj-b",
        }
        rt.C["teambition_project_id"] = "proj-b"

        with self.assertRaisesRegex(ValueError, "TB_CROSS_PROJECT"):
            rt.run({"action": "context", "session_id": "tb-test"})

        self.assertEqual(self.status_calls, [{"team_id": "team"}])
        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(self.native_routes(), [])

    def test_each_command_reads_one_source_snapshot_and_the_next_command_sees_a_change(self):
        self.bind_tb()
        self.tb_status_responses = [
            {
                "configured": True,
                "connected": True,
                "default_project_id": PROJECT,
            },
            {
                "configured": True,
                "connected": True,
                "default_project_id": "proj-b",
            },
        ]
        self.status_calls.clear()

        first = rt.run({"action": "context", "session_id": "tb-test"})

        self.assertEqual(first["teambition_project_id"], PROJECT)
        self.assertEqual(len(self.status_calls), 1)
        self.status_calls.clear()
        self.tb_calls.clear()
        second = rt.run({"action": "task", "operation": "list", "session_id": "tb-test"})
        self.assertEqual(
            [item["external"]["external_id"] for item in second["items"]],
            ["tb-b1"],
        )
        self.assertEqual(self.issue_calls("list")[-1]["teambition"], {"project_id": "proj-b"})
        self.assertEqual(len(self.status_calls), 1)

    def test_unconfigured_team_keeps_native_tasks(self):
        self.tb_status = {"configured": False, "connected": False}
        self.local_tasks = [
            {"task_id": "task-local", "agents": [{"agent_id": "agent"}]}
        ]

        result = self.call("choices")

        self.assertEqual(result["task_source"], "native")
        self.assertEqual(result["tasks"]["items"], self.local_tasks)
        self.assertEqual(self.tb_routes(), [])

    def test_local_session_operations_work_while_panel_status_is_unavailable(self):
        self.tb_status_error = FakePanelError(503)
        self.status_calls.clear()

        self.call("confirm_assets", confirmed=True)
        self.call("select_team", team_id="team")
        self.call("reset")

        self.assertEqual(self.status_calls, [])

    def test_unrelated_asset_read_does_not_require_panel_status(self):
        self.select_stage()
        self.call("select_agent_task", agent_id="agent", defer_task=True)
        self.tb_status_error = FakePanelError(503)
        self.status_calls.clear()

        result = rt.run(
            {"action": "search", "session_id": "tb-test", "query": "asset lookup"}
        )

        self.assertIn("L0", result)
        self.assertEqual(self.status_calls, [])

    def test_client_override_conflict_blocks_before_any_task_route(self):
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": "proj-b",
        }
        rt.C["teambition_project_id"] = PROJECT
        self.tb_calls.clear()
        self.status_calls.clear()

        with self.assertRaisesRegex(ValueError, "TB_CLIENT_CONFIG_CONFLICT"):
            self.call("choices")

        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(self.native_routes(), [])

    def test_status_failure_and_malformed_status_block_without_fallback(self):
        self.tb_status_error = FakePanelError(503)
        with self.assertRaisesRegex(RuntimeError, "task source is unavailable"):
            self.call("choices")
        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(self.native_routes(), [])

        self.tb_status_error = None
        self.tb_status = {"configured": "yes", "connected": True}
        with self.assertRaisesRegex(RuntimeError, "task source is invalid"):
            self.call("choices")
        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(self.native_routes(), [])

    def test_disassociation_keeps_external_history_readable_without_new_attribution(self):
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": PROJECT,
            "association_generation": 1,
            "configuration_revision": 1,
        }
        self.bind_tb()
        self.tb_status = {
            "configured": False,
            "connected": False,
            "association_generation": 2,
            "configuration_revision": 2,
        }
        self.tb_calls.clear()
        self.status_calls.clear()

        result = rt.run({"action": "context", "session_id": "tb-test"})
        self.assertEqual(result["task"]["task_id"], TB_1)
        self.assertEqual(result["task_source"], "native")
        self.assertEqual(self.tb_routes(), ["teambition/context"])

        with self.assertRaisesRegex(ValueError, "TB_TASK_SOURCE_CHANGED"):
            rt.run(
                {
                    "action": "task",
                    "operation": "update",
                    "session_id": "tb-test",
                    "request_id": "old-write",
                    "expected_revision": 0,
                    "title": "must not write",
                }
            )
        with self.assertRaisesRegex(ValueError, "TB_TASK_SOURCE_CHANGED"):
            rt.run(
                {
                    "action": "save_v2",
                    "session_id": "tb-test",
                    "generation": 1,
                    "request_id": "old-memory",
                    "messages": [{"role": "user", "content": "new memory"}],
                }
            )
        self.assertEqual(self.tb_routes(), ["teambition/context"])
        self.assertEqual(self.native_routes(), [])
        self.assertEqual(self.tb_memory_imports, [])

    def test_disassociation_allows_authorized_get_and_trace_history(self):
        self.tb_status = {
            "configured": True,
            "connected": True,
            "default_project_id": PROJECT,
            "association_generation": 1,
            "configuration_revision": 1,
        }
        self.bind_tb()
        self.tb_status = {
            "configured": False,
            "connected": False,
            "association_generation": 2,
            "configuration_revision": 2,
        }
        self.tb_calls.clear()
        self.status_calls.clear()

        for operation in ("get", "trace"):
            with self.subTest(operation=operation):
                self.tb_calls.clear()
                result = rt.run(
                    {"action": "task", "operation": operation, "session_id": "tb-test"}
                )
                if operation == "get":
                    self.assertEqual(result["task_id"], TB_1)
                    self.assertEqual(self.tb_routes(), ["teambition/issue"])
                else:
                    self.assertEqual(
                        result["sessions"][0]["session_id"], "tb-test"
                    )
                    self.assertEqual(self.tb_routes(), ["teambition/trace"])
        self.assertEqual(self.native_routes(), [])

    def test_disassociation_restores_the_native_list_for_the_old_session(self):
        self.bind_tb()
        self.local_tasks = [
            {"task_id": "task-native", "agents": [{"agent_id": "agent"}]}
        ]
        self.tb_status = {"configured": False, "connected": False}
        self.tb_calls.clear()

        listing = rt.run({"action": "task", "operation": "list", "session_id": "tb-test"})

        self.assertEqual(listing["items"], self.local_tasks)
        self.assertEqual(self.tb_routes(), [])

    # A binding that predates the team's Teambition configuration
    def test_pre_integration_binding_resolves_on_every_read(self):
        self.bind_native_before_team_integration()
        self.assertEqual(rt.binding("tb-test")["task_id"], LEGACY)
        self.tb_calls.clear()
        result = rt.run({"action": "context", "session_id": "tb-test"})
        self.assertEqual(result["task"]["task_id"], TB_1)
        self.assertEqual(result["task"]["source_type"], "external")
        self.assertEqual(result["task_source"], "teambition")
        self.assertEqual(self.tb_routes(), ["teambition/resolve", "teambition/context"])
        self.assertEqual(self.native_routes(), [])

    def test_pre_integration_binding_get_routes_to_teambition(self):
        self.bind_native_before_team_integration()
        result = rt.run(
            {"action": "task", "operation": "get", "session_id": "tb-test"}
        )
        self.assertTrue(result["read_only"])
        self.assertEqual(result["task_id"], TB_1)
        self.assertEqual(self.tb_routes(), ["teambition/resolve", "teambition/issue"])
        body = self.issue_calls("get")[-1]
        self.assertEqual(body["task_id"], TB_1)
        self.assertEqual(body["teambition"], {"project_id": PROJECT})
        self.assertEqual(self.native_routes(), [])

    # Task commands
    def test_list_and_ready_use_the_default_project(self):
        self.bind_tb()
        listed = rt.run({"action": "task", "operation": "list", "session_id": "tb-test"})
        self.assertEqual(len(listed["items"]), 5)
        ready = rt.run(
            {
                "action": "task",
                "operation": "list",
                "session_id": "tb-test",
                "ready": True,
                "all": True,
            }
        )
        self.assertEqual(ready["total"], 0)
        self.assertEqual(len(self.issue_calls("list")), 2)
        self.assertEqual(
            self.issue_calls("list")[0]["teambition"], {"project_id": PROJECT}
        )
        self.assertTrue(self.issue_calls("list")[1]["ready"])
        self.assertNotIn("meta/issue/list", self.routes)

    def test_create_subtask_resolves_a_legacy_parent(self):
        self.tb_write_enabled = True
        self.bind_tb()
        result = rt.run(
            {
                "action": "task",
                "operation": "create",
                "session_id": "tb-test",
                "request_id": "create-sub-1",
                "title": "child",
                "issue": {"parent_id": LEGACY},
            }
        )
        body = self.issue_calls("create")[-1]
        self.assertEqual(body["issue"], {"parent_id": TB_1})
        self.assertEqual(body["teambition"], {"project_id": PROJECT})
        self.assertEqual(result["issue"]["parent_id"], TB_1)

    def test_create_subtask_rejects_a_cross_project_parent_before_the_write(self):
        self.tb_write_enabled = True
        self.tb_legacy["task-other01"] = ("proj-b", "tb-b1")
        self.bind_tb()
        with self.assertRaisesRegex(ValueError, "TB_CROSS_PROJECT"):
            rt.run(
                {
                    "action": "task",
                    "operation": "create",
                    "session_id": "tb-test",
                    "request_id": "create-sub-2",
                    "title": "child",
                    "issue": {"parent_id": "task-other01"},
                }
            )
        self.assertEqual(self.issue_calls("create"), [])

    def test_add_dependency_resolves_legacy_blockers(self):
        self.tb_write_enabled = True
        self.tb_dependency_enabled = True
        self.tb_legacy["task-legacy0002"] = (PROJECT, "tb-2")
        self.tb_legacy["task-legacy0003"] = (PROJECT, "tb-3")
        self.bind_tb()
        rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-dep",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "A", "done": False}],
                },
            }
        )
        view = rt.run(
            {"action": "task", "operation": "get", "session_id": "tb-test"}
        )
        rt.run(
            {
                "action": "task",
                "operation": "dependency",
                "session_id": "tb-test",
                "request_id": "dependency-1",
                "expected_revision": view["work_item"]["revision"],
                "teambition": {"updated": view["external"]["updated"]},
                "issue": {"blocked_by": ["task-legacy0002", "task-legacy0003"]},
            }
        )
        body = self.issue_calls("dependency")[-1]
        self.assertEqual(
            body["issue"]["blocked_by"],
            [internal_id(PROJECT, "tb-2"), internal_id(PROJECT, "tb-3")],
        )
        self.assertEqual(
            body["teambition"],
            {"project_id": PROJECT, "updated": view["external"]["updated"]},
        )

    def test_claim_on_a_legacy_binding_uses_the_resolved_work_item(self):
        self.bind_native_before_team_integration()
        with self.assertRaisesRegex(ValueError, "TB_BINDING_SOURCE_CHANGED"):
            rt.run(
                {
                    "action": "task",
                    "operation": "claim",
                    "session_id": "tb-test",
                    "request_id": "claim-0",
                    "expected_revision": 0,
                }
            )
        self.call("reset", expected_generation=1)
        self.call("confirm_assets", confirmed=True, expected_generation=2)
        self.call("select_team", team_id="team", expected_generation=2)
        self.call(
            "select_agent_task",
            agent_id="agent",
            task_id=LEGACY,
            expected_generation=2,
        )
        self.tb_calls.clear()
        with self.assertRaisesRegex(ValueError, "Prepare the work item"):
            rt.run(
                {
                    "action": "task",
                    "operation": "claim",
                    "session_id": "tb-test",
                    "request_id": "claim-0",
                    "expected_revision": 0,
                }
            )
        self.assertEqual(self.tb_routes(), ["teambition/context"])
        prepared = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-legacy",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "A", "done": False}],
                },
            }
        )
        self.assertEqual(self.issue_calls("prepare")[-1]["task_id"], TB_1)
        claimed = rt.run(
            {
                "action": "task",
                "operation": "claim",
                "session_id": "tb-test",
                "request_id": "claim-1",
                "expected_revision": prepared["work_item"]["revision"],
            }
        )
        self.assertEqual(claimed["claim"]["agent_id"], "agent")
        self.assertEqual(claimed["task_id"], TB_1)
        self.assertEqual(self.native_routes(), [])

    def test_native_history_requires_explicit_reselection_after_reconnect(self):
        self.bind_native_before_team_integration()
        self.tb_status = {
            "configured": False,
            "connected": False,
            "association_generation": 4,
            "configuration_revision": 4,
        }
        rt.C.pop("teambition_project_id", None)
        self.tb_memory_imports.clear()

        with self.assertRaisesRegex(ValueError, "TB_BINDING_SOURCE_CHANGED"):
            rt.run(
                {
                    "action": "save_v2",
                    "session_id": "tb-test",
                    "generation": 1,
                    "request_id": "old-native-memory",
                    "messages": [{"role": "user", "content": "new memory"}],
                }
            )
        self.assertEqual(self.tb_memory_imports, [])

        self.call("reset", expected_generation=1)
        self.call("confirm_assets", confirmed=True, expected_generation=2)
        self.call("select_team", team_id="team", expected_generation=2)
        self.call(
            "select_agent_task", agent_id="agent", task_id=LEGACY, expected_generation=2
        )
        self.assertEqual(rt.binding("tb-test")["association_generation"], 4)
        rt.run(
            {
                "action": "save_v2",
                "session_id": "tb-test",
                "generation": 2,
                "request_id": "new-native-memory",
                "messages": [{"role": "user", "content": "new memory"}],
            }
        )
        self.assertEqual(self.tb_memory_imports[-1]["task_id"], LEGACY)
        self.assertEqual(
            self.tb_memory_imports[-1]["session_id"], "codex-tb-test-g2"
        )
        self.assertEqual(self.tb_memory_imports[-1]["binding_session_id"], "tb-test")
        self.assertEqual(
            self.tb_memory_imports[-1]["association_generation"], 4
        )

    def test_complete_states_the_writeback_result_explicitly(self):
        self.bind_tb()
        prepared = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-wb",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "A", "done": False}],
                },
            }
        )
        revision = prepared["work_item"]["revision"]
        payload = {
            "action": "task",
            "operation": "complete",
            "session_id": "tb-test",
            "request_id": "complete-wb-1",
            "expected_revision": revision,
            "issue": {
                "acceptance": [{"text": "A", "done": True}],
                "evidence": "sha256:test",
            },
        }
        disabled = rt.run(dict(payload))
        self.assertFalse(disabled["teambition_writeback"]["synced"])
        self.assertEqual(disabled["teambition_writeback"]["state"], "disabled")
        self.assertIn("NOT", disabled["teambition_writeback"]["note"])
        self.tb_write_enabled = True
        self.tb_write_state = "applied"
        second = internal_id(PROJECT, "tb-2")
        view = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "task_id": second,
                "request_id": "prepare-wb-2",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "A", "done": False}],
                },
            }
        )
        applied = rt.run(
            {
                **payload,
                "task_id": second,
                "request_id": "complete-wb-2",
                "expected_revision": view["work_item"]["revision"],
            }
        )
        self.assertTrue(applied["teambition_writeback"]["synced"])
        self.assertEqual(applied["teambition_writeback"]["state"], "applied")
        self.assertNotIn("teambition_writeback", view)

    def test_comment_with_images_is_forwarded_as_comment_attachments(self):
        self.bind_tb()
        self.tb_write_enabled = True
        png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 16).decode()
        result = rt.run(
            {
                "action": "task",
                "operation": "comment",
                "session_id": "tb-test",
                "request_id": "comment-image-1",
                "expected_revision": 0,
                "body": "修复后截图如下",
                "images": [{"name": "shot.png", "data_base64": png}],
            }
        )
        body = [item for op, item in self.tb_operations if op == "comment"][-1]
        self.assertEqual(body["body"], "修复后截图如下")
        self.assertEqual(body["images"], [{"name": "shot.png", "data_base64": png}])
        self.assertNotIn("description_parts", body)
        (comment,) = result["issue"]["comments"]
        self.assertEqual(comment["body"], "修复后截图如下")
        self.assertEqual(comment["files"][0]["name"], "shot.png")
        self.assertTrue(comment["files"][0]["id"])

    def test_update_forwards_an_explicit_teambition_status_id(self):
        self.bind_tb()
        self.tb_write_enabled = True
        view = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-status",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "A", "done": False}],
                },
            }
        )
        rt.run(
            {
                "action": "task",
                "operation": "update",
                "session_id": "tb-test",
                "request_id": "update-status-1",
                "expected_revision": view["work_item"]["revision"],
                "teambition": {"updated": view["external"]["updated"]},
                "issue": {"stage": "in_progress", "status_id": "joint"},
            }
        )
        body = self.issue_calls("update")[-1]
        self.assertEqual(body["issue"], {"stage": "in_progress", "status_id": "joint"})
        self.assertEqual(body["teambition"]["updated"], view["external"]["updated"])
        self.assertEqual(body["teambition"]["project_id"], PROJECT)

        # The Panel derives the stage when only the status is named.
        view = rt.run({"action": "task", "operation": "get", "session_id": "tb-test"})
        rt.run(
            {
                "action": "task",
                "operation": "update",
                "session_id": "tb-test",
                "request_id": "update-status-2",
                "expected_revision": view["work_item"]["revision"],
                "teambition": {"updated": view["external"]["updated"]},
                "issue": {"status_id": "dev"},
            }
        )
        self.assertEqual(self.issue_calls("update")[-1]["issue"], {"status_id": "dev"})

    def test_complete_forwards_an_explicit_teambition_status_id(self):
        self.bind_tb()
        self.tb_write_enabled = True
        view = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-complete-status",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "A", "done": False}],
                },
            }
        )
        rt.run(
            {
                "action": "task",
                "operation": "claim",
                "session_id": "tb-test",
                "request_id": "claim-complete-status",
                "expected_revision": view["work_item"]["revision"],
            }
        )
        rt.run(
            {
                "action": "task",
                "operation": "complete",
                "session_id": "tb-test",
                "request_id": "complete-status",
                "expected_revision": view["work_item"]["revision"] + 1,
                "issue": {
                    "acceptance": [{"text": "A", "done": True}],
                    "evidence": "sha256:test",
                    "status_id": "joint",
                },
            }
        )
        self.assertEqual(
            self.issue_calls("complete")[-1]["issue"],
            {
                "acceptance": [{"text": "A", "done": True}],
                "evidence": "sha256:test",
                "status_id": "joint",
            },
        )
        complete_calls = len(self.issue_calls("complete"))
        with self.assertRaisesRegex(ValueError, "Invalid issue.status_id"):
            rt.run(
                {
                    "action": "task",
                    "operation": "complete",
                    "session_id": "tb-test",
                    "request_id": "complete-status-bad",
                    "expected_revision": 0,
                    "issue": {
                        "acceptance": [{"text": "A", "done": True}],
                        "evidence": "sha256:test",
                        "status_id": "joint status",
                    },
                }
            )
        self.assertEqual(len(self.issue_calls("complete")), complete_calls)

    def test_update_rejects_a_malformed_teambition_status_id_before_any_write(self):
        self.bind_tb()
        self.tb_write_enabled = True
        with self.assertRaisesRegex(ValueError, "Invalid issue.status_id"):
            rt.run(
                {
                    "action": "task",
                    "operation": "update",
                    "session_id": "tb-test",
                    "request_id": "update-status-bad",
                    "expected_revision": 0,
                    "teambition": {"updated": SELECTION_UPDATED},
                    "issue": {"stage": "in_progress", "status_id": "joint status"},
                }
            )
        self.assertEqual(self.issue_calls("update"), [])

    def test_native_update_rejects_a_teambition_status_id(self):
        rt.C.pop("teambition_project_id", None)
        self.tb_status = {"configured": False, "connected": False}
        self.select_stage()
        self.call("select_agent_task", agent_id="agent", task_id=LEGACY)
        with self.assertRaisesRegex(ValueError, "status_id applies only to Teambition"):
            rt.run(
                {
                    "action": "task",
                    "operation": "update",
                    "session_id": "tb-test",
                    "request_id": "update-native-status",
                    "expected_revision": 0,
                    "issue": {"stage": "todo", "status_id": "dev"},
                }
            )
        self.assertNotIn("meta/issue/update", self.native_routes())

    def test_comment_rejects_description_parts_before_any_write(self):
        self.bind_tb()
        self.tb_write_enabled = True
        png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 16).decode()
        with self.assertRaisesRegex(ValueError, "description_parts"):
            rt.run(
                {
                    "action": "task",
                    "operation": "comment",
                    "session_id": "tb-test",
                    "request_id": "comment-parts",
                    "expected_revision": 0,
                    "body": "text",
                    "images": [{"name": "a.png", "data_base64": png}],
                    "description_parts": [{"text": "text"}, {"image": 1}],
                }
            )
        self.assertEqual([op for op, _ in self.tb_operations], [])

    def test_images_on_other_teambition_operations_are_still_rejected(self):
        self.bind_tb()
        self.tb_write_enabled = True
        png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 16).decode()
        for operation in ("prepare", "claim", "complete", "get", "list"):
            request = {
                "action": "task",
                "operation": operation,
                "session_id": "tb-test",
                "images": [{"name": "a.png", "data_base64": png}],
            }
            if operation in ("prepare", "claim", "complete"):
                request["request_id"] = "images-" + operation
            if operation == "prepare":
                request["issue"] = {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                }
            with self.subTest(operation=operation), self.assertRaisesRegex(
                ValueError, "images are supported only"
            ):
                rt.run(request)
        self.assertEqual([op for op, _ in self.tb_operations], [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
