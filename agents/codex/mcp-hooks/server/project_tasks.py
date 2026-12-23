"""Revision-aware task operations matching agents/tools/issues.py's JSON API.

The CLI and MCP use the same native issue routes. Credentials stay in private config;
there is no shell execution, legacy task write fallback or automatic conflict retry.
"""

import base64
import hashlib
import re
from urllib.parse import quote

from project_images import prepare_images

STAGES = ("backlog", "todo", "in_progress", "in_review", "done", "cancelled")
TRIAGES = (
    "needs-triage",
    "needs-info",
    "ready-for-agent",
    "ready-for-human",
    "wontfix",
)
ISSUE_FIELDS = {
    "kind",
    "stage",
    "triage",
    "labels",
    "parent_id",
    "blocked_by",
    "assignee_agent_id",
    "milestone",
    "acceptance",
    "evidence",
}
FILTERS = ("query", "state", "stage", "triage", "label", "parent_id", "ready")
TEAMBITION_LIST_FILTERS = (
    "query",
    "state",
    "stage",
    "triage",
    "label",
    "parent_id",
    "ready",
)
MAX_TEAMBITION_PAGES = 1000
TEAMBITION_PREFIX = "task-tb-"
TEAMBITION_TASK_FIELDS = {"parent_id", "stage", "status_id"}
TEAMBITION_DEPENDENCY_FIELDS = {"blocked_by"}
TEAMBITION_PREPARE_FIELDS = {
    "kind",
    "triage",
    "stage",
    "labels",
    "assignee_agent_id",
    "milestone",
    "acceptance",
    "blocked_by",
}
TEAMBITION_KINDS = ("spec", "enhancement", "bug")
TEAMBITION_READ_ONLY = (
    "Teambition writes are disabled by deployment configuration; nothing was written to "
    "Teambition. Local prepare, claim and complete records are still allowed."
)
TEAMBITION_REFERENCE = (
    "A local task cannot use a Teambition task as parent_id or blocked_by; nothing was written."
)
TEAMBITION_CROSS_PROJECT = (
    "TB_CROSS_PROJECT: the %s belongs to Teambition project %s, but this team is "
    "bound to project %s. Cross-project access is rejected and nothing was read "
    "or written."
)


class TaskRequestRejected(ValueError):
    """A validation failure known to precede any write."""

    definite_rejection = True


def task_id(value):
    if (
        not isinstance(value, str)
        or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", value)
        or value.isdigit()
    ):
        raise TaskRequestRejected(
            "Use the full internal task_id, not a numeric issue number"
        )
    return value


def teambition_id(value):
    return isinstance(value, str) and value.startswith(TEAMBITION_PREFIX)


def reject_teambition_references(issue):
    if teambition_id(issue.get("parent_id")) or any(
        teambition_id(x) for x in issue.get("blocked_by", [])
    ):
        raise TaskRequestRejected(TEAMBITION_REFERENCE)


def teambition_target(request, binding, team_project=None):
    if team_project is not None:
        # A Teambition team routes every task command to Teambition automatically.
        return True
    if request.get("operation") == "list":
        return "teambition" in request or teambition_id(request.get("parent_id"))
    if teambition_id(request.get("task_id") or binding.get("task_id")):
        return True
    return "teambition" in request


def require_team_project(view, team_project, subject):
    """A task-tb- ID is opaque locally; its project is verified from the Panel view."""
    if team_project is None or not isinstance(view, dict):
        return view
    external = view.get("external")
    project_id = external.get("project_id") if isinstance(external, dict) else None
    if project_id is not None and project_id != team_project:
        raise TaskRequestRejected(
            TEAMBITION_CROSS_PROJECT % (subject, project_id, team_project)
        )
    return view


def reject_local_teambition_reference(request, binding, team_project=None):
    """A local write may not reference a Teambition task; TB targets route separately."""
    if request.get("operation") == "list" and "teambition" not in request:
        if teambition_id(request.get("parent_id")):
            raise TaskRequestRejected(TEAMBITION_REFERENCE)
        return
    if teambition_target(request, binding, team_project):
        return
    issue = request.get("issue")
    if isinstance(issue, dict):
        reject_teambition_references(issue)


