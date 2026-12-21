"""Append-only, run-bound human review and the offline terminal review loop.

The hash chain detects corruption and binds claimed reviewer identities to records;
it is not a signature or an authentication service. Original run data is read only.
"""

from collections import defaultdict
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import uuid

import fcntl


DIMENSIONS = ("generation", "evidence", "temporal", "retrieval", "qa")
VERDICTS = ("PASS", "FAIL", "NEEDS_REVIEW", "UNSCORABLE", "NOT_RUN", "ERROR")
_PRIORITY = ("FAIL", "ERROR", "NOT_RUN", "NEEDS_REVIEW", "UNSCORABLE", "PASS")
_GENESIS = "0" * 64
_FIELDS = {
    "review_id", "run_id", "suite_hash", "case_id", "dimension", "verdict",
    "reason", "reviewer", "created_at", "previous_hash", "record_hash",
}


def _canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False)


def _text(value, name):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a non-empty string")
    return value


def _identity(run):
    return (_text(run.get("run_id"), "run_id"),
            _text(run.get("suite_hash"), "suite_hash"))


def _status(verdicts):
    present = set(verdicts)
    return next((v for v in _PRIORITY if v in present), "NOT_RUN")


def _deterministic(assessment):
    method = assessment.get("method", "")
    return (method.startswith("deterministic")
            or method in {"json_equals", "source_ids", "retrieval_metrics"})


def _reviewable(assessment):
    # Missing retrieval evidence/runs require a new execution, not a human PASS.
    # In particular, a NEEDS_REVIEW label must not make retrieval_metrics mutable.
    return (not _deterministic(assessment)
            and (assessment["verdict"] == "NEEDS_REVIEW"
                 or assessment.get("method") in {"model_review", "historical_review"}))


def _base_rows(run):
    """Normalize missing execution and retain each original assessment verbatim."""
    _identity(run)
    cases = {}
    for case in run.get("cases", []):
        case_id = _text(case.get("id"), "case.id")
        if case_id in cases:
            raise ValueError(f"duplicate case: {case_id}")
        dims = case.get("dimensions", [])
        if (not isinstance(dims, list) or any(d not in DIMENSIONS for d in dims)
                or len(set(dims)) != len(dims)):
            raise ValueError(f"invalid dimensions: {case_id}")
        cases[case_id] = case
    results = {}
    for result in run.get("results", []):
        case_id = result.get("case_id")
        if case_id not in cases or case_id in results:
            raise ValueError(f"invalid/duplicate result case: {case_id}")
        if result.get("status") not in {"ok", "error", "not_run"}:
            raise ValueError(f"invalid result status: {case_id}")
        results[case_id] = result
    initial = defaultdict(list)
    for assessment in run.get("assessments", []):
        case_id, dimension = assessment.get("case_id"), assessment.get("dimension")
        if case_id not in cases or dimension not in cases[case_id]["dimensions"]:
            raise ValueError(f"assessment has unknown case/dimension: {case_id}/{dimension}")
        if assessment.get("verdict") not in VERDICTS:
            raise ValueError(f"invalid assessment verdict: {case_id}/{dimension}")
        _text(assessment.get("method"), "assessment.method")
        initial[case_id, dimension].append(assessment)
    rows = []
    for case_id, case in cases.items():
        result = results.get(case_id, {"case_id": case_id, "status": "not_run"})
        for dimension in case["dimensions"]:
            originals = initial[case_id, dimension]
            if result["status"] != "ok":
                base = [{"case_id": case_id, "dimension": dimension,
                         "verdict": "ERROR" if result["status"] == "error" else "NOT_RUN",
                         "method": "execution_guard",
                         "reason": result.get("reason") or "No successful execution is recorded.",
                         "evidence_refs": []}]
            elif not originals:
                base = [{"case_id": case_id, "dimension": dimension,
                         "verdict": "NEEDS_REVIEW", "method": "missing_assessment",
                         "reason": "Execution exists but an initial assessment is missing.",
                         "evidence_refs": []}]
            else:
                base = list(originals)
            rows.append({"case_id": case_id, "dimension": dimension,
                         "case": case, "result": result, "initial": list(originals),
                         "base": base})
    return rows


