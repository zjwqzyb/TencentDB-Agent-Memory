"""Run, verify, export blind questions, report and review frozen evaluations."""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .engine import ROOT, evaluate, digest
from .providers import Unavailable, load_profile

DEFAULT_RUNS = ROOT / "outputs" / "memhub-quality"
SOURCE = Path(__file__).resolve().parent


def write_json(path, value):
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    with temporary.open("x", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(temporary, path)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(prog="memhub-quality", description="固定题库评测与人工复核；默认离线回放")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("run", "verify"):
        cmd = commands.add_parser(name, help="运行评测" if name == "run" else "检查冻结题库与评分器的正反例")
        cmd.add_argument("--suite", default="baseline-v1")
        cmd.add_argument("--out", type=Path, help="新运行的完整目录；已有目录拒绝覆盖")
        if name == "run":
            cmd.add_argument("--mode", choices=("replay", "live"))
            cmd.add_argument("--generator")
            cmd.add_argument("--judge")
            cmd.add_argument("--profiles", type=Path, default=SOURCE / "profiles.example.json")
            cmd.add_argument("--case", action="append", help="只执行指定题目，其余仍记录未执行")
    for name in ("report", "review"):
        cmd = commands.add_parser(name)
        cmd.add_argument("--run", required=True, help="运行编号或完整目录")
        if name == "review":
            cmd.add_argument("--pending", action="store_true")
            cmd.add_argument("--reviewer")
    blind = commands.add_parser("export-blind", help="导出不含答案与评分标准的盲测输入")
    blind.add_argument("--suite", default="baseline-v1")
    blind.add_argument("--out", type=Path, required=True)
    return parser.parse_args(argv)


def resolve_run(value):
    path = Path(value).expanduser()
    if path.is_dir():
        return path.resolve()
    if path.name != value or value in (".", ".."):
        raise ValueError("运行目录不存在")
    return DEFAULT_RUNS / value


def read_run(directory):
    run = json.loads((directory / "run.json").read_text(encoding="utf-8"))
    original = json.loads((directory / "suite.json").read_text(encoding="utf-8"))
    if digest(original) != run.get("snapshot_sha256") or original.get("cases") != run.get("cases"):
        raise ValueError("题库运行快照已改变")
    marker = (directory / "run.sha256").read_text().strip()
    if hashlib.sha256((directory / "run.json").read_bytes()).hexdigest() != marker:
        raise ValueError("初始运行记录已改变")
    return run


def execute(args):
    from .suite import load_suite
    from .scoring import retrieval_metrics
    from .report import write_report
    from .review import load_reviews, review_run
    if args.command in ("report", "review"):
        directory = resolve_run(args.run)
        run = read_run(directory)
        if args.command == "review":
            review_run(directory, pending=args.pending, reviewer=args.reviewer)
        summary = write_report(directory, run, load_reviews(directory, run))
        print(json.dumps({"run": str(directory), "overall": summary["overall"], "report": str(directory / "report.html")}, ensure_ascii=False))
        return 0
    suite = load_suite(args.suite)
    if args.command == "export-blind":
        # Deliberate allow-list: the file has neither expectation nor replay.
        records = [{"case_id": c["id"], "input": c["blind"]} for c in suite["cases"] if c.get("blind")]
        args.out.parent.mkdir(parents=True, exist_ok=True)
        with args.out.open("x", encoding="utf-8") as handle:
            for row in records:
                handle.write(json.dumps(row, ensure_ascii=False) + "\n")
        print(json.dumps({"blind_cases": len(records), "output": str(args.out.resolve())}))
        return 0
    verify = args.command == "verify"
    mode = "replay" if verify else args.mode or ("live" if args.generator else "replay")
    if mode == "replay" and not verify and (args.generator or args.judge):
        raise ValueError("离线回放不调用模型，请移除配置参数或改用 --mode live")
    if not verify and args.case:
        selected = set(args.case)
        if selected - {c["id"] for c in suite["cases"]}:
            raise ValueError("存在未知 --case ID")
        execution_suite = {**suite, "cases": [c for c in suite["cases"] if c["id"] in selected]}
    else:
        execution_suite = suite
    generator = judge = None
    missing = []
    profiles = {}
    if mode == "live":
        for role in ("generator", "judge"):
            name = getattr(args, role)
            if not name:
                missing.append(role + " 配置未选择")
                continue
            try:
                profile = load_profile(args.profiles, name)
                profiles[role] = profile.public()
                if role == "generator":
                    generator = profile
                else:
                    judge = profile
            except Unavailable as exc:
                missing.append(str(exc))
                profiles[role] = {"name": name, "status": "NOT_RUN", "reason": str(exc)}
    if generator and judge and generator.model.lower() == judge.model.lower():
        raise ValueError("生成模型与裁判必须使用不同模型，不能自己给自己判通过")
    now = datetime.now(timezone.utc)
    run_id = now.strftime("%Y%m%dT%H%M%SZ-") + uuid.uuid4().hex[:8]
    directory = (args.out or DEFAULT_RUNS / run_id).expanduser().resolve()
    directory.mkdir(parents=True, exist_ok=False)
    snapshot = {k: v for k, v in suite.items() if not k.startswith("_")}
    write_json(directory / "suite.json", snapshot)
    try:
        revision = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True,
                                  capture_output=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        revision = "unknown"
    run = {"schema_version": 1, "run_id": run_id, "suite_id": suite["id"], "suite_hash": suite["_hash"],
           "snapshot_sha256": digest(snapshot), "created_at": now.isoformat(), "mode": mode,
           "scope": suite["scope"], "limitations": suite["limitations"], "cases": suite["cases"],
           "profiles": profiles, "git_revision": revision, "results": [], "assessments": [],
           "source_sha256": {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
                             for path in [*SOURCE.glob("*.py"),
                                          ROOT / "MemoryCore/scripts/quality-generate.ts",
                                          ROOT / "MemoryCore/src/core/model-snapshot/runner.ts",
                                          ROOT / "MemoryCore/src/adapters/standalone/llm-runner.ts",
                                          ROOT / "MemoryCore/src/core/record/l1-extractor.ts",
                                          ROOT / "MemoryCore/src/core/scene/scene-extractor.ts",
                                          ROOT / "MemoryCore/src/core/persona/persona-generator.ts",
                                          ROOT / "MemoryCore/package.json"]}}
    journal = directory / "progress.jsonl"
    def progress(row):
        with journal.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        print(row["result"]["case_id"] + " " + row["result"]["status"], file=sys.stderr)
    results, assessments, interrupted = evaluate(execution_suite, mode, generator, judge, "; ".join(missing), progress)
    skipped = {c["id"] for c in suite["cases"]} - {r["case_id"] for r in results}
    from .scoring import score_case
    for case in suite["cases"]:
        if case["id"] in skipped:
            result = {"case_id": case["id"], "status": "not_run", "reason": "本次未选择该题"}
            results.append(result)
            assessments.extend(score_case(case, result))
    run.update(results=results, assessments=assessments, interrupted=interrupted)
    run["retrieval_metrics"] = retrieval_metrics(suite["cases"], results)
    if verify:
        # Calibration compares to frozen expected review decisions. It is not a
        # statement that historical generated content or any live model passed.
        comparisons = []
        for case in suite["cases"]:
            for expected in case.get("replay", {}).get("judgments", []):
                actual = next((r for r in assessments if r["case_id"] == case["id"] and r["dimension"] == expected["dimension"]), None)
                comparisons.append(bool(actual and actual["verdict"] == expected["verdict"]))
        run["calibration"] = {"status": "PASS" if comparisons and all(comparisons) else "FAIL", "checks": len(comparisons),
                              "note": "仅验证冻结回放和评分器；历史内容质量另列，不代表真实模型通过"}
    write_json(directory / "run.json", run)
    (directory / "run.sha256").write_text(hashlib.sha256((directory / "run.json").read_bytes()).hexdigest() + "\n")
    summary = write_report(directory, run, [])
    print(json.dumps({"run_id": run_id, "directory": str(directory), "overall": summary["overall"],
                      "calibration": run.get("calibration"), "report": str(directory / "report.html")}, ensure_ascii=False))
    if interrupted:
        return 130
    if verify:
        return 0 if run["calibration"]["status"] == "PASS" else 1
    verdicts = {r["verdict"] for r in assessments}
    return 1 if "FAIL" in verdicts or "ERROR" in verdicts else 3 if verdicts - {"PASS"} else 0


def main(argv=None):
    try:
        return execute(parse_args(argv))
    except (ValueError, OSError, KeyError) as exc:
        # Input/configuration diagnostics only. Runtime/provider failures are
        # recorded per case by engine, with no raw body or credential echo.
        print("memhub-quality: " + (str(exc) if isinstance(exc, ValueError) else type(exc).__name__), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
