#!/usr/bin/env python3
"""Shadow rebuild and model-comparison gates for Memhub history.

The command is deliberately file based: source JSONL is immutable input, the
shadow namespace is a separate directory, and formal replacement requires an
explicit publish command with a run id.  It is suitable for dry-run fixtures
and for a later service adapter without treating old summaries as authority.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any, Iterable


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    rows: list[dict[str, Any]] = []
    with path.open(encoding="utf-8") as handle:
        for line_no, line in enumerate(handle, 1):
            if not line.strip():
                continue
            try:
                value = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"invalid JSONL at {path}:{line_no}: {exc}") from exc
            if not isinstance(value, dict):
                raise ValueError(f"JSONL record must be an object at {path}:{line_no}")
            rows.append(value)
    return rows


def write_json_atomic(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2, sort_keys=True)
            handle.write("\n")
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def write_jsonl_atomic(path: Path, rows: Iterable[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            for row in rows:
                handle.write(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n")
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def record_hash(row: dict[str, Any]) -> str:
    return sha256_bytes(canonical(row))


def scope_match(row: dict[str, Any], team: str | None, agent: str | None) -> bool:
    return (team is None or row.get("team_id") == team) and (agent is None or row.get("agent_id") == agent)


def provenance(row: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    metadata = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
    raw = metadata.get("provenance") if isinstance(metadata.get("provenance"), dict) else {}
    issues: list[str] = []
    if not raw or not raw.get("source_refs"):
        issues.append("source_lineage_unknown")
    if raw.get("status") not in ("source_linked", "verified"):
        issues.append("source_status_unknown")
    return raw, issues


def select_rows(rows: list[dict[str, Any]], args: argparse.Namespace) -> list[dict[str, Any]]:
    selected = [row for row in rows if scope_match(row, args.team, args.agent)]
    if args.since or args.until:
        def in_window(row: dict[str, Any]) -> bool:
            value = str(row.get("updated_at") or row.get("created_at") or "")
            return (not args.since or value >= args.since) and (not args.until or value <= args.until)
        selected = [row for row in selected if in_window(row)]
    return selected


def shadow_row(row: dict[str, Any], run_id: str) -> dict[str, Any]:
    copy = json.loads(json.dumps(row, ensure_ascii=False))
    copy["id"] = f"shadow:{run_id}:{row.get('id', record_hash(row)[:16])}"
    copy["shadow_of"] = row.get("id")
    copy["shadow_run_id"] = run_id
    evidence, issues = provenance(row)
    copy["publication"] = {"state": "candidate", "status": "draft", "authority": "source_l0_or_formal_document",
                            "issues": issues, "evidence": evidence}
    return copy


def dry_run(args: argparse.Namespace) -> int:
    source = Path(args.source)
    target = Path(args.target)
    rows = select_rows(read_jsonl(source), args)
    old_rows = {str(row.get("id")): row for row in read_jsonl(target)}
    selected = {str(row.get("id")): row for row in rows}
    changes = []
    for record_id, row in selected.items():
        old = old_rows.get(record_id)
        changes.append({"id": record_id, "action": "unchanged" if old and record_hash(old) == record_hash(row) else ("update" if old else "create"),
                        "input_sha256": record_hash(row), "previous_sha256": record_hash(old) if old else None,
                        "source_status": provenance(row)[0].get("status", "unknown")})
    changes.extend({"id": record_id, "action": "retain_old_only", "input_sha256": None, "previous_sha256": record_hash(row)}
                   for record_id, row in old_rows.items() if record_id not in selected)
    report = {"kind": "memhub-history-dry-run", "status": "PASS", "read_only": True,
              "source": str(source.resolve()), "target": str(target.resolve()), "team": args.team, "agent": args.agent,
              "selected_count": len(rows), "existing_count": len(old_rows), "changes": changes,
              "source_sha256": sha256_bytes(source.read_bytes()) if source.exists() else None,
              "target_sha256": sha256_bytes(target.read_bytes()) if target.exists() else None,
              "unknown_lineage_count": sum(bool(provenance(row)[1]) for row in rows),
              "generated_at": int(time.time())}
    write_json_atomic(Path(args.out), report)
    print(json.dumps({"status": "PASS", "read_only": True, "selected": len(rows), "out": str(Path(args.out).resolve())}, ensure_ascii=False))
    return 0


def shadow_run(args: argparse.Namespace) -> int:
    run_dir = Path(args.run_dir)
    state_path = run_dir / "run.json"
    if state_path.exists():
        state = json.loads(state_path.read_text(encoding="utf-8"))
        run_id = state["run_id"]
    else:
        run_id = args.run_id or time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        state = {"run_id": run_id, "state": "running", "source": str(Path(args.source).resolve()),
                 "target": str(Path(args.target).resolve()), "created_at": int(time.time())}
    if (run_dir / "CANCELLED").exists() or state.get("state") == "cancelled":
        state["state"] = "cancelled"; write_json_atomic(state_path, state); print(json.dumps(state)); return 2
    rows = select_rows(read_jsonl(Path(args.source)), args)
    shadow = [shadow_row(row, run_id) for row in rows]
    write_jsonl_atomic(run_dir / "shadow" / "records.jsonl", shadow)
    manifest = {"run_id": run_id, "state": "shadow_ready", "source_sha256": sha256_bytes(Path(args.source).read_bytes()),
                "record_count": len(shadow), "record_hashes": {str(r.get("shadow_of")): record_hash(r) for r in shadow},
                "unknown_lineage_count": sum(bool(provenance(r)[1]) for r in rows), "target_before_sha256": sha256_bytes(Path(args.target).read_bytes()) if Path(args.target).exists() else None}
    state.update(manifest); write_json_atomic(state_path, state); print(json.dumps({"status": "PASS", **manifest}, ensure_ascii=False)); return 0


def publish(args: argparse.Namespace, rollback: bool = False) -> int:
    run_dir = Path(args.run_dir); state = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
    target = Path(args.target); shadow = run_dir / "shadow" / "records.jsonl"
    backup = run_dir / "backup" / "target.before.jsonl"
    if rollback:
        if not backup.exists(): raise ValueError("rollback backup missing")
        write_jsonl_atomic(target, read_jsonl(backup)); state["state"] = "rolled_back"
    else:
        if state.get("state") != "shadow_ready": raise ValueError("run is not shadow_ready")
        backup.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() and not backup.exists(): shutil.copy2(target, backup)
        write_jsonl_atomic(target, read_jsonl(shadow)); state["state"] = "published"
    state["target_after_sha256"] = sha256_bytes(target.read_bytes()) if target.exists() else None
    write_json_atomic(run_dir / "run.json", state); print(json.dumps({"status": "PASS", "state": state["state"], "target": str(target.resolve())})); return 0


def compare(args: argparse.Namespace) -> int:
    rows = read_jsonl(Path(args.inputs)) if args.inputs else []
    report = {"kind": "memhub-model-comparison", "status": "NOT_RUN", "cases": len(rows),
              "providers": [{"name": name, "status": "NOT_RUN", "reason": "credentials_or_endpoint_not_configured"} for name in ("deepseek", "glm", "third_party")],
              "target_assistant_blind_qa": "NOT_RUN", "fixture_cases": len(rows), "generated_at": int(time.time())}
    write_json_atomic(Path(args.out), report); print(json.dumps(report, ensure_ascii=False)); return 0


def main() -> int:
    parser = argparse.ArgumentParser(prog="memhub-history")
    sub = parser.add_subparsers(dest="command", required=True)
    def common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--source", required=True); p.add_argument("--target", required=True); p.add_argument("--team"); p.add_argument("--agent"); p.add_argument("--since"); p.add_argument("--until")
    p = sub.add_parser("dry-run"); common(p); p.add_argument("--out", required=True); p.set_defaults(fn=dry_run)
    p = sub.add_parser("shadow-run"); common(p); p.add_argument("--run-dir", required=True); p.add_argument("--run-id"); p.set_defaults(fn=shadow_run)
    p = sub.add_parser("publish"); p.add_argument("--run-dir", required=True); p.add_argument("--target", required=True); p.set_defaults(fn=publish)
    p = sub.add_parser("rollback"); p.add_argument("--run-dir", required=True); p.add_argument("--target", required=True); p.set_defaults(fn=lambda a: publish(a, True))
    p = sub.add_parser("compare"); p.add_argument("--inputs"); p.add_argument("--out", required=True); p.set_defaults(fn=compare)
    args = parser.parse_args(); return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
