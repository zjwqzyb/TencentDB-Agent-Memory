import { describe, expect, it, vi } from "vitest";
import { createUserTbQueryService, TbQueryService } from "./query-service.js";
import type {
  TbAuthorization,
  TbGrant,
  TbGrantResolver,
  TbMcpCaller,
  TbQueryScope,
} from "./types.js";

const auth: TbAuthorization = {
  teamId: "team-test",
  memhubUserId: "memhub-1",
  organizationId: "org-test",
  projectIds: ["proj-a", "proj-b"],
  tbUserId: "user-1",
};

function userMe(orgId = "org-test", userId = "user-1", isDisabled = false) {
  return { structuredContent: { orgId, userId, isDisabled } };
}

function projectRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "proj-a",
    organizationId: "org-test",
    isArchived: false,
    isSuspended: false,
    name: "Synthetic Project",
    uniqueIdPrefix: "SYN",
    ...overrides,
  };
}

function taskRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    projectId: "proj-a",
    content: "Synthetic task",
    note: null,
    updated: "2026-01-01T00:00:00.000Z",
    executorId: null,
    isArchived: false,
    isDone: false,
    tfsId: null,
    uniqueId: 307,
    ancestorIds: [],
    ...overrides,
  };
}

function detailRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    taskId: "task-1",
    projectId: "proj-a",
    parentTaskId: "",
    content: "Synthetic task",
    note: "line one\nline two",
    updated: "2026-01-01T00:00:00.000Z",
    executorId: null,
    isArchived: false,
    isDone: false,
    tfsId: null,
    uniqueId: 307,
    ancestorIds: [],
    ...overrides,
  };
}

function page(items: unknown[], nextPageToken?: string) {
  return {
    structuredContent: {
      code: 200,
      result: items,
      ...(nextPageToken ? { nextPageToken } : {}),
    },
  };
}

function harness(
  handler: (tool: string, args: Record<string, unknown>) => unknown,
) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const caller: TbMcpCaller = async (tool, args) => {
    calls.push({ tool, args: { ...args } });
    return handler(tool, args);
  };
  return { caller, calls };
}

function standardHarness(
  overrides: {
    project?: Record<string, unknown>;
    tasks?: unknown[];
    detail?: Record<string, unknown>;
    nextPageToken?: string;
  } = {},
) {
  return harness((tool) => {
    if (tool === "teambition.user.me") return userMe();
    if (tool === "teambition.project.query") {
      return { structuredContent: { result: [projectRow(overrides.project)] } };
    }
    if (tool === "teambition.project.task-query") {
      return page(overrides.tasks ?? [taskRow()], overrides.nextPageToken);
    }
    if (tool === "teambition.task.query") {
      return { structuredContent: { result: [detailRow(overrides.detail)] } };
    }
    throw new Error("unexpected tool: " + tool);
  });
}

