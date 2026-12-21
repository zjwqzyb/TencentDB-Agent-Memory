import {
  TEAMBITION_READ_ONLY_TOOLS,
  PanelTeambitionError,
  type TeambitionDiagnostic,
} from './contracts.js';

const INITIALIZE_RESULT = 'initialize';
const MAX_RPC_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_SESSION_ID_LENGTH = 512;

type McpStage = Extract<
  TeambitionDiagnostic['stage'],
  'mcp_initialize' | 'mcp_initialized' | 'mcp_tool_call' | 'mcp_tool_result'
>;

interface RpcMessage {
  jsonrpc?: '2.0';
  id?: number | string | null;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
  method?: string;
}

/**
 * Official MCP Streamable HTTP transport. It never accepts a caller-supplied endpoint,
 * tool name or authorization header, and it refuses redirects with credentials.
 */
export class OfficialTeambitionMcpTransport {
  private readonly endpoint: string;
  private readonly accessToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly onAuthorizationRejected: () => void;
  private readonly allowedTools: ReadonlySet<string>;
  private readonly clientInfo = { name: 'memhub-panel', version: '1.0.0' };
  private initialization: Promise<string | undefined> | undefined;
  private sessionId: string | undefined;
  private protocolVersion = '2025-03-26';
  private nextRequestId = 1;

  constructor(input: {
    endpoint: string;
    accessToken: string;
    fetch?: typeof fetch;
    timeoutMs: number;
    onAuthorizationRejected: () => void;
    /** Defaults to the read-only tool set; writes must be enabled explicitly. */
    allowedTools?: ReadonlySet<string>;
  }) {
    this.endpoint = input.endpoint;
    this.accessToken = input.accessToken;
    this.fetchImpl = input.fetch ?? fetch;
    this.timeoutMs = input.timeoutMs;
    this.onAuthorizationRejected = input.onAuthorizationRejected;
    this.allowedTools = input.allowedTools ?? TEAMBITION_READ_ONLY_TOOLS;
  }

  async call(tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.allowedTools.has(tool)) {
      throw new PanelTeambitionError('TB_TOOL_NOT_ALLOWED', 403);
    }
    this.initialization ??= this.initialize();
    await this.initialization;
    const id = this.nextRequestId++;
    return this.request('tools/call', { name: tool, arguments: args }, id, 'mcp_tool_call');
  }

  private async initialize(): Promise<string | undefined> {
    const id = this.nextRequestId++;
    const result = await this.request(
      'initialize',
      {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: this.clientInfo,
      },
      id,
      'mcp_initialize',
    ) as { protocolVersion?: unknown } | null;
    if (
      result &&
      typeof result.protocolVersion === 'string' &&
      /^20\d\d-\d\d-\d\d$/.test(result.protocolVersion)
    ) {
      this.protocolVersion = result.protocolVersion;
    }
    await this.notify('notifications/initialized', 'mcp_initialized');
    return this.sessionId;
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    id: number,
    stage: McpStage,
  ): Promise<unknown> {
    const response = await this.send({
      jsonrpc: '2.0',
      id,
      method,
      params,
    }, false, stage);
    let responseMessage: RpcMessage;
    try {
      responseMessage = await response.json() as RpcMessage;
    } catch {
      throw mcpError(stage, 'TB_MCP_INVALID_RESPONSE', 502, response.status);
    }
    if (!responseMessage || !('result' in responseMessage)) {
      throw mcpError(stage, 'TB_MCP_INVALID_RESPONSE', 502, response.status);
    }
    return (responseMessage as { result: unknown }).result;
  }

  private async notify(method: string, stage: McpStage): Promise<void> {
    const response = await this.send({ jsonrpc: '2.0', method }, true, stage);
    if (response.status !== 202 && response.status !== 200 && response.status !== 204) {
      throw mcpError(stage, 'TB_MCP_INVALID_RESPONSE', 502, response.status);
    }
    await response.body?.cancel();
  }

  private async send(
    message: object,
    notification: boolean,
    stage: McpStage,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.accessToken}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
      headers['MCP-Protocol-Version'] = this.protocolVersion;
    }
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw mcpError(stage, 'TB_UPSTREAM_UNAVAILABLE', 502, 'no_response');
    }
    if (response.status === 401) {
      this.onAuthorizationRejected();
      throw mcpError(stage, 'TB_AUTH_REQUIRED', 403, 401);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw mcpError(stage, 'TB_MCP_UPSTREAM_ERROR', 502, response.status);
    }
    const sessionId = response.headers.get('mcp-session-id');
    if (sessionId !== null) {
      if (!sessionId || sessionId.length > MAX_SESSION_ID_LENGTH || /[\r\n]/.test(sessionId)) {
        throw mcpError(stage, 'TB_MCP_INVALID_RESPONSE', 502, response.status);
      }
      this.sessionId = sessionId;
    }
    if (notification) return response;
    const responseMessage = parseRpcResponse(
      await readLimitedBody(response, stage),
      message,
      stage,
      response.status,
    );
    if (responseMessage.error) {
      throw mcpError(stage, 'TB_MCP_UPSTREAM_ERROR', 502, response.status);
    }
    if (responseMessage.id === undefined || responseMessage.id === null) {
      throw mcpError(stage, 'TB_MCP_INVALID_RESPONSE', 502, response.status);
    }
    return new Response(JSON.stringify(responseMessage), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

async function readLimitedBody(response: Response, stage: McpStage): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value = chunk.value as Uint8Array;
      size += value.byteLength;
      if (size > MAX_RPC_RESPONSE_BYTES) {
        await reader.cancel();
        throw mcpError(stage, 'TB_MCP_RESPONSE_TOO_LARGE', 502, response.status);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function parseRpcResponse(
  text: string,
  request: { id?: number },
  stage: McpStage,
  httpStatus: number,
): RpcMessage {
  const candidates: RpcMessage[] = [];
  const direct = parseJson(text);
  if (direct) candidates.push(direct);
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) continue;
    const event = parseJson(data);
    if (event) candidates.push(event);
  }
  const requestId = request.id;
  const response = candidates.find((item) => item.jsonrpc === '2.0' && item.id === requestId);
  if (!response) throw mcpError(stage, 'TB_MCP_INVALID_RESPONSE', 502, httpStatus);
  return response;
}