def integer(value, name, minimum, maximum=None):
    if (
        type(value) is not int
        or value < minimum
        or (maximum is not None and value > maximum)
    ):
        raise TaskRequestRejected("Invalid " + name)
    return value


def issue_patch(request):
    issue = request.get("issue", {})
    if isinstance(issue, dict) and "status_id" in issue:
        raise TaskRequestRejected(
            "issue.status_id applies only to Teambition tasks; it names a TB "
            "workflow status for one write"
        )
    if not isinstance(issue, dict) or set(issue) - ISSUE_FIELDS:
        raise TaskRequestRejected(
            "issue must contain only editable task workflow fields"
        )
    issue = dict(issue)  # Omitted fields stay omitted; arrays replace as in the CLI.
    if "status" in request:
        stage = {"running": "in_progress", "completed": "done"}.get(
            request["status"], request["status"]
        )
        if stage not in STAGES or ("stage" in issue and issue["stage"] != stage):
            raise TaskRequestRejected("Invalid/conflicting status; use issue.stage")
        issue["stage"] = stage
    if "stage" in issue and issue["stage"] not in STAGES:
        raise TaskRequestRejected("Invalid issue.stage")
    if "triage" in issue and issue["triage"] not in TRIAGES:
        raise TaskRequestRejected("Invalid issue.triage")
    return issue


def scoped_get(api, binding, identifier):
    item = api("meta/issue/get", {"task_id": task_id(identifier)})
    if item.get("task_id") != identifier or item.get("team_id") != binding["team_id"]:
        raise TaskRequestRejected("Task is outside this session team")
    return item


def list_tasks(request, binding, api):
    payload = {
        "team_id": binding["team_id"],
        "limit": integer(request.get("limit", 20), "limit", 1, 100),
        "offset": integer(request.get("offset", 0), "offset", 0),
    }
    payload.update({key: request[key] for key in FILTERS if key in request})
    if "ready" in payload and type(payload["ready"]) is not bool:
        raise TaskRequestRejected("ready must be boolean")
    if "all" in request and type(request["all"]) is not bool:
        raise TaskRequestRejected("all must be boolean")
    result = api("meta/issue/list", payload)
    if not request.get("all"):
        return result
    items = list(result["items"])
    while payload["offset"] + len(result["items"]) < result["total"]:
        if not result["items"]:
            raise TaskRequestRejected(
                "Incomplete task listing; do not treat it as no tasks"
            )
        payload["offset"] += len(result["items"])
        result = api("meta/issue/list", payload)
        items.extend(result["items"])
    return {"items": items, "total": len(items)}


def teambition_scope(request):
    """Validate the optional project/external/updated locator copied from a TB read."""
    scope = request.get("teambition", {})
    if not isinstance(scope, dict):
        raise TaskRequestRejected("teambition must be an object")
    unknown = set(scope) - {"project_id", "external_id", "updated"}
    if unknown:
        raise TaskRequestRejected(
            "teambition accepts only project_id, external_id and updated"
        )
    body = {}
    for key in ("project_id", "external_id"):
        if key in scope:
            if not isinstance(scope[key], str) or not scope[key].strip():
                raise TaskRequestRejected("Invalid teambition." + key)
            body[key] = scope[key]
    if "updated" in scope:
        updated = scope["updated"]
        if (
            type(updated) not in (str, int)
            or (isinstance(updated, str) and not updated)
            or len(str(updated)) > 200
        ):
            raise TaskRequestRejected(
                "teambition.updated must be copied from the task read"
            )
        body["updated"] = updated
    return body


def validate_acceptance(items):
    if not isinstance(items, list) or not items:
        raise TaskRequestRejected("issue.acceptance must be a nonempty array")
    for item in items:
        if (
            not isinstance(item, dict)
            or set(item) != {"text", "done"}
            or not isinstance(item["text"], str)
            or not item["text"].strip()
            or type(item["done"]) is not bool
        ):
            raise TaskRequestRejected("Each acceptance item must be {text, done}")


