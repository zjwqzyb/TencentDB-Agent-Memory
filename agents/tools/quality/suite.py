"""Load frozen, evidence-bearing regression suites without network access."""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

DIMENSIONS = frozenset({"generation", "evidence", "temporal", "retrieval", "qa"})
VERDICTS = frozenset({"PASS", "FAIL", "NEEDS_REVIEW", "UNSCORABLE", "NOT_RUN", "ERROR"})
STAGES = frozenset({"l1", "l2", "l3", "text", "retrieval", "qa", "trace"})
JS_DATE_LIMIT_MS = 8_640_000_000_000_000


class SuiteError(ValueError):
    """Invalid schema, provenance or frozen-file digest."""


def canonical_hash(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def _require(ok, message):
    if not ok:
        raise SuiteError(message)


def _text(value, label):
    _require(isinstance(value, str) and bool(value.strip()), f"{label}: nonempty string required")


def _strings(value, label, nonempty=False):
    _require(isinstance(value, list), f"{label}: array required")
    if nonempty:
        _require(bool(value), f"{label}: nonempty array required")
    for item in value:
        _text(item, label)
    _require(len(set(value)) == len(value), f"{label}: duplicate values")


def _object(value, label):
    _require(isinstance(value, dict), f"{label}: object required")


def _digest(value, label):
    _require(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None,
             f"{label}: lowercase SHA256 required")


def _unique_object(pairs):
    obj = {}
    for key, value in pairs:
        _require(key not in obj, f"duplicate JSON field: {key}")
        obj[key] = value
    return obj


def _read_json(raw):
    try:
        return json.loads(raw, object_pairs_hook=_unique_object,
                          parse_constant=lambda value: (_ for _ in ()).throw(SuiteError(f"invalid JSON constant {value}")))
    except (ValueError, UnicodeError) as exc:
        raise SuiteError(f"invalid JSON: {exc}") from exc


def _validate_retrieval(value, label):
    _object(value, label)
    _require(value.get("status") in {"ok", "error"}, f"{label}: invalid retrieval status")
    _require(isinstance(value.get("hits"), list), f"{label}.hits: array required")
    for hit in value["hits"]:
        _object(hit, label + ".hit")
        _text(hit.get("id"), label + ".hit.id")
        _strings(hit.get("supports"), label + ".hit.supports")
    if value["status"] == "error":
        _text(value.get("error"), label + ".error")


def _validate_case(case):
    _object(case, "case")
    label = str(case.get("id", "case"))
    for key in ("id", "title"):
        _text(case.get(key), label + "." + key)
    _require(case.get("origin") in {"historical", "synthetic"}, label + ": invalid origin")
    _require(type(case.get("critical")) is bool, label + ".critical: boolean required")
    _strings(case.get("dimensions"), label + ".dimensions", True)
    _require(set(case["dimensions"]) <= DIMENSIONS, label + ": invalid dimension")
    _require(case.get("stage") in STAGES, label + ": invalid stage")
    _object(case.get("input"), label + ".input")
    _require(bool(case["input"]), label + ": empty input")
    _digest(case.get("input_sha256"), label + ".input_sha256")
    _require(case["input_sha256"] == canonical_hash(case["input"]), label + ": input hash mismatch")
    stage, data = case["stage"], case["input"]
    sequence = {"l1": ("messages", ("id", "role", "content", "timestamp")),
                "l2": ("memories", ("id", "content", "created_at")),
                "l3": ("scenes", ("filename", "content"))}.get(stage)
    if sequence:
        key, fields = sequence
        _require(isinstance(data.get(key), list) and data[key], label + f".input.{key}: nonempty array required")
        ids = []
        for row in data[key]:
            _object(row, label + ".input.row")
            for field in fields:
                if stage == "l1" and field == "timestamp":
                    # ConversationMessage.timestamp is epoch milliseconds;
                    # formatExtractionPrompt calls new Date(...).toISOString().
                    # Do not coerce strings, booleans, unknowns or nonfinite dates.
                    timestamp = row.get(field)
                    _require(type(timestamp) in (int, float)
                             and -JS_DATE_LIMIT_MS <= timestamp <= JS_DATE_LIMIT_MS,
                             label + ".input.timestamp: finite numeric epoch milliseconds in JavaScript Date range required")
                else:
                    _text(row.get(field), label + ".input." + field)
            if stage == "l3":
                _require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*\.md", row["filename"]) is not None,
                         label + ".input.filename: safe .md basename required")
            ids.append(row[fields[0]])
        _require(len(set(ids)) == len(ids), label + ": duplicate input IDs")
    if stage == "text":
        _text(data.get("prompt"), label + ".input.prompt")
    if stage == "retrieval":
        _text(data.get("query"), label + ".input.query")
    if "blind" in case:
        _object(case["blind"], label + ".blind")
        _require(set(case["blind"]) == {"question", "context"}, label + ": blind must contain question/context only")
        for key in ("question", "context"):
            _text(case["blind"][key], label + ".blind." + key)
    _require(isinstance(case.get("sources"), list) and case["sources"], label + ": nonempty sources required")
    source_ids = []
    for source in case["sources"]:
        _object(source, label + ".source")
        for key in ("id", "ref", "excerpt", "role", "event_time", "version", "scope", "authority", "confirmation"):
            _text(source.get(key), label + ".source." + key)
        _digest(source.get("sha256"), label + ".source.sha256")
        _require(hashlib.sha256(source["excerpt"].encode()).hexdigest() == source["sha256"], label + ": source hash mismatch")
        source_ids.append(source["id"])
    _require(len(set(source_ids)) == len(source_ids), label + ": duplicate source IDs")
    expected = case.get("expectation")
    _object(expected, label + ".expectation")
    for key in ("required", "forbidden", "source_ids"):
        _strings(expected.get(key), label + ".expectation." + key, key != "forbidden")
    _require(set(expected["source_ids"]) <= set(source_ids), label + ": unknown expected source")
    if "retrieval" in case["dimensions"]:
        _require(type(expected.get("answerable")) is bool, label + ".answerable: boolean required")
        k = expected.get("k", 3)
        _require(type(k) is int and k > 0, label + ".k: positive integer required")
        groups = expected.get("required_groups")
        _require(isinstance(groups, list), label + ".required_groups: array required")
        _require(not expected["answerable"] or bool(groups), label + ": answerable retrieval needs evidence groups")
        for group in groups:
            _strings(group, label + ".required_groups.group", True)
            _require(set(group) <= set(source_ids), label + ": unknown retrieval evidence")
    checks = case.get("checks", [])
    _require(isinstance(checks, list), label + ".checks: array required")
    for check in checks:
        _object(check, label + ".check")
        _require(check.get("dimension") in case["dimensions"], label + ": check dimension outside case")
        _require(check.get("type") in {"json_equals", "source_ids"}, label + ": unknown check")
        _strings(check.get("path"), label + ".check.path")
        if check["type"] == "json_equals":
            _require("expected" in check, label + ": json_equals needs expected")
        else:
            _strings(check.get("allowed"), label + ".check.allowed", True)
            _require(set(check["allowed"]) <= set(source_ids), label + ": allowed source is unknown")
    if "replay" in case:
        replay = case["replay"]
        _object(replay, label + ".replay")
        _require("output" in replay, label + ": replay output missing")
        _require(isinstance(replay.get("judgments"), list), label + ": replay judgments must be array")
        dimensions = []
        for judgment in replay["judgments"]:
            _object(judgment, label + ".judgment")
            _require(judgment.get("dimension") in case["dimensions"], label + ": invalid judgment dimension")
            _require(judgment.get("verdict") in VERDICTS, label + ": invalid verdict")
            _require(judgment.get("method") == ("historical_review" if case["origin"] == "historical" else "fixture_reference"), label + ": replay judgment attribution missing")
            _text(judgment.get("reason"), label + ".judgment.reason")
            _strings(judgment.get("evidence_refs"), label + ".judgment.evidence_refs", True)
            _require(set(judgment["evidence_refs"]) <= set(source_ids), label + ": unknown judgment evidence")
            dimensions.append(judgment["dimension"])
        _require(len(set(dimensions)) == len(dimensions), label + ": duplicate judgment dimension")
        _require(set(dimensions) == set(case["dimensions"]),
                 label + ": replay judgments must cover all case dimensions")
        if "retrieval" in replay:
            _validate_retrieval(replay["retrieval"], label + ".replay.retrieval")


