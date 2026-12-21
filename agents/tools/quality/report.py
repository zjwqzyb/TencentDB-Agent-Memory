"""Static offline HTML/Markdown reports; no model calls or external resources."""

import hashlib
import html
import json
import os
from pathlib import Path
import re
import tempfile

from .review import (DIMENSIONS, VERDICTS, _canonical, _effective_rows,
                     _status, _validate_reviews, load_reviews)


_LABELS = {"generation": "生成质量", "evidence": "证据覆盖", "temporal": "时序判断",
           "retrieval": "检索", "qa": "隔离助手问答"}
_REPLAY = ("历史/fixture replay：仅回放保存的历史或合成 fixture 输出与判定，"
           "不代表当前生产运行、当前全库质量或目标助手实测。")
_LIVE = "live：结论仅适用于本次已执行样本、配置与范围；缺测不计为通过。"


def _json(value):
    return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)


def _escape(value):
    return html.escape(str(value), quote=True)


def _pre(value):
    return "<pre>" + _escape(_json(value)) + "</pre>"


def _md(value):
    return re.sub(r"([\\`*_{\}\[\]()#+.!|\-])", r"\\\1", _escape(value)).replace("\n", " ")


def _fence(value):
    text = _json(value)
    longest = max((len(x) for x in re.findall(r"`+", text)), default=0)
    ticks = "`" * max(3, longest + 1)
    return ticks + "json\n" + text + "\n" + ticks


def _counts(rows, initial=False):
    counts = dict.fromkeys(VERDICTS, 0)
    for row in rows:
        verdict = _status(a["verdict"] for a in row["base"]) if initial else row["verdict"]
        counts[verdict] += 1
    return counts


def _summary(run, reviews, rows):
    dimensions = {}
    for dimension in DIMENSIONS:
        items = [r for r in rows if r["dimension"] == dimension]
        missing = [r["case_id"] for r in items if r["result"]["status"] != "ok"]
        counts = _counts(items)
        dimensions[dimension] = {
            "label": _LABELS[dimension], "counts": counts,
            "overall": _status(r["verdict"] for r in items),
            "coverage": {
                "expected": len(items), "executed": len(items) - len(missing),
                "missing": len(missing), "missing_cases": missing,
                "absent": not items,
                "scored": counts["PASS"] + counts["FAIL"],
                "complete": bool(items) and counts["PASS"] + counts["FAIL"] == len(items),
            },
        }
    missing_dimensions = [d for d, v in dimensions.items()
                          if v["coverage"]["absent"] or v["coverage"]["missing"]]
    critical = [{"case_id": r["case_id"], "dimension": r["dimension"]}
                for r in rows if r["case"].get("critical") and r["verdict"] == "FAIL"]
    return {
        "schema_version": 1, "run_id": run["run_id"], "suite_id": run.get("suite_id"),
        "suite_hash": run["suite_hash"], "mode": run.get("mode"),
        "scope": run.get("scope"), "limitations": run.get("limitations", []),
        "overall": _status(r["verdict"] for r in rows),
        "counts": _counts(rows), "initial_counts": _counts(rows, initial=True),
        "dimensions": dimensions, "critical_failures": critical,
        "coverage": {"complete": all(v["coverage"]["complete"] for v in dimensions.values()),
                     "missing_dimensions": missing_dimensions},
        "pending_reviews": sum(r["pending"] for r in rows),
        "review_count": len(reviews),
        "review_chain_head": reviews[-1]["record_hash"] if reviews else None,
        "retrieval_metrics": run.get("retrieval_metrics"),
        "notice": _REPLAY if run.get("mode") == "replay" else _LIVE,
    }


