# Memory provenance contract v1

`MemoryCore/src/core/provenance/contract.ts` defines the shared wire contract.
It describes historical claims and input lineage. It grants no execution,
publication or permission authority.

## Meaning and ownership

Runtime code owns `metadata.provenance`, `source_message_ids`, confirmation and
generation references. Model output may propose a claim type and IDs from the
actual input; it may not supply a trusted envelope. Public extraction/tool
schemas do not accept an internal evidence object.

| Field | Contract |
| --- | --- |
| `schema_version` | `1` |
| `status` | `source_linked`, `unverified`, `legacy_unknown` |
| `source_refs` | Layer, stable ID, actual role, source SHA-256, event/collection times, scope and evidence/background relation; no source prose |
| `content_sha256` | SHA-256 of the generated document body or L1/Skill content |
| `scope` | Team, user, agent, session, task, project, version and applicability; unknown values are `null` |
| `claim_type` | User requirement, observed fact, execution result, assistant suggestion, unverified judgment, mixed or unknown |
| `confirmation_status` | `unconfirmed` or `legacy_unknown`; generation never creates human approval |
| `evidence_level` | `source_linked`, `derived`, `unknown` |
| `semantic_status` | `not_reviewed`; no entailment or semantic accuracy claim |
| `supersedes` | Explicit predecessor IDs, not automatic temporal truth resolution |
| `generation` | Generation/log IDs and key, prompt ID/version/source/hash, public model/config identity/version/fingerprint; unknown fields are `null` |
| `issues` | Stable failure/degradation reasons |

`source_linked` means the runtime bound the candidate to allowed input. It does
not prove that every generated sentence follows from that input. Upper layers
carry a conservative union of possible input lineage, not sentence-level
citations. User statements can still need verification. Assistant text stays a
suggestion, tool output stays an execution receipt, and mixed roles stay mixed.
A single request, tool success or model claim never becomes human confirmation
or a permanent team policy.

## L0 and L1

Capture assigns an internal L0 ID before writing JSONL and the store, so both
paths use one identity even when a host reuses local message IDs. Explicit
scope separates capture cursors. Event time is distinct from collection time:
missing or explicitly null event time remains null. A synthetic timestamp used
as a processing cursor is never promoted to event time. Store timestamp `0`
represents an unknown event. Older API response `timestamp` remains the
historical collection-time compatibility field; `event_time` is authoritative
for event semantics and takes precedence on reimport.

L1 validates every cited ID against the exact authorized new/background input
slice. Missing, malformed, ambiguous, nonexistent, cross-scope IDs and
background-only outputs are rejected and counted with reasons. Tenant context
comes from the trusted input, never model-proposed scope. At least one new
input must be cited. Allowed background references are explicitly marked.

Update/merge retains the union of valid current and predecessor lineage. An
unknown predecessor cannot be hidden by adding a new valid reference. Target
selection and deletion stay within the current tenant/session/task boundary.
This is a provenance boundary; safe temporal merge and contradiction decisions
remain the separate merge task.

L1 uses the existing backend `metadata_json` to preserve both provenance and
`source_message_ids`. No destructive schema migration or historical rewrite is
needed. Compatibility reads project old rows to `legacy_unknown`, strip
unsupported provenance properties, and are idempotent. Changing the body
invalidates the old binding while retaining its traceability. Malformed,
missing-hash, background-only and contradictory-tenant bindings cannot retain
`source_linked` status.

## L2/L3 profiles

Existing profile ownership is team+agent; aggregation can span users, tasks and
sessions within that profile. L0/L1 retain their narrower scope in each source
reference. The profile sidecar key includes the profile isolation scope, layer
and filename. Runtime reads never authenticate an envelope found only in
model-authored Markdown. Embedded envelopes are transport hints and are
replaced by runtime metadata when generation succeeds.