def load_suite(name_or_path: str) -> dict:
    """Validate every manifest file and case; hash the unmodified suite bytes.

    A manifest is required for path-based suites too. It is an integrity freeze,
    not a cryptographic signature or a claim that historical runs are reproducible.
    """
    path = Path(name_or_path).expanduser()
    if not path.exists():
        path = Path(__file__).parent / "suites" / name_or_path
    if path.is_dir():
        path = path / "suite.json"
    path = path.resolve()
    try:
        raw = path.read_bytes()
        manifest = _read_json((path.parent / "manifest.json").read_bytes())
        _object(manifest, "manifest")
        _require(type(manifest.get("schema_version")) is int and manifest["schema_version"] == 1,
                 "manifest.schema_version: expected 1")
        files = manifest.get("files")
        _object(files, "manifest.files")
        _require(path.name in files, "manifest does not freeze suite file")
        for name, digest in files.items():
            _text(name, "manifest.file")
            _digest(digest, "manifest.file.hash")
            relative = Path(name)
            target = (path.parent / relative).resolve()
            _require(not relative.is_absolute() and ".." not in relative.parts
                     and target.is_relative_to(path.parent) and name != "manifest.json", "unsafe manifest path")
            content = raw if target == path else target.read_bytes()
            _require(hashlib.sha256(content).hexdigest() == digest, f"manifest hash mismatch: {name}")
        suite = _read_json(raw)
        _object(suite, "suite")
        for key in ("id", "version", "scope"):
            _text(suite.get(key), "suite." + key)
        _require(manifest.get("suite_id") == suite["id"], "manifest suite_id mismatch")
        _strings(suite.get("limitations"), "suite.limitations", True)
        _require(isinstance(suite.get("cases"), list) and suite["cases"], "nonempty cases required")
        ids = []
        for case in suite["cases"]:
            _validate_case(case)
            ids.append(case["id"])
        _require(len(set(ids)) == len(ids), "duplicate case IDs")
    except (TypeError, KeyError) as exc:
        raise SuiteError(f"invalid suite field type: {exc}") from exc
    except OSError as exc:
        raise SuiteError(f"cannot read frozen suite: {exc}") from exc
    suite["_hash"] = hashlib.sha256(raw).hexdigest()
    suite["_path"] = str(path)
    return suite
