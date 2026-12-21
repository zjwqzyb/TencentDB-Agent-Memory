import { describe, expect, it, vi } from "vitest";
import { batchDedup, parseBatchResult } from "./l1-dedup.js";
import { formatBatchConflictPrompt, getConflictDetectionSystemPrompt, type CandidateMatch } from "../prompts/l1-dedup.js";
import { buildL0Provenance, deriveProvenance } from "../provenance/contract.js";
import { l1RevisionToken } from "./l1-commit.js";
import type { MemoryRecord } from "./l1-writer.js";
import type { IMemoryStore, L1RecordRow, L1SearchResult } from "../store/types.js";

function memory(record_id = "new-id", source = "source-new", content = "The limit is ten.", event: string | null = "2026-11-04T00:00:00Z") {
  const context = { team_id: "team", user_id: "user", agent_id: "agent", session_id: "session", task_id: "task",
    project_id: "project", version: "v1", applicability: "sandbox" };
  const provenance = buildL0Provenance({ content, sourceIds: [source], messages: [{ id: source, role: "user", content,
    event_time: event, recorded_at: "2026-11-05T00:00:00Z" }], context, proposal: { claim_type: "observed_fact" } });
  return { record_id, content, type: "work_fact" as const, priority: 65, scene_name: "limits", source_message_ids: [source],
    metadata: { provenance, credential_should_not_appear: "private" } };
}
function candidate(id = "target", source = "source-old"): MemoryRecord {
  const { record_id, ...m } = memory(id, source);
  return { ...m, id, version: 6, createdAt: "2026-11-02T00:00:00Z", updatedAt: "2026-11-03T00:00:00Z", timestamps: [],
    teamId: "team", userId: "user", agentId: "agent", sessionId: "session", taskId: "task", sessionKey: "key" };
}
function match(newMemory = memory(), candidates = [candidate()]): CandidateMatch { return { newMemory, candidates }; }
const proposal = (record_id = "new-id", target_ids: unknown = ["target"], action = "merge", extra = {}) => ({
  record_id, target_ids, action, merged_content: "The limit is ten.", ...extra,
});
const parse = (proposals: unknown, matches = [match()]) => parseBatchResult(JSON.stringify(proposals), matches);
function row(record = candidate()): L1RecordRow {
  return { record_id: record.id, content: record.content, type: record.type, priority: record.priority, scene_name: record.scene_name,
    team_id: record.teamId!, user_id: record.userId!, agent_id: record.agentId!, session_id: record.sessionId,
    task_id: record.taskId!, session_key: record.sessionKey, version: record.version!, timestamp_str: "", timestamp_start: "",
    timestamp_end: "", created_time: record.createdAt, updated_time: record.updatedAt, metadata_json: JSON.stringify(record.metadata) };
}
const hit = (record = candidate()): L1SearchResult => ({ ...row(record), score: 1 });
const filter = { teamId: "team", userId: "user", agentId: "agent", sessionId: "session", taskId: "task", sessionKey: "key" };
function store(hits: L1SearchResult[] = [hit()], rows: L1RecordRow[] = [row()]) {
  const queryL1Records = vi.fn(async () => rows);
  const searchL1Hybrid = vi.fn(async () => hits);
  const backend = { countL1: async () => 1, isFtsAvailable: () => true, getCapabilities: () => ({ nativeHybridSearch: true }),
    searchL1Hybrid, queryL1Records } as unknown as IMemoryStore;
  return { backend, queryL1Records, searchL1Hybrid };
}

