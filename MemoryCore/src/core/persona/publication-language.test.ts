import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SceneExtractor } from "../scene/scene-extractor.js";
import { formatSceneBlock, parseSceneBlock } from "../scene/scene-format.js";
import { stripSceneNavigation } from "../scene/scene-navigation.js";
import { PersonaGenerator } from "./persona-generator.js";
import { parsePersonaDocument } from "./persona-format.js";
import { buildL0Provenance } from "../provenance/contract.js";
import { createPublicationRepository, type PublicationCandidate, type PublicationRepository } from "../profile/publication.js";
import type { LLMRunParams, LLMRunner } from "../types.js";

// These deterministic runners verify prompt contracts and preservation through
// the real generation/publication path. They do not test a real model's ability
// to select a language, translate, or summarize evidence faithfully.
const languages = [
  {
    language: "Chinese",
    filename: "项目事实.md",
    summary: "项目甲的事实与适用范围",
    body: "## 项目事实\n\n仅项目甲使用此流程；紧急修复除外，长期适用性尚未确认。\n\n- 当前负责人是李明，不推断其他项目的安排。",
  },
  {
    language: "English",
    filename: "project-facts.md",
    summary: "Project Cedar facts and applicability",
    body: "## Project facts\n\nThis process applies only to Project Cedar; urgent fixes are excluded.\n\n- The current owner is Ada; applicability to other projects is unconfirmed.",
  },
  {
    language: "Chinese-English mixed",
    filename: "项目-Cedar.md",
    summary: "项目 Cedar / Project status",
    body: "## 项目状态 / Project status\n\n项目 Cedar 的负责人是李明；production rollout 尚未确认。\n\n- 仅用于当前项目 / current project only；紧急修复除外 / urgent fixes excluded。",
  },
];
const isolation = { teamId: "language-team", agentId: "language-agent" };
const timestamp = "2026-11-01T00:00:00.000Z";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

type WorkspaceTool<Input> = {
  execute(input: Input, context: { toolCallId: string; messages: unknown[] }): Promise<string>;
};
function fakeWriter(filename: string, content: string, beforeWrite?: (params: LLMRunParams) => Promise<void>) {
  return {
    supportsToolOverrides: true,
    run: vi.fn(async (params: LLMRunParams) => {
      expect(params.enableTools).toBe(true);
      expect(params.storage).toBeUndefined();
      expect(params.workspaceDir).toBeUndefined();
      if (beforeWrite) await beforeWrite(params);
      const write = params.tools!.write as WorkspaceTool<{ path: string; content: string }>;
      expect(JSON.parse(await write.execute({ path: filename, content }, { toolCallId: "language-fixture", messages: [] })))
        .toEqual({ success: true });
      return "";
    }),
  } satisfies LLMRunner;
}

async function reviewAndPublish(repository: PublicationRepository, candidate: PublicationCandidate): Promise<void> {
  expect(candidate.validation.hard_failures).toEqual([]);
  for (const action of ["validate", "publish"] as const) {
    await repository.transition({
      request_id: `${candidate.id}:${action}`, candidate_id: candidate.id, action,
      expected_revision: (await repository.read())!.revision, actor_user_id: "language-fixture-reviewer",
      reason: "Fixture review of the unchanged supplied source text",
      evidence_refs: candidate.sources.map(source => source.id), confirm_high_risk: true,
    });
  }
}

