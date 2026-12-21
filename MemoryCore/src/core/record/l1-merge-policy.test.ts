import { describe, expect, it } from "vitest";
import { assessL1Merge } from "./l1-merge-policy.js";
import { buildL0Provenance, deriveProvenance, readProvenance, type EvidenceScope } from "../provenance/contract.js";
import type { DedupDecision, ExtractedMemory, MemoryRecord } from "./l1-writer.js";

const scope = { team_id: "team", user_id: "user", agent_id: "agent", session_id: "session", task_id: "task",
  project_id: "project", version: "v1", applicability: "sandbox" };
function memory(content = "The service limit is ten.", id = "new", event: string | null = "2026-11-04T01:00:00Z",
  overrides: Partial<EvidenceScope> = {}, role = "user"): ExtractedMemory {
  const context = { ...scope, ...overrides };
  const provenance = buildL0Provenance({ content, sourceIds: [id], messages: [{ id, content, role, event_time: event,
    recorded_at: "2026-11-05T01:00:00Z", teamId: context.team_id ?? undefined, userId: context.user_id ?? undefined,
    agentId: context.agent_id ?? undefined, sessionId: context.session_id ?? undefined, taskId: context.task_id ?? undefined
  }], context, proposal: { claim_type: "observed_fact" } });
  return { content, type: "work_fact", priority: 70, scene_name: "limits", source_message_ids: [id], metadata: { provenance } };
}
function target(input = memory(undefined, "old", "2026-11-03T01:00:00Z")): MemoryRecord {
  const p = input.metadata.provenance as ReturnType<typeof buildL0Provenance>;
  return { ...input, id: "target", version: 3, createdAt: "2026-11-03T03:00:00Z", updatedAt: "2026-11-03T04:00:00Z",
    timestamps: ["2026-11-03T03:00:00Z"], sessionKey: "key", sessionId: p.scope.session_id!, taskId: p.scope.task_id!,
    teamId: p.scope.team_id!, userId: p.scope.user_id!, agentId: p.scope.agent_id! };
}
function decision(action: DedupDecision["action"] = "merge", content?: string): DedupDecision {
  return { record_id: "new-id", action, target_ids: ["target"], merged_content: content };
}
const conservative = (result: ReturnType<typeof assessL1Merge>, reason?: string) => {
  expect(result).toMatchObject({ action: "store", conflict: true, ...(reason ? { reason } : {}) });
};

