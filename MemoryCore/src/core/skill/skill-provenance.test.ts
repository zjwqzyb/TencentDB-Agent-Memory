import { describe, expect, it, vi } from "vitest";
import { SkillExtractor } from "./skill-extractor.js";
import { SkillVersioning } from "./skill-versioning.js";
import { buildL0Provenance, readProvenance } from "../provenance/contract.js";
import { runtimeSkillMetadata, skillWriteMetadata } from "./skill-provenance.js";
import { SkillCore } from "./skill-core.js";
import { createSkillTools } from "./skill-tools.js";
import { handleCreate } from "../../gateway/skill-handlers.js";
import { SkillCandidateStore } from "./skill-candidate-store.js";

const content = "---\nname: sample\ndescription: A suggested method\n---\nBody";
const evidence = buildL0Provenance({ content: "trusted input", sourceIds: ["real-l0"],
  messages: [{ id: "real-l0", role: "assistant", content: "A suggestion", teamId: "team-a", agentId: "agent-a" }],
  context: { team_id: "team-a", agent_id: "agent-a" } });

describe("Skill generation evidence", () => {
  function actualCore() {
    const store = { getHeadIncludingArchived: async () => null,
      appendVersion: vi.fn(async (input) => ({ ...input, version: 1, is_head: true, status: "active" })) };
    const resources = { versionDir: () => "skill-1/1" } as any;
    const versioning = new SkillVersioning({ store: store as any, resources, storage: {} as any });
    return { store, core: new SkillCore({ store: store as any, resources, versioning, ulid: () => "sample" }) };
  }
  it("public HTTP and direct Core create ignore forged provenance while preserving custom metadata", async () => {
    for (const viaHttp of [true, false]) {
      const { core, store } = actualCore();
      const body = { user_id: "user-a", team_id: "team-a", agent_id: "agent-a", name: "sample", content,
        metadata: { custom: "keep", provenance: { ...evidence, content_sha256: (await import("../provenance/contract.js")).contentHash(content), secret: "FORGED" } } };
      if (viaHttp) {
        const response = await handleCreate(body, { serviceId: "fixture" } as any, "request-1", {
          getSkillCore: () => core, logger: { info() {}, warn() {}, error() {} },
        } as any);
        expect(response.code).toBe(0);
        expect((response.data as any).metadata.custom).toBe("keep");
        expect((response.data as any).metadata.provenance.status).toBe("legacy_unknown");
      } else await core.create(body);
      const persisted = JSON.parse(store.appendVersion.mock.calls[0][0].metadata_json);
      expect(persisted.custom).toBe("keep");
      expect(persisted.provenance.source_refs).toEqual([]);
      expect(persisted.provenance.status).toBe("legacy_unknown");
      expect(JSON.stringify(persisted)).not.toContain("FORGED");
    }
  });
  it("trusted internal tools persist evidence through the actual Core", async () => {
    const { core, store } = actualCore();
    const tools = createSkillTools({ core, user_id: "user-a", team_id: "team-a", agent_id: "agent-a", auditSink: [], evidence: [evidence] });
    const result = JSON.parse(await (tools.skill_create.execute as any)({ name: "sample", content }, {}));
    expect(result.ok).toBe(true);
    const persisted = JSON.parse(store.appendVersion.mock.calls[0][0].metadata_json);
    expect(readProvenance(persisted, content)).toMatchObject({ status: "source_linked", confirmation_status: "unconfirmed" });
    expect(persisted.provenance.source_refs[0].id).toBe("real-l0");
  });
  it("automatic tools stage a candidate and leave formal Core untouched", async () => {
    const core = { create: vi.fn(), list: vi.fn(async () => ({ items: [], total: 0 })) } as any;
    const candidates = new SkillCandidateStore({ team_id: "team-a", id: () => "candidate-1" });
    const audit: any[] = [];
    const tools = createSkillTools({ core, user_id: "user-a", team_id: "team-a", agent_id: "agent-a", auditSink: audit, candidateStore: candidates, evidence: [evidence] });
    const result = JSON.parse(await (tools.skill_create.execute as any)({ name: "sample", content }, {}));
    expect(result.status).toBe("draft");
    expect(result.candidate_id).toBe("skc-candidate-1");
    expect(core.create).not.toHaveBeenCalled();
    expect(candidates.list({ team_id: "team-a" })).toHaveLength(1);
    expect(audit[0]).toMatchObject({ candidate_id: "skc-candidate-1", status: "draft" });
  });
  it.each(["team_id", "agent_id", "user_id"])("rejects internal evidence outside %s before writing", async (dimension) => {
    const foreign = structuredClone(evidence);
    (foreign.scope as any)[dimension] = "foreign";
    (foreign.source_refs[0].scope as any)[dimension] = "foreign";
    const core = { create: vi.fn() } as any;
    const tools = createSkillTools({ core, user_id: "user-a", team_id: "team-a", agent_id: "agent-a", auditSink: [], evidence: [foreign] });
    expect(await (tools.skill_create.execute as any)({ name: "sample", content }, {})).toContain("SKILL_EVIDENCE_SCOPE_MISMATCH");
    expect(core.create).not.toHaveBeenCalled();
  });
  it.each([true, false])("persists trusted internal lineage=%s without treating transcript IDs as verified", async (linked) => {
    const store = { appendVersion: vi.fn(async (input) => ({ ...input, version: 1, skill_id: "skill-1", name: "sample" })) };
    const versioning = new SkillVersioning({ store: store as any, resources: { versionDir: () => "skill-1/1" } as any, storage: {} as any });
    const core = { create: async (input: any) => versioning.createNewSkill("skill-1", "agent-a", input, {
      content: input.content, name: input.name, description: "A suggested method", metadata_json: JSON.stringify(skillWriteMetadata(input, input.content)),
    }) } as any;
    const extractor = new SkillExtractor({ core, runner: { run: async ({ tools, enableTools }) => {
      if (enableTools) await (tools!.skill_create as any).execute({ name: "sample", content }, {});
      return "";
    } } });
    await extractor.extract({ user_id: "user-a", team_id: "team-a", agent_id: "agent-a",
      messages: [{ role: "user", content: "Untrusted transcript", id: "forged-l0-id" }],
      evidence: linked ? [evidence] : undefined,
    });
    expect(store.appendVersion).toHaveBeenCalledOnce();
    const record = store.appendVersion.mock.calls[0][0];
    const envelope = readProvenance(JSON.parse(record.metadata_json), content);
    expect(envelope.status).toBe(linked ? "source_linked" : "unverified");
    expect(envelope.confirmation_status).toBe("unconfirmed");
    expect(envelope.generation.prompt_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(envelope.source_refs.map((ref) => ref.id)).toEqual(linked ? ["real-l0"] : []);
    expect(record.metadata_json).not.toContain("forged-l0-id");
  });
  it("invalidates previous version metadata when SKILL.md is manually edited", async () => {
    const store = { appendVersion: vi.fn(async (input) => ({ ...input, version: 2 })) };
    const versioning = new SkillVersioning({ store: store as any, resources: { versionDir: () => "skill-1/2" } as any,
      storage: { copyTree: async () => {} } as any });
    const head = { skill_id: "skill-1", version: 1, storage_dir: "skill-1/1", content_hash: "different", manifest: [],
      metadata_json: JSON.stringify({ unrelated: "keep", provenance: evidence }) } as any;
    const result = await versioning.appendNextVersion(head, {}, { content: "edited", name: "sample", description: "Changed" });
    expect(JSON.parse(result.metadata_json).unrelated).toBe("keep");
    expect(readProvenance(JSON.parse(result.metadata_json), "edited")).toMatchObject({ status: "unverified", issues: ["content_changed"] });
  });
});
