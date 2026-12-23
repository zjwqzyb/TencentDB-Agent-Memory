import { TaskSourceError } from "../types.js";
import {
  TB_READ_ONLY_TOOLS,
  type TbMcpCaller,
  type TbMcpTransport,
  type TbReadOnlyTool,
} from "./types.js";

const STATIC_UPSTREAM_MESSAGE = "Teambition call failed";
const MAX_ID_LENGTH = 200;
const MAX_PAGE_TOKEN_LENGTH = 2000;
const MAX_PAGE_SIZE = 500;

const SENSITIVE_PATTERNS: RegExp[] = [
  /bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /(access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi,
  /https?:\/\/\S+/gi,
];
const SAFE_MESSAGE = /^[A-Za-z0-9 .,:;!?()_-]{1,200}$/;
const OPAQUE_RUN = /[A-Za-z0-9_-]{24,}/g;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containsSensitiveText(text: string): boolean {
  for (const pattern of SENSITIVE_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) return true;
  }
  return false;
}

/** Best-effort diagnostic redaction; callers fall back to a static message. */
export function redactSensitiveText(input: string): string {
  let output = input;
  for (const pattern of SENSITIVE_PATTERNS) {
    pattern.lastIndex = 0;
    output = output.replace(pattern, "[redacted]");
  }
  output = output.replace(OPAQUE_RUN, "[redacted]");
  return output.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
}

/**
 * Convert any transport/upstream failure into a safe TaskSourceError.
 * A message is preserved only when it is short, ASCII, and contains no
 * credential-like token, URL, or opaque run. Everything else becomes static.
 */
export function toSafeUpstreamError(err: unknown): TaskSourceError {
  let raw = "";
  try {
    if (err instanceof TaskSourceError) raw = err.message;
    else if (err instanceof Error) raw = err.message;
    else if (typeof err === "string") raw = err;
  } catch {
    return new TaskSourceError("tb_upstream_error", STATIC_UPSTREAM_MESSAGE);
  }
  if (!raw) return new TaskSourceError("tb_upstream_error", STATIC_UPSTREAM_MESSAGE);
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return new TaskSourceError("tb_upstream_error", STATIC_UPSTREAM_MESSAGE);
  }
  const redacted = redactSensitiveText(raw);
  if (!SAFE_MESSAGE.test(redacted) || containsSensitiveText(redacted)) {
    return new TaskSourceError("tb_upstream_error", STATIC_UPSTREAM_MESSAGE);
  }
  return new TaskSourceError("tb_upstream_error", redacted);
}

/** Unwrap the official MCP result envelope into its payload object. */
export function unwrapTbToolResult(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new TaskSourceError("tb_upstream_error", "Teambition returned an invalid tool result");
  }
  if (raw.isError === true) {
    throw new TaskSourceError("tb_upstream_error", "Teambition tool call failed");
  }
  if (raw.structuredContent !== undefined) {
    if (!isRecord(raw.structuredContent)) {
      throw new TaskSourceError("tb_upstream_error", "Teambition returned invalid structured content");
    }
    return raw.structuredContent;
  }
  if (Array.isArray(raw.content)) {
    const text = raw.content
      .filter((item): item is Record<string, unknown> => isRecord(item))
      .map((item) => item.text)
      .find((item): item is string => typeof item === "string");
    if (text !== undefined) {
      const parsed = parseJsonText(text);
      if (!isRecord(parsed)) {
        throw new TaskSourceError("tb_upstream_error", "Teambition returned malformed tool output");
      }
      return parsed;
    }
  }
  if ("result" in raw || "code" in raw || "orgId" in raw) return raw;
  throw new TaskSourceError("tb_upstream_error", "Teambition returned an unexpected tool result");
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    throw new TaskSourceError("tb_upstream_error", "Teambition returned malformed tool output");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new TaskSourceError("tb_upstream_error", "Teambition returned malformed tool output");
  }
}

/**
 * Wrap a trusted server transport in the only caller this module uses.
 * The wrapper enforces the verified tool allowlist and exact argument shapes,
 * so a miswired transport cannot be used to invoke write tools.
 */
export function createTbMcpCaller(transport: TbMcpTransport): TbMcpCaller {
  if (!transport || typeof transport.call !== "function") {
    throw new TaskSourceError("tb_caller_invalid", "Teambition MCP transport is not callable");
  }
  return async (tool, args) => {
    if (!TB_READ_ONLY_TOOLS.includes(tool)) {
      throw new TaskSourceError("tb_tool_not_allowed", "Teambition tool is not approved for read-only access");
    }
    const normalized = Object.fromEntries(
      Object.entries(args).filter(([, value]) => value !== undefined),
    );
    assertToolArgs(tool, normalized);
    try {
      return await transport.call(tool, normalized);
    } catch (err) {
      throw toSafeUpstreamError(err);
    }
  };
}

function invalidArgs(): TaskSourceError {
  return new TaskSourceError("tb_invalid_tool_args", "Teambition tool arguments are invalid");
}

function assertToolArgs(tool: TbReadOnlyTool, args: Record<string, unknown>): void {
  if (!isRecord(args)) throw invalidArgs();
  switch (tool) {
    case "teambition.user.me":
      if (Object.keys(args).length !== 0) throw invalidArgs();
      return;
    case "teambition.project.query":
      assertExactKeys(args, ["projectId"]);
      assertId(args.projectId);
      return;
    case "teambition.project.task-query": {
      const keys = args.pageToken === undefined
        ? ["projectId", "pageSize"]
        : ["projectId", "pageSize", "pageToken"];
      assertExactKeys(args, keys);
      assertId(args.projectId);
      if (
        typeof args.pageSize !== "number" ||
        !Number.isInteger(args.pageSize) ||
        args.pageSize < 1 ||
        args.pageSize > MAX_PAGE_SIZE
      ) {
        throw invalidArgs();
      }
      if (args.pageToken !== undefined) assertPageToken(args.pageToken);
      return;
    }
    case "teambition.task.query":
      assertExactKeys(args, ["taskId"]);
      assertId(args.taskId);
      return;
    case "teambition.task.tfs-available":
      assertExactKeys(args, ["taskId"]);
      assertId(args.taskId);
      return;
  }
}

function assertExactKeys(args: Record<string, unknown>, expected: string[]): void {
  const actual = Object.keys(args).sort();
  const sorted = [...expected].sort();
  if (actual.length !== sorted.length || actual.some((key, index) => key !== sorted[index])) {
    throw invalidArgs();
  }
}

function assertId(value: unknown): void {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > MAX_ID_LENGTH ||
    /[\s\u0000-\u001f\u007f]/.test(value)
  ) {
    throw invalidArgs();
  }
}

function assertPageToken(value: unknown): void {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_PAGE_TOKEN_LENGTH) {
    throw invalidArgs();
  }
}
