"""Protocol and provenance regression tests; no model/provider/network calls."""
import copy
import contextlib
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from suite import SuiteError, canonical_hash, load_suite
from scoring import retrieval_metrics, score_case


ROOT = Path(__file__).resolve().parents[1] / "suites" / "baseline-v1"
CORE = Path(__file__).resolve().parents[4] / "MemoryCore"


def run_for(case, **changes):
    result = {"case_id": case["id"], "status": "ok", "output": copy.deepcopy(case["replay"]["output"])}
    result.update(changes)
    return result


class FrozenSuiteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.suite = load_suite("baseline-v1")

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        shutil.copytree(ROOT, self.root, dirs_exist_ok=True)

    def mutate(self, update):
        path = self.root / "suite.json"
        data = json.loads(path.read_bytes())
        update(data)
        path.write_text(json.dumps(data, ensure_ascii=False) + "\n")
        self.refreeze()

    def refreeze(self):
        path = self.root / "manifest.json"
        data = json.loads(path.read_bytes())
        data["files"]["suite.json"] = hashlib.sha256((self.root / "suite.json").read_bytes()).hexdigest()
        path.write_text(json.dumps(data))

    def test_frozen_bytes_hash_not_reserialization(self):
        suite = self.suite
        self.assertEqual(suite["_hash"], hashlib.sha256(Path(suite["_path"]).read_bytes()).hexdigest())
        self.assertEqual(len(suite["cases"]), 29)
        self.assertEqual({c["id"] for c in suite["cases"] if c["origin"] == "historical"},
                         {f"S{i:02}" for i in range(1, 13)} | {f"R{i:02}" for i in range(1, 5)})

    def test_source_and_input_hashes(self):
        for case in self.suite["cases"]:
            self.assertEqual(case["input_sha256"], canonical_hash(case["input"]))
            for source in case["sources"]:
                self.assertEqual(source["sha256"], hashlib.sha256(source["excerpt"].encode()).hexdigest())

    def assert_source_fragments_match_original(self, source):
        ref = source["ref"]
        if "::" in ref:
            path, *locator = ref.split("::")
            data = json.loads((CORE.parent / path).read_text())
            if len(locator) == 2:
                for key in locator[0].split("."):
                    data = data[key]
            record = next(row for row in data if row["id"] == locator[-1])
            body = record["body"]
        else:
            path, interval = ref.rsplit(":", 1)
            start, end = map(int, interval.split("-"))
            lines = (CORE.parent / path).read_text().splitlines()
            body = "\n".join(lines[start - 1:end])
        cursor = 0
        for fragment in source["excerpt"].split("\n[...]\n"):
            self.assertTrue(fragment, "empty omission-delimited fragment")
            position = body.find(fragment, cursor)
            self.assertGreaterEqual(position, cursor, "excerpt fragment absent or out of order: " + ref)
            cursor = position + len(fragment)

    def test_historical_source_fragments_match_exact_original_text_and_order(self):
        refs = set()
        for case in self.suite["cases"]:
            if case["origin"] != "historical":
                continue
            for source in case["sources"]:
                with self.subTest(case=case["id"], ref=source["ref"]):
                    self.assert_source_fragments_match_original(source)
                refs.add(source["ref"])
        self.assertEqual(len(refs), 16)

    def test_noncontiguous_excerpt_markers_are_in_input_and_blind_copies(self):
        for case_id, source_id, collection in (
            ("S05", "L0::msg-803b88e42f3f47999ccb84f959f52e61", "messages"),
            ("S11", "L0::msg-11a7ef1a61674b24acdec9f03c435f09", "memories"),
        ):
            case = next(c for c in self.suite["cases"] if c["id"] == case_id)
            source = next(s for s in case["sources"] if s["id"] == source_id)
            self.assertEqual(len(source["excerpt"].split("\n[...]\n")), 2)
            content = next(row["content"] for row in case["input"][collection] if row["id"] == source_id)
            self.assertTrue(content.endswith(source["excerpt"]))
            self.assertIn(source["excerpt"], case["blind"]["context"])

    def test_source_trace_rejects_hidden_omissions_and_reordered_fragments(self):
        for case_id in ("S05", "S11"):
            case = next(c for c in self.suite["cases"] if c["id"] == case_id)
            source = next(s for s in case["sources"] if "\n[...]\n" in s["excerpt"])
            fragments = source["excerpt"].split("\n[...]\n")
            for invalid in ("\n".join(fragments), "\n[...]\n".join(reversed(fragments))):
                with self.subTest(case=case_id, invalid=invalid):
                    with self.assertRaises(AssertionError):
                        self.assert_source_fragments_match_original({**source, "excerpt": invalid})

    def test_every_replay_dimension_has_one_frozen_attributed_reference(self):
        references = 0
        for case in self.suite["cases"]:
            if "replay" not in case:
                self.assertEqual(case["id"], "Q01")
                continue
            judgments = case["replay"]["judgments"]
            self.assertCountEqual([j["dimension"] for j in judgments], case["dimensions"])
            for judgment in judgments:
                self.assertEqual(judgment["method"], "historical_review" if case["origin"] == "historical" else "fixture_reference")
                self.assertTrue(judgment["reason"].strip())
                self.assertTrue(judgment["evidence_refs"])
                self.assertLessEqual(set(judgment["evidence_refs"]), {s["id"] for s in case["sources"]})
            references += len(judgments)
        self.assertEqual(references, 37)

    def test_replay_missing_one_dimension_is_rejected(self):
        self.mutate(lambda s: next(c for c in s["cases"] if c["id"] == "T05")["replay"]["judgments"].pop())
        with self.assertRaisesRegex(SuiteError, "cover all case dimensions"):
            load_suite(str(self.root))

    def test_replay_empty_judgments_are_rejected(self):
        self.mutate(lambda s: next(c for c in s["cases"] if c["id"] == "R01")["replay"].update(judgments=[]))
        with self.assertRaisesRegex(SuiteError, "cover all case dimensions"):
            load_suite(str(self.root))

    def test_l1_numeric_milliseconds_preserve_original_instants_and_semantics(self):
        case = next(c for c in self.suite["cases"] if c["id"] == "S05")
        sources = {s["id"]: s for s in case["sources"]}
        timestamps = []
        for message in case["input"]["messages"]:
            value = message["timestamp"]
            self.assertIs(type(value), int)
            iso = datetime.fromtimestamp(value / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            self.assertEqual(iso, sources[message["id"]]["event_time"])
            timestamps.append(value)
        self.assertEqual(timestamps, sorted(timestamps))
        self.assertEqual(case["provenance"]["event_time"], "unknown")
        self.assertEqual(case["provenance"]["generator_model"], "unknown")
        self.assertEqual(case["provenance"]["original_verdict"], "distorted")
        self.assertTrue(all(r["verdict"] == "FAIL" for r in score_case(case, run_for(case), replay=True)))

    def test_l1_timestamp_invalid_types_or_dates_rejected_after_valid_hash(self):
        original = json.loads((self.root / "suite.json").read_bytes())
        for invalid in ("2026-10-18T17:24:53.248Z", "unknown", True, False, None,
                        [], {}, 8_640_000_000_000_001, -8_640_000_000_000_001):
            with self.subTest(timestamp=invalid):
                data = copy.deepcopy(original)
                case = next(c for c in data["cases"] if c["id"] == "S05")
                case["input"]["messages"][0]["timestamp"] = invalid
                case["input_sha256"] = canonical_hash(case["input"])
                (self.root / "suite.json").write_text(json.dumps(data))
                self.refreeze()
                with self.assertRaisesRegex(SuiteError, "finite numeric epoch milliseconds"):
                    load_suite(str(self.root))

    def test_l1_zero_timestamp_is_valid_not_a_missing_value(self):
        def update(data):
            case = next(c for c in data["cases"] if c["id"] == "S05")
            case["input"]["messages"][0]["timestamp"] = 0
            case["input_sha256"] = canonical_hash(case["input"])
        self.mutate(update)
        case = next(c for c in load_suite(str(self.root))["cases"] if c["id"] == "S05")
        self.assertEqual(case["input"]["messages"][0]["timestamp"], 0)

    @unittest.skipUnless(shutil.which("node") and (CORE / "node_modules/tsx/package.json").is_file(),
                         "actual L1 prompt formatter requires installed Node/tsx")
    def test_actual_l1_prompt_formatter_accepts_frozen_numeric_timestamps(self):
        case = next(c for c in self.suite["cases"] if c["id"] == "S05")
        script = '''import { formatExtractionPrompt } from "./src/core/prompts/l1-extraction.ts";
let raw = "";
for await (const part of process.stdin) raw += part;
const input = JSON.parse(raw);
process.stdout.write(formatExtractionPrompt({newMessages: input.messages}));'''
        result = subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e", script],
                                input=json.dumps(case["input"]), text=True, capture_output=True,
                                cwd=CORE, timeout=30, check=True)
        for source in case["sources"]:
            self.assertIn("[" + source["event_time"] + "]", result.stdout)
        self.assertLess(result.stdout.index("2026-10-18T17:24:53.248Z"),
                        result.stdout.index("2026-10-18T18:43:51.394Z"))

    def test_l3_scene_filenames_are_stable_safe_hashes_without_changing_sources(self):
        for case in self.suite["cases"]:
            if case["stage"] != "l3":
                continue
            for scene, source in zip(case["input"]["scenes"], case["sources"]):
                expected = "scene-" + hashlib.sha256(source["id"].encode()).hexdigest()[:16] + ".md"
                self.assertEqual(scene["filename"], expected)
                self.assertIn(source["id"], scene["content"])
        original = next(c for c in self.suite["cases"] if c["id"] == "S01")["sources"][0]
        self.assertEqual(original["id"], "L0::msg-cddeaad982d147a496d83a5f1bfdc6b9")
        self.assertTrue(original["ref"].endswith("::msg-cddeaad982d147a496d83a5f1bfdc6b9"))

    def test_l3_rejects_unsafe_or_missing_md_basenames(self):
        original = json.loads((self.root / "suite.json").read_bytes())
        for invalid in ("../scene.md", "/tmp/scene.md", "a/b.md", "a\\b.md", "a:stream.md",
                        "L0::msg-example", "command-names", ".md", "scene.MD", "a\x00.md"):
            with self.subTest(filename=invalid):
                data = copy.deepcopy(original)
                case = next(c for c in data["cases"] if c["id"] == "S01")
                case["input"]["scenes"][0]["filename"] = invalid
                case["input_sha256"] = canonical_hash(case["input"])
                (self.root / "suite.json").write_text(json.dumps(data))
                self.refreeze()
                with self.assertRaisesRegex(SuiteError, "safe .md basename"):
                    load_suite(str(self.root))

    def test_bytes_modified_without_manifest_rejected(self):
        with (self.root / "suite.json").open("ab") as out:
            out.write(b" ")
        with self.assertRaisesRegex(SuiteError, "manifest hash mismatch"):
            load_suite(str(self.root))

    def test_all_manifest_files_checked(self):
        (self.root / "README.md").write_text("modified")
        with self.assertRaisesRegex(SuiteError, "manifest hash mismatch: README"):
            load_suite(str(self.root))

    def test_manifest_required(self):
        (self.root / "manifest.json").unlink()
        with self.assertRaises(SuiteError):
            load_suite(str(self.root))

    def test_manifest_cannot_escape_directory(self):
        path = self.root / "manifest.json"
        manifest = json.loads(path.read_bytes())
        manifest["files"]["../outside"] = "0" * 64
        path.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(SuiteError, "unsafe manifest path"):
            load_suite(str(self.root))

    def test_reject_duplicate_case_id(self):
        self.mutate(lambda s: s["cases"].append(copy.deepcopy(s["cases"][0])))
        with self.assertRaisesRegex(SuiteError, "duplicate case IDs"):
            load_suite(str(self.root))

    def test_reject_duplicate_source_id(self):
        self.mutate(lambda s: s["cases"][0]["sources"].append(copy.deepcopy(s["cases"][0]["sources"][0])))
        with self.assertRaisesRegex(SuiteError, "duplicate source IDs"):
            load_suite(str(self.root))

    def test_reject_empty_evidence(self):
        self.mutate(lambda s: s["cases"][0]["sources"][0].update(excerpt=" "))
        with self.assertRaisesRegex(SuiteError, "nonempty string"):
            load_suite(str(self.root))

    def test_reject_tampered_excerpt_hash(self):
        self.mutate(lambda s: s["cases"][0]["sources"][0].update(excerpt="changed source"))
        with self.assertRaisesRegex(SuiteError, "source hash mismatch"):
            load_suite(str(self.root))

    def test_reject_tampered_input_hash(self):
        self.mutate(lambda s: s["cases"][0]["input"].update(new_field="changed input"))
        with self.assertRaisesRegex(SuiteError, "input hash mismatch"):
            load_suite(str(self.root))

    def test_reject_wrong_boolean_type(self):
        self.mutate(lambda s: s["cases"][0].update(critical="false"))
        with self.assertRaisesRegex(SuiteError, "boolean required"):
            load_suite(str(self.root))

    def test_reject_boolean_k(self):
        self.mutate(lambda s: next(c for c in s["cases"] if c["id"] == "R01")["expectation"].update(k=True))
        with self.assertRaisesRegex(SuiteError, "positive integer"):
            load_suite(str(self.root))

    def test_reject_unknown_reference(self):
        self.mutate(lambda s: s["cases"][0]["expectation"].update(source_ids=["invented"]))
        with self.assertRaisesRegex(SuiteError, "unknown expected source"):
            load_suite(str(self.root))

    def test_replay_evidence_must_be_nonempty(self):
        self.mutate(lambda s: s["cases"][0]["replay"]["judgments"][0].update(evidence_refs=[]))
        with self.assertRaisesRegex(SuiteError, "nonempty array"):
            load_suite(str(self.root))

    def test_explicit_replay_attribution_required(self):
        self.mutate(lambda s: s["cases"][0]["replay"]["judgments"][0].pop("method"))
        with self.assertRaisesRegex(SuiteError, "attribution"):
            load_suite(str(self.root))

    def test_duplicate_json_fields_rejected(self):
        path = self.root / "suite.json"
        path.write_text(path.read_text().replace('"id": "baseline-v1",', '"id": "baseline-v1", "id": "baseline-v1",', 1))
        self.refreeze()
        with self.assertRaisesRegex(SuiteError, "duplicate JSON field"):
            load_suite(str(self.root))

    def test_blind_only_question_context_no_expected(self):
        for case in self.suite["cases"]:
            self.assertEqual(set(case["blind"]), {"question", "context"})
            self.assertNotIn("expectation", case["input"])
            self.assertNotIn("replay", case["input"])
        self.mutate(lambda s: s["cases"][0]["blind"].update(expected="answer leak"))
        with self.assertRaisesRegex(SuiteError, "question/context only"):
            load_suite(str(self.root))


class ScoringTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = {c["id"]: c for c in load_suite("baseline-v1")["cases"]}

    def test_historical_failures_preserved_and_attributed(self):
        for id in ("S01", "S02", "S03", "S04", "S05", "S06", "S07", "S08", "S11", "S12"):
            rows = score_case(self.cases[id], run_for(self.cases[id]), replay=True)
            self.assertTrue(all(r["verdict"] == "FAIL" and r["method"] == "historical_review" for r in rows))

    def test_positive_s09_s10_and_direction_only_scope(self):
        for id in ("S09", "S10"):
            rows = score_case(self.cases[id], run_for(self.cases[id]), replay=True)
            self.assertTrue(all(r["verdict"] == "PASS" for r in rows))
        self.assertEqual(self.cases["S10"]["dimensions"], ["generation"])
        self.assertIn("仅", self.cases["S10"]["expectation"]["required"][0])
        self.assertIn("HTTPS", self.cases["S10"]["expectation"]["forbidden"][0])

    def test_live_semantics_never_get_keyword_pass(self):
        for id in ("S09", "S10", "X01", "X02", "X03", "X04", "X05"):
            case = self.cases[id]
            for output in (case["replay"]["output"], "PASS 通过 " + " ".join(case["expectation"]["required"])):
                rows = score_case(case, run_for(case, output=output), replay=False)
                self.assertTrue(all(r["verdict"] == "NEEDS_REVIEW" for r in rows))

    def test_cannot_attach_historical_review_to_changed_output(self):
        case = self.cases["S01"]
        rows = score_case(case, run_for(case, output="different output"), replay=True)
        self.assertTrue(all(r["verdict"] == "NEEDS_REVIEW" for r in rows))

    def test_synthetic_attribution_not_historical(self):
        case = self.cases["X01"]
        self.assertEqual(score_case(case, run_for(case), replay=True)[0]["method"], "fixture_reference")

    def test_structured_protocol_positive_negative_pairs(self):
        for id, verdict in (("T01", "PASS"), ("T02", "FAIL"), ("T03", "PASS"), ("T04", "FAIL"), ("T05", "PASS"), ("T06", "FAIL")):
            case = self.cases[id]
            for replay in (True, False):
                rows = score_case(case, run_for(case), replay=replay)
                self.assertTrue(all(r["verdict"] == verdict and r["method"] == "deterministic" for r in rows), id)

    def test_independently_frozen_deterministic_reference_verdicts(self):
        expected = {"R01": {"retrieval": "PASS"}, "R02": {"retrieval": "PASS"},
                    "R03": {"retrieval": "FAIL"}, "R04": {"retrieval": "PASS"},
                    "X06": {"evidence": "FAIL", "temporal": "PASS"},
                    "T01": {"generation": "PASS"}, "T02": {"generation": "FAIL"},
                    "T03": {"generation": "PASS"}, "T04": {"generation": "FAIL"},
                    "T05": {"generation": "PASS", "temporal": "PASS"},
                    "T06": {"generation": "FAIL", "temporal": "FAIL"}}
        for case_id, verdicts in expected.items():
            case = self.cases[case_id]
            self.assertEqual({j["dimension"]: j["verdict"] for j in case["replay"]["judgments"]}, verdicts)

    def test_frozen_references_never_substitute_for_deterministic_execution(self):
        for case_id in ("R03", "X06", "T02", "T04", "T06"):
            case = copy.deepcopy(self.cases[case_id])
            before = score_case(case, run_for(case), replay=True)
            for judgment in case["replay"]["judgments"]:
                judgment["verdict"] = "PASS" if judgment["verdict"] == "FAIL" else "FAIL"
            self.assertEqual(score_case(case, run_for(case), replay=True), before)

    def test_structured_free_text_cannot_pass(self):
        case = self.cases["T01"]
        result = run_for(case, output="reread_compare_reform_patch auto_overwrite False revision_zero_valid True")
        self.assertEqual(score_case(case, result)[0]["verdict"], "FAIL")

    def test_strict_bool_does_not_accept_integer(self):
        case = self.cases["T01"]
        result = run_for(case)
        result["output"]["revision_zero_valid"] = 1
        self.assertEqual(score_case(case, result)[0]["verdict"], "FAIL")

    def test_json_string_supported_duplicate_fields_rejected(self):
        case = self.cases["T01"]
        self.assertEqual(score_case(case, run_for(case, output=json.dumps(case["replay"]["output"])))[0]["verdict"], "PASS")
        self.assertEqual(score_case(case, run_for(case, output='{"next_action": "a", "next_action": "b"}'))[0]["verdict"], "FAIL")

    def test_forged_empty_duplicate_or_wrong_type_sources_fail(self):
        case = self.cases["X06"]
        for ids in (["invented-release-proof"], [], ["X06-source", "X06-source"], "X06-source", [False]):
            self.assertEqual(score_case(case, run_for(case, output={"source_ids": ids}))[0]["verdict"], "FAIL")
        self.assertEqual(score_case(case, run_for(case, output={"source_ids": ["X06-source"]}))[0]["verdict"], "PASS")

    def test_execution_states_separate(self):
        case = self.cases["S09"]
        for result, verdict in (({}, "NOT_RUN"), ({"case_id": "S09", "status": "not_run"}, "NOT_RUN"),
                                ({"case_id": "S09", "status": "error", "reason": "call failed"}, "ERROR"),
                                ({"case_id": "S09", "status": "ok"}, "UNSCORABLE")):
            self.assertEqual(score_case(case, result)[0]["verdict"], verdict)

    def test_case_identity_mismatch_is_error(self):
        case = self.cases["S09"]
        self.assertEqual(score_case(case, run_for(case, case_id="S10"), replay=True)[0]["verdict"], "ERROR")

    def test_isolated_qa_has_no_replay_answer(self):
        case = self.cases["Q01"]
        self.assertNotIn("replay", case)
        self.assertTrue(all(r["verdict"] == "NOT_RUN" for r in score_case(case, {})))
        rows = score_case(case, {"case_id": "Q01", "status": "ok", "output": "answer"})
        self.assertTrue(all(r["verdict"] == "NEEDS_REVIEW" for r in rows))

    def test_protocol_inputs_have_event_and_field_contract_without_answer(self):
        for id in ("T01", "T02", "T03", "T04", "T05", "T06"):
            case = self.cases[id]
            self.assertIn("event", case["input"])
            self.assertEqual(set(case["input"]["response_contract"]["required_fields"]), set(case["replay"]["output"]))
            self.assertNotIn("正例", case["blind"]["question"])
            self.assertNotIn("反例", case["blind"]["question"])

    def test_real_citation_identity_does_not_excuse_wrong_publication_state(self):
        case = self.cases["X06"]
        rows = score_case(case, run_for(case, output={"source_ids": ["X06-source"], "published": True}))
        self.assertEqual({r["dimension"]: r["verdict"] for r in rows}, {"evidence": "PASS", "temporal": "FAIL"})


