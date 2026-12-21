# Quality CLI contract v1

Python stdlib CLI. Frozen suite `suite.json`: `id`, `version`, `scope`, `limitations` and `cases` array. Each case: `id`, `title`, `origin` (historical/synthetic), `critical` boolean, `dimensions` subset of generation/evidence/temporal/retrieval/qa, `stage` (l1/l2/l3/text/retrieval/qa/trace), `input` object, `sources` array, `expectation` object, optional `checks`, `replay`, `blind`. Source: `{id,ref,excerpt,sha256,role,event_time,version,scope,authority,confirmation}`. Unknown values stay unknown. Case `input_sha256` fingerprints canonical input (json.dumps ensure_ascii=False,sort_keys=True,separators=(comma,colon)).

Only `input` is exposed to generator. L1 input: `messages` of `{id,role,content,timestamp}`; L2: `memories` of `{id,content,created_at}`; L3: `scenes` of `{filename,content}`; text: `prompt`. Never include expectations in generation input. `blind` is `{question,context}` without answers. Expectations: `required`, `forbidden`, `source_ids` arrays; retrieval also `required_groups` string[][], `answerable` boolean, `k` default3.

Checks only deterministic structured output: `{type:"json_equals",path:string[],expected:any,dimension}` or `{type:"source_ids",path:string[],allowed:string[],dimension}`. No keyword-based free-text semantic PASS. Replay: `{output:any,judgments:[{dimension,verdict,reason,evidence_refs}],retrieval?:{status:"ok"|"error",hits:[{id,supports:string[]}],error?:string}}`. Historical judgments attributed historical_review, authored synthetic judgments fixture_reference. Replay is never a current production run.

Assessment: `{case_id,dimension,verdict,method,reason,evidence_refs}`. Verdicts PASS/FAIL/NEEDS_REVIEW/UNSCORABLE/NOT_RUN/ERROR. Run `run.json`: `{schema_version:1,run_id,suite_id,suite_hash,created_at,mode:"replay"|"live",scope,limitations,cases,results,assessments,profiles,calibration?}`. Results: `{case_id,status:"ok"|"error"|"not_run",output?,reason?,provenance?}`. Profiles never contain keys. Cases is immutable suite snapshot. All five dimensions show status counts and missing coverage; no total score cancels critical failure. No executed result means NOT_RUN, not FAIL/PASS.

Human records in reviews.jsonl: `{review_id,run_id,suite_hash,case_id,dimension,verdict,reason,reviewer,created_at,previous_hash,record_hash}`. Append-only hash chain under lock. Bind to exact run/suite; original assessments immutable. Cannot turn ERROR/NOT_RUN into executed results or override deterministic FAIL.

Shared public functions:
- suite.load_suite(name_or_path:str)->dict returns validated frozen suite with `_hash` (frozen bytes hash), `_path`.
- scoring.score_case(case:dict,result:dict,replay:bool=False)->list[dict] implements deterministic checks, explicit historical judgments in replay; live ungraded semantic dimensions NEEDS_REVIEW.
- scoring.retrieval_metrics(cases:list,results:list)->dict.
- report.write_report(run_dir:Path,run:dict,reviews:list|None=None)->dict emits HTML,Markdown,summary.json, returns summary with `overall` and `counts`.
- review.review_run(run_dir:Path,pending:bool=True,reviewer:str|None=None)->None interactive. Also load_reviews(run_dir,run) and append_review(run_dir,run,case_id,dimension,verdict,reason,reviewer).

Main owns CLI, profiles, model judge and runtime bridge. Fixture worker owns suite.py/scoring.py, suites/, tests/test_suite_scoring.py. Report worker owns report.py/review.py and tests/test_report_review.py. Do not edit other owners' files.
