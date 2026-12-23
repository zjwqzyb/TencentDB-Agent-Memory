"""Teambition phase-1 selection: read-only binding, fresh authorization, no local writes."""

import base64
import copy
import hashlib
import pathlib
import tempfile
import uuid
import unittest
from unittest.mock import patch

from test_task_selection import rt
from project_tasks import TaskRequestRejected

SELECTION = {
    "project_id": "proj-a",
    "external_id": "tb-1",
    "updated": "2026-12-17T09:01:00.000Z",
}


class FakePanelError(RuntimeError):
    INDETERMINATE = {
        "TB_WRITE_INDETERMINATE",
        "TB_ATTACHMENT_INDETERMINATE",
        "TB_RECONCILIATION_UNSUPPORTED",
    }

    def __init__(self, code):
        super().__init__("Panel request failed " + str(code))
        self.code = code
        self.business_code = code if isinstance(code, str) else None
        self.definite_rejection = code not in self.INDETERMINATE


def internal_id(project_id, external_id):
    return "task-tb-" + hashlib.sha256(
        ("team|%s|%s" % (project_id, external_id)).encode()
    ).hexdigest()[:32]


class TeambitionFakeMixin:
    """Fake Panel with the shared Teambition contract; reused by the TB-team suite."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        rt.DB = str(pathlib.Path(self.temp.name) / "runtime.sqlite3")
        self.tb_calls = []
        self.status_calls = []
        self.tb_status = {"configured": True, "connected": False}
        self.tb_status_teams = {}
        self.tb_status_responses = []
        self.tb_status_error = None
        self.tb_configured = True
        self.tb_revoked = False
        self.tb_repeat_token = False
        self.tb_mix_project = False
        self.tb_bind_override = None
        self.tb_projects = [
            {"id": "proj-a", "name": "Project A"},
            {"id": "proj-b", "name": "Project B"},
        ]
        self.tb_tasks = [
            {
                "id": "tb-%d" % i,
                "projectId": "proj-a",
                "content": "Task %d" % i,
                "updated": "2026-12-17T09:0%d:00.000Z" % i,
                "uniqueId": 100 + i,
            }
            for i in range(1, 6)
        ]
        self.tb_tasks.append(
            {
                "id": "tb-b1",
                "projectId": "proj-b",
                "content": "Other project",
                "updated": "2026-12-17T10:00:00.000Z",
                "uniqueId": 201,
            }
        )
        self.tb_links = {}
        self.local_tasks = []
        self.tb_work = {}
        self.tb_claims = {}
        self.tb_acceptances = {}
        self.tb_sessions = {}
        self.tb_comments = {}
        self.tb_descriptions = {}
        self.tb_attachments = {}
        self.tb_operations = []
        self.tb_write_enabled = False
        self.tb_write_state = "disabled"
        self.tb_dependency_enabled = False
        self.tb_dependency_writes = []
        self.tb_dependency_receipts = set()
        self.tb_issue_error = None
        self.tb_commit_before_error = False
        self.tb_comment_receipts = set()
        self.tb_memory_imports = []
        self.tb_memory_session_binds = []
        self.tb_memory_searches = []
        self.tb_memory_layers = []
        self.tb_skill_archives = []
        patcher = patch.object(rt, "api", self.api)
        patcher.start()
        self.addCleanup(patcher.stop)

    # Fake Panel: local meta routes plus the shared Teambition contract.
    def api(self, path, body):
        if path.startswith("teambition/"):
            if path == "teambition/status":
                self.status_calls.append(dict(body))
                if self.tb_status_error is not None:
                    raise self.tb_status_error
                if self.tb_status_responses:
                    return dict(self.tb_status_responses.pop(0))
                return dict(
                    self.tb_status_teams.get(
                        body.get("team_id"),
                        self.tb_status,
                    )
                )
            self.tb_calls.append((path, dict(body)))
            if path != "teambition/trace" and not self.tb_configured:
                raise FakePanelError(503)
            if self.tb_revoked:
                raise FakePanelError(403)
            return self.teambition(path, body)
        if path == "meta/team/get":
            return {"status": "active"}
        if path == "meta/team-member/get":
            return {"status": "active"}
        if path == "meta/agent/get":
            return {
                "team_id": "team",
                "owner_user_id": "user" if body["agent_id"] == "agent" else "other",
                "status": "active",
            }
        if path == "meta/agent/list":
            return {"items": [{"agent_id": "agent"}], "total": 1}
        if path == "task/list-with-agents":
            start = body.get("offset", 0)
            page = self.local_tasks[start : start + body["limit"]]
            return {"items": page, "total": len(self.local_tasks)}
        if path == "meta/issue/list":
            start = body.get("offset", 0)
            page = self.local_tasks[start : start + body["limit"]]
            return {"items": page, "total": len(self.local_tasks)}
        if path == "meta/task/get":
            return {"task_id": body["task_id"], "team_id": "team"}
        if path == "meta/task-agent/list":
            return {"items": [{"agent_id": "agent"}]}
        if path in ("knowledge/agent-fixed", "skill/list", "chat-memory/agent-fixed"):
            return {"items": []}
        if path == "chat-memory/import":
            self.tb_memory_imports.append(dict(body))
            return {"accepted_count": len(body.get("messages", []))}
        if path == "chat-memory/session/bind":
            self.tb_memory_session_binds.append(dict(body))
            return {"bound": True}
        if path == "chat-memory/search":
            self.tb_memory_searches.append(dict(body))
            return {"items": [], "total": 0}
        if path == "chat-memory/layer":
            self.tb_memory_layers.append(dict(body))
            return {"items": [], "total": 0}
        if path == "skill/conversation/add":
            self.tb_skill_archives.append(dict(body))
            return {"accepted": True}
        raise AssertionError(path)

    def teambition(self, path, body):
        if path == "teambition/projects":
            return {"items": self.tb_projects}
        if path == "teambition/task":
            # Panel reads one task by its Teambition ID with the caller's own grant.
            if set(body) != {"team_id", "task_id", "project_id"}:
                raise AssertionError(body)
            task = self.find_task(body["project_id"], body["task_id"])
            if task is None:
                if any(t["id"] == body["task_id"] for t in self.tb_tasks):
                    raise FakePanelError("TB_TASK_PROJECT_MISMATCH")
                raise FakePanelError(404)
            return {
                "id": task["id"],
                "taskId": task["id"],
                "projectId": task["projectId"],
                "content": task["content"],
                "updated": task["updated"],
            }
        if path == "teambition/tasks":
            if "page_size" not in body:
                body["page_size"] = 2
            tasks = [t for t in self.tb_tasks if t["projectId"] == body["project_id"]]
            start = int(body.get("page_token", "0"))
            end = start + body["page_size"]
            page = [self.tb_item(t) for t in tasks[start:end]]
            if self.tb_mix_project and page:
                page[-1] = {**page[-1], "projectId": "proj-b"}
            if self.tb_repeat_token:
                return {"items": page, "nextPageToken": body.get("page_token") or "2"}
            token = str(end) if end < len(tasks) else None
            return {"items": page, "nextPageToken": token}
        if path == "teambition/bind":
            if self.tb_bind_override:
                return self.tb_bind_override
            task = self.find_task(body["project_id"], body["external_id"])
            if task is None:
                raise FakePanelError(404)
            if task["updated"] != body["updated"]:
                raise FakePanelError(409)
            task_id = internal_id(body["project_id"], body["external_id"])
            self.tb_links[task_id] = {
                "team_id": body["team_id"],
                "agent_id": body["agent_id"],
                "project_id": body["project_id"],
                "external_id": body["external_id"],
                "updated": body["updated"],
            }
            self.record_session(task_id, body)
            return self.issue_view(task_id, task, self.tb_links[task_id])
        if path == "teambition/context":
            link = self.tb_links.get(body["task_id"])
            if not link or link["agent_id"] != body["agent_id"]:
                raise FakePanelError(404)
            task = self.find_task(link["project_id"], link["external_id"])
            self.record_session(body["task_id"], body)
            return self.issue_view(body["task_id"], task, link)
        if path == "teambition/issue":
            return self.issue_call(body)
        if path == "teambition/trace":
            link = self.tb_links.get(body["task_id"])
            if not link or link["agent_id"] != body["agent_id"]:
                raise FakePanelError(404)
            trace = self.issue_view(body["task_id"])["trace"]
            return {**trace, "teambition_enabled": self.tb_configured}
        raise AssertionError(path)

    def find_task(self, project_id, external_id):
        return next(
            (
                t
                for t in self.tb_tasks
                if t["id"] == external_id and t["projectId"] == project_id
            ),
            None,
        )

    @staticmethod
    def tb_item(task):
        return dict(task, title=task["content"], description=task["content"])

    def tb_view(self, task_id, task, link=None):
        return {
            "task_id": task_id,
            "team_id": "team",
            "agent_id": "agent",
            "title": task["content"],
            "description": task["content"],
            "source_type": "external",
            "external": {
                "provider": "teambition",
                "project_id": task["projectId"],
                "external_id": task["id"],
                "updated": task["updated"],
            },
            "bound_at": "2026-12-17T09:00:00.000Z",
            "remote_changed": bool(link and link["updated"] != task["updated"]),
        }

    def record_session(self, task_id, body):
        session_id = body.get("session_id")
        if not session_id:
            return
        now = "2026-12-18T00:00:00.000Z"
        sessions = self.tb_sessions.setdefault(task_id, {})
        record = sessions.get(session_id, {"bound_at": now, "last_seen_at": now})
        sessions[session_id] = {**record, "last_seen_at": now}

    @staticmethod
    def default_work():
        return {
            "kind": "enhancement",
            "triage": "needs-triage",
            "stage": "todo",
            "labels": [],
            "assignee_agent_id": None,
            "milestone": "",
            "acceptance": [],
            "blocked_by": [],
            "revision": 0,
        }

    def issue_view(self, task_id, task=None, link=None):
        link = link or self.tb_links.get(task_id)
        if not link:
            raise FakePanelError(404)
        task = task or self.find_task(link["project_id"], link["external_id"])
        work = self.tb_work.get(task_id)
        claim = self.tb_claims.get(task_id)
        acceptance = self.tb_acceptances.get(task_id)
        blockers = (work or {}).get("blocked_by", [])
        unresolved = [
            item
            for item in blockers
            if (self.tb_work.get(item) or {}).get("stage") != "done"
        ]
        ready = bool(
            work
            and work["kind"] != "spec"
            and work["triage"] == "ready-for-agent"
            and work["assignee_agent_id"] is None
            and claim is None
            and work["stage"] in ("backlog", "todo")
            and not unresolved
            and not task.get("isDone", False)
            and not task.get("isArchived", False)
        )
        reasons = []
        if not work:
            reasons.append("work_item_missing")
        else:
            if work["kind"] == "spec":
                reasons.append("spec_not_claimable")
            if work["triage"] != "ready-for-agent":
                reasons.append("triage_not_ready")
            if work["assignee_agent_id"] is not None:
                reasons.append("already_assigned")
            if claim is not None:
                reasons.append("already_claimed")
            if work["stage"] not in ("backlog", "todo"):
                reasons.append("stage_not_claimable")
        if unresolved:
            reasons.append("blocker_open")
        if task.get("isDone", False):
            reasons.append("task_done")
        if task.get("isArchived", False):
            reasons.append("task_archived")
        local = self.tb_attachments.get(task_id, [])
        remote = []
        for item in local:
            entry = {
                "name": item["name"],
                "state": self.tb_write_state if self.tb_write_enabled else "disabled",
            }
            if not self.tb_write_enabled:
                entry["reason"] = "attachment_write_disabled"
            remote.append(entry)
        return {
            "task_id": task_id,
            "team_id": "team",
            "agent_id": "agent",
            "title": task["content"],
            "description": self.tb_descriptions.get(task_id, task["content"]),
            "status": "in_progress" if work and work["assignee_agent_id"] else "todo",
            "source_type": "external",
            "created_at": "2026-12-17T09:00:00.000Z",
            "updated_at": task["updated"],
            "external": {
                "provider": "teambition",
                "project_id": task["projectId"],
                "external_id": task["id"],
                "updated": task["updated"],
                "tfs_id": None,
                "is_done": bool(task.get("isDone", False)),
                "is_archived": bool(task.get("isArchived", False)),
                "url": None,
                "link_state": "unverified",
            },
            "work_item": dict(work) if work else None,
            "issue": {
                "kind": (work or {}).get("kind", "enhancement"),
                "stage": (work or {}).get("stage", "todo"),
                "triage": (work or {}).get("triage", "needs-triage"),
                "labels": list((work or {}).get("labels", [])),
                "parent_id": link.get("parent_id"),
                "blocked_by": list(blockers),
                "assignee_agent_id": (work or {}).get("assignee_agent_id"),
                "milestone": (work or {}).get("milestone", ""),
                "acceptance": list((work or {}).get("acceptance", [])),
                "evidence": (work or {}).get("evidence", ""),
                "revision": (work or {}).get("revision", 0),
                "comments": list(self.tb_comments.get(task_id, [])),
            },
            "unresolved_blockers": unresolved,
            "children": [],
            "progress": {"done": 0, "cancelled": 0, "total": 0},
            "ready": ready,
            "readiness": {"ready": ready, "reasons": reasons, "basis": "status_map"},
            "claim": dict(claim) if claim else None,
            "acceptance": dict(acceptance) if acceptance else None,
            "attachments": {"local": list(local), "remote": remote},
            "trace": {
                "bound_at": ["2026-12-17T09:00:00.000Z"],
                "sessions": [
                    {"session_id": sid, **record}
                    for sid, record in self.tb_sessions.get(task_id, {}).items()
                ],
                "claims": [
                    {
                        "agent_id": claim["agent_id"],
                        "state": claim["state"],
                        "at": claim["claimed_at"],
                    }
                ]
                if claim
                else [],
                "acceptances": [
                    {
                        "agent_id": "agent",
                        "at": acceptance["submitted_at"],
                        "writeback": acceptance["writeback"]["state"],
                        "evidence": "sha256:test",
                    }
                ]
                if acceptance
                else [],
                "operations": [
                    {
                        "operation": operation,
                        "state": "applied",
                        "at": "2026-12-18T00:00:00.000Z",
                    }
                    for operation, _ in self.tb_operations
                ],
            },
            "warnings": [],
            "remote_changed": link["updated"] != task["updated"],
            "untrusted_content": True,
            "write": {
                "enabled": self.tb_write_enabled,
                "reason": None if self.tb_write_enabled else "write_disabled",
            },
            "bound_at": "2026-12-17T09:00:00.000Z",
        }

    def issue_call(self, body):
        operation = body["operation"]
        self.tb_operations.append((operation, copy.deepcopy(body)))
        if self.tb_issue_error and self.tb_issue_error[0] == operation:
            if self.tb_commit_before_error:
                # Simulate a native commit followed by a lost response.
                getattr(self, "issue_" + operation)(body)
            raise FakePanelError(self.tb_issue_error[1])
        if operation == "get":
            task_id = body.get("task_id")
            if not task_id:
                scope = body["teambition"]
                task_id = internal_id(scope["project_id"], scope["external_id"])
            return self.issue_view(task_id)
        if operation == "list":
            return self.issue_list(body)
        if operation == "prepare":
            return self.issue_prepare(body)
        if operation == "claim":
            return self.issue_claim(body)
        if operation == "release":
            return self.issue_release(body)
        if operation == "complete":
            return self.issue_complete(body)
        if operation == "update":
            return self.issue_update(body)
        if operation == "comment":
            return self.issue_comment(body)
        if operation == "create":
            return self.issue_create(body)
        if operation == "dependency":
            return self.issue_dependency(body)
        raise AssertionError(operation)

    def issue_list(self, body):
        tasks = [
            task
            for task in self.tb_tasks
            if task["projectId"] == body["teambition"]["project_id"]
        ]
        start = int(body.get("page_token", "0"))
        size = body.get("page_size", 20)
        page = tasks[start : start + size]
        token = str(start + size) if start + size < len(tasks) else None
        # Panel pages the remote list first and then filters the page, so a
        # filtered page may be empty while the cursor still continues.
        items = [
            self.issue_item(task)
            for task in page
            if self.matches_filter(self.issue_item(task), body)
        ]
        return {
            "items": items,
            "nextPageToken": token,
            "limit": size,
            "offset": 0,
            "total": len(tasks),
        }

    @staticmethod
    def matches_filter(item, body):
        work = item.get("work_item") or {}
        query = body.get("query")
        if query and query.lower() not in (
            item["title"] + "\n" + item["description"]
        ).lower():
            return False
        state = body.get("state")
        if state and state != "all":
            closed = work.get("stage") in ("done", "cancelled")
            if (state == "open") == closed:
                return False
        if "stage" in body and work.get("stage") != body["stage"]:
            return False
        if "triage" in body and work.get("triage") != body["triage"]:
            return False
        if "label" in body and body["label"] not in work.get("labels", []):
            return False
        parent_id = work.get("parent_id")
        if "parent_id" in body and parent_id != body["parent_id"]:
            return False
        if "ready" in body and item["ready"] is not body["ready"]:
            return False
        return True

    def issue_item(self, task):
        task_id = internal_id(task["projectId"], task["id"])
        work = self.tb_work.get(task_id)
        link = self.tb_links.get(task_id, {})
        return {
            "task_id": task_id,
            "team_id": "team",
            "agent_id": "agent",
            "title": task["content"],
            "description": self.tb_descriptions.get(task_id, task["content"]),
            "source_type": "external",
            "external": {
                "provider": "teambition",
                "project_id": task["projectId"],
                "external_id": task["id"],
                "updated": task["updated"],
            },
            "work_item": dict(work) if work else None,
            "issue": {
                "stage": (work or {}).get("stage", "todo"),
                "triage": (work or {}).get("triage", "needs-triage"),
                "labels": list((work or {}).get("labels", [])),
                "parent_id": link.get("parent_id"),
            },
            "ready": bool(work and work["triage"] == "ready-for-agent"),
            "read_only": True,
            "untrusted_content": True,
        }

    def issue_prepare(self, body):
        task_id = body["task_id"]
        if task_id not in self.tb_links:
            # Panel's prepare creates the user + Agent link on first use.
            task = next(
                (
                    item
                    for item in self.tb_tasks
                    if internal_id(item["projectId"], item["id"]) == task_id
                ),
                None,
            )
            if not task:
                raise FakePanelError("TB_BINDING_NOT_FOUND")
            self.tb_links[task_id] = {
                "team_id": body["team_id"],
                "agent_id": body["agent_id"],
                "project_id": task["projectId"],
                "external_id": task["id"],
                "updated": task["updated"],
            }
        work = self.tb_work.get(task_id)
        first = work is None
        self.assert_revision(body, None if first else work)
        if first:
            work = self.tb_work[task_id] = self.default_work()
        issue = body["issue"]
        existing = work["acceptance"]
        incoming = issue.get("acceptance", existing)
        if len(incoming) < len(existing) or any(
            old["text"] != new["text"] for old, new in zip(existing, incoming)
        ):
            raise FakePanelError("TB_ACCEPTANCE_INCOMPLETE")
        for key in (
            "kind",
            "triage",
            "stage",
            "labels",
            "assignee_agent_id",
            "milestone",
            "blocked_by",
        ):
            if key in issue:
                work[key] = issue[key]
        work["acceptance"] = incoming
        work["revision"] = 0 if first else work["revision"] + 1
        return self.issue_view(task_id)

    def issue_claim(self, body):
        task_id = body["task_id"]
        work = self.tb_work.get(task_id)
        if not work:
            raise FakePanelError("TB_ACCEPTANCE_MISSING")
        self.assert_revision(body, work)
        existing = self.tb_claims.get(task_id)
        if existing and existing["agent_id"] != body["agent_id"]:
            raise FakePanelError("TB_ALREADY_CLAIMED")
        if not existing:
            self.tb_claims[task_id] = {
                "agent_id": body["agent_id"],
                "state": "claimed",
                "claimed_at": "2026-12-18T00:00:00.000Z",
                "updated_at": "2026-12-18T00:00:00.000Z",
            }
            work["assignee_agent_id"] = body["agent_id"]
            work["stage"] = "in_progress"
            work["revision"] += 1
        return self.issue_view(task_id)

    def issue_release(self, body):
        task_id = body["task_id"]
        work = self.tb_work.get(task_id)
        if not work:
            raise FakePanelError("TB_ACCEPTANCE_MISSING")
        self.assert_revision(body, work)
        existing = self.tb_claims.get(task_id)
        if existing and existing["agent_id"] == body["agent_id"]:
            del self.tb_claims[task_id]
            work["assignee_agent_id"] = None
            work["revision"] += 1
        return self.issue_view(task_id)

    def issue_complete(self, body):
        task_id = body["task_id"]
        work = self.tb_work.get(task_id)
        if not work or not work["acceptance"]:
            raise FakePanelError("TB_ACCEPTANCE_MISSING")
        self.assert_revision(body, work)
        items = body["issue"]["acceptance"]
        if len(items) < len(work["acceptance"]) or not all(
            item["done"] for item in items
        ):
            raise FakePanelError("TB_ACCEPTANCE_INCOMPLETE")
        if not body["issue"].get("evidence", "").strip():
            raise FakePanelError("TB_EVIDENCE_REQUIRED")
        work["acceptance"] = items
        work["evidence"] = body["issue"]["evidence"]
        # Local execution state only; the Teambition business status is untouched.
        work["stage"] = "done"
        work["revision"] += 1
        self.tb_acceptances[task_id] = {
            "state": "accepted",
            "submitted_at": "2026-12-18T00:00:00.000Z",
            "items": items,
            "writeback": {
                "state": self.tb_write_state if self.tb_write_enabled else "disabled",
                "at": "2026-12-18T00:00:00.000Z",
            },
        }
        return self.issue_view(task_id)

    def issue_update(self, body):
        if not self.tb_write_enabled:
            raise FakePanelError("TB_WRITE_DISABLED")
        task_id = body["task_id"]
        work = self.tb_work.get(task_id)
        self.assert_revision(body, work)
        link = self.tb_links[task_id]
        task = self.find_task(link["project_id"], link["external_id"])
        expected_updated = body.get("teambition", {}).get("updated")
        if expected_updated is not None and expected_updated != task["updated"]:
            raise FakePanelError("TB_REMOTE_CHANGED")
        if "title" in body:
            task["content"] = body["title"]
        if "description" in body:
            self.tb_descriptions[task_id] = body["description"]
        issue = body.get("issue", {})
        if work and "stage" in issue:
            work["stage"] = issue["stage"]
        if "parent_id" in issue:
            link["parent_id"] = issue["parent_id"]
        if work and "blocked_by" in issue:
            work["blocked_by"] = issue["blocked_by"]
        if "images" in body:
            files = []
            for image in body["images"]:
                file_id = str(uuid.uuid4())
                files.append(
                    {
                        "id": file_id,
                        "name": image["name"],
                        "size": len(image["data_base64"]),
                        "url": "/api/v1/task/%s/attachments/%s" % (task_id, file_id),
                    }
                )
            self.tb_attachments[task_id] = files
            self.tb_descriptions[task_id] = self.render_parts(
                body.get("description_parts"), files
            )
        if work:
            work["revision"] += 1
        task["updated"] = "2026-12-18T00:00:00.000Z"
        return self.issue_view(task_id)

    def issue_comment(self, body):
        if not self.tb_write_enabled:
            raise FakePanelError("TB_WRITE_DISABLED")
        task_id = body["task_id"]
        work = self.tb_work.get(task_id)
        self.assert_revision(body, work)
        receipt = (body["request_id"], task_id, body["body"])
        if any(
            key[0] == body["request_id"] and key[1] == task_id
            for key in self.tb_comment_receipts
        ) and receipt not in self.tb_comment_receipts:
            raise FakePanelError("TB_REQUEST_ID_REUSED")
        if receipt in self.tb_comment_receipts:
            return self.issue_view(task_id)
        self.tb_comment_receipts.add(receipt)
        self.tb_comments.setdefault(task_id, []).append(
            {
                "id": str(uuid.uuid4()),
                "author_id": "agent",
                "body": body["body"],
                "created_at": "2026-12-18T00:00:00.000Z",
                "kind": "comment",
                # Panel uploads comment images before posting; Teambition
                # reports them back with a stable file id.
                "files": [
                    {
                        "id": str(uuid.uuid4()),
                        "name": image["name"],
                        "size": len(base64.b64decode(image["data_base64"])),
                    }
                    for image in body.get("images", [])
                ],
            }
        )
        return self.issue_view(task_id)

    def issue_create(self, body):
        if not self.tb_write_enabled:
            raise FakePanelError("TB_WRITE_DISABLED")
        project_id = body["teambition"]["project_id"]
        external_id = "tb-new-%d" % (len(self.tb_tasks) + 1)
        task = {
            "id": external_id,
            "projectId": project_id,
            "uniqueId": 500 + len(self.tb_tasks),
            "updated": "2026-12-18T00:00:00.000Z",
            "content": body["title"],
        }
        self.tb_tasks.append(task)
        task_id = internal_id(project_id, external_id)
        self.tb_links[task_id] = {
            "team_id": body["team_id"],
            "agent_id": body["agent_id"],
            "project_id": project_id,
            "external_id": external_id,
            "updated": task["updated"],
        }
        parent_id = body.get("issue", {}).get("parent_id")
        if parent_id:
            self.tb_links[task_id]["parent_id"] = parent_id
        return self.issue_view(task_id, task, self.tb_links[task_id])

    def issue_dependency(self, body):
        if not self.tb_write_enabled:
            raise FakePanelError("TB_WRITE_DISABLED")
        if not self.tb_dependency_enabled:
            raise FakePanelError("TB_DEPENDENCY_WRITE_UNVERIFIED")
        task_id = body["task_id"]
        blockers = body["issue"]["blocked_by"]
        receipt = (body["request_id"], task_id, tuple(blockers))
        if receipt in self.tb_dependency_receipts:
            return self.issue_view(task_id)
        if any(key[0] == body["request_id"] for key in self.tb_dependency_receipts):
            raise FakePanelError("TB_REQUEST_ID_REUSED")
        work = self.tb_work.get(task_id)
        if not work:
            raise FakePanelError("TB_BINDING_NOT_FOUND")
        self.assert_revision(body, work)
        updated = body.get("teambition", {}).get("updated")
        if not updated:
            raise FakePanelError("TB_REMOTE_VERSION_REQUIRED")
        link = self.tb_links[task_id]
        task = self.find_task(link["project_id"], link["external_id"])
        if updated != task["updated"]:
            raise FakePanelError("TB_REMOTE_CHANGED")
        for blocker in blockers:
            if blocker not in self.tb_links:
                raise FakePanelError("TB_BINDING_NOT_FOUND")
        self.tb_dependency_receipts.add(receipt)
        self.tb_dependency_writes.append(copy.deepcopy(body))
        work["blocked_by"] = list(dict.fromkeys([*work["blocked_by"], *blockers]))
        work["revision"] += 1
        return self.issue_view(task_id)

    @staticmethod
    def assert_revision(body, work):
        revision = (work or {}).get("revision", 0)
        expected = body.get("expected_revision")
        if expected is None:
            if body["operation"] == "prepare" and work is None:
                return
            raise FakePanelError("TB_EXPECTED_REVISION_REQUIRED")
        if expected != revision:
            raise FakePanelError("TB_REVISION_CONFLICT")

    @staticmethod
    def render_parts(parts, files):
        if not parts:
            return ""
        chunks = []
        for part in parts:
            if "text" in part:
                chunks.append(part["text"])
            else:
                image = files[part["image"] - 1]
                chunks.append(
                    "![%s](%s)" % (part.get("alt", image["name"]), image["url"])
                )
        return "".join(chunks)

    def call(self, op, **kwargs):
        return rt.session(
            {"session_id": "tb-test", "operation": op, "expected_generation": 1, **kwargs}
        )

    def tb_routes(self):
        return [path for path, _ in self.tb_calls]

    def select_stage(self):
        self.call("confirm_assets", confirmed=True)
        self.call("select_team", team_id="team")

    def bind(self, **extra):
        return self.call(
            "select_agent_task", agent_id="agent", teambition=dict(SELECTION), **extra
        )


class TeambitionSelectionTests(TeambitionFakeMixin, unittest.TestCase):
    # choices: explicit entry, default untouched
    def test_default_choices_never_query_teambition(self):
        result = self.call("choices")
        self.assertNotIn("teambition", result)
        self.assertTrue(result["teambition_entry"]["only_on_request"])
        self.assertEqual(
            result["task_selection_options"], [{"label": "暂不绑定任务", "defer_task": True}]
        )
        self.assertEqual(self.tb_routes(), [])

    def test_choices_lists_projects_then_paged_tasks(self):
        projects = self.call("choices", teambition={})
        self.assertEqual(projects["teambition"]["projects"]["items"], self.tb_projects)
        self.assertTrue(projects["teambition"]["read_only"])
        page1 = self.call("choices", teambition={"project_id": "proj-a", "page_size": 2})
        tasks1 = page1["teambition"]["tasks"]
        self.assertEqual([t["id"] for t in tasks1["items"]], ["tb-1", "tb-2"])
        self.assertEqual(tasks1["nextPageToken"], "2")
        self.assertFalse(tasks1["complete"])
        page2 = self.call(
            "choices", teambition={"project_id": "proj-a", "page_size": 2, "page_token": "2"}
        )
        page3 = self.call(
            "choices", teambition={"project_id": "proj-a", "page_size": 2, "page_token": "4"}
        )
        self.assertEqual([t["id"] for t in page2["teambition"]["tasks"]["items"]], ["tb-3", "tb-4"])
        tasks3 = page3["teambition"]["tasks"]
        self.assertEqual([t["id"] for t in tasks3["items"]], ["tb-5"])
        self.assertIsNone(tasks3["nextPageToken"])
        self.assertTrue(tasks3["complete"])
        self.assertEqual(
            self.tb_calls[1][1], {"team_id": "team", "project_id": "proj-a", "page_size": 2}
        )
        self.assertEqual(self.tb_calls[2][1]["page_token"], "2")

    def test_choices_rejects_invalid_teambition_parameters(self):
        invalid = [
            {"page_token": "2"},
            {"page_size": 50},
            {"project_id": "proj-a", "page_size": 0},
            {"project_id": "proj-a", "page_size": True},
            {"project_id": "proj-a", "page_size": 101},
            {"project_id": "proj-a", "page_token": ""},
            {"project_id": "proj-a", "extra": 1},
            {"project_id": "has space"},
        ]
        for request in invalid:
            with self.subTest(request=request), self.assertRaises(ValueError):
                self.call("choices", teambition=request)
        with self.assertRaises(ValueError):
            self.call("choices", teambition="proj-a")
        with self.assertRaises(ValueError):
            self.call("status", teambition={})
        self.assertEqual(self.tb_routes(), [])

    def test_choices_rejects_repeated_token_and_mixed_projects(self):
        self.tb_repeat_token = True
        with self.assertRaisesRegex(RuntimeError, "repeated the page token"):
            self.call("choices", teambition={"project_id": "proj-a", "page_token": "2"})
        self.tb_repeat_token = False
        self.tb_mix_project = True
        with self.assertRaisesRegex(RuntimeError, "mixes projects"):
            self.call("choices", teambition={"project_id": "proj-a"})

    def test_choices_reports_unconfigured_and_revoked_teambition(self):
        self.tb_configured = False
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self.call("choices", teambition={})
        self.tb_configured, self.tb_revoked = True, True
        with self.assertRaisesRegex(ValueError, "access rejected"):
            self.call("choices", teambition={})

    # binding
    def test_bind_persists_internal_id_with_a_single_remote_call(self):
        self.select_stage()
        result = self.bind()
        task_id = internal_id("proj-a", "tb-1")
        self.assertEqual(result["session"]["state"], "initialized")
        self.assertEqual(result["session"]["generation"], 1)
        self.assertEqual(result["task"]["task_id"], task_id)
        self.assertEqual(result["task"]["source_type"], "external")
        self.assertFalse(result["task"]["remote_changed"])
        self.assertEqual(self.tb_routes(), ["teambition/bind"])
        self.assertEqual(
            self.tb_calls[0][1],
            {"team_id": "team", "agent_id": "agent", "session_id": "tb-test", **SELECTION},
        )
        stored = rt.binding("tb-test")
        self.assertEqual(stored["task_id"], task_id)
        self.assertEqual(stored["source_type"], "external")
        self.assertEqual(stored["external"], result["task"]["external"])
        self.assertEqual(rt.state("tb-test")["task_id"], task_id)

    def test_bind_from_deferred_binding_advances_generation_and_keeps_history(self):
        self.local_tasks = [{"task_id": "local", "agents": [{"agent_id": "agent"}]}]
        self.call("initialize_defaults", confirmed=True, defer_task=True)
        rt.register_child({"session_id": "tb-test", "agent_id": "planning-child"})
        result = self.bind(expected_generation=1)
        self.assertEqual(result["session"]["generation"], 2)
        self.assertNotIn("task_selection_deferred", result["session"])
        self.assertIsNone(rt.binding("tb-test", 1)["task_id"])
        self.assertIsNone(rt.binding("planning-child")["task_id"])
        self.assertEqual(rt.binding("tb-test")["task_id"], result["task"]["task_id"])

    def test_source_generation_blocks_old_binding_until_explicit_reselection(self):
        self.tb_status = {
            "configured": True,
            "default_project_id": "proj-a",
            "association_generation": 1,
            "configuration_revision": 1,
        }
        self.select_stage()
        old = self.bind()["task"]["task_id"]
        self.assertEqual(rt.binding("tb-test")["association_generation"], 1)

        transitions = (
            {
                "configured": True,
                "default_project_id": "proj-b",
                "association_generation": 2,
                "configuration_revision": 2,
            },
            {"configured": False},
            {
                "configured": True,
                "default_project_id": "proj-a",
                "association_generation": 3,
                "configuration_revision": 3,
            },
            {
                "configured": True,
                "default_project_id": "proj-b",
                "association_generation": 4,
                "configuration_revision": 4,
            },
        )
        for status in transitions:
            with self.subTest(status=status):
                self.tb_status = status
                self.tb_calls.clear()
                with self.assertRaisesRegex(ValueError, "TB_"):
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
                with self.assertRaisesRegex(ValueError, "TB_"):
                    rt.run(
                        {
                            "action": "save_v2",
                            "session_id": "tb-test",
                            "generation": 1,
                            "request_id": "old-memory",
                            "messages": [{"role": "user", "content": "new memory"}],
                        }
                    )
                self.assertEqual(self.tb_routes(), [])
                self.assertEqual(self.tb_memory_imports, [])

        self.tb_status = {
            "configured": True,
            "default_project_id": "proj-a",
            "association_generation": 5,
            "configuration_revision": 5,
        }
        self.call("reset", expected_generation=1)
        self.call("confirm_assets", confirmed=True, expected_generation=2)
        self.call("select_team", team_id="team", expected_generation=2)
        rebound = self.call(
            "select_agent_task",
            agent_id="agent",
            teambition=dict(SELECTION),
            expected_generation=2,
        )
        self.assertEqual(rebound["session"]["generation"], 2)
        self.assertEqual(rt.binding("tb-test")["association_generation"], 5)
        self.assertEqual(rt.binding("tb-test")["task_id"], old)
        rt.run(
            {
                "action": "save_v2",
                "session_id": "tb-test",
                "generation": 2,
                "request_id": "new-memory",
                "messages": [{"role": "user", "content": "new memory"}],
            }
        )
        self.assertEqual(self.tb_memory_imports[-1]["task_id"], old)
        self.assertEqual(self.tb_memory_imports[-1]["session_id"], "codex-tb-test-g2")
        self.assertEqual(self.tb_memory_imports[-1]["binding_session_id"], "tb-test")
        self.assertEqual(
            self.tb_memory_imports[-1]["association_generation"], 5
        )

    def test_direct_teambition_id_uses_context_once_without_binding(self):
        task_id = internal_id("proj-a", "tb-1")
        self.tb_links[task_id] = {
            "team_id": "team",
            "agent_id": "agent",
            "project_id": "proj-a",
            "external_id": "tb-1",
            "updated": SELECTION["updated"],
        }
        self.select_stage()
        result = self.call("select_agent_task", agent_id="agent", task_id=task_id)
        self.assertEqual(result["task"]["task_id"], task_id)
        self.assertEqual(self.tb_routes(), ["teambition/context"])
        self.assertEqual(rt.binding("tb-test")["external"]["external_id"], "tb-1")

    def test_unknown_or_foreign_teambition_id_is_rejected_without_state_change(self):
        self.select_stage()
        with self.assertRaisesRegex(ValueError, "access rejected"):
            self.call("select_agent_task", agent_id="agent", task_id=internal_id("x", "y"))
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")
        self.tb_links[internal_id("x", "y")] = {
            "team_id": "team",
            "agent_id": "someone-else",
            "project_id": "proj-a",
            "external_id": "tb-1",
            "updated": SELECTION["updated"],
        }
        with self.assertRaisesRegex(ValueError, "access rejected"):
            self.call("select_agent_task", agent_id="agent", task_id=internal_id("x", "y"))
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")
        with self.assertRaisesRegex(ValueError, "Invalid Teambition task_id"):
            self.call("select_agent_task", agent_id="agent", task_id="task-tb-short")
        with rt.db() as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM bindings").fetchone()[0], 0)

    def test_conflicting_selection_parameters_are_rejected_before_any_call(self):
        self.select_stage()
        stale = {**SELECTION, "updated": "2020-01-01T00:00:00.000Z"}
        for kwargs in (
            {"task_id": "local", "teambition": dict(SELECTION)},
            {"defer_task": True, "teambition": dict(SELECTION)},
            {"teambition": {k: v for k, v in SELECTION.items() if k != "updated"}},
            {"teambition": {**SELECTION, "updated": ""}},
            {"teambition": {**SELECTION, "updated": True}},
            {"teambition": {**SELECTION, "external_id": "has space"}},
            {"teambition": {**SELECTION, "extra": 1}},
        ):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                self.call("select_agent_task", agent_id="agent", **kwargs)
        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")
        with self.assertRaisesRegex(ValueError, "Panel HTTP 409"):
            self.call("select_agent_task", agent_id="agent", teambition=stale)
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")

    def test_bind_response_must_match_requested_scope(self):
        self.select_stage()
        base = self.tb_view(internal_id("proj-a", "tb-1"), self.tb_tasks[0])
        overrides = [
            {**base, "team_id": "other"},
            {**base, "agent_id": "other"},
            {**base, "source_type": "internal"},
            {**base, "task_id": "task-tb-not-hex"},
            {**base, "external": {"provider": "tapd"}},
            {**base, "external": {**base["external"], "external_id": "tb-4"}},
            {**base, "external": {**base["external"], "project_id": "proj-b"}},
        ]
        for override in overrides:
            self.tb_bind_override = override
            with self.subTest(override=override), self.assertRaises(RuntimeError):
                self.bind()
        self.assertEqual(rt.state("tb-test")["state"], "agent_task_select")
        with rt.db() as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM bindings").fetchone()[0], 0)

    def test_reselecting_same_teambition_task_is_idempotent_without_bind(self):
        self.select_stage()
        first = self.bind()
        self.tb_calls.clear()
        again = self.bind(expected_generation=1)
        self.assertEqual(again["session"]["generation"], 1)
        self.assertEqual(again["task"]["task_id"], first["task"]["task_id"])
        self.assertEqual(self.tb_routes(), ["teambition/context"])
        # A stale updated value for the same task still means the same selection.
        self.tb_calls.clear()
        same = self.call(
            "select_agent_task",
            agent_id="agent",
            teambition={**SELECTION, "updated": "x"},
        )
        self.assertEqual(same["task"]["task_id"], first["task"]["task_id"])
        self.assertEqual(self.tb_routes(), ["teambition/context"])

    def test_reselecting_different_teambition_task_is_rejected_without_bind(self):
        self.select_stage()
        self.bind()
        self.tb_calls.clear()
        other = {**SELECTION, "external_id": "tb-2", "updated": "2026-12-17T09:02:00.000Z"}
        with self.assertRaisesRegex(ValueError, "different task is already selected"):
            self.call("select_agent_task", agent_id="agent", teambition=other)
        with self.assertRaisesRegex(ValueError, "already selected"):
            self.call("select_agent_task", agent_id="agent", task_id="task-local-1")
        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(rt.state("tb-test")["generation"], 1)

    def test_local_task_rejects_teambition_reselection_without_bind(self):
        self.local_tasks = [{"task_id": "local", "agents": [{"agent_id": "agent"}]}]
        self.select_stage()
        self.call("select_agent_task", agent_id="agent", task_id="local")
        with self.assertRaisesRegex(ValueError, "different task is already selected"):
            self.bind(expected_generation=1)
        self.assertEqual(self.tb_routes(), [])
        self.assertEqual(rt.binding("tb-test")["task_id"], "local")

    # restore, revocation, subagents
    def test_context_reverifies_on_every_read_and_rejects_revocation(self):
        self.select_stage()
        self.bind()
        self.tb_calls.clear()
        rt.context("tb-test")
        rt.context("tb-test")
        self.assertEqual(self.tb_routes(), ["teambition/context"] * 2)
        before = rt.run({"action": "before", "session_id": "tb-test", "query": "continue"})
        self.assertTrue(before["task"]["remote_changed"] is False)
        self.assertEqual(self.tb_routes(), ["teambition/context"] * 3)
        self.tb_revoked = True
        for call in (
            lambda: rt.context("tb-test"),
            lambda: rt.binding("tb-test"),
            lambda: rt.run({"action": "before", "session_id": "tb-test", "query": "x"}),
            lambda: rt.run({"action": "context", "session_id": "tb-test"}),
        ):
            with self.assertRaisesRegex(ValueError, "Teambition access rejected"):
                call()
        status = rt.run({"action": "session", "session_id": "tb-test", "operation": "status"})
        self.assertEqual(status["session"]["task_id"], internal_id("proj-a", "tb-1"))

    def test_reset_unbinds_and_restores_plain_task_flow_without_teambition(self):
        self.select_stage()
        self.bind()
        self.tb_revoked = True
        result = self.call("reset")
        self.assertEqual(result["session"]["state"], "asset_confirm")
        self.assertEqual(result["session"]["generation"], 2)
        self.assertIsNone(result["session"]["task_id"])
        self.tb_calls.clear()
        self.local_tasks = []
        self.call("initialize_defaults", confirmed=True, expected_generation=2)
        self.assertEqual(self.tb_routes(), [])
        self.assertIsNone(rt.binding("tb-test")["task_id"])
        # History keeps the external mapping even though its grant is now revoked.
        self.assertEqual(rt.raw_binding("tb-test", 1)["source_type"], "external")

    def test_subagent_inherits_teambition_binding_with_one_query_and_stays_read_only(self):
        self.select_stage()
        self.bind()
        self.tb_calls.clear()
        child = rt.register_child({"session_id": "tb-test", "agent_id": "tb-child"})
        self.assertEqual(self.tb_routes(), ["teambition/context"])
        self.assertTrue(child["session"]["is_subagent"])
        self.assertEqual(child["task"]["source_type"], "external")
        self.assertEqual(rt.binding("tb-child")["task_id"], internal_id("proj-a", "tb-1"))
        with self.assertRaisesRegex(ValueError, "Subagent inherits"):
            rt.session(
                {
                    "session_id": "tb-child",
                    "operation": "select_agent_task",
                    "expected_generation": 1,
                    "agent_id": "agent",
                    "task_id": "local",
                }
            )
        with self.assertRaisesRegex(ValueError, "read-only"):
            rt.run(
                {
                    "action": "task",
                    "operation": "update",
                    "session_id": "tb-child",
                    "request_id": "child-write",
                    "expected_revision": 0,
                    "title": "x",
                }
            )

    def test_remote_change_is_surfaced_from_context(self):
        self.select_stage()
        self.bind()
        self.tb_tasks[0]["updated"] = "2026-12-18T00:00:00.000Z"
        self.tb_tasks[0]["content"] = "Changed in Teambition"
        task = rt.context("tb-test")["task"]
        self.assertTrue(task["remote_changed"])
        self.assertEqual(task["description"], "Changed in Teambition")
        self.assertEqual(task["external"]["updated"], "2026-12-18T00:00:00.000Z")

    # manage_project_task boundary
    def test_task_get_uses_the_unified_issue_and_keeps_external_flags(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        self.tb_calls.clear()
        read = rt.run({"action": "task", "operation": "get", "session_id": "tb-test"})
        self.assertEqual(read["task_id"], bound)
        self.assertTrue(read["read_only"])
        self.assertTrue(read["untrusted_content"])
        self.assertEqual(self.tb_routes(), ["teambition/issue"])
        self.assertEqual(self.tb_calls[-1][1]["operation"], "get")
        self.assertEqual(self.tb_calls[-1][1]["task_id"], bound)
        self.assertIn("work_item", read)
        self.assertIn("trace", read)

    def test_local_writes_cannot_reference_teambition_tasks(self):
        self.local_tasks = [{"task_id": "local", "agents": [{"agent_id": "agent"}]}]
        self.select_stage()
        self.call("select_agent_task", agent_id="agent", task_id="local")
        external = internal_id("proj-a", "tb-1")
        self.tb_calls.clear()
        for request in (
            {
                "operation": "update",
                "request_id": "w1",
                "expected_revision": 0,
                "task_id": "local",
                "issue": {"blocked_by": [external]},
            },
            {
                "operation": "create",
                "request_id": "w2",
                "title": "x",
                "issue": {"parent_id": external},
            },
            {"operation": "list", "parent_id": external},
        ):
            with self.subTest(request=request), self.assertRaisesRegex(
                TaskRequestRejected, "cannot use a Teambition"
            ):
                rt.run({"action": "task", "session_id": "tb-test", **request})
        self.assertEqual(self.tb_routes(), [])

    def test_claim_requires_prepare_and_carries_expected_revision(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        self.tb_calls.clear()
        with self.assertRaisesRegex(TaskRequestRejected, "Prepare the work item"):
            rt.run(
                {
                    "action": "task",
                    "operation": "claim",
                    "session_id": "tb-test",
                    "request_id": "claim-0",
                    "expected_revision": 0,
                }
            )
        prepared = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-1",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "验收通过", "done": False}],
                },
            }
        )
        self.assertEqual(prepared["work_item"]["revision"], 0)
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
        self.assertEqual(claimed["work_item"]["assignee_agent_id"], "agent")
        claim_body = [body for op, body in self.tb_operations if op == "claim"][-1]
        self.assertEqual(claim_body["request_id"], "claim-1")
        self.assertEqual(claim_body["expected_revision"], 0)
        self.assertEqual(claim_body["task_id"], bound)

    def test_release_forwards_reason_and_rejects_it_on_other_operations(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-1",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "验收通过", "done": False}],
                },
            }
        )
        rt.run(
            {
                "action": "task",
                "operation": "claim",
                "session_id": "tb-test",
                "request_id": "claim-1",
                "expected_revision": 0,
            }
        )
        with self.assertRaisesRegex(TaskRequestRejected, "TB_INVALID_REASON"):
            rt.run(
                {
                    "action": "task",
                    "operation": "claim",
                    "session_id": "tb-test",
                    "request_id": "claim-2",
                    "expected_revision": 1,
                    "reason": "not allowed here",
                }
            )
        with self.assertRaisesRegex(TaskRequestRejected, "TB_INVALID_REASON"):
            rt.run(
                {
                    "action": "task",
                    "operation": "release",
                    "session_id": "tb-test",
                    "request_id": "release-0",
                    "expected_revision": 1,
                    "reason": "   ",
                }
            )
        max_length_reason = "  " + ("交接" * 249) + "原因  "
        released = rt.run(
            {
                "action": "task",
                "operation": "release",
                "session_id": "tb-test",
                "request_id": "release-1",
                "expected_revision": 1,
                "reason": max_length_reason,
            }
        )
        self.assertIsNone(released["claim"])
        release_body = [body for op, body in self.tb_operations if op == "release"][-1]
        self.assertEqual(release_body["reason"], max_length_reason.strip())
        self.assertEqual(release_body["task_id"], bound)
        # Both refused requests were rejected before any Panel call.
        self.assertEqual([op for op, _ in self.tb_operations].count("release"), 1)

    def test_create_subtask_then_add_dependency_with_latest_revision(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        self.tb_write_enabled = True
        self.tb_dependency_enabled = True
        created = rt.run(
            {
                "action": "task",
                "operation": "create",
                "session_id": "tb-test",
                "request_id": "create-sub-1",
                "title": "Subtask",
                "teambition": {"project_id": "proj-a"},
                "issue": {"parent_id": bound, "stage": "todo"},
            }
        )
        subtask = created["task_id"]
        self.assertEqual(created["issue"]["parent_id"], bound)
        prepared = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "task_id": subtask,
                "request_id": "prepare-sub-1",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "子任务完成", "done": False}],
                },
            }
        )
        latest = rt.run(
            {"action": "task", "operation": "get", "session_id": "tb-test", "task_id": subtask}
        )
        self.assertEqual(latest["work_item"]["revision"], prepared["work_item"]["revision"])
        request = {
            "action": "task",
            "operation": "dependency",
            "session_id": "tb-test",
            "request_id": "dependency-1",
            "task_id": subtask,
            "expected_revision": latest["work_item"]["revision"],
            "teambition": {"updated": latest["external"]["updated"]},
            "issue": {"blocked_by": [bound]},
        }
        dependency = rt.run(dict(request))
        self.assertEqual(dependency["issue"]["blocked_by"], [bound])
        self.assertEqual(
            dependency["work_item"]["revision"],
            latest["work_item"]["revision"] + 1,
        )
        body = self.tb_dependency_writes[-1]
        self.assertEqual(body["expected_revision"], latest["work_item"]["revision"])
        self.assertEqual(body["teambition"]["updated"], latest["external"]["updated"])

        retried = rt.run(dict(request))
        self.assertEqual(
            retried["work_item"]["revision"], dependency["work_item"]["revision"]
        )
        self.assertEqual(len(self.tb_dependency_writes), 1)

    def test_create_and_update_reject_blocked_by_before_the_panel_call(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        self.tb_write_enabled = True
        self.tb_calls.clear()
        for operation, request in (
            (
                "create",
                {
                    "request_id": "create-blocked-1",
                    "title": "x",
                    "teambition": {"project_id": "proj-a"},
                    "issue": {"blocked_by": [bound]},
                },
            ),
            (
                "update",
                {
                    "request_id": "update-blocked-1",
                    "expected_revision": 0,
                    "teambition": {"updated": SELECTION["updated"]},
                    "issue": {"blocked_by": [bound]},
                },
            ),
        ):
            with self.subTest(operation=operation), self.assertRaisesRegex(
                TaskRequestRejected, "TB_DEPENDENCY_REQUIRES_OPERATION"
            ):
                rt.run(
                    {"action": "task", "operation": operation, "session_id": "tb-test", **request}
                )
        self.assertNotIn("teambition/issue", self.tb_routes())

    def test_dependency_requires_the_remote_version(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        self.tb_write_enabled = True
        self.tb_dependency_enabled = True
        self.tb_calls.clear()
        with self.assertRaisesRegex(TaskRequestRejected, "TB_REMOTE_VERSION_REQUIRED"):
            rt.run(
                {
                    "action": "task",
                    "operation": "dependency",
                    "session_id": "tb-test",
                    "request_id": "dependency-no-version",
                    "task_id": bound,
                    "expected_revision": 0,
                    "issue": {"blocked_by": [bound]},
                }
            )
        self.assertNotIn("teambition/issue", self.tb_routes())

    def test_complete_requires_every_acceptance_item_and_reports_writeback(self):
        self.select_stage()
        self.bind()
        prepared = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-1",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [
                        {"text": "A", "done": False},
                        {"text": "B", "done": False},
                    ],
                },
            }
        )
        revision = prepared["work_item"]["revision"]
        with self.assertRaisesRegex(TaskRequestRejected, "must be done"):
            rt.run(
                {
                    "action": "task",
                    "operation": "complete",
                    "session_id": "tb-test",
                    "request_id": "complete-0",
                    "expected_revision": revision,
                    "issue": {
                        "acceptance": [{"text": "A", "done": False}],
                        "evidence": "sha256:test",
                    },
                }
            )
        completed = rt.run(
            {
                "action": "task",
                "operation": "complete",
                "session_id": "tb-test",
                "request_id": "complete-1",
                "expected_revision": revision,
                "issue": {
                    "acceptance": [
                        {"text": "A", "done": True},
                        {"text": "B", "done": True},
                    ],
                    "evidence": "sha256:test",
                },
            }
        )
        self.assertEqual(completed["acceptance"]["writeback"]["state"], "disabled")
        # complete closes the local execution stage; the Teambition business
        # status stays open until a person changes it in Teambition.
        self.assertEqual(completed["work_item"]["stage"], "done")
        self.assertFalse(completed["external"]["is_done"])
        complete_body = [body for op, body in self.tb_operations if op == "complete"][-1]
        self.assertEqual(complete_body["expected_revision"], revision)
        self.assertEqual(complete_body["issue"]["evidence"], "sha256:test")
        self.tb_write_enabled = True
        self.tb_write_state = "applied"
        second = internal_id("proj-a", "tb-2")
        rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "task_id": second,
                "request_id": "prepare-2",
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
                "task_id": second,
                "request_id": "claim-2",
                "expected_revision": 0,
            }
        )
        applied = rt.run(
            {
                "action": "task",
                "operation": "complete",
                "session_id": "tb-test",
                "request_id": "complete-2",
                "task_id": second,
                "expected_revision": 1,
                "issue": {
                    "acceptance": [
                        {"text": "A", "done": True},
                    ],
                    "evidence": "sha256:test",
                },
            }
        )
        self.assertEqual(applied["acceptance"]["writeback"]["state"], "applied")

    def test_update_carries_revision_and_remote_version_without_auto_retry(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        self.tb_write_enabled = True
        prepared = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-1",
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "A", "done": False}],
                },
            }
        )
        updated = rt.run(
            {
                "action": "task",
                "operation": "update",
                "session_id": "tb-test",
                "request_id": "update-1",
                "expected_revision": prepared["work_item"]["revision"],
                "teambition": {"updated": SELECTION["updated"]},
                "title": "New title",
            }
        )
        self.assertEqual(updated["title"], "New title")
        update_body = [body for op, body in self.tb_operations if op == "update"][-1]
        self.assertEqual(update_body["expected_revision"], 0)
        self.assertEqual(update_body["teambition"]["updated"], SELECTION["updated"])
        self.assertEqual(update_body["task_id"], bound)

        self.tb_tasks[0]["updated"] = "2026-12-19T00:00:00.000Z"
        with self.assertRaisesRegex(ValueError, "TB_REMOTE_CHANGED"):
            rt.run(
                {
                    "action": "task",
                    "operation": "update",
                    "session_id": "tb-test",
                    "request_id": "update-2",
                    "expected_revision": updated["work_item"]["revision"],
                    "teambition": {"updated": SELECTION["updated"]},
                    "title": "Stale title",
                }
            )
        # The retry is forwarded to the Panel, which re-authenticates and rejects
        # the same stale intent again without applying a second write.
        self.assertEqual(
            [op for op, _ in self.tb_operations].count("update"), 2
        )
        self.assertEqual(
            self.tb_work[bound]["revision"], updated["work_item"]["revision"]
        )
        # Teambition writes bypass the local once() ledger: no cached view can be
        # returned without the Panel re-authenticating and reconciling the retry.
        with rt.db() as conn:
            self.assertEqual(
                conn.execute("SELECT count(*) FROM writes").fetchone()[0], 0
            )

    def test_comment_retry_reaches_the_server_for_reconciliation(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        self.tb_write_enabled = True
        self.tb_issue_error = ("comment", "TB_WRITE_INDETERMINATE")
        self.tb_commit_before_error = True
        request = {
            "action": "task",
            "operation": "comment",
            "session_id": "tb-test",
            "request_id": "comment-1",
            "expected_revision": 0,
            "body": "progress",
        }
        with self.assertRaisesRegex(RuntimeError, "TB_WRITE_INDETERMINATE"):
            rt.run(dict(request))
        self.tb_issue_error = None
        retried = rt.run(dict(request))
        self.assertEqual(len(retried["issue"]["comments"]), 1)
        self.assertEqual(
            [op for op, _ in self.tb_operations].count("comment"), 2
        )
        with self.assertRaisesRegex(ValueError, "TB_REQUEST_ID_REUSED"):
            rt.run({**request, "body": "different intent"})
        self.assertEqual(len(self.tb_comments[bound]), 1)

    def test_images_travel_with_description_parts_and_report_remote_state(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        self.tb_write_enabled = True
        png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 16).decode()
        result = rt.run(
            {
                "action": "task",
                "operation": "update",
                "session_id": "tb-test",
                "request_id": "image-1",
                "expected_revision": 0,
                "images": [{"name": "shot.png", "data_base64": png}],
                "description_parts": [
                    {"text": "before"},
                    {"image": 1, "alt": "shot"},
                    {"text": "after"},
                ],
            }
        )
        body = [item for op, item in self.tb_operations if op == "update"][-1]
        self.assertEqual(body["images"][0]["name"], "shot.png")
        self.assertIn("data_base64", body["images"][0])
        self.assertEqual(body["description_parts"][1], {"image": 1, "alt": "shot"})
        self.assertEqual(result["attachments"]["remote"][0]["state"], "disabled")
        self.assertIn("/api/v1/task/%s/attachments/" % bound, result["description"])

    def test_teambition_list_pages_and_all_walks_to_the_end(self):
        self.select_stage()
        self.bind()
        page = rt.run(
            {
                "action": "task",
                "operation": "list",
                "session_id": "tb-test",
                "teambition": {"project_id": "proj-a"},
                "page_size": 2,
            }
        )
        self.assertEqual(
            [item["external"]["external_id"] for item in page["items"]],
            ["tb-1", "tb-2"],
        )
        self.assertEqual(page["nextPageToken"], "2")
        second = rt.run(
            {
                "action": "task",
                "operation": "list",
                "session_id": "tb-test",
                "teambition": {"project_id": "proj-a"},
                "page_size": 2,
                "page_token": "2",
            }
        )
        self.assertEqual(
            [item["external"]["external_id"] for item in second["items"]],
            ["tb-3", "tb-4"],
        )
        everything = rt.run(
            {
                "action": "task",
                "operation": "list",
                "session_id": "tb-test",
                "teambition": {"project_id": "proj-a"},
                "page_size": 2,
                "all": True,
            }
        )
        self.assertEqual(len(everything["items"]), 5)
        self.assertIsNone(everything["nextPageToken"])
        with self.assertRaisesRegex(TaskRequestRejected, "TB_OFFSET_UNSUPPORTED"):
            rt.run(
                {
                    "action": "task",
                    "operation": "list",
                    "session_id": "tb-test",
                    "teambition": {"project_id": "proj-a"},
                    "offset": 0,
                }
            )

    def test_trace_and_session_binding_are_recorded_for_the_bound_session(self):
        self.select_stage()
        self.bind()
        self.assertEqual(self.tb_calls[0][1]["session_id"], "tb-test")
        self.tb_calls.clear()
        rt.context("tb-test")
        self.assertEqual(self.tb_calls[0][1]["session_id"], "tb-test")
        self.tb_calls.clear()
        trace = rt.run(
            {"action": "task", "operation": "trace", "session_id": "tb-test"}
        )
        self.assertEqual(self.tb_routes(), ["teambition/trace"])
        self.assertEqual(trace["sessions"][0]["session_id"], "tb-test")

    def test_bound_session_capture_keeps_the_internal_teambition_task_id(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        rt.save(
            {
                "session_id": "tb-test",
                "generation": 1,
                "request_id": "save-1",
                "messages": [
                    {"role": "user", "content": "继续"},
                    {"role": "assistant", "content": "完成"},
                ],
            }
        )
        payload = self.tb_memory_imports[-1]
        self.assertTrue(payload["session_id"].startswith("codex-tb-test-g1"))
        self.assertEqual(payload["messages"][1]["content"], "完成")
        self.assertEqual(payload["task_id"], bound)
        self.assertEqual(self.tb_skill_archives[-1]["task_id"], bound)

    def test_bound_session_recall_scopes_l0_l1_by_task(self):
        self.select_stage()
        bound = self.bind()["task"]["task_id"]
        rt.recall("tb-test", "依赖")
        self.assertTrue(self.tb_memory_searches)
        self.assertTrue(
            all(item.get("task_id") == bound for item in self.tb_memory_searches)
        )
        self.assertTrue(
            all(
                item.get("task_id") == bound
                for item in self.tb_memory_layers
                if item["layer"] in ("L0", "L1")
            )
        )
        self.assertTrue(
            all(
                "task_id" not in item
                for item in self.tb_memory_layers
                if item["layer"] in ("L2", "L3")
            )
        )

    def test_unbound_session_recall_keeps_agent_scope(self):
        self.select_stage()
        self.call("select_agent_task", agent_id="agent", defer_task=True)
        rt.recall("tb-test", "依赖")
        self.assertTrue(self.tb_memory_searches)
        self.assertTrue(
            all("task_id" not in item for item in self.tb_memory_searches)
        )

    def test_trace_and_local_list_work_while_teambition_is_disabled(self):
        self.select_stage()
        self.bind()
        self.tb_configured = False
        self.tb_calls.clear()
        trace = rt.run(
            {"action": "task", "operation": "trace", "session_id": "tb-test"}
        )
        self.assertFalse(trace["teambition_enabled"])
        self.assertEqual(trace["sessions"][0]["session_id"], "tb-test")
        self.assertEqual(self.tb_routes(), ["teambition/trace"])
        self.tb_calls.clear()
        listing = rt.run(
            {"action": "task", "operation": "list", "session_id": "tb-test"}
        )
        self.assertEqual(listing["items"], [])
        self.assertEqual(self.tb_routes(), [])

    def test_write_disabled_keeps_local_records_but_never_reports_sync(self):
        self.select_stage()
        self.bind()
        self.tb_write_enabled = False
        prepared = rt.run(
            {
                "action": "task",
                "operation": "prepare",
                "session_id": "tb-test",
                "request_id": "prepare-1",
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
                "request_id": "claim-1",
                "expected_revision": prepared["work_item"]["revision"],
            }
        )
        completed = rt.run(
            {
                "action": "task",
                "operation": "complete",
                "session_id": "tb-test",
                "request_id": "complete-1",
                "expected_revision": prepared["work_item"]["revision"] + 1,
                "issue": {
                    "acceptance": [{"text": "A", "done": True}],
                    "evidence": "sha256:test",
                },
            }
        )
        self.assertEqual(completed["acceptance"]["writeback"]["state"], "disabled")
        with self.assertRaisesRegex(ValueError, "TB_WRITE_DISABLED"):
            rt.run(
                {
                    "action": "task",
                    "operation": "update",
                    "session_id": "tb-test",
                    "request_id": "update-1",
                    "expected_revision": completed["work_item"]["revision"],
                    "title": "x",
                }
            )

    def test_local_task_selection_unchanged(self):
        self.local_tasks = [{"task_id": "local", "agents": [{"agent_id": "agent"}]}]
        self.select_stage()
        result = self.call("select_agent_task", agent_id="agent", task_id="local")
        self.assertEqual(result["task"]["task_id"], "local")
        self.assertNotIn("source_type", rt.binding("tb-test"))
        self.assertEqual(self.tb_routes(), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