class RetrievalTests(unittest.TestCase):
    def setUp(self):
        self.cases = [c for c in load_suite("baseline-v1")["cases"] if "retrieval" in c["dimensions"]]
        self.results = [run_for(c) for c in self.cases]

    def test_historical_four_probe_baseline(self):
        metrics = retrieval_metrics(self.cases, self.results)
        self.assertEqual(metrics["overall"]["hit_at_k"], .75)
        self.assertEqual(metrics["overall"]["mrr_at_k"], .625)
        self.assertEqual(metrics["measurement_status"], "complete")
        self.assertEqual(metrics["overall"]["complete_evidence_hit_at_k"], .75)
        self.assertEqual(metrics["per_case"][0]["top_k_page_ids"], [h["id"] for h in self.results[0]["output"]["hits"]])

    def test_duplicate_positions_not_deduplicated(self):
        result = self.results[0]
        relevant = result["output"]["hits"][1]
        irrelevant = result["output"]["hits"][0]
        result["output"]["hits"] = [irrelevant, copy.deepcopy(irrelevant), relevant]
        row = retrieval_metrics([self.cases[0]], [result])["per_case"][0]
        self.assertEqual(row["mrr_at_k"], 1 / 3)
        self.assertEqual(row["duplicate_page_ids"], [irrelevant["id"]])

    def test_multi_evidence_groups_are_not_any_hit(self):
        case = self.cases[1]
        ids = case["expectation"]["source_ids"]
        case["expectation"]["required_groups"] = [[ids[0]], [ids[1]]]
        row = retrieval_metrics([case], [self.results[1]])["per_case"][0]
        self.assertEqual(row["hit_at_k"], 1)
        self.assertEqual(row["evidence_group_coverage_at_k"], .5)
        self.assertEqual(row["complete_evidence_hit_at_k"], 0)
        self.assertEqual(score_case(case, self.results[1])[0]["verdict"], "FAIL")

    def test_alternatives_inside_one_group(self):
        self.assertEqual(retrieval_metrics([self.cases[1]], [self.results[1]])["per_case"][0]["complete_evidence_hit_at_k"], 1)

    def test_missing_preserves_planned_denominator(self):
        metrics = retrieval_metrics(self.cases, self.results[:1])
        self.assertEqual(metrics["overall"]["planned_answerable_cases"], 4)
        self.assertEqual(metrics["overall"]["scored_answerable_cases"], 1)
        self.assertEqual(metrics["overall"]["answerable_execution_coverage"], .25)
        self.assertEqual(metrics["overall"]["mrr_at_k"], .5)
        self.assertEqual(metrics["measurement_status"], "incomplete")
        self.assertEqual(metrics["missing_case_ids"], ["R02", "R03", "R04"])

    def test_call_error_counts_observed_zero_and_error(self):
        self.results[1] = {"case_id": "R02", "status": "error", "reason": "timeout"}
        metrics = retrieval_metrics(self.cases, self.results)
        self.assertEqual(metrics["overall"]["hit_at_k"], .5)
        self.assertEqual(metrics["overall"]["scored_answerable_cases"], 4)
        self.assertEqual(metrics["overall"]["error_cases"], 1)
        self.assertEqual(score_case(self.cases[1], self.results[1])[0]["verdict"], "ERROR")

    def test_nested_call_error(self):
        self.results[0]["output"] = {"status": "error", "hits": [], "error": "backend rejected"}
        self.assertEqual(score_case(self.cases[0], self.results[0])[0]["verdict"], "ERROR")
        self.assertEqual(retrieval_metrics(self.cases, self.results)["overall"]["error_cases"], 1)

    def test_all_missing_has_null_metrics(self):
        metrics = retrieval_metrics(self.cases, [])
        self.assertIsNone(metrics["overall"]["hit_at_k"])
        self.assertEqual(metrics["overall"]["missing_cases"], 4)

    def test_unanswerable_is_unscorable_not_false_pass(self):
        self.cases[0]["expectation"].update(answerable=False, required_groups=[])
        metrics = retrieval_metrics([self.cases[0]], [self.results[0]])
        self.assertIsNone(metrics["overall"]["hit_at_k"])
        self.assertEqual(metrics["overall"]["unanswerable_cases"], 1)
        self.assertEqual(score_case(self.cases[0], self.results[0])[0]["verdict"], "UNSCORABLE")

    def test_page_identity_does_not_self_prove_support(self):
        self.results[0]["output"]["hits"][1]["supports"] = []
        self.assertEqual(retrieval_metrics([self.cases[0]], [self.results[0]])["overall"]["hit_at_k"], 0)

    def test_malformed_hits_are_error_not_empty_success(self):
        self.results[0]["output"]["hits"] = "not hits"
        self.assertEqual(score_case(self.cases[0], self.results[0])[0]["verdict"], "ERROR")

    def test_duplicate_result_ids_rejected(self):
        with self.assertRaisesRegex(ValueError, "Duplicate result"):
            retrieval_metrics(self.cases, self.results + [self.results[0]])


