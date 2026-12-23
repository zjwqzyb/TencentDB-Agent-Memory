"""Drive the real MCP server (server.py) over stdio against the Panel harness over HTTP.

usage: python_mcp_probe.py CONNECTION_JSON USER SCENARIO [TASK_ID]

scenarios
  full     project_session: choices (projects, two task pages) -> confirm_assets ->
           select_team -> select_agent_task with a Teambition selection -> get_project_agent
  resume   read the existing session state and continue only from its current
           generation and state; used after authorization changes
  rebind   select_agent_task with a Teambition selection on the already bound session
  select   confirm_assets -> select_team -> select_agent_task with task_id only (fresh session)
  context  get_project_agent on the existing bound session
  legacy   confirm_assets -> select_team -> select_agent_task with a historical task-* ID
           (Panel resolve, then context) -> get_project_agent -> manage_project_task get on the
           same historical ID (resolved again, then read through Teambition)
  legacy-unmapped
           the same selection with an ID that has no migration mapping; must be rejected
  handoff-bind
          create the persistent handoff session and bind the initial task
  handoff-guard
          prove the old binding cannot context, update, or save memory after a source change
  handoff-defer
          reset the choice session and explicitly defer task selection
  handoff-rebind
          reset the choice session and explicitly bind the target project task
  history
          read the persisted session, bindings, and handoff write ledger from runtime.sqlite3

The handoff scenarios honor TB_SESSION_ID, TB_INITIAL_EXTERNAL_ID,
TB_TARGET_PROJECT_ID, and TB_TARGET_EXTERNAL_ID.

Every step is reported as JSON on stdout so a vitest test can assert on it.
"""

import json
import os
import sqlite3
import subprocess
import sys


def _add_server_dir_to_python_path(server_dir: str) -> None:
    if server_dir and server_dir not in sys.path:
        sys.path.insert(0, server_dir)


def pick(data, path):
    value = data
    for part in path:
        value = value.get(part) if isinstance(value, dict) else None
    return value


def history_result(connection, session_id, user):
    state_dir = os.path.join(connection["state_dir"], user)
    db_path = os.path.join(state_dir, "runtime.sqlite3")
    if not os.path.exists(db_path):
        return {
            "scenario": "history",
            "user": "a",
            "steps": [
                {
                    "step": "history",
                    "ok": False,
                    "error": "runtime database is unavailable: " + db_path,
                }
            ],
        }
    with sqlite3.connect(db_path) as database:
        database.row_factory = sqlite3.Row
        session = database.execute(
            "SELECT sid, generation, state, team_id, agent_id, task_id FROM sessions WHERE sid=?",
            (session_id,),
        ).fetchone()
        bindings = database.execute(
            "SELECT generation, data FROM bindings WHERE sid=? ORDER BY generation",
            (session_id,),
        ).fetchall()
        writes = database.execute(
            "SELECT id, status FROM writes WHERE id LIKE ? ORDER BY id",
            ("handoff-%",),
        ).fetchall()
    return {
        "scenario": "history",
        "user": "a",
        "steps": [
            {
                "step": "history",
                "ok": True,
                "session": dict(session) if session else None,
                "bindings": [dict(row) for row in bindings],
                "writes": [dict(row) for row in writes],
            }
        ],
    }


