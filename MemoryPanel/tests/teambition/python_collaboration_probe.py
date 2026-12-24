"""Real Panel harness + real MCP stdio collaboration probe.

Starts a write-enabled Teambition harness (real Panel routes and the real Core
query module, simulated official MCP), then drives the installed Python MCP
server over stdio through create, update, comment, prepare, claim, complete,
trace, idempotent retry and lost-response reconciliation.

usage:
  python3 MemoryPanel/tests/teambition/python_collaboration_probe.py [--keep]

The probe prints one JSON summary and exits 1 when any check fails. It never
contacts a real Teambition account, team asset or external service.
"""

import base64
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request

REPO = Path(__file__).resolve().parents[3]
MEMORY_PANEL = REPO / "MemoryPanel"
HARNESS = MEMORY_PANEL / "tests" / "teambition" / "harness.ts"
PNG = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 16).decode()

LAUNCHER = r"""
import { pathToFileURL } from 'node:url';
const out = process.argv[2];
const harnessPath = process.argv[3];
const { createTeambitionHarness, taskFixture } = await import(pathToFileURL(harnessPath).href);
const harness = createTeambitionHarness({
  scopes: [{
    teamId: 'team-a',
    organizationId: 'org-a',
    projectIds: ['project-a'],
    statusMap: {
      'status-todo': 'todo',
      'status-in-progress': 'in_progress',
      'status-done': 'done',
    },
  }],
  sharedTasks: [
    taskFixture({ id: 'task-shared', content: 'Shared task title', note: 'Shared task body' }),
    taskFixture({ id: 'task-beta', content: 'Beta two' }),
    taskFixture({ id: 'task-alpha', content: 'Alpha one' }),
    taskFixture({ id: 'task-alpha-2', content: 'Alpha three' }),
  ],
  writeEnabled: true,
  dependencyWriteEnabled: true,
  attachmentWriteEnabled: true,
});
const issueCalls: Array<{
  request: Record<string, unknown>;
  response: { items?: unknown[]; nextPageToken?: string | null } | null;
}> = [];
// Hono middleware registered after the routes never runs, so observe the
// requests by wrapping the app's fetch entry point before the server starts.
const appFetch = harness.app.fetch.bind(harness.app);
harness.app.fetch = (async (request: Request, ...rest: unknown[]) => {
  if (!new URL(request.url).pathname.endsWith('/teambition/issue')) {
    return appFetch(request, ...rest);
  }
  let parsedRequest: Record<string, unknown> = {};
  try {
    parsedRequest = await request.clone().json();
  } catch {
    // Ignore non-JSON bodies; the route still validates them.
  }
  const response = await appFetch(request, ...rest);
  let data: { items?: unknown[]; nextPageToken?: string | null } | null = null;
  try {
    const payload = await response.clone().json();
    data = payload?.data ?? null;
  } catch {
    // Non-JSON responses are recorded as null; assertions fail closed.
  }
  issueCalls.push({ request: parsedRequest, response: data });
  return response;
}) as typeof harness.app.fetch;
harness.app.post('/harness/control', async (c) => {
  const body = await c.req.json();
  if (body.action === 'fail') {
    harness.failNext.set(String(body.tool), body.mode);
    return c.json({ ok: true });
  }
  if (body.action === 'state') {
    const writes = harness.mcpCalls
      .filter((call) =>
        /^teambition\.task\.(create|update|update-status|comment|dependency-create|attachment-upload)$/.test(
          call.tool,
        ),
      )
      .map((call) => call.tool);
    const comments = [...harness.comments.entries()].map(([taskId, items]) => ({
      taskId,
      items: items.map((item) => ({ id: item.id, content: item.content })),
    }));
    return c.json({ writes, comments });
  }
  if (body.action === 'requests') return c.json({ requests });
  if (body.action === 'issue_calls') return c.json({ issueCalls });
  if (body.action === 'sessions') {
    const store = (harness.service.collaboration as any).store;
    return c.json({
      sessions: store.listSessions(body.taskId, body.userId, body.agentId),
    });
  }
  return c.json({ ok: false });
});
const server = await harness.startServer({ connectionFile: out, authorize: ['a', 'b'] });
console.log(JSON.stringify({ event: 'listening', base_url: server.baseUrl }));
process.on('SIGTERM', async () => {
  await harness.closeServer();
  harness.dispose();
  process.exit(0);
});
"""


