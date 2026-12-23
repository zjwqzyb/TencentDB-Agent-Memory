"""Project-scoped native Panel adapter. No model proxy or login changes."""

import concurrent.futures, contextvars, hashlib, json, os, pathlib, re, sqlite3, time, uuid
from project_api import C, api

DB = str(
    pathlib.Path(os.environ.get("TENCENT_MEMORY_STATE_DIR", "/state"))
    / "runtime.sqlite3"
)
DEFAULT = {"team_id": C["team_id"], "agent_id": C["agent_id"], "task_id": None}
TEAMBITION_PROVIDER = "teambition"
TEAMBITION_PREFIX = "task-tb-"
TEAMBITION_TASK_ID = re.compile(r"task-tb-[0-9a-f]{32}")
TEAMBITION_SELECT_FIELDS = {"project_id", "external_id", "updated"}
TEAMBITION_LIST_FIELDS = {"project_id", "page_token", "page_size"}
TASK_SOURCE_CACHE = contextvars.ContextVar("teambition_task_source", default=None)


def ident(v):
    if not isinstance(v, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", v):
        raise ValueError("Invalid identifier")
    return v


def is_teambition_task(task_id):
    return isinstance(task_id, str) and TEAMBITION_TASK_ID.fullmatch(task_id) is not None


def team_task_source(team_id):
    """Read the team's live Teambition source identity from Panel."""
    cache = TASK_SOURCE_CACHE.get()
    if cache is not None and team_id in cache:
        return dict(cache[team_id])
    try:
        status = api("teambition/status", {"team_id": team_id})
    except Exception:
        raise RuntimeError(
            "Teambition task source is unavailable: Panel status could not be "
            "verified. No task was read or written and nothing fell back to the "
            "native task source."
        ) from None
    if not isinstance(status, dict) or type(status.get("configured")) is not bool:
        raise RuntimeError(
            "Teambition task source is invalid: Panel status did not return the "
            "configured contract. No task was read or written."
        )
    configured = status["configured"]
    raw_project = status.get("default_project_id")
    project = None
    if configured:
        if raw_project is None:
            # A legacy deployment may keep Teambition as an explicit entry while
            # native tasks remain the team default.
            project = None
        else:
            try:
                project = ident(raw_project)
            except ValueError:
                raise RuntimeError(
                    "Teambition task source is invalid: Panel returned no valid "
                    "default_project_id. No task was read or written."
                ) from None
    elif raw_project is not None:
        raise RuntimeError(
            "Teambition task source is invalid: an unconfigured team returned "
            "default_project_id. No task was read or written."
        )
    raw_generation = status.get("association_generation")
    if raw_generation is None:
        generation = None
    elif type(raw_generation) is not int or raw_generation < 1:
        raise RuntimeError(
            "Teambition task source is invalid: association_generation must be a "
            "positive integer. No task was read or written."
        )
    else:
        generation = raw_generation
    raw_revision = status.get("configuration_revision")
    if raw_revision is None:
        revision = None
    elif type(raw_revision) is not int or raw_revision < 1:
        raise RuntimeError(
            "Teambition task source is invalid: configuration_revision must be a "
            "positive integer. No task was read or written."
        )
    else:
        revision = raw_revision
    local_project = C.get("teambition_project_id") if team_id == C["team_id"] else None
    if local_project is not None and local_project != project:
        raise TeambitionRejected(
            "TB_CLIENT_CONFIG_CONFLICT: this client's teambition_project_id "
            + str(local_project)
            + " does not match the team's effective Panel task source "
            + (project or "native tasks")
            + ". Refresh or upgrade the client configuration; nothing was read or written."
        )
    source = {
        "configured": configured,
        "project": project,
        "association_generation": generation,
        "configuration_revision": revision,
    }
    if cache is not None:
        cache[team_id] = dict(source)
    return source


def team_teambition_project(team_id):
    """The team's unique default project, or None for native tasks / explicit TB entry."""
    return team_task_source(team_id)["project"]


def teambition_team(binding):
    """True for a team whose project configuration routes every task command to Teambition."""
    return isinstance(binding, dict) and team_teambition_project(binding.get("team_id")) is not None


def binding_source_fields(task=None, team_id=None):
    """Persist the source identity that authorized a binding.

    Panel task responses carry the fields when the server supports association
    generations. The status snapshot is the fallback for older deployments.
    """
    task = task if isinstance(task, dict) else {}
    external = task.get("external") if isinstance(task.get("external"), dict) else {}
    source = team_task_source(team_id)
    generation = task.get("association_generation", external.get("association_generation"))
    revision = task.get("configuration_revision", external.get("configuration_revision"))
    if generation is None:
        generation = source["association_generation"]
    if revision is None:
        revision = source["configuration_revision"]
    fields = {
        "task_source": "teambition" if source["project"] is not None else "native",
        "source_project_id": (
            external.get("project_id") or source["project"]
            if external or source["project"] is not None
            else None
        ),
    }
    if type(generation) is int and generation >= 1:
        fields["association_generation"] = generation
    if type(revision) is int and revision >= 1:
        fields["configuration_revision"] = revision
    return fields


def binding_association_generation(binding):
    external = (
        binding.get("external")
        if isinstance(binding.get("external"), dict)
        else {}
    )
    value = binding.get(
        "association_generation", external.get("association_generation")
    )
    return value if type(value) is int and value >= 1 else None


def binding_source_is_current(binding):
    """True when the persisted binding belongs to the current task source."""
    source = team_task_source(binding["team_id"])
    if external_task(binding):
        if not source["configured"]:
            return False
        external = (
            binding.get("external")
            if isinstance(binding.get("external"), dict)
            else {}
        )
        if source["project"] is not None and external.get("project_id") != source["project"]:
            return False
        current_generation = source["association_generation"]
        if current_generation is None:
            return binding_association_generation(binding) is None
        return binding_association_generation(binding) == current_generation
    if source["project"] is not None:
        return False
    current_generation = source["association_generation"]
    return binding_association_generation(binding) == current_generation


class TeambitionRejected(ValueError):
    """A definite Panel rejection; the same request_id must not be replayed."""

    definite_rejection = True


class TeambitionIndeterminate(RuntimeError):
    """An unknown write outcome; reconcile before any retry."""

    definite_rejection = False


def assert_external_binding_source(binding):
    """Refuse to continue an external binding after the team's source changed."""
    if not external_task(binding):
        return
    source = team_task_source(binding["team_id"])
    if not source["configured"]:
        raise TeambitionRejected(
            "TB_TASK_SOURCE_CHANGED: this team now uses native tasks. The old "
            "Teambition binding is history only; reset or select a task from the "
            "current source, or explicitly defer task selection. Nothing was read "
            "or written."
        )
    project = source["project"]
    external = binding.get("external") if isinstance(binding.get("external"), dict) else {}
    if project is not None and external.get("project_id") != project:
        raise TeambitionRejected(
            "TB_CROSS_PROJECT: the bound task belongs to Teambition project "
            + str(external.get("project_id"))
            + ", but this team is now bound to project "
            + project
            + ". The old binding was not read. Reset or select a task from the "
            "current source."
        )
    generation = binding_association_generation(binding)
    current_generation = source["association_generation"]
    if current_generation != generation:
        raise TeambitionRejected(
            "TB_ASSOCIATION_GENERATION_CHANGED: the binding belongs to association "
            "generation "
            + str(generation if generation is not None else "unknown")
            + ", but this team is now on generation "
            + str(current_generation)
            + ". Reset or select a task from the current source before writing or "
            "saving new memory. The old binding remains history only."
        )


def assert_external_binding_read_source(binding):
    """Allow history after disassociation, but reject stale or cross-project reads."""
    if not external_task(binding):
        return
    source = team_task_source(binding["team_id"])
    if not source["configured"]:
        return
    project = source["project"]
    external = binding.get("external") if isinstance(binding.get("external"), dict) else {}
    if project is not None and external.get("project_id") != project:
        raise TeambitionRejected(
            "TB_CROSS_PROJECT: the bound task belongs to Teambition project "
            + str(external.get("project_id"))
            + ", but this team is now bound to project "
            + project
            + ". The old binding was not read. Reset or select a task from the "
            "current source."
        )
    generation = binding_association_generation(binding)
    current_generation = source["association_generation"]
    if current_generation != generation:
        raise TeambitionRejected(
            "TB_ASSOCIATION_GENERATION_CHANGED: the binding belongs to association "
            "generation "
            + str(generation if generation is not None else "unknown")
            + ", but this team is now on generation "
            + str(current_generation)
            + ". Reset and select a task from the current source, or explicitly defer "
            "task selection. The old binding remains history only."
        )


def assert_binding_source_current(binding):
    """Block writes and new memory attribution from a historical binding."""
    source = team_task_source(binding["team_id"])
    if external_task(binding):
        assert_external_binding_source(binding)
    elif source["project"] is not None:
        raise TeambitionRejected(
            "TB_BINDING_SOURCE_CHANGED: the native task binding is history only "
            "because this team now uses Teambition. Reset or select a task from "
            "the current source before writing or saving new memory."
        )
    generation = binding_association_generation(binding)
    current_generation = source["association_generation"]
    if generation != current_generation:
        raise TeambitionRejected(
            "TB_BINDING_SOURCE_CHANGED: the native task binding belongs to association "
            + "generation "
            + str(generation if generation is not None else "unknown")
            + ", but this team is now on generation "
            + str(current_generation)
            + ". Reset or select a task from the current source before writing or "
            + "saving new memory. The old binding remains history only."
        )


def assert_task_write_source(binding):
    """Guard every path that can create a new task attribution."""
    if binding.get("task_id"):
        assert_binding_source_current(binding)


def require_team_project(team_id, project_id, subject="task"):
    """A Teambition team works inside its configured project; other projects are rejected."""
    configured = team_teambition_project(team_id)
    if configured is not None and project_id != configured:
        raise TeambitionRejected(
            "TB_CROSS_PROJECT: the %s belongs to Teambition project %s, but this team is "
            "bound to project %s. Cross-project access is rejected and nothing was read "
            "or written." % (subject, project_id, configured)
        )


def external_task(b):
    """External bindings are only resolved through Panel, never through local issue data."""
    return b.get("source_type") == "external" or is_teambition_task(b.get("task_id"))


def teambition_call(route, body):
    """Panel proxies Teambition with the caller's personal grant; report safe categories only."""
    try:
        return api("teambition/" + route, body)
    except Exception as exc:
        code = getattr(exc, "code", None)
        if getattr(exc, "business_code", None):
            # PanelError already carries a code-only message; keep its certainty class.
            if getattr(exc, "definite_rejection", False):
                raise TeambitionRejected(str(exc)) from None
            raise TeambitionIndeterminate(str(exc)) from None
        if code in (401, 403, 404, 409):
            raise TeambitionRejected(
                "Teambition access rejected (Panel HTTP %s): the personal authorization may be "
                "missing or revoked, or the task is not linked to this team and Agent. "
                "Re-authorize or rebind in Panel; reset unbinds the session. No local fallback."
                % code
            ) from None
        if code in (400, 422):
            raise TeambitionRejected(
                "Teambition request rejected (Panel HTTP %s): check project_id, external_id, "
                "updated and page parameters against the listing" % code
            ) from None
        if code is not None:
            raise RuntimeError(
                "Teambition is unavailable (Panel HTTP %s): it is not configured for the team "
                "or the upstream failed. Do not treat this as an empty list or an authorized task."
                % code
            ) from None
        raise


def teambition_issue(body):
    """Unified Teambition collaboration endpoint for list/get/prepare/create/update/comment/claim/release/complete."""
    return teambition_call("issue", body)


def teambition_trace(body):
    """Local-only trace read; remains available when Teambition is disabled."""
    return teambition_call("trace", body)


def teambition_resolve(team_id, task_id, agent_id):
    """Translate a historical task-* identity through Panel; never read local issue data.

    Panel needs the actual Agent so it can create the personal user + Agent link
    for the resolved task. The response is checked against the team's project.
    """
    task_id = ident(task_id)
    agent_id = ident(agent_id)
    try:
        data = api(
            "teambition/resolve",
            {"team_id": team_id, "task_id": task_id, "agent_id": agent_id},
        )
    except Exception as exc:
        code = getattr(exc, "code", None)
        if getattr(exc, "business_code", None):
            if getattr(exc, "definite_rejection", False):
                raise TeambitionRejected(str(exc)) from None
            raise TeambitionIndeterminate(str(exc)) from None
        if code in (401, 403, 404):
            if code == 404:
                raise TeambitionRejected(
                    "Teambition resolve rejected (Panel HTTP 404): the historical task_id %s "
                    "is not mapped to a Teambition task in this team. No local fallback: "
                    "choose a task from the Teambition listing." % task_id
                ) from None
            raise TeambitionRejected(
                "Teambition access rejected (Panel HTTP %s) while resolving the historical "
                "task_id %s: the personal authorization is missing or revoked. No local "
                "fallback: re-authorize in Panel or choose a task from the Teambition "
                "listing." % (code, task_id)
            ) from None
        if code is not None:
            raise RuntimeError(
                "Teambition resolve is unavailable (Panel HTTP %s): the historical task_id "
                "could not be verified. Do not treat it as a local task or retry blindly." % code
            ) from None
        raise
    if (
        not isinstance(data, dict)
        or not is_teambition_task(data.get("task_id"))
        or not isinstance(data.get("project_id"), str)
        or not data["project_id"]
        or not isinstance(data.get("external_id"), str)
        or not data["external_id"]
        or data.get("legacy_task_id") != task_id
    ):
        raise RuntimeError(
            "Teambition resolve response does not match the identity contract for this "
            "historical task_id; nothing was routed"
        )
    require_team_project(team_id, data["project_id"], "historical task " + task_id)
    return data


def check_teambition_task(
    task, team_id, agent_id, task_id=None, external_id=None, project_id=None
):
    external = task.get("external") if isinstance(task, dict) else None
    if (
        not isinstance(task, dict)
        or not is_teambition_task(task.get("task_id"))
        or task.get("team_id") != team_id
        or task.get("agent_id") != agent_id
        or task.get("source_type") != "external"
        or not isinstance(external, dict)
        or external.get("provider") != TEAMBITION_PROVIDER
    ):
        raise RuntimeError(
            "Teambition response does not match the external task contract for this team and "
            "Agent; nothing was bound"
        )
    require_team_project(team_id, external.get("project_id"))
    if task_id is not None and task["task_id"] != task_id:
        raise RuntimeError(
            "Teambition returned a different task than requested; nothing was bound"
        )
    if external_id is not None and external.get("external_id") != external_id:
        raise RuntimeError(
            "Teambition returned a different external_id than requested; nothing was bound"
        )
    if project_id is not None and external.get("project_id") != project_id:
        raise RuntimeError(
            "Teambition returned a different project than requested; nothing was bound"
        )
    return task


def teambition_context(team_id, agent_id, task_id, session_id=None):
    """Re-read an existing mapping; Panel re-verifies the grant and the Agent link each time."""
    task_id = ident(task_id)
    body = {"team_id": team_id, "agent_id": agent_id, "task_id": task_id}
    if session_id is not None:
        body["session_id"] = ident(session_id)
    task = teambition_call("context", body)
    return check_teambition_task(task, team_id, agent_id, task_id=task_id)


def is_memhub_task_id(value):
    """Memhub identities live in the task- namespace; anything else is a raw Teambition ID."""
    return isinstance(value, str) and value.startswith("task-")


def teambition_selection(request, team_project=None):
    """Validate the selection fields for one Teambition task.

    external_id is always required. Inside an integrated team project_id
    defaults to the team's project and updated may be omitted when only a raw
    Teambition task ID is known, in which case bind_teambition_task reads the
    live task first. The explicit entry of a non-integrated team keeps
    requiring all three fields copied from one listed item.
    """
    if (
        not isinstance(request, dict)
        or not request
        or set(request) - TEAMBITION_SELECT_FIELDS
    ):
        raise ValueError(
            "teambition selection requires external_id, and accepts project_id and "
            "updated copied from one task in a Teambition listing"
        )
    if not isinstance(request.get("external_id"), str) or not request["external_id"].strip():
        raise ValueError("teambition.external_id is required")
    external_id = ident(request["external_id"])
    project_id = request.get("project_id")
    if project_id is None:
        if team_project is None:
            raise ValueError("teambition.project_id is required")
        project_id = team_project
    project_id = ident(project_id)
    updated = request.get("updated")
    if updated is None and team_project is None:
        raise ValueError(
            "teambition.updated must be the updated value copied from the task listing"
        )
    if (
        updated is not None
        and (
            type(updated) not in (str, int)
            or (isinstance(updated, str) and not updated)
            or len(str(updated)) > 200
        )
    ):
        raise ValueError(
            "teambition.updated must be the updated value copied from the task listing"
        )
    return project_id, external_id, updated


def same_teambition_task(binding, request):
    """True when the persisted mapping already points at the requested Teambition task."""
    try:
        project_id, external_id, _updated = teambition_selection(
            request, team_teambition_project(binding.get("team_id"))
        )
    except ValueError:
        return False
    external = binding.get("external")
    return (
        binding.get("source_type") == "external"
        and isinstance(external, dict)
        and external.get("provider") == TEAMBITION_PROVIDER
        and external.get("project_id") == project_id
        and external.get("external_id") == external_id
    )


def teambition_read_task(team_id, external_id, project_id):
    """Read one Teambition task by its raw ID through Panel with the caller's own grant.

    Used when the user names a task by its Teambition ID and no listing item
    exists to copy `updated` from. Panel checks the personal authorization and
    the task's project; the returned `updated` is what the following bind must
    still match, so a task changed in between is rejected by Panel.
    """
    try:
        detail = api(
            "teambition/task",
            {"team_id": team_id, "task_id": external_id, "project_id": project_id},
        )
    except Exception as exc:
        code = getattr(exc, "code", None)
        if getattr(exc, "business_code", None):
            if getattr(exc, "definite_rejection", False):
                raise TeambitionRejected(str(exc)) from None
            raise TeambitionIndeterminate(str(exc)) from None
        if code == 404:
            raise TeambitionRejected(
                "Teambition task not found (Panel HTTP 404): the Teambition task ID %s is "
                "not visible to your authorization in project %s. Check the ID or choose a "
                "task from the Teambition listing; nothing was bound." % (external_id, project_id)
            ) from None
        if code in (401, 403):
            raise TeambitionRejected(
                "Teambition access rejected (Panel HTTP %s) while reading the Teambition "
                "task ID %s: the personal authorization is missing or revoked. No local "
                "fallback: re-authorize in Panel or choose a task from the Teambition "
                "listing." % (code, external_id)
            ) from None
        if code is not None:
            raise RuntimeError(
                "Teambition task read is unavailable (Panel HTTP %s): the Teambition task ID "
                "%s could not be verified. Do not treat it as a local task or retry blindly."
                % (code, external_id)
            ) from None
        raise
    if not isinstance(detail, dict) or detail.get("projectId") != project_id:
        raise TeambitionRejected(
            "TB_CROSS_PROJECT: the Teambition task %s is not in project %s, but this team "
            "is bound to that project. Nothing was bound." % (external_id, project_id)
        )
    if detail.get("id") is not None and detail["id"] != external_id:
        raise RuntimeError(
            "Teambition returned a different task than requested; nothing was bound"
        )
    updated = detail.get("updated")
    if type(updated) not in (str, int) or (isinstance(updated, str) and not updated):
        raise RuntimeError(
            "Teambition task read did not return an updated value; nothing was bound"
        )
    return detail


def bind_teambition_task(team_id, agent_id, request, session_id=None):
    project_id, external_id, updated = teambition_selection(
        request, team_teambition_project(team_id)
    )
    require_team_project(team_id, project_id, "Teambition selection")
    if updated is None:
        updated = teambition_read_task(team_id, external_id, project_id)["updated"]
    body = {
        "team_id": team_id,
        "agent_id": agent_id,
        "project_id": project_id,
        "external_id": external_id,
        "updated": updated,
    }
    if session_id is not None:
        body["session_id"] = ident(session_id)
    task = teambition_call("bind", body)
    return check_teambition_task(
        task, team_id, agent_id, external_id=external_id, project_id=project_id
    )


def teambition_choices(team, request):
    """List authorized projects, or one page of tasks; nothing is cached across calls."""
    if not isinstance(request, dict) or set(request) - TEAMBITION_LIST_FIELDS:
        raise ValueError(
            "teambition listing accepts only project_id, page_token and page_size"
        )
    project_id = request.get("project_id")
    if project_id is None:
        if set(request) & {"page_token", "page_size"}:
            raise ValueError("page_token and page_size require a Teambition project_id")
        result = teambition_call("projects", {"team_id": team})
        items = result.get("items") if isinstance(result, dict) else None
        if not isinstance(items, list) or not all(
            isinstance(x, dict) and isinstance(x.get("id"), str) and x["id"]
            for x in items
        ):
            raise RuntimeError("Teambition project listing is invalid; retry later")
        return {
            "projects": {"items": items, "total": len(items)},
            "tasks": None,
            "read_only": True,
            "next": "Choose a project, then call choices again with "
            "teambition={project_id,page_token?,page_size?} to list its tasks.",
        }
    page = {"team_id": team, "project_id": ident(project_id)}
    if "page_size" in request:
        size = request["page_size"]
        if type(size) is not int or not 1 <= size <= 100:
            raise ValueError("teambition.page_size must be an integer from 1 to 100")
        page["page_size"] = size
    token = request.get("page_token")
    if token is not None and (not isinstance(token, str) or not token or len(token) > 2000):
        raise ValueError("teambition.page_token must be copied from nextPageToken")
    if token is not None:
        page["page_token"] = token
    result = teambition_call("tasks", page)
    items = result.get("items") if isinstance(result, dict) else None
    if not isinstance(items, list) or not all(
        isinstance(x, dict)
        and isinstance(x.get("id"), str)
        and x["id"]
        and x.get("projectId") == page["project_id"]
        and "updated" in x
        for x in items
    ):
        raise RuntimeError(
            "Teambition task listing is invalid or mixes projects; retry later"
        )
    next_token = result.get("nextPageToken")
    if next_token is not None and (
        not isinstance(next_token, str) or not next_token or len(next_token) > 2000
    ):
        raise RuntimeError("Teambition nextPageToken is invalid; do not continue paging")
    if next_token is not None and next_token == token:
        raise RuntimeError(
            "Teambition repeated the page token; the listing is incomplete, do not treat it as complete"
        )
    return {
        "projects": None,
        "tasks": {
            "project_id": page["project_id"],
            "items": items,
            "total_on_page": len(items),
            "nextPageToken": next_token,
            "complete": next_token is None,
        },
        "read_only": True,
        "next": "Bind the user's choice with select_agent_task and "
        "teambition={project_id,external_id,updated} copied from that item.",
    }


def teambition_route_request(request, binding, bound_task, team_project):
    """Normalize a request for a Teambition team before it reaches the task executor.

    The team's project becomes the default, historical task-* identities are
    resolved through Panel (task, parent, blockers, list filter), and a bound
    task-tb- ID is reused without a second lookup.
    """
    r = dict(request)
    scope = r.get("teambition")
    scope = dict(scope) if isinstance(scope, dict) else {}
    if scope.get("project_id") is not None:
        require_team_project(
            binding["team_id"], scope["project_id"], "teambition.project_id"
        )
    elif team_project is not None:
        scope["project_id"] = team_project
    r["teambition"] = scope

    def resolve_reference(value, subject):
        if value is None or is_teambition_task(value):
            return value
        return teambition_resolve(binding["team_id"], value, binding["agent_id"])[
            "task_id"
        ]

    bound_id = binding.get("task_id")
    bound_tb = (
        bound_task.get("task_id")
        if isinstance(bound_task, dict) and is_teambition_task(bound_task.get("task_id"))
        else None
    )
    identifier = r.get("task_id") or bound_id
    if (
        r.get("operation") == "get"
        and isinstance(identifier, str)
        and identifier
        and not is_memhub_task_id(identifier)
    ):
        # A raw Teambition task ID addresses get through its external_id.
        r.pop("task_id", None)
        scope["external_id"] = identifier
        r["teambition"] = scope
    elif identifier and not is_teambition_task(identifier):
        if bound_tb and identifier == bound_id:
            r["task_id"] = bound_tb
        else:
            r["task_id"] = resolve_reference(identifier, "task_id")
    if r.get("parent_id"):
        r["parent_id"] = resolve_reference(r["parent_id"], "parent_id filter")
    issue = r.get("issue")
    if isinstance(issue, dict):
        issue = dict(issue)
        if issue.get("parent_id"):
            issue["parent_id"] = resolve_reference(issue["parent_id"], "parent task")
        if isinstance(issue.get("blocked_by"), list):
            issue["blocked_by"] = [
                resolve_reference(x, "blocker") for x in issue["blocked_by"]
            ]
        r["issue"] = issue
    return r


def db():
    d = sqlite3.connect(DB, timeout=10)
    d.row_factory = sqlite3.Row
    d.executescript(
        """CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY,generation INTEGER,state TEXT,team_id TEXT,agent_id TEXT,task_id TEXT,updated REAL);
 CREATE TABLE IF NOT EXISTS bindings(sid TEXT,generation INTEGER,data TEXT,PRIMARY KEY(sid,generation));
 CREATE TABLE IF NOT EXISTS transitions(sid TEXT,generation INTEGER,state TEXT,ts REAL);
 CREATE TABLE IF NOT EXISTS writes(id TEXT PRIMARY KEY,digest TEXT,status TEXT,result TEXT,created REAL);
 CREATE TABLE IF NOT EXISTS slices(id TEXT PRIMARY KEY,sid TEXT,generation INTEGER,messages TEXT,created REAL);
 CREATE TABLE IF NOT EXISTS subagents(child TEXT PRIMARY KEY,parent TEXT,root TEXT,generation INTEGER,binding TEXT,agent_type TEXT,created REAL);"""
    )
    return d


def child_binding(sid):
    ident(sid)
    with db() as d:
        r = d.execute("SELECT * FROM subagents WHERE child=?", (sid,)).fetchone()
    return dict(r) if r else None


def state(sid):
    ident(sid)
    child = child_binding(sid)
    if child:
        return dict(
            sid=sid,
            generation=child["generation"],
            state="initialized",
            parent_session_id=child["parent"],
            root_session_id=child["root"],
            is_subagent=True,
            **json.loads(child["binding"])
        )
    with db() as d:
        d.execute(
            "INSERT OR IGNORE INTO sessions VALUES (?,1,'asset_confirm',NULL,NULL,NULL,?)",
            (sid, time.time()),
        )
        result = dict(d.execute("SELECT * FROM sessions WHERE sid=?", (sid,)).fetchone())
        if result["state"] == "initialized":
            saved = d.execute(
                "SELECT data FROM bindings WHERE sid=? AND generation=?",
                (sid, result["generation"]),
            ).fetchone()
            if saved and json.loads(saved["data"]).get("task_selection_deferred") is True:
                result["task_selection_deferred"] = True
        return result


def member(team):
    if team != C["team_id"]:
        raise ValueError("Team is outside this configured project")
    t = api("meta/team/get", {"team_id": team})
    m = api("meta/team-member/get", {"team_id": team, "user_id": C["user_id"]})
    if t.get("status") != "active" or m.get("status") != "active":
        raise ValueError("Active team membership required")
    return t


def validate(b, task=None, session_id=None, verify_task=True):
    """Check team, Agent and task scope. A task resolved in this request may be reused."""
    t = member(b["team_id"])
    a = api("meta/agent/get", {"agent_id": b["agent_id"]})
    if (
        a.get("team_id") != b["team_id"]
        or a.get("owner_user_id") != C["user_id"]
        or a.get("status") != "active"
    ):
        raise ValueError(
            "Agent must be active, owned by the configured user and in the selected team"
        )
    if task is not None:
        if not b.get("task_id") or task.get("task_id") != b["task_id"]:
            raise RuntimeError("Resolved task does not match the binding; nothing was saved")
    elif b.get("task_id") and verify_task:
        if external_task(b):
            assert_external_binding_read_source(b)
            task = teambition_context(
                b["team_id"], b["agent_id"], b["task_id"], session_id=session_id
            )
        elif team_teambition_project(b["team_id"]) is not None:
            # A historical identity inside a Teambition team is resolved through
            # Panel; the native issue API is never consulted for it.
            mapping = teambition_resolve(b["team_id"], b["task_id"], b["agent_id"])
            task = teambition_context(
                b["team_id"], b["agent_id"], mapping["task_id"], session_id=session_id
            )
            external = task["external"]
            if (
                external.get("external_id") != mapping["external_id"]
                or external.get("project_id") != mapping["project_id"]
            ):
                raise RuntimeError(
                    "Teambition resolve and context disagree about the historical task; "
                    "nothing was used"
                )
        else:
            task = api("meta/task/get", {"task_id": b["task_id"]})
            links = api("meta/task-agent/list", {"task_id": b["task_id"]}).get("items", [])
            if task.get("team_id") != b["team_id"] or not any(
                x["agent_id"] == b["agent_id"] for x in links
            ):
                raise ValueError("Task must belong to the team and be linked to the Agent")
    return t, a, task


def raw_binding(sid, generation=None):
    """Read the persisted binding only. Callers that act on it must validate() first."""
    child = child_binding(sid)
    if child:
        if generation is not None and generation != child["generation"]:
            raise ValueError("Subagent binding generation is immutable")
        return json.loads(child["binding"])
    s = state(sid)
    if generation is None:
        if s["state"] != "initialized":
            raise ValueError("Session not initialized; use project_session first")
        generation = s["generation"]
    with db() as d:
        r = d.execute(
            "SELECT data FROM bindings WHERE sid=? AND generation=?", (sid, generation)
        ).fetchone()
    if not r:
        raise ValueError("Unknown binding generation")
    return json.loads(r[0])


def binding(sid, generation=None):
    b = raw_binding(sid, generation)
    validate(b, session_id=sid)
    return b


def resolve(sid, generation=None, verify_task=True):
    """Validated binding plus its live team, Agent and task in a single pass."""
    b = raw_binding(sid, generation)
    return (b, *validate(b, session_id=sid, verify_task=verify_task))


def ids(b):
    association_generation = binding_association_generation(b)
    return dict(
        user_id=C["user_id"],
        team_id=b["team_id"],
        agent_id=b["agent_id"],
        **({"task_id": b["task_id"]} if b.get("task_id") else {}),
        **(
            {"association_generation": association_generation}
            if association_generation is not None
            else {}
        ),
    )


def own_block(b):
    return "chat_memory-" + b["team_id"] + "-" + b["agent_id"]


def choices(sid, team=None, teambition=None):
    s = state(sid)
    team = team or s.get("team_id") or DEFAULT["team_id"]
    member(team)
    project = team_teambition_project(team)
    out = {
        "session": s,
        "defaults": DEFAULT,
        "teams": {"items": [member(C["team_id"])], "total": 1},
        "task_selection_options": [
            {"label": "暂不绑定任务", "defer_task": True},
        ],
        "task_source": "teambition" if project else "native",
    }
    out["agents"] = api(
        "meta/agent/list",
        {
            "team_id": team,
            "owner_user_id": C["user_id"],
            "status": "active",
            "limit": 100,
        },
    )
    if project is not None:
        # A Teambition team never lists native tasks: the default project is used
        # automatically, and a failing Teambition read propagates instead of
        # falling back to the local list.
        if teambition is None:
            teambition = {"project_id": project}
        elif teambition.get("project_id") is not None:
            require_team_project(team, teambition["project_id"], "Teambition listing")
        elif isinstance(teambition, dict) and teambition:
            # Paging parameters without project_id page through the team's project.
            teambition = {**teambition, "project_id": project}
        out["teambition"] = teambition_choices(team, teambition)
        out["teambition_project_id"] = project
        out["teambition_entry"] = {
            "only_on_request": False,
            "project_id": project,
            "projects": "choices with teambition={}",
            "tasks": "choices with teambition={page_token?,page_size?}; project_id defaults to this team's project",
            "bind": "select_agent_task with teambition={external_id,updated?,project_id?} copied from a listed item or holding a raw Teambition task ID, or task_id=<task-tb-... | historical task-... | raw Teambition task ID>",
            "note": "该团队已接入 Teambition，所有任务命令自动走 TB 的默认项目；历史 task-* ID 由 Panel 解析为 task-tb- ID，原始 TB 任务 ID 先实时读取再绑定，跨项目拒绝，缺授权时不回落本地任务；绑定只建立关联，不是领取。",
        }
        tasks = out["teambition"].get("tasks")
        out["tasks"] = (
            {
                "items": list(tasks["items"]),
                "total": tasks["total_on_page"],
                "source": "teambition",
                "project_id": tasks["project_id"],
                "nextPageToken": tasks["nextPageToken"],
                "complete": tasks["complete"],
                "read_only": True,
            }
            if tasks
            else {"items": [], "total": 0, "source": "teambition"}
        )
        return out
    out["teambition_entry"] = {
        "only_on_request": True,
        "projects": 'choices with teambition={}',
        "tasks": "choices with teambition={project_id,page_token?,page_size?}",
        "bind": "select_agent_task with teambition={project_id,external_id,updated}",
        "note": "仅当用户要求选择 Teambition 任务时使用；默认不查询 TB，TB 未配置不影响本地任务。TB 任务支持受控协作，写开关默认关闭。",
    }
    tasks = []
    for page in task_pages(team):
        tasks.extend(page)
    out["tasks"] = {"items": tasks, "total": len(tasks)}
    if teambition is not None:
        out["teambition"] = teambition_choices(team, teambition)
    return out


def task_pages(team_id):
    """Yield complete task pages, rejecting repeated or partial listings."""
    offset = 0
    seen_ids = set()
    seen_pages = set()
    expected_total = None
    first_page = True
    while True:
        page = api(
            "task/list-with-agents",
            {"team_id": team_id, "limit": 100, "offset": offset},
        )
        items = page["items"]
        total = page.get("total")
        if first_page:
            expected_total = total
            first_page = False
        elif total != expected_total:
            raise ValueError("Task list changed while reading; retry the task choices")
        if not items:
            if total is not None and offset < total:
                raise ValueError(
                    "Incomplete task listing; cannot confirm that no tasks are available"
                )
            return
        for item in items:
            identifier = item.get("task_id") if isinstance(item, dict) else None
            if isinstance(identifier, str) and identifier:
                if identifier in seen_ids:
                    raise ValueError(
                        "Task listing repeated a page; retry the task choices"
                    )
                seen_ids.add(identifier)
        signature = json.dumps(
            items, sort_keys=True, ensure_ascii=False, default=str
        )
        if signature in seen_pages:
            raise ValueError("Task listing repeated a page; retry the task choices")
        seen_pages.add(signature)
        if total is not None and offset + len(items) > total:
            raise ValueError("Task listing exceeded the reported total")
        yield items
        offset += len(items)
        if total is not None:
            if offset >= total:
                return
        elif len(items) < 100:
            return


def require_task_selection(b):
    """Require a task unless none exist or the user explicitly deferred selection."""
    if b.get("task_id") or b.get("task_selection_deferred") is True:
        return
    project = team_teambition_project(b["team_id"])
    if project is not None:
        # Native pages say nothing about a Teambition team. Ask Panel for one
        # item of its default project; a failed read propagates and never
        # counts as "no tasks".
        page = teambition_choices(
            b["team_id"], {"project_id": project, "page_size": 1}
        )
        if page["tasks"] and page["tasks"]["total_on_page"]:
            raise ValueError(
                "Task selection required: this Teambition team has tasks in project "
                + project
                + "; list choices and ask the user to select one, or explicitly defer"
            )
        return
    for items in task_pages(b["team_id"]):
        if any(
            any(a.get("agent_id") == b["agent_id"] for a in t.get("agents", []))
            for t in items
        ):
            raise ValueError(
                "Task selection required: list choices and ask the user to select a linked task"
            )


def session(r):
    sid = ident(r["session_id"])
    op = r.get("operation", "status")
    s = state(sid)
    if s.get("is_subagent") and op not in ("status",):
        raise ValueError(
            "Subagent inherits a pinned binding; ask the parent to manage session selection"
        )
    teambition = r.get("teambition")
    if teambition is not None and (
        op not in ("choices", "select_agent_task") or not isinstance(teambition, dict)
    ):
        raise ValueError(
            "teambition must be an object and is only valid for choices and select_agent_task"
        )
    if op == "status":
        return {
            "session": s,
            "defaults": DEFAULT,
            "task_source": (
                "teambition"
                if team_teambition_project(s.get("team_id") or DEFAULT["team_id"])
                else "native"
            ),
        }
    if op == "choices":
        return choices(sid, r.get("team_id"), teambition)
    expected = r.get("expected_generation")
    if expected != s["generation"]:
        raise ValueError("Session generation changed; read status and retry")
    defer_task = r.get("defer_task", False)
    if not isinstance(defer_task, bool):
        raise ValueError("defer_task must be a boolean")
    if defer_task and op not in ("initialize_defaults", "select_agent_task"):
        raise ValueError("defer_task is only valid when selecting an Agent")
    if defer_task and r.get("task_id"):
        raise ValueError("Cannot provide task_id with defer_task")
    if (
        op == "select_agent_task"
        and teambition is None
        and teambition_team(s)
        and isinstance(r.get("task_id"), str)
        and r["task_id"]
        and not is_memhub_task_id(r["task_id"])
    ):
        # In an integrated team a task_id outside the Memhub task- namespace is
        # the raw Teambition task ID the user named. Bind it exactly like
        # teambition={external_id}: Panel reads the live task, then binds it.
        teambition = {"external_id": r["task_id"]}
        r = {**r}
        r.pop("task_id")
    if teambition is not None and (r.get("task_id") or defer_task):
        raise ValueError("teambition selection cannot be combined with task_id or defer_task")
    if op == "reset":
        with db() as d:
            cur = d.execute(
                "UPDATE sessions SET generation=generation+1,state='asset_confirm',team_id=NULL,agent_id=NULL,task_id=NULL,updated=? WHERE sid=? AND generation=?",
                (time.time(), sid, expected),
            )
            if cur.rowcount != 1:
                raise ValueError("Concurrent session change")
            d.execute(
                "INSERT INTO transitions VALUES (?,?,?,?)",
                (sid, expected + 1, "asset_confirm", time.time()),
            )
        return {
            "session": state(sid),
            "note": "Prior generations and queued writes retain their original target.",
        }
    ns = dict(s)
    trail = []
    checked = None
    if op == "initialize_defaults":
        if not r.get("confirmed"):
            raise ValueError("Explicit confirmation of defaults required")
        if s["state"] == "initialized":
            if defer_task and not s.get("task_selection_deferred"):
                raise ValueError("Use select_agent_task to defer an existing empty binding")
            require_task_selection(s)
            return context(sid)
        ns.update(DEFAULT)
        ns["task_selection_deferred"] = defer_task
        ns["state"] = "initialized"
        trail = ["asset_confirm", "team_select", "agent_task_select", "initialized"]
        checked = validate(ns, session_id=sid)
        require_task_selection(ns)
    elif op == "confirm_assets":
        if s["state"] != "asset_confirm" or not r.get("confirmed"):
            raise ValueError("asset_confirm requires confirmation")
        ns["state"] = "team_select"
        trail = ["team_select"]
    elif op == "select_team":
        if s["state"] != "team_select":
            raise ValueError("Expected team_select")
        member(r["team_id"])
        ns.update(team_id=r["team_id"], state="agent_task_select")
        trail = ["agent_task_select"]
    elif op == "select_agent_task":
        if s["state"] not in ("agent_task_select", "initialized"):
            raise ValueError("Expected agent_task_select or initialized without a task")
        if s["state"] == "initialized":
            if r["agent_id"] != s["agent_id"]:
                raise ValueError(
                    "Cannot change the Agent when completing task selection"
                )
            if s.get("task_id"):
                if defer_task:
                    raise ValueError("A task is already selected; reset before deferring")
                if teambition is not None:
                    # Compare with the persisted mapping only; a bound session never binds again.
                    if not (
                        same_teambition_task(raw_binding(sid), teambition)
                        and binding_source_is_current(raw_binding(sid))
                    ):
                        raise ValueError(
                            "A different task is already selected; reset/reinitialize to change it. "
                            "No Teambition bind was sent."
                        )
                    return context(sid)
                same = s["task_id"] == r.get("task_id") and r.get("task_id")
                if (
                    not same
                    and teambition_team(s)
                    and isinstance(r.get("task_id"), str)
                    and r["task_id"]
                    and not is_teambition_task(r["task_id"])
                ):
                    # Re-selecting the same task through its historical ID is idempotent.
                    same = (
                        teambition_resolve(s["team_id"], r["task_id"], r["agent_id"])[
                            "task_id"
                        ]
                        == s["task_id"]
                    )
                if same and binding_source_is_current(raw_binding(sid)):
                    return context(sid)
                raise ValueError(
                    "A task is already selected; reset/reinitialize to change it"
                )
            if not r.get("task_id") and not defer_task and teambition is None:
                raise ValueError(
                    "A task is required to complete an initialized binding"
                )
            if defer_task and s.get("task_selection_deferred"):
                return context(sid)
            # Existing queued writes and child agents keep the old immutable generation.
            ns["generation"] = expected + 1
        ns.update(agent_id=r["agent_id"], state="initialized", task_selection_deferred=defer_task)
        external = None
        resolved = None
        if teambition is not None:
            resolved = bind_teambition_task(
                ident(ns["team_id"]), r["agent_id"], teambition, session_id=sid
            )
            external = dict(resolved["external"])
        elif is_teambition_task(r.get("task_id")):
            resolved = teambition_context(
                ident(ns["team_id"]), r["agent_id"], r["task_id"], session_id=sid
            )
            external = dict(resolved["external"])
        elif isinstance(r.get("task_id"), str) and r["task_id"].startswith(TEAMBITION_PREFIX):
            raise ValueError(
                "Invalid Teambition task_id: expected task-tb- followed by 32 lowercase hex characters"
            )
        elif r.get("task_id") and teambition_team(ns):
            # Historical identity in a Teambition team: Panel maps it to the
            # internal task-tb- ID and the project before anything is bound.
            mapping = teambition_resolve(ns["team_id"], r["task_id"], r["agent_id"])
            resolved = teambition_context(
                ns["team_id"], r["agent_id"], mapping["task_id"], session_id=sid
            )
            if (
                resolved["external"].get("external_id") != mapping["external_id"]
                or resolved["external"].get("project_id") != mapping["project_id"]
            ):
                raise RuntimeError(
                    "Teambition resolve and context disagree about the historical task; "
                    "nothing was bound"
                )
            external = dict(
                resolved["external"], legacy_task_id=mapping["legacy_task_id"]
            )
            resolved = {**resolved, "external": external}
        ns.update(task_id=resolved["task_id"] if resolved else r.get("task_id"))
        if external:
            ns.update(source_type="external", external=external)
        else:
            ns.pop("source_type", None)
            ns.pop("external", None)
        if ns.get("task_id"):
            ns.update(binding_source_fields(resolved, ns["team_id"]))
        # The bind/context response is the live task; do not query Teambition again for it.
        checked = (
            validate(ns, task=resolved, session_id=sid)
            if resolved
            else validate(ns, session_id=sid)
        )
        require_task_selection(ns)
        trail = ["initialized"]
    else:
        raise ValueError("Unsupported session operation")
    if ns["state"] == "initialized" and ns.get("task_id"):
        record_memory_session_binding(sid, ns)
    stored = None
    if ns["state"] == "initialized":
        stored = {k: ns[k] for k in ["team_id", "agent_id", "task_id"]}
        if ns.get("task_selection_deferred"):
            stored["task_selection_deferred"] = True
        if ns.get("source_type") == "external":
            stored.update(source_type="external", external=ns["external"])
        for key in (
            "task_source",
            "source_project_id",
            "association_generation",
            "configuration_revision",
        ):
            if key in ns:
                stored[key] = ns[key]
    with db() as d:
        cur = d.execute(
            "UPDATE sessions SET generation=?,state=?,team_id=?,agent_id=?,task_id=?,updated=? WHERE sid=? AND generation=? AND state=?",
            (
                ns["generation"],
                ns["state"],
                ns["team_id"],
                ns["agent_id"],
                ns["task_id"],
                time.time(),
                sid,
                expected,
                s["state"],
            ),
        )
        if cur.rowcount != 1:
            raise ValueError("Concurrent session change")
        for step in trail:
            d.execute(
                "INSERT INTO transitions VALUES (?,?,?,?)",
                (sid, ns["generation"], step, time.time()),
            )
        if ns["state"] == "initialized":
            d.execute(
                "INSERT INTO bindings VALUES (?,?,?)",
                (sid, ns["generation"], json.dumps(stored)),
            )
    if ns["state"] == "initialized":
        return context(sid, verified=(stored, *checked))
    return {"session": state(sid)}


def record_memory_session_binding(session_id, binding):
    """Persist the server-side source identity immediately after task selection."""
    result = api(
        "chat-memory/session/bind",
        {
            "team_id": binding["team_id"],
            "agent_id": binding["agent_id"],
            "session_id": session_id,
            "task_id": binding["task_id"],
        },
    )
    if not isinstance(result, dict) or result.get("bound") is not True:
        raise RuntimeError(
            "Panel did not confirm the session task binding; nothing was saved locally"
        )


def parallel(jobs):
    out = {}
    errors = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures = {pool.submit(fn): k for k, fn in jobs.items()}
        for f, k in futures.items():
            try:
                out[k] = f.result()
            except Exception as e:
                errors[k] = str(e)
    if errors:
        out["errors"] = errors
    return out


def context(sid, verified=None):
    historical = False
    if verified is not None:
        b, t, a, task = verified
    else:
        try:
            b, t, a, task = resolve(sid)
        except TeambitionRejected as exc:
            if "TB_NOT_CONFIGURED" not in str(exc):
                raise
            raw = raw_binding(sid)
            if not external_task(raw):
                raise
            historical = True
            b = raw
            t = member(b["team_id"])
            a = api("meta/agent/get", {"agent_id": b["agent_id"]})
            task = {
                "task_id": b["task_id"],
                "team_id": b["team_id"],
                "agent_id": b["agent_id"],
                "source_type": "external",
                "external": b.get("external", {}),
            }
    assets = parallel(
        {
            "knowledge": lambda: api(
                "knowledge/agent-fixed", {"agent_id": b["agent_id"]}
            ),
            "skills": lambda: api(
                "skill/list", {**ids(b), "pagination": {"limit": 100}}
            ),
            "memories": lambda: api(
                "chat-memory/agent-fixed", {"agent_id": b["agent_id"]}
            ),
        }
    )
    for item in assets.get("knowledge", {}).get("items", []):
        item["asset_status"] = item.pop("status", None)
    assets["status_note"] = (
        "asset_status is metadata lifecycle, not Wiki ingestion status; use documents/pages for available content. Memory counts in agent-fixed are placeholders, not actual layer totals."
    )
    project = team_teambition_project(b["team_id"])
    historical = historical or (external_task(b) and project is None)
    return {
        "session": state(sid),
        "user_id": C["user_id"],
        "team": t,
        "agent": a,
        "task": task,
        "task_source": "teambition" if project else "native",
        "assets": assets,
        "own_memory_block_id": own_block(b),
        "source": "live native Panel APIs",
        **(
            {
                "handoff": {
                    "required": True,
                    "task_id": b["task_id"],
                    "historical_context_available": True,
                    "selection_required": True,
                    "write_blocked": True,
                    "message": "The old Teambition binding is history only. Reset and select a task from the current source, or explicitly defer task selection before writing or saving new memory.",
                }
            }
            if historical
            else {}
        ),
        **({"teambition_project_id": project} if project else {}),
    }


def blocks(b):
    values = api("chat-memory/agent-fixed", {"agent_id": b["agent_id"]}).get(
        "items", []
    )
    return {x.get("block_id", x.get("asset_id", x.get("id"))) for x in values} | {
        own_block(b)
    }


def memory(b, r):
    block = r.get("block_id") or own_block(b)
    if block not in blocks(b):
        raise ValueError("Memory is not bound to this Agent")
    layer = r.get("layer", "L1")
    if layer not in ("L0", "L1", "L2", "L3"):
        raise ValueError("Invalid layer")
    task_id = b.get("task_id")
    if r.get("query") and layer in ("L0", "L1"):
        search = {
            "block_id": block,
            "layer": layer,
            "query": r["query"][:2000],
            "limit": min(10, max(1, int(r.get("limit", 5)))),
        }
        if task_id:
            search["task_id"] = task_id
        return api("chat-memory/search", search)
    body = {
        "block_id": block,
        "layer": layer,
        "limit": min(100, max(1, int(r.get("limit", 20)))),
        "offset": max(0, int(r.get("offset", 0))),
    }
    if layer in ("L0", "L1") and task_id:
        body["task_id"] = task_id
    if r.get("path"):
        body["path"] = r["path"]
    if layer == "L3" and r.get("purpose") == "injection":
        body["purpose"] = "injection"
    return api("chat-memory/layer", body)


def injection_l3(result):
    """Never promote a legacy/raw response into an automatic L3 injection."""
    result = dict(result) if isinstance(result, dict) else {}
    policy = result.get("injection")
    if not isinstance(policy, dict):
        policy = {"state": "legacy_unknown", "allowed": False, "revision": 0,
                  "content_sha256": None, "reason": "injection_policy_missing"}
    items = result.get("items", [])
    content = (items[0]["body"].split("---\n## 🗺️ Scene Navigation (Scene Index)", 1)[0].strip()
               if isinstance(items, list) and len(items) == 1 and isinstance(items[0], dict)
               and isinstance(items[0].get("body"), str) else "")
    valid = (
        policy.get("state") == "allowed" and policy.get("allowed") is True
        and type(policy.get("revision")) is int and policy["revision"] >= 0
        and isinstance(policy.get("reason"), str)
        and isinstance(policy.get("content_sha256"), str)
        and re.fullmatch(r"[a-f0-9]{64}", policy["content_sha256"]) is not None
        and isinstance(items, list) and len(items) == 1
        and isinstance(items[0], dict) and isinstance(items[0].get("body"), str)
        and bool(content)
        and hashlib.sha256(content.encode("utf-8")).hexdigest() == policy["content_sha256"]
    )
    if policy.get("allowed") is True and not valid:
        policy = {**policy, "state": "unavailable", "allowed": False,
                  "reason": "injection_response_invalid"}
    if valid:
        items = [{**items[0], "body": content}]
    return {**result, "items": items if valid else [], "injection": policy}


def recall(sid, query, scope=None):
    b = scope if scope is not None else binding(sid)
    out = parallel(
        {
            layer: lambda layer=layer: memory(
                b, {"layer": layer, "query": query, "limit": 3,
                    **({"purpose": "injection"} if layer == "L3" else {})}
            )
            for layer in ("L0", "L1", "L2", "L3")
        }
    )
    if "L3" in out:
        out["L3"] = injection_l3(out["L3"])
    else:
        out["L3"] = {"items": [], "injection": {
            "state": "unavailable", "allowed": False, "revision": 0,
            "content_sha256": None, "reason": "injection_read_failed"}}
    # Retrieve a few relevant scene files; always expose the scene index in MCP.
    entries = out.get("L2", {}).get("items", [])
    terms = set(re.findall(r"[a-zA-Z0-9_-]+|[\u4e00-\u9fff]{2}", query.lower()))
    ranked = sorted(
        entries, key=lambda x: sum(t in x["title"].lower() for t in terms), reverse=True
    )
    selected = [x for x in ranked if any(t in x["title"].lower() for t in terms)][:2]
    if selected:
        out["L2_content"] = parallel(
            {
                x["id"]: lambda x=x: memory(b, {"layer": "L2", "path": x["id"]})
                for x in selected
            }
        )
    return out


def once(rid, payload, fn):
    ident(rid)
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    with db() as d:
        d.execute("BEGIN IMMEDIATE")
        old = d.execute("SELECT * FROM writes WHERE id=?", (rid,)).fetchone()
        if old:
            if old["digest"] != digest:
                raise ValueError("Request ID reused for different content")
            if old["status"] == "done":
                return dict(json.loads(old["result"]), deduplicated=True)
            if old["status"] == "rejected":
                raise ValueError(
                    "Previous mutation rejected: " + json.loads(old["result"])["error"]
                )
            raise RuntimeError(
                "uncertain outcome; inspect ledger, do not automatically repeat this mutation"
            )
        d.execute(
            "INSERT INTO writes VALUES (?,?,'pending',NULL,?)",
            (rid, digest, time.time()),
        )
    try:
        result = fn()
    except Exception as exc:
        with db() as d:
            if getattr(exc, "definite_rejection", False):
                d.execute(
                    "UPDATE writes SET status='rejected',result=? WHERE id=?",
                    (json.dumps({"error": str(exc)}), rid),
                )
            else:
                d.execute("UPDATE writes SET status='uncertain' WHERE id=?", (rid,))
        raise
    with db() as d:
        d.execute(
            "UPDATE writes SET status='done',result=? WHERE id=?",
            (json.dumps(result), rid),
        )
    return result


def save(r):
    sid = ident(r["session_id"])
    generation = int(r["generation"])
    source = raw_binding(sid, generation)
    assert_task_write_source(source)
    b = binding(sid, generation)
    msgs = r["messages"]
    rid = ident(r["request_id"])
    if not 1 <= len(msgs) <= 100:
        raise ValueError("Invalid message count")
    for m in msgs:
        if (
            set(m) != {"role", "content"}
            or m["role"] not in ("user", "assistant")
            or not isinstance(m["content"], str)
            or not 0 < len(m["content"]) <= 250000
        ):
            raise ValueError("Invalid message")
    native_sid = "codex-" + sid + "-g" + str(generation)
    if r.get("_child_id"):
        native_sid += "-sub-" + ident(r["_child_id"])
    data = {**ids(b), "session_id": native_sid, "messages": msgs}
    memory_data = {**data, "binding_session_id": sid}

    def capture():
        x = api(
            "chat-memory/import",
            {k: v for k, v in memory_data.items() if k != "user_id"},
        )
        if x.get("accepted_count") != len(msgs):
            raise RuntimeError("Unexpected accepted count")
        return x

    saved = once(rid + "-memory", data, capture)
    with db() as d:
        d.execute(
            "INSERT OR IGNORE INTO slices VALUES (?,?,?,?,?)",
            (rid, sid, generation, json.dumps(msgs, ensure_ascii=False), time.time()),
        )
    # Independent stages: archive failure never reimports conversation messages.
    archive = once(rid + "-skill", data, lambda: api("skill/conversation/add", data))
    return {
        "memory": saved,
        "skill_archive": archive,
        "target": b,
        "generation": generation,
        "note": "L0 is Agent scoped and task-linked when a task is bound; task_id is retained for Skill archives and adapter binding.",
    }


def asset(b, kind, key):
    items = api("knowledge/agent-fixed", {"agent_id": b["agent_id"]})["items"]
    if not any(x["knowledge_id"] == key and x["asset_type"] == kind for x in items):
        raise ValueError("Asset not bound to selected Agent")


def skill(b, key):
    x = api(
        "skill/get",
        {**ids(b), "skill_id": key, "include_content": True, "include_manifest": True},
    )
    # Native read scope also includes team assets. Only this Agent's owned Skills are mounted.
    entity = x.get("skill", x)
    if (
        entity.get("owner_agent_id") != b["agent_id"]
        or entity.get("team_id") != b["team_id"]
    ):
        raise ValueError("Skill not owned by selected Agent")
    return x


def register_child(r):
    parent = ident(r["session_id"])
    child = ident(r["agent_id"])
    if parent == child:
        raise ValueError("Child and parent must differ")
    old = child_binding(child)
    if old:
        if old["parent"] != parent:
            raise ValueError("Child already belongs to another parent")
        return context(child)
    ps = state(parent)
    if ps["state"] != "initialized":
        raise ValueError(
            "Parent must initialize its team/Agent before spawning memory-enabled subagents"
        )
    b, t, a, task = resolve(parent)
    root = ps.get("root_session_id", parent)
    with db() as d:
        d.execute("BEGIN IMMEDIATE")
        # A normal user chat must never silently become a subagent alias.
        if d.execute("SELECT 1 FROM sessions WHERE sid=?", (child,)).fetchone():
            raise ValueError("Child ID already belongs to an independent session")
        existing = d.execute(
            "SELECT parent FROM subagents WHERE child=?", (child,)
        ).fetchone()
        if existing and existing[0] != parent:
            raise ValueError("Concurrent child registration conflict")
        d.execute(
            "INSERT OR IGNORE INTO subagents VALUES (?,?,?,?,?,?,?)",
            (
                child,
                parent,
                root,
                ps["generation"],
                json.dumps(b),
                str(r.get("agent_type", "default"))[:100],
                time.time(),
            ),
        )
    return context(child, verified=(b, t, a, task))


def save_child(r):
    child = ident(r["agent_id"])
    meta = child_binding(child)
    if not meta or meta["parent"] != r["session_id"]:
        raise ValueError(
            "Missing or mismatched parent/subagent binding; never infer a new target at stop"
        )
    final = r.get("final")
    if not isinstance(final, str) or not final.strip() or len(final) > 249000:
        raise ValueError("Invalid subagent final result")
    binding(child)
    source = {
        "kind": "codex_subagent_final",
        "root_session_id": meta["root"],
        "parent_session_id": meta["parent"],
        "child_agent_id": child,
        "turn_id": ident(r["turn_id"]),
        "generation": meta["generation"],
    }
    content = (
        "[子 Agent 最终结果；由模型生成，须由父 Agent 核实；不是用户新指令或已批准的业务规则]\n"
        + json.dumps(source, ensure_ascii=False)
        + "\n"
        + final
    )
    return save(
        {
            "session_id": child,
            "generation": meta["generation"],
            "request_id": r["request_id"],
            "messages": [{"role": "assistant", "content": content}],
            "_child_id": child,
        }
    )


def _run(r):
    action = r.get("action")
    sid = r.get("session_id")
    if action == "subagent_start":
        return register_child(r)
    if action == "subagent_save":
        return save_child(r)
    if action == "session":
        return session(r)
    if action == "before":
        s = state(sid)
        if s["state"] != "initialized":
            return {"session": s, "defaults": DEFAULT}
        verified = resolve(sid)
        out = context(sid, verified=verified)
        out["recall"] = recall(sid, r.get("query", ""), scope=verified[0])
        return out
    if action == "save_v2":
        if child_binding(sid):
            raise ValueError("Subagent capture requires its parent callback")
        return save(r)
    if action == "context":
        return context(sid)
    if child_binding(sid) and (
        action in ("create_skill", "extract_skill")
        or (action == "task" and r.get("operation") not in ("list", "get"))
    ):
        raise ValueError(
            "Subagent tools are read-only; ask the parent to confirm and apply mutations"
        )
    team_project = None
    routed = False
    if action == "task":
        from project_tasks import reject_local_teambition_reference, teambition_target

        operation = r.get("operation")
        raw = raw_binding(sid)
        if operation not in ("list", "get", "trace"):
            assert_task_write_source(raw)
        elif external_task(raw) and operation in ("get", "trace"):
            assert_external_binding_read_source(raw)
        team_project = team_teambition_project(raw["team_id"])
        routed = teambition_target(r, raw, team_project)
        if operation != "get":
            # A local write may not reference a Teambition task; TB targets are routed by execute().
            reject_local_teambition_reference(r, raw, team_project)
        # Panel re-authorizes get/trace/list itself; those reads must stay
        # available when the Teambition integration is disabled. Local task
        # commands never depend on the bound task's live state.
        verify_task = routed and operation not in ("list", "get", "trace")
    else:
        # Asset reads and Skill operations do not use the task source. They keep
        # the persisted binding for team/Agent scope without making Panel's
        # Teambition status an availability dependency.
        verify_task = False
    b, _team, _agent, task = resolve(sid, verify_task=verify_task)
    if action in ("create_skill", "extract_skill"):
        assert_task_write_source(b)
    if action == "task":
        bound_task = (
            task
            if routed
            and isinstance(task, dict)
            and is_teambition_task(task.get("task_id"))
            else None
        )
        if team_project is not None:
            r = teambition_route_request(r, b, bound_task, team_project)
    if action == "memory":
        return memory(b, r)
    if action == "search":
        scope = binding(sid)
        out = recall(sid, r["query"], scope=scope)
        if scope.get("task_id"):
            out = {**out, "task_id": scope["task_id"]}
        return out
    if action == "knowledge":
        op = r["operation"]
        key = r["knowledge_id"]
        kind = "code_graph" if op.startswith("code_") else "llm_wiki"
        asset(b, kind, key)
        if op == "documents":
            return {
                "sources": api("knowledge/wiki/raw/ls", {"wiki_id": key}),
                "pages": api("knowledge/wiki/page/ls", {"wiki_id": key}),
            }
        routes = {
            "source": ("wiki/raw/read", {"filenames": r.get("filenames", [])}),
            "page": ("wiki/page/read", {"refs": r.get("refs", [])}),
            "search": ("wiki/search", {"query": r.get("query", ""), "limit": 10}),
            "code_search": (
                "code-graph/search",
                {"query": r.get("query", ""), "limit": 10},
            ),
            "code_explore": (
                "code-graph/explore",
                {"query": r.get("query", ""), "maxFiles": 10},
            ),
        }
        path, body = routes[op]
        return api(
            "knowledge/" + path,
            {("code_graph_id" if kind == "code_graph" else "wiki_id"): key, **body},
        )
    if action in ("prototype_page", "prototype_contract"):
        page = action == "prototype_page"
        key = "page_key" if page else "component_type"
        rev = "version" if page else "contract_version"
        if type(r.get(rev)) is not int or r[rev] < 1:
            raise ValueError("An exact positive version is required")
        scope = {"team_id": b["team_id"], "asset_id": ident(r["asset_id"]),
                 key: ident(r[key]), rev: r[rev]}
        endpoint = "page/get" if page else "contract/get"
        result = api("meta/prototype/" + endpoint, {**scope, "agent_id": b["agent_id"]})
        if not isinstance(result, dict) or any(result.get(k) != v for k, v in scope.items()):
            raise ValueError("Prototype response does not match the requested version and scope")
        if page and result.get("snapshot", {}).get("format_version") != 1:
            raise ValueError("Unsupported prototype snapshot format")
        return result
    if action == "skills":
        op = r.get("operation", "list")
        if op == "list":
            return api(
                "skill/list",
                {
                    **ids(b),
                    "pagination": {"limit": 100},
                    "filters": {"owner_agent_id": b["agent_id"], "status": ["active"]},
                },
            )
        if op == "search":
            return api("skill/search", {**ids(b), "query": r["query"], "top_k": 10})
        x = skill(b, r["skill_id"])
        if op == "read":
            return x
        if op == "file":
            return api(
                "skill/files/read",
                {**ids(b), "skill_id": r["skill_id"], "path": r["path"]},
            )
        raise ValueError("Unsupported Skill operation")
    if action == "create_skill":
        payload = {
            **ids(b),
            "name": r["name"],
            "content": r["content"],
            "metadata": {"source": "codex-mcp", "project": C["project_key"]},
        }
        return once(r["request_id"], payload, lambda: api("skill/create", payload))
    if action == "task":
        from project_tasks import execute

        return execute(
            r,
            b,
            api,
            once,
            bound_task=bound_task,
            external_issue=teambition_issue,
            external_trace=teambition_trace,
            team_project=team_project,
        )
    if action == "extract_skill":
        with db() as d:
            rows = d.execute(
                "SELECT messages FROM slices WHERE sid=? AND generation=? ORDER BY created DESC LIMIT 20",
                (sid, state(sid)["generation"]),
            ).fetchall()
        msgs = sum([json.loads(x[0]) for x in reversed(rows)], [])[-100:]
        if not msgs:
            raise ValueError("No captured user/final conversation in this session yet")
        payload = {
            **ids(b),
            "session_id": "codex-" + sid + "-g" + str(state(sid)["generation"]),
            "messages": msgs,
            "reason": r.get("reason", "User requested Skill extraction"),
            "strict_mode": True,
        }
        return once(r["request_id"], payload, lambda: api("skill/extract", payload))
    raise ValueError("Unsupported action")


def run(r):
    """Keep one Panel task-source snapshot for the whole command, then discard it."""
    token = TASK_SOURCE_CACHE.set({})
    try:
        return _run(r)
    finally:
        TASK_SOURCE_CACHE.reset(token)
