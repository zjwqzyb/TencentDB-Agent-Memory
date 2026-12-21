import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordConversation, readConversationMessages } from "../conversation/l0-recorder.js";
import { extractL1Memories } from "../record/l1-extractor.js";
import { writeMemory, type ExtractedMemory, type MemoryRecord } from "../record/l1-writer.js";
import { queryMemoryRecords, readMemoryRecords } from "../record/l1-reader.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { SceneExtractor } from "../scene/scene-extractor.js";
import { formatSceneBlock, parseSceneBlock } from "../scene/scene-format.js";
import { PersonaGenerator } from "../persona/persona-generator.js";
import { parsePersonaDocument } from "../persona/persona-format.js";
import { stripSceneNavigation } from "../scene/scene-navigation.js";
import { profileProvenanceKey } from "../scene/provenance-storage.js";
import { buildL0Provenance, contentHash, readProvenance,
  type EvidenceEnvelope, type EvidenceScope, type SourceRef } from "../provenance/contract.js";
import { createPublicationRepository, type PublicationCandidate, type PublicationDocument,
  type PublicationRepository } from "./publication.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import type { LLMRunParams, LLMRunner } from "../types.js";

// Only external generation and observability are replaced. These fixed responses
// verify engineering transmission and review/publication boundaries, NOT model
// understanding, entailment or real-provider semantic fidelity.
vi.mock("../report/reporter.js", () => ({ report: vi.fn() }));
vi.mock("../report/kafka-metric-producer.js", () => ({ metricProducer: { send: vi.fn() } }));
vi.mock("../report/metric-tracking-l1-latency.js", () => ({ reportL1LatencyMetrics: vi.fn() }));

const owner = { teamId: "lineage-team", userId: "lineage-user", agentId: "lineage-agent",
  sessionId: "lineage-session", taskId: "review-task", sessionKey: "lineage-channel" };
const tenantScope: EvidenceScope = { team_id: owner.teamId, user_id: owner.userId, agent_id: owner.agentId,
  session_id: owner.sessionId, task_id: owner.taskId, project_id: null, version: null, applicability: null };
