import { describe, expect, it } from "vitest";
import { buildL0Provenance, deriveProvenance } from "../provenance/contract.js";
import { validatePublicationDocuments, type PublicationSource } from "./publication-validation.js";

const scope = { teamId: "team", agentId: "agent" };
function source(content: string, role = "user", team = "team"): PublicationSource {
  return { id: "l1:fact", content, provenance: buildL0Provenance({ content, sourceIds: ["message"],
    messages: [{ id: "message", role, content, teamId: team, agentId: "agent", event_time: null }],
    context: { team_id: team, agent_id: "agent", applicability: "project-a only", version: "2.0" },
    proposal: { claim_type: "observed_fact" } }) };
}
function validate(body: string, sources: PublicationSource[]) {
  return validatePublicationDocuments({ "persona.md": { content: body,
    provenance: deriveProvenance({ content: body, inputs: sources.map((input) => input.provenance) }) } }, sources, scope);
}
describe("publication evidence gates", () => {
  it("automatically validates only a complete ordinary source statement", () => {
    const input = source("项目 A 的负责人为李明。");
    expect(validate(input.content, [input])).toMatchObject({ automatic: true, requires_confirmation: false, hard_failures: [] });
  });
  it.each([
    ["仅项目 A 且版本 2.0 生效；未确认，除迁移期间外不得重试。", "版本 2.0 生效。"],
    ["Only project A on version 2.0; not confirmed except during migration.", "Only project A on version 2.0."],
    ["规划于 2026 年实施，但还未验证或发布。", "2026 年已实施验证并发布。"],
  ])("never auto-validates deleting a qualifier from %s", (original, summary) => {
    const result = validate(summary, [source(original)]);
    expect(result.automatic).toBe(false);
    expect(result.issues).toContain("semantic_review_required");
  });
  it.each([
    ["使用 `mem:issue` 查询。", "使用 `mem:update-task` 查询。"],
    ["接口 /v3/meta/issue/update 接受 expected_revision。", "接口 /v3/meta/task/update 接受 expected_revision。"],
    ["只适用 v2.3.0，超时 300ms。", "只适用 v2.4.0，超时 500ms。"],
    ["使用 mem:get-task 查询。", "使用 mem:update-task 查询。"],
    ["运行 git status。", "运行 git reset --hard。"],
  ])("blocks changed commands, interfaces, versions and numbers", (original, changed) => {
    expect(validate(changed, [source(original)]).hard_failures).toContain("unsupported_literal");
  });
  it("requires independent confirmation for high risk rules even when quoted exactly", () => {
    const input = source("团队必须在执行命令前取得授权。");
    expect(validate(input.content, [input])).toMatchObject({ automatic: false, requires_confirmation: true });
  });
  it("does not automatically elevate a user request to a standing factual rule", () => {
    const input = source("团队采用蓝色标签。");
    input.provenance.claim_type = "user_requirement";
    expect(validate(input.content, [input]).automatic).toBe(false);
    expect(validate(input.content, [input]).issues).toContain("attribution_review_required");
  });
  it.each(["assistant", "system"])("does not promote %s text into automatic factual validation", (role) => {
    const input = source("项目 A 的负责人为李明。", role);
    expect(validate(input.content, [input]).automatic).toBe(false);
    expect(validate(input.content, [input]).issues).toContain("attribution_review_required");
  });
  it("rejects explicitly foreign sources and fabricated output lineage", () => {
    expect(validate("项目 A 的负责人为李明。", [source("项目 A 的负责人为李明。", "user", "other")]).hard_failures).toContain("source_scope_mismatch");
    const input = source("项目 A 的负责人为李明。");
    const foreign = source("伪造来源。"); foreign.provenance.source_refs[0].id = "not-in-input";
    expect(validatePublicationDocuments({ "persona.md": { content: foreign.content, provenance: foreign.provenance } }, [input], scope).hard_failures)
      .toContain("output_lineage_outside_input");
  });
  it("checks an index summary as well as the body", async () => {
    const { formatSceneBlock } = await import("../scene/scene-format.js");
    const input = source("项目 A 的负责人为李明。");
    const content = formatSceneBlock({ created: "", updated: "", heat: 1, summary: "超时 999ms" }, input.content);
    expect(validatePublicationDocuments({ "scene_blocks/a.md": { content, provenance: input.provenance } }, [input], scope).hard_failures)
      .toContain("unsupported_literal");
  });
  it("checks headings as claims and prevents altered source roles from retaining lineage authority", () => {
    const input = source("项目 A 的负责人为李明。");
    expect(validate("# 执行 mem:update-task\n" + input.content, [input]).hard_failures).toContain("unsupported_literal");
    const provenance = structuredClone(input.provenance);
    provenance.source_refs[0].role = "assistant";
    expect(validatePublicationDocuments({ "persona.md": { content: input.content, provenance } }, [input], scope).hard_failures)
      .toContain("output_lineage_outside_input");
  });
  it("requires manual evidence review when source tenancy is unknown", () => {
    const input = source("项目负责人为李明。");
    delete input.provenance.scope.team_id;
    delete input.provenance.source_refs[0].scope.team_id;
    expect(validate(input.content, [input])).toMatchObject({ automatic: false, hard_failures: [] });
    expect(validate(input.content, [input]).issues).toContain("source_scope_unknown");
  });
  it("does not match a claim against a source omitted from the output lineage or scope", () => {
    const a = source("项目 A 的负责人为李明。"), b = source("项目 B 的负责人为王华。");
    b.id = "l1:other"; b.provenance.source_refs[0].id = "other-message";
    const provenance = deriveProvenance({ content: a.content, inputs: [b.provenance] });
    expect(validatePublicationDocuments({ "persona.md": { content: a.content, provenance } }, [a, b], scope).automatic).toBe(false);
    const dropped = deriveProvenance({ content: a.content, inputs: [a.provenance] });
    delete dropped.scope.version;
    expect(validatePublicationDocuments({ "persona.md": { content: a.content, provenance: dropped } }, [a], scope).automatic).toBe(false);
  });
  it("retains lineage and uncertainty through repeated derived generations", () => {
    const input = source("仅项目 A，版本 2.0；否定旧结论，迁移期间例外，尚未确认。");
    let provenance = input.provenance;
    for (let i = 0; i < 4; i++) provenance = deriveProvenance({ content: input.content, inputs: [provenance] });
    expect(provenance.source_refs).toEqual(input.provenance.source_refs);
    expect(provenance.confirmation_status).toBe("unconfirmed");
    expect(provenance.scope).toEqual(input.provenance.scope);
  });
  it("keeps legal empty and evidence-insufficient outputs pending", () => {
    expect(validate("", [])).toMatchObject({ automatic: false, hard_failures: [] });
    expect(validatePublicationDocuments({ "persona.md": null }, [], scope)).toMatchObject({ automatic: false, requires_confirmation: true });
  });
});