function parseJson(value: string): RpcMessage | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as RpcMessage : null;
  } catch {
    return null;
  }
}

function mcpError(
  stage: McpStage,
  code: string,
  status = 502,
  httpStatus?: number | 'no_response',
): PanelTeambitionError {
  return new PanelTeambitionError(
    code,
    status,
    'request_failed',
    null,
    { stage, ...(httpStatus === undefined ? {} : { httpStatus }) },
  );
}

/** Unwrap the standard MCP tool result envelope without exposing transport errors or URLs. */
export function unwrapTeambitionToolResult(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw mcpError('mcp_tool_result', 'TB_MCP_INVALID_RESPONSE');
  }
  const result = raw as Record<string, unknown>;
  if (result.isError === true) {
    throw mcpError('mcp_tool_result', 'TB_MCP_UPSTREAM_ERROR');
  }
  if (result.structuredContent !== undefined) {
    if (!result.structuredContent || typeof result.structuredContent !== 'object') {
      throw mcpError('mcp_tool_result', 'TB_MCP_INVALID_RESPONSE');
    }
    return result.structuredContent as Record<string, unknown>;
  }
  if (Array.isArray(result.content)) {
    const text = result.content
      .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      .map((item) => item.text)
      .find((item): item is string => typeof item === 'string');
    if (text) {
      const parsed = parseJson(text);
      if (parsed) return parsed as unknown as Record<string, unknown>;
    }
  }
  if ('result' in result || 'code' in result || 'orgId' in result) return result;
  throw mcpError('mcp_tool_result', 'TB_MCP_INVALID_RESPONSE');
}

export function readTeambitionUser(raw: unknown): { userId: string; organizationId: string } {
  const payload = unwrapTeambitionToolResult(raw);
  const userId = payload.userId;
  const organizationId = payload.orgId;
  if (
    typeof userId !== 'string' ||
    !userId ||
    userId.length > 200 ||
    typeof organizationId !== 'string' ||
    !organizationId ||
    organizationId.length > 200 ||
    payload.isDisabled !== false
  ) {
    throw mcpError('mcp_tool_result', 'TB_USER_INVALID', 403);
  }
  return { userId, organizationId };
}
