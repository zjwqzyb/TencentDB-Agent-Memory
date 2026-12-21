import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tbCriteriaProgress } from "../web/src/pages/WorkbenchPage/utils/tb-criteria.js";

describe("tbCriteriaProgress", () => {
  it("counts checked and unchecked items only inside acceptance sections", () => {
    const markdown = [
      "## 目标",
      "- [x] 目标章节不计入",
      "### 验收标准",
      "- [x] 已完成",
      "* [ ] 待完成",
      "+ [X] 大写勾选",
      "#### 补充验收项",
      "  - [x] 缩进子项",
      "## 非验收章节",
      "- [x] 其他章节不计入",
      "## 验收清单",
      "- [ ] 另一段验收",
    ].join("\n");

    expect(tbCriteriaProgress(markdown)).toEqual({ done: 3, total: 5 });
    expect(markdown).toContain("- [x] 目标章节不计入");
  });

  it.each([
    "## Acceptance Criteria",
    "## acceptance checklist",
    "## ACCEPTANCE REQUIREMENTS",
    "## 验收条件",
    "## 3. 验收标准",
    "## **验收清单**",
  ])("recognizes %s", (heading) => {
    expect(tbCriteriaProgress(`${heading}\n- [x] done\n- [ ] pending`)).toEqual(
      {
        done: 1,
        total: 2,
      },
    );
  });

  it("ignores fenced and indented code blocks, including fake acceptance headings", () => {
    const markdown = [
      "```markdown",
      "## 验收标准",
      "- [x] fenced fake heading",
      "```",
      "## 验收标准",
      "~~~markdown",
      "- [x] tilde fence",
      "~~~",
      "    - [x] indented code",
      "- [ ] actual item",
      "```",
      "- [x] another fenced item",
      "```",
      "- [x] actual done item",
    ].join("\n");

    expect(tbCriteriaProgress(markdown)).toEqual({ done: 1, total: 2 });
  });

  it("returns zero progress without an acceptance heading or checkbox items", () => {
    expect(tbCriteriaProgress("")).toEqual({ done: 0, total: 0 });
    expect(tbCriteriaProgress("## 验收标准\n仅文字说明")).toEqual({
      done: 0,
      total: 0,
    });
    expect(tbCriteriaProgress("## 非验收标准\n- [x] not acceptance")).toEqual({
      done: 0,
      total: 0,
    });
    expect(tbCriteriaProgress("## 交付清单\n- [x] delivery item")).toEqual({
      done: 0,
      total: 0,
    });
  });
});

describe("Teambition task list acceptance presentation", () => {
  const source = readFileSync(
    new URL(
      "../web/src/pages/WorkbenchPage/components/TeambitionTaskBrowser.tsx",
      import.meta.url,
    ),
    "utf8",
  );

  it("uses real Agent criteria before the explicitly labelled TB description fallback", () => {
    expect(source).toContain("task.issue.acceptance.length > 0");
    expect(source).toContain("w('Agent 验收', 'Agent acceptance')");
    expect(source).toContain("descriptionProgress.total > 0");
    expect(source).toContain("w('TB 描述验收', 'TB description acceptance')");
  });

  it("suppresses empty work-item and claim guidance for completed TB tasks", () => {
    expect(source).toContain(
      "task.external.is_done || task.external.mapped_stage === 'done'",
    );
    expect(source).toContain("!teambitionDone || task.work_item");
    expect(source).toContain(": teambitionDone\n                      ? null");
    expect(source).toContain("{agentStatus && <span>{agentStatus}</span>}");
  });
});