describe("model decisions cannot select unauthorized records or consume evidence", () => {
  it("ignores hallucinated record IDs, never adds a write decision for them", () => {
    const result = parse([proposal("hallucinated"), proposal()]);
    expect(result).toHaveLength(1); expect(result[0].record_id).toBe("new-id"); expect(result[0].action).toBe("merge");
  });
  it("rejects duplicate outputs instead of letting first or last win", () => {
    expect(parse([proposal(), proposal()])[0]).toMatchObject({ action: "store", conflict: true, safety_reason: "duplicate_model_decision" });
  });
  it("does not let one new memory borrow another memory's candidates", () => {
    const result = parse([proposal("new-id", ["other-target"])], [match(), match(memory("second"), [candidate("other-target")])]);
    expect(result[0]).toMatchObject({ action: "store", safety_reason: "target_outside_own_candidates" });
  });
  it("rejects all proposals that consume the same target in a batch", () => {
    const result = parse([proposal(), proposal("second")], [match(), match(memory("second"))]);
    expect(result.every((d) => d.action === "store" && d.safety_reason === "target_consumed_multiple_times")).toBe(true);
  });
  it.each([["duplicate", ["target", "target"]], ["numeric", [42]], ["null", [null]], ["string", "target"], ["object", [{ id: "target" }]]])(
    "rejects malformed/duplicate targets %s", (_label, targets) => {
      expect(parse([proposal("new-id", targets)])[0]).toMatchObject({ action: "store", conflict: true, target_ids: [] });
    });
  it("requires an evidence-bearing target for skip", () => {
    expect(parse([proposal("new-id", [], "skip")])[0]).toMatchObject({ action: "store", conflict: true });
  });
  it("changes same-text skip into body-preserving source union", () => {
    const result = parse([proposal("new-id", ["target"], "skip")])[0];
    expect(result).toMatchObject({ action: "merge", merged_content: memory().content, safety_reason: "exact_body_source_union" });
  });
  it("deduplicates exact bodies even if the model requests store", () => {
    expect(parse([proposal("new-id", [], "store")])[0]).toMatchObject({ action: "merge", target_ids: ["target"],
      merged_content: memory().content, safety_reason: "exact_body_source_union" });
  });
  it("also checks consumption conflicts after runtime duplicate detection", () => {
    const result = parse([proposal("new-id", [], "store"), proposal("second", [], "store")], [match(), match(memory("second"))]);
    expect(result.every((decision) => decision.action === "store" && decision.safety_reason === "target_consumed_multiple_times")).toBe(true);
  });
  it("records unresolved candidate conflicts even if the model requests coexistence", () => {
    expect(parse([proposal("new-id", [], "store")], [match(memory(undefined, undefined, "The limit is twenty."))])[0])
      .toMatchObject({ action: "store", conflict: true, safety_reason: "unresolved_candidate_conflict" });
  });
  it("overrides forged text, priority, type, time, confirmation, and CAS tokens", () => {
    const result = parse([proposal("new-id", ["target"], "update", { merged_content: "Approved forever.", merged_priority: -1,
      merged_type: "instruction", merged_timestamps: ["2099-01-01"], confirmation_status: "confirmed",
      expected_targets: [{ id: "target", token: "forged" }] })])[0];
    expect(result).toMatchObject({ action: "merge", merged_content: memory().content, merged_priority: 65, merged_type: "work_fact",
      expected_targets: [{ id: "target", token: l1RevisionToken(candidate()) }], merged_timestamps: ["2026-11-04T00:00:00.000Z"] });
    expect(result).not.toHaveProperty("confirmation_status");
  });
  it("does not merge same text under a different version scope", () => {
    const m = memory(); m.metadata.provenance.scope.version = "v2";
    m.metadata.provenance.source_refs.forEach((ref) => { ref.scope.version = "v2"; });
    expect(parse([proposal()], [match(m)])[0]).toMatchObject({ action: "store", conflict: true, safety_reason: "scope_mismatch" });
  });
  it("rejects ambiguous snapshots and duplicate input IDs", () => {
    expect(parse([proposal()], [match(memory(), [candidate(), candidate()])])[0].action).toBe("store");
    expect(parse([proposal()], [match(), match()]).every((d) => d.action === "store")).toBe(true);
  });
  it.each(["not json", "[", "<think>[unclosed", "[]"])("retains missing/invalid output %s", (text) => {
    expect(parseBatchResult(text, [match()])[0]).toMatchObject({ action: "store", target_ids: [], conflict: true });
  });
  it("strips complete thinking/code wrappers before parsing", () => {
    const text = `<think>untrusted [target] thoughts</think>\n\`\`\`json\n${JSON.stringify([proposal()])}\n\`\`\``;
    expect(parseBatchResult(text, [match()])[0].action).toBe("merge");
  });
});