def _atomic_write(path, text):
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, encoding="utf-8",
                                         prefix="." + path.name, delete=False) as handle:
            tmp_path = Path(handle.name)
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def write_report(run_dir, run, reviews=None):
    """Emit report.html, report.md and summary.json without modifying run.json."""
    run_dir = Path(run_dir)
    records = load_reviews(run_dir, run) if reviews is None else _validate_reviews(run, reviews)
    rows = _effective_rows(run, records)
    summary = _summary(run, records, rows)
    title = "Memhub 质量报告 · " + run["run_id"]
    css = ("body{font:16px/1.6 system-ui,sans-serif;max-width:1160px;margin:2rem auto;padding:0 1rem;"
           "color:#18212e;background:#fafbfd}h1,h2,h3{line-height:1.3}pre{white-space:pre-wrap;"
           "overflow-wrap:anywhere;background:#f0f3f7;padding:1rem;border-radius:6px}"
           "table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{padding:.45rem;"
           "border:1px solid #ccd4df;text-align:left}section{border-top:2px solid #ccd4df;"
           "margin-top:2rem;padding-top:1rem}.notice{border-left:5px solid #997300;padding:1rem;"
           "background:#fff8dc}.FAIL,.ERROR{color:#a31818;font-weight:700}.PASS{color:#17623b}"
           ".NOT_RUN,.NEEDS_REVIEW,.UNSCORABLE{color:#795700}details{margin:.7rem 0}")
    doc = ["<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">",
           '<meta name="viewport" content="width=device-width,initial-scale=1">',
           '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
           "style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">",
           "<title>" + _escape(title) + "</title><style>" + css + "</style></head><body>",
           "<h1>" + _escape(title) + "</h1>",
           '<p class="notice">' + _escape(summary["notice"]) + "</p>",
           '<p>overall（限本次题目）：<strong class="' + summary["overall"] + '">'
           + summary["overall"] + "</strong>；关键 FAIL " + str(len(summary["critical_failures"]))
           + "；待人工复核 " + str(summary["pending_reviews"]) + "。</p>",
           "<p>各维度分别计数，无综合分。任何关键 FAIL 都阻止整体通过；"
           "缺失执行、缺失维度与不可评分单独显示。</p>",
           "<h2>运行与证据边界</h2>"]
    md = ["# " + _md(title), "", summary["notice"], "",
          "overall（限本次题目）：**" + summary["overall"] + "**。关键 FAIL："
          + str(len(summary["critical_failures"])) + "。待人工复核："
          + str(summary["pending_reviews"]) + "。", "",
          "各维度分别计数，无综合分；关键 FAIL 不被高分稀释，缺测不计为通过。", "",
          "## 运行与证据边界", ""]
    metadata = {key: run.get(key) for key in (
        "run_id", "suite_id", "suite_hash", "created_at", "mode", "scope", "limitations",
        "profiles", "calibration", "git_revision", "snapshot_sha256", "source_sha256")}
    doc.append(_pre(metadata))
    if run.get("retrieval_metrics") is not None:
        doc.append("<h2>检索指标（仅本次范围；缺测另列）</h2>" + _pre(run["retrieval_metrics"]))
        md.extend([_fence(metadata), "", "## 检索指标（仅本次范围；缺测另列）", "",
                   _fence(run["retrieval_metrics"]), ""])
    else:
        md.extend([_fence(metadata), ""])
    md.extend(["## 五维度与 coverage", ""])
    doc.append("<h2>五维度与 coverage</h2><table><thead><tr><th>维度</th>"
               + "".join("<th>" + v + "</th>" for v in VERDICTS)
               + "<th>coverage</th></tr></thead><tbody>")
    md.extend(["|维度|" + "|".join(VERDICTS) + "|coverage|",
               "|---|" + "---|" * (len(VERDICTS) + 1)])
    for dimension, item in summary["dimensions"].items():
        coverage = item["coverage"]
        label = dimension + " / " + item["label"]
        coverage_text = (f"{coverage['executed']}/{coverage['expected']} 已执行；"
                         f"{coverage['scored']} 已评分；{coverage['missing']} 缺测")
        if coverage["absent"]:
            coverage_text += "；NOT_RUN（此维度无题目）"
        doc.append("<tr><th>" + _escape(label) + "</th>"
                   + "".join("<td>" + str(item["counts"][v]) + "</td>" for v in VERDICTS)
                   + "<td>" + _escape(coverage_text) + "</td></tr>")
        md.append("|" + label + "|" + "|".join(str(item["counts"][v]) for v in VERDICTS)
                  + "|" + coverage_text + "|")
    doc.append("</tbody></table><h2>关键失败与缺测</h2>" + _pre({
        "critical_failures": summary["critical_failures"], "coverage": summary["coverage"]}))
    md.extend(["", "## 关键失败与缺测", "", _fence({
        "critical_failures": summary["critical_failures"], "coverage": summary["coverage"]})])
    by_case = {}
    for row in rows:
        by_case.setdefault(row["case_id"], []).append(row)
    for index, case in enumerate(run.get("cases", []), 1):
        case_rows = by_case.get(case["id"], [])
        result = next((r for r in run.get("results", []) if r["case_id"] == case["id"]),
                      {"case_id": case["id"], "status": "not_run"})
        heading = case["id"] + " · " + case.get("title", "")
        doc.append(f'<section id="case-{index}"><h2>' + _escape(heading) + "</h2>")
        md.extend(["", "## " + _md(heading), ""])
        case_meta = {k: case.get(k) for k in ("origin", "critical", "stage", "dimensions")}
        case_meta["input_sha256"] = case.get("input_sha256") or hashlib.sha256(
            _canonical(case.get("input")).encode("utf-8")).hexdigest()
        for label, value in (("题目与输入指纹", case_meta), ("input", case.get("input")),
                             ("source（来源、引用、版本、范围）", case.get("sources", [])),
                             ("评分依据 expectation", case.get("expectation", {})),
                             ("实际 output / 执行状态 / provenance", result)):
            doc.append("<h3>" + _escape(label) + "</h3>" + _pre(value))
            md.extend(["### " + label, "", _fence(value), ""])
        for row in case_rows:
            doc.append("<h3>" + _escape(row["dimension"]) + ' · effective <span class="'
                       + row["verdict"] + '">' + row["verdict"] + "</span></h3>")
            md.extend(["### " + row["dimension"] + " · effective " + row["verdict"], ""])
            history = [r for r in records if (r["case_id"], r["dimension"])
                       == (row["case_id"], row["dimension"])]
            for label, value in (("初评（原始、未修改；含理由与 evidence_refs）", row["initial"]),
                                 ("effective（执行约束与人工纠正后的判定）", row["effective"]),
                                 ("人工复核历史（复核人、理由及其中的引用、哈希链）", history)):
                doc.append("<h4>" + _escape(label) + "</h4>" + _pre(value))
                md.extend(["#### " + label, "", _fence(value), ""])
        doc.append("</section>")
    doc.append("</body></html>")
    run_dir.mkdir(parents=True, exist_ok=True)
    _atomic_write(run_dir / "report.html", "\n".join(doc) + "\n")
    _atomic_write(run_dir / "report.md", "\n".join(md) + "\n")
    _atomic_write(run_dir / "summary.json", _json(summary) + "\n")
    return summary
