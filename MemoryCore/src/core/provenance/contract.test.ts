import { describe, expect, it } from "vitest";
import {
  buildL0Provenance, contentHash, deriveProvenance, encodeMemoryMetadata,
  legacyProvenance, modelGenerationRef, normalizeMemoryMetadata, readProvenance, sourceMessageIds,
  type TrustedMessage,
} from "./contract.js";

const content = "仅这次运行检查，不形成永久规则";
const context = { team_id: "team-a", user_id: "u", agent_id: "a", session_id: "s", task_id: "t" };
const message: TrustedMessage = {
  id: "msg-1", role: "user", content, timestamp: Date.parse("2026-10-27T01:00:00Z"),
  recorded_at: "2026-11-05T01:00:00Z", teamId: "team-a", userId: "u", agentId: "a", sessionId: "s", taskId: "t",
};
const build = (extra: Partial<Parameters<typeof buildL0Provenance>[0]> = {}) => buildL0Provenance({
  content, context, sourceIds: [message.id], messages: [message], ...extra,
});

describe("source identity and attribution", () => {
  it("separates an explicit request, event time, ingestion time and scope", () => {
    const result = build({ proposal: { claim_type: "user_requirement", confirmation_status: "confirmed", permanent_policy: true } });
    expect(result).toMatchObject({ status: "source_linked", claim_type: "user_requirement",
      confirmation_status: "unconfirmed", semantic_status: "not_reviewed", scope: { applicability: null, version: null } });
    expect(result.source_refs[0]).toMatchObject({ role: "user", event_time: "2026-10-27T01:00:00.000Z",
      recorded_at: "2026-11-05T01:00:00.000Z", content_sha256: contentHash(message.content) });
    expect(JSON.stringify(result)).not.toContain(content);
  });

  it.each([undefined, [], [1], [null], [""], ["not-in-input"]])("rejects malformed or invented source IDs: %j", (sourceIds) => {
    expect(() => build({ sourceIds })).toThrow(/Invalid provenance/);
  });

  it("rejects ambiguous duplicate IDs even when one duplicate would be legal", () => {
    expect(() => build({ messages: [message, { ...message, role: "assistant" }] })).toThrow(/ambiguous_source_id/);
  });

  it.each(["teamId", "userId", "agentId", "sessionId", "taskId"] as const)("rejects out-of-scope %s", (key) => {
    expect(() => build({ messages: [{ ...message, [key]: "outside" }] })).toThrow(/source_scope_mismatch/);
  });

  it("rejects a background-only claim but retains explicit context when new evidence exists", () => {
    expect(() => build({ messages: [{ ...message, new_input: false }] })).toThrow(/background_only_sources/);
    const result = build({ sourceIds: ["msg-1", "bg"], messages: [message, { ...message, id: "bg", new_input: false }] });
    expect(result.source_refs.map((ref) => ref.relation)).toEqual(["evidence", "background"]);
  });

  it("keeps an assistant suggestion unconfirmed despite a model claiming human approval", () => {
    const result = build({ messages: [{ ...message, role: "assistant" }],
      proposal: { claim_type: "user_requirement", confirmation_status: "confirmed", evidence_level: "verified" } });
    expect(result).toMatchObject({ claim_type: "assistant_suggestion", confirmation_status: "unconfirmed", semantic_status: "not_reviewed" });
  });

  it("records tool receipts as execution results without approval", () => {
    expect(build({ messages: [{ ...message, role: "tool" }], proposal: { claim_type: "user_requirement" } }))
      .toMatchObject({ claim_type: "execution_result", confirmation_status: "unconfirmed" });
  });

  it("retains mixed attribution instead of assigning every contribution to the user", () => {
    expect(build({ sourceIds: ["msg-1", "assistant"], messages: [message, { ...message, id: "assistant", role: "assistant" }] }).claim_type).toBe("mixed");
  });

  it("does not invent event time from a synthesized cursor or ingestion time", () => {
    expect(build({ messages: [{ ...message, timestamp: Date.now(), event_time: null }] }).source_refs[0].event_time).toBeNull();
    expect(build({ messages: [{ ...message, timestamp: NaN, recorded_at: undefined }] }).source_refs[0])
      .toMatchObject({ event_time: null, recorded_at: null });
  });

  it("allows an unknown scope without copying model-invented project/version fields", () => {
    const result = build({ context: {}, proposal: { scope: { project_id: "invented", version: "new" }, source_refs: [{ id: "secret" }] } });
    expect(result.scope.project_id).toBeNull(); expect(result.scope.version).toBeNull();
    expect(result.source_refs.map((ref) => ref.id)).toEqual(["msg-1"]);
  });
});

