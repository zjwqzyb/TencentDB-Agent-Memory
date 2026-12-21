"""Run with python3 -m unittest discover -s agents/tools/quality/tests -v."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from copy import deepcopy
import hashlib
from html.parser import HTMLParser
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[4]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from agents.tools.quality.report import write_report
from agents.tools.quality.review import append_review, load_reviews, review_run
from agents.tools.quality.scoring import retrieval_metrics, score_case


def make_run(count=1, verdict="NEEDS_REVIEW", method="model_review"):
    cases, results, assessments = [], [], []
    for index in range(count):
        case_id = f"C{index + 1}"
        cases.append({
            "id": case_id, "title": "来源与生命周期", "origin": "historical",
            "critical": False, "dimensions": ["generation"], "stage": "text",
            "input": {"prompt": "按已确认的来源回答。"},
            "sources": [{"id": "s1", "ref": "source:L0:1", "excerpt": "仅批准规划。",
                         "sha256": "b" * 64, "role": "user", "event_time": "unknown",
                         "version": "v1", "scope": "fixture", "authority": "source",
                         "confirmation": "approved"}],
            "expectation": {"required": ["规划"], "forbidden": ["已发布"], "source_ids": ["s1"]},
        })
        results.append({"case_id": case_id, "status": "ok", "output": "已规划，未实施。",
                        "provenance": {"snapshot": "fixture-v1"}})
        assessments.append({"case_id": case_id, "dimension": "generation", "verdict": verdict,
                            "method": method, "reason": "核对否定和状态。", "evidence_refs": ["s1"]})
    return {"schema_version": 1, "run_id": "run-test", "suite_id": "baseline-v1",
            "suite_hash": "a" * 64, "created_at": "2026-10-30T00:00:00+00:00",
            "mode": "replay", "scope": "targeted fixtures", "limitations": ["历史定向样本"],
            "cases": cases, "results": results, "assessments": assessments, "profiles": {}}


def make_retrieval_run():
    run = make_run()
    case = run["cases"][0]
    case.update(dimensions=["retrieval"], stage="retrieval", critical=True)
    case["sources"].append(dict(case["sources"][0], id="s2", excerpt="实施尚未完成。"))
    case["expectation"].update(source_ids=["s1", "s2"], required_groups=[["s1"], ["s2"]],
                               answerable=True, k=3)
    # One relevant hit is insufficient for the two independently required groups.
    run["results"][0]["output"] = {"status": "ok", "hits": [{"id": "p1", "supports": ["s1"]}]}
    run["assessments"] = score_case(case, run["results"][0])
    run["retrieval_metrics"] = retrieval_metrics(run["cases"], run["results"])
    return run


class Tags(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = []
        self.attributes = []

    def handle_starttag(self, tag, attrs):
        self.tags.append(tag)
        self.attributes.extend(attrs)


class ReportReviewTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.run_dir = Path(self.temp.name)
        self.run = make_run()
        self.save_run()

    def save_run(self):
        (self.run_dir / "run.json").write_text(json.dumps(self.run, ensure_ascii=False), encoding="utf-8")

    def review(self, case_id="C1", dimension="generation", verdict="PASS", reason="来源 [s1] 仅为规划。",
               reviewer="reviewer-1", run=None):
        return append_review(self.run_dir, self.run if run is None else run,
                             case_id, dimension, verdict, reason, reviewer)

    def interact(self, inputs, pending=True, reviewer="reviewer-1"):
        capture = io.StringIO()
        with patch("builtins.input", side_effect=inputs), redirect_stdout(capture):
            review_run(self.run_dir, pending=pending, reviewer=reviewer)
        return capture.getvalue()

    def test_reports_preserve_initial_and_show_correction_and_provenance(self):
        before = deepcopy(self.run)
        run_bytes = (self.run_dir / "run.json").read_bytes()
        self.review(reason="纠正：来源 [s1] version=v1，未声称实施。")
        summary = write_report(self.run_dir, self.run)
        self.assertEqual(summary["overall"], "PASS")
        self.assertEqual(summary["counts"]["PASS"], 1)
        self.assertEqual(summary["initial_counts"]["NEEDS_REVIEW"], 1)
        self.assertEqual(summary["review_count"], 1)
        self.assertEqual(self.run, before)
        self.assertEqual((self.run_dir / "run.json").read_bytes(), run_bytes)
        for name in ("report.html", "report.md"):
            text = (self.run_dir / name).read_text(encoding="utf-8")
            for marker in ("input", "source", "output", "初评", "effective", "reviewer-1", "[s1]",
                           "未声称实施", "fixture-v1", "不代表当前生产", "sha256", "suite_hash"):
                self.assertIn(marker, text)
        self.assertEqual(json.loads((self.run_dir / "summary.json").read_text()), summary)

    def test_five_dimensions_six_statuses_and_missing_coverage(self):
        self.run = make_run(6)
        verdicts = ["PASS", "FAIL", "NEEDS_REVIEW", "UNSCORABLE", "NOT_RUN", "ERROR"]
        for assessment, verdict in zip(self.run["assessments"], verdicts):
            assessment["verdict"] = verdict
        self.run["results"][4]["status"] = "not_run"
        self.run["results"][5]["status"] = "error"
        summary = write_report(self.run_dir, self.run)
        self.assertEqual(summary["counts"], dict.fromkeys(verdicts, 1))
        self.assertEqual(set(summary["dimensions"]), {"generation", "evidence", "temporal", "retrieval", "qa"})
        self.assertEqual(summary["dimensions"]["generation"]["coverage"]["missing_cases"], ["C5", "C6"])
        self.assertEqual(summary["dimensions"]["qa"]["overall"], "NOT_RUN")
        self.assertTrue(summary["dimensions"]["qa"]["coverage"]["absent"])
        self.assertFalse(summary["coverage"]["complete"])
        self.assertIn("qa", summary["coverage"]["missing_dimensions"])

    def test_critical_deterministic_failure_survives_many_passes(self):
        self.run = make_run(51, "PASS", "deterministic")
        self.run["cases"][0]["critical"] = True
        self.run["assessments"][0]["verdict"] = "FAIL"
        for verdict in ("PASS", "UNSCORABLE", "NEEDS_REVIEW", "FAIL"):
            with self.subTest(verdict=verdict), self.assertRaises(ValueError):
                self.review(verdict=verdict)
        summary = write_report(self.run_dir, self.run)
        self.assertEqual(summary["overall"], "FAIL")
        self.assertEqual(summary["counts"]["PASS"], 50)
        self.assertEqual(summary["critical_failures"], [{"case_id": "C1", "dimension": "generation"}])

    def test_unexecuted_error_and_missing_results_cannot_be_reviewed(self):
        for status in ("not_run", "error", None):
            with self.subTest(status=status):
                self.run = make_run(verdict="PASS")
                if status is None:
                    self.run["results"] = []
                else:
                    self.run["results"][0]["status"] = status
                with self.assertRaises(ValueError):
                    self.review()
                summary = write_report(self.run_dir, self.run)
                self.assertEqual(summary["overall"], "ERROR" if status == "error" else "NOT_RUN")
                self.assertEqual(summary["counts"]["PASS"], 0)

    def test_assessment_not_run_or_error_cannot_be_changed_even_with_output(self):
        for verdict in ("NOT_RUN", "ERROR"):
            self.run = make_run(verdict=verdict)
            with self.subTest(verdict=verdict), self.assertRaises(ValueError):
                self.review()

    def test_human_reviewable_methods_and_unknown_semantics(self):
        for method, verdict in (("model_review", "FAIL"), ("historical_review", "PASS"),
                                ("unknown_judge", "NEEDS_REVIEW")):
            with self.subTest(method=method):
                self.run = make_run(verdict=verdict, method=method)
                with tempfile.TemporaryDirectory() as folder:
                    append_review(folder, self.run, "C1", "generation", "PASS", "核对 [s1]", "person")
                    self.assertEqual(write_report(folder, self.run)["counts"]["PASS"], 1)

    def test_semantic_review_cannot_erase_second_deterministic_fail(self):
        deterministic = dict(self.run["assessments"][0], verdict="FAIL", method="deterministic:json_equals")
        self.run["assessments"].append(deterministic)
        with self.assertRaises(ValueError):
            self.review()

    def test_semantic_review_preserves_other_nonreviewable_assessments(self):
        self.run["assessments"].append(dict(self.run["assessments"][0], verdict="UNSCORABLE", method="fixture_reference"))
        self.review()
        summary = write_report(self.run_dir, self.run)
        self.assertEqual(summary["overall"], "UNSCORABLE")

    def test_chain_append_only_and_exact_identity_bindings(self):
        first = self.review(verdict="FAIL")
        first_bytes = (self.run_dir / "reviews.jsonl").read_bytes()
        second = self.review(reason="后续核对 [s1]，纠正前次复核。")
        self.assertTrue((self.run_dir / "reviews.jsonl").read_bytes().startswith(first_bytes))
        self.assertEqual(second["previous_hash"], first["record_hash"])
        self.assertEqual(load_reviews(self.run_dir, self.run), [first, second])
        for field in ("run_id", "suite_hash"):
            other = deepcopy(self.run)
            other[field] += "-foreign"
            with self.subTest(field=field), self.assertRaises(ValueError):
                load_reviews(self.run_dir, other)
            with self.assertRaises(ValueError):
                self.review(run=other)
        self.assertEqual(load_reviews(self.run_dir, self.run), [first, second])

    def test_invalid_targets_and_empty_reviewer_reason_are_rejected(self):
        for changes in ({"case_id": "unknown"}, {"dimension": "qa"}, {"dimension": "unknown"},
                        {"verdict": "MAYBE"}, {"verdict": "ERROR"}, {"verdict": "NOT_RUN"},
                        {"reviewer": "  "}, {"reviewer": None}, {"reason": "\n\t"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.review(**changes)
        self.assertEqual(load_reviews(self.run_dir, self.run), [])

    def test_tampered_reason_reordered_records_and_truncation_are_rejected(self):
        self.review()
        self.review(verdict="FAIL")
        log = self.run_dir / "reviews.jsonl"
        original = log.read_text(encoding="utf-8")
        records = [json.loads(line) for line in original.splitlines()]
        records[0]["reason"] = "伪造改写"
        corruptions = ["\n".join(json.dumps(r) for r in records) + "\n",
                       "\n".join(reversed(original.splitlines())) + "\n",
                       original.rstrip("\n"), original + "\n", original + "{oops}\n"]
        for corrupt in corruptions:
            with self.subTest(corrupt=corrupt[-30:]):
                log.write_text(corrupt, encoding="utf-8")
                with self.assertRaises(ValueError):
                    load_reviews(self.run_dir, self.run)
                with self.assertRaises(ValueError):
                    self.review()
                self.assertEqual(log.read_text(encoding="utf-8"), corrupt)
                with self.assertRaises(ValueError):
                    write_report(self.run_dir, self.run)

    def test_recomputed_hash_does_not_bypass_case_dimension_reviewer_checks(self):
        record = self.review()
        for field, value in (("case_id", "foreign"), ("dimension", "qa"), ("reviewer", " "),
                             ("reason", ""), ("created_at", "2026-10-30T00:00:00")):
            altered = dict(record, **{field: value})
            payload = {k: v for k, v in altered.items() if k != "record_hash"}
            altered["record_hash"] = hashlib.sha256(json.dumps(payload, ensure_ascii=False,
                sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            (self.run_dir / "reviews.jsonl").write_text(json.dumps(altered) + "\n", encoding="utf-8")
            with self.subTest(field=field), self.assertRaises(ValueError):
                load_reviews(self.run_dir, self.run)

    def test_explicit_reviews_are_validated_before_report(self):
        record = self.review()
        record["verdict"] = "FAIL"
        with self.assertRaises(ValueError):
            write_report(self.run_dir, self.run, [record])

    def test_duplicate_json_fields_are_corruption(self):
        record = self.review()
        raw = json.dumps(record)
        raw = raw[:-1] + ', "reviewer": "reviewer-1"}\n'
        (self.run_dir / "reviews.jsonl").write_text(raw, encoding="utf-8")
        with self.assertRaises(ValueError):
            load_reviews(self.run_dir, self.run)

    def test_retrieval_metrics_are_preserved_and_not_folded_into_quality(self):
        self.run["retrieval_metrics"] = {"overall": {"hit_at_k": .75, "mrr_at_k": .625},
                                          "measurement_status": "incomplete", "missing_case_ids": ["R4"]}
        summary = write_report(self.run_dir, self.run)
        self.assertEqual(summary["retrieval_metrics"], self.run["retrieval_metrics"])
        self.assertEqual(summary["overall"], "NEEDS_REVIEW")
        for file in ("report.html", "report.md"):
            content = (self.run_dir / file).read_text(encoding="utf-8")
            self.assertIn("mrr_at_k", content)
            self.assertIn("missing_case_ids", content)

    def test_scorer_retrieval_fail_cannot_be_overridden_alongside_semantic_review(self):
        self.run = make_retrieval_run()
        self.assertEqual(self.run["assessments"][0]["method"], "retrieval_metrics")
        self.assertEqual(self.run["assessments"][0]["verdict"], "FAIL")
        self.run["assessments"].append(dict(self.run["assessments"][0],
                                             method="model_review", verdict="NEEDS_REVIEW"))
        before = deepcopy(self.run)
        for verdict in ("PASS", "FAIL", "NEEDS_REVIEW", "UNSCORABLE"):
            with self.subTest(verdict=verdict), self.assertRaises(ValueError):
                self.review(dimension="retrieval", verdict=verdict)
        self.save_run()
        with patch("builtins.input", side_effect=AssertionError("deterministic failure is not reviewable")):
            review_run(self.run_dir, reviewer="person")
        summary = write_report(self.run_dir, self.run)
        self.assertEqual(summary["overall"], "FAIL")
        self.assertEqual(summary["critical_failures"], [{"case_id": "C1", "dimension": "retrieval"}])
        self.assertEqual(summary["retrieval_metrics"]["overall"]["hit_at_k"], 1)
        self.assertEqual(summary["retrieval_metrics"]["overall"]["evidence_group_coverage_at_k"], .5)
        self.assertEqual(self.run, before)

    def test_scorer_retrieval_missing_runs_remain_missing_despite_other_passes(self):
        complete = make_retrieval_run()
        complete["results"][0]["output"]["hits"].append({"id": "p2", "supports": ["s2"]})
        complete["assessments"] = score_case(complete["cases"][0], complete["results"][0])
        self.assertEqual(complete["assessments"][0]["verdict"], "PASS")
        for include_result in (True, False):
            with self.subTest(include_result=include_result):
                self.run = deepcopy(complete)
                missing_case = dict(deepcopy(complete["cases"][0]), id="C2")
                missing_result = {"case_id": "C2", "status": "not_run"}
                self.run["cases"].append(missing_case)
                if include_result:
                    self.run["results"].append(missing_result)
                self.run["assessments"].extend(score_case(missing_case, missing_result))
                # A stale semantic PASS cannot replace the execution guard.
                self.run["assessments"].append(dict(self.run["assessments"][-1],
                                                     method="model_review", verdict="PASS"))
                self.run["retrieval_metrics"] = retrieval_metrics(self.run["cases"], self.run["results"])
                with self.assertRaises(ValueError):
                    self.review(case_id="C2", dimension="retrieval")
                summary = write_report(self.run_dir, self.run)
                self.assertEqual(summary["overall"], "NOT_RUN")
                self.assertEqual(summary["dimensions"]["retrieval"]["counts"]["NOT_RUN"], 1)
                self.assertEqual(summary["dimensions"]["retrieval"]["counts"]["PASS"], 1)
                self.assertEqual(summary["dimensions"]["retrieval"]["coverage"]["missing_cases"], ["C2"])
                self.assertEqual(summary["retrieval_metrics"]["measurement_status"], "incomplete")
                self.assertFalse(summary["coverage"]["complete"])

    def test_retrieval_metrics_incomplete_assessments_cannot_be_promoted(self):
        for verdict in ("NEEDS_REVIEW", "UNSCORABLE", "NOT_RUN", "ERROR"):
            with self.subTest(verdict=verdict):
                self.run = make_retrieval_run()
                if verdict == "UNSCORABLE":
                    self.run["cases"][0]["expectation"].update(answerable=False, required_groups=[])
                    self.run["assessments"] = score_case(self.run["cases"][0], self.run["results"][0])
                    self.assertEqual(self.run["assessments"][0]["verdict"], "UNSCORABLE")
                else:
                    self.run["assessments"][0]["verdict"] = verdict
                self.run["assessments"].append(dict(self.run["assessments"][0],
                                                     method="model_review", verdict="NEEDS_REVIEW"))
                with self.assertRaises(ValueError):
                    self.review(dimension="retrieval")
                summary = write_report(self.run_dir, self.run)
                self.assertEqual(summary["counts"]["PASS"], 0)
                self.assertEqual(summary["pending_reviews"], 0)

    def test_scorer_retrieval_error_payload_cannot_be_promoted(self):
        self.run = make_retrieval_run()
        self.run["results"][0]["output"] = {"status": "error", "hits": [], "error": "retriever unavailable"}
        self.run["assessments"] = score_case(self.run["cases"][0], self.run["results"][0])
        self.assertEqual(self.run["assessments"][0]["method"], "retrieval_metrics")
        self.assertEqual(self.run["assessments"][0]["verdict"], "ERROR")
        with self.assertRaises(ValueError):
            self.review(dimension="retrieval")
        self.assertEqual(write_report(self.run_dir, self.run)["overall"], "ERROR")

    def test_retrieval_fail_rejects_even_well_formed_hash_chained_manual_pass(self):
        protected = make_retrieval_run()
        # First produce a valid hash-chained record against a reviewable judgment;
        # restoring the deterministic assessment must make that record invalid.
        self.run = deepcopy(protected)
        self.run["assessments"][0].update(method="model_review", verdict="NEEDS_REVIEW")
        record = self.review(dimension="retrieval")
        log_bytes = (self.run_dir / "reviews.jsonl").read_bytes()
        with self.assertRaises(ValueError):
            load_reviews(self.run_dir, protected)
        with self.assertRaises(ValueError):
            write_report(self.run_dir, protected, [record])
        self.assertEqual((self.run_dir / "reviews.jsonl").read_bytes(), log_bytes)

    def test_concurrent_process_appends_never_lose_or_fork_records(self):
        script = (
            "import json,sys; from pathlib import Path; "
            "from agents.tools.quality.review import append_review; "
            "p=Path(sys.argv[1]); r=json.loads((p/'run.json').read_text()); "
            "append_review(p,r,'C1','generation','PASS','source [s1]',sys.argv[2])"
        )
        def worker(index):
            subprocess.run([sys.executable, "-c", script, str(self.run_dir), f"person-{index}"],
                           cwd=ROOT, check=True, capture_output=True, text=True, timeout=20)
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(worker, range(16)))
        records = load_reviews(self.run_dir, self.run)
        self.assertEqual(len(records), 16)
        self.assertEqual({r["reviewer"] for r in records}, {f"person-{i}" for i in range(16)})
        self.assertEqual(len({r["record_hash"] for r in records}), 16)

    def test_eof_saves_completed_review_and_pending_resumes(self):
        self.run = make_run(2)
        self.save_run()
        output = self.interact(["a", EOFError()])
        self.assertIn("已记录的复核均已保存", output)
        records = load_reviews(self.run_dir, self.run)
        self.assertEqual([r["case_id"] for r in records], ["C1"])
        summary = json.loads((self.run_dir / "summary.json").read_text())
        # Accepting a NEEDS_REVIEW initial judgment leaves it pending.
        self.assertEqual(summary["pending_reviews"], 2)
        self.interact(["c", "PASS", "依据 [s1]，初评已核对。", "c", "FAIL", "依据 [s1]，与来源不符。"])
        records = load_reviews(self.run_dir, self.run)
        self.assertEqual([r["case_id"] for r in records], ["C1", "C1", "C2"])
        summary = json.loads((self.run_dir / "summary.json").read_text())
        self.assertEqual(summary["pending_reviews"], 0)
        with patch("builtins.input", side_effect=AssertionError("nothing is pending")):
            review_run(self.run_dir, reviewer=None)

    def test_accept_model_pass_skip_defer_quit_and_continue(self):
        self.run = make_run(3, "PASS")
        self.save_run()
        self.interact(["a", "s", "q"])
        self.assertEqual([r["case_id"] for r in load_reviews(self.run_dir, self.run)], ["C1", "C2"])
        output = self.interact(["a", "a"])
        self.assertNotIn("C1 / generation", output)
        self.assertEqual(len(load_reviews(self.run_dir, self.run)), 4)

    def test_skip_can_reopen_previously_accepted_review(self):
        self.run = make_run(verdict="PASS")
        self.save_run()
        self.interact(["a"])
        self.interact(["s"], pending=False)
        summary = json.loads((self.run_dir / "summary.json").read_text())
        self.assertEqual(summary["pending_reviews"], 1)
        self.interact(["a"])
        self.assertEqual(load_reviews(self.run_dir, self.run)[-1]["verdict"], "PASS")

    def test_eof_during_correction_does_not_write_partial_record(self):
        self.interact(["c", "PASS", EOFError()])
        self.assertEqual(load_reviews(self.run_dir, self.run), [])
        self.assertTrue((self.run_dir / "report.html").exists())

    def test_reviewer_is_required_and_eof_before_name_is_safe(self):
        self.interact(["", "", "alice", "a"], reviewer=None)
        self.assertEqual(load_reviews(self.run_dir, self.run)[0]["reviewer"], "alice")
        with self.assertRaises(ValueError):
            self.interact([], reviewer="  ")
        self.interact([EOFError()], reviewer=None)
        self.assertEqual(len(load_reviews(self.run_dir, self.run)), 1)

    def test_invalid_action_verdict_and_blank_correction_reason_reprompt(self):
        self.interact(["unknown", "c", "NOT_RUN", "c", "PASS", "  ", "c", "FAIL", "来源 [s1]"])
        self.assertEqual(load_reviews(self.run_dir, self.run)[0]["verdict"], "FAIL")

    def test_report_escapes_every_dynamic_html_surface(self):
        attack = '<script src="https://bad.test/evil.js">alert(1)</script><img src=x onerror="evil()">&\'"'
        self.run["run_id"] = attack
        self.run["scope"] = attack
        self.run["limitations"] = [attack]
        self.run["profiles"] = {"judge": attack}
        self.run["cases"][0]["id"] = attack
        self.run["cases"][0]["title"] = attack
        self.run["cases"][0]["input"]["prompt"] = attack
        self.run["cases"][0]["sources"][0]["ref"] = attack
        self.run["cases"][0]["sources"][0]["excerpt"] = attack
        self.run["results"][0].update(case_id=attack, output=attack)
        self.run["assessments"][0].update(case_id=attack, reason=attack, evidence_refs=[attack])
        self.review(case_id=attack, reviewer=attack, reason=attack)
        write_report(self.run_dir, self.run)
        markup = (self.run_dir / "report.html").read_text(encoding="utf-8")
        self.assertNotIn("<script", markup)
        self.assertNotIn("<img", markup)
        self.assertIn("&lt;script", markup)
        self.assertIn("&amp;", markup)
        self.assertIn("&quot;", markup)
        self.assertIn("&#x27;", markup)
        parser = Tags()
        parser.feed(markup)
        self.assertFalse(set(parser.tags) & {"script", "img", "link", "iframe", "object", "a"})
        self.assertFalse(any(name in {"src", "href"} or name.startswith("on")
                             for name, _ in parser.attributes))

    def test_markdown_payload_cannot_break_fence_or_heading(self):
        attack = "```\n<script>evil()</script>\n````\n# forged heading"
        self.run["cases"][0]["title"] = attack
        self.run["results"][0]["output"] = attack
        write_report(self.run_dir, self.run)
        markdown = (self.run_dir / "report.md").read_text()
        self.assertIn("&lt;script&gt;", markdown)
        self.assertIn("`````json", markdown)
        self.assertNotIn("\n# forged heading\n", markdown)


if __name__ == "__main__":
    unittest.main()
