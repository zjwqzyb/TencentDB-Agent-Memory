import { PanelTeambitionError } from './contracts.js';
import { unwrapTeambitionToolResult } from './official-mcp.js';

export const TEAMBITION_DEPENDENCY_KINDS = new Set(['F->S', 'F->F', 'S->S', 'S->F']);

const MAX_PAGE_SIZE = 100;
const MAX_PAGES = 100;
const MAX_EDGES = 10_000;

export interface TeambitionDependencyEdge {
  id: string;
  fromId: string;
  toId: string;
  kind: string;
}

type CallTool = (
  tool: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Read every dependency edge that touches the requested tasks.
 *
 * Teambition returns both directions in one feed: `fromId` is the predecessor
 * and `toId` is the successor. The reader keeps that direction intact so
 * callers can distinguish blockers from successors.
 */
export async function readTeambitionDependencyEdges(
  callTool: CallTool,
  taskIds: string[],
): Promise<TeambitionDependencyEdge[]> {
  const requested = [...new Set(taskIds)];
  if (!requested.length) return [];
  if (requested.length > MAX_PAGE_SIZE) {
    throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
      reason: 'dependency_batch_limit',
    });
  }
  const edges = new Map<string, TeambitionDependencyEdge>();
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  let pages = 0;

  for (;;) {
    const payload = unwrapTeambitionToolResult(
      await callTool('teambition.task.dependency-query', {
        taskId: requested.join(','),
        includeArchived: true,
        pageSize: MAX_PAGE_SIZE,
        ...(pageToken === undefined ? {} : { pageToken }),
      }),
    );
    if (payload.error === 'unsupported') {
      throw new PanelTeambitionError('TB_RECONCILIATION_UNSUPPORTED', 409);
    }
    if (payload.error) throw new PanelTeambitionError('TB_WRITE_FAILED', 502);
    if (payload.code !== undefined && payload.code !== 200) {
      throw new PanelTeambitionError('TB_WRITE_FAILED', 502);
    }
    if (!Array.isArray(payload.result)) {
      throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502);
    }
    const next = payload.nextPageToken;
    if (next !== undefined && next !== null && next !== '') {
      if (typeof next !== 'string') {
        throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502);
      }
      if (payload.result.length === 0) {
        throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
          reason: 'empty_dependency_page',
        });
      }
      if (seenTokens.has(next)) {
        throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
          reason: 'dependency_pagination_loop',
        });
      }
    }

    pages += 1;
    if (pages > MAX_PAGES) {
      throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
        reason: 'dependency_page_limit',
      });
    }
    for (const [index, item] of payload.result.entries()) {
      const edge = parseDependencyEdge(item, index);
      if (!requested.includes(edge.fromId) && !requested.includes(edge.toId)) {
        throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
          index,
          reason: 'dependency_endpoint_outside_query',
        });
      }
      const existing = edges.get(edge.id);
      if (existing) {
        throw new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
          index,
          reason: 'duplicate_dependency_id',
          dependency_id: edge.id,
        });
      }
      edges.set(edge.id, edge);
      if (edges.size > MAX_EDGES) {
        throw new PanelTeambitionError('TB_GRAPH_INCOMPLETE', 409, 'request_failed', {
          reason: 'dependency_edge_limit',
        });
      }
    }

    if (next === undefined || next === null || next === '') break;
    seenTokens.add(next);
    pageToken = next;
  }

  return [...edges.values()];
}

/** Parse one official dependency row, refusing malformed or ambiguous data. */
export function parseTeambitionDependencyEdge(
  value: unknown,
  index = 0,
): TeambitionDependencyEdge {
  const edge = parseDependencyEdge(value, index);
  return edge;
}

function parseDependencyEdge(value: unknown, index: number): TeambitionDependencyEdge {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidDependency(index, 'dependency_not_object');
  }
  const edge = value as Record<string, unknown>;
  const id = edge.id;
  const fromId = edge.fromId;
  const toId = edge.toId;
  const kind = edge.kind;
  if (typeof id !== 'string' || !id) {
    throw invalidDependency(index, 'dependency_id_missing');
  }
  if (typeof fromId !== 'string' || !fromId) {
    throw invalidDependency(index, 'dependency_from_id_missing');
  }
  if (typeof toId !== 'string' || !toId) {
    throw invalidDependency(index, 'dependency_to_id_missing');
  }
  if (fromId === toId) {
    throw invalidDependency(index, 'dependency_self_edge');
  }
  if (typeof kind !== 'string' || !TEAMBITION_DEPENDENCY_KINDS.has(kind)) {
    throw invalidDependency(index, 'dependency_kind_invalid');
  }
  return { id, fromId, toId, kind };
}

function invalidDependency(index: number, reason: string): PanelTeambitionError {
  return new PanelTeambitionError('TB_MCP_INVALID_RESPONSE', 502, 'request_failed', {
    index,
    reason,
  });
}

export function predecessorsOf(
  edges: TeambitionDependencyEdge[],
  taskId: string,
): TeambitionDependencyEdge[] {
  return edges.filter((edge) => edge.toId === taskId);
}
