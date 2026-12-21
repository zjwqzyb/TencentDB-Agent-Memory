import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildL0Provenance } from "../provenance/contract.js";
import { publishSkillCandidate, publishSkillCandidateToCore, stageSkillCandidateWithRetry, SkillCandidateStore } from "./skill-candidate-store.js";

const evidence = buildL0Provenance({ content: "source", sourceIds: ["l0-1"], messages: [{ id: "l0-1", role: "user", content: "source" }], context: {} });
const base = { team_id: "team-a", user_id: "user-a", agent_id: "agent-a", action: "create" as const, name: "demo", content: "---\nname: demo\ndescription: Demo skill\n---\n\n## Trigger\n触发条件\n## Input\n输入与前置\n## Steps\n步骤流程\n## Output\n输出结果\n## Failure\n失败处理与回滚", execution: { positive: "passed" as const, negative: "passed" as const } };

describe("SkillCandidateStore", () => {
  it("stages without exposing a formal skill and deduplicates the same source", () => {
    const store = new SkillCandidateStore({ team_id: "team-a", id: () => "1" });
    const first = store.stage({ ...base, evidence: [evidence] });
    const second = store.stage({ ...base, evidence: [evidence] });
    expect(second.candidate_id).toBe(first.candidate_id);
    expect(first.status).toBe("draft");
    expect(store.list({ team_id: "team-a" })).toHaveLength(1);
  });

  it("keeps missing evidence unknown and refuses publication", () => {
    const store = new SkillCandidateStore({ team_id: "team-a" });
    const row = store.stage(base);
    expect(row.validation.issues).toContain("missing_evidence");
    expect(store.validate(row.candidate_id, "reviewer", "insufficient source").status).toBe("draft");
    expect(() => store.publish(row.candidate_id, "reviewer", "publish")).toThrow("NOT_VALIDATED");
  });

  it("keeps invalid Skill format and unsafe resource paths unvalidated", () => {
    const store = new SkillCandidateStore({ team_id: "team-a" });
    const invalid = store.stage({ ...base, evidence: [evidence], content: "not a SKILL.md" });
    expect(invalid.validation.issues).toContain("format_invalid");
    expect(store.validate(invalid.candidate_id, "reviewer", "format not checked").status).toBe("draft");
    const unsafe = store.stage({ ...base, action: "files_write", skill_id: "skill-1", version: 1, content: undefined, evidence: [evidence], payload: { path: "../run.sh", content: "x" } });
    expect(unsafe.validation.issues).toContain("resource_path_invalid");
    expect(store.validate(unsafe.candidate_id, "reviewer", "unsafe path").status).toBe("draft");
  });

  it("requires both supported execution cases before validation", () => {
    const store = new SkillCandidateStore({ team_id: "team-a" });
    const row = store.stage({ ...base, execution: undefined, evidence: [evidence] });
    expect(store.validate(row.candidate_id, "reviewer", "source checked").status).toBe("draft");
    expect(store.validate(row.candidate_id, "reviewer", "positive and negative cases run", { positive: "passed", negative: "passed", commands: ["fixture-command"], paths: ["fixture/path"] }).status).toBe("validated");
  });

  it("requires the configured team and preserves withdrawal history", () => {
    const store = new SkillCandidateStore({ team_id: "team-a" });
    expect(() => store.stage({ ...base, team_id: "team-b", evidence: [evidence] })).toThrow("TEAM_MISMATCH");
    const row = store.stage({ ...base, evidence: [evidence] });
    const validated = store.validate(row.candidate_id, "reviewer", "source checked");
    expect(validated.status).toBe("validated");
    expect(store.publish(row.candidate_id, "reviewer", "approved").status).toBe("published");
    expect(store.withdraw(row.candidate_id, "reviewer", "source revoked").status).toBe("withdrawn");
    expect(store.get(row.candidate_id)?.review_reason).toBe("source revoked");
  });

  it("reloads drafts and review history from the configured store", () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-candidates-"));
    try {
      const path = join(dir, "candidates.json");
      const first = new SkillCandidateStore({ team_id: "team-a", storage_path: path, id: () => "persisted" });
      const row = first.stage({ ...base, evidence: [evidence] });
      first.validate(row.candidate_id, "reviewer", "checked");
      const second = new SkillCandidateStore({ team_id: "team-a", storage_path: path });
      expect(second.get(row.candidate_id)?.history).toHaveLength(2);
      expect(second.list({ team_id: "team-a" })).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs the formal writer only after validation", async () => {
    const store = new SkillCandidateStore({ team_id: "team-a" });
    const row = store.stage({ ...base, evidence: [evidence] });
    let applied = 0;
    await expect(publishSkillCandidate(store, row.candidate_id, "reviewer", "publish", async () => { applied++; })).rejects.toThrow("NOT_VALIDATED");
    store.validate(row.candidate_id, "reviewer", "checked");
    expect((await publishSkillCandidate(store, row.candidate_id, "reviewer", "publish", async () => { applied++; })).status).toBe("published");
    expect(applied).toBe(1);
  });

  it("retries a transient candidate write without duplicating the candidate", () => {
    let attempts = 0;
    const store = new SkillCandidateStore({ team_id: "team-a", id: () => "retry" });
    const sink = { stage(input: Parameters<SkillCandidateStore["stage"]>[0]) {
      attempts++;
      if (attempts === 1) throw new Error("ETIMEDOUT");
      return store.stage(input);
    } };
    const row = stageSkillCandidateWithRetry(sink, { ...base, evidence: [evidence] });
    expect(row.candidate_id).toBe("skc-retry");
    expect(attempts).toBe(2);
    expect(store.list({ team_id: "team-a" })).toHaveLength(1);
  });

  it("publishes a files candidate through the formal Core bridge", async () => {
    const store = new SkillCandidateStore({ team_id: "team-a" });
    const row = store.stage({ ...base, action: "files_write", skill_id: "skill-1", version: 1, content: undefined, evidence: [evidence], payload: { path: "scripts/run.sh", content: "echo ok", encoding: "utf-8" } });
    store.validate(row.candidate_id, "reviewer", "checked");
    const core = { writeFiles: async (input: any) => { expect(input.skill_id).toBe("skill-1"); expect(input.files[0].path).toBe("scripts/run.sh"); } } as any;
    expect((await publishSkillCandidateToCore(store, row.candidate_id, "reviewer", "approved", core)).status).toBe("published");
  });
});
