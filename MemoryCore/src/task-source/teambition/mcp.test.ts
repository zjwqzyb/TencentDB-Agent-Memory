import { describe, expect, it, vi } from "vitest";
import {
  createTbMcpCaller,
  redactSensitiveText,
  toSafeUpstreamError,
  unwrapTbToolResult,
} from "./mcp.js";

describe("unwrapTbToolResult", () => {
  it("prefers structuredContent over text content", () => {
    const raw = {
      structuredContent: { orgId: "org-1" },
      content: [{ type: "text", text: '{"orgId":"org-2"}' }],
    };
    expect(unwrapTbToolResult(raw)).toEqual({ orgId: "org-1" });
  });

  it("parses JSON text content", () => {
    const raw = { content: [{ type: "text", text: '{"result":[]}' }] };
    expect(unwrapTbToolResult(raw)).toEqual({ result: [] });
  });

  it("rejects isError payloads without exposing their text", () => {
    const raw = { isError: true, content: [{ type: "text", text: "secret" }] };
    expect(() => unwrapTbToolResult(raw)).toThrow(/tool call failed/);
  });

  it("rejects malformed JSON text", () => {
    const raw = { content: [{ type: "text", text: "not json" }] };
    expect(() => unwrapTbToolResult(raw)).toThrow(/malformed/);
  });

  it("accepts an already unwrapped payload", () => {
    expect(unwrapTbToolResult({ result: [] })).toEqual({ result: [] });
  });

  it("rejects an unknown shape", () => {
    expect(() => unwrapTbToolResult({ foo: "bar" })).toThrow(/unexpected/);
  });
});

describe("toSafeUpstreamError", () => {
  it("preserves a clean short message", () => {
    expect(toSafeUpstreamError(new Error("Request timed out")).message).toBe("Request timed out");
  });

  it("drops bearer tokens", () => {
    const error = toSafeUpstreamError(new Error("Authorization: Bearer abc.def-123"));
    expect(error.message).toBe("Teambition call failed");
    expect(error.message).not.toContain("abc.def-123");
  });

  it("drops access tokens and credential URLs", () => {
    expect(toSafeUpstreamError(new Error("access_token=secret123")).message).toBe(
      "Teambition call failed",
    );
    expect(
      toSafeUpstreamError(new Error("GET https://user:pass@example.com/x failed")).message,
    ).toBe("Teambition call failed");
  });

  it("drops oversized, non-ASCII, and control-character messages", () => {
    expect(toSafeUpstreamError(new Error("x".repeat(500))).message).toBe(
      "Teambition call failed",
    );
    expect(toSafeUpstreamError(new Error("项目不存在")).message).toBe(
      "Teambition call failed",
    );
    expect(toSafeUpstreamError(new Error("bad\nmessage")).message).toBe(
      "Teambition call failed",
    );
  });

  it("survives a throwing message getter", () => {
    const broken = new Error("initial");
    Object.defineProperty(broken, "message", {
      get() {
        throw new Error("boom");
      },
    });
    expect(toSafeUpstreamError(broken).message).toBe("Teambition call failed");
  });

  it("redacts opaque runs for diagnostics", () => {
    const token = "abcdefghijklmnopqrstuvwxyz0123456789";
    expect(redactSensitiveText(`token ${token}`)).not.toContain(token);
  });
});

describe("createTbMcpCaller", () => {
  it("forwards only verified read-only tools", async () => {
    const transport = {
      call: vi.fn(async () => ({ structuredContent: { orgId: "org-1" } })),
    };
    const caller = createTbMcpCaller(transport);
    await caller("teambition.user.me", {});
    expect(transport.call).toHaveBeenCalledWith("teambition.user.me", {});
    await expect(
      caller("teambition.task.create" as never, {}),
    ).rejects.toMatchObject({ code: "tb_tool_not_allowed" });
    expect(transport.call).toHaveBeenCalledTimes(1);
  });

  it("rejects extra or malformed arguments before the transport", async () => {
    const transport = { call: vi.fn(async () => ({})) };
    const caller = createTbMcpCaller(transport);
    await expect(
      caller("teambition.user.me", { extra: true }),
    ).rejects.toMatchObject({ code: "tb_invalid_tool_args" });
    await expect(
      caller("teambition.project.query", {}),
    ).rejects.toMatchObject({ code: "tb_invalid_tool_args" });
    await expect(
      caller("teambition.project.task-query", { projectId: "p", pageSize: 0 }),
    ).rejects.toMatchObject({ code: "tb_invalid_tool_args" });
    await expect(
      caller("teambition.task.query", { taskId: "" }),
    ).rejects.toMatchObject({ code: "tb_invalid_tool_args" });
    expect(transport.call).not.toHaveBeenCalled();
  });

  it("normalizes undefined optional arguments", async () => {
    const transport = {
      call: vi.fn(async () => ({ structuredContent: { code: 200, result: [] } })),
    };
    const caller = createTbMcpCaller(transport);
    await caller("teambition.project.task-query", {
      projectId: "p",
      pageSize: 10,
      pageToken: undefined,
    });
    expect(transport.call).toHaveBeenCalledWith("teambition.project.task-query", {
      projectId: "p",
      pageSize: 10,
    });
  });

  it("rejects a non-callable transport", () => {
    expect(() => createTbMcpCaller({} as never)).toThrow(/not callable/);
  });

  it("sanitizes transport errors", async () => {
    const transport = {
      call: async () => {
        throw new Error("Authorization: Bearer secret-token");
      },
    };
    const caller = createTbMcpCaller(transport);
    await expect(caller("teambition.user.me", {})).rejects.toMatchObject({
      code: "tb_upstream_error",
      message: "Teambition call failed",
    });
  });
});