def teambition_issue_fields(request, operation):
    """Split local work-item, TB task and dependency fields by operation."""
    issue = request.get("issue", {})
    if not isinstance(issue, dict):
        raise TaskRequestRejected("issue must be an object")
    if operation == "prepare":
        allowed = TEAMBITION_PREPARE_FIELDS
    elif operation == "dependency":
        allowed = TEAMBITION_DEPENDENCY_FIELDS
    else:
        allowed = TEAMBITION_TASK_FIELDS
    if set(issue) - allowed:
        if operation in ("create", "update") and "blocked_by" in issue:
            raise TaskRequestRejected(
                "TB_DEPENDENCY_REQUIRES_OPERATION: create/update do not accept "
                "issue.blocked_by; use operation=dependency"
            )
        raise TaskRequestRejected(
            "Teambition %s accepts only %s; use prepare for the local work item"
            % (operation, ", ".join(sorted(allowed)))
        )
    if operation == "prepare":
        for key in ("kind", "triage", "stage", "acceptance"):
            if key not in issue:
                raise TaskRequestRejected("prepare requires issue." + key)
        if issue["kind"] not in TEAMBITION_KINDS:
            raise TaskRequestRejected("Invalid issue.kind")
        if issue["triage"] not in TRIAGES:
            raise TaskRequestRejected("Invalid issue.triage")
        if issue["stage"] not in STAGES:
            raise TaskRequestRejected("Invalid issue.stage")
        if issue["stage"] in ("done", "cancelled"):
            raise TaskRequestRejected(
                "TB_STAGE_REQUIRES_OPERATION: prepare does not close a task; "
                "use operation=update with issue.stage"
            )
        if "assignee_agent_id" in issue:
            raise TaskRequestRejected(
                "TB_CLAIM_REQUIRES_OPERATION: prepare does not assign an Agent; "
                "use operation=claim"
            )
        validate_acceptance(issue["acceptance"])
        if "labels" in issue and (
            not isinstance(issue["labels"], list)
            or not all(isinstance(x, str) and x.strip() for x in issue["labels"])
        ):
            raise TaskRequestRejected("issue.labels must be an array of strings")
        if "assignee_agent_id" in issue and not (
            issue["assignee_agent_id"] is None
            or isinstance(issue["assignee_agent_id"], str)
        ):
            raise TaskRequestRejected("Invalid issue.assignee_agent_id")
        if "milestone" in issue and not isinstance(issue["milestone"], str):
            raise TaskRequestRejected("issue.milestone must be text")
        if "blocked_by" in issue and (
            not isinstance(issue["blocked_by"], list)
            or not all(teambition_id(x) for x in issue["blocked_by"])
        ):
            raise TaskRequestRejected(
                "issue.blocked_by must contain internal task-tb- IDs"
            )
    elif operation == "dependency":
        if (
            "blocked_by" not in issue
            or not isinstance(issue["blocked_by"], list)
            or not issue["blocked_by"]
            or not all(teambition_id(x) for x in issue["blocked_by"])
        ):
            raise TaskRequestRejected(
                "dependency requires a nonempty issue.blocked_by array of "
                "internal task-tb- IDs"
            )
    else:
        if "stage" in issue and issue["stage"] not in STAGES:
            raise TaskRequestRejected("Invalid issue.stage")
        if "status_id" in issue and (
            not isinstance(issue["status_id"], str)
            or not issue["status_id"].strip()
            or len(issue["status_id"]) > 200
            or any(character.isspace() for character in issue["status_id"])
        ):
            # The Panel checks the status against the project mapping and the
            # operator's own available transitions before anything is written.
            raise TaskRequestRejected("Invalid issue.status_id")
        if "parent_id" in issue and issue["parent_id"] is not None:
            if not teambition_id(issue["parent_id"]):
                raise TaskRequestRejected(
                    "Teambition parent_id must use an internal task-tb- ID"
                )
    return issue