describe.each(languages)("$language publication language contract (fake model)", ({ body, filename, summary }) => {
  it.each(["chat", "code"] as const)("preserves parsed L2 and L3 prose through local candidates and reviewed releases in %s mode", async promptMode => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "publication-language-"));
    directories.push(dataDir);
    // Reopening real repositories verifies that assertions read durable state,
    // rather than a captured stage argument or a mocked publication snapshot.
    const reopen = () => createPublicationRepository({ dataDir, isolation });
    const provenance = buildL0Provenance({
      content: body, sourceIds: ["language-message"],
      messages: [{ id: "language-message", content: body, role: "user", ...isolation,
        event_time: timestamp, recorded_at: timestamp }],
      context: { team_id: isolation.teamId, agent_id: isolation.agentId },
      proposal: { claim_type: "observed_fact" },
    });
    const sceneKey = `scene_blocks/${filename}`;
    const sceneRunner = fakeWriter(filename, formatSceneBlock({ created: timestamp, updated: timestamp, summary, heat: 1 }, body));
    const extractor = new SceneExtractor({
      dataDir, config: {}, publication: reopen(), traceContext: isolation, promptMode, llmRunner: sceneRunner,
    });
    const result = await extractor.extract([{
      id: "language-l1", content: body, created_at: timestamp,
      source_message_ids: ["language-message"], metadata: { provenance },
    }]);
    expect(result).toMatchObject({ success: true, memoriesProcessed: 1, publicationPending: true });
    expect(result.candidateId).toEqual(expect.any(String));
    expect(sceneRunner.run).toHaveBeenCalledOnce();
    const sceneParams = sceneRunner.run.mock.calls[0][0];
    expect(sceneParams.systemPrompt).toContain("正文与文件名跟随输入语言");
    expect(sceneParams.prompt).toContain("请用输入的主要语言生成场景候选证据摘要");
    expect(sceneParams.prompt).toContain(JSON.stringify(body));

    const sceneCandidate = (await reopen().read())!.candidates[result.candidateId!];
    expect(sceneCandidate.state).toBe("candidate");
    expect(sceneCandidate.sources.map(source => source.content)).toEqual([body]);
    expect(Object.keys(sceneCandidate.documents)).toEqual([sceneKey]);
    expect(parseSceneBlock(sceneCandidate.documents[sceneKey]!.content, filename))
      .toMatchObject({ filename, content: body, meta: { summary } });
    expect(await reopen().readSnapshot()).toBeUndefined();

    await reviewAndPublish(reopen(), sceneCandidate);
    const sceneRelease = (await reopen().readSnapshot())!;
    expect(parseSceneBlock(sceneRelease.documents[sceneKey].content, filename).content).toBe(body);
    expect(sceneRelease.index).toMatchObject([{ filename, summary }]);

    const personaRunner = fakeWriter("persona.md", body, async params => {
      const read = params.tools!.read as WorkspaceTool<{ path: string }>;
      expect(await read.execute({ path: sceneKey }, { toolCallId: "language-fixture-read", messages: [] })).toBe(body);
    });
    const generator = new PersonaGenerator({
      dataDir, config: {}, publication: reopen(), traceContext: isolation, promptMode, llmRunner: personaRunner,
    });
    expect(await generator.generateLocalPersona("language persistence contract")).toBe("generated");
    expect(personaRunner.run).toHaveBeenCalledOnce();
    const personaParams = personaRunner.run.mock.calls[0][0];
    expect(personaParams.systemPrompt).toContain("输出语言跟随输入正文");
    expect(personaParams.prompt).toContain("使用输入正文的主要语言");
    expect(personaParams.prompt).toContain(JSON.stringify(body));
    expect(generator.lastCandidateId).toEqual(expect.any(String));

    const personaCandidate = (await reopen().read())!.candidates[generator.lastCandidateId!];
    expect(personaCandidate.state).toBe("candidate");
    expect(personaCandidate.base_release_id).toBe(sceneRelease.release_id);
    expect(personaCandidate.sources.map(source => ({ id: source.id, content: source.content })))
      .toEqual([{ id: `l2:${filename}`, content: body }]);
    expect(parsePersonaDocument(stripSceneNavigation(personaCandidate.documents["persona.md"]!.content)).content.trim()).toBe(body);
    expect((await reopen().readSnapshot())!.release_id).toBe(sceneRelease.release_id);

    await reviewAndPublish(reopen(), personaCandidate);
    const finalSnapshot = (await reopen().readSnapshot())!;
    expect(finalSnapshot.release_id).not.toBe(sceneRelease.release_id);
    expect(parsePersonaDocument(stripSceneNavigation(finalSnapshot.documents["persona.md"].content)).content.trim()).toBe(body);
    expect(parseSceneBlock(finalSnapshot.documents[sceneKey].content, filename).content).toBe(body);
    expect(finalSnapshot.index).toMatchObject([{ filename, summary }]);
    expect((await reopen().read())!.candidates[personaCandidate.id].state).toBe("published");
  });
});