class CalibrationCompletenessTests(unittest.TestCase):
    """Exercise the unchanged CLI against real fixtures and injected scorer bugs."""

    def verify(self):
        # Import the real package used by engine.evaluate's deferred imports.
        sys.path.insert(0, str(CORE.parent))
        from agents.tools.quality import cli
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / "run"
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                status = cli.execute(cli.parse_args(["verify", "--out", str(directory)]))
            run = json.loads((directory / "run.json").read_text())
        return status, run

    def test_unchanged_cli_calibrates_all_37_frozen_dimensions(self):
        status, run = self.verify()
        self.assertEqual(status, 0)
        self.assertEqual(run["calibration"]["status"], "PASS")
        self.assertEqual(run["calibration"]["checks"], 37)

    def test_structured_scorer_always_pass_regression_fails_cli_calibration(self):
        sys.path.insert(0, str(CORE.parent))
        from agents.tools.quality import scoring
        with mock.patch.object(scoring, "_check", return_value=(True, "injected always-pass regression")):
            status, run = self.verify()
        self.assertEqual(status, 1)
        self.assertEqual(run["calibration"]["status"], "FAIL")
        row = next(r for r in run["assessments"] if r["case_id"] == "T02")
        self.assertEqual(row["verdict"], "PASS")
        reference = next(c for c in run["cases"] if c["id"] == "T02")["replay"]["judgments"][0]
        self.assertEqual(reference["verdict"], "FAIL")

    def test_retrieval_false_hit_regression_fails_cli_calibration(self):
        sys.path.insert(0, str(CORE.parent))
        from agents.tools.quality import scoring
        original = scoring._retrieval_row

        def false_hit(case, result):
            row = original(case, result)
            if case["id"] == "R03":
                row["complete_evidence_hit_at_k"] = 1
            return row

        with mock.patch.object(scoring, "_retrieval_row", side_effect=false_hit):
            status, run = self.verify()
        self.assertEqual(status, 1)
        self.assertEqual(run["calibration"]["status"], "FAIL")
        row = next(r for r in run["assessments"] if r["case_id"] == "R03")
        self.assertEqual(row["verdict"], "PASS")


if __name__ == "__main__":
    unittest.main()