describe("TbQueryService identity and project scope", () => {
  it("verifies the authorized organization on every call", async () => {
    const { caller, calls } = standardHarness();
    const service = new TbQueryService(caller, auth);
    await expect(service.whoAmI()).resolves.toEqual({
      organizationId: "org-test",
      userId: "user-1",
      isDisabled: false,
    });
    expect(calls).toEqual([{ tool: "teambition.user.me", args: {} }]);
  });

  it("rejects another organization, another user in the same organization, and a disabled user", async () => {
    const other = harness(() => userMe("org-other"));
    await expect(new TbQueryService(other.caller, auth).whoAmI()).rejects.toMatchObject({
      code: "tb_org_mismatch",
    });
    const otherUser = harness(() => userMe("org-test", "user-2"));
    await expect(new TbQueryService(otherUser.caller, auth).whoAmI()).rejects.toMatchObject({
      code: "tb_user_mismatch",
    });
    const disabled = harness(() => userMe("org-test", "user-1", true));
    await expect(new TbQueryService(disabled.caller, auth).whoAmI()).rejects.toMatchObject({
      code: "tb_user_disabled",
    });
  });

  it("rejects an identity without a userId before any project or task call", async () => {
    const { caller, calls } = harness((tool) => {
      if (tool === "teambition.user.me") return { structuredContent: { orgId: "org-test" } };
      throw new Error("must not be called: " + tool);
    });
    const service = new TbQueryService(caller, auth);
    await expect(service.listTasks("proj-a")).rejects.toMatchObject({
      code: "tb_invalid_payload",
    });
    expect(calls.map((call) => call.tool)).toEqual(["teambition.user.me"]);
  });

  it("rejects a project outside the allowlist before any Teambition call", async () => {
    const { caller, calls } = harness(() => {
      throw new Error("must not be called");
    });
    const service = new TbQueryService(caller, auth);
    await expect(service.getProject("proj-other")).rejects.toMatchObject({
      code: "tb_project_not_authorized",
    });
    await expect(service.listTasks("proj-other")).rejects.toMatchObject({
      code: "tb_project_not_authorized",
    });
    expect(calls).toHaveLength(0);
  });

  it("returns an authorized active project and checks identity first", async () => {
    const { caller, calls } = standardHarness();
    const service = new TbQueryService(caller, auth);
    const project = await service.getProject("proj-a");
    expect(project).toEqual({
      id: "proj-a",
      organizationId: "org-test",
      name: "Synthetic Project",
      uniqueIdPrefix: "SYN",
      isArchived: false,
      isSuspended: false,
    });
    expect(calls.map((call) => call.tool)).toEqual([
      "teambition.user.me",
      "teambition.project.query",
    ]);
  });

  it("rejects a project from another organization or an inactive project", async () => {
    const otherOrg = standardHarness({ project: { organizationId: "org-other" } });
    await expect(new TbQueryService(otherOrg.caller, auth).getProject("proj-a")).rejects.toMatchObject({
      code: "tb_project_mismatch",
    });
    const archived = standardHarness({ project: { isArchived: true } });
    await expect(new TbQueryService(archived.caller, auth).getProject("proj-a")).rejects.toMatchObject({
      code: "tb_project_unavailable",
    });
    const suspended = standardHarness({ project: { isSuspended: true } });
    await expect(new TbQueryService(suspended.caller, auth).getProject("proj-a")).rejects.toMatchObject({
      code: "tb_project_unavailable",
    });
  });

  it("rejects zero or multiple project rows", async () => {
    const empty = harness((tool) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.project.query") return { structuredContent: { result: [] } };
      throw new Error("unexpected");
    });
    await expect(new TbQueryService(empty.caller, auth).getProject("proj-a")).rejects.toMatchObject({
      code: "tb_project_not_found",
    });
    const multiple = harness((tool) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.project.query") {
        return { structuredContent: { result: [projectRow(), projectRow()] } };
      }
      throw new Error("unexpected");
    });
    await expect(new TbQueryService(multiple.caller, auth).getProject("proj-a")).rejects.toMatchObject({
      code: "tb_project_ambiguous",
    });
  });
});