def main():
    connection_path, user, scenario = sys.argv[1], sys.argv[2], sys.argv[3]
    task_id_argument = sys.argv[4] if len(sys.argv) > 4 else None
    with open(connection_path, encoding="utf-8") as handle:
        connection = json.load(handle)
    _add_server_dir_to_python_path(connection["python_adapter"]["server_dir"])
    session_prefix = {
        "select": "python-select-",
        "legacy": "python-legacy-",
        "legacy-unmapped": "python-legacy-unmapped-",
    }.get(scenario, "python-")
    session_id = os.environ.get("TB_SESSION_ID") or session_prefix + user
    if scenario == "history":
        print(json.dumps(history_result(connection, session_id, user), ensure_ascii=False))
        return 0
    profile = connection["users"][user]
    state_dir = os.path.join(connection["state_dir"], user)
    os.makedirs(state_dir, exist_ok=True)
    server_dir = connection["python_adapter"]["server_dir"]
    env = {
        **os.environ,
        "TENCENT_MEMORY_CONFIG_DIR": connection["config_dir"],
        "TENCENT_MEMORY_STATE_DIR": state_dir,
        "PYTHONPATH": server_dir,
        "PYTHONUNBUFFERED": "1",
    }
    process = subprocess.Popen(
        [sys.executable, os.path.join(server_dir, "server.py"), profile["project_key"]],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    identifiers = iter(range(1, 1000))

    def rpc(method, params=None):
        request = {"jsonrpc": "2.0", "id": next(identifiers), "method": method}
        if params is not None:
            request["params"] = params
        process.stdin.write(json.dumps(request) + "\n")
        process.stdin.flush()
        line = process.stdout.readline()
        if not line:
            raise RuntimeError("server closed: " + process.stderr.read())
        return json.loads(line)

    def call(name, arguments):
        response = rpc("tools/call", {"name": name, "arguments": arguments})
        result = response.get("result") or {}
        text = (result.get("content") or [{}])[0].get("text", "")
        if result.get("isError"):
            return {"ok": False, "error": text}
        try:
            return {"ok": True, "data": json.loads(text)}
        except ValueError:
            return {"ok": False, "error": "non-json result: " + text}

    steps = []

    def step(name, response, **fields):
        entry = {"step": name, "ok": response["ok"]}
        if response["ok"]:
            for key, path in fields.items():
                entry[key] = pick(response["data"], path)
        else:
            entry["error"] = response["error"]
        steps.append(entry)
        return response

    rpc(
        "initialize",
        {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "panel-harness-probe", "version": "1"},
        },
    )
    visible = connection["tasks"][profile["tb_user_id"]]
    shared = next((task for task in visible if task["id"] == "task-shared"), visible[0])
    initial_task = next(
        (
            task
            for task in visible
            if task["id"] == os.environ.get("TB_INITIAL_EXTERNAL_ID", shared["id"])
        ),
        shared,
    )
    target_project = os.environ.get("TB_TARGET_PROJECT_ID", connection["project_id"])
    target_task = next(
        (
            task
            for task in visible
            if task["id"] == os.environ.get("TB_TARGET_EXTERNAL_ID", shared["id"])
            and task["projectId"] == target_project
        ),
        shared,
    )
    selection = {
        "project_id": connection["project_id"],
        "external_id": shared["id"],
        "updated": shared["updated"],
    }
    initial_selection = {
        "project_id": initial_task["projectId"],
        "external_id": initial_task["id"],
        "updated": initial_task["updated"],
    }
    target_selection = {
        "project_id": target_task["projectId"],
        "external_id": target_task["id"],
        "updated": target_task["updated"],
    }

    def session(operation, **extra):
        return call("project_session", {"session_id": session_id, "operation": operation, **extra})

    def save_handoff_memory(request_id, content):
        state_response = session("status")
        generation = pick(state_response.get("data") or {}, ("session", "generation"))
        os.environ["TENCENT_MEMORY_PROJECT"] = profile["project_key"]
        os.environ["TENCENT_MEMORY_CONFIG_DIR"] = connection["config_dir"]
        os.environ["TENCENT_MEMORY_STATE_DIR"] = state_dir
        from project_runtime import run as runtime_run

        return {
            "ok": True,
            "data": runtime_run(
                {
                    "action": "save_v2",
                    "request_id": request_id,
                    "session_id": session_id,
                    "generation": generation,
                    "messages": [{"role": "user", "content": content}],
                }
            ),
        }

    if scenario == "full":
        step(
            "projects",
            session("choices", teambition={}),
            project_count=("teambition", "projects", "total"),
        )
        step(
            "tasks_page_1",
            session("choices", teambition={"project_id": connection["project_id"], "page_size": 1}),
            count=("teambition", "tasks", "total_on_page"),
            next=("teambition", "tasks", "nextPageToken"),
            complete=("teambition", "tasks", "complete"),
        )
        page_one = steps[-1]
        step(
            "tasks_page_2",
            session(
                "choices",
                teambition={
                    "project_id": connection["project_id"],
                    "page_size": 1,
                    "page_token": page_one.get("next"),
                },
            ),
            count=("teambition", "tasks", "total_on_page"),
            next=("teambition", "tasks", "nextPageToken"),
            complete=("teambition", "tasks", "complete"),
        )
        step("confirm_assets", session("confirm_assets", expected_generation=1, confirmed=True))
        step("select_team", session("select_team", expected_generation=1, team_id=connection["team_id"]))
        step(
            "bind",
            session("select_agent_task", expected_generation=1, agent_id=profile["agent_id"], teambition=selection),
            task_id=("task", "task_id"),
            title=("task", "title"),
            description=("task", "description"),
            source_type=("task", "source_type"),
            remote_changed=("task", "remote_changed"),
            external=("task", "external"),
            assets=("assets", "knowledge", "items"),
            asset_errors=("assets", "errors"),
        )
        step(
            "context",
            call("get_project_agent", {"session_id": session_id}),
            task_id=("task", "task_id"),
            title=("task", "title"),
            remote_changed=("task", "remote_changed"),
        )
    elif scenario == "rebind":
        state = call("project_session", {"session_id": session_id, "operation": "status"})
        generation = pick(state.get("data") or {}, ("session", "generation"))
        step(
            "rebind",
            session("select_agent_task", expected_generation=generation, agent_id=profile["agent_id"], teambition=selection),
            task_id=("task", "task_id"),
            remote_changed=("task", "remote_changed"),
        )
    elif scenario == "resume":
        state_response = session("status")
        state = pick(state_response.get("data") or {}, ("session", "state"))
        generation = pick(state_response.get("data") or {}, ("session", "generation"))
        step(
            "existing_status",
            state_response,
            state=("session", "state"),
            generation=("session", "generation"),
        )
        if state == "asset_confirm":
            confirmed = session(
                "confirm_assets",
                expected_generation=generation,
                confirmed=True,
            )
            step(
                "confirm_assets",
                confirmed,
                state=("session", "state"),
                generation=("session", "generation"),
            )
            state = pick(confirmed.get("data") or {}, ("session", "state"))
            generation = pick(confirmed.get("data") or {}, ("session", "generation"))
        if state == "team_select":
            selected = session(
                "select_team",
                expected_generation=generation,
                team_id=connection["team_id"],
            )
            step(
                "select_team",
                selected,
                state=("session", "state"),
                generation=("session", "generation"),
            )
            state = pick(selected.get("data") or {}, ("session", "state"))
            generation = pick(selected.get("data") or {}, ("session", "generation"))
        if state == "agent_task_select":
            bound = session(
                "select_agent_task",
                expected_generation=generation,
                agent_id=profile["agent_id"],
                teambition=selection,
            )
            step(
                "resume_bind",
                bound,
                task_id=("task", "task_id"),
                title=("task", "title"),
                remote_changed=("task", "remote_changed"),
            )
        elif state == "initialized":
            step(
                "context",
                call("get_project_agent", {"session_id": session_id}),
                task_id=("task", "task_id"),
                title=("task", "title"),
                remote_changed=("task", "remote_changed"),
            )
        else:
            raise SystemExit("cannot resume session state: " + str(state))
    elif scenario == "select":
        if not task_id_argument:
            raise SystemExit("select scenario requires a task_id argument")
        step("confirm_assets", session("confirm_assets", expected_generation=1, confirmed=True))
        step("select_team", session("select_team", expected_generation=1, team_id=connection["team_id"]))
        step(
            "select_by_task_id",
            session("select_agent_task", expected_generation=1, agent_id=profile["agent_id"], task_id=task_id_argument),
            task_id=("task", "task_id"),
        )
    elif scenario == "context":
        step(
            "context",
            call("get_project_agent", {"session_id": session_id}),
            task_id=("task", "task_id"),
            title=("task", "title"),
            remote_changed=("task", "remote_changed"),
        )
    elif scenario == "handoff-bind":
        step("confirm_assets", session("confirm_assets", expected_generation=1, confirmed=True))
        step("select_team", session("select_team", expected_generation=1, team_id=connection["team_id"]))
        step(
            "bind",
            session(
                "select_agent_task",
                expected_generation=1,
                agent_id=profile["agent_id"],
                teambition=initial_selection,
            ),
            task_id=("task", "task_id"),
            title=("task", "title"),
            source_type=("task", "source_type"),
            external=("task", "external"),
            remote_changed=("task", "remote_changed"),
        )
    elif scenario == "handoff-guard":
        state_response = session("status")
        generation = pick(state_response.get("data") or {}, ("session", "generation"))
        bound_task_id = pick(state_response.get("data") or {}, ("session", "task_id"))
        step(
            "old_context",
            call("get_project_agent", {"session_id": session_id}),
            task_id=("task", "task_id"),
            title=("task", "title"),
            handoff=("handoff",),
            task_source=("task_source",),
        )
        old_update = call(
            "manage_project_task",
            {
                "session_id": session_id,
                "operation": "update",
                "request_id": "handoff-old-update",
                "task_id": bound_task_id,
                "expected_revision": 0,
                "title": "must not write",
            },
        )
        step("old_update", old_update)
        try:
            os.environ["TENCENT_MEMORY_PROJECT"] = profile["project_key"]
            os.environ["TENCENT_MEMORY_CONFIG_DIR"] = connection["config_dir"]
            os.environ["TENCENT_MEMORY_STATE_DIR"] = state_dir
            from project_runtime import run as runtime_run

            hook_save = runtime_run(
                {
                    "action": "save_v2",
                    "request_id": "handoff-old-memory",
                    "session_id": session_id,
                    "generation": generation,
                    "messages": [{"role": "user", "content": "must not capture"}],
                }
            )
            step(
                "hook_save_v2",
                {"ok": True, "data": hook_save},
                target=("target", "task_id"),
            )
        except Exception as exc:
            step("hook_save_v2", {"ok": False, "error": str(exc)})
    elif scenario == "handoff-defer":
        state_response = session("status")
        generation = pick(state_response.get("data") or {}, ("session", "generation"))
        reset = session("reset", expected_generation=generation)
        step("reset", reset, generation=("session", "generation"))
        new_generation = pick(reset.get("data") or {}, ("session", "generation"))
        confirmed = session(
            "confirm_assets",
            expected_generation=new_generation,
            confirmed=True,
        )
        step("confirm_assets", confirmed, state=("session", "state"))
        selected_team = session(
            "select_team",
            expected_generation=new_generation,
            team_id=connection["team_id"],
        )
        step("select_team", selected_team, state=("session", "state"))
        deferred = session(
            "select_agent_task",
            expected_generation=new_generation,
            agent_id=profile["agent_id"],
            defer_task=True,
        )
        step(
            "defer",
            deferred,
            state=("session", "state"),
            task_selection_deferred=("session", "task_selection_deferred"),
            task_id=("task", "task_id"),
        )
        step(
            "context",
            call("get_project_agent", {"session_id": session_id}),
            task_id=("task", "task_id"),
            task_source=("task_source",),
        )
        step(
            "hook_save_v2",
            save_handoff_memory("handoff-defer-memory", "deferred memory"),
            target=("target", "task_id"),
        )
    elif scenario == "handoff-rebind":
        state_response = session("status")
        generation = pick(state_response.get("data") or {}, ("session", "generation"))
        reset = session("reset", expected_generation=generation)
        step("reset", reset, generation=("session", "generation"))
        new_generation = pick(reset.get("data") or {}, ("session", "generation"))
        confirmed = session(
            "confirm_assets",
            expected_generation=new_generation,
            confirmed=True,
        )
        step("confirm_assets", confirmed, state=("session", "state"))
        selected_team = session(
            "select_team",
            expected_generation=new_generation,
            team_id=connection["team_id"],
        )
        step("select_team", selected_team, state=("session", "state"))
        rebound = session(
            "select_agent_task",
            expected_generation=new_generation,
            agent_id=profile["agent_id"],
            teambition=target_selection,
        )
        step(
            "rebind",
            rebound,
            task_id=("task", "task_id"),
            title=("task", "title"),
            source_type=("task", "source_type"),
            external=("task", "external"),
            remote_changed=("task", "remote_changed"),
        )
        step(
            "context",
            call("get_project_agent", {"session_id": session_id}),
            task_id=("task", "task_id"),
            task_source=("task_source",),
            teambition_project_id=("teambition_project_id",),
        )
        step(
            "hook_save_v2",
            save_handoff_memory("handoff-rebind-memory", "rebound memory"),
            target=("target", "task_id"),
        )
    elif scenario in ("legacy", "legacy-unmapped"):
        if not task_id_argument:
            raise SystemExit(scenario + " scenario requires a historical task_id argument")
        step("confirm_assets", session("confirm_assets", expected_generation=1, confirmed=True))
        step("select_team", session("select_team", expected_generation=1, team_id=connection["team_id"]))
        step(
            "select_legacy",
            session("select_agent_task", expected_generation=1, agent_id=profile["agent_id"], task_id=task_id_argument),
            task_id=("task", "task_id"),
            source_type=("task", "source_type"),
            remote_changed=("task", "remote_changed"),
            external=("task", "external"),
            task_source=("task_source",),
            teambition_project_id=("teambition_project_id",),
        )
        if scenario == "legacy-unmapped":
            step(
                "status",
                session("status"),
                task_id=("session", "task_id"),
                state=("session", "state"),
                task_source=("task_source",),
            )
        else:
            step(
                "context",
                call("get_project_agent", {"session_id": session_id}),
                task_id=("task", "task_id"),
                title=("task", "title"),
                remote_changed=("task", "remote_changed"),
                external=("task", "external"),
            )
            step(
                "get_legacy",
                call("manage_project_task", {"session_id": session_id, "operation": "get", "task_id": task_id_argument}),
                task_id=("task_id",),
                title=("title",),
                source_type=("source_type",),
                external=("external",),
                read_only=("read_only",),
            )
    else:
        raise SystemExit("unknown scenario: " + scenario)

    process.stdin.close()
    process.wait(timeout=10)
    print(json.dumps({"scenario": scenario, "user": user, "steps": steps}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
