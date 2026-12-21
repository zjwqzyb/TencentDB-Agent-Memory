# Skill evidence boundary

Skill versions carry the shared v1 envelope in `metadata_json.provenance`.
Public `metadata.provenance` is ignored by both the HTTP create handler and
SkillCore. Ordinary custom metadata survives. Only the internal Symbol-keyed
runtime metadata channel can write generation evidence; JSON and model tools
cannot supply that Symbol. Internal tool evidence must match the calling
user/team/agent before any write. Read projections allowlist the envelope and
check its SKILL.md content hash.
The extraction tool schema never accepts evidence or confirmation from the LLM.
Code derives metadata for create/update/patch, keeps prior version lineage and
binds the resulting SKILL.md content hash. Manual edits invalidate the previous
binding. `source_linked` establishes linkage only, never semantic review,
publication or execution permission.

The existing conversation archive stores caller-supplied role/content and may
carry caller-supplied IDs/times. Reading that archive authenticates the archive
location, not a claimed L0 message ID or the speaker's identity. This version
preserves those fields in the transcript but never turns them into verified L0
references or invents IDs from positions/hashes. Current background archive
extraction therefore produces legacy/unknown evidence unless a trusted internal
caller supplies previously resolved envelopes. `ExtractInput.evidence` is an
internal seam, absent from public extraction and LLM tool schemas. A future
archive-to-L0 resolver must verify IDs, content hashes and tenant authorization
against the authorized persisted L0 slice before supplying it.

The Skill pipeline has its existing job-scoped model runner, but no L1/L2/L3
generation-log API entry. Prompt hashes are recorded for the actual review
system prompt; model/config/log identity remains unknown unless supplied by the
internal job coordinator. Resource manifests retain existing versioning; the
provenance content hash currently binds SKILL.md, not executable resources.