def _can_review(row):
    base = row["base"]
    return (not any(a["verdict"] in {"NOT_RUN", "ERROR"}
                    or (_deterministic(a) and a["verdict"] != "PASS") for a in base)
            and any(_reviewable(a) for a in base))


def _validate_target(rows, case_id, dimension, verdict):
    _text(case_id, "case_id")
    if dimension not in DIMENSIONS or verdict not in VERDICTS:
        raise ValueError("unknown dimension or verdict")
    row = next((r for r in rows if (r["case_id"], r["dimension"])
                == (case_id, dimension)), None)
    if row is None:
        raise ValueError("review case/dimension is not in this run's suite snapshot")
    if not _can_review(row):
        raise ValueError("review cannot override NOT_RUN/ERROR, deterministic FAIL/incomplete results, "
                         "or a non-reviewable assessment")
    # Human review can defer or correct a judgment, but cannot invent execution status.
    if verdict in {"NOT_RUN", "ERROR"}:
        raise ValueError("execution status cannot be changed by human review")
    return row


def _record_hash(record):
    payload = {k: v for k, v in record.items() if k != "record_hash"}
    return hashlib.sha256(_canonical(payload).encode("utf-8")).hexdigest()


def _validate_reviews(run, reviews):
    run_id, suite_hash = _identity(run)
    rows = _base_rows(run)
    previous, seen = _GENESIS, set()
    if not isinstance(reviews, list):
        raise ValueError("reviews must be a complete ordered list")
    for record in reviews:
        if not isinstance(record, dict) or set(record) != _FIELDS:
            raise ValueError("invalid review record fields")
        for field in _FIELDS:
            _text(record[field], field)
        if record["run_id"] != run_id or record["suite_hash"] != suite_hash:
            raise ValueError("review run_id/suite_hash identity mismatch")
        if record["review_id"] in seen:
            raise ValueError("duplicate review_id")
        seen.add(record["review_id"])
        try:
            stamp = datetime.fromisoformat(record["created_at"].replace("Z", "+00:00"))
            if stamp.utcoffset() is None:
                raise ValueError("timestamp requires timezone")
        except (ValueError, TypeError) as exc:
            raise ValueError("invalid review created_at") from exc
        if (record["previous_hash"] != previous
                or record["record_hash"] != _record_hash(record)):
            raise ValueError("review hash chain is corrupt")
        _validate_target(rows, record["case_id"], record["dimension"], record["verdict"])
        previous = record["record_hash"]
    return reviews


