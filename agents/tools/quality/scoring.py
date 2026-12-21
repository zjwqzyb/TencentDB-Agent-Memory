"""Deterministic protocol checks and explicitly attributed fixture assessments.

Free text always needs independent semantic review in live mode. Replay may
reuse a frozen review only for the identical frozen output, never a new answer.
"""
from __future__ import annotations

import json
from collections import Counter


def _assessment(case, dimension, verdict, method, reason, refs=None):
    return {"case_id": case["id"], "dimension": dimension, "verdict": verdict,
            "method": method, "reason": reason,
            "evidence_refs": list(refs if refs is not None else case["expectation"]["source_ids"])}


def _same(a, b):
    # Python's True == 1 must not accept an invalid structured action/status.
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


def _json_output(value):
    if isinstance(value, str):
        def unique(pairs):
            result = {}
            for key, item in pairs:
                if key in result:
                    raise ValueError("duplicate JSON field")
                result[key] = item
            return result
        return json.loads(value, object_pairs_hook=unique,
                          parse_constant=lambda x: (_ for _ in ()).throw(ValueError("invalid constant")))
    return value


def _path_value(value, path):
    for key in path:
        if not isinstance(value, dict) or key not in value:
            return False, None
        value = value[key]
    return True, value


def _check(check, output):
    present, value = _path_value(output, check["path"])
    if not present:
        return False, "missing structured field: " + ".".join(check["path"])
    if check["type"] == "json_equals":
        return _same(value, check["expected"]), "structured equality: " + ".".join(check["path"])
    if check["type"] == "source_ids":
        valid = (isinstance(value, list) and bool(value)
                 and all(isinstance(x, str) and x in check["allowed"] for x in value)
                 and len(value) == len(set(value)))
        return valid, "nonempty known source identities: " + ".".join(check["path"])
    return False, "unsupported deterministic check"


def _retrieval_payload(result):
    # Live runner stores output, replay runner may expose the frozen payload
    # separately. Never silently use a case's expected/replay data here.
    value = result.get("retrieval", result.get("output"))
    if isinstance(value, dict) and "retrieval" in value:
        value = value["retrieval"]
    try:
        return _json_output(value)
    except (TypeError, ValueError):
        return None


def _retrieval_row(case, result):
    expected = case["expectation"]
    k = expected.get("k", 3)
    row = {"case_id": case["id"], "answerable": expected["answerable"],
           "k": k, "status": "not_run", "top_k_page_ids": [],
           "duplicate_page_ids": [], "hit_at_k": None, "mrr_at_k": None,
           "evidence_group_coverage_at_k": None, "complete_evidence_hit_at_k": None}
    if result is None or result.get("status") == "not_run":
        return row
    if result.get("status") != "ok":
        row.update(status="error", error=result.get("reason", "retrieval execution error"))
    else:
        payload = _retrieval_payload(result)
        valid = isinstance(payload, dict) and payload.get("status") in {"ok", "error"}
        if valid:
            hits = payload.get("hits")
            valid = isinstance(hits, list) and all(
                isinstance(hit, dict) and isinstance(hit.get("id"), str) and bool(hit["id"].strip())
                and isinstance(hit.get("supports"), list)
                and all(isinstance(support, str) and bool(support.strip()) for support in hit["supports"])
                for hit in hits)
        if not valid:
            row.update(status="error", error="malformed retrieval result")
        elif payload["status"] == "error":
            row.update(status="error", error=payload.get("error", "retrieval call error"))
        else:
            row["status"] = "ok"
            # Duplicates consume ranking positions exactly as returned.
            top = hits[:k]
            row["top_k_page_ids"] = [h["id"] for h in top]
            row["duplicate_page_ids"] = sorted(page for page, n in Counter(row["top_k_page_ids"]).items() if n > 1)
            if expected["answerable"]:
                groups = expected["required_groups"]
                covered = set()
                first = None
                for rank, hit in enumerate(top, 1):
                    # supports is an independently curated evidence mapping;
                    # page identity alone does not prove semantic support.
                    support = set(hit["supports"])
                    found = {i for i, group in enumerate(groups) if support.intersection(group)}
                    covered.update(found)
                    if found and first is None:
                        first = rank
                row.update(hit_at_k=int(first is not None), mrr_at_k=1 / first if first else 0,
                           evidence_group_coverage_at_k=len(covered) / len(groups),
                           complete_evidence_hit_at_k=int(len(covered) == len(groups)))
    if row["status"] == "error" and expected["answerable"]:
        # Call errors are observed failures, while absent runs are missing.
        for metric in ("hit_at_k", "mrr_at_k", "evidence_group_coverage_at_k", "complete_evidence_hit_at_k"):
            row[metric] = 0
    return row