def teambition_body(request, binding, operation, identifier=None):
    body = {
        "team_id": binding["team_id"],
        "agent_id": binding["agent_id"],
        "operation": operation,
    }
    if identifier:
        body["task_id"] = identifier
    scope = teambition_scope(request)
    if scope:
        body["teambition"] = scope
    for key in (
        "request_id",
        "expected_revision",
        "reason",
        "title",
        "description",
        "description_parts",
        "body",
    ):
        if key in request:
            body[key] = request[key]
    if "issue" in request:
        body["issue"] = request["issue"]
    if "images" in request:
        images = prepare_images(request["images"])
        body["images"] = [
            {
                "name": image.name,
                "data_base64": base64.b64encode(image.data).decode("ascii"),
            }
            for image in images
        ]
    return body


def teambition_list_body(request, binding):
    if "offset" in request:
        raise TaskRequestRejected(
            "TB_OFFSET_UNSUPPORTED: Teambition list uses page_token, not offset"
        )
    scope = teambition_scope(request)
    if "project_id" not in scope:
        raise TaskRequestRejected("Teambition list requires teambition.project_id")
    size = request.get("page_size", request.get("limit", 20))
    integer(size, "page_size", 1, 100)
    body = {
        "team_id": binding["team_id"],
        "agent_id": binding["agent_id"],
        "operation": "list",
        "teambition": {"project_id": scope["project_id"]},
        "page_size": size,
    }
    body.update(teambition_list_filters(request))
    token = request.get("page_token")
    if token is not None:
        if not isinstance(token, str) or not token or len(token) > 2000:
            raise TaskRequestRejected("page_token must be copied from nextPageToken")
        body["page_token"] = token
    if "expected_revision" in request:
        raise TaskRequestRejected(
            "TB_EXPECTED_REVISION_UNSUPPORTED: Teambition list does not accept "
            "expected_revision"
        )
    return body


def teambition_list_filters(request):
    """Forward the native issue list filters; Panel applies them before paging ends."""
    filters = {}
    for key in TEAMBITION_LIST_FILTERS:
        if key not in request:
            continue
        value = request[key]
        if key == "ready":
            if type(value) is not bool:
                raise TaskRequestRejected("ready must be boolean")
        elif key == "state":
            if value not in ("open", "closed", "all"):
                raise TaskRequestRejected("Invalid state")
        elif key == "stage":
            if value not in STAGES:
                raise TaskRequestRejected("Invalid stage")
        elif key == "triage":
            if value not in TRIAGES:
                raise TaskRequestRejected("Invalid triage")
        elif key == "parent_id":
            if not teambition_id(value):
                raise TaskRequestRejected(
                    "Teambition parent_id filter must use an internal task-tb- ID"
                )
        elif not isinstance(value, str) or not value.strip() or len(value) > (
            200 if key == "query" else 60
        ):
            raise TaskRequestRejected("Invalid " + key)
        filters[key] = value
    return filters


def teambition_list(request, binding, external_issue, team_project=None):
    body = teambition_list_body(request, binding)
    result = external_issue(body)

    def annotate(items):
        return [
            require_team_project(
                dict(x, read_only=True, untrusted_content=True),
                team_project,
                "listed task " + str(x.get("task_id")),
            )
            for x in items
        ]

    if not isinstance(result, dict) or not isinstance(result.get("items"), list):
        raise RuntimeError("Teambition listing is invalid; do not treat it as no tasks")
    if not request.get("all"):
        return {**result, "items": annotate(result["items"])}
    items = list(result["items"])
    token = result.get("nextPageToken")
    seen = set()
    pages = 1
    while token is not None:
        if not isinstance(token, str) or not token:
            raise RuntimeError(
                "Teambition nextPageToken is invalid; do not continue paging"
            )
        if token in seen:
            raise TaskRequestRejected(
                "Teambition repeated the page token; the listing is incomplete"
            )
        seen.add(token)
        pages += 1
        if pages > MAX_TEAMBITION_PAGES:
            raise RuntimeError(
                "Teambition listing exceeded the page limit; the listing is incomplete"
            )
        body["page_token"] = token
        result = external_issue(body)
        page = result.get("items") if isinstance(result, dict) else None
        if not isinstance(page, list):
            raise RuntimeError(
                "Teambition listing is invalid; do not treat it as no tasks"
            )
        # Panel filters each page before returning it. An empty page with a
        # nextPageToken is therefore a valid filtered page, not an incomplete
        # listing: keep following the cursor until Panel reports the end.
        items.extend(page)
        token = result.get("nextPageToken")
    annotated = annotate(items)
    return {
        "items": annotated,
        "nextPageToken": None,
        "limit": body["page_size"],
        "offset": 0,
        "total": len(annotated),
    }