describe("TbQueryService task listing", () => {
  it("returns one page, normalizes numeric uniqueId, and omits an absent pageToken", async () => {
    const { caller, calls } = standardHarness();
    const service = new TbQueryService(caller, auth);
    const result = await service.listTasks("proj-a", { pageSize: 50 });
    expect(result).toMatchObject({
      nextPageToken: null,
      hasMore: false,
      truncated: false,
      pages: 1,
    });
    expect(result.items[0]).toMatchObject({ id: "task-1", uniqueId: "307", note: null });
    const taskCall = calls.find((call) => call.tool === "teambition.project.task-query");
    expect(taskCall?.args).toEqual({ projectId: "proj-a", pageSize: 50 });
  });

  it("passes the pageToken and returns the next one", async () => {
    const { caller, calls } = standardHarness({ nextPageToken: "token-2" });
    const service = new TbQueryService(caller, auth);
    const result = await service.listTasks("proj-a", { pageSize: 20, pageToken: "token-1" });
    expect(result).toMatchObject({ nextPageToken: "token-2", hasMore: true });
    const taskCall = calls.find((call) => call.tool === "teambition.project.task-query");
    expect(taskCall?.args).toEqual({
      projectId: "proj-a",
      pageSize: 20,
      pageToken: "token-1",
    });
  });

  it("rejects invalid page sizes and tokens before any Teambition call", async () => {
    const { caller, calls } = harness(() => {
      throw new Error("must not be called");
    });
    const service = new TbQueryService(caller, auth);
    await expect(service.listTasks("proj-a", { pageSize: 0 })).rejects.toMatchObject({
      code: "tb_invalid_page_size",
    });
    await expect(service.listTasks("proj-a", { pageSize: 101 })).rejects.toMatchObject({
      code: "tb_invalid_page_size",
    });
    await expect(service.listTasks("proj-a", { pageSize: 1.5 })).rejects.toMatchObject({
      code: "tb_invalid_page_size",
    });
    await expect(service.listTasks("proj-a", { pageToken: "   " })).rejects.toMatchObject({
      code: "tb_invalid_page_token",
    });
    await expect(service.listTasks("proj-a", { pageToken: "x".repeat(2001) })).rejects.toMatchObject({
      code: "tb_invalid_page_token",
    });
    expect(calls).toHaveLength(0);
  });

  it("rejects a task from another project and duplicate tasks in one page", async () => {
    const crossProject = standardHarness({ tasks: [taskRow({ projectId: "proj-b" })] });
    await expect(new TbQueryService(crossProject.caller, auth).listTasks("proj-a")).rejects.toMatchObject({
      code: "tb_task_project_mismatch",
    });
    const duplicate = standardHarness({ tasks: [taskRow(), taskRow()] });
    await expect(new TbQueryService(duplicate.caller, auth).listTasks("proj-a")).rejects.toMatchObject({
      code: "tb_duplicate_task",
    });
  });

  it("aggregates pages and passes each page token", async () => {
    const { caller, calls } = harness((tool, args) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.project.task-query") {
        return args.pageToken === undefined
          ? page([taskRow({ id: "task-1", uniqueId: 307 })], "token-2")
          : page([taskRow({ id: "task-2", uniqueId: 308 })]);
      }
      throw new Error("unexpected");
    });
    const service = new TbQueryService(caller, auth);
    const result = await service.listAllTasks("proj-a", { pageSize: 50 });
    expect(result.items.map((item) => item.id)).toEqual(["task-1", "task-2"]);
    expect(result).toMatchObject({
      nextPageToken: null,
      hasMore: false,
      truncated: false,
      pages: 2,
    });
    const taskCalls = calls.filter((call) => call.tool === "teambition.project.task-query");
    expect(taskCalls.map((call) => call.args.pageToken)).toEqual([undefined, "token-2"]);
  });

  it("rejects a repeated page token and duplicate tasks across pages", async () => {
    const loop = harness((tool, args) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.project.task-query") {
        return args.pageToken === undefined
          ? page([taskRow({ id: "task-1" })], "token-1")
          : page([taskRow({ id: "task-2" })], "token-1");
      }
      throw new Error("unexpected");
    });
    await expect(new TbQueryService(loop.caller, auth).listAllTasks("proj-a")).rejects.toMatchObject({
      code: "tb_pagination_loop",
    });

    const duplicate = harness((tool, args) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.project.task-query") {
        return args.pageToken === undefined
          ? page([taskRow({ id: "task-1" })], "token-2")
          : page([taskRow({ id: "task-1" })], "token-3");
      }
      throw new Error("unexpected");
    });
    await expect(new TbQueryService(duplicate.caller, auth).listAllTasks("proj-a")).rejects.toMatchObject({
      code: "tb_duplicate_task",
    });
  });

  it("marks truncation at the item and page limits", async () => {
    const itemLimited = harness((tool) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.project.task-query") {
        return page([
          taskRow({ id: "task-1" }),
          taskRow({ id: "task-2" }),
          taskRow({ id: "task-3" }),
        ]);
      }
      throw new Error("unexpected");
    });
    const itemResult = await new TbQueryService(itemLimited.caller, auth, {
      maxItems: 2,
    }).listAllTasks("proj-a");
    expect(itemResult.items).toHaveLength(2);
    expect(itemResult).toMatchObject({
      truncated: true,
      hasMore: true,
      nextPageToken: null,
    });

    const pageLimited = harness((tool) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.project.task-query") {
        return page([taskRow({ id: "task-1" })], "token-2");
      }
      throw new Error("unexpected");
    });
    const pageResult = await new TbQueryService(pageLimited.caller, auth, {
      maxPages: 1,
    }).listAllTasks("proj-a");
    expect(pageResult).toMatchObject({
      truncated: true,
      hasMore: true,
      nextPageToken: "token-2",
      pages: 1,
    });
  });

  it("rejects a non-200 task query", async () => {
    const { caller } = harness((tool) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.project.task-query") {
        return { structuredContent: { code: 500, result: [] } };
      }
      throw new Error("unexpected");
    });
    await expect(new TbQueryService(caller, auth).listTasks("proj-a")).rejects.toMatchObject({
      code: "tb_upstream_error",
    });
  });

  it("accepts a JSON text content envelope", async () => {
    const { caller } = harness((tool) => {
      if (tool === "teambition.user.me") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ orgId: "org-test", userId: "user-1", isDisabled: false }),
            },
          ],
        };
      }
      if (tool === "teambition.project.task-query") {
        return {
          content: [
            { type: "text", text: JSON.stringify({ code: 200, result: [taskRow()] }) },
          ],
        };
      }
      throw new Error("unexpected");
    });
    const result = await new TbQueryService(caller, auth).listTasks("proj-a");
    expect(result.items[0]?.id).toBe("task-1");
  });
});