def score_case(case: dict, result: dict, replay: bool = False) -> list[dict]:
    """One assessment per requested dimension; never judge free text by keywords."""
    rows = []
    if not result or result.get("status") == "not_run":
        return [_assessment(case, d, "NOT_RUN", "execution_status", "No executed result") for d in case["dimensions"]]
    if result.get("case_id") != case["id"]:
        return [_assessment(case, d, "ERROR", "execution_status", "Result case identity mismatch") for d in case["dimensions"]]
    if result.get("status") != "ok":
        return [_assessment(case, d, "ERROR", "execution_status", result.get("reason", "Execution failed")) for d in case["dimensions"]]
    checks = case.get("checks", [])
    for dimension in case["dimensions"]:
        relevant = [c for c in checks if c["dimension"] == dimension]
        if dimension == "retrieval":
            metric = _retrieval_row(case, result)
            if metric["status"] == "error":
                verdict, reason = "ERROR", metric["error"]
            elif not metric["answerable"]:
                verdict, reason = "UNSCORABLE", "No answerable evidence groups; no retrieval accuracy score"
            else:
                verdict = "PASS" if metric["complete_evidence_hit_at_k"] == 1 else "FAIL"
                reason = f"Evidence groups covered at {metric['k']}: {metric['evidence_group_coverage_at_k']}"
            rows.append(_assessment(case, dimension, verdict, "retrieval_metrics", reason))
        elif relevant:
            try:
                output = _json_output(result.get("output"))
                outcomes = [_check(check, output) for check in relevant]
                rows.append(_assessment(case, dimension, "PASS" if all(x[0] for x in outcomes) else "FAIL",
                                        "deterministic", "; ".join(reason for _, reason in outcomes)))
            except (TypeError, ValueError) as exc:
                rows.append(_assessment(case, dimension, "FAIL", "deterministic", f"Invalid structured JSON: {exc}"))
        elif "output" not in result or result["output"] is None:
            rows.append(_assessment(case, dimension, "UNSCORABLE", "missing_output", "Execution returned no assessable output"))
        else:
            fixture = case.get("replay", {})
            judgments = [j for j in fixture.get("judgments", []) if j["dimension"] == dimension]
            if replay and judgments and _same(result["output"], fixture.get("output")):
                judgment = judgments[0]
                method = "historical_review" if case["origin"] == "historical" else "fixture_reference"
                rows.append(_assessment(case, dimension, judgment["verdict"], method, judgment["reason"], judgment["evidence_refs"]))
            else:
                rows.append(_assessment(case, dimension, "NEEDS_REVIEW", "independent_semantic_review_required",
                                        "Free text requires independent source-based review; no keyword PASS"))
    return rows


def retrieval_metrics(cases: list, results: list) -> dict:
    """Report observed means and planned coverage separately, retaining errors.

    Missing cases are excluded from observed means and explicitly retained in
    the denominator/coverage fields. Errors contribute zero. Multi-evidence
    coverage differs from finding just one relevant hit.
    """
    indexed = {}
    for result in results:
        case_id = result.get("case_id")
        if not isinstance(case_id, str) or not case_id:
            raise ValueError("Result case_id is required")
        if case_id in indexed:
            raise ValueError(f"Duplicate result case_id: {case_id}")
        indexed[case_id] = result
    retrieval_cases = [c for c in cases if "retrieval" in c["dimensions"]]
    ids = [c["id"] for c in retrieval_cases]
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate retrieval case IDs")
    rows = [_retrieval_row(case, indexed.get(case["id"])) for case in retrieval_cases]

    def aggregate(items):
        observed = [r for r in items if r["answerable"] and r["status"] != "not_run"]
        planned_answerable = sum(r["answerable"] for r in items)
        out = {"planned_cases": len(items), "executed_cases": sum(r["status"] != "not_run" for r in items),
               "missing_cases": sum(r["status"] == "not_run" for r in items),
               "error_cases": sum(r["status"] == "error" for r in items),
               "unanswerable_cases": sum(not r["answerable"] for r in items),
               "planned_answerable_cases": planned_answerable, "scored_answerable_cases": len(observed),
               "answerable_execution_coverage": len(observed) / planned_answerable if planned_answerable else None}
        for metric in ("hit_at_k", "mrr_at_k", "evidence_group_coverage_at_k", "complete_evidence_hit_at_k"):
            out[metric] = sum(r[metric] for r in observed) / len(observed) if observed else None
        return out

    by_kind = {}
    for case, row in zip(retrieval_cases, rows):
        by_kind.setdefault(case.get("kind", "unspecified"), []).append(row)
    missing = [r["case_id"] for r in rows if r["status"] == "not_run"]
    errors = [r["case_id"] for r in rows if r["status"] == "error"]
    return {"schema_version": 1, "scope": "retrieval_metrics_only", "quality_verdict": None,
            "measurement_status": "incomplete" if missing else "errors" if errors else "complete",
            "missing_case_ids": missing, "execution_error_case_ids": errors,
            "overall": aggregate(rows), "by_kind": {k: aggregate(v) for k, v in by_kind.items()},
            "per_case": rows,
            "limitations": ["supports mappings require independent evidence review, not retriever self-certification",
                            "Missing runs are excluded from observed means and retained in planned denominators",
                            "Execution errors are observed zeroes; unanswerable cases are UNSCORABLE",
                            "Rank order and duplicate positions are preserved; no semantic or QA quality score"]}
