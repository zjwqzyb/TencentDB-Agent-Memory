"""Panel HTTP client with credentials for a single explicit project."""

import json
import os
from pathlib import Path
import re
import ssl
import urllib.error
import urllib.request
from urllib.parse import quote, urlsplit

PROJECT_KEY = os.environ.get("TENCENT_MEMORY_PROJECT", "")
if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", PROJECT_KEY):
    raise ValueError("TENCENT_MEMORY_PROJECT must be an explicit lowercase slug")
CONFIG_DIR = Path(os.environ.get("TENCENT_MEMORY_CONFIG_DIR", "/config"))
C = json.loads((CONFIG_DIR / (PROJECT_KEY + ".json")).read_text())
for field in (
    "name",
    "team_name",
    "base_url",
    "service_id",
    "user_id",
    "user_key",
    "team_id",
    "agent_id",
):
    if not isinstance(C.get(field), str) or not C[field].strip():
        raise ValueError("Missing Panel configuration: " + field)
# Legacy client pin for this configuration file's team only. Panel status is the
# task-source authority; a mismatch is rejected instead of routing by this value.
if "teambition_project_id" in C:
    if not isinstance(C["teambition_project_id"], str) or not C[
        "teambition_project_id"
    ].strip():
        raise ValueError(
            "Invalid Panel configuration: teambition_project_id must be a non-empty string"
        )
    C["teambition_project_id"] = C["teambition_project_id"].strip()
C["project_key"] = PROJECT_KEY
url = urlsplit(C["base_url"])
if (
    url.scheme not in ("http", "https")
    or not url.hostname
    or url.username is not None
    or url.password is not None
    or url.query
    or url.fragment
):
    raise ValueError("Panel base_url must be an HTTP(S) root URL without credentials or query")
# Optional private trust store (for example a self-signed certificate) for this
# one Panel. It replaces the system trust store for this Panel's HTTPS only;
# chain and host name verification stay enabled and process-wide SSL defaults
# are never modified.
if "panel_ca_file" in C:
    ca_file = C["panel_ca_file"]
    if (
        not isinstance(ca_file, str)
        or not ca_file.strip()
        or not os.path.isabs(ca_file.strip())
    ):
        raise ValueError(
            "Invalid Panel configuration: panel_ca_file must be an absolute path"
        )
    C["panel_ca_file"] = ca_file.strip()
    if url.scheme != "https":
        raise ValueError(
            "Panel base_url must be https when panel_ca_file is configured"
        )


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never forward custom authentication headers to a redirect target.
        return None


class PanelTlsError(RuntimeError):
    """The Panel certificate chain or host name is not trusted; verification stays on."""


def panel_opener():
    """Build this project's opener. The private trust store, if any, is bound to it only."""
    if url.scheme != "https" or "panel_ca_file" not in C:
        return urllib.request.build_opener(NoRedirect())
    try:
        context = ssl.create_default_context(
            ssl.Purpose.SERVER_AUTH, cafile=C["panel_ca_file"]
        )
    except (OSError, ssl.SSLError) as exc:
        raise ValueError(
            "Invalid Panel configuration: panel_ca_file cannot be loaded as a trust "
            "store (" + type(exc).__name__ + ")"
        ) from None
    # Both are the TLS client defaults; set explicitly so verification cannot be
    # weakened by a later edit without this line changing too.
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    return urllib.request.build_opener(
        NoRedirect(), urllib.request.HTTPSHandler(context=context)
    )


HTTP = panel_opener()


class PanelError(RuntimeError):
    """Expose a safe status category, never a raw response body or credentials."""

    def __init__(self, code):
        self.code = code
        self.business_code = code if isinstance(code, str) else None
        self.http_status = code if isinstance(code, int) else None
        if isinstance(code, str):
            self.definite_rejection = code not in INDETERMINATE_BUSINESS_CODES
            message = business_message(code)
        else:
            self.definite_rejection = code in (400, 401, 403, 404, 409, 422)
            message = "Panel request failed " + str(code)
            if code == 409:
                message += "; task revision conflict: reload, review changes and use a new request_id; no automatic retry"
            elif code in (400, 422):
                message += (
                    "; check fields, acceptance/evidence, blockers and subtask completion"
                )
        super().__init__(message)


INDETERMINATE_BUSINESS_CODES = {
    "TB_WRITE_INDETERMINATE",
    "TB_ATTACHMENT_INDETERMINATE",
    "TB_RECONCILIATION_UNSUPPORTED",
}
BUSINESS_CODE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")