Local/COS-compatible storage and CompositeStorageBackend persist evidence in
`.metadata/provenance/<scope-hash>/<layer>/<filename-hash>.json`. Pure rowfs
cannot persist this sidecar: writes are skipped and evidence is explicitly
`unverified/sidecar_unavailable`; later runtime reads remain unknown. This is a
conservative supported fallback, not a claim of rowfs source authentication.
Model tools must not read or write runtime sidecars. Finalization binds the
completed generation identity before profile sync, preserving the actual
system-prompt hash; log partitions use finish time, including runs spanning an
hour boundary.

## Skill and Wiki

Skill create/update/patch carries the same envelope in version metadata and
binds SKILL.md content. The current archive does not authenticate caller-supplied
L0 IDs. Without a trusted internal resolver, archive extraction stays
unverified and unknown fields stay null. The contract is ready for resolved
internal evidence; it does not claim the archive resolver is implemented.
Skill executable resource bytes are not covered by the prose hash. See
`MemoryCore/src/core/skill/provenance.md` for the exact boundary.

Wiki uses a service-local wire adapter with compatibility tests against the
shared contract. Formal document sources must belong to the current Wiki's
`raw/sources` inventory. Traversal and symlink escape are rejected. One source
snapshot supplies both the model input and its hash; commit checks for later
source changes. Runtime sidecars own the final envelope, and frontmatter
`sources` is rebuilt from validated document references. Model-generated
citations, confirmation and metadata cannot authenticate a page. Existing pages
without runtime evidence read as unknown; edits invalidate their body binding.
Wiki reads also recheck source existence, inventory membership and content
hash. Deletion or a changed current source degrades the page to unverified and
retains the original refs as historical clues. When a page is merged, the
unrecorded merge prompt ID/version/hash is explicitly unknown; the extraction
prompt is never reported as the final merge prompt. Wiki source event/collection
time and organizational scope stay unknown when not provided by a trusted
source registry.

## Public reads and configuration

L1 query/search and L2/L3 read expose the allowlisted envelope through existing
authentication and scope filters. L0 query/search expose event and collection
times with source ownership. Arbitrary business metadata and source prose are
not copied into the envelope. Existing body visibility remains governed by the
request's authorization. Public model identity is explicitly selected from the
job's frozen snapshot; credentials and provider URLs are never serialized into
provenance or used in its configuration fingerprint.

Generation provenance, injection review and semantic review are separate
contracts. Adding lineage does not bypass `docs/agents/memory-injection.md`.
Candidate publication, retrieval filtering, semantic model evaluation and
historical shadow rebuild remain their existing tasks.

## Verification scope

L2/L3 require `LLMRunner.supportsToolOverrides === true`: the runner must expose
exactly the caller-provided tool map with no ambient file, process or host
tools. StandaloneLLMRunner declares this capability and MetricTrackingRunner
passes it through. Current OpenClaw/CleanContext runners do not implement it;
their L2/L3 generation fails closed before invoking the host, with
`LLM_TOOL_OVERRIDE_UNSUPPORTED`, and never falls back to an ambient runner.
L1 text extraction is unaffected. Supporting another host requires an enforced
tool override implementation before declaring the capability.

Generation tools operate on job-local input snapshots and stage outputs in
memory. L3 can write only `persona.md`; L2 can write flat Markdown scene names.
Neither tool set receives a StorageAdapter, real workspace path or runtime
provenance sidecar. Runtime commits outputs only after the runner succeeds;
failed jobs and late tool calls cannot modify the stored profile.

Use the task evidence under `outputs/memhub-provenance/20261105-local/`.
SQLite exercises actual local persistence and reopen; Mongo mapping and TCVDB
wire adapters are tested without claiming live database verification. Model
snapshot integration uses isolated local HTTP fixtures. Deterministic contract
checks do not certify the fidelity of real provider output. Real provider,
host-agent and production integration are reported separately as NOT_RUN
unless executed with explicit evidence.
