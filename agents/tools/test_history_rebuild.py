import json
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "agents/tools/memhub-history"


class HistoryRebuildTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "l0.jsonl"
        self.target = self.root / "formal.jsonl"
        self.source.write_text(json.dumps({"id": "l0-1", "content": "source fact", "team_id": "t", "agent_id": "a", "metadata": {"provenance": {"status": "source_linked", "source_refs": [{"id": "l0-1"}]}}}, ensure_ascii=False) + "\n")
        self.target.write_text(json.dumps({"id": "old", "content": "old summary"}) + "\n")

    def tearDown(self): self.tmp.cleanup()

    def run_cli(self, *args): return subprocess.run([str(CLI), *args], cwd=ROOT, text=True, capture_output=True, check=False)

    def test_dry_run_is_read_only_and_reports_hashes(self):
        out = self.root / "dry.json"
        result = self.run_cli("dry-run", "--source", self.source, "--target", self.target, "--team", "t", "--agent", "a", "--out", out)
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(out.read_text())
        self.assertTrue(report["read_only"]); self.assertEqual(report["selected_count"], 1)
        self.assertIn("source_sha256", report); self.assertIn("target_sha256", report)
        self.assertEqual(json.loads(self.target.read_text())["id"], "old")

    def test_shadow_is_idempotent_and_rollback_restores_old_target(self):
        run = self.root / "run"
        for _ in range(2):
            result = self.run_cli("shadow-run", "--source", self.source, "--target", self.target, "--run-dir", run, "--team", "t", "--agent", "a")
            self.assertEqual(result.returncode, 0, result.stderr)
        shadow = (run / "shadow/records.jsonl").read_text().splitlines()
        self.assertEqual(len(shadow), 1)
        self.assertEqual(json.loads(shadow[0])["publication"]["status"], "draft")
        self.assertEqual(self.run_cli("publish", "--run-dir", run, "--target", self.target).returncode, 0)
        self.assertTrue(any(x["id"].startswith("shadow:") for x in map(json.loads, self.target.read_text().splitlines())))
        self.assertEqual(self.run_cli("rollback", "--run-dir", run, "--target", self.target).returncode, 0)
        self.assertEqual(json.loads(self.target.read_text())["id"], "old")

    def test_cancel_and_model_comparison_keep_not_run_boundary(self):
        run = self.root / "run"
        run.mkdir(); (run / "CANCELLED").write_text("")
        result = self.run_cli("shadow-run", "--source", self.source, "--target", self.target, "--run-dir", run)
        self.assertEqual(result.returncode, 2)
        report = self.root / "compare.json"
        result = self.run_cli("compare", "--inputs", self.source, "--out", report)
        self.assertEqual(result.returncode, 0); self.assertEqual(json.loads(report.read_text())["status"], "NOT_RUN")


if __name__ == "__main__": unittest.main()