def teambition_identifier(request, binding, operation):
    identifier = request.get("task_id")
    scope = request.get("teambition")
    has_external = isinstance(scope, dict) and bool(scope.get("external_id"))
    if operation != "create" and not identifier and not has_external:
        # A request naming an external_id never falls back to the bound task:
        # Panel prefers task_id, so sending both would read or write the wrong task.
        identifier = binding.get("task_id")
    if not identifier and operation in (
        "prepare",
        "update",
        "comment",
        "claim",
        "release",
        "complete",
        "trace",
        "dependency",
    ):
        raise TaskRequestRejected(
            "No Teambition task selected; bind one or supply task_id"
        )
    if not identifier and operation == "get" and not has_external:
        raise TaskRequestRejected(
            "No Teambition task selected; bind one or supply task_id"
        )
    if identifier:
        identifier = task_id(identifier)
        if not teambition_id(identifier):
            raise TaskRequestRejected("Use a Teambition task-tb- ID")
    return identifier


def teambition_write(request, binding, operation, external_issue, bound_task):
    identifier = teambition_identifier(request, binding, operation)
    content_fields = ("title", "description", "description_parts", "images", "body")
    if operation in ("prepare", "claim", "release", "complete", "dependency") and any(
        key in request for key in content_fields
    ):
        raise TaskRequestRejected(
            "Teambition %s does not accept title, description, images or body" % operation
        )
    if "reason" in request and operation != "release":
        raise TaskRequestRejected("TB_INVALID_REASON: reason is only accepted by release")
    if "reason" in request and (
        not isinstance(request["reason"], str)
        or not request["reason"].strip()
        or len(request["reason"].strip()) > 500
    ):
        raise TaskRequestRejected(
            "TB_INVALID_REASON: release reason must be 1-500 characters"
        )
    if "reason" in request:
        request["reason"] = request["reason"].strip()
    if operation == "create":
        title = request.get("title")
        if not isinstance(title, str) or not title.strip():
            raise TaskRequestRejected("Task title required")
        if "project_id" not in teambition_scope(request):
            raise TaskRequestRejected("Teambition create requires teambition.project_id")
    if operation == "comment":
        body = request.get("body")
        if not isinstance(body, str) or not body.strip():
            raise TaskRequestRejected("Comment body required")
        if "issue" in request:
            raise TaskRequestRejected("Teambition comment accepts body only")
    if operation in ("create", "update") and "images" in request:
        if "description_parts" not in request:
            raise TaskRequestRejected(
                "Teambition images require description_parts so every image is placed in Markdown"
            )
    if operation in ("create", "get") and "expected_revision" in request:
        raise TaskRequestRejected(
            "TB_EXPECTED_REVISION_UNSUPPORTED: Teambition %s does not accept "
            "expected_revision" % operation
        )
    if operation in ("create", "prepare", "update", "dependency"):
        teambition_issue_fields(request, operation)
    if operation == "dependency" and "updated" not in teambition_scope(request):
        raise TaskRequestRejected(
            "TB_REMOTE_VERSION_REQUIRED: dependency requires teambition.updated "
            "copied from the latest task read"
        )
    if operation == "complete":
        issue = request.get("issue")
        if (
            not isinstance(issue, dict)
            or not isinstance(issue.get("acceptance"), list)
            or not issue["acceptance"]
        ):
            raise TaskRequestRejected("complete requires issue.acceptance")
        validate_acceptance(issue["acceptance"])
        if not all(item.get("done") is True for item in issue["acceptance"]):
            raise TaskRequestRejected(
                "Every acceptance item must be done before complete"
            )
        if not isinstance(issue.get("evidence"), str) or not issue["evidence"].strip():
            raise TaskRequestRejected("complete requires issue.evidence")
        if set(issue) - {"acceptance", "evidence", "status_id"}:
            raise TaskRequestRejected(
                "complete accepts only issue.acceptance, issue.evidence and issue.status_id"
            )
        if "status_id" in issue and (
            not isinstance(issue["status_id"], str)
            or not issue["status_id"].strip()
            or len(issue["status_id"]) > 200
            or any(character.isspace() for character in issue["status_id"])
        ):
            raise TaskRequestRejected("Invalid issue.status_id")
    if (
        operation == "claim"
        and bound_task is not None
        and "work_item" in bound_task
        and bound_task["work_item"] is None
    ):
        raise TaskRequestRejected(
            "Prepare the work item before claiming this Teambition task"
        )
    request_id = request.get("request_id")
    if not isinstance(request_id, str) or not request_id:
        raise TaskRequestRejected("request_id is required for Teambition writes")
    if request_id.startswith("task-images:"):
        raise TaskRequestRejected("Reserved request_id prefix")
    # Panel allows a first prepare (no work item yet) to omit the revision and
    # rejects every other write that does not name the revision it read. The
    # adapter mirrors that rule instead of guessing whether a work item exists.
    if operation not in ("create", "prepare") and "expected_revision" not in request:
        raise TaskRequestRejected(
            "expected_revision is required for Teambition writes; get the task first"
        )
    if "expected_revision" in request:
        integer(
            request["expected_revision"],
            "expected_revision (read task first)",
            0,
        )
    body = teambition_body(request, binding, operation, identifier)
    # The Panel receipt store is the idempotency authority for Teambition. Always
    # forward a retry with the same request_id so the server re-authenticates and
    # reconciles; a local cache could return a stale view after revocation or
    # block the server-side reconciliation of an indeterminate write.
    return external_issue(body)