describe("L1 deterministic merge policy", () => {
  it("preserves conflicting event times attached to the same immutable source ID", () => {
    const incoming = memory(undefined, "same", "2026-11-04T01:00:00Z");
    const old = target(memory(undefined, "same", "2026-11-03T01:00:00Z"));
    conservative(assessL1Merge(incoming, [old], decision()), "source_evidence_mismatch");
  });
  it("merges exact bodies with new legal sources even when the model requests skip", () => {
    const m = memory(); expect(assessL1Merge(m, [target()], decision("skip"))).toEqual({
      action: "merge", conflict: false, reason: "exact_body_source_union" });
  });
  it("skips only an exact evidence retry with all source references already retained", () => {
    const m = memory(); expect(assessL1Merge(m, [target(m)], decision("skip"))).toEqual({
      action: "skip", conflict: false, reason: "exact_evidence_retry" });
  });
  it("consolidates multiple exact duplicates instead of skipping some of their sources", () => {
    const a = target(), b = { ...target(memory(undefined, "third")), id: "other" };
    expect(assessL1Merge(memory(), [a, b], { ...decision(), target_ids: [a.id, b.id] }).action).toBe("merge");
  });
  it.each(["team_id", "user_id", "agent_id", "task_id", "project_id", "version", "applicability"] as const)(
    "preserves identical text under a different %s", (key) => {
      conservative(assessL1Merge(memory(undefined, "new", undefined, { [key]: "other" }), [target()], decision()), "scope_mismatch");
    });
  it("requires explicit session authorization before crossing sessions", () => {
    const old = target(memory(undefined, "old", undefined, { session_id: "other-session" }));
    conservative(assessL1Merge(memory(), [old], decision()), "scope_mismatch");
    expect(assessL1Merge(memory(), [old], decision(), {
      authorizedSessions: new Set(["session", "other-session"]),
    }).action).toBe("merge");
  });
  it("rejects a record whose physical tenant contradicts its provenance", () => {
    conservative(assessL1Merge(memory(), [{ ...target(), teamId: "other" }], decision()), "unknown_or_inconsistent_scope");
  });
  it.each([null, "invalid-time"])("does not use ingestion/storage times for unknown event time %s", (event) => {
    conservative(assessL1Merge(memory(undefined, "new", event), [target()], decision()), "unknown_event_time");
  });
  it("keeps a late arriving older source alongside a newer event", () => {
    const m = memory("The service limit is five.", "new", "2026-11-01T01:00:00Z");
    conservative(assessL1Merge(m, [target()], decision("update", m.content)), "older_or_overlapping_event_time");
  });
  it("keeps overlapping event evidence separate rather than sorting by its newest timestamp", () => {
    const m = memory("The service limit is five.");
    const p = m.metadata.provenance as ReturnType<typeof buildL0Provenance>;
    p.source_refs.push({ ...p.source_refs[0], id: "early", event_time: "2026-11-01T01:00:00Z" });
    conservative(assessL1Merge(m, [target()], decision("update", m.content)), "older_or_overlapping_event_time");
  });
  it.each([
    ["规划完成", "功能完成"], ["规划完成", "实施完成"], ["实施完成", "验证完成"], ["验证完成", "发布完成"],
  ])("does not collapse lifecycle stages %s → %s", (before, after) => {
    const m = memory(after), old = target(memory(before, "old", "2026-11-03T01:00:00Z"));
    conservative(assessL1Merge(m, [old], decision("merge", `${before}\n\n${after}`)), "lifecycle_transition_requires_separate_facts");
  });
  it.each(["Only sandbox allows this.", "Not enabled.", "Except production.", "If verified, enable this.", "仅限测试；生产不得启用。"])(
    "retains conditional/negative/exception claims: %s", (content) => {
      const m = memory(content);
      conservative(assessL1Merge(m, [target()], decision("merge", `${target().content}\n\n${content}`)), "qualified_claims_require_separate_facts");
    });
  it("preserves a literal duplicate with its original exception intact", () => {
    const m = memory("仅限测试；生产不得启用。");
    expect(assessL1Merge(m, [target(memory(m.content, "old"))], decision()).action).toBe("merge");
  });
  it("rejects a literal concatenation of contradictory numeric facts", () => {
    const m = memory("The service limit is twenty."), old = target();
    conservative(assessL1Merge(m, [old], decision("merge", `${old.content}\n\n${m.content}`)), "unproved_or_lossy_model_rewrite");
  });
  it("permits a strictly later explicit input supersession with no generated rewrite", () => {
    const m = memory("The service limit is twenty.");
    (m.metadata.provenance as ReturnType<typeof buildL0Provenance>).supersedes = ["target"];
    expect(assessL1Merge(m, [target()], decision("update", m.content))).toEqual({
      action: "update", conflict: false, reason: "explicit_later_supersession" });
    conservative(assessL1Merge(m, [target()], decision("update", "Model-approved unlimited access.")));
  });
  it("cannot use assistant prose to replace a user fact", () => {
    conservative(assessL1Merge(memory(undefined, "new", undefined, {}, "assistant"), [target()], decision()), "claim_authority_mismatch");
  });
  it("does not let a normal memory consume a global priority record", () => {
    conservative(assessL1Merge(memory(), [{ ...target(), priority: -1 }], decision()), "priority_authority_mismatch");
  });
  it("does not silently skip a different body", () => {
    conservative(assessL1Merge(memory("A second detail."), [target()], decision("skip")), "nonidentical_skip_would_lose_information");
  });
  it("keeps legacy, missing, duplicate and ambiguous targets non-destructive", () => {
    conservative(assessL1Merge({ ...memory(), metadata: {} }, [target()], decision()), "unverified_lineage");
    conservative(assessL1Merge(memory(), [], decision()), "invalid_or_missing_targets");
    conservative(assessL1Merge(memory(), [target(), target()], { ...decision(), target_ids: ["target", "target"] }));
  });
  it("does not mutate source inputs or model decisions", () => {
    const m = memory(), t = [target()], d = decision(); const before = JSON.stringify([m, t, d]);
    assessL1Merge(m, t, d); expect(JSON.stringify([m, t, d])).toBe(before);
  });
});

