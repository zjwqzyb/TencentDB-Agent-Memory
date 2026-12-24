import { afterEach, describe, expect, it, vi } from "vitest";
import { teambitionStatusNamesApi } from "../web/src/components/team/teambition-status-mapping-api";
import {
  createStatusDisplayName,
  createStatusDisplayNameForState,
  statusDisplayName,
} from "../web/src/components/team/teambition-status-name";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Teambition status names Web contract", () => {
  it("reads names for the requested team without changing status IDs", async () => {
    localStorage.setItem(
      "tdai-panel.session",
      JSON.stringify({
        instanceId: "instance-a",
        userKey: "key-a",
      }),
    );
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            code: 0,
            message: "ok",
            request_id: "request-status-names",
            data: {
              project_id: "project-a",
              status_names: {
                start: "未完成",
                done: "已完成",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(teambitionStatusNamesApi.view("team-a")).resolves.toEqual({
      project_id: "project-a",
      status_names: { start: "未完成", done: "已完成" },
    });
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe("/api/v1/teambition/status-names");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ team_id: "team-a" });
  });

  it("uses real names and lengthens colliding suffixes until they differ", () => {
    const format = createStatusDisplayName(
      {
        "workflow-a123456": "复核中",
        "workflow-b123456": "复核中",
        done: "已完成",
      },
      "名称未获取",
    );

    expect(format("done")).toBe("已完成");
    expect(format("workflow-a123456")).toBe("复核中 · a123456");
    expect(format("workflow-b123456")).toBe("复核中 · b123456");
  });

  it("labels unknown statuses without borrowing a stage name", () => {
    expect(statusDisplayName("workflow-abcdef", {}, "名称未获取")).toBe(
      "名称未获取 · abcdef",
    );
    const format = createStatusDisplayName({}, "名称未获取", [
      "a123456",
      "b123456",
    ]);
    expect(format("a123456")).toBe("名称未获取 · a123456");
    expect(format("b123456")).toBe("名称未获取 · b123456");
  });

  it("distinguishes pending names from a terminal unavailable result", () => {
    const loadingFormat = createStatusDisplayNameForState(
      "loading",
      {},
      "读取中…",
      "名称未获取",
      ["2c0294"],
    );

    expect(loadingFormat("2c0294")).toBe("读取中…");
    expect(loadingFormat("2c0294")).not.toContain("2c0294");
    const failedFormat = createStatusDisplayNameForState(
      "error",
      {},
      "读取中…",
      "名称未获取",
      ["2c0294"],
    );
    expect(failedFormat("2c0294")).toBe("名称未获取 · 2c0294");
  });
});