const completeScope: EvidenceScope = { ...tenantScope, project_id: "alpha", version: "v1.2", applicability: "预发布验证" };
const inputs = [
  { id: "source-first", role: "user" as const, event: "2026-10-11T08:00:00.000Z", recorded: "2026-11-01T10:00:00.000Z",
    content: "仅项目 alpha、任务 review-task、版本 v1.2 的预发布验证适用：不得自动执行 `npm publish`；紧急修复除外，长期适用尚未确认。" },
  { id: "source-second", role: "assistant" as const, event: "2026-10-12T09:30:00.000Z", recorded: "2026-11-02T11:00:00.000Z",
    content: "我建议仅项目 alpha、任务 review-task、版本 v1.2 的预发布验证先人工复核；不要把紧急修复例外扩展到正式发布，该建议尚未确认。" },
];
const directories: string[] = [];
const stores: VectorStore[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

function expectedRef(input: typeof inputs[number], scope: EvidenceScope): SourceRef {
  return { layer: "l0", id: input.id, role: input.role, content_sha256: contentHash(input.content),
    event_time: input.event, recorded_at: input.recorded, scope, relation: "evidence" };
}

function expectEvidence(evidence: EvidenceEnvelope, content: string, refs: SourceRef[], scope: EvidenceScope,
  claimType: EvidenceEnvelope["claim_type"], derived = true) {
  expect(evidence).toMatchObject({ schema_version: 1, status: "source_linked", content_sha256: contentHash(content),
    scope, claim_type: claimType, confirmation_status: "unconfirmed", semantic_status: "not_reviewed",
    evidence_level: derived ? "derived" : "source_linked", issues: [] });
  expect([...evidence.source_refs].sort((a, b) => a.id.localeCompare(b.id)))
    .toEqual([...refs].sort((a, b) => a.id.localeCompare(b.id)));
}

async function toolCall(params: LLMRunParams, name: "read" | "write", input: Record<string, string>) {
  const tool = params.tools![name] as { execute(input: Record<string, string>, options: unknown): Promise<string> };
  return tool.execute(input, { toolCallId: "fixed-lineage-fixture", messages: [] });
}

function toolRunner(filename: string, output: string) {
  return { supportsToolOverrides: true, run: vi.fn(async (params: LLMRunParams) => {
    expect(params.enableTools).toBe(true);
    expect(params.storage).toBeUndefined(); expect(params.workspaceDir).toBeUndefined();
    expect(JSON.parse(await toolCall(params, "write", { path: filename, content: output }))).toEqual({ success: true });
    return "";
  }) } satisfies LLMRunner;
}

async function reviewAndPublish(repo: PublicationRepository, candidate: PublicationCandidate, refs: SourceRef[]) {
  const before = await repo.readSnapshot();
  const revision = (await repo.read())!.revision;
  expect(candidate.state).toBe("candidate");
  expect(candidate.base_release_id).toBe(before?.release_id ?? null);
  expect(candidate.validation.hard_failures).toEqual([]);
  // The command/negative requirement has actual source support, yet still
  // requires an explicit human review; a tool write never approves it.
  await expect(repo.transition({ request_id: `${candidate.id}:unreviewed`, expected_revision: revision,
    candidate_id: candidate.id, action: "validate", actor_user_id: "fixture-reviewer", reason: "No evidence decision" }))
    .rejects.toMatchObject({ code: "PUBLICATION_MANUAL_CONFIRMATION_REQUIRED" });
  expect((await repo.read())!.revision).toBe(revision);
  await repo.transition({ request_id: `${candidate.id}:validate`, expected_revision: revision,
    candidate_id: candidate.id, action: "validate", actor_user_id: "fixture-reviewer",
    reason: "Explicit fixture review of unchanged statements, exceptions, roles and scope",
    evidence_refs: refs.map(ref => ref.id), confirm_high_risk: true });
  expect(await repo.readSnapshot()).toEqual(before);
  await repo.transition({ request_id: `${candidate.id}:publish`, expected_revision: revision + 1,
    candidate_id: candidate.id, action: "publish", actor_user_id: "fixture-reviewer",
    reason: "Publish the explicitly reviewed fixture candidate", evidence_refs: refs.map(ref => ref.id) });
  const state = (await repo.read())!;
  expect(state.candidates[candidate.id].state).toBe("published");
  expect(state.candidates[candidate.id].history.map(item => item.action)).toEqual(["stage", "validate", "publish"]);
  const snapshot = (await repo.readSnapshot())!;
  expect(snapshot.release_id).not.toBe(before?.release_id);
  return snapshot;
}

function expectDocument(document: PublicationDocument, layer: "l2" | "l3", content: string,
  refs: SourceRef[], scope: EvidenceScope, claimType: EvidenceEnvelope["claim_type"]) {
  const parsed = layer === "l2" ? parseSceneBlock(document.content, "review.md")
    : parsePersonaDocument(stripSceneNavigation(document.content));
  expect(parsed.content).toBe(content);
  const embedded = layer === "l2" ? (parsed as ReturnType<typeof parseSceneBlock>).meta.metadata
    : (parsed as ReturnType<typeof parsePersonaDocument>).metadata;
  expectEvidence(document.provenance, content, refs, scope, claimType);
  expectEvidence(readProvenance(embedded, content), content, refs, scope, claimType);
}

async function expectNoFormalProjection(dataDir: string) {
  for (const key of ["persona.md", "scene_blocks/review.md", ".metadata/scene_index.json",
    profileProvenanceKey("l2", "review.md", owner), profileProvenanceKey("l3", "persona.md", owner)]) {
    await expect(fs.stat(path.join(dataDir, key))).rejects.toMatchObject({ code: "ENOENT" });
  }
}

describe.each(["l0-extractor", "trusted-scoped-writer"] as const)("two full publication cycles via %s", (mode) => {
  it("preserves prose, exact source lineage, scope, event/capture times and unconfirmed status through real SQLite", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "publication-lineage-")); directories.push(root);
    const dataDir = path.join(root, "profile");
    await fs.mkdir(dataDir);
    const dbPath = path.join(root, "memory.db");
    const store = new VectorStore(dbPath, 0); stores.push(store); store.init();
    expect(store.isDegraded()).toBe(false);
    const storage = new StorageAdapter(new LocalStorageBackend(root));
    let repo = createPublicationRepository({ dataDir, store, isolation: owner });
    // The extraction API does not accept trusted project/version/applicability.
    // That path must preserve their prose/business metadata and leave structured
    // unknowns null. The second path uses the real writer with trusted fixture
    // provenance to independently exercise complete structured scope propagation.
    const scope = mode === "l0-extractor" ? tenantScope : completeScope;
    const l1Records: MemoryRecord[] = [];
    const extractionRunners: Array<ReturnType<typeof vi.fn>> = [];
    const upperRunners: Array<ReturnType<typeof toolRunner>> = [];
    vi.useFakeTimers({ toFake: ["Date"] });

    for (const [round, input] of inputs.entries()) {
      vi.setSystemTime(new Date(input.recorded));
      const captured = await recordConversation({ ...owner, baseDir: root, storage, assignInternalIds: false,
        rawMessages: [{ id: input.id, role: input.role, content: input.content, timestamp: Date.parse(input.event),
          event_time: input.event }] });
      expect(captured).toHaveLength(1);
      const reread = (await readConversationMessages(owner.sessionKey, root))
        .find(message => message.id === input.id)!;
      expect(reread).toMatchObject({ id: input.id, role: input.role, content: input.content,
        event_time: input.event, recorded_at: input.recorded, teamId: owner.teamId, userId: owner.userId,
        agentId: owner.agentId, sessionId: owner.sessionId, taskId: owner.taskId });
      const business = { project_id: completeScope.project_id, document_version: completeScope.version,
        applicability: completeScope.applicability };
      let written: MemoryRecord;
      if (mode === "l0-extractor") {
        const runner = { run: vi.fn(async (_params: LLMRunParams) => JSON.stringify([{ scene_name: "预发布复核",
          message_ids: [input.id], memories: [{ content: input.content, type: "work_method", priority: 70,
            source_message_ids: [input.id], claim_type: input.role === "user" ? "user_requirement" : "assistant_suggestion",
            metadata: business }] }])) };
        extractionRunners.push(runner.run);
        const result = await extractL1Memories({ ...owner, messages: [reread], baseDir: root, storage, config: {},
          options: { vectorStore: store, llmRunner: runner, enableDedup: false, promptMode: "code",
            model: "fixed-lineage-runner" } });
        expect(result).toMatchObject({ success: true, extractedCount: 1, storedCount: 1, rejectedCount: 0 });
        expect(result.writeFailures ?? []).toEqual([]);
        expect(runner.run).toHaveBeenCalledTimes(1);
        expect(runner.run.mock.calls[0][0].prompt).toContain(input.content);
        written = result.records[0];
      } else {
        const memory: ExtractedMemory = { content: input.content, type: "work_method", priority: 70,
          scene_name: "预发布复核", source_message_ids: [input.id], metadata: { ...business,
            provenance: buildL0Provenance({ content: input.content, sourceIds: [input.id], messages: [reread],
              context: completeScope, proposal: { claim_type: input.role === "user" ? "user_requirement" : "assistant_suggestion" } }) } };
        written = (await writeMemory({ ...owner, memory, baseDir: root, storage, vectorStore: store,
          decision: { record_id: `fixture-${input.id}`, action: "store", target_ids: [] } }))!;
        expect(written).toBeTruthy();
      }
      const [persisted] = await queryMemoryRecords(store, { ...owner, recordIds: [written.id], strict: true });
      expect(persisted.content).toBe(input.content);
      expect(persisted.source_message_ids).toEqual([input.id]);
      expect(persisted.metadata).toMatchObject(business);
      expectEvidence(readProvenance(persisted.metadata, persisted.content), input.content,
        [expectedRef(input, scope)], scope, input.role === "user" ? "user_requirement" : "assistant_suggestion", false);
      l1Records.push(persisted);
      const refs = inputs.slice(0, round + 1).map(source => expectedRef(source, scope));
      const content = inputs.slice(0, round + 1).map(source => source.content).join("\n\n");
      const claimType = round === 0 ? "user_requirement" : "mixed";
      const beforeL2 = await repo.readSnapshot();
      const sceneRunner = toolRunner("review.md", formatSceneBlock({ created: inputs[0].recorded,
        updated: input.recorded, summary: inputs[0].content, heat: round + 1 }, content));
      upperRunners.push(sceneRunner);
      const scene = new SceneExtractor({ dataDir, config: {}, publication: repo, llmRunner: sceneRunner,
        traceContext: owner, promptMode: "code" });
      const extraction = await scene.extract([{ id: persisted.id, content: persisted.content,
        created_at: persisted.createdAt, metadata: persisted.metadata, source_message_ids: persisted.source_message_ids }]);
      expect(extraction).toMatchObject({ success: true, memoriesProcessed: 1, publicationPending: true });
      const l2 = (await repo.read())!.candidates[scene.lastCandidateId!];
      expect(sceneRunner.run).toHaveBeenCalledTimes(1);
      expect(l2.sources.map(source => source.id)).toEqual([`l1:${persisted.id}`, ...(round ? ["l2:review.md"] : [])]);
      expect(l2.sources[0]).toMatchObject({ content: input.content });
      expect(l2.sources[0].provenance.source_refs).toEqual([expectedRef(input, scope)]);
      if (round) {
        expect(l2.sources[1].content).toBe(inputs[0].content);
        expect(l2.sources[1].provenance.source_refs).toEqual([expectedRef(inputs[0], scope)]);
      }
      expectDocument(l2.documents["scene_blocks/review.md"]!, "l2", content, refs, scope, claimType);
      expect(await repo.readSnapshot()).toEqual(beforeL2);
      await expectNoFormalProjection(dataDir);
      const publishedL2 = await reviewAndPublish(repo, l2, refs);
      expect(publishedL2.index).toMatchObject([{ filename: "review.md", summary: inputs[0].content }]);
      expectDocument(publishedL2.documents["scene_blocks/review.md"], "l2", content, refs, scope, claimType);
      expect(publishedL2.documents["persona.md"]).toEqual(beforeL2?.documents["persona.md"]);

      // A fresh repository reads SQLite, not the generator's in-memory state.
      repo = createPublicationRepository({ dataDir, store, isolation: owner });
      const personaRunner = toolRunner("persona.md", content);
      upperRunners.push(personaRunner);
      const persona = new PersonaGenerator({ dataDir, config: {}, publication: repo, llmRunner: personaRunner,
        traceContext: owner, promptMode: "code" });
      expect(await persona.generateLocalPersona()).toBe("generated");
      expect(personaRunner.run).toHaveBeenCalledTimes(1);
      for (const source of inputs.slice(0, round + 1)) expect(personaRunner.run.mock.calls[0][0].prompt).toContain(source.content);
      const l3 = (await repo.read())!.candidates[persona.lastCandidateId!];
      expect(l3.sources.map(source => source.id)).toEqual([...(round ? ["l3:persona.md"] : []), "l2:review.md"]);
      expect(l3.sources.at(-1)!.content).toBe(content);
      expect(l3.sources.at(-1)!.provenance.source_refs).toEqual(l2.documents["scene_blocks/review.md"]!.provenance.source_refs);
      if (round) {
        expect(l3.sources[0].content).toBe(inputs[0].content);
        expect(l3.sources[0].provenance.source_refs).toEqual([expectedRef(inputs[0], scope)]);
      }
      expectDocument(l3.documents["persona.md"]!, "l3", content, refs, scope, claimType);
      expect(await repo.readSnapshot()).toEqual(publishedL2);
      await expectNoFormalProjection(dataDir);
      const publishedL3 = await reviewAndPublish(repo, l3, refs);
      expectDocument(publishedL3.documents["persona.md"], "l3", content, refs, scope, claimType);
      expect(publishedL3.documents["scene_blocks/review.md"]).toEqual(publishedL2.documents["scene_blocks/review.md"]);
      await expectNoFormalProjection(dataDir);
    }

    expect(extractionRunners).toHaveLength(mode === "l0-extractor" ? 2 : 0);
    expect(upperRunners).toHaveLength(4);
    const state = (await repo.read())!;
    expect(Object.values(state.candidates)).toHaveLength(4);
    expect(Object.values(state.releases)).toHaveLength(4);
    expect(state.history.map(entry => entry.action)).toEqual(Array.from({ length: 4 }, () => ["stage", "validate", "publish"]).flat());
    const archive = await readMemoryRecords(owner.sessionKey, root, undefined, storage);
    expect(archive.map(record => record.id).sort()).toEqual(l1Records.map(record => record.id).sort());
    for (const record of archive) {
      const input = inputs.find(source => record.source_message_ids.includes(source.id))!;
      expectEvidence(readProvenance(record.metadata, record.content), input.content, [expectedRef(input, scope)],
        scope, input.role === "user" ? "user_requirement" : "assistant_suggestion", false);
    }
    const finalSnapshot = await repo.readSnapshot();
    store.close();
    const reopened = new VectorStore(dbPath, 0); stores.push(reopened); reopened.init();
    const durable = createPublicationRepository({ dataDir, store: reopened, isolation: owner });
    expect(await durable.readSnapshot()).toEqual(finalSnapshot);
    expect(await queryMemoryRecords(reopened, { ...owner, strict: true })).toHaveLength(2);
    await expectNoFormalProjection(dataDir);
  });
});