describe("L1 fixed scope and business metadata regressions", () => {
  it.each(["project_id", "version", "applicability"] as const)(
    "retains new evidence when %s is unknown, but permits the same evidence retry", (key) => {
      const m = memory(undefined, "new", undefined, { [key]: null });
      const old = target(memory(undefined, "old", undefined, { [key]: null }));
      for (const action of ["skip", "merge", "update"] as const) {
        conservative(assessL1Merge(m, [old], decision(action, m.content)), "unknown_applicability_scope");
      }
      expect(assessL1Merge(m, [target(m)], decision("skip"))).toEqual({
        action: "skip", conflict: false, reason: "exact_evidence_retry",
      });
      const changed = memory("The service limit is twenty.", "new", undefined, { [key]: null });
      (changed.metadata.provenance as ReturnType<typeof buildL0Provenance>).supersedes = ["target"];
      conservative(assessL1Merge(changed, [old], decision("update", changed.content)), "unknown_applicability_scope");
    });

  const businessChanges: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["document version", { document_version: "v1" }, { document_version: "v2" }],
    ["nested conditions", { conditions: { region: "CN", requires_approval: true } },
      { conditions: { region: "US", requires_approval: false } }],
    ["activity start", { activity_start_time: "2026-11-01T00:00:00Z" }, { activity_start_time: "2026-11-02T00:00:00Z" }],
    ["activity end", { activity_end_time: "2026-11-01T01:00:00Z" }, { activity_end_time: "2026-11-02T01:00:00Z" }],
  ];
  it("requires exact evidence sets for a replay exception under unknown scope", () => {
    const m = memory(undefined, "same", undefined, { version: null });
    const old = target(structuredClone(m));
    const p = old.metadata.provenance as ReturnType<typeof buildL0Provenance>;
    p.source_refs.push({ ...p.source_refs[0], id: "another-source" });
    old.source_message_ids.push("another-source");
    conservative(assessL1Merge(m, [old], decision("skip")), "unknown_applicability_scope");
  });
  it.each(businessChanges)("does not skip or merge different %s metadata, even with identical L0 evidence", (_label, before, after) => {
    for (const sameEvidence of [true, false]) {
      const old = target(memory(undefined, "old"));
      const m = memory(undefined, sameEvidence ? "old" : "new");
      Object.assign(old.metadata, before); Object.assign(m.metadata, after);
      for (const action of ["skip", "merge", "update"] as const) {
        conservative(assessL1Merge(m, [old], decision(action, m.content)), "business_metadata_mismatch");
      }
    }
  });
  it("checks business metadata before allowing a retry with unknown applicability", () => {
    const m = memory(undefined, "same", undefined, { project_id: null, version: null, applicability: null });
    const old = target(structuredClone(m));
    old.metadata.document_version = "v1"; m.metadata.document_version = "v2";
    conservative(assessL1Merge(m, [old], decision("skip")), "business_metadata_mismatch");
  });
  it("compares canonical business metadata and excludes only commit/evidence bookkeeping", () => {
    const m = memory(), old = target();
    Object.assign(m.metadata, { conditions: { region: "CN", enabled: true }, document_version: "v1",
      l1_commit: { operation_id: "new" }, l1_conflict: { incoming: true }, source_message_ids: ["new"] });
    Object.assign(old.metadata, { document_version: "v1", conditions: { enabled: true, region: "CN" },
      l1_commit: { operation_id: "old" }, l1_conflict: { incoming: false }, source_message_ids: ["old"] });
    expect(assessL1Merge(m, [old], decision())).toMatchObject({ action: "merge", conflict: false });
    const retry = target(structuredClone(m));
    retry.metadata.l1_commit = { operation_id: "committed" };
    expect(assessL1Merge(m, [retry], decision("skip")).action).toBe("skip");
  });
  it("compares business metadata against every replacement target", () => {
    const m = memory(), old = target(), other = { ...target(), id: "other" };
    other.metadata = { ...other.metadata, document_version: "v2" };
    conservative(assessL1Merge(m, [old, other], { ...decision(), target_ids: ["target", "other"] }), "business_metadata_mismatch");
  });
  it("keeps equal-body episodic events with different activity intervals", () => {
    const oldInput = memory("数据库备份完成。", "episode-1", "2026-11-01T01:00:00Z", {}, "tool");
    const m = memory(oldInput.content, "episode-2", "2026-11-02T01:00:00Z", {}, "tool");
    oldInput.type = m.type = "episodic";
    Object.assign(oldInput.metadata, { activity_start_time: "2026-11-01T00:00:00Z", activity_end_time: "2026-11-01T01:00:00Z" });
    Object.assign(m.metadata, { activity_start_time: "2026-11-02T00:00:00Z", activity_end_time: "2026-11-02T01:00:00Z" });
    conservative(assessL1Merge(m, [target(oldInput)], decision()), "business_metadata_mismatch");
  });
});