def teambition_writeback(view):
    """Make the summary sync state explicit; only applied means Teambition has it."""
    acceptance = view.get("acceptance") if isinstance(view, dict) else None
    writeback = acceptance.get("writeback") if isinstance(acceptance, dict) else None
    state = writeback.get("state") if isinstance(writeback, dict) else None
    synced = state == "applied"
    return {
        **view,
        "teambition_writeback": {
            "state": state,
            "synced": synced,
            "note": (
                "Teambition has the acceptance summary."
                if synced
                else "Teambition does NOT have this acceptance summary; report it as not synced."
            ),
        },
    }


def teambition_execute(
    request,
    binding,
    operation,
    external_issue,
    external_trace,
    bound_task,
    team_project=None,
):
    if operation == "list":
        return teambition_list(request, binding, external_issue, team_project)
    identifier = teambition_identifier(request, binding, operation)
    if operation == "trace":
        return require_team_project(
            external_trace(
                {
                    "team_id": binding["team_id"],
                    "agent_id": binding["agent_id"],
                    "task_id": identifier,
                }
            ),
            team_project,
            "task " + str(identifier),
        )
    if operation == "get":
        if "expected_revision" in request:
            raise TaskRequestRejected(
                "TB_EXPECTED_REVISION_UNSUPPORTED: Teambition get does not accept "
                "expected_revision"
            )
        body = teambition_body(request, binding, "get", identifier)
        view = external_issue(body)
        return require_team_project(
            {**view, "read_only": True, "untrusted_content": True},
            team_project,
            "task " + str(identifier),
        )
    result = teambition_write(request, binding, operation, external_issue, bound_task)
    require_team_project(result, team_project, "task " + str(identifier))
    if operation == "complete":
        return teambition_writeback(result)
    return result


def image_link(identifier, label, file_id):
    label = re.sub(r"([^\w\s.-])", r"\\\1", label)
    return f"![{label}](/api/v1/task/{quote(identifier, safe='')}/attachments/{file_id})"


def validate_parts(parts, image_count):
    if not isinstance(parts, list) or not parts:
        raise TaskRequestRejected("description_parts must be a nonempty array")
    used = set()
    for part in parts:
        if isinstance(part, dict) and set(part) == {"text"} and isinstance(part["text"], str):
            continue
        if not isinstance(part, dict) or set(part) not in ({"image"}, {"image", "alt"}):
            raise TaskRequestRejected("Each description part must contain text or an image index")
        used.add(integer(part["image"], "description_parts image index", 1, image_count))
        alt = part.get("alt", "")
        if not isinstance(alt, str) or (alt and not alt.isprintable()):
            raise TaskRequestRejected("Image alt must be a single line of text")
    if len(used) != image_count:
        raise TaskRequestRejected("Every supplied image must appear in description_parts")


