# L1 deduplication and safe replacement

This module implements the L1 slice of the provenance contract in
`memory-provenance.md`. Decisions remain historical evidence, never execution
authority or human approval.

## Deterministic decisions

Conflict prompts receive the allowlisted provenance descriptor: actual source
IDs/roles, event and collection times, scope and confirmation. Candidate search
is followed by a complete scoped read for revision tokens. Model output cannot
choose another input's candidates, invent targets, consume the same target twice
in a batch, or provide its own revision token.

The runtime rechecks the actual predecessors immediately before committing.
Only a literal duplicate with compatible evidence can merge automatically;
new legal source references are retained as a set. An exact evidence retry can
skip. Business metadata must also match, including document versions, conditions
and episodic activity ranges. Unknown project/version/applicability prevents
destructive consolidation; only a strict same-evidence retry can skip. Conflicting
event times, roles or content hashes under one immutable source ID also coexist.
Changed text requires a strictly later event and an explicit existing
supersession relationship. Similarity, model wording, storage timestamps and
priority do not prove a new truth. Unknown/overlapping times, lifecycle-stage
changes, mismatched scope/authority and conditional or negative rewrites are
retained as separate unresolved claims. The stored body remains the incoming
body; model-generated paraphrases do not replace it. Event trails are derived
from validated source references, and priority cannot rise through merging.

Default conflict recall and replacement remain session/task scoped. Internal
callers can pass `sharedSessions` to `writeMemory` with an explicit session/key
inventory, while team/user/agent/task still match. This is an internal contract,
not a public cross-session permission flag. The writer verifies every target and
every historical source session against that inventory and preserves each
source's original scope. A third session cannot inherit an earlier aggregate
unless its full source inventory is authorized.

## Commit and recovery

An input identity hashes scope, body, classification and source identity. The
stored record ID is deterministic and independent of model-proposed record IDs,
generation IDs or collection time. Replays retain their original generation
attribution. Runtime metadata is reserved; model metadata cannot supply a commit
receipt or unresolved-conflict decision.

Before any L1 writes, extraction persists the parsed candidate plan under
`.metadata/l1-extraction-plans/v1/<input-hash>.json`. The hash covers the exact
trusted input slice, scope, prompt/model/config identity and limits, using
allowlisted configuration fields. A partial-write retry reuses those candidates
and their original generation attribution even if another model call would
paraphrase them differently. The plan never caches a destructive dedup decision;
targets and current sharing authorization are checked again on each attempt.
Prepared commit journals also recheck today's sharing inventory before resuming;
a previously granted inventory cannot authorize a later revoked replacement.
Malformed or half-written plans fail visibly and require reconciliation.
Local plans have a separate exclusive lock namespace. Remote multi-worker callers
must hold the pipeline lease over generation, plan persistence and L1 writes;
StorageAdapter does not provide a distributed conditional-create contract.

The commit sequence is:

1. Write `.metadata/l1-commits/<scope-hash>/<operation-id>.json` with the prepared
   new record, full predecessor snapshots and expected revision tokens.
2. Append the candidate to `records/YYYY-MM-DD.jsonl`. A failed archive append
   prevents the replacement transaction.
3. Commit the new record and all old-record removals in one backend transaction,
   comparing the complete persisted predecessors rather than version alone.
4. Write the separate `<operation-id>.committed.json` receipt. The prepared
   archive is retained, including when receipt writing fails.

JSONL reads expose only entries with a valid completed receipt and matching
record token. They project all replacement chains before filtering by session,
so a record moved to another authorized session does not revive in the old one.
After a backend CAS acknowledges a successor, its exact predecessor snapshots
can prove a missing ancestor receipt; the writer validates the complete token
chain and completes ancestors first. It never promotes a different prepared
revision. Read or receipt failures remain visible to the caller.
The readers deduplicate replayed archive lines and suppress only the
authorized committed predecessors. Legacy rows remain readable. Old versions
remain in append-only archives and the prepared predecessor snapshots.

A database commit with an unknown result or a failed receipt is incomplete,
not success. Retrying reconciles the same operation with the stored result.
`L1ExtractionResult.writeFailures` identifies incomplete operations;
`success=false`, failed generation status and the actual L1 runner's retained
checkpoint prevent a successful cursor advance over failed writes. Committed
earlier items are replayed idempotently when a slice retries.

Mutation reads use strict failure propagation for archives and backend queries.
The default tolerant query behavior remains available for read-only consumers.

## Backend boundaries

- SQLite uses `BEGIN IMMEDIATE` for metadata, FTS, vectors and all deletes. Any
  failure rolls back the entire replacement. Cross-process CAS is tested on a
  real local database.
- MongoDB uses a pooled client session with snapshot reads and majority write
  concern. Transaction failure has no destructive fallback. Adapter contracts
  are tested locally; live Mongo verification is separate.
- TCVDB currently has no multi-record transaction in this interface. New
  deterministic records can be written, but a requested destructive replacement
  fails with `atomic_replacement_unsupported`, retaining the old facts and the
  checkpoint. It does not claim CAS or a complete replacement.
- File-only local mode serializes writers with an exclusive local lock and
  rechecks predecessors. An abandoned lock returns `local_commit_lock_busy`;
  it is never broken merely because time elapsed. Recovery requires checking
  its recorded PID and completing operator reconciliation before removing it.
  File-only remote backends fail closed without an atomic coordinator. Mixed
  file-only/database writers must not share an archive as competing authorities.

Actual provider semantic evaluation, real host-agent end-to-end runs, live
Mongo/TCVDB/COS and production deployment remain separate verification scopes.
The task evidence directory is `outputs/memhub-l1-merge/20261105-local/`; the
directory names the local run's starting date, including checks after midnight
on 2026-11-06.