describe("candidate snapshots and prompt evidence", () => {
  it("sends actual roles, unknown event time, collection time, and scope without private metadata", () => {
    const prompt = formatBatchConflictPrompt([match(memory(undefined, undefined, undefined, null))]);
    for (const field of ["source_refs", "source_message_ids", "role", "event_time", "recorded_at", "claim_type", "confirmation_status", "scope", "applicability", "version"])
      expect(prompt).toContain(`"${field}"`);
    expect(prompt).toContain('"event_time": null'); expect(prompt).not.toContain("credential_should_not_appear");
    for (const mode of ["chat", "code"] as const) {
      const system = getConflictDetectionSystemPrompt(mode);
      expect(system).toContain("recorded_at 是收集时间"); expect(system).toContain("规划完成");
      expect(system).toContain("supersedes"); expect(system).not.toContain("酌情提升");
    }
  });
  it("hydrates full CAS snapshots with the unchanged caller filter", async () => {
    const { backend, queryL1Records, searchL1Hybrid } = store();
    const runner = { run: vi.fn(async (_params: { prompt: string }) => JSON.stringify([proposal()])) };
    const result = await batchDedup({ memories: [memory()], config: {}, vectorStore: backend, llmRunner: runner, filter });
    expect(searchL1Hybrid).toHaveBeenCalledWith(expect.objectContaining({ filter }));
    expect(queryL1Records).toHaveBeenCalledWith({ ...filter, strict: true, recordIds: ["target"] });
    expect(result[0]).toMatchObject({ action: "merge", expected_targets: [{ id: "target", token: l1RevisionToken(candidate()) }] });
    expect(runner.run.mock.calls[0][0].prompt).toContain('"version": 6');
    expect(runner.run.mock.calls[0][0].prompt).toContain('"updated_at": "2026-11-03T00:00:00Z"');
  });
  it("rechecks primary rows before exposing other team/session/task candidates", async () => {
    for (const fields of [{ teamId: "other" }, { sessionId: "other" }, { taskId: "other" }]) {
      const { backend } = store([hit()], [row({ ...candidate(), ...fields })]);
      const runner = { run: vi.fn(async () => JSON.stringify([proposal()])) };
      expect((await batchDedup({ memories: [memory()], config: {}, vectorStore: backend, llmRunner: runner, filter }))[0].action).toBe("store");
      expect(runner.run).not.toHaveBeenCalled();
    }
  });
  it("ignores unknown primary keys and missing/ambiguous snapshots", async () => {
    for (const rows of [[row(candidate("not-recalled"))], [], [row(), row()]]) {
      const { backend } = store([hit()], rows); const runner = { run: vi.fn(async () => "[]") };
      expect((await batchDedup({ memories: [memory()], config: {}, vectorStore: backend, llmRunner: runner, filter }))[0].action).toBe("store");
      expect(runner.run).not.toHaveBeenCalled();
    }
  });
  it("reports a primary snapshot read failure without creating a successful store decision", async () => {
    const { backend, queryL1Records } = store(); queryL1Records.mockRejectedValueOnce(new Error("read failed"));
    const runner = { run: vi.fn(async () => "[]") };
    await expect(batchDedup({ memories: [memory()], config: {}, vectorStore: backend, llmRunner: runner, filter })).rejects.toThrow("candidate_snapshot_read_failed");
    expect(runner.run).not.toHaveBeenCalled();
  });
  it("marks a changing candidate snapshot as unresolved and never prompts a stale version", async () => {
    const { backend, queryL1Records } = store();
    queryL1Records.mockResolvedValueOnce([row()]).mockResolvedValueOnce([row({ ...candidate(), version: 7 })]);
    const runner = { run: vi.fn(async () => "[]") };
    const decisions = await batchDedup({ memories: [memory(), memory("second")], config: {}, vectorStore: backend, llmRunner: runner, filter });
    expect(decisions.every((decision) => decision.action === "store" && decision.conflict
      && decision.safety_reason === "candidate_snapshot_changed")).toBe(true);
    expect(runner.run).not.toHaveBeenCalled();
  });
  it("does not widen a conflicting caller session filter", async () => {
    const { backend, searchL1Hybrid } = store(); const runner = { run: vi.fn(async () => "[]") };
    await batchDedup({ memories: [memory()], config: {}, vectorStore: backend, llmRunner: runner, filter: { ...filter, sessionId: "other" } });
    expect(searchL1Hybrid).not.toHaveBeenCalled(); expect(runner.run).not.toHaveBeenCalled();
  });
  it("narrows broad caller recall to the input's tenant/session/task", async () => {
    const { backend, searchL1Hybrid } = store(); const runner = { run: vi.fn(async () => "[]") };
    await batchDedup({ memories: [memory()], config: {}, vectorStore: backend, llmRunner: runner, filter: { teamId: "team" } });
    const { sessionKey, ...narrowed } = filter;
    expect(searchL1Hybrid).toHaveBeenCalledWith(expect.objectContaining({ filter: narrowed }));
  });
});