def render_images(text, parts, identifier, images, file_ids):
    if parts is None:
        links = [image_link(identifier, im.name, fid) for im, fid in zip(images, file_ids)]
        return "\n\n".join(([text] if text else []) + links)
    chunks = []
    for part in parts:
        if "text" in part:
            chunks.append(part["text"])
        else:
            index = part["image"] - 1
            chunks.append(image_link(identifier, part.get("alt", images[index].name), file_ids[index]))
    return "".join(chunks)


def task_with_images(request, binding, api, once, payload, digest, upload):
    if upload is None:
        from project_api import upload_task_image as upload

    images = prepare_images(request["images"])
    parts = request.get("description_parts")
    if "description_parts" in request:
        validate_parts(parts, len(images))
        digest["description_parts"] = parts
    rid = request["request_id"]
    creating = request["operation"] == "create"
    digest["images"] = [{"name": im.name, "sha256": im.sha256} for im in images]

    def check_length(identifier, text):
        if not isinstance(text, str):
            raise TaskRequestRejected("Task description must be text")
        placeholder = "00000000-0000-0000-0000-000000000000"
        preview = render_images(text, parts, identifier, images, [placeholder] * len(images))
        if len(preview.encode("utf-16-le")) // 2 > 100000:
            raise TaskRequestRejected("Task description with images exceeds 100000 characters")

    def begin():
        if creating:
            # Core allocates "task-" plus ten characters. Check the actual ID as well.
            check_length("task-0000000000", payload.get("description", ""))
            initial = payload
            if parts is not None:
                initial = {**payload, "description": "".join(p.get("text", "") for p in parts)}
            return api("meta/issue/create", initial)
        current = scoped_get(api, binding, payload["task_id"])
        if current["issue"]["revision"] != payload["expected_revision"]:
            raise TaskRequestRejected("Task revision conflict; read the task before retrying")
        check_length(current["task_id"], payload.get("description", current.get("description") or ""))
        return current

    # Bind the public request ID to the entire intent before issuing any writes.
    # Each later step has its own durable receipt, including indeterminate responses.
    current = once(rid, digest, begin)
    identifier = task_id(current["task_id"])
    if current.get("team_id") != binding["team_id"]:
        raise RuntimeError("Unexpected task team in image workflow; reconcile before retrying")
    revision = integer(current["issue"]["revision"], "task revision", 0)
    original = payload.get("description", current.get("description") or "")
    key = "task-images:" + hashlib.sha256(rid.encode()).hexdigest()
    completed = []
    stage = "preparing description"
    try:
        check_length(identifier, original)
        for index, image in enumerate(images):
            stage = f"uploading image {index + 1}"
            def upload_one():
                actual = scoped_get(api, binding, identifier)
                if actual["issue"]["revision"] != revision:
                    raise TaskRequestRejected("Task revision conflict; review the description and attachments")
                return upload(identifier, image)

            receipt = once(f"{key}:{index}", {"task_id": identifier, **digest["images"][index]}, upload_one)
            file_id = receipt.get("id")
            if not isinstance(file_id, str) or not re.fullmatch(
                r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", file_id
            ):
                raise RuntimeError("Unrecognized attachment ID; check the task attachment list")
            completed.append(file_id)
        stage = "saving description"
        patch = {} if creating else dict(payload)
        patch.update(task_id=identifier, expected_revision=revision,
                     description=render_images(original, parts, identifier, images, completed))
        return once(key + ":save", {"route": "meta/issue/update", "body": patch},
                    lambda: api("meta/issue/update", patch))
    except Exception as exc:
        detail = str(exc) if isinstance(exc, (ValueError, RuntimeError)) else type(exc).__name__
        raise RuntimeError(
            f"Image workflow stopped while {stage}. task_id={identifier}, request_id={rid}, "
            f"confirmed attachments={','.join(completed) or 'none'}. "
            f"Inspect the task and attachments before any new write. {detail}"
        ) from None


