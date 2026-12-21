import { describe, expect, it } from "vitest";
import { buildPersonaPrompt } from "./persona-generation.js";
import { buildSceneExtractionPrompt } from "./scene-extraction.js";

const evidence = 'source=l1-17; role=assistant; event_time=2026-10-20; version=v1.2; 仅 project-a 中不自动执行 `mem:get-task`，除非人工确认；尚未确认。';

describe.each(["chat", "code"] as const)("%s publication prompts", (promptMode) => {
  const persona = () => buildPersonaPrompt({ mode: "incremental", promptMode, currentTime: "2026-11-06",
    totalProcessed: 17, sceneCount: 1, changedSceneCount: 1, changedScenesContent: evidence,
    existingPersona: "旧建议，不是批准", personaFilePath: "/secret/path/persona.md", checkpointPath: "/secret/checkpoint" });
  const scene = () => buildSceneExtractionPrompt({ promptMode, memoriesJson: evidence,
    sceneSummaries: "work.md", existingSceneFiles: ["work.md"], currentTimestamp: "2026-11-06", maxScenes: 7 });

  it.each(["persona", "scene"] as const)("%s preserves supplied evidence and requires attribution without forced rules", (kind) => {
    const result = kind === "persona" ? persona() : scene();
    expect(result.userPrompt).toContain(evidence);
    for (const boundary of ["候选证据摘要", "没有 SOP", "没有长期原则", "否定", "条件", "例外", "版本", "未确认", "来源 ID", "assistant", "tool", "命令、接口、参数、数字"]) {
      expect(result.systemPrompt).toContain(boundary);
    }
    expect(result.systemPrompt).not.toMatch(/不超过 (?:1200|2000)|控制在\s*1500|必须先通过 MERGE|所有工作场合都可复用/);
    expect(result.userPrompt).not.toContain("/secret/");
  });

  it.each(["persona", "scene"] as const)("%s distinguishes an explicit empty proposal from missing output or publication", (kind) => {
    const result = kind === "persona" ? persona() : scene();
    expect(result.systemPrompt).toContain("[NO_MEMORY]");
    expect(result.systemPrompt).toContain("未写文件视为失败");
    expect(result.systemPrompt).toContain("write");
    expect(result.systemPrompt).toContain("内存");
    expect(result.systemPrompt).toContain("审核");
  });
});