def business_message(code):
    """Guidance for contract error codes; identifiers only, never a response body."""
    if code in (
        "TB_REMOTE_CHANGED",
        "TB_REVISION_CONFLICT",
        "TB_BINDING_STALE",
        "TB_DETAIL_CHANGED",
        "TB_GRANT_CHANGED",
    ):
        return (
            "Teambition write rejected ("
            + code
            + "): the task changed since it was read; get it again, review the "
            "changes and use a new request_id. No automatic retry."
        )
    if code == "TB_ALREADY_CLAIMED":
        return (
            "Teambition claim rejected (TB_ALREADY_CLAIMED): another Agent holds the "
            "active claim. Keep the original task; do not claim the next one."
        )
    if code in (
        "TB_WRITE_DISABLED",
        "TB_DEPENDENCY_WRITE_UNVERIFIED",
        "TB_ATTACHMENT_WRITE_UNVERIFIED",
    ):
        return (
            "Teambition write is disabled ("
            + code
            + "): nothing was written to Teambition. Local prepare, claim and "
            "complete records are still allowed."
        )
    if code in INDETERMINATE_BUSINESS_CODES:
        return (
            "Teambition write outcome is unknown ("
            + code
            + "): reconcile with get or trace before any retry; do not rotate "
            "request_id or resend blindly."
        )
    if code in (
        "TB_ACCEPTANCE_MISSING",
        "TB_ACCEPTANCE_INCOMPLETE",
        "TB_EVIDENCE_REQUIRED",
        "TB_BLOCKERS_UNRESOLVED",
        "TB_CHILDREN_OPEN",
        "TB_TASK_CLOSED",
    ):
        return (
            "Teambition acceptance rejected ("
            + code
            + "): nothing was written to Teambition. Complete every acceptance "
            "item with evidence and resolve blockers and children first."
        )
    if code in ("TB_REQUEST_ID_REUSED", "TB_REQUEST_SCOPE_MISMATCH"):
        return (
            "Teambition request rejected ("
            + code
            + "): the request_id belongs to a different intent or scope. Use a "
            "new request_id only for a new intent."
        )
    if code in ("TB_AGENT_NOT_BOUND", "TB_BINDING_NOT_FOUND"):
        return (
            "Teambition binding rejected ("
            + code
            + "): bind the task to this Agent first."
        )
    if code in ("TB_CROSS_PROJECT", "TB_PROJECT_MISMATCH", "TB_TASK_PROJECT_MISMATCH"):
        return (
            "Teambition cross-project access rejected ("
            + code
            + "): the task belongs to another Teambition project. This team is "
            "bound to its effective Panel default project; nothing was read or written."
        )
    return "Teambition request rejected (" + code + ")"


def response_code(exc):
    """Read only a strict error code from an HTTP error; never echo its body."""
    try:
        raw = exc.read(65536)
        payload = json.loads(raw.decode("utf-8", "replace"))
        code = payload.get("code") if isinstance(payload, dict) else None
        message = payload.get("message") if isinstance(payload, dict) else None
        if isinstance(code, str) and BUSINESS_CODE.fullmatch(code):
            return code
        # Panel control errors use {code: HTTP status, message: TB_*}; prefer the
        # business code so CAS and indeterminate handling see the real reason.
        if isinstance(message, str) and BUSINESS_CODE.fullmatch(message):
            return message
        if isinstance(code, int):
            return code
    except Exception:
        pass
    return exc.code


def api(path, body):
    timeout = 12
    if path.startswith("knowledge/code-graph/"):
        timeout = 50
    elif path == "teambition/issue" and isinstance(body, dict):
        if body.get("images"):
            # Panel uploads each image to Teambition before it writes the comment or
            # description. The online proxy keeps such a request open for 65 s.
            timeout = 60
        elif body.get("operation") in ("get", "list", "trace", "claim", "complete"):
            timeout = 45
    return panel_request(path, json.dumps(body, ensure_ascii=False).encode(),
                         {"Content-Type": "application/json"},
                         timeout=timeout)


def upload_task_image(identifier, image):
    from project_tasks import task_id
    endpoint = "task/" + quote(task_id(identifier), safe="") + "/attachments"
    return panel_request(endpoint, image.data, {
        "Content-Type": "application/octet-stream",
        "X-Attachment-Name": quote(image.name, safe=""),
    }, timeout=50)


def panel_request(path, data, headers, timeout):
    request = urllib.request.Request(
        C["base_url"].rstrip("/") + "/api/v1/" + path,
        data,
        {
            **headers,
            "x-tdai-service-id": C["service_id"],
            "x-tdai-user-key": C["user_key"],
        },
    )
    try:
        with HTTP.open(request, timeout=timeout) as response:
            result = json.load(response)
    except urllib.error.HTTPError as exc:
        code = response_code(exc)
        exc.close()
        raise PanelError(code) from None
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, ssl.SSLCertVerificationError):
            # The handshake failed before the request was sent; nothing reached Panel.
            raise PanelTlsError(
                "Panel TLS verification failed: the certificate chain or host name of "
                + str(url.hostname)
                + " is not trusted by this project's panel_ca_file (or by the system "
                "trust store when panel_ca_file is unset). Verification is never "
                "disabled; the request was not sent. Fix the Panel certificate or "
                "panel_ca_file."
            ) from None
        raise
    if result.get("code") != 0:
        raise PanelError(result.get("code"))
    return result["data"]