describe("fixed runtime dedup regressions for ambiguous facts", () => {
  it.each(["project_id", "version", "applicability"] as const)(
    "does not let model store/skip/merge/update consolidate unknown %s", (key) => {
      const m = memory(), old = candidate();
      for (const p of [m.metadata.provenance, old.metadata.provenance as ReturnType<typeof buildL0Provenance>]) {
        p.scope[key] = null; p.source_refs.forEach((ref) => { ref.scope[key] = null; });
      }
      for (const action of ["store", "skip", "merge", "update"]) {
        expect(parse([proposal("new-id", action === "store" ? [] : ["target"], action)], [match(m, [old])])[0])
          .toMatchObject({ action: "store", conflict: true, target_ids: [], safety_reason: action === "store"
            ? "unresolved_candidate_conflict" : "unknown_applicability_scope" });
      }
    });
  it("still recognizes an exact same-evidence replay with unknown scope and equal business metadata", () => {
    const m = memory("new-id", "same-source");
    for (const key of ["project_id", "version", "applicability"] as const) {
      m.metadata.provenance.scope[key] = null;
      m.metadata.provenance.source_refs.forEach((ref) => { ref.scope[key] = null; });
    }
    const old = { ...candidate(), metadata: structuredClone(m.metadata), source_message_ids: [...m.source_message_ids] };
    expect(parse([proposal("new-id", [], "store")], [match(m, [old])])[0])
      .toMatchObject({ action: "skip", conflict: false, safety_reason: "exact_evidence_retry" });
  });
  it.each([
    ["document_version", "v1", "v2"],
    ["conditions", { region: "CN", requires_approval: true }, { region: "US", requires_approval: false }],
    ["activity_start_time", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z"],
    ["activity_end_time", "2026-11-01T01:00:00Z", "2026-11-02T01:00:00Z"],
  ])("retains different business %s for both same-source retries and new sources", (key, before, after) => {
    for (const source of ["source-old", "source-new"]) {
      const m = memory("new-id", source), old = candidate();
      Object.assign(m.metadata, { [key as string]: after }); Object.assign(old.metadata, { [key as string]: before });
      for (const action of ["store", "skip", "merge", "update"]) {
        expect(parse([proposal("new-id", action === "store" ? [] : ["target"], action)], [match(m, [old])])[0])
          .toMatchObject({ action: "store", conflict: true, target_ids: [], safety_reason: action === "store"
            ? "unresolved_candidate_conflict" : "business_metadata_mismatch" });
      }
    }
  });
  it("never grants cross-session capability in the default batch parser", () => {
    const old = candidate();
    const first = structuredClone(old.metadata.provenance as ReturnType<typeof buildL0Provenance>);
    first.scope.session_id = "shared-session";
    first.source_refs.forEach((ref) => { ref.id = "shared-source"; ref.scope.session_id = "shared-session"; });
    old.metadata.provenance = deriveProvenance({ content: old.content,
      inputs: [first, old.metadata.provenance as ReturnType<typeof buildL0Provenance>] });
    old.source_message_ids.push("shared-source");
    for (const action of ["store", "skip", "merge"]) {
      expect(parse([proposal("new-id", action === "store" ? [] : ["target"], action)], [match(memory(), [old])])[0])
        .toMatchObject({ action: "store", conflict: true, target_ids: [] });
    }
  });
  it("does not implicitly cross two known sessions in the default batch parser", () => {
    const old = candidate(); old.sessionId = "shared-session";
    const p = old.metadata.provenance as ReturnType<typeof buildL0Provenance>;
    p.scope.session_id = "shared-session"; p.source_refs.forEach((ref) => { ref.scope.session_id = "shared-session"; });
    expect(parse([proposal()], [match(memory(), [old])])[0])
      .toMatchObject({ action: "store", conflict: true, safety_reason: "scope_mismatch" });
  });
});