@contextmanager
def _locked(handle, exclusive):
    fcntl.flock(handle.fileno(), fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
    try:
        yield
    finally:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _read_reviews(handle, run):
    handle.seek(0)
    raw = handle.read()
    if raw and not raw.endswith("\n"):
        raise ValueError("truncated review log; refusing to repair or append")
    def unique(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("duplicate JSON field in review record")
            value[key] = item
        return value

    try:
        records = [json.loads(line, object_pairs_hook=unique) for line in raw.splitlines()]
    except (ValueError, TypeError) as exc:
        raise ValueError("invalid review JSONL") from exc
    return _validate_reviews(run, records)


def load_reviews(run_dir, run):
    """Load the complete log, refusing corrupt or foreign records."""
    _base_rows(run)
    try:
        handle = (Path(run_dir) / "reviews.jsonl").open("r", encoding="utf-8")
    except FileNotFoundError:
        return []
    with handle, _locked(handle, False):
        return _read_reviews(handle, run)


def append_review(run_dir, run, case_id, dimension, verdict, reason, reviewer):
    """Serialize validation + hash chaining + durable append under one file lock."""
    run_id, suite_hash = _identity(run)
    _validate_target(_base_rows(run), case_id, dimension, verdict)
    reason = _text(reason, "reason").strip()
    reviewer = _text(reviewer, "reviewer").strip()
    run_dir = Path(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)
    with (run_dir / "reviews.jsonl").open("a+", encoding="utf-8") as handle:
        with _locked(handle, True):
            records = _read_reviews(handle, run)
            record = {
                "review_id": "review-" + uuid.uuid4().hex,
                "run_id": run_id, "suite_hash": suite_hash, "case_id": case_id,
                "dimension": dimension, "verdict": verdict, "reason": reason,
                "reviewer": reviewer,
                "created_at": datetime.now(timezone.utc).isoformat(),
                "previous_hash": records[-1]["record_hash"] if records else _GENESIS,
            }
            record["record_hash"] = _record_hash(record)
            handle.seek(0, os.SEEK_END)
            handle.write(_canonical(record) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
    return record


def _effective_rows(run, reviews):
    latest = {(r["case_id"], r["dimension"]): r for r in reviews}
    rows = _base_rows(run)
    for row in rows:
        record = latest.get((row["case_id"], row["dimension"]))
        effective = list(row["base"])
        if record is not None:
            effective = [a for a in effective if not _reviewable(a)]
            effective.append({"case_id": row["case_id"], "dimension": row["dimension"],
                              "verdict": record["verdict"], "method": "human_review",
                              "reason": record["reason"], "evidence_refs": []})
        row["effective"] = effective
        row["verdict"] = _status(a["verdict"] for a in effective)
        row["review"] = record
        row["pending"] = (_can_review(row) and
                          (record is None or record["verdict"] == "NEEDS_REVIEW"))
    return rows


def _display(row):
    case, result = row["case"], row["result"]
    print(f"\n{row['case_id']} / {row['dimension']} — {case.get('title', '')}")
    for label, value in (("input", case.get("input")), ("sources", case.get("sources", [])),
                         ("output", result.get("output")), ("初评", row["initial"]),
                         ("effective", row["effective"]), ("上次人工复核", row["review"])):
        print(label + ": " + json.dumps(value, ensure_ascii=False, indent=2))


def review_run(run_dir, pending=True, reviewer=None):
    """Review available judgments; every complete answer is immediately durable."""
    from .report import write_report

    run_dir = Path(run_dir)
    with (run_dir / "run.json").open(encoding="utf-8") as handle:
        run = json.load(handle)
    records = load_reviews(run_dir, run)
    rows = [r for r in _effective_rows(run, records)
            if _can_review(r) and (not pending or r["pending"])]
    try:
        if reviewer is not None:
            reviewer = _text(reviewer, "reviewer").strip()
        elif rows:
            while not reviewer:
                reviewer = input("复核人（必填）： ").strip()
        for row in rows:
            _display(row)
            while True:
                action = input("[a]接受初评 [c]纠正 [s]待定 [q]保存退出： ").strip().lower()
                if action == "q":
                    return
                if action == "s":
                    append_review(run_dir, run, row["case_id"], row["dimension"],
                                  "NEEDS_REVIEW", "人工暂留待复核；尚未作出最终判定。", reviewer)
                    print("保留待定，下次 --pending 继续。")
                    break
                if action == "a":
                    verdict = _status(a["verdict"] for a in row["base"])
                    reason = "接受初评： " + json.dumps(row["base"], ensure_ascii=False)
                elif action == "c":
                    verdict = input("verdict (PASS/FAIL/NEEDS_REVIEW/UNSCORABLE)： ").strip().upper()
                    if verdict not in {"PASS", "FAIL", "NEEDS_REVIEW", "UNSCORABLE"}:
                        print("无效 verdict，执行状态不能由人工改变。")
                        continue
                    reason = input("reason（必填，请包含来源/证据引用）： ").strip()
                    if not reason:
                        print("reason 不能为空。")
                        continue
                else:
                    print("请输入 a/c/s/q。")
                    continue
                append_review(run_dir, run, row["case_id"], row["dimension"],
                              verdict, reason, reviewer)
                print("已保存人工复核。")
                break
    except (EOFError, KeyboardInterrupt):
        print("\n输入结束，已记录的复核均已保存。")
    finally:
        write_report(run_dir, run)