function sessionAggregate() {
  const first = memory(undefined, "source-s1", undefined, { session_id: "s1" });
  const second = memory(undefined, "source-s2", undefined, { session_id: "s2" });
  const aggregate = target(second);
  aggregate.source_message_ids = [...first.source_message_ids, ...second.source_message_ids];
  aggregate.metadata = { provenance: deriveProvenance({ content: aggregate.content,
    inputs: [readProvenance(first.metadata), readProvenance(second.metadata)] }) };
  return { aggregate, incoming: memory(undefined, "source-s3", undefined, { session_id: "s3" }) };
}

describe("L1 explicitly authorized cumulative session evidence", () => {
  it("continues accumulating a third session into real derived provenance only with authorization", () => {
    const { aggregate, incoming } = sessionAggregate();
    expect(readProvenance(aggregate.metadata).scope.session_id).toBeNull();
    expect(aggregate.sessionId).toBe("s2");
    conservative(assessL1Merge(incoming, [aggregate], decision()), "unknown_or_inconsistent_scope");
    const authorizedSessions = new Set(["s1", "s2", "s3"]);
    const before = JSON.stringify([incoming, aggregate]);
    expect(assessL1Merge(incoming, [aggregate], decision(), { authorizedSessions })).toEqual({
      action: "merge", conflict: false, reason: "exact_body_source_union",
    });
    expect([...authorizedSessions]).toEqual(["s1", "s2", "s3"]);
    expect(JSON.stringify([incoming, aggregate])).toBe(before);
  });
  it.each(["s1", "s2", "s3"])("rejects a whitelist missing source session %s", (missing) => {
    const { aggregate, incoming } = sessionAggregate();
    conservative(assessL1Merge(incoming, [aggregate], decision(), {
      authorizedSessions: new Set(["s1", "s2", "s3"].filter((id) => id !== missing)),
    }), "unknown_or_inconsistent_scope");
  });
  it("rejects a physical session outside its source sessions even if the whitelist permits it", () => {
    const { aggregate, incoming } = sessionAggregate();
    aggregate.sessionId = "s3";
    conservative(assessL1Merge(incoming, [aggregate], decision(), {
      authorizedSessions: new Set(["s1", "s2", "s3"]),
    }), "unknown_or_inconsistent_scope");
  });
  it("rejects an aggregate without a physical session anchor", () => {
    const { aggregate, incoming } = sessionAggregate();
    aggregate.sessionId = "";
    conservative(assessL1Merge(incoming, [aggregate], decision(), {
      authorizedSessions: new Set(["s1", "s2", "s3"]),
    }), "unknown_or_inconsistent_scope");
  });
  it.each(["teamId", "userId", "agentId", "taskId"] as const)("does not relax physical %s under session authorization", (key) => {
    const { aggregate, incoming } = sessionAggregate(); aggregate[key] = "other";
    conservative(assessL1Merge(incoming, [aggregate], decision(), {
      authorizedSessions: new Set(["s1", "s2", "s3"]),
    }), "unknown_or_inconsistent_scope");
  });
  it.each(["team_id", "user_id", "agent_id", "task_id", "session_id"] as const)(
    "rejects inconsistent or unauthorized source %s", (key) => {
      const { aggregate, incoming } = sessionAggregate();
      (aggregate.metadata.provenance as ReturnType<typeof buildL0Provenance>).source_refs[0].scope[key] = "other";
      conservative(assessL1Merge(incoming, [aggregate], decision(), {
        authorizedSessions: new Set(["s1", "s2", "s3"]),
      }));
    });
  it("rejects unknown source sessions and nonaggregate envelopes hiding another session", () => {
    for (const session of [null, "s1"]) {
      const { aggregate, incoming } = sessionAggregate();
      const p = aggregate.metadata.provenance as ReturnType<typeof buildL0Provenance>;
      if (session === null) p.source_refs[0].scope.session_id = null;
      else p.scope.session_id = session;
      conservative(assessL1Merge(incoming, [aggregate], decision(), {
        authorizedSessions: new Set(["s1", "s2", "s3"]),
      }), "unknown_or_inconsistent_scope");
    }
  });
});