def pick(data, path):
    value = data
    for part in path:
        value = value.get(part) if isinstance(value, dict) else None
    return value


def revision(view):
    work_item = view.get("work_item") if isinstance(view, dict) else None
    return work_item.get("revision", 0) if isinstance(work_item, dict) else 0


def start_harness(directory):
    launcher = directory / "launch.mts"
    launcher.write_text(LAUNCHER, encoding="utf-8")
    connection_path = directory / "connection.json"
    process = subprocess.Popen(
        ["npx", "tsx", str(launcher), str(connection_path), str(HARNESS)],
        cwd=MEMORY_PANEL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    deadline = time.time() + 120
    while time.time() < deadline:
        if connection_path.exists():
            try:
                connection = json.loads(connection_path.read_text(encoding="utf-8"))
            except ValueError:
                connection = None
            if connection and connection.get("base_url"):
                return process, connection
        if process.poll() is not None:
            raise RuntimeError("harness exited: " + (process.stderr.read() or ""))
        time.sleep(0.2)
    raise RuntimeError("harness did not write the connection file")


class McpStdio:
    def __init__(self, server_dir, project_key, config_dir, state_dir):
        env = {
            **os.environ,
            "TENCENT_MEMORY_CONFIG_DIR": config_dir,
            "TENCENT_MEMORY_STATE_DIR": state_dir,
            "PYTHONPATH": server_dir,
            "PYTHONUNBUFFERED": "1",
        }
        self.process = subprocess.Popen(
            [sys.executable, str(Path(server_dir) / "server.py"), project_key],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        self.next_id = 1
        self.rpc(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "python-collaboration-probe", "version": "1"},
            },
        )

    def rpc(self, method, params=None):
        request = {"jsonrpc": "2.0", "id": self.next_id, "method": method}
        self.next_id += 1
        if params is not None:
            request["params"] = params
        self.process.stdin.write(json.dumps(request) + "\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError("MCP server closed: " + (self.process.stderr.read() or ""))
        return json.loads(line)

    def call(self, name, arguments):
        response = self.rpc("tools/call", {"name": name, "arguments": arguments})
        result = response.get("result") or {}
        text = (result.get("content") or [{}])[0].get("text", "")
        if result.get("isError"):
            return {"ok": False, "error": text}
        try:
            return {"ok": True, "data": json.loads(text)}
        except ValueError:
            return {"ok": False, "error": "non-json result: " + text}

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()


def main():
    keep = "--keep" in sys.argv
    directory = Path(tempfile.mkdtemp(prefix="tb-collab-probe-"))
    harness_process = None
    mcp = None
    steps = []
    failures = []
    notes = []

    def step(name, response, **fields):
        entry = {"step": name, "ok": response["ok"]}
        if response["ok"]:
            for key, path in fields.items():
                entry[key] = pick(response["data"], path)
        else:
            entry["error"] = response["error"]
        steps.append(entry)
        return response

    def check(label, condition, detail=None):
        if not condition:
            failures.append({"check": label, "detail": detail})

    try:
        harness_process, connection = start_harness(directory)
        base_url = connection["base_url"]

        def control(payload):
            request = urllib.request.Request(
                base_url + "/harness/control",
                data=json.dumps(payload).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(request, timeout=10) as response:
                return json.load(response)

        def write_counts():
            return control({"action": "state"})["writes"]

        def comment_contents():
            state = control({"action": "state"})
            return [
                item["content"]
                for group in state["comments"]
                for item in group["items"]
            ]

        profile = connection["users"]["a"]
        state_dir = str(directory / "state" / "a")
        os.makedirs(state_dir, exist_ok=True)
        mcp = McpStdio(
            connection["python_adapter"]["server_dir"],
            profile["project_key"],
            connection["config_dir"],
            state_dir,
        )
        session_id = "probe-collab-a"

        def call(name, arguments):
            return mcp.call(name, {"session_id": session_id, **arguments})

        call(
            "project_session",
            {
                "session_id": session_id,
                "operation": "confirm_assets",
                "expected_generation": 1,
                "confirmed": True,
            },
        )
        call(
            "project_session",
            {
                "session_id": session_id,
                "operation": "select_team",
                "expected_generation": 1,
                "team_id": connection["team_id"],
            },
        )
        shared = next(
            task
            for task in connection["tasks"][profile["tb_user_id"]]
            if task["id"] == "task-shared"
        )
        bind = call(
            "project_session",
            {
                "session_id": session_id,
                "operation": "select_agent_task",
                "expected_generation": 1,
                "agent_id": profile["agent_id"],
                "teambition": {
                    "project_id": connection["project_id"],
                    "external_id": shared["id"],
                    "updated": shared["updated"],
                },
            },
        )
        step("bind", bind, state=("session", "state"), task_id=("task", "task_id"))
        bound_id = bind["data"]["task"]["task_id"] if bind["ok"] else None
        check(
            "bind initializes the session",
            bind["ok"] and bind["data"]["session"]["state"] == "initialized",
            bind.get("error"),
        )

        create = call(
            "manage_project_task",
            {
                "operation": "create",
                "request_id": "probe-create-1",
                "title": "Probe created task",
                "teambition": {"project_id": connection["project_id"]},
                "issue": {"stage": "todo"},
                "images": [{"name": "shot.png", "data_base64": PNG}],
                "description_parts": [
                    {"text": "before"},
                    {"image": 1, "alt": "shot"},
                    {"text": "after"},
                ],
            },
        )
        step(
            "create",
            create,
            task_id=("task_id",),
            title=("title",),
            remote=("attachments", "remote"),
            description=("description",),
        )
        created = create["data"] if create["ok"] else {}
        created_id = created.get("task_id")
        check("create returns the internal task id", bool(created_id), create.get("error"))
        check(
            "create uploads the image and returns the local view",
            bool(created_id)
            and bool(created.get("attachments", {}).get("remote"))
            and created["attachments"]["remote"][0]["state"] == "applied"
            and "/attachments/" in created.get("description", ""),
            created.get("attachments"),
        )

        prepared = call(
            "manage_project_task",
            {
                "operation": "prepare",
                "request_id": "probe-prepare-1",
                "task_id": created_id,
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "验收通过", "done": False}],
                },
            },
        )
        step("prepare", prepared, revision=("work_item", "revision"))
        check(
            "the first prepare creates revision 0 without a version field",
            prepared["ok"] and prepared["data"]["work_item"]["revision"] == 0,
            prepared.get("error"),
        )

        stale_claim = call(
            "manage_project_task",
            {
                "operation": "claim",
                "request_id": "probe-claim-stale",
                "task_id": created_id,
                "expected_revision": 99,
            },
        )
        step("stale_claim", stale_claim)
        after_stale_claim = call(
            "manage_project_task", {"operation": "get", "task_id": created_id}
        )
        check(
            "a stale claim is rejected and leaves no claim",
            not stale_claim["ok"]
            and "TB_REVISION_CONFLICT" in stale_claim["error"]
            and after_stale_claim["ok"]
            and after_stale_claim["data"]["claim"] is None,
            {"error": stale_claim.get("error"), "claim": after_stale_claim.get("data", {}).get("claim")},
        )

        claimed = call(
            "manage_project_task",
            {
                "operation": "claim",
                "request_id": "probe-claim-1",
                "task_id": created_id,
                "expected_revision": revision(prepared["data"] if prepared["ok"] else {}),
                "teambition": {
                    "updated": pick(prepared["data"], ("external", "updated"))
                },
            },
        )
        step(
            "claim",
            claimed,
            agent=("claim", "agent_id"),
            revision=("work_item", "revision"),
        )
        check(
            "claim assigns the current Agent and advances the revision",
            claimed["ok"]
            and claimed["data"]["claim"]["agent_id"] == profile["agent_id"]
            and claimed["data"]["work_item"]["revision"] == 1,
            claimed.get("error"),
        )
        claim_request = next(
            (
                entry["request"]
                for entry in control({"action": "issue_calls"})["issueCalls"]
                if entry["request"].get("request_id") == "probe-claim-1"
            ),
            {},
        )
        check(
            "claim records the claimant without accepting a caller-supplied person id",
            claimed["ok"]
            and claimed["data"]["execution"]["claimant"] == {
                "agent_id": profile["agent_id"],
                "tb_user_id": profile["tb_user_id"],
                "assignment": {"state": "applied"},
                "start_date_assignment": {
                    "state": "applied",
                    "value": claimed["data"]["claim"]["claimed_at"],
                },
            }
            and claimed["data"]["external"]["executor_id"] == profile["tb_user_id"]
            and claimed["data"]["external"]["start_date"]
            == claimed["data"]["claim"]["claimed_at"]
            and not any(
                key in claim_request
                for key in ("executor_id", "executorId", "tb_user_id", "user_id")
            )
            and claim_request.get("teambition", {}).get("updated")
            == pick(prepared["data"], ("external", "updated")),
            {
                "claimant": claimed.get("data", {}).get("execution", {}).get("claimant"),
                "executor_id": claimed.get("data", {}).get("external", {}).get("executor_id"),
                "start_date": claimed.get("data", {}).get("external", {}).get("start_date"),
                "request": claim_request,
            },
        )

        comments_before_stale = len(comment_contents())
        stale_comment = call(
            "manage_project_task",
            {
                "operation": "comment",
                "request_id": "probe-comment-stale",
                "task_id": created_id,
                "expected_revision": 0,
                "body": "stale comment",
            },
        )
        step("stale_comment", stale_comment)
        check(
            "a stale comment is rejected without writing",
            not stale_comment["ok"]
            and "TB_REVISION_CONFLICT" in stale_comment["error"]
            and len(comment_contents()) == comments_before_stale,
            {"error": stale_comment.get("error"), "comments": comment_contents()},
        )

        comment = call(
            "manage_project_task",
            {
                "operation": "comment",
                "request_id": "probe-comment-1",
                "task_id": created_id,
                "expected_revision": revision(claimed["data"] if claimed["ok"] else {}),
                "body": "probe comment",
            },
        )
        step("comment", comment)
        check(
            "comment reaches the simulated Teambition without changing the revision",
            comment["ok"]
            and any("probe comment" in text for text in comment_contents())
            and comment["data"]["work_item"]["revision"] == 1,
            comment.get("error"),
        )

        subtask = call(
            "manage_project_task",
            {
                "operation": "create",
                "request_id": "probe-create-subtask-1",
                "title": "Probe subtask",
                "teambition": {"project_id": connection["project_id"]},
                "issue": {"parent_id": bound_id, "stage": "todo"},
            },
        )
        step("create_subtask", subtask, task_id=("task_id",), parent=("issue", "parent_id"))
        subtask_id = subtask["data"]["task_id"] if subtask["ok"] else None
        check(
            "create_subtask returns the internal parent task id",
            subtask["ok"] and subtask["data"]["issue"]["parent_id"] == bound_id,
            {"error": subtask.get("error"), "parent": subtask.get("data", {}).get("issue", {}).get("parent_id")},
        )
        subtask_prepared = call(
            "manage_project_task",
            {
                "operation": "prepare",
                "request_id": "probe-prepare-subtask-1",
                "task_id": subtask_id,
                "issue": {
                    "kind": "enhancement",
                    "triage": "ready-for-agent",
                    "stage": "todo",
                    "acceptance": [{"text": "子任务验收通过", "done": False}],
                },
            },
        )
        step(
            "prepare_subtask",
            subtask_prepared,
            revision=("work_item", "revision"),
        )
        subtask_latest = call(
            "manage_project_task",
            {"operation": "get", "task_id": subtask_id},
        )
        step(
            "get_subtask_before_dependency",
            subtask_latest,
            revision=("work_item", "revision"),
            updated=("external", "updated"),
        )
        dependency_request = {
            "operation": "dependency",
            "request_id": "probe-dependency-1",
            "task_id": subtask_id,
            "expected_revision": revision(
                subtask_latest["data"] if subtask_latest["ok"] else {}
            ),
            "teambition": {
                "updated": pick(
                    subtask_latest["data"] if subtask_latest["ok"] else {},
                    ("external", "updated"),
                )
            },
            "issue": {"blocked_by": [created_id]},
        }
        before = write_counts()
        dependency = call("manage_project_task", dict(dependency_request))
        after = write_counts()
        step(
            "dependency",
            dependency,
            blocked_by=("work_item", "blocked_by"),
            revision=("work_item", "revision"),
        )
        check(
            "dependency adds the internal blocker, writes once and advances the revision",
            dependency["ok"]
            and dependency["data"]["work_item"]["blocked_by"] == [created_id]
            and dependency["data"]["work_item"]["revision"]
            == revision(subtask_latest["data"]) + 1
            and after.count("teambition.task.dependency-create")
            == before.count("teambition.task.dependency-create") + 1,
            {"error": dependency.get("error"), "before": before, "after": after},
        )
        retried_dependency = call("manage_project_task", dict(dependency_request))
        after_retry = write_counts()
        step("dependency_retry_same_request", retried_dependency, revision=("work_item", "revision"))
        check(
            "dependency retry replays without a second write or revision bump",
            retried_dependency["ok"]
            and retried_dependency["data"]["work_item"]["revision"]
            == dependency["data"]["work_item"]["revision"]
            and after_retry.count("teambition.task.dependency-create")
            == after.count("teambition.task.dependency-create"),
            {"error": retried_dependency.get("error"), "after": after, "after_retry": after_retry},
        )
        before = write_counts()
        rejected_create = call(
            "manage_project_task",
            {
                "operation": "create",
                "request_id": "probe-create-blocked-1",
                "title": "Blocked create",
                "teambition": {"project_id": connection["project_id"]},
                "issue": {"blocked_by": [created_id]},
            },
        )
        rejected_update = call(
            "manage_project_task",
            {
                "operation": "update",
                "request_id": "probe-update-blocked-1",
                "task_id": created_id,
                "expected_revision": revision(claimed["data"] if claimed["ok"] else {}),
                "teambition": {
                    "updated": pick(
                        comment["data"] if comment["ok"] else {},
                        ("external", "updated"),
                    )
                },
                "issue": {"blocked_by": [subtask_id]},
            },
        )
        after_rejected = write_counts()
        step("create_blocked_by_rejected", rejected_create)
        step("update_blocked_by_rejected", rejected_update)
        check(
            "create/update reject blocked_by without issuing a write",
            not rejected_create["ok"]
            and "TB_DEPENDENCY_REQUIRES_OPERATION" in rejected_create["error"]
            and not rejected_update["ok"]
            and "TB_DEPENDENCY_REQUIRES_OPERATION" in rejected_update["error"]
            and after_rejected.count("teambition.task.create")
            == before.count("teambition.task.create")
            and after_rejected.count("teambition.task.update")
            == before.count("teambition.task.update"),
            {
                "create": rejected_create.get("error"),
                "update": rejected_update.get("error"),
                "before": before,
                "after": after_rejected,
            },
        )

        stale_release = call(
            "manage_project_task",
            {
                "operation": "release",
                "request_id": "probe-release-stale",
                "task_id": created_id,
                "expected_revision": 0,
            },
        )
        after_stale_release = call(
            "manage_project_task", {"operation": "get", "task_id": created_id}
        )
        step("stale_release", stale_release)
        check(
            "a stale release is rejected and keeps the active claim",
            not stale_release["ok"]
            and "TB_REVISION_CONFLICT" in stale_release["error"]
            and after_stale_release["ok"]
            and after_stale_release["data"]["claim"] is not None
            and after_stale_release["data"]["work_item"]["assignee_agent_id"]
            == profile["agent_id"],
            {"error": stale_release.get("error"), "view": after_stale_release.get("data")},
        )

        released = call(
            "manage_project_task",
            {
                "operation": "release",
                "request_id": "probe-release-1",
                "task_id": created_id,
                "expected_revision": revision(claimed["data"] if claimed["ok"] else {}),
            },
        )
        step("release", released, revision=("work_item", "revision"))
        check(
            "release clears the claim and the assignee",
            released["ok"]
            and released["data"]["claim"] is None
            and released["data"]["work_item"]["assignee_agent_id"] is None
            and released["data"]["work_item"]["revision"] == 2,
            released.get("error"),
        )
        before_reclaim = write_counts()
        reclaimed = call(
            "manage_project_task",
            {
                "operation": "claim",
                "request_id": "probe-claim-2",
                "task_id": created_id,
                "expected_revision": revision(released["data"] if released["ok"] else {}),
            },
        )
        step("reclaim", reclaimed, revision=("work_item", "revision"))
        after_reclaim = write_counts()
        check(
            "reclaim keeps the executor and overwrites the claim start date",
            reclaimed["ok"]
            and reclaimed["data"]["claim"]["agent_id"] == profile["agent_id"]
            and reclaimed["data"]["work_item"]["revision"] == 3
            and reclaimed["data"]["execution"]["claimant"]["assignment"]["state"]
            == "already_assigned"
            and reclaimed["data"]["external"]["executor_id"] == profile["tb_user_id"]
            and reclaimed["data"]["execution"]["claimant"]["start_date_assignment"]
            == {
                "state": "applied",
                "value": reclaimed["data"]["claim"]["claimed_at"],
            }
            and reclaimed["data"]["external"]["start_date"]
            == reclaimed["data"]["claim"]["claimed_at"]
            and after_reclaim.count("teambition.task.update")
            == before_reclaim.count("teambition.task.update") + 1,
            {
                "error": reclaimed.get("error"),
                "claimant": reclaimed.get("data", {}).get("execution", {}).get("claimant"),
                "executor_id": reclaimed.get("data", {}).get("external", {}).get("executor_id"),
                "start_date": reclaimed.get("data", {}).get("external", {}).get("start_date"),
                "before": before_reclaim,
                "after": after_reclaim,
            },
        )

        before_update = call(
            "manage_project_task",
            {"operation": "get", "task_id": created_id},
        )
        step("get_before_update", before_update, updated=("external", "updated"))
        update_request = {
            "operation": "update",
            "request_id": "probe-update-1",
            "task_id": created_id,
            "expected_revision": revision(reclaimed["data"] if reclaimed["ok"] else {}),
            "teambition": {
                "updated": pick(
                    before_update["data"] if before_update["ok"] else {},
                    ("external", "updated"),
                )
            },
            "title": "Probe updated task",
            "issue": {"stage": "in_progress"},
        }
        update = call("manage_project_task", dict(update_request))
        step("update", update, title=("title",), revision=("work_item", "revision"))
        check(
            "update applies title and stage and advances the revision",
            update["ok"]
            and update["data"]["title"] == "Probe updated task"
            and update["data"]["work_item"]["revision"] == 4,
            update.get("error"),
        )

        after_update = call(
            "manage_project_task",
            {"operation": "get", "task_id": created_id},
        )
        step("get_after_update", after_update, updated=("external", "updated"))
        before_complete = write_counts()
        completed = call(
            "manage_project_task",
            {
                "operation": "complete",
                "request_id": "probe-complete-1",
                "task_id": created_id,
                "expected_revision": revision(
                    after_update["data"] if after_update["ok"] else update["data"] if update["ok"] else {}
                ),
                "teambition": {
                    "updated": pick(
                        after_update["data"] if after_update["ok"] else {},
                        ("external", "updated"),
                    )
                },
                "issue": {
                    "acceptance": [{"text": "验收通过", "done": True}],
                    "evidence": "sha256:probe",
                },
            },
        )
        step(
            "complete",
            completed,
            writeback=("acceptance", "writeback", "state"),
            stage=("work_item", "stage"),
            revision=("work_item", "revision"),
            transition=("acceptance", "transition", "state"),
            remote_done=("external", "is_done"),
            accomplish_time=("external", "accomplish_time"),
        )
        after_complete = write_counts()
        check(
            "complete applies the summary and makes one mapped business transition",
            completed["ok"]
            and completed["data"]["acceptance"]["writeback"]["state"] == "applied"
            and completed["data"]["acceptance"]["transition"]["state"] == "applied"
            and completed["data"]["acceptance"]["transition"]["status_id"] == "status-done"
            and completed["data"]["work_item"]["stage"] == "done"
            and completed["data"]["work_item"]["revision"] == 5
            and completed["data"]["external"]["tfs_id"] == "status-done"
            and completed["data"]["external"]["is_done"] is True
            and completed["data"]["external"]["mapped_stage"] == "done"
            and bool(completed["data"]["external"]["accomplish_time"])
            and completed["data"]["execution"]["teambition"]["actual_end"]["state"] == "observed"
            and completed["data"]["execution"]["teambition"]["actual_end"]["value"]
            == completed["data"]["external"]["accomplish_time"]
            and after_complete.count("teambition.task.update-status")
            == before_complete.count("teambition.task.update-status") + 1,
            {"error": completed.get("error"), "before": before_complete, "after": after_complete},
        )
        subtask_after = call(
            "manage_project_task",
            {"operation": "get", "task_id": subtask_id},
        )
        step(
            "get_subtask_after_parent_acceptance",
            subtask_after,
            unresolved=("unresolved_blockers",),
        )
        check(
            "the mapped business close resolves the predecessor without deleting its edge",
            subtask_after["ok"]
            and subtask_after["data"]["unresolved_blockers"] == []
            and "blocker_open" not in subtask_after["data"]["readiness"]["reasons"],
            subtask_after.get("error"),
        )
        parent_after_acceptance = call(
            "manage_project_task",
            {"operation": "get", "task_id": created_id},
        )
        step(
            "get_parent_after_acceptance",
            parent_after_acceptance,
            stage=("work_item", "stage"),
            remote_done=("external", "is_done"),
            tfs_id=("external", "tfs_id"),
            accomplish_time=("external", "accomplish_time"),
            actual_end=("execution", "teambition", "actual_end", "state"),
        )
        check(
            "an independent get confirms business completion and native accomplishTime",
            parent_after_acceptance["ok"]
            and parent_after_acceptance["data"]["work_item"]["stage"] == "done"
            and parent_after_acceptance["data"]["external"]["is_done"] is True
            and parent_after_acceptance["data"]["external"]["tfs_id"] == "status-done"
            and bool(parent_after_acceptance["data"]["external"]["accomplish_time"])
            and parent_after_acceptance["data"]["execution"]["teambition"]["actual_end"]["state"]
            == "observed",
            parent_after_acceptance.get("error"),
        )
        check(
            "an independent get after completion still traces the claimant",
            parent_after_acceptance["ok"]
            and parent_after_acceptance["data"]["execution"]["claimant"]
            == {
                "agent_id": profile["agent_id"],
                "tb_user_id": profile["tb_user_id"],
                "assignment": {"state": "already_assigned"},
            }
            and parent_after_acceptance["data"]["external"]["executor_id"]
            == profile["tb_user_id"],
            parent_after_acceptance.get("data", {}).get("execution", {}).get("claimant"),
        )

        before = write_counts()
        retry = call(
            "manage_project_task",
            dict(update_request),
        )
        after = write_counts()
        step("retry_same_request", retry, title=("title",))
        check(
            "retry returns the applied view without a second write",
            retry["ok"]
            and retry["data"]["title"] == "Probe updated task"
            and after.count("teambition.task.update") == before.count("teambition.task.update"),
            {"before": before, "after": after, "error": retry.get("error")},
        )

        reuse = call(
            "manage_project_task",
            {
                **update_request,
                "title": "Different intent",
            },
        )
        step("request_id_reuse", reuse)
        check(
            "a different body under the same request_id is rejected",
            not reuse["ok"] and "TB_REQUEST_ID_REUSED" in reuse["error"],
            reuse,
        )

        control(
            {"action": "fail", "tool": "teambition.task.comment", "mode": "lost"}
        )
        before = write_counts()
        lost_request = {
            "operation": "comment",
            "request_id": "probe-comment-lost",
            "task_id": created_id,
            "expected_revision": revision(completed["data"] if completed["ok"] else {}),
            "teambition": {
                "updated": pick(
                    completed["data"] if completed["ok"] else {},
                    ("external", "updated"),
                )
            },
            "body": "lost comment",
        }
        lost = call("manage_project_task", dict(lost_request))
        after = write_counts()
        step("comment_lost_reconciled", lost)
        check(
            "a lost comment response is reconciled in the same request",
            lost["ok"]
            and sum(1 for text in comment_contents() if "lost comment" in text) == 1
            and after.count("teambition.task.comment")
            == before.count("teambition.task.comment") + 1,
            {"before": before, "after": after, "error": lost.get("error")},
        )
        retried = call("manage_project_task", dict(lost_request))
        after_retry = write_counts()
        step("comment_retry_replay", retried)
        check(
            "a retry with the same request_id replays without a second write",
            retried["ok"]
            and sum(1 for text in comment_contents() if "lost comment" in text) == 1
            and after_retry.count("teambition.task.comment")
            == after.count("teambition.task.comment"),
            {"after": after, "after_retry": after_retry, "error": retried.get("error")},
        )

        trace = call(
            "manage_project_task",
            {"operation": "trace", "task_id": bound_id},
        )
        step("trace", trace, sessions=("trace", "sessions"), operations=("trace", "operations"))
        stored_sessions = control(
            {
                "action": "sessions",
                "taskId": bound_id,
                "userId": profile["user_id"],
                "agentId": profile["agent_id"],
            }
        )["sessions"]
        check(
            "the bound task trace records the MCP session",
            trace["ok"]
            and any(
                item.get("session_id") == session_id
                for item in trace["data"].get("trace", {}).get("sessions", [])
            )
            and any(
                item.get("sessionId") == session_id for item in stored_sessions
            ),
            {"error": trace.get("error"), "stored_sessions": stored_sessions},
        )
        created_trace = call(
            "manage_project_task",
            {"operation": "trace", "task_id": created_id},
        )
        step("created_task_trace", created_trace, operations=("trace", "operations"))
        check(
            "the created task trace records create and complete",
            created_trace["ok"]
            and {
                item.get("operation")
                for item in created_trace["data"].get("trace", {}).get("operations", [])
            }
            >= {"create", "complete"},
            created_trace.get("error"),
        )

        view = call(
            "manage_project_task",
            {"operation": "get", "task_id": created_id},
        )
        step("get", view, acceptance=("acceptance",), writeback=("acceptance", "writeback", "state"))
        check(
            "final view keeps the applied acceptance",
            view["ok"]
            and (view["data"].get("acceptance") or {}).get("writeback", {}).get("state")
            == "applied",
            {"error": view.get("error"), "acceptance": view["data"].get("acceptance") if view["ok"] else None},
        )

        unfiltered = call(
            "manage_project_task",
            {
                "operation": "list",
                "teambition": {"project_id": connection["project_id"]},
                "page_size": 2,
                "all": True,
            },
        )
        step("list_unfiltered_all_pages", unfiltered, total=("items",))
        total = len(unfiltered["data"]["items"]) if unfiltered["ok"] else 0
        check(
            "the unfiltered list counts every task including the two created ones",
            unfiltered["ok"] and total == 7,
            {"error": unfiltered.get("error"), "total": total},
        )
        page_size = 2
        pages = -(-total // page_size)
        expected_tokens = [None] + [str(index * page_size) for index in range(1, pages)]

        filtered = call(
            "manage_project_task",
            {
                "operation": "list",
                "teambition": {"project_id": connection["project_id"]},
                "page_size": page_size,
                "all": True,
                "query": "Alpha",
            },
        )
        step(
            "list_filtered_all_pages",
            filtered,
            titles=("items",),
            next=("nextPageToken",),
        )
        calls = control({"action": "issue_calls"})["issueCalls"]
        forwarded = [
            item
            for item in calls
            if item["request"].get("operation") == "list"
            and item["request"].get("query") == "Alpha"
        ]
        empty_with_cursor = [
            item
            for item in forwarded
            if item["response"]
            and item["response"].get("items") == []
            and item["response"].get("nextPageToken")
        ]
        check(
            "list forwards filters and follows the real cursor chain",
            filtered["ok"]
            and [item["title"] for item in filtered["data"]["items"]]
            == ["Alpha one", "Alpha three"]
            and filtered["data"]["nextPageToken"] is None
            and len(forwarded) == pages
            and [item["request"].get("page_token") for item in forwarded]
            == expected_tokens
            and all(item["request"].get("page_size") == page_size for item in forwarded),
            {
                "error": filtered.get("error"),
                "total": total,
                "pages": pages,
                "expected_tokens": expected_tokens,
                "titles": [item.get("title") for item in filtered.get("data", {}).get("items", [])]
                if filtered["ok"]
                else None,
                "forwarded": [
                    {
                        "page_token": item["request"].get("page_token"),
                        "nextPageToken": (item["response"] or {}).get("nextPageToken"),
                        "items": len((item["response"] or {}).get("items") or []),
                    }
                    for item in forwarded
                ],
            },
        )
        continued = []
        for index, item in enumerate(forwarded[:-1]):
            cursor = (item["response"] or {}).get("nextPageToken")
            if (item["response"] or {}).get("items") == [] and cursor:
                continued.append(
                    {
                        "cursor": cursor,
                        "next_request_token": forwarded[index + 1]["request"].get("page_token"),
                        "next_items": len(
                            (forwarded[index + 1]["response"] or {}).get("items") or []
                        ),
                    }
                )
        check(
            "an empty filtered page with a cursor is followed, not skipped",
            bool(continued)
            and all(row["next_request_token"] == row["cursor"] for row in continued)
            and any(row["next_items"] > 0 for row in continued),
            {"continued": continued},
        )

        summary = {
            "ok": not failures,
            "steps": steps,
            "failures": failures,
            "notes": notes,
            "harness": base_url,
            "session_id": session_id,
            "task_id": created_id,
        }
        print(json.dumps(summary, ensure_ascii=False))
        return 0 if not failures else 1
    finally:
        if mcp is not None:
            mcp.close()
        if harness_process is not None and harness_process.poll() is None:
            os.killpg(os.getpgid(harness_process.pid), signal.SIGTERM)
            try:
                harness_process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(os.getpgid(harness_process.pid), signal.SIGKILL)
        if not keep:
            shutil.rmtree(directory, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