describe("serialization and compatibility", () => {
  it("records only the frozen public model configuration identity", () => {
    const snapshot = { configId: "glm-instance", version: 4, provider: "glm", protocol: "openai-chat", modelId: "glm-frozen",
      apiKey: "private-api-key", baseUrl: "http://endpoint?credential=secret" };
    const result = modelGenerationRef(snapshot);
    expect(result).toMatchObject({ model: "glm-frozen", model_config_id: "glm-instance", model_config_version: 4 });
    expect(JSON.stringify(result)).not.toMatch(/private-api-key|endpoint|credential|secret/);
    expect(modelGenerationRef(null)).toEqual({});
  });

  it("rejects mixed tenants even when a caller omitted its context", () => {
    const outside = { ...message, id: "outside", teamId: "other" };
    expect(() => build({ context: {}, sourceIds: ["msg-1", "outside"], messages: [message, outside] })).toThrow(/mixed_source_tenants/);
    expect(() => deriveProvenance({ content, inputs: [build(), build({ context: { ...context, team_id: "other" },
      messages: [outside], sourceIds: ["outside"] })] })).toThrow(/mixed_source_tenants/);
  });
  it("round-trips JSON, strips arbitrary model fields and never surfaces source text or credentials", () => {
    const envelope = build({ generation: { generation_id: "gen", memory_prompt_version: 2, prompt_sha256: contentHash("prompt") } });
    const raw = { ...envelope, api_key: "credential", source_refs: envelope.source_refs.map((ref) => ({ ...ref, content: "private-source-text", auth: "credential" })) };
    const result = readProvenance(JSON.parse(JSON.stringify({ provenance: raw })), content);
    expect(result).toEqual(envelope);
    expect(JSON.stringify(result)).not.toMatch(/credential|private-source-text/);
  });

  it.each([undefined, null, {}, [], "bad", { provenance: { schema_version: 2 } }])("projects old/malformed metadata conservatively: %j", (raw) => {
    const result = normalizeMemoryMetadata(raw, content);
    expect(readProvenance(result).status).toBe("legacy_unknown");
    expect(normalizeMemoryMetadata(result, content)).toEqual(result);
  });

  it("invalidates content binding after an edit without dropping evidence", () => {
    const result = readProvenance({ provenance: build() }, "changed body");
    expect(result.status).toBe("unverified"); expect(result.issues).toContain("content_changed");
    expect(result.source_refs).toHaveLength(1);
    expect(readProvenance({ provenance: result }, "changed body")).toEqual(result);
  });

  it("rejects incomplete or malformed source bindings", () => {
    expect(readProvenance({ provenance: { ...build(), source_refs: [] } }).status).toBe("unverified");
    expect(readProvenance({ provenance: { ...build(), source_refs: [{ id: "x" }] } }).status).toBe("legacy_unknown");
  });

  it("degrades missing hashes and background-only serialized bindings", () => {
    const original = build();
    for (const source_refs of [original.source_refs.map((ref) => ({ ...ref, content_sha256: null })),
      original.source_refs.map((ref) => ({ ...ref, relation: "background" }))]) {
      expect(readProvenance({ provenance: { ...original, source_refs } })).toMatchObject({
        status: "unverified", evidence_level: "unknown", issues: ["incomplete_source_binding"],
      });
    }
  });

  it("does not accept contradictory tenant scope in serialized provenance", () => {
    const original = build();
    const source_refs = original.source_refs.map((ref) => ({ ...ref, scope: { ...ref.scope, team_id: "foreign" } }));
    const projected = readProvenance({ provenance: { ...original, source_refs } });
    expect(projected).toMatchObject({ status: "unverified", evidence_level: "unknown", issues: ["source_scope_mismatch"] });
    expect(readProvenance({ provenance: projected })).toEqual(projected);
  });

  it("stores source IDs additively without rewriting legacy data", () => {
    const old = { activity_start_time: "2020-01-01", custom: "preserve" };
    const encoded = encodeMemoryMetadata(old, ["msg-1", "msg-1"]);
    expect(encoded).toEqual({ ...old, source_message_ids: ["msg-1"] });
    expect(old).toEqual({ activity_start_time: "2020-01-01", custom: "preserve" });
    expect(encodeMemoryMetadata(encoded, ["msg-1"])).toEqual(encoded);
    expect(sourceMessageIds(encoded)).toEqual(["msg-1"]);
    expect(sourceMessageIds({ provenance: build() })).toEqual(["msg-1"]);
  });

  it("carries lineage, unknown scope and explicit supersession across layers without semantic promotion", () => {
    const first = build();
    const second = build({ messages: [{ ...message, id: "msg-2", sessionId: "other" }], sourceIds: ["msg-2"], context: { ...context, session_id: "other" } });
    const result = deriveProvenance({ content: "compressed", inputs: [first, second], supersedes: ["old-l1"], generation: { generation_id: "generation-2" } });
    expect(result.source_refs.map((ref) => ref.id)).toEqual(["msg-1", "msg-2"]);
    expect(result).toMatchObject({ content_sha256: contentHash("compressed"), evidence_level: "derived", confirmation_status: "unconfirmed",
      semantic_status: "not_reviewed", scope: { session_id: null }, supersedes: ["old-l1"], generation: { generation_id: "generation-2" } });
  });

  it("does not hide unknown lineage when old and new material are combined", () => {
    expect(deriveProvenance({ content, inputs: [build(), legacyProvenance()] }))
      .toMatchObject({ status: "unverified", evidence_level: "unknown", issues: ["incomplete_lineage"] });
  });
});