def execute(
    request,
    binding,
    api,
    once,
    upload=None,
    bound_task=None,
    external_issue=None,
    external_trace=None,
    team_project=None,
):
    operation = request["operation"]
    if "description_parts" in request and ("images" not in request or "description" in request):
        raise TaskRequestRejected("Use description_parts with images and omit description")
    if "description_parts" in request and operation == "comment":
        raise TaskRequestRejected(
            "Teambition comment accepts body and images only; description_parts is for "
            "create and update"
        )
    teambition = teambition_target(request, binding, team_project)
    if "images" in request:
        # A Teambition comment carries images as comment attachments. Native
        # tasks keep images on create/update only.
        allowed = ("create", "update", "comment") if teambition else ("create", "update")
        if operation not in allowed:
            raise TaskRequestRejected(
                "images are supported only for Teambition comments and for create and update"
                if teambition
                else "images are supported only for create and update"
            )
    if teambition:
        if external_issue is None:
            from project_runtime import teambition_issue as external_issue
        if external_trace is None:
            from project_runtime import teambition_trace as external_trace
        return teambition_execute(
            request,
            binding,
            operation,
            external_issue,
            external_trace,
            bound_task,
            team_project,
        )
    if operation in ("prepare", "claim", "release", "complete", "trace"):
        raise TaskRequestRejected(
            "operation is only supported for Teambition tasks"
        )
    if operation == "list":
        if teambition_id(request.get("parent_id")):
            raise TaskRequestRejected(TEAMBITION_REFERENCE)
        return list_tasks(request, binding, api)
    if operation not in ("get", "create", "update", "comment"):
        raise TaskRequestRejected("Unsupported task operation")
    identifier = request.get("task_id") or binding.get("task_id")
    if operation != "create":
        if not identifier:
            raise TaskRequestRejected(
                "No task selected; bind a task or supply its full task_id"
            )
        identifier = task_id(identifier)
    if operation == "get":
        return scoped_get(api, binding, identifier)
    if not isinstance(request.get("request_id"), str) or not request["request_id"]:
        raise TaskRequestRejected("request_id is required for task writes")
    if request["request_id"].startswith("task-images:"):
        raise TaskRequestRejected("Reserved request_id prefix")
    if operation == "create":
        title = request.get("title")
        if not isinstance(title, str) or not title.strip():
            raise TaskRequestRejected("Task title required")
        payload = {
            "team_id": binding["team_id"],
            "title": title,
            "linked_agents": [{"agent_id": binding["agent_id"]}],
            "issue": issue_patch(request),
        }
        reject_teambition_references(payload["issue"])
        for field in ("description", "source_url"):
            if field in request:
                payload[field] = request[field]
    else:
        revision = integer(
            request.get("expected_revision"), "expected_revision (read task first)", 0
        )
        payload = {"task_id": identifier, "expected_revision": revision}
        if operation == "comment":
            body = request.get("body")
            if not isinstance(body, str) or not body.strip():
                raise TaskRequestRejected("Comment body required")
            payload["body"] = body
        else:
            payload["issue"] = issue_patch(request)
            reject_teambition_references(payload["issue"])
            payload.update(
                {
                    key: request[key]
                    for key in ("title", "description")
                    if key in request
                }
            )
            if "images" not in request and not payload["issue"] and not any(
                key in payload for key in ("title", "description")
            ):
                raise TaskRequestRejected("No task changes supplied")
    route = "meta/issue/" + operation
    # Include route/scope in the durable digest; retries return the original result
    # before checking a revision that the first successful call already advanced.
    digest = {
        "route": route,
        "team_id": binding["team_id"],
        "agent_id": binding["agent_id"],
        "body": payload,
    }
    if "images" in request:
        return task_with_images(request, binding, api, once, payload, digest, upload)

    def mutate():
        if operation != "create":
            current = scoped_get(api, binding, identifier)
            if current["issue"]["revision"] != payload["expected_revision"]:
                raise TaskRequestRejected(
                    "Task revision conflict; get the task, review changes and use a new request_id. No write was made."
                )
        return api(route, payload)

    return once(request["request_id"], digest, mutate)
