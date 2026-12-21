"""Public commands, immutable runs and honest exit states."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from quality.cli import read_run
from quality.engine import ROOT

CLI = ROOT / "agents/tools/memhub-quality"


class CliTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)

    def invoke(self, *args, input=None):
        # Prevent inheriting any actual evaluation credentials in protocol tests.
        env = {k: v for k, v in os.environ.items() if not k.startswith("MEMHUB_EVAL_")}
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        return subprocess.run([str(CLI), *map(str, args)], cwd=ROOT, text=True,
                              capture_output=True, input=input, env=env, timeout=30)

    def test_verify_calibration_is_separate_from_content_quality(self):
        run_dir = self.path / "verify"
        process = self.invoke("verify", "--out", run_dir)
        self.assertEqual(process.returncode, 0, process.stderr)
        run = read_run(run_dir)
        self.assertEqual(run["calibration"]["status"], "PASS")
        summary = json.loads((run_dir / "summary.json").read_text())
        self.assertEqual(summary["overall"], "FAIL")
        self.assertEqual(run["retrieval_metrics"]["overall"]["hit_at_k"], .75)
        self.assertEqual(run["retrieval_metrics"]["overall"]["mrr_at_k"], .625)
        for name in ("report.html", "report.md", "progress.jsonl", "run.sha256", "suite.json"):
            self.assertTrue((run_dir / name).is_file(), name)
        self.assertGreater(len(run["source_sha256"]), 10)

    def test_historical_failures_not_erased_for_green(self):
        run_dir = self.path / "run"
        result = self.invoke("run", "--out", run_dir)
        self.assertEqual(result.returncode, 1, result.stderr)
        run = read_run(run_dir)
        rows = {(r["case_id"], r["dimension"]): r["verdict"] for r in run["assessments"]}
        self.assertEqual(rows["S03", "generation"], "FAIL")
        self.assertEqual(rows["S09", "generation"], "PASS")
        self.assertEqual(rows["Q01", "qa"], "NOT_RUN")

    def test_missing_credentials_record_not_run(self):
        run_dir = self.path / "missing"
        result = self.invoke("run", "--generator", "deepseek", "--judge", "glm", "--out", run_dir)
        self.assertEqual(result.returncode, 3, result.stderr)
        run = read_run(run_dir)
        self.assertEqual({r["status"] for r in run["results"]}, {"not_run"})
        self.assertEqual({r["verdict"] for r in run["assessments"]}, {"NOT_RUN"})
        self.assertIn("缺少评测环境变量", run["results"][0]["reason"])

    def test_report_rejects_tampered_snapshot_or_output(self):
        run_dir = self.path / "tamper"
        self.invoke("verify", "--out", run_dir)
        original = (run_dir / "run.json").read_text()
        (run_dir / "run.json").write_text(original + " ")
        self.assertEqual(self.invoke("report", "--run", run_dir).returncode, 2)
        (run_dir / "run.json").write_text(original)
        suite = json.loads((run_dir / "suite.json").read_text())
        suite["version"] = "modified"
        (run_dir / "suite.json").write_text(json.dumps(suite))
        self.assertEqual(self.invoke("report", "--run", run_dir).returncode, 2)

    def test_report_and_review_do_not_modify_initial_result(self):
        run_dir = self.path / "review"
        self.invoke("verify", "--out", run_dir)
        original = (run_dir / "run.json").read_bytes()
        result = self.invoke("review", "--run", run_dir, "--pending", "--reviewer", "tester", input="a\nq\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((run_dir / "run.json").read_bytes(), original)
        self.assertTrue((run_dir / "reviews.jsonl").is_file())
        self.assertEqual(self.invoke("report", "--run", run_dir).returncode, 0)

    def test_blind_export_uses_allowlist_only(self):
        destination = self.path / "blind.jsonl"
        result = self.invoke("export-blind", "--out", destination)
        self.assertEqual(result.returncode, 0, result.stderr)
        for line in destination.read_text().splitlines():
            row = json.loads(line)
            self.assertEqual(set(row), {"case_id", "input"})
            self.assertEqual(set(row["input"]), {"question", "context"})
        self.assertEqual(self.invoke("export-blind", "--out", destination).returncode, 2)

    def test_refuse_existing_run_and_unknown_case(self):
        self.assertEqual(self.invoke("run", "--out", self.path).returncode, 2)
        run_dir = self.path / "invalid"
        self.assertEqual(self.invoke("run", "--case", "unknown", "--out", run_dir).returncode, 2)
        self.assertFalse(run_dir.exists())

    def test_selected_case_keeps_other_cases_not_run(self):
        run_dir = self.path / "selected"
        result = self.invoke("run", "--case", "S09", "--out", run_dir)
        self.assertEqual(result.returncode, 3, result.stderr)
        run = read_run(run_dir)
        self.assertEqual(sum(r["status"] == "ok" for r in run["results"]), 1)
        self.assertEqual(len(run["results"]), len(run["cases"]))


if __name__ == "__main__":
    unittest.main()