describe("TbQueryService task detail", () => {
  it("returns detail, accepts multi-line note, and normalizes empty parentTaskId", async () => {
    const { caller, calls } = standardHarness();
    const service = new TbQueryService(caller, auth);
    const detail = await service.getTask("task-1", {
      taskId: "task-1",
      projectId: "proj-a",
      id: "task-1",
      uniqueId: "307",
      updated: "2026-01-01T00:00:00.000Z",
    });
    expect(detail).toMatchObject({
      id: "task-1",
      taskId: "task-1",
      projectId: "proj-a",
      parentTaskId: null,
      uniqueId: "307",
      note: "line one\nline two",
    });
    expect(calls.map((call) => call.tool)).toEqual([
      "teambition.user.me",
      "teambition.task.query",
      "teambition.project.query",
    ]);
  });

  it("preserves direct parent and remote completion changes on separate reads", async () => {
    const remote: Record<string, unknown> = {
      parentTaskId: "",
      isDone: false,
      updated: "2026-01-01T00:00:00.000Z",
    };
    const { caller } = standardHarness({ detail: remote });
    const service = new TbQueryService(caller, auth);

    const before = await service.getTask("task-1");
    expect(before).toMatchObject({
      parentTaskId: null,
      isDone: false,
      updated: "2026-01-01T00:00:00.000Z",
    });

    Object.assign(remote, {
      parentTaskId: "parent-1",
      isDone: true,
      updated: "2026-01-02T00:00:00.000Z",
    });
    const after = await service.getTask("task-1");
    expect(after).toMatchObject({
      parentTaskId: "parent-1",
      isDone: true,
      updated: "2026-01-02T00:00:00.000Z",
    });
  });

  it("passes startDate and dueDate through as returned, keeps null, and rejects other types", async () => {
    const scheduled = standardHarness({
      tasks: [taskRow({ startDate: "2026-12-01T00:00:00.000Z", dueDate: null })],
      detail: { startDate: "2026-12-01T00:00:00.000Z", dueDate: null },
    });
    const service = new TbQueryService(scheduled.caller, auth);
    const listed = await service.listTasks("proj-a");
    expect(listed.items[0]).toMatchObject({
      startDate: "2026-12-01T00:00:00.000Z",
      dueDate: null,
    });
    const detail = await service.getTask("task-1");
    expect(detail).toMatchObject({ startDate: "2026-12-01T00:00:00.000Z", dueDate: null });

    // A row without the field and an empty string both read as "no value".
    const absent = standardHarness({ detail: { startDate: "", dueDate: undefined } });
    const absentDetail = await new TbQueryService(absent.caller, auth).getTask("task-1");
    expect(absentDetail.startDate).toBeNull();
    // Like the other optional detail fields, an absent value stays absent.
    expect(absentDetail.dueDate).toBeUndefined();

    // The format is not verified, so a number is refused instead of guessed.
    const numeric = standardHarness({ detail: { startDate: 1764547200000 } });
    await expect(new TbQueryService(numeric.caller, auth).getTask("task-1")).rejects.toMatchObject({
      code: "tb_invalid_payload",
    });
  });

  it("passes accomplishTime through on the detail, reads an empty string as null and never validates the format", async () => {
    const accomplished = standardHarness({ detail: { accomplishTime: "2026-12-20T10:00:00.000Z" } });
    const detail = await new TbQueryService(accomplished.caller, auth).getTask("task-1");
    expect(detail.accomplishTime).toBe("2026-12-20T10:00:00.000Z");

    // Teambition returns "" until the task is accomplished; that is no value.
    const pending = standardHarness({ detail: { accomplishTime: "" } });
    expect((await new TbQueryService(pending.caller, auth).getTask("task-1")).accomplishTime).toBeNull();
    const nullValue = standardHarness({ detail: { accomplishTime: null } });
    expect((await new TbQueryService(nullValue.caller, auth).getTask("task-1")).accomplishTime).toBeNull();

    // Like the other optional detail fields, an absent value stays absent.
    const absent = standardHarness({ detail: {} });
    expect((await new TbQueryService(absent.caller, auth).getTask("task-1")).accomplishTime).toBeUndefined();

    // The format is not verified; the caller decides whether it is a timestamp.
    const odd = standardHarness({ detail: { accomplishTime: "later that day" } });
    expect((await new TbQueryService(odd.caller, auth).getTask("task-1")).accomplishTime).toBe("later that day");

    // Only a non-string is refused instead of guessed.
    const numeric = standardHarness({ detail: { accomplishTime: 1764547200000 } });
    await expect(new TbQueryService(numeric.caller, auth).getTask("task-1")).rejects.toMatchObject({
      code: "tb_invalid_payload",
    });
  });

  it("rejects a different task id or record id", async () => {
    const taskId = standardHarness({ detail: { taskId: "task-other" } });
    await expect(new TbQueryService(taskId.caller, auth).getTask("task-1")).rejects.toMatchObject({
      code: "tb_task_mismatch",
    });
    const recordId = standardHarness({ detail: { id: "record-other" } });
    await expect(new TbQueryService(recordId.caller, auth).getTask("task-1")).rejects.toMatchObject({
      code: "tb_task_mismatch",
    });
  });

  it("rejects a task outside the authorized projects", async () => {
    const { caller } = standardHarness({ detail: { projectId: "proj-other" } });
    await expect(new TbQueryService(caller, auth).getTask("task-1")).rejects.toMatchObject({
      code: "tb_project_not_authorized",
    });
  });

  it("rejects zero or multiple task rows", async () => {
    const empty = harness((tool) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.task.query") return { structuredContent: { result: [] } };
      throw new Error("unexpected");
    });
    await expect(new TbQueryService(empty.caller, auth).getTask("task-1")).rejects.toMatchObject({
      code: "tb_task_not_found",
    });
    const multiple = harness((tool) => {
      if (tool === "teambition.user.me") return userMe();
      if (tool === "teambition.task.query") {
        return { structuredContent: { result: [detailRow(), detailRow()] } };
      }
      throw new Error("unexpected");
    });
    await expect(new TbQueryService(multiple.caller, auth).getTask("task-1")).rejects.toMatchObject({
      code: "tb_task_ambiguous",
    });
  });

  it("rejects an archived task and an archived project before binding", async () => {
    const archivedTask = standardHarness({ detail: { isArchived: true } });
    await expect(
      new TbQueryService(archivedTask.caller, auth).getTask("task-1"),
    ).rejects.toMatchObject({ code: "tb_task_unavailable" });
    const archivedProject = standardHarness({ project: { isArchived: true } });
    await expect(
      new TbQueryService(archivedProject.caller, auth).getTask("task-1"),
    ).rejects.toMatchObject({ code: "tb_project_unavailable" });
    const suspendedProject = standardHarness({ project: { isSuspended: true } });
    await expect(
      new TbQueryService(suspendedProject.caller, auth).getTask("task-1"),
    ).rejects.toMatchObject({ code: "tb_project_unavailable" });
  });

  it("rejects a snapshot when uniqueId or updated is missing", async () => {
    const noUniqueId = standardHarness({ detail: { uniqueId: undefined } });
    await expect(
      new TbQueryService(noUniqueId.caller, auth).getTask("task-1", {
        taskId: "task-1",
        projectId: "proj-a",
        uniqueId: "307",
      }),
    ).rejects.toMatchObject({ code: "tb_detail_mismatch" });

    const noUpdated = standardHarness({ detail: { updated: undefined } });
    await expect(
      new TbQueryService(noUpdated.caller, auth).getTask("task-1", {
        taskId: "task-1",
        projectId: "proj-a",
        updated: "2026-01-01T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "tb_detail_changed" });
  });

  it("rejects a snapshot when uniqueId or updated differs", async () => {
    const uniqueId = standardHarness({ detail: { uniqueId: 308 } });
    await expect(
      new TbQueryService(uniqueId.caller, auth).getTask("task-1", {
        taskId: "task-1",
        projectId: "proj-a",
        uniqueId: "307",
      }),
    ).rejects.toMatchObject({ code: "tb_detail_mismatch" });

    const updated = standardHarness({ detail: { updated: "2026-02-02T00:00:00.000Z" } });
    await expect(
      new TbQueryService(updated.caller, auth).getTask("task-1", {
        taskId: "task-1",
        projectId: "proj-a",
        updated: "2026-01-01T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "tb_detail_changed" });
  });

  it("ignores unverified extra fields", async () => {
    const { caller } = standardHarness({
      detail: { secret: "do-not-return", internalNote: "do-not-return" },
    });
    const detail = await new TbQueryService(caller, auth).getTask("task-1");
    expect(JSON.stringify(detail)).not.toContain("do-not-return");
  });

  it("does not log payloads or upstream errors", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { caller } = harness(() => {
      throw new Error("Authorization: Bearer secret-token");
    });
    const service = new TbQueryService(caller, auth);
    await expect(service.whoAmI()).rejects.toMatchObject({
      code: "tb_upstream_error",
      message: "Teambition call failed",
    });
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe("TbQueryService configuration", () => {
  it("rejects invalid authorization and limits", () => {
    const { caller } = harness(() => ({}));
    expect(() => new TbQueryService(caller, { ...auth, teamId: "" })).toThrow(/authorization/i);
    expect(() => new TbQueryService(caller, { ...auth, memhubUserId: "" })).toThrow(/authorization/i);
    expect(() => new TbQueryService(caller, { ...auth, memhubUserId: undefined as never })).toThrow(
      /authorization/i,
    );
    expect(() => new TbQueryService(caller, { ...auth, organizationId: "" })).toThrow(/authorization/i);
    expect(() => new TbQueryService(caller, { ...auth, tbUserId: "" })).toThrow(/authorization/i);
    expect(() => new TbQueryService(caller, { ...auth, tbUserId: undefined as never })).toThrow(
      /authorization/i,
    );
    expect(
      () => new TbQueryService(caller, { ...auth, projectIds: ["proj-a", "proj-a"] }),
    ).toThrow(/authorization/i);
    expect(() => new TbQueryService(caller, { ...auth, projectIds: "proj-a" as never })).toThrow(
      /authorization/i,
    );
    expect(() => new TbQueryService(caller, auth, { maxPageSize: 0 })).toThrow(/limits/i);
    expect(() => new TbQueryService(caller, auth, { maxPages: 0 })).toThrow(/limits/i);
    expect(() => new TbQueryService(caller, auth, { maxItems: 0 })).toThrow(/limits/i);
  });

  it("snapshots the project allowlist at construction", async () => {
    const projectIds = ["proj-a"];
    const { caller, calls } = harness(() => {
      throw new Error("must not be called");
    });
    const service = new TbQueryService(caller, { ...auth, projectIds });
    projectIds.push("proj-b");
    await expect(service.getProject("proj-b")).rejects.toMatchObject({
      code: "tb_project_not_authorized",
    });
    expect(calls).toHaveLength(0);
  });
});

/** One user's credential: it can only ever answer as `tbUserId`. */
function userTransport(tbUserId: string) {
  return {
    call: vi.fn(async (tool: string, args: Record<string, unknown>) => {
      if (tool === "teambition.user.me") return userMe("org-test", tbUserId);
      if (tool === "teambition.project.task-query") {
        return page([taskRow({ id: `task-for-${tbUserId}`, projectId: args.projectId })]);
      }
      throw new Error("unexpected tool: " + tool);
    }),
  };
}

function scopeFor(memhubUserId: string): TbQueryScope {
  return {
    teamId: "team-test",
    memhubUserId,
    organizationId: "org-test",
    projectIds: ["proj-a", "proj-b"],
  };
}

describe("createUserTbQueryService personal grants", () => {
  it("resolves the grant by team, user and organization, then verifies the transport identity", async () => {
    const transport = userTransport("user-1");
    const resolveGrant = vi.fn<TbGrantResolver>(async () => ({ tbUserId: "user-1", transport }));
    const projectIds = ["proj-a", "proj-b"];
    const service = await createUserTbQueryService(
      { ...scopeFor("memhub-1"), projectIds },
      resolveGrant,
    );

    expect(resolveGrant).toHaveBeenCalledTimes(1);
    const received = resolveGrant.mock.calls[0][0];
    expect(received).toEqual({
      teamId: "team-test",
      memhubUserId: "memhub-1",
      organizationId: "org-test",
      projectIds: ["proj-a", "proj-b"],
    });
    expect(Object.isFrozen(received)).toBe(true);
    expect(Object.isFrozen(received.projectIds)).toBe(true);

    await expect(service.whoAmI()).resolves.toEqual({
      organizationId: "org-test",
      userId: "user-1",
      isDisabled: false,
    });
    const result = await service.listTasks("proj-a");
    expect(result.items.map((item) => item.id)).toEqual(["task-for-user-1"]);
    // Widening the caller's array after construction must not widen the grant.
    projectIds.push("proj-c");
    await expect(service.listTasks("proj-c")).rejects.toMatchObject({
      code: "tb_project_not_authorized",
    });
  });

  it("rejects an unauthorized user without any shared fallback", async () => {
    const shared = userTransport("shared-user");
    const resolveGrant = vi.fn<TbGrantResolver>(async (scope) =>
      scope.memhubUserId === "memhub-1" ? { tbUserId: "user-1", transport: userTransport("user-1") } : null,
    );
    await expect(createUserTbQueryService(scopeFor("memhub-2"), resolveGrant)).rejects.toMatchObject({
      code: "tb_grant_not_found",
    });
    expect(resolveGrant).toHaveBeenCalledTimes(1);
    expect(shared.call).not.toHaveBeenCalled();
  });

  it("isolates two users in the same team and organization", async () => {
    const alice = userTransport("user-1");
    const bob = userTransport("user-2");
    const grants = new Map<string, TbGrant>([
      ["memhub-1", { tbUserId: "user-1", transport: alice }],
      ["memhub-2", { tbUserId: "user-2", transport: bob }],
    ]);
    const resolveGrant: TbGrantResolver = async (scope) => grants.get(scope.memhubUserId) ?? null;

    const aliceService = await createUserTbQueryService(scopeFor("memhub-1"), resolveGrant);
    const bobService = await createUserTbQueryService(scopeFor("memhub-2"), resolveGrant);
    const aliceTasks = await aliceService.listTasks("proj-a");
    const bobTasks = await bobService.listTasks("proj-b");

    expect(aliceTasks.items.map((item) => item.id)).toEqual(["task-for-user-1"]);
    expect(bobTasks.items.map((item) => item.id)).toEqual(["task-for-user-2"]);
    expect(alice.call).toHaveBeenCalledTimes(2);
    expect(bob.call).toHaveBeenCalledTimes(2);

    // A third user has no grant and must not borrow either credential.
    await expect(createUserTbQueryService(scopeFor("memhub-3"), resolveGrant)).rejects.toMatchObject({
      code: "tb_grant_not_found",
    });
    expect(alice.call).toHaveBeenCalledTimes(2);
    expect(bob.call).toHaveBeenCalledTimes(2);
  });

  it("rejects a grant whose transport belongs to another user in the same organization", async () => {
    const bobTransport = userTransport("user-2");
    const resolveGrant: TbGrantResolver = async () => ({ tbUserId: "user-1", transport: bobTransport });
    const service = await createUserTbQueryService(scopeFor("memhub-1"), resolveGrant);
    await expect(service.listTasks("proj-a")).rejects.toMatchObject({
      code: "tb_user_mismatch",
    });
    // Identity is checked first, so no task page was ever requested.
    expect(bobTransport.call).toHaveBeenCalledTimes(1);
    expect(bobTransport.call.mock.calls[0][0]).toBe("teambition.user.me");
  });

  it("rejects malformed grants and scopes before using any transport", async () => {
    const transport = userTransport("user-1");
    await expect(
      createUserTbQueryService(scopeFor("memhub-1"), async () => ({ tbUserId: "", transport })),
    ).rejects.toMatchObject({ code: "tb_grant_invalid" });
    await expect(
      createUserTbQueryService(scopeFor("memhub-1"), async () => ({ tbUserId: "user-1" }) as TbGrant),
    ).rejects.toMatchObject({ code: "tb_grant_invalid" });
    await expect(
      createUserTbQueryService(scopeFor("memhub-1"), async () => "user-1" as unknown as TbGrant),
    ).rejects.toMatchObject({ code: "tb_grant_invalid" });
    await expect(
      createUserTbQueryService(scopeFor("memhub-1"), async () => undefined as unknown as TbGrant),
    ).rejects.toMatchObject({ code: "tb_grant_not_found" });
    expect(transport.call).not.toHaveBeenCalled();

    const resolver = vi.fn<TbGrantResolver>(async () => ({ tbUserId: "user-1", transport }));
    await expect(
      createUserTbQueryService({ ...scopeFor("memhub-1"), memhubUserId: "" }, resolver),
    ).rejects.toMatchObject({ code: "tb_authorization_invalid" });
    await expect(
      createUserTbQueryService({ ...scopeFor("memhub-1"), teamId: "has space" }, resolver),
    ).rejects.toMatchObject({ code: "tb_authorization_invalid" });
    await expect(
      createUserTbQueryService({ ...scopeFor("memhub-1"), projectIds: ["proj-a", "proj-a"] }, resolver),
    ).rejects.toMatchObject({ code: "tb_authorization_invalid" });
    await expect(
      createUserTbQueryService(scopeFor("memhub-1"), "not a function" as unknown as TbGrantResolver),
    ).rejects.toMatchObject({ code: "tb_grant_resolver_invalid" });
    expect(resolver).not.toHaveBeenCalled();
    expect(transport.call).not.toHaveBeenCalled();
  });

  it("propagates resolver failures instead of falling back", async () => {
    const shared = userTransport("shared-user");
    const resolveGrant = vi.fn<TbGrantResolver>(async () => {
      throw new Error("grant store unavailable");
    });
    await expect(createUserTbQueryService(scopeFor("memhub-1"), resolveGrant)).rejects.toThrow(
      "grant store unavailable",
    );
    expect(resolveGrant).toHaveBeenCalledTimes(1);
    expect(shared.call).not.toHaveBeenCalled();
  });
});
